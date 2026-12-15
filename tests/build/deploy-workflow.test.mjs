import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { githubFixture, lines, newer, node, root, sha, temp, workRun, artifactsFor } from '../fixtures/deploy.mjs';

const read = file => readFileSync(join(root, file), 'utf8');
const workflow = parse(read('.github/workflows/deploy-staging.yml'));
const ci = parse(read('.github/workflows/ci.yml'));
const { eligible, deploy } = workflow.jobs;
const index = deploy.steps.findIndex(step => step.id === 'candidate');
const candidate = deploy.steps[index];
const gated = deploy.steps.slice(index + 1);
const fields = {
  sha: 'SHA', run_id: 'RUN_ID', run_attempt: 'RUN_ATTEMPT',
  assets_artifact_id: 'ASSETS_ARTIFACT_ID', inventory_artifact_id: 'INVENTORY_ARTIFACT_ID',
};

function evaluate(expression, context) {
  const text = expression.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  assert.match(text, /^(?:(?:[\w.]+|'[\w/-]*'|[=!]=|[&|]{2}|[()])\s*)+$/);
  const code = text.replace(/'[^']*'|[a-z_]\w*(?:\.\w+)+/g, ref => {
    if (ref.startsWith("'")) return ref;
    const value = ref.split('.').reduce((object, key) => object?.[key], context);
    return JSON.stringify(String(value ?? '').toLowerCase());
  });
  return Function('return (' + code + ')')();
}

test('a deploy-only automatic rerun with saved eligibility and the switch off cannot enter the group', () => {
  const context = { needs: { eligible: { outputs: { mode: 'auto' } } }, vars: { STAGING_DEPLOY: 'off' },
    github: { run_attempt: 2 } };
  assert.equal(evaluate(deploy.if, context), false);
  context.github.run_attempt = 1;
  assert.equal(evaluate(deploy.if, context), true);
  context.github.run_attempt = 2;
  context.needs.eligible.outputs.mode = 'manual';
  assert.equal(evaluate(deploy.if, context), true);
  context.needs.eligible.outputs.mode = '';
  assert.equal(evaluate(deploy.if, context), false);
});

test('a delayed automatic workflow never deploys a newer head from its older checkout', async t => {
  const { state, env } = await githubFixture(t);
  const directory = temp(t);
  state.head = newer;
  state.runs = [workRun(newer)];
  state.artifacts = artifactsFor(newer);
  assert.equal(deploy.concurrency.queue, 'max');
  assert.match(read('docs/hosting-checks.md'), /queue fills[\s\S]*dispatch/);

  // The current workflow gets the first slot. An older workflow reached the retained queue later.
  for (const workflowSha of [newer, sha]) {
    const output = join(directory, 'output-' + workflowSha);
    const summary = join(directory, 'summary-' + workflowSha);
    const result = await node('tools/deploy/resolve.mjs', [], { env: {
      ...env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
      WORKFLOW_SHA: evaluate(candidate.env.WORKFLOW_SHA, { github: { sha: workflowSha } }), DEPLOY_MODE: 'auto',
    } });
    assert.equal(result.code, 0, result.stderr);
    const selected = lines(readFileSync(output, 'utf8'));
    const running = gated.filter(step => evaluate(step.if, { steps: { candidate: { outputs: selected } } }));
    if (workflowSha === newer) {
      assert.equal(selected.sha, newer);
      assert.equal(selected.ready, 'true');
      assert.equal(running.length, 3);
    } else {
      assert.deepEqual(selected, { deploy: 'false' });
      assert.match(readFileSync(summary, 'utf8'), /head of main differs from the workflow checkout/);
      assert.deepEqual(running, []);
    }
  }
});

