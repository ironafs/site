<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Hosting on Cloudflare, part A2: the staging deploy pipeline

Part A2 of the move described in `docs/hosting.md` (A1, merged). A2 is
class S. It adds:
- the workflow that deploys `main` to a staging Worker;
- the tool that installs the staging zone rules;
- the gate that keeps staging closed to the public.

It deploys nothing by itself. Automatic deploys stay off until A3's
rehearsal (#12) passes.

## What A2 does not do

- It creates **no DNS record and no Workers route.**
  - `staging.ironafs.org` gets its record and its route in A3, as separate
    operations (#12).
  - The DNS record is the owner's step.
- It creates **nothing for `www`.** The `www` copies of Z1, Z2 and Z4 in
  `src/hosting/headers.mjs` are installed by B. Z3 is never installed for
  `www`.
- It does **not open staging.** Z5 (below) keeps it closed. Removing Z5 is
  a later reviewed change (see "Retiring Z5").
- It claims **no live Cloudflare behaviour as fact.** Every platform
  behaviour this design relies on is listed under "Measured in A3". The
  automatic pipeline stays off until each one is measured.

## Names

| Thing | Value |
|---|---|
| Staging Worker | `ironafs-site-staging` |
| Production Worker (B) | `ironafs-site`, the name in `wrangler.jsonc` |
| CI workflow | `.github/workflows/ci.yml`, workflow name `ci` |
| Deploy workflow | `.github/workflows/deploy-staging.yml` |
| GitHub environments | `staging`, for automatic deploys; `staging-manual`, for the owner's dispatched deploys, with the owner as required reviewer. Both allow only `main`. |
| Ready gate | repository variable `STAGING_DEPLOY`. Automatic deploys run only when it is exactly the lowercase string `on`, compared case-sensitively in a shell step. |
| Deploy credential | environment secret `CLOUDFLARE_API_TOKEN`, in both environments |
| Account id | environment variable `CLOUDFLARE_ACCOUNT_ID` (not a secret) |
| Staging gate key | environment secret `STAGING_GATE_KEY`, in both environments |

## The owner's steps

These are the owner's because they create credentials or send code to
Cloudflare. The controller writes each one out exactly, and the owner does
it:

1. **Create the deploy token.**
   - It is an account-owned API token with only *Account › Workers
     Scripts › Edit* on this account.
   - Whether that one permission is enough for a deploy with static assets
     is measured in A3 (M-A). If it is not, the measurement names the extra
     permission and this table is amended in a reviewed change.
   - It goes into both environments as `CLOUDFLARE_API_TOKEN`.
2. **Create the two environments** with their branch rule (`main` only),
   and `staging-manual`'s required reviewer. Set `STAGING_DEPLOY` to
   `off`.
3. **Generate the gate key** (32 random bytes, hex) and store it in both
   environments as `STAGING_GATE_KEY`.
4. **Create the zone-rules token** for the install. It is a separate
   short-lived token:
   - it has only the `ironafs.org` zone's *Transform Rules › Edit*, *Cache
     Rules › Edit* and *Zone WAF › Edit* permissions, with a one-day
     expiry;
   - the owner runs `tools/zone-rules.mjs apply` with it, or hands it to the
     controller's session through an environment variable that is never
     printed;
   - it is deleted afterwards.

**The deploy token is not a boundary.** It can deploy, replace or delete
any Worker on the account, including production's in B. Its blast radius
is the account's Workers. The gates below are what limit its use.

**The quota is shared.** On the free plan, the 100,000 Worker requests a
day are counted across the account. After B, staging's policy requests
come out of the same allowance as production's. Z5 keeps staging's traffic
to the people holding the key.

## Zone rules

`src/hosting/headers.mjs` gains one rule, Z5. A2's tool installs Z1–Z5 for
`staging.ironafs.org` and nothing else.

| | Hostname | Condition | Phase | Action |
|---|---|---|---|---|
| Z5 | exactly `staging.ironafs.org` | the request has no `X-IronAFS-Staging` header equal to the gate key | request, firewall | block |

**Why a key and not IP or country.** A3's non-US check needs a real non-US
exit, and the tester's address changes with the exit. The key travels with
the request:
- `check-live` gains `--header-env NAME`, which sends `X-IronAFS-Staging`
  with the value of the environment variable `NAME`;
- A3's browser probes set the header only on requests to exactly
  `https://staging.ironafs.org`, through request interception for that
  origin. They never set it as a context-wide extra header, which would also
  send it to third parties.

**Blocked requests never reach the Worker,** so they cost no Worker
request.

**Z5 is not a security boundary.** It keeps staging out of search engines,
analytics data and casual visits. Z3's `noindex` stays as well.

### Keeping the key out of every output

The key is never in the repository, and fixtures use synthetic keys.
- **Diagnostics are built only from allowlisted fields:** phase, rule id,
  `ref`, description, the name of the field that differs, and the HTTP
  status and Cloudflare error code of a failed call.
- Rule expressions, action parameters, request bodies and raw API error
  messages are never printed. Any of them can contain the key, or an old key
  after a rotation.
- Comparisons that involve expressions are done in memory.
- A test runs every path of the tool, including refusals and API errors that
  echo the request, with a synthetic key. It fails if the key appears in
  stdout, stderr, a thrown error or a written file.

### The rules as Cloudflare rulesets

`tools/zone-rules.mjs` renders the staging rules from the data in
`src/hosting/headers.mjs`. Nothing is written by hand.

| Rule | Phase entry point | Expression | Action |
|---|---|---|---|
| Z5 | `http_request_firewall_custom` | `(http.host eq "staging.ironafs.org" and not any(http.request.headers["x-ironafs-staging"][*] eq "<gate key>"))` | `block` |
| Z4 | `http_request_cache_settings` | `(http.host eq "staging.ironafs.org" and http.request.uri.path eq "/privacy/analytics-policy")` | `set_cache_settings`, `cache: false` |
| Z1 | `http_response_headers_transform` | `(http.host eq "staging.ironafs.org" and http.response.code eq 404)` | `rewrite`, `set` the seven headers and `Cache-Control: no-store` |
| Z2 | `http_response_headers_transform` | `(http.host eq "staging.ironafs.org" and http.response.code in {307 308})` | `rewrite`, `set` the seven headers and `Cache-Control: no-cache` |
| Z3 | `http_response_headers_transform` | `(http.host eq "staging.ironafs.org" and not (http.request.uri.path eq "/privacy/analytics-policy" and http.response.code eq 429))` | `rewrite`, `set X-Robots-Tag: noindex` |

- **Identity.** Each rule carries an exact managed `ref`:
  `ironafs-staging-z1` to `ironafs-staging-z5`.
  - The tool owns exactly these five refs, plus the refs on its retired
    list, which starts empty.
  - No other ref is ever created, changed or deleted, including any other
    `ironafs-` ref, such as B's `www` rules.
- **Rendering is pure.** One function maps the module's data to these
  objects, and a golden test pins its output. A changed rule in
  `headers.mjs` changes the golden file in the same commit.
- **The platform accepts these expressions, actions and limits.** This is
  measured in A3 (M-B). The tool reports Cloudflare's own error code if a
  write is refused.

### `tools/zone-rules.mjs`

The subcommands are `plan`, `apply` and `verify`.
- `plan` and `verify` are read-only.
- The tool takes the zone id from `--zone` and the token from
  `CLOUDFLARE_ZONE_RULES_TOKEN`. It never reads any other credential.

**It writes single rules, never whole phases.** A phase-level `PUT`
replaces every rule in the phase, including rules added after the tool
read it. So the tool:
- adds a rule with the rule-level "create a rule" call, at an explicit
  position;
- changes a rule with "update a rule" by its Cloudflare rule id;
- deletes a retired rule with "delete a rule" by its id;
- creates an entry point only when it is missing, with the "create
  entry-point ruleset" call, holding only the managed rules for that phase.

Rules it does not own are never sent in any request. Each call is quoted
in the test fixtures, with a link to Cloudflare's rulesets API reference and
the date it was read.

The steps:
1. **Read.** For each phase, `GET` the zone's entry-point ruleset.
   - Only the documented "entry point not found" answer means the phase has
     no rules. Its status and error code are recorded in the fixtures from
     the API reference and checked in A3 (M-B).
   - Any other error stops the tool with exit 1, before any write.
2. **Check identities.** Stop with exit 2, listing allowlisted fields only,
   if:
   - a managed ref appears more than once in a phase;
   - a managed ref appears in the wrong phase;
   - a rule has no ref but its description claims to be managed by this
     tool.
   Foreign rules are listed (ref, description, rule id) as a notice and left
   alone.
3. **Plan.** Compare an ordered projection of each managed rule with the
   rendered rule. The projection is `ref`, `description`, `expression`,
   `action`, `action_parameters` and `enabled` (absent means `true`), in
   phase order. Server-managed fields (`id`, `version`, `last_updated`) are
   not compared.
   - Show what would be added, changed, moved or retired, by ref and field
     name only.
   - `plan` stops here, with exit 0 when nothing would change and 1 when
     something would.
4. **Apply,** in this order: Z5 first (the gate), then Z4, then Z1–Z3.
   - Before each phase's writes, re-read that phase and repeat steps 2–3 on
     the fresh read.
   - Any failed call stops the tool with exit 1. A partial apply is safe to
     rerun: it converges, because each call is idempotent on the managed
     refs.
   - Z5 is in place before any other staging rule, so the hostname is never
     reachable without the gate.
5. **Verify.** Read every phase back. Check:
   - each managed ref appears exactly once, in its phase, in the rendered
     order, and matches the projection;
   - no retired ref remains;
   - the foreign rules listed in step 2 are still present and unchanged by
     id and version.
   `apply` always ends with `verify`. Any difference is exit 1.

Its tests run against a loopback fake of the rulesets API that records
every request. They show that:
- `plan` and `verify` send only `GET`s;
- no request ever carries a foreign rule;
- a foreign rule added between the read and the write survives (the fake
  adds one mid-run);
- a duplicate or misplaced managed ref stops the tool before any write;
- a failure on the third call leaves a state that a second `apply`
  completes;
- a read-back that differs in any one projected field, or in order, exits 1;
- an unexpected error status on read exits 1 with no write;
- the key-leak test above passes.

## The deploy pipeline

### CI publishes the candidate

On a `push` to `main` only, the `test` job uploads the `dist-cloudflare/`
directory as the artifact `dist-cloudflare-<sha>`:
- the action is `actions/upload-artifact`, pinned by commit SHA;
- retention is 7 days;
- `if-no-files-found: error`.

The site has no dot-files in `dist-cloudflare/`. A build test fails if one
appears, so hidden-file handling never decides what ships. The job holds no
secret, and pull requests upload nothing.

### The candidate resolver: `tools/deploy/resolve.mjs`

Every decision about what to deploy is made by this one script, so it can
be tested against a fake GitHub API. It reads:
- the current head of `main`;
- that commit's runs of the `ci` workflow (by workflow file path, event
  `push`, this repository);
- their artifacts.

It prints one line of JSON, with either `{"deploy": false, "reason": …}` or
`{"deploy": true, "sha": …, "run_id": …, "artifact": …}`.

It answers `deploy: true` only when all of these hold:
- the head of `main` has a completed `ci` run with conclusion `success`,
  event `push`, `head_repository` equal to this repository and `head_sha`
  equal to that head;
- that run has exactly one artifact named `dist-cloudflare-<head>`, not
  expired.

It never takes the SHA from the triggering event. The event only decides
whether to look. So whichever run reaches the deploy job, it deploys the
current head's candidate, whatever order the runs queued in. If the head
has no successful run yet, the answer is `deploy: false`, and that head's
own CI completion triggers a later run.

### `.github/workflows/deploy-staging.yml`

```
on:
  workflow_run:
    workflows: [ci]
    types: [completed]
  workflow_dispatch:
permissions: {}
```

**Job `eligible`.** No secret, no environment, `timeout-minutes: 5`.
Permissions are `actions: read` and `contents: read`. It is one shell step
with `set -euo pipefail`, which writes its output only as its last command:
- **For `workflow_run`:**
  - `github.event.workflow_run.path` is `.github/workflows/ci.yml`;
  - `event` is `push`;
  - `head_repository.full_name` is this repository;
  - `head_branch` is `main`;
  - `STAGING_DEPLOY` is exactly `on`.
  These are read from the event payload as data, through environment
  variables, never interpolated into the script.
- **For `workflow_dispatch`:** only that the ref is `refs/heads/main`. This
  path ignores `STAGING_DEPLOY`. It is the owner's, and it goes through
  `staging-manual`'s required review.

The output is `mode` (`auto` or `manual`) when every check passed, and
nothing otherwise. A failed command fails the job, and a failed or skipped
`eligible` job means `deploy` does not run.

**Job `deploy`.**
- It `needs: eligible` and runs only `if: needs.eligible.outputs.mode !=
  ''`.
- `environment`: `staging` for `auto`, `staging-manual` for `manual`.
  - The environments' branch rules see the default branch on
    `workflow_run`. That is a guard for `workflow_dispatch` only, not
    for the upstream event, whose checks are in `eligible`.
- Concurrency: group `deploy-staging`, `cancel-in-progress: false`. Its
  only job is to keep two deploys from running at once. Which commit
  deploys is decided inside the group, by the resolver.
- `timeout-minutes: 15`.
- Permissions: `actions: read`, `contents: read`.

Its steps, each after the first conditioned on the resolver's answer:
1. **Resolve** (`id: candidate`). Check out `main` at the workflow's own
   commit, with `persist-credentials: false`, and run
   `node tools/deploy/resolve.mjs`.
   - It uses `GITHUB_TOKEN`. No secret is set.
   - With `deploy: false`, the job ends successfully, with the reason in the
     job summary. Every later step has `if:
     steps.candidate.outputs.deploy == 'true'`.
2. **Lay out the candidate,** in a new, empty directory
   `$RUNNER_TEMP/candidate`:
   - Check out exactly the resolved SHA, with `persist-credentials: false`,
     into `$RUNNER_TEMP/checkout`.
   - Copy only the files listed in `docs/hosting-checks.md` "Checked
     inputs" (`worker/index.mjs`, `src/hosting/headers.mjs`,
     `src/hosting/policy.mjs`) to the same relative paths under
     `candidate/`.
   - Download the artifact with `gh run download <run_id> --repo
     <repository> --name dist-cloudflare-<sha> --dir
     $RUNNER_TEMP/candidate/assets`, into a directory that did not exist
     before.
