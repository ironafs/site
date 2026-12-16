import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const shaPattern = /^[0-9a-f]{40}$/;
export const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const identityFields = ['sha', 'run_id', 'run_attempt', 'assets_artifact_id', 'inventory_artifact_id'];
const digits = /^[0-9]+$/;
const apiOrigin = 'https://api.github.com';

export class ResolutionError extends Error {}

export function validateIdentity(identity) {
  for (const field of identityFields) {
    if (typeof identity[field] !== 'string' || !(field === 'sha' ? shaPattern : digits).test(identity[field])) {
      throw new ResolutionError('Invalid candidate ' + field);
    }
  }
}

export const sameIdentity = (a, b) => identityFields.every(field => a[field] === b[field]);

function numeric(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) throw new ResolutionError('Invalid candidate ' + field);
  return String(value);
}

export const loopbackURL = url =>
  ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);

export function github({ GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token, GITHUB_API_URL: base = apiOrigin } = process.env) {
  const url = new URL(base);
  if ((url.origin !== apiOrigin && !loopbackURL(url)) || url.href !== url.origin + '/') throw new ResolutionError('Invalid GitHub API origin');
  if (!/^[\w-]+\/[\w.-]+$/.test(repository ?? '') || !token) throw new ResolutionError('GitHub repository and token are required');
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
  if (response.status !== 200) throw new ResolutionError('GitHub lookup failed (HTTP ' + response.status + ')');
  try { return await response.json(); }
  catch { throw new ResolutionError('Invalid GitHub JSON response'); }
}

async function mainHead(client) {
  const { object } = await json(client, '/git/ref/heads/main');
  if (typeof object?.sha !== 'string' || !shaPattern.test(object.sha)) throw new ResolutionError('Invalid candidate sha');
  return object.sha;
}

async function pages(client, path, field) {
  const all = [];
  for (let page = 1; ; page++) {
    const separator = path.includes('?') ? '&' : '?';
    const body = await json(client, path + separator + 'per_page=100&page=' + page);
    const items = body[field];
    if (!Array.isArray(items)) throw new ResolutionError('Invalid GitHub list response');
    all.push(...items);
    if (items.length < 100) return all;
  }
}

export async function resolveCandidate(client, expectedSha) {
  if (process.env.GITHUB_REF !== 'refs/heads/main') throw new ResolutionError('Deploys require refs/heads/main');
  if (!shaPattern.test(expectedSha ?? '')) throw new ResolutionError('Invalid dispatch SHA');
  if (process.env.GITHUB_SHA !== expectedSha) throw new ResolutionError('The workflow commit differs from the dispatch SHA');
  const sha = await mainHead(client);
  if (expectedSha !== sha) throw new ResolutionError('The dispatch SHA is no longer the head of main');
  const runs = await pages(client, '/actions/workflows/ci.yml/runs?head_sha=' + sha, 'workflow_runs');
  const latest = new Map();
  for (const run of runs) {
    const previous = latest.get(run.id);
    if (!previous || run.run_attempt > previous.run_attempt) latest.set(run.id, run);
  }
  const eligible = [...latest.values()].filter(run =>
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
      sha, run_id, run_attempt,
      assets_artifact_id: numeric(assets[0].id, 'assets_artifact_id'),
      inventory_artifact_id: numeric(inventory[0].id, 'inventory_artifact_id'),
    };
    validateIdentity(result);
    if (await mainHead(client) !== sha) throw new ResolutionError('The head of main moved during resolution');
    return result;
  }
  if (!eligible.length) throw new ResolutionError('The head of main has no successful CI push run');
  throw new ResolutionError('Expected exactly one unexpired artifact of each kind for the latest CI attempt');
}

function identityLines(candidate) {
  return identityFields.map(field => field + '=' + candidate[field]).join('\n');
}

export function summary(message) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 2) throw new ResolutionError('Invalid resolver arguments');
    const identity = identityLines(await resolveCandidate(github(), process.env.SHA));
    summary('Candidate for approval\n\n```text\n' + identity + '\n```');
    appendFileSync(process.env.GITHUB_OUTPUT, identity + '\n');
  } catch (error) {
    console.error(error instanceof ResolutionError ? error.message : 'Candidate resolution failed');
    process.exitCode = 1;
  }
}
