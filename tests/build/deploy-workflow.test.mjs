import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { command, root } from '../fixtures/deploy.mjs';

const read = file => readFileSync(join(root, file), 'utf8');
const workflow = parse(read('.github/workflows/deploy.yml'));
const productionWorkflow = () => parse(read('.github/workflows/deploy-production.yml'));
const ci = parse(read('.github/workflows/ci.yml'));
const { identify, deploy } = workflow.jobs;
const publish = deploy.steps.at(-1);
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

test('only a dispatch with a required SHA can start the two scoped jobs', () => {
  assert.deepEqual(workflow.on, { workflow_dispatch: { inputs: { sha: { type: 'string', required: true } } } });
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(Object.keys(workflow.jobs).sort(), ['deploy', 'identify']);
  assert.equal(identify['timeout-minutes'], 5);
  assert.equal(identify.environment, undefined);
  assert.equal(identify.concurrency, undefined);
  assert.equal(deploy['timeout-minutes'], 15);
  assert.equal(deploy.needs, 'identify');
  assert.equal(deploy.environment, 'staging');
  assert.deepEqual(deploy.concurrency, { group: 'deploy-staging', 'cancel-in-progress': false });
  for (const job of [identify, deploy]) {
    assert.deepEqual(job.permissions, { actions: 'read', contents: 'read' });
    for (const step of job.steps) assert.doesNotMatch(step.run ?? '', /\$\{\{/);
  }
});

test('the first step refuses every attempt except the first', async () => {
  const first = deploy.steps[0];
  assert.deepEqual(first.env, { ATTEMPT: '${{ github.run_attempt }}' });
  assert.equal(first.run, 'test "$ATTEMPT" = 1');
  assert.equal(first.if, undefined);
  assert.equal(first['continue-on-error'], undefined);
  for (const ATTEMPT of ['1', '2', '11', '', '01']) {
    const result = await command('bash', ['-e', '-c', first.run], { env: { ATTEMPT } });
    assert.equal(result.code, ATTEMPT === '1' ? 0 : 1);
  }
});

test('checkout and Node use the trusted workflow commit and the candidate uses the identified SHA', () => {
  const checkout = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
  for (const [job, offset] of [[identify, 0], [deploy, 1]]) {
    const trusted = job.steps[offset];
    assert.equal(trusted.uses, checkout);
    assert.deepEqual(trusted.with, { ref: '${{ github.sha }}', path: 'trusted', 'persist-credentials': false });
    const setup = job.steps[offset + 1];
    assert.equal(setup.uses, 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce');
    assert.deepEqual(setup.with, { 'node-version-file': 'trusted/.nvmrc', 'package-manager-cache': false });
  }
  assert.equal(deploy.steps[3].uses, checkout);
  assert.deepEqual(deploy.steps[3].with, {
    ref: '${{ needs.identify.outputs.sha }}', path: 'candidate-src', 'persist-credentials': false,
  });
});

test('the five resolver outputs reach the deploy command only through its environment', () => {
  assert.equal(identify.steps.length, 3);
  const resolve = identify.steps.at(-1);
  assert.equal(resolve.run, 'node trusted/tools/deploy/resolve.mjs');
  assert.deepEqual(resolve.env, { SHA: '${{ inputs.sha }}', GITHUB_TOKEN: '${{ github.token }}' });
  assert.deepEqual(Object.keys(identify.outputs).sort(), Object.keys(fields).sort());
  assert.match(publish.run, /^node trusted\/tools\/deploy\/deploy\.mjs /);
  for (const [field, variable] of Object.entries(fields)) {
    assert.equal(identify.outputs[field], '${{ steps.' + resolve.id + '.outputs.' + field + ' }}');
    assert.equal(publish.env[variable], '${{ needs.identify.outputs.' + field + ' }}');
    assert.ok(publish.run.includes('--' + field.replaceAll('_', '-') + ' "$' + variable + '"'));
  }
});

test('the isolated install runs no scripts and only the deploy command receives Cloudflare secrets', () => {
  assert.equal(deploy.steps.length, 6);
  const install = deploy.steps[4];
  assert.equal(install.run, 'npm ci --ignore-scripts');
  assert.equal(install['working-directory'], 'trusted/tools/deploy');
  const withoutDeploy = JSON.stringify(workflow, (_, value) => value === publish ? undefined : value);
  assert.doesNotMatch(withoutDeploy, /\bsecrets\b|CLOUDFLARE_/i);
  assert.equal(publish.env.GITHUB_TOKEN, '${{ github.token }}');
  assert.equal(publish.env.CLOUDFLARE_API_TOKEN, '${{ secrets.CLOUDFLARE_API_TOKEN }}');
  assert.equal(publish.env.CLOUDFLARE_ACCOUNT_ID, '${{ secrets.CLOUDFLARE_ACCOUNT_ID }}');
  assert.equal(JSON.stringify(publish).match(/secrets\./gi).length, 2);
});

test('the permanent production workflow only accepts a required SHA dispatch', () => {
  const production = productionWorkflow();
  assert.equal(production.name, 'deploy production');
  assert.deepEqual(Object.keys(production).sort(), Object.keys(workflow).sort());
  assert.deepEqual(production.on, { workflow_dispatch: { inputs: { sha: { type: 'string', required: true } } } });
  assert.deepEqual(production.permissions, {});
  assert.deepEqual(Object.keys(production.jobs).sort(), ['deploy', 'identify']);
  assert.deepEqual(production.jobs.identify, identify);
});

test('production deploy is gated and serialized separately from staging', () => {
  const job = productionWorkflow().jobs.deploy;
  assert.equal(job.environment, 'production');
  assert.deepEqual(job.concurrency, { group: 'deploy-production', 'cancel-in-progress': false });
  for (const key of ['runs-on', 'timeout-minutes', 'permissions', 'needs']) assert.deepEqual(job[key], deploy[key]);
});

test('production deploy refuses reruns before checkout', async () => {
  const first = productionWorkflow().jobs.deploy.steps[0];
  assert.deepEqual(first, deploy.steps[0]);
  for (const ATTEMPT of ['1', '2', '11', '', '01']) {
    const result = await command('bash', ['-e', '-c', first.run], { env: { ATTEMPT } });
    assert.equal(result.code, ATTEMPT === '1' ? 0 : 1);
  }
});

test('production deploy uses the same pinned checkouts, Node and isolated install', () => {
  const { steps } = productionWorkflow().jobs.deploy;
  assert.deepEqual(steps.slice(1, -1), deploy.steps.slice(1, -1));
});

test('production workflow has only the checked deploy path with all five identity fields and final-step secrets', () => {
  const production = productionWorkflow();
  const step = production.jobs.deploy.steps.at(-1);
  const withoutPublish = JSON.stringify(production, (_, value) => value === step ? undefined : value);
  assert.doesNotMatch(withoutPublish, /\bsecrets\b|CLOUDFLARE_/i);
  assert.deepEqual(production.jobs.deploy, {
    ...deploy, environment: 'production', concurrency: { group: 'deploy-production', 'cancel-in-progress': false },
    steps: [...deploy.steps.slice(0, -1), {
      ...publish,
      run: publish.run.replace('tools/deploy/deploy.mjs ', 'tools/deploy/deploy.mjs --production '),
    }],
  });
});

test('CI dry runs with a separate exact Wrangler pin and publishes attempt-qualified artifacts only on main pushes', () => {
  const steps = ci.jobs.test.steps;
  const dry = steps.findIndex(step => step.run === 'node tools/deploy/deploy.mjs --dry-run');
  assert.ok(dry > steps.findIndex(step => step.run === 'npm test'));
  assert.equal(steps[dry - 1]['working-directory'], 'tools/deploy');
  assert.equal(steps[dry - 1].run, 'npm ci --ignore-scripts');
  assert.equal(steps[dry].env, undefined);
  assert.doesNotMatch(JSON.stringify(ci.jobs.test), /\bsecrets\b|CLOUDFLARE_/);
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

test('CI runs the production dry run immediately after staging and before both uploads without secrets', () => {
  const steps = ci.jobs.test.steps;
  const staging = steps.findIndex(step => step.run === 'node tools/deploy/deploy.mjs --dry-run');
  const production = steps.findIndex(step => step.run === 'node tools/deploy/deploy.mjs --dry-run --production');
  assert.equal(production, staging + 1);
  for (const step of [steps[staging], steps[production]]) {
    assert.equal(step.env, undefined);
    assert.equal(step.if, undefined);
    assert.equal(step['continue-on-error'], undefined);
  }
  for (const [index, step] of steps.entries()) {
    if (step.uses?.startsWith('actions/upload-artifact@')) assert.ok(index > production);
  }
  assert.doesNotMatch(JSON.stringify(ci), /\bsecrets\b|CLOUDFLARE_/i);
});