3. **Check the assets** in `candidate/assets`:
   - every entry is a regular file or directory, with no symlink and no
     dot-file;
   - `_headers` is a regular file;
   - `_worker.js`, `_routes.json` and `_redirects` are absent;
   - no file is over 25 MiB, and there are no more than 20,000 files;
   - the HTML files listed in the checkout's build inventory are present;
   - no file was written outside `candidate/assets` (checked by listing
     `candidate/` and `$RUNNER_TEMP/checkout` against what step 2 created).
4. **Install `wrangler` on its own.** Run `npm ci --ignore-scripts` in
   `$RUNNER_TEMP/checkout/tools/deploy/`. That directory's `package.json`
   pins exactly `wrangler` 4.173.1, with no range, and its lock file pins
   every dependency's integrity. The root `npm ci` and the root's scripts
   never run in this job.
5. **Write the configuration.** `tools/deploy/staging-config.mjs`, run from
   the checkout, writes `candidate/wrangler.json` from an allowlist:
   - `name`: `ironafs-site-staging`;
   - `main`: `worker/index.mjs`, resolved relative to the config file, so it
     points at `candidate/worker/index.mjs`;
   - `compatibility_date`, copied from the checked `wrangler.jsonc`;
   - `assets`: `directory` `./assets`, `binding` `ASSETS`, and
     `not_found_handling`, `html_handling` and `run_worker_first` copied
     from the checked `wrangler.jsonc`;
   - `workers_dev: false`, `preview_urls: false` and `observability: {
     enabled: false }`.
   The script refuses, with exit 1, if the checked `wrangler.jsonc` has any
   top-level key other than those A1 defined (`name`, `main`,
   `compatibility_date`, `workers_dev`, `preview_urls`, `observability`,
   `assets`), or any `assets` key other than the five above. So a `build`
   command, route, binding, environment or trigger in a future
   `wrangler.jsonc` stops the deploy rather than being carried or ignored.
