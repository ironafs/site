<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Hosting on Cloudflare, part A2: the staging deploy pipeline

Part A2 of the move described in `docs/hosting.md` (A1, merged). A2 is
class S. It adds:
- the workflow that deploys `main` to a staging Worker;
- the tool that installs the staging zone rules;
- the gate that keeps staging closed to the public.

It deploys nothing by itself. The pipeline stays off until A3's rehearsal
(#12) passes.

## What A2 does not do

- It creates **no DNS record and no Workers route.**
  - `staging.ironafs.org` gets its record and its route in A3, as separate
    operations, with the routes read back before and after the first test
    deploy (#12).
  - The DNS record is the owner's step.
- It creates **nothing for `www`.** The `www` copies of Z1, Z2 and Z4 in
  `src/hosting/headers.mjs` are installed by B. Z3 is never installed for
  `www`.
- It does **not open staging.** Z5 (below) keeps it closed until A3 removes
  Z5.

## Names

| Thing | Value |
|---|---|
| Staging Worker | `ironafs-site-staging` |
| Production Worker (B) | `ironafs-site`, the name in `wrangler.jsonc` |
| GitHub environment | `staging`, with deployments allowed from `main` only |
| Ready gate | repository variable `STAGING_DEPLOY`; the pipeline deploys only when it is exactly `on` |
| Deploy credential | environment secret `CLOUDFLARE_API_TOKEN` |
| Account id | environment variable `CLOUDFLARE_ACCOUNT_ID` (not a secret) |
| Staging gate key | environment secret `STAGING_GATE_KEY` |

## The owner's steps

These are the owner's because they create credentials or send code to
Cloudflare. The controller writes each one out exactly, and the owner does
it:

1. Create the deploy token.
   - It is an account-owned API token with only *Account › Workers
     Scripts › Edit* on this account.
   - It has no zone permission, no DNS permission and no expiry beyond
     what the owner chooses.
   - It goes into the `staging` environment as `CLOUDFLARE_API_TOKEN`.
2. Create the `staging` environment with its branch rule (`main` only).
   Set `STAGING_DEPLOY` to `off`.
3. Generate the staging gate key (32 random bytes, hex) and store it as
   `STAGING_GATE_KEY`.
4. For the zone-rule install, create a separate short-lived token.
   - It has only the `ironafs.org` zone's *Transform Rules › Edit*, *Cache
     Rules › Edit* and *Zone WAF › Edit*, with a one-day expiry.
   - Run `tools/zone-rules.mjs apply` with it, or hand it to the
     controller's session through an environment variable that is never
     printed.
   - Delete the token afterwards.

**The deploy token is not a boundary.** It can deploy, replace or delete
any Worker on the account, including production's in B. Its blast radius
is the account's Workers, and the gates below are what limit its use.

**The quota is shared.** On the free plan, the 100,000 Worker requests a
day are counted across the account. Staging's policy requests come out of
the same allowance as production's after B. Z5 keeps staging's traffic to
the people holding the key.

## Zone rules

`src/hosting/headers.mjs` gains one rule, Z5. A2's tool installs Z1–Z5 for
`staging.ironafs.org` and nothing else.

| | Hostname | Condition | Phase | Action |
|---|---|---|---|---|
| Z5 | exactly `staging.ironafs.org` | the request has no `X-IronAFS-Staging` header equal to the gate key | request, firewall | block |

- **Why a key and not IP or country.** A3's non-US check needs a real non-US
  exit, and the tester's address changes with the exit. The key travels with
  the request:
  - `check-live` gains `--header-env NAME`, which sends `X-IronAFS-Staging`
    with the value of the environment variable `NAME`;
  - A3's browser probes set the same header.
- **The key is never in the repository.**
  - The tool reads it from `STAGING_GATE_KEY` when it renders Z5.
  - Every printed plan, diff or log shows it as `<gate key>`.
  - The read-back compares it in memory.
- **Blocked requests never reach the Worker,** so they cost no Worker
  request.
- **Z5 is not a security boundary.** It keeps staging out of search engines,
  analytics data and casual visits. Z3's `noindex` stays as well.

### The rules as Cloudflare rulesets

`tools/zone-rules.mjs` renders the staging rules from the data in
`src/hosting/headers.mjs`. It writes nothing by hand.

| Rule | Phase entry point | Expression | Action |
|---|---|---|---|
| Z1 | `http_response_headers_transform` | `(http.host eq "staging.ironafs.org" and http.response.code eq 404)` | `rewrite`, `set` the seven headers and `Cache-Control: no-store` |
| Z2 | `http_response_headers_transform` | `(http.host eq "staging.ironafs.org" and http.response.code in {307 308})` | `rewrite`, `set` the seven headers and `Cache-Control: no-cache` |
| Z3 | `http_response_headers_transform` | `(http.host eq "staging.ironafs.org" and not (http.request.uri.path eq "/privacy/analytics-policy" and http.response.code eq 429))` | `rewrite`, `set X-Robots-Tag: noindex` |
| Z4 | `http_request_cache_settings` | `(http.host eq "staging.ironafs.org" and http.request.uri.path eq "/privacy/analytics-policy")` | `set_cache_settings`, `cache: false` |
| Z5 | `http_request_firewall_custom` | `(http.host eq "staging.ironafs.org" and not any(http.request.headers["x-ironafs-staging"][*] eq "<gate key>"))` | `block` |

- **Identity.** Each rule carries `ref: "ironafs-staging-z<n>"`. Its
  description names the rule and says it is managed by
  `tools/zone-rules.mjs`.
- **Rendering is pure.** One function maps the module's data to these
  objects, and a golden test pins its output. A changed rule in
  `headers.mjs` changes the golden file in the same commit.
- **Free-plan limits** (checked when the tool runs, from the API's own
  error, never assumed): three response-header rules, one cache rule and
  one custom rule.

### `tools/zone-rules.mjs`

The subcommands are `plan`, `apply` and `verify`.
- `plan` and `verify` are read-only.
- The tool takes the zone id from `--zone` and the token from
  `CLOUDFLARE_ZONE_RULES_TOKEN`. It never reads any other credential, and
  never prints the token or the gate key.

1. **Read.** For each of the three phases, `GET` the zone's entry-point
   ruleset. A 404 means the phase has no rules yet.
2. **Refuse what it does not own.** If an entry point holds any rule whose
   `ref` does not start with `ironafs-`:
   - the tool stops with exit 2 and lists those rules (ref, description,
     expression);
   - it never replaces or reorders them.
   This keeps a rule the owner added in the dashboard from being dropped
   silently.
3. **Plan.** For each phase, show the rules to add, change or remove among
   its own refs, as a diff of the full rule objects (the gate key redacted).
   `plan` stops here, with exit 0 when nothing would change and 1 when
   something would.
4. **Apply.** `PUT` each phase's entry point with exactly the rendered rules
   for that phase, in the order Z1, Z2, Z3 for the transform phase.
   - Phases with no change are not written.
   - Removing a rule is only ever a rule with an `ironafs-staging-` ref that
     the rendered set no longer holds.
5. **Verify.** Read every phase back and compare each rule's `ref`,
   `expression`, `action`, `action_parameters` and `enabled` with the
   rendered rule, exactly. `apply` always ends with `verify`. Any difference
   is exit 1.

Its tests run against a loopback fake of the rulesets API that records
every request. They show that:
- `plan` and `verify` send only `GET`s;
- a foreign rule stops `apply` before any `PUT`;
- the gate key never appears in stdout, stderr or a thrown error;
- a read-back that differs in any one compared field exits 1;
- the request paths and bodies match Cloudflare's documented rulesets API.
  This is checked against the fake's fixtures, which quote the API
  reference with its link and the date read.

## The deploy pipeline

### CI publishes the candidate

On a `push` to `main` only, the `test` job uploads `dist-cloudflare/` as
the artifact `dist-cloudflare-<sha>`:
- the action is `actions/upload-artifact`, pinned by commit SHA;
- retention is 7 days;
- hidden files are included, because `_headers` must be.

The job holds no secret, and pull requests upload nothing.

### `.github/workflows/deploy-staging.yml`

```
on:
  workflow_run:
    workflows: [ci]
    types: [completed]
permissions: {}
```

**Job `eligible`.** It runs with no secret and no environment. Its
permissions are `actions: read` and `contents: read`. Each check below is
its own step, and the job's output is the SHA and run id, or nothing:
- `github.event.workflow_run.conclusion == 'success'`;
- `event == 'push'`;
- `head_repository.full_name == github.repository`;
- `head_branch == 'main'`;
- `vars.STAGING_DEPLOY == 'on'`;
- the run's `head_sha` equals the current head of `main`, read from the API.
  An older SHA is not eligible: only the newest commit on `main` deploys.

**Job `deploy`.** It `needs: eligible` and runs only when that output is
set.
- `environment: staging`. GitHub's own branch rule also refuses any ref but
  `main`.
- Concurrency: group `deploy-staging`, `cancel-in-progress: false`. A
  running deploy finishes. A newer pending run replaces an older pending
  one, so the newest eligible SHA is the one kept.
- Permissions: `actions: read`, `contents: read`.

Its steps:
1. **Check out exactly the SHA,** with `persist-credentials: false`.
2. **Download the artifact** `dist-cloudflare-<sha>` from the run id with
   `gh run download`, using `GITHUB_TOKEN`. Confirm through the API that the
   run's `head_sha` is the SHA.
3. **Check the artifact:**
   - every entry is a regular file or directory, with no symlink;
   - `_headers` is present, and `_worker.js`, `_routes.json` and
     `_redirects` are absent;
   - no file is over 25 MiB, and there are no more than 20,000 files.
4. **Install `wrangler` on its own.** Run `npm ci --ignore-scripts` in
   `tools/deploy/`.
   - That directory's `package.json` and lock file pin only
     `wrangler` 4.173.1, the same version as the root.
   - A build test checks that the two pins match.
   - The root `npm ci` and the root's scripts never run in this job, and no
     file from the artifact is executed.
5. **Write the validated staging configuration.**
   `tools/deploy/staging-config.mjs`, from the checked-out SHA:
   - reads `wrangler.jsonc`;
   - sets `name` to `ironafs-site-staging` and `assets.directory` to the
     downloaded artifact;
   - writes the result to a temporary file;
   - refuses, with exit 1, if the result has `routes`, `route`, `env`,
     `workers_dev: true`, `preview_urls: true`, any binding but `ASSETS`,
     or a `main` other than `worker/index.mjs`.
6. **Freshness, again.** Read the head of `main`. If it is no longer the
   SHA, stop with success and a notice: a newer run will deploy.
7. **Deploy.** `wrangler deploy --config <temporary file> --tag <sha>
   --message <sha>`.
   - `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are set for this
     step only.
   - `WRANGLER_SEND_METRICS=false`.
   - `HOME` is a fresh temporary directory, so no cached login is used.
   - The step records the version id that `wrangler` prints. A missing id
     fails the step.
8. **Check staging.** Run `node tools/check-live.mjs --staging
   --header-env STAGING_GATE_KEY https://staging.ironafs.org`.
   - There is no `--expect-country`. The runner's location is not
     guaranteed, so the check relies on the policy probes agreeing and on
     the spoof probes. The job summary records which body was served.
   - Exit 1 fails the job.
   - Exit 3 (rate limiting only) is a warning.
   - The job summary records the SHA, the version id and `check-live`'s
     result.

**No automatic rollback.** Staging carries no visitors. A failed check
leaves the deployed version in place and the job red. The owner, or the
next good commit, replaces it. B designs production's rollback.

### What deploying does to routes

Since `wrangler.jsonc` has no routes, `wrangler deploy` is expected to
leave the dashboard route of A3 in place. This is A3's measurement, not a
fact this design assumes:
- A3 reads the routes back before and after its first deploy, using the
  same command and token scope as this job;
- `STAGING_DEPLOY` stays `off` unless the route survives (#12).

## Tests in A2's code

Each requirement has a build test that fails without it:

- **Workflow shape** (`tests/build/deploy-workflow.test.mjs`, parsing the
  YAML with the repository's existing approach):
  - the trigger and `permissions: {}`;
  - each eligibility condition is its own step, and removing any one fails
    the test;
  - `deploy` needs `eligible`, uses the `staging` environment and the
    concurrency group;
  - every checkout has `persist-credentials: false`;
  - every action is pinned by a 40-character SHA;
  - the secrets appear only in the deploy and check steps;
  - no `npm ci` without `--ignore-scripts`, and no `npm run`, in `deploy`.
- **CI artifact:**
  - the upload step is conditioned on `push` to `main`;
  - its name includes the SHA;
  - it includes hidden files.
- **Staging configuration:** every refusal in step 5, plus a golden of the
  written file.
- **Artifact check:** each refusal in step 3, on fixture trees.
- **Pins:** `tools/deploy` and the root pin the same `wrangler`.
- **Zone rules:** the golden rendering, and the fake-API tests above.
- **`check-live --header-env`:**
  - the header is sent on every probe;
  - it is never printed;
  - an unset variable exits 1 before any request.
- **Dry run in CI:** `wrangler deploy --dry-run --outdir <tmp>` on the
  validated staging configuration, with no credentials. It shows the Worker
  bundles from the checked files and the config is accepted.

## Repository text

- `AGENTS.md`: the deploy workflow exists, is off until A3, and holds the
  repository's only credential.
- `REUSE.toml`: covers `tools/deploy/**` (and `docs/hosting-a2.md`, which
  also carries its own header).
- `docs/hosting-checks.md`: "Checked inputs" names the artifact and the
  deploy job's sources.
- `SECURITY.md`: the deploy credential exists and what it can reach, in one
  sentence. That is public by default and names no value.

## Requirements carried from A1, and where each is met

| A1 requirement for A2 | Where |
|---|---|
| The deploy job is separate from the build; build and test hold no secret | CI publishes the candidate; `deploy` is a separate workflow |
| The artifact is bound to the checked SHA | Artifact name and run `head_sha` check (steps 2 and 3) |
| A separately installed, pinned `wrangler` | Step 4 |
| A validated staging-only configuration | Step 5 |
| No build hook or artifact-provided executable runs | Steps 3 and 4; the workflow test |
| Gates: CI success, `push`, this repository, `main`, exact `head_sha` | Job `eligible` |
| Eligibility before the concurrency group; the newest eligible SHA kept; freshness right before upload | Job `eligible`; the concurrency group; step 6 |
| A ready gate, off until A3 passes | `STAGING_DEPLOY` |
| Install Z1–Z4 exactly as A1 defines them; no `www` rule before B | `tools/zone-rules.mjs`, staging rules only |
| The token is not a boundary | "The owner's steps" |
| The quota is shared | "The owner's steps"; Z5 |

## Requirements carried to A3 (#12)

- Create the DNS record and the route for `staging.ironafs.org`, and read
  the routes back before and after the first deploy. Turn `STAGING_DEPLOY`
  on only if the route survives.
- Install the zone rules with `tools/zone-rules.mjs apply`, and keep the
  `verify` output.
- Run every probe with the gate key. Remove Z5 only after a fresh request
  through a real non-US exit returns `opt-in`, and a request with a forged
  US country header does as well.
- Record the deploy job's version id with every measurement.