test('only a complete ready identity runs the three gated steps and all arguments use its outputs', () => {
  assert.equal(gated.length, 3);
  assert.ok(gated.every(step => step.if === "steps.candidate.outputs.ready == 'true'"));
  const sample = { sha, run_id: '91', run_attempt: '2', assets_artifact_id: '101', inventory_artifact_id: '102' };
  const runs = outputs => gated.filter(step => evaluate(step.if, { steps: { candidate: { outputs } } }));
  assert.equal(runs({ deploy: 'false' }).length, 0);
  assert.equal(runs({ deploy: 'true', ready: 'true', ...sample }).length, 3);
  for (const field of Object.keys(fields)) {
    const { [field]: omitted, ...partial } = sample;
    assert.equal(runs({ deploy: 'true', ...partial }).length, 0, field);
  }
  for (const [field, variable] of Object.entries(fields)) {
    assert.equal(gated[2].env[variable], '${{ steps.candidate.outputs.' + field + ' }}');
    assert.ok(gated[2].run.includes('--' + field.replaceAll('_', '-') + ' "$' + variable + '"'));
    assert.equal(candidate.env['APPROVED_' + variable], '${{ needs.eligible.outputs.' + field + ' }}');
    assert.equal(eligible.outputs[field], '${{ steps.eligible.outputs.' + field + ' }}');
  }
});

test('the candidate checkout uses the resolved SHA and the tooling checkouts use the workflow SHA', () => {
  const tooling = [eligible.steps[0], deploy.steps[0]];
  for (const checkout of tooling) {
    assert.match(checkout.uses, /^actions\/checkout@/);
    assert.deepEqual(checkout.with, { ref: '${{ github.sha }}', path: 'trusted', 'persist-credentials': false });
  }
  const checkout = gated[0];
  assert.match(checkout.uses, /^actions\/checkout@/);
  assert.deepEqual(checkout.with, { ref: '${{ steps.candidate.outputs.sha }}', path: 'candidate-src', 'persist-credentials': false });
  assert.equal(evaluate(checkout.with.ref, {
    steps: { candidate: { outputs: { sha: newer } } }, github: { sha },
  }), newer);
});

test('workflow wiring keeps credentials in the deploy step and scopes both jobs', () => {
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.on.workflow_run, { workflows: ['ci'], types: ['completed'] });
  assert.equal(workflow.on.workflow_dispatch.inputs.sha.required, true);
  assert.equal(workflow.on.workflow_dispatch.inputs.sha.type, 'string');
  assert.equal(workflow.on.workflow_dispatch.inputs.bootstrap.default, false);
  assert.equal(eligible['timeout-minutes'], 5);
  assert.equal(eligible.environment, undefined);
  assert.equal(eligible.concurrency, undefined);
  assert.equal(deploy['timeout-minutes'], 15);
  assert.equal(deploy.needs, 'eligible');
  assert.equal(deploy.concurrency.group, 'deploy-staging');
  assert.equal(deploy.concurrency['cancel-in-progress'], false);
  for (const scope of [workflow, eligible, deploy]) {
    assert.doesNotMatch(JSON.stringify(scope.env ?? {}), /\bsecrets\b|CLOUDFLARE_API_TOKEN|STAGING_GATE_KEY|GITHUB_TOKEN/i);
  }
  for (const [mode, name] of [['auto', 'staging'], ['manual', 'staging-manual']]) {
    assert.equal(evaluate(deploy.environment, { needs: { eligible: { outputs: { mode } } } }), name);
  }
  const eligibleCommand = eligible.steps.at(-1);
  assert.equal(eligibleCommand.run, 'bash trusted/tools/deploy/eligible.sh');
  assert.equal(eligible.outputs.mode, '${{ steps.eligible.outputs.mode }}');
  assert.equal(eligible.outputs.bootstrap, '${{ steps.eligible.outputs.bootstrap }}');
  assert.deepEqual(eligibleCommand.env, {
    GITHUB_TOKEN: '${{ github.token }}',
    UPSTREAM_PATH: '${{ github.event.workflow_run.path }}',
    UPSTREAM_CONCLUSION: '${{ github.event.workflow_run.conclusion }}',
    UPSTREAM_EVENT: '${{ github.event.workflow_run.event }}',
    UPSTREAM_BRANCH: '${{ github.event.workflow_run.head_branch }}',
    UPSTREAM_REPOSITORY: '${{ github.event.workflow_run.head_repository.full_name }}',
    UPSTREAM_SHA: '${{ github.event.workflow_run.head_sha }}',
    STAGING_DEPLOY: '${{ vars.STAGING_DEPLOY }}',
    DISPATCH_SHA: '${{ inputs.sha }}',
    DISPATCH_BOOTSTRAP: '${{ inputs.bootstrap }}',
    STAGING_BOOTSTRAP: '${{ vars.STAGING_BOOTSTRAP }}',
  });
  assert.equal(candidate.run, 'node trusted/tools/deploy/resolve.mjs');
  assert.equal(candidate.env.GITHUB_TOKEN, '${{ github.token }}');
  assert.equal(candidate.env.DEPLOY_MODE, '${{ needs.eligible.outputs.mode }}');
  assert.equal(candidate.env.WORKFLOW_SHA, '${{ github.sha }}');
  assert.equal(candidate.env.BOOTSTRAP, '${{ needs.eligible.outputs.bootstrap }}');
  assert.equal(candidate.env.STAGING_BOOTSTRAP, '${{ vars.STAGING_BOOTSTRAP }}');
  for (const job of [eligible, deploy]) {
    assert.deepEqual(job.permissions, { actions: 'read', contents: 'read' });
    for (const step of job.steps) {
      if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}$/);
      if (step !== gated[2]) assert.doesNotMatch(JSON.stringify(step), /\bsecrets\b|CLOUDFLARE_API_TOKEN|STAGING_GATE_KEY/);
      assert.doesNotMatch(step.run ?? '', /npm run\b/);
      assert.doesNotMatch(step.run ?? '', /npm ci(?! --ignore-scripts)\b/);
    }
  }
  assert.equal(gated[1].run, 'npm ci --ignore-scripts');
  assert.equal(gated[1]['working-directory'], 'trusted/tools/deploy');
  assert.equal(gated[2].env.GITHUB_TOKEN, '${{ github.token }}');
  assert.equal(gated[2].env.CLOUDFLARE_API_TOKEN, '${{ secrets.CLOUDFLARE_API_TOKEN }}');
  assert.equal(gated[2].env.STAGING_GATE_KEY, '${{ secrets.STAGING_GATE_KEY }}');
  assert.equal(gated[2].env.CLOUDFLARE_ACCOUNT_ID, '${{ vars.CLOUDFLARE_ACCOUNT_ID }}');
  assert.equal(gated[2].env.BOOTSTRAP, '${{ needs.eligible.outputs.bootstrap }}');
  assert.match(read('docs/hosting-checks.md'), /administrator bypass disabled/);
});