6. **Freshness, again.** Run the resolver again. If its SHA is no longer
   the one laid out, set `deploy=false` for the remaining steps and end
   successfully with a notice. The run for the newer head, already queued
   or still to come, deploys it.
7. **Deploy.** `node $RUNNER_TEMP/checkout/tools/deploy/node_modules/wrangler/bin/wrangler.js
   deploy --config $RUNNER_TEMP/candidate/wrangler.json --tag <sha>
   --message <sha>`, from `candidate/`.
   - `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are set for this
     step only, and `WRANGLER_SEND_METRICS=false`.
   - `HOME` is a fresh temporary directory, so no cached login is used.
   - The step records the version id `wrangler` prints. The exact form of
     that line is measured in A3 (M-C), and the parser is tested against the
     recorded output. A missing id fails the step.
8. **Check staging.** `node $RUNNER_TEMP/checkout/tools/check-live.mjs
   https://staging.ironafs.org --staging --candidate
   $RUNNER_TEMP/candidate/assets --header-env STAGING_GATE_KEY`.
   - There is no `--expect-country`. The runner's location is not
     guaranteed, so the check relies on the policy probes agreeing, and on
     the spoof probes.
   - Exit 1 fails the job. Exit 3 (rate limiting only) is a warning.
   - The job summary records the SHA, the version id and the policy mode
     `check-live` reports.

**No automatic rollback.** Staging carries no visitors. A failed check
leaves the deployed version in place and the job red. The owner, or the
next good commit, replaces it. B designs production's rollback.

**Recovery.** If a deploy is interrupted, or a head's run never reaches the
deploy step, the next CI completion on `main` deploys the newest head. The
owner can also dispatch the workflow, which deploys the current head
through `staging-manual`.

### Changes to `check-live`

A1's `check-live` reads the candidate inventory and page markers from
`dist/`, and takes the base URL first. A2 changes it, keeping its existing
defaults and exit codes:
- `--candidate DIR` reads the inventory and markers from `DIR`, which is a
  `dist-cloudflare/` tree. The default stays `dist/`.
- `--header-env NAME` sends `X-IronAFS-Staging` from the variable `NAME`
  on every probe. An unset or empty variable exits 1 before any request.
  The value is never printed.
- On exit 0 or 3, the last line reports `policy mode: opt-in`, `policy
  mode: opt-out` or `policy mode: none succeeded`.

## Measured in A3

A2's code is tested against fakes and fixtures. The live platform is
measured in A3 before `STAGING_DEPLOY` is turned on. Each measurement
records the commit and the Worker version id:
- **M-A, the token.** A deploy with static assets succeeds with *Workers
  Scripts › Edit* alone, or else the extra permission it needs is named.
- **M-B, the rules.** The zone accepts Z1–Z5 as rendered:
  - `http.response.code` in response-header rules, the `in {307 308}` set,
    and `any(...)` over a request header;
  - the free plan's rule counts;
  - the entry-point-not-found answer;
  - Z1 and Z2 applying to Workers static-asset 404s and redirects;
  - Z3's 429 exception.
- **M-C, the deploy output.** The version-id line, and the dry run matching
  the real deploy's bundle.
- **M-D, the route.** A redeploy with no `routes` in the configuration
  leaves the dashboard route in place. Routes are read with the owner's
  zone-level access (the controller's `wrangler` login), never with the
  deploy token, before and after the redeploy.
- **M-E, the gate.** No key and a wrong key are both blocked. The right key
  reaches the Worker.

## The first deploy and the route (handoff to A3)

A Workers route needs an existing Worker. So A3 starts with this order:
1. Install the zone rules with `apply`, Z5 first, and keep the `verify`
   output (M-B, M-E with no hostname yet: `verify` only).
2. The owner dispatches the workflow. Its first deploy creates
   `ironafs-site-staging`, through `staging-manual`, while `STAGING_DEPLOY`
   stays `off` (M-A, M-C).
3. The owner creates the DNS record, and the route is created. The routes
   are read back (M-D, first read).
4. M-E runs against the hostname.
5. A second dispatched deploy runs, and the routes are read back again (M-D,
   second read).
6. `STAGING_DEPLOY` is turned on only after all of M-A to M-E pass.

### Retiring Z5

Z5 comes off only by a reviewed change, after a fresh request through a
real non-US exit returns `opt-in`, and so does a request with a forged US
country header (#12). That change:
- moves `ironafs-staging-z5` to the tool's retired list;
- removes `--header-env` from step 8, and the gate key from the
  environments.

Then `apply` deletes the rule.

## Tests in A2's code

Each requirement has a test that fails without it. Where the requirement
is behaviour, the test drives the behaviour, not just the presence of a
step.

- **The resolver** (`tests/build/deploy-resolve.test.mjs`, against a
  loopback fake of the GitHub API). For each condition in "The candidate
  resolver", a passing case, and a case that breaks only that condition and
  answers `deploy: false`.
  - Ordering: an older run reaching the group after a newer one still
    deploys the head.
  - No artifact, two artifacts, or an expired artifact: `deploy: false`.
- **Eligibility.** The `eligible` step is a script file
  (`tools/deploy/eligible.sh`), run by the test with fake payloads. Each
  check, broken alone, gives no output.
  - `ON`, `On` and `on ` (trailing space) are refused.
  - A payload with shell metacharacters in `head_branch` is treated as data.
- **The workflow** (parsed as YAML):
  - every step after the resolver carries the `deploy == 'true'` condition;
  - the secrets appear only in steps 7 and 8;
  - `deploy` needs `eligible`, picks its environment from the mode, and has
    the group and both timeouts;
  - every checkout has `persist-credentials: false`;
  - every action is pinned by a 40-character SHA;
  - no `npm ci` without `--ignore-scripts`, and no `npm run`, in `deploy`;
  - the deploy command calls `wrangler` by the explicit path, with
    `--config`, `--tag` and `--message`.
- **CI artifact:**
  - the upload is conditioned on a `push` to `main`;
  - its name includes the SHA, with the path `dist-cloudflare/`, a retention
    of 7 days, and `if-no-files-found: error`;
  - `dist-cloudflare/` has no dot-files.
- **The layout and the configuration.** `staging-config.mjs`:
  - each refusal, with one disallowed key added;
  - a golden of the written file;
  - a check that its `main` resolves to `candidate/worker/index.mjs`.
  A CI step builds the same layout from the PR's own files and runs
  `wrangler deploy --dry-run --outdir <tmp>` on it with no credentials,
  calling the separately installed `wrangler` by its explicit path.
- **The asset check.** Each refusal in step 3, on fixture trees, including
  a file written outside `assets/`.
- **Pins.** `tools/deploy/package.json` pins `wrangler` exactly (no range),
  equal to the root's exact pin.
- **Zone rules.** The golden rendering, and the fake-API tests above.
- **`check-live`.**
  - `--candidate` against a `dist-cloudflare/` fixture;
  - `--header-env`: sent on every probe, never printed, unset exits 1;
  - the policy-mode line;
  - URL-first argument order unchanged.
- **The version id parser.** Against recorded `wrangler` output, once M-C
  records it. Until then, a test fixture marked as provisional, and
  `STAGING_DEPLOY` stays off.

## Repository text

- `AGENTS.md`: the deploy workflow exists, automatic deploys are off until
  A3, and it holds the repository's only credentials.
- `REUSE.toml`: covers `tools/deploy/**` and `docs/hosting-a2.md`. The
  design also carries its own header.
- `docs/hosting-checks.md`: "Checked inputs" names the artifact, the
  candidate layout and the deploy job's sources.
- `SECURITY.md`: one sentence saying the deploy credential exists and what
  it can reach. Public by default, and it names no value.

## Requirements carried from A1, and where each is met

| A1 requirement for A2 | Where |
|---|---|
| The deploy job is separate from the build; build and test hold no secret | CI publishes the candidate; `deploy` is a separate workflow |
| The artifact is bound to the checked SHA | The resolver; steps 2 and 3 |
| A separately installed, pinned `wrangler` | Step 4; `wrangler` called by explicit path in step 7 |
| A validated staging-only configuration | Step 5, from an allowlist |
| No build hook or artifact-provided executable runs | Step 5 refuses `build`; steps 3 and 4; the workflow tests |
| Gates: CI success, `push`, this repository, `main`, exact `head_sha` | Job `eligible` and the resolver |
| Eligibility before the concurrency group; the newest eligible SHA kept; freshness right before upload | Job `eligible`; the resolver inside the group; step 6 |
| A ready gate, off until A3 passes | `STAGING_DEPLOY`; the owner's manual path |
| Install Z1–Z4 exactly as A1 defines them; no `www` rule before B | `tools/zone-rules.mjs`, exact staging refs only |
| The token is not a boundary | "The owner's steps" |
| The quota is shared | "The owner's steps"; Z5 |

## Requirements carried to A3 (#12)

- The order in "The first deploy and the route", including the route
  read-backs.
- Measurements M-A to M-E, each with its commit and version id.
  `STAGING_DEPLOY` is turned on only after all of them pass.
- Every probe carries the gate key, set only on requests to the staging
  origin.
- "Retiring Z5", once its two checks pass.
