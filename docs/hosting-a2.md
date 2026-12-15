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
- `check-live` sends the header only to the base URL's own origin. It
  refuses `--header-env` unless that origin is exactly
  `https://staging.ironafs.org` or a loopback test server. It never follows
  a redirect: every probe reads its own response;
- A3's browser probes set the header only through a request handler that
  checks every request, including each redirect hop, and adds the header
  only when that request's origin is exactly `https://staging.ironafs.org`.
  They never set it as a context-wide extra header. Tracing, HAR recording
  and video are off in any browser context that holds the key.

**Blocked requests never reach the Worker,** so they cost no Worker
request.

**Z5 is not a security boundary.** It keeps staging out of search engines,
analytics data and casual visits. Z3's `noindex` stays as well.

### Keeping the key out of every output

The key is never in the repository, and fixtures use synthetic keys.
- **Diagnostics are built only from allowlisted, validated fields:**
  - the phase;
  - for a managed rule, its ref, printed from the tool's own managed list
    and never from the API's answer;
  - for any other rule, only its Cloudflare rule id, which must match
    `^[0-9a-f]{32}$`. A foreign rule's ref is never printed, because it is
    free text and could hold a key, a current one or a rotated one;
  - the name of the field that differs;
  - the HTTP status and the numeric Cloudflare error code of a failed call.
- A rule id that fails its pattern prints as `<unprintable>`. Descriptions
  are never printed, because a dashboard user can put anything in one.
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
- The tool takes:
  - the zone id from `--zone`;
  - the token from `CLOUDFLARE_ZONE_RULES_TOKEN`;
  - the gate key from `STAGING_GATE_KEY`, while Z5 is on the managed list.

  It never reads any other credential.
- **The key's format.** It must match `^[0-9a-f]{64}$`. A missing or
  malformed key stops every subcommand with exit 1, before any request.
  The owner supplies it from where they keep it, the same value stored in
  the two environments. `verify` against a different key reports Z5 as
  differing, without printing either key.
- **Z5 goes first.** Z5 must be the first rule of the
  `http_request_firewall_custom` entry point, so no other rule there can
  skip it.
  - The tool creates Z5 at position 1.
  - If any foreign rule in that phase has the `skip` action, the tool refuses
    with exit 2, before any write.
  - `verify` fails unless Z5 is first.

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
   Foreign rules are listed by validated rule id only, as a notice, and
   left alone.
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

On a `push` to `main` only, the `test` job uploads two artifacts with
`actions/upload-artifact`, pinned by commit SHA:
- retention is 7 days;
- `if-no-files-found: error`.

The two artifacts:
- **`dist-cloudflare-<sha>`:** the `dist-cloudflare/` directory.
- **`inventory-<sha>`:** one file, `inventory.json`. `npm run
  build:cloudflare` writes it outside `dist-cloudflare/`, and it lists
  every file of `dist-cloudflare/` with its size and SHA-256.

The site has no dot-files in `dist-cloudflare/`. A build test fails if one
appears, so hidden-file handling never decides what ships. The job holds
no secret, and pull requests upload nothing.

### The candidate resolver: `tools/deploy/resolve.mjs`

Every decision about which commit to deploy is made by this script. It is
tested against a fake GitHub API. It reads:
- the current head of `main`;
- that commit's runs of `.github/workflows/ci.yml`;
- their artifacts.

It answers `deploy: true` only when all of these hold:
- the head of `main` has a completed run of that workflow, with
  conclusion `success`, event `push`, `head_branch` `main`,
  `head_repository` equal to this repository, and `head_sha` equal to that
  head;
- that run has exactly one unexpired artifact named
  `dist-cloudflare-<head>`, and exactly one named `inventory-<head>`.

It writes its answer to `GITHUB_OUTPUT` as validated fields. Together they
are the candidate's identity:
- `deploy`: `true` or `false`;
- `sha`: 40 hex characters;
- `run_id` and `run_attempt`: digits;
- `assets_artifact_id` and `inventory_artifact_id`: digits, the two
  artifacts' own ids.

A field that fails validation makes the step fail. As its last write, after
every field above has been written and validated, it writes `ready=true`,
and only when `deploy` is `true`. Steps 3–5 of the deploy job run only on
`steps.candidate.outputs.ready == 'true'`, so a missing field means no
later step runs.