test('CI dry runs with a separate exact Wrangler pin and publishes attempt-qualified artifacts only on main pushes', () => {
  const steps = ci.jobs.test.steps;
  const dry = steps.findIndex(step => step.run === 'node tools/deploy/deploy.mjs --dry-run');
  assert.ok(dry > steps.findIndex(step => step.run === 'npm test'));
  assert.equal(steps[dry - 1]['working-directory'], 'tools/deploy');
  assert.equal(steps[dry - 1].run, 'npm ci --ignore-scripts');
  assert.equal(steps[dry].env, undefined);
  assert.doesNotMatch(JSON.stringify(ci.jobs.test), /\bsecrets\b|STAGING_GATE_KEY|CLOUDFLARE_API_TOKEN/);
  const uploads = steps.filter(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(uploads.length, 2);
  for (const [i, [artifact, path]] of [['dist-cloudflare', 'dist-cloudflare/'], ['inventory', 'inventory.json']].entries()) {
    const step = uploads[i];
    assert.equal(step.uses, 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9');
    assert.deepEqual(step.with, {
      name: artifact + '-${{ github.sha }}-${{ github.run_attempt }}', path, 'retention-days': 7, 'if-no-files-found': 'error',
    });
    for (const [event_name, ref, expected] of [
      ['push', 'refs/heads/main', true], ['pull_request', 'refs/heads/main', false], ['push', 'refs/heads/other', false],
    ]) assert.equal(evaluate(step.if, { github: { event_name, ref } }), expected);
  }
  const deployPackage = JSON.parse(read('tools/deploy/package.json'));
  const rootPackage = JSON.parse(read('package.json'));
  assert.deepEqual(deployPackage.devDependencies, { wrangler: '4.173.1' });
  assert.equal(deployPackage.devDependencies.wrangler, rootPackage.devDependencies.wrangler);
});
