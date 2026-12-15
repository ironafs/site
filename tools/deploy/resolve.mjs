import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const shaPattern = /^[0-9a-f]{40}$/;
export const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const identityFields = ['sha', 'run_id', 'run_attempt', 'assets_artifact_id', 'inventory_artifact_id'];
const digits = /^[0-9]+$/;
const apiOrigin = 'https://api.github.com';

export function validateIdentity(identity) {
  for (const field of identityFields) {
    if (typeof identity[field] !== 'string' || !(field === 'sha' ? shaPattern : digits).test(identity[field])) {
      throw new Error('Invalid candidate ' + field);
    }
  }
}

export const sameIdentity = (a, b) => identityFields.every(field => a[field] === b[field]);

function numeric(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid candidate ' + field);
  return String(value);
}

export const loopbackURL = url =>
  ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);

export function github({ GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token, GITHUB_API_URL: base = apiOrigin } = process.env) {
  const url = new URL(base);
  if ((url.origin !== apiOrigin && !loopbackURL(url)) || url.href !== url.origin + '/') throw new Error('Invalid GitHub API origin');
  if (!/^[\w-]+\/[\w.-]+$/.test(repository ?? '') || !token) throw new Error('GitHub repository and token are required');
  const root = url.origin + '/repos/' + repository;
  return {
    repository,
    api(path) {
      return fetch(root + path, {
        redirect: 'manual', headers: {
          Authorization: 'Bearer ' + token,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });
    },
  };
}

async function json(client, path) {
  const response = await client.api(path);
  if (response.status !== 200) throw new Error('GitHub lookup failed (HTTP ' + response.status + ')');
  return response.json();
}

export async function mainHead(client) {
  const { object } = await json(client, '/git/ref/heads/main');
  if (typeof object?.sha !== 'string' || !shaPattern.test(object.sha)) throw new Error('Invalid candidate sha');
  return object.sha;
}

async function pages(client, path, field) {
  const all = [];
  for (let page = 1; ; page++) {
    const separator = path.includes('?') ? '&' : '?';
    const body = await json(client, path + separator + 'per_page=100&page=' + page);
    const items = body[field];
    if (!Array.isArray(items)) throw new Error('Invalid GitHub list response');
    all.push(...items);
    if (items.length < 100) return all;
  }
}

export async function resolveCandidate(client, expectedSha) {
  const sha = await mainHead(client);
  if (expectedSha !== undefined && expectedSha !== sha) return { deploy: false, sha, reason: 'The approved SHA is no longer the head of main.' };
  const runs = await pages(client, '/actions/workflows/ci.yml/runs?head_sha=' + sha, 'workflow_runs');
  const eligible = runs.filter(run =>
    run.path === '.github/workflows/ci.yml' && run.status === 'completed' && run.conclusion === 'success' &&
    run.event === 'push' && run.head_branch === 'main' && run.head_repository?.full_name === client.repository &&
    run.head_sha === sha);
  const identities = eligible.map(run => ({
    run_id: numeric(run.id, 'run_id'), run_attempt: numeric(run.run_attempt, 'run_attempt'),
  })).sort((a, b) => Number(b.run_id) - Number(a.run_id));
  for (const { run_id, run_attempt } of identities) {
    const artifacts = await pages(client, '/actions/runs/' + run_id + '/artifacts', 'artifacts');
    const named = prefix => artifacts.filter(artifact =>
      artifact.name === prefix + '-' + sha + '-' + run_attempt && artifact.expired === false);
    const assets = named('dist-cloudflare');
    const inventory = named('inventory');
    if (assets.length !== 1 || inventory.length !== 1) continue;
    const result = {
      deploy: true, sha, run_id, run_attempt,
      assets_artifact_id: numeric(assets[0].id, 'assets_artifact_id'),
      inventory_artifact_id: numeric(inventory[0].id, 'inventory_artifact_id'),
    };
    validateIdentity(result);
    return result;
  }
  return { deploy: false, sha, reason: 'The head of main has no successful CI attempt with both artifacts.' };
}

export function identityLines(candidate) {
  validateIdentity(candidate);
  return identityFields.map(field => field + '=' + candidate[field]).join('\n');
}

export function summary(message) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + '\n');
}

function refuseDeploy(reason) {
  summary(reason);
  appendFileSync(process.env.GITHUB_OUTPUT, 'deploy=false\n');
  return 0;
}

async function cli([mode, expectedSha, ...extra]) {
  const client = github();
  if (mode === '--head' && expectedSha === undefined) {
    console.log(await mainHead(client));
    return 0;
  }
  if (mode === '--approval' && typeof expectedSha === 'string' && shaPattern.test(expectedSha) && !extra.length) {
    const candidate = await resolveCandidate(client, expectedSha);
    if (!candidate.deploy) {
      summary(candidate.reason);
      return 0;
    }
    const identity = identityLines(candidate);
    summary('Candidate for manual approval\n\n```text\n' + identity + '\n```');
    console.log(identity);
    return 0;
  }
  if (mode !== undefined) throw new Error('Invalid resolver arguments');
  const { DEPLOY_MODE: modeFromJob, BOOTSTRAP: bootstrap = '', WORKFLOW_SHA: workflowSha } = process.env;
  if (!['auto', 'manual'].includes(modeFromJob)) throw new Error('Invalid deploy mode');
  if (!['true', 'false', ''].includes(bootstrap)) throw new Error('Invalid bootstrap flag');
  if (bootstrap === 'true' && modeFromJob !== 'manual') return refuseDeploy('Bootstrap requires a manual deploy.');
  if (bootstrap === 'true' && process.env.STAGING_BOOTSTRAP !== 'open') {
    return refuseDeploy('The staging bootstrap setting is closed.');
  }
  let approved;
  if (modeFromJob === 'manual') {
    approved = Object.fromEntries(identityFields.map(field => [field, process.env['APPROVED_' + field.toUpperCase()]]));
    validateIdentity(approved);
  }
  const candidate = await resolveCandidate(client, approved?.sha);
  if (!candidate.deploy) return refuseDeploy(candidate.reason);
  if (modeFromJob === 'auto' && candidate.sha !== workflowSha) {
    return refuseDeploy('The head of main differs from the workflow checkout. Its own workflow run can deploy it.');
  }
  if (approved && (!sameIdentity(candidate, approved) || await mainHead(client) !== approved.sha)) {
    return refuseDeploy('The approved CI candidate was superseded.');
  }
  const identity = identityLines(candidate);
  appendFileSync(process.env.GITHUB_OUTPUT, 'deploy=true\n' + identity + '\n');
  appendFileSync(process.env.GITHUB_OUTPUT, 'ready=true\n');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await cli(process.argv.slice(2)); }
  catch { console.error('Candidate resolution failed'); process.exitCode = 1; }
}