It never takes the SHA from the triggering event. So whatever order runs
reach the deploy job in, it deploys the current head's candidate.

### `.github/workflows/deploy-staging.yml`

```
on:
  workflow_run:
    workflows: [ci]
    types: [completed]
  workflow_dispatch:
    inputs:
      bootstrap: { type: boolean, default: false }
permissions: {}
```

**Job `eligible`.** No secret, no environment, `timeout-minutes: 5`.
Permissions are `actions: read` and `contents: read`.
- It checks out the workflow's own commit into `$GITHUB_WORKSPACE/trusted`,
  with `persist-credentials: false`.
- It runs `trusted/tools/deploy/eligible.sh`, which uses `set -euo
  pipefail` and writes its output only as its last command. The payload
  fields reach it as environment variables, never interpolated into the
  script.
- **For `workflow_run`, before any queueing:**
  - `github.event.workflow_run.path` is `.github/workflows/ci.yml`;
  - its `conclusion` is `success`;
  - `event` is `push`;
  - `head_branch` is `main`;
  - `head_repository.full_name` is this repository;
  - `head_sha` equals the current head of `main`, read from the API;
  - `STAGING_DEPLOY` is exactly `on`.
- **For `workflow_dispatch`:** only that the ref is `refs/heads/main`. This
  path ignores `STAGING_DEPLOY`. It is the owner's, and it goes through
  `staging-manual`'s required review.
- The outputs are `mode` (`auto` or `manual`) and `bootstrap` (`true` only
  for a dispatch that asked for it), when every check passed. Otherwise
  there is no output. A failed command fails the job.

**Job `deploy`.**
- It `needs: eligible` and runs only `if: needs.eligible.outputs.mode !=
  ''`.
- `environment`: `staging` for `auto`, `staging-manual` for `manual`.
  - The environments' branch rules see the default branch on
    `workflow_run`. They guard `workflow_dispatch` only. The upstream
    event's checks are in `eligible`.
- Concurrency: group `deploy-staging`, `cancel-in-progress: false`. It keeps
  two deploys from running at once. Which commit deploys is decided inside
  the group, by the resolver.
- `timeout-minutes: 15`.
- Permissions: `actions: read`, `contents: read`.

Its steps:
1. **Check out the workflow's commit** into `$GITHUB_WORKSPACE/trusted`,
   with `persist-credentials: false`.
2. **Resolve** (`id: candidate`). Run `node
   trusted/tools/deploy/resolve.mjs` with `GITHUB_TOKEN`. No other secret
   is set. With `deploy=false`, the reason goes to the job summary and the
   job ends successfully.
3. **Check out the resolved SHA**, if `steps.candidate.outputs.ready ==
   'true'`, into `$GITHUB_WORKSPACE/candidate-src`, with
   `persist-credentials: false`.
4. **Install `wrangler` on its own**, under the same condition. Run `npm ci
   --ignore-scripts` in `trusted/tools/deploy/`. That directory's
   `package.json` pins exactly `wrangler` 4.173.1, with no range, and its
   lock file pins every dependency's integrity. The root `npm ci` and the
   root's scripts never run in this job.
5. **Deploy**, under the same condition. Run `node
   trusted/tools/deploy/deploy.mjs` with the resolver's whole identity
   (`--sha`, `--run-id`, `--run-attempt`, `--assets-artifact-id` and
   `--inventory-artifact-id`), with `--bootstrap` from `eligible`, and with
   these in its environment:
   `GITHUB_TOKEN`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and
   `STAGING_GATE_KEY`. Its order is below.

### `tools/deploy/deploy.mjs`

It refuses to start, with exit 1, unless all five identity arguments are
present and each matches its pattern. It downloads by the two artifact ids
it was given, and its freshness check compares all five.

All the work after the checkouts is this one script, so the whole handoff
is tested end to end with fake commands. It calls the GitHub API itself,
with `GITHUB_TOKEN`, and sends that token only to the API's own origin. It
starts each child process with an environment built from an allowlist,
and no child gets `GITHUB_TOKEN`:
- `wrangler` gets only `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
  `WRANGLER_SEND_METRICS=false`, and a fresh temporary `HOME`;
- `check-live` gets only `STAGING_GATE_KEY`;
- every child also gets `PATH`.

It never prints a secret. It stops with exit 1 at the first failed step:
1. **Lay out the candidate,** in a new, empty `$RUNNER_TEMP/candidate`:
   - Copy, from `candidate-src`, only the files listed in
     `docs/hosting-checks.md` "Checked inputs" (`worker/index.mjs`,
     `src/hosting/headers.mjs`, `src/hosting/policy.mjs`), to the same
     relative paths.
   - Download both artifacts by their artifact ids, through the REST
     "download an artifact" call, into fresh temporary files, then unpack
     them.
     - The API answers with an HTTP 302 to a short-lived signed URL on
       another origin.
     - The script sends `GITHUB_TOKEN` only to the API origin, takes the
       `Location`, and fetches it with no `Authorization` header and no
       other credential. It follows no further redirect from the API.
     - It never logs the signed URL. A non-302 answer from the API, or a
       non-200 from the download origin, is exit 1.
     - The unpacked targets:
     - `assets_artifact_id` into `$RUNNER_TEMP/candidate/assets`;
     - `inventory_artifact_id` into `$RUNNER_TEMP/inventory`.
     Each target directory must not exist beforehand. The unpacker refuses
     an archive entry with an absolute path, a `..` component or a link, so
     nothing can land outside its directory.
2. **Check the assets:**
   - the tree in `candidate/assets` equals `inventory.json` exactly:
     the same paths, sizes and SHA-256 values, nothing missing and nothing
     extra;
   - every entry is a regular file or directory, with no symlink and no
     dot-file;
   - `_headers` is a regular file and is listed in the inventory;
     `_worker.js`, `_routes.json` and `_redirects` are absent;
   - no file is over 25 MiB, and there are no more than 20,000 files;
   - the deployment inputs outside the assets are unchanged. Before the
     downloads, the script records the type, size and SHA-256 of every file
     under `candidate/` except `assets/`, and of every file under `trusted/`
     and `candidate-src/`. It checks them all again after unpacking. So an
     overwritten file is caught, not only a new name.
3. **Write the configuration** `candidate/wrangler.json` from an allowlist:
   - `name`: `ironafs-site-staging`;
   - `main`: `worker/index.mjs`, which resolves, relative to the config
     file, to `candidate/worker/index.mjs`;
   - `compatibility_date`, copied from the checked `wrangler.jsonc`;
   - `assets`: `directory` `./assets` and `binding` `ASSETS`, with
     `not_found_handling`, `html_handling` and `run_worker_first` copied
     from the checked `wrangler.jsonc`;
   - `workers_dev: false`, `preview_urls: false`, `observability: {
     enabled: false }`.

   It refuses if the checked `wrangler.jsonc` has any top-level key other
   than those A1 defined (`name`, `main`, `compatibility_date`,
   `workers_dev`, `preview_urls`, `observability`, `assets`), or any `assets`
   key other than the five above. So a `build` command, route, binding,
   environment or trigger stops the deploy, rather than being carried or
   ignored.
4. **Freshness.** Run the resolver logic again, in-process. It must answer
   `deploy: true` with the same identity in every field: SHA, run id, run
   attempt and both artifact ids.
   - If the head moved, stop with exit 0 and a notice in the job summary,
     before any `wrangler` call. The run for the newer head deploys it.
   - If the SHA is the same but any other field differs (a re-run, or a
     replaced artifact), stop with exit 1 before any `wrangler` call. The
     next run resolves afresh.
5. **Deploy.** Run `node
   $GITHUB_WORKSPACE/trusted/tools/deploy/node_modules/wrangler/bin/wrangler.js
   deploy --config $RUNNER_TEMP/candidate/wrangler.json --tag <sha>
   --message <sha>`, with `$RUNNER_TEMP/candidate` as the working
   directory.
   - Every path the script passes to a child is absolute, resolved before
     the child starts.
   - It then records the version id `wrangler` prints. The id must match
     the format M-C records (until then, a UUID). The exact form of that
     line is measured in A3 (M-C). A missing or malformed id is exit 1.
6. **Check staging,** unless `--bootstrap`. Run `node
   $GITHUB_WORKSPACE/trusted/tools/check-live.mjs
   https://staging.ironafs.org --staging
   --candidate $RUNNER_TEMP/candidate/assets --header-env
   STAGING_GATE_KEY`.
   - There is no `--expect-country`. The runner's location is not
     guaranteed, so the check relies on the policy probes agreeing, and on
     the spoof probes.
   - Its exit 1 is exit 1. Its exit 3 (rate limiting only) is a warning.
   - With `--bootstrap`, the check is skipped and the summary says so.
     Bootstrap is only for A3's first deploy, before the hostname exists.
7. **Summary.** The job summary records:
   - the SHA, the run id and the version id;
   - whether this was a bootstrap;
   - the policy mode `check-live` reported, or that the check was skipped.

**No automatic rollback.** Staging carries no visitors. A failed check
leaves the deployed version in place and the job red. The owner, or the
next good commit, replaces it. B designs production's rollback.

**Recovery.** If a deploy is interrupted, or a head's run never reaches
step 5, the next CI completion on `main` deploys the newest head. The owner
can also dispatch the workflow, which deploys the current head through
`staging-manual`.

### Changes to `check-live`

A1's `check-live` reads the candidate inventory and page markers from
`dist/`, and takes the base URL first. A2 adds three things, and keeps
A1's defaults and exit codes:
- `--candidate DIR` reads the inventory and markers from `DIR`, a
  `dist-cloudflare/` tree. The default stays `dist/`.
- `--header-env NAME` sends `X-IronAFS-Staging` from the variable `NAME`
  only on requests to the base origin. The rules are under "Why a key". An
  unset or empty variable exits 1 before any request, and the value is
  never printed.
- On exit 0 or 3, the last line reports `policy mode: opt-in`, `policy
  mode: opt-out` or `policy mode: none succeeded`.

## Measured in A3

A2's code is tested against fakes and fixtures. The live platform is
measured in A3 before `STAGING_DEPLOY` is turned on. Each measurement
records the commit and the Worker version id.
- **M-A, the token:** a deploy with static assets succeeds with *Workers
  Scripts › Edit* alone, or else the extra permission it needs is named.
- **M-B, the rules:** the zone accepts Z1–Z5 as rendered. That covers:
  - `http.response.code` in response-header rules, the `in {307 308}` set,
    and `any(...)` over a request header;
  - the free plan's rule counts;
  - the entry-point-not-found answer;
  - Z1 and Z2 applying to Workers static-asset 404s and redirects;
  - Z3's 429 exception.
- **M-C, the deploy output:** the version-id line, and the dry run
  matching the real deploy's bundle.
- **M-D, the route:** a redeploy with no `routes` in the configuration
  leaves the dashboard route in place. Routes are read with the owner's
  zone-level access, through the controller's `wrangler` login, never with
  the deploy token, before and after a redeploy.
- **M-E, the gate:** no key and a wrong key are both blocked, and the right
  key reaches the Worker.

## The first deploy and the route (handoff to A3)

A Workers route needs an existing Worker, and the hostname must never be
reachable without Z5. So A3 starts in this order:
1. Install the zone rules with `apply`, which puts Z5 first, and keep the
   `verify` output (M-B as far as it can go without the hostname).
2. The owner dispatches the workflow with `bootstrap: true`. It deploys
   `ironafs-site-staging` through `staging-manual`, with no hostname check
   (M-A, M-C). `STAGING_DEPLOY` stays `off`.
3. The owner creates the DNS record, and the route is created. Read the
   routes back (M-D, first read). Run M-E straight away. If M-E fails,
   follow #12's edge-first procedure: close the route at the edge and
   confirm the Worker is unreachable before removing the DNS record.
4. The owner dispatches again with `bootstrap: false`, a full deploy with
   the hostname check. Read the routes back again (M-D, second read).
5. Once M-A to M-E have all passed, the owner sets `STAGING_DEPLOY` to
   `on`. The next CI completion on `main` deploys automatically, or the
   owner dispatches once with `bootstrap: false` to start it.

### Retiring Z5

Z5 comes off only after a fresh request through a real non-US exit
returns `opt-in`, and so does one with a forged US country header (#12).
The order:
1. Set `STAGING_DEPLOY` to `off`, and wait until no `deploy-staging` run is
   in progress.
2. A reviewed change moves `ironafs-staging-z5` from the managed list to
   the retired list, and removes `--header-env` from `deploy.mjs` step 6,
   with their tests. It is merged.
3. The owner runs `apply`, which deletes Z5, then `verify` (exit 0 with Z5
   absent).
4. The owner dispatches with `bootstrap: false`. The keyless hostname check
   must pass.
5. The owner deletes `STAGING_GATE_KEY` from both environments, and sets
   `STAGING_DEPLOY` back to `on`.

## Tests in A2's code

Each requirement has a test that fails without it. Where the requirement
is behaviour, the test drives the behaviour, not just the presence of a
step.

- **The resolver** (`tests/build/deploy-resolve.test.mjs`, against a
  loopback fake of the GitHub API).
  - For each condition, a passing case, and a case that breaks only that
    condition and answers `deploy: false`.
  - Ordering: an older run reaching the group after a newer one still
    deploys the head.
  - A missing, duplicated or expired artifact of either kind answers
    `deploy: false`.
  - Malformed fields make the step fail rather than write an output.
- **Eligibility.** `tools/deploy/eligible.sh`, run with fake payloads.
  - Each check, broken alone, gives no output.
  - `ON`, `On` and `on ` (trailing space) are refused.
  - Shell metacharacters in `head_branch` are treated as data.
- **The handoff, end to end** (`tests/build/deploy-run.test.mjs`).
  `deploy.mjs` runs from a fixture laid out like the job:
  - a `$GITHUB_WORKSPACE` holding `trusted/` and `candidate-src/`;
  - a separate `$RUNNER_TEMP`;
  - a working directory that is neither.

  The fake `wrangler` and `check-live` are Node entry points placed at the
  production paths, `trusted/tools/deploy/node_modules/wrangler/bin/wrangler.js`
  and `trusted/tools/check-live.mjs`.
  - The fake GitHub API serves the runs, and answers each artifact download
    with a 302 to a second loopback origin. The second origin serves the
    ZIPs and records the headers it receives.
  - The test asserts the download origin received no `Authorization` header
    and no token, and that the signed URL appears in no output.
  - A fake API that serves the ZIP directly (a 200) fails the download. Each fake records its arguments, its working
  directory and its environment.
  - **The passing case asserts:**
    - the exact repository, run id, run attempt, artifact ids and SHA in
      the API calls;
    - one `wrangler` call, with the explicit path, `--config`, `--tag` and
      `--message`;
    - one `check-live` call, with the URL first;
    - each child's environment holds only its allowlisted variables, and no
      secret reaches a child it is not allowlisted for, or appears in any
      output.
  - **Zero `wrangler` calls for each of these:**
    - the head moved between resolve and freshness;
    - an inventory mismatch (a page removed, a byte changed, a file added);
    - a symlink, a dot-file, `_worker.js`, `_routes.json` or `_redirects`;
    - a file written outside `assets/`;
    - each disallowed key in `wrangler.jsonc`, including `build`.
  - **Zero `wrangler` calls, and exit 1,** when the SHA is unchanged but
    the run attempt or an artifact id changed.
  - **Exit 1** when `wrangler` prints no version id, or a malformed one.
  - **An archive entry** with `..`, an absolute path or a link is refused.
  - **An overwritten protected file** is caught (same name, new bytes).
  - **Bootstrap:** no `check-live` call, and the summary says it was
    skipped.
  - **The workflow wiring.** A test reads the workflow and runs the job's
    `if:` expressions against resolver outputs:
    - with `deploy` set to `false`, no step after the resolver runs;
    - with each identity field omitted in turn, no step after the resolver
      runs either, because `ready` is then unset;
    - the deploy step's arguments name all five identity fields.
    The test also runs `resolve.mjs` with each field forced invalid, and
    shows `ready` is never written.
  - **A failing `check-live`:** exit 1, and a 3 gives a warning.
- **The workflow** (parsed as YAML):
  - steps 3–5 carry the `ready == 'true'` condition;
  - the secrets appear only in step 5;
  - both checkouts target `trusted` and `candidate-src` under
    `$GITHUB_WORKSPACE`, with `persist-credentials: false`;
  - `eligible` checks out `trusted` before running `eligible.sh`;
  - `deploy` needs `eligible`, picks its environment from the mode, and has
    the group and both timeouts;
  - every action is pinned by a 40-character SHA;
  - no `npm ci` without `--ignore-scripts`, and no `npm run`, in `deploy`.
- **CI artifacts.**
  - Both uploads are conditioned on a `push` to `main`.
  - Their names include the SHA, with their paths, a retention of 7 days,
    and `if-no-files-found: error`.
  - `inventory.json` matches `dist-cloudflare/`.
  - `dist-cloudflare/` has no dot-files.
- **The layout and the configuration.**
  - A golden of the written `wrangler.json`.
  - `main` resolves to `candidate/worker/index.mjs`.
  - A CI step builds the same layout from the PR's own files and runs
    `wrangler deploy --dry-run --outdir <tmp>` on it with no credentials,
    calling the separately installed `wrangler` by its explicit path.
- **Pins.** `tools/deploy/package.json` pins `wrangler` exactly, with no
  range, equal to the root's exact pin.
- **Zone rules.**
  - The golden rendering, and the fake-API tests above.
  - Z5 created at position 1, and `verify` failing when it is not first.
  - Refusal on a foreign `skip` rule.
  - A missing or malformed key stops before any request.
  - A rule id that fails its pattern prints as `<unprintable>`.
  - A foreign rule whose ref is a synthetic rotated key: the key appears in
    no output.
- **`check-live`.**
  - `--candidate` against a `dist-cloudflare/` fixture.
  - `--header-env`:
    - the header is sent only to the base origin;
    - it is refused for any other origin;
    - an unset variable exits 1;
    - no redirect is followed;
    - the value is never printed.
  - The policy-mode line.
  - URL-first argument order unchanged.
- **The version id parser.** Against recorded `wrangler` output once M-C
  records it. Until then, a fixture marked as provisional, and
  `STAGING_DEPLOY` stays off.

## Repository text

- `AGENTS.md`: the deploy workflow exists, automatic deploys are off until
  A3, and it holds the repository's only credentials.
- `REUSE.toml`: covers `tools/deploy/**` and `docs/hosting-a2.md`. The
  design also carries its own header.
- `docs/hosting-checks.md`: "Checked inputs" names the two artifacts, the
  candidate layout and the deploy job's sources.
- `SECURITY.md`: one sentence saying the deploy credential exists and what
  it can reach. Public by default, and it names no value.

## Requirements carried from A1, and where each is met

| A1 requirement for A2 | Where |
|---|---|
| The deploy job is separate from the build; build and test hold no secret | CI publishes the candidate; `deploy` is a separate workflow |
| The artifact is bound to the checked SHA | The resolver; `deploy.mjs` steps 1 and 2, with the inventory |
| A separately installed, pinned `wrangler` | Deploy job step 4; `wrangler` called by explicit path in `deploy.mjs` step 5 |
| A validated staging-only configuration | `deploy.mjs` step 3, from an allowlist |
| No build hook or artifact-provided executable runs | `deploy.mjs` step 3 refuses `build`; the asset checks; `--ignore-scripts`; the end-to-end tests |
| Gates: CI success, `push`, this repository, `main`, exact `head_sha` | Job `eligible` and the resolver |
| Eligibility before the concurrency group; the newest eligible SHA kept; freshness right before upload | Job `eligible`; the resolver inside the group; `deploy.mjs` step 4 |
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
- Three procedures deferred from A2's review to #12, with the refutation
  seat's agreement, each worded there as a runbook requirement:
  - how the browser probes keep the gate header off every redirect to
    another origin, with a browser fixture that proves it;
  - if M-E fails, closing staging at the edge (removing the route or
    blocking at the zone), and confirming through an already-resolved
    address that the Worker is unreachable, before removing the DNS record;
  - before retiring Z5, draining every `deploy-staging` job that is queued,
    waiting for approval or running, and confirming the queue is empty.
