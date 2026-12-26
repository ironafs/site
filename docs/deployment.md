<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Deploying the site

This document covers deployment to `staging.ironafs.org` and
`www.ironafs.org`, production activation and Cloudflare-side recovery.
[Hosting on Cloudflare](hosting.md) defines the response contract,
policy Worker and checker.

## Principles

- **One way to deploy.** The owner starts a deploy of the latest commit on
  `main` and approves it. Nothing deploys on its own, and an older commit
  is never deployed.
- **Ship what CI tested.** The assets are the files of that commit's CI
  run, checked byte for byte against its inventory. The Worker is that
  commit's source, bundled by the same pinned `wrangler` that bundles it
  in both CI dry runs. Nothing from the candidate is executed
  in the deploy job.
- **Recovery uses verified versions.** The owner can promote a previously
  verified version in the Cloudflare dashboard. Only the current head of
  `main` can be deployed through GitHub. Staging versions predating the
  verified regional policy and host allowlist are ineligible for recovery.
  Analytics incidents have stricter eligibility rules. See
  [Production recovery](#production-recovery).
- **Staging is public, unlinked and `noindex`**, and never sends anything
  to Google Analytics.

Two risks shape the checks below:
- **Visitor privacy.** The policy Worker decides whether analytics is on
  by default. A valid but wrong answer (`opt-out` for a non-US visitor)
  starts tracking without permission, and data sent cannot be recalled.
  The browser rejects malformed answers, not wrong ones.
- **Deployment token reach.** Either token can replace or delete any
  Worker on the account. Separate credentials allow independent revocation.
  Only the final step of the approved job receives its environment's secrets.

## Names

| Target | Worker and hostname | Workflow and environment |
|---|---|---|
| Staging | `ironafs-site-staging`, Workers Custom Domain `staging.ironafs.org` | `.github/workflows/deploy.yml`, `staging` |
| Production | `ironafs-site-production`, fail-closed Workers Route `www.ironafs.org/*` | `.github/workflows/deploy-production.yml`, `production` |

Both protected environments allow deployment from `main` only and
require the owner as reviewer. Self-review is allowed and administrator
bypass is disabled. Each environment has separate
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets. Each
account-owned token has only *Workers Scripts › Edit*. The owner verifies
the protections and token scope before dispatch, approves every dispatch
in chat and clears the environment gate personally.

## CI publishes the candidate

On a push to `main` only, the `test` job uploads two artifacts with
`actions/upload-artifact`, pinned by commit SHA, kept for 7 days, with
`if-no-files-found: error`:
- **`dist-cloudflare-<sha>-<attempt>`:** the `dist-cloudflare/` directory;
- **`inventory-<sha>-<attempt>`:** `inventory.json`, listing every file of
  `dist-cloudflare/` with its size and SHA-256, written outside it.

The job holds no secret, and pull requests upload nothing. On a push to
`main` only, its milestone fetch step holds the job's read-only
`GITHUB_TOKEN`; no other step does. A build test
fails if `dist-cloudflare/` holds a dot-file. Before uploading, the job
runs `node tools/deploy/deploy.mjs --dry-run` and then
`node tools/deploy/deploy.mjs --dry-run --production`. Both use the same
built candidate and pinned Wrangler installation. A bundling failure
blocks both uploads.

The milestone counts on `/` come from the live API on that push, or the
job fails. The fetch step runs `node tools/milestones.mjs --out` before
`npm ci`, so no dependency code exists yet; the script imports only
`node:` modules. It writes the milestones to a file in the runner's
temporary directory. Each attempt times out after 10 s, with three
attempts at most, and only a network error, a timeout, a 5xx or a 429 is
retried. Its errors name a status or an error class, never a header or a
body. The `npm test` step then sets `MILESTONES_FILE` to that file and
`MILESTONES_REQUIRE_LIVE=1`, so the build reads the fetched milestones and
fails rather than falling back to the committed snapshot. A failed fetch
or read fails the job before the upload steps. Pull request and local
builds read the API and keep the fallback, labelled "(snapshot)".

## The staging deploy workflow

```
on:
  workflow_dispatch:
    inputs:
      sha: { type: string, required: true }
permissions: {}
```

No `${{ }}` expression is interpolated into a `run:` line. Inputs, refs
and outputs reach scripts as environment variables.

### Job `identify`

No secret and no environment. `timeout-minutes: 5`, permissions
`actions: read` and `contents: read`. It checks out the workflow's own
commit into `trusted/` with `persist-credentials: false`, then runs
`node trusted/tools/deploy/resolve.mjs`, with `SHA` (the input),
`GITHUB_REF`, `GITHUB_SHA`, `GITHUB_REPOSITORY` and
`GITHUB_TOKEN` in its environment. The candidate is accepted only when all
of these hold:
- `GITHUB_REF` is `refs/heads/main`, and `SHA` is 40 lowercase hex
  characters;
- `GITHUB_SHA`, the workflow's own commit, equals `SHA`. So `trusted/` and
  `candidate-src/` are the same commit, and the deploy job's `wrangler`
  pin and lock file are the ones CI's dry runs used;
- `SHA` is the current head of `main`, read from the API;
- that commit has a completed run of `.github/workflows/ci.yml` with
  conclusion `success`, event `push`, branch `main`, this repository and
  that `head_sha`. If it has several attempts, the latest is used;
- that attempt has exactly one unexpired `dist-cloudflare-<sha>-<attempt>`
  and exactly one `inventory-<sha>-<attempt>`.

On success it writes the identity (`sha`, `run_id`, `run_attempt`,
`assets_artifact_id`, `inventory_artifact_id`), each validated, to
`GITHUB_OUTPUT`, and the same values to the job summary,
which the owner reads before approving. On any failure it writes no
output, prints the reason, and exits 1, so a refused dispatch is red.
`resolve.mjs` keeps only this mode; its automatic, approval and bootstrap
modes are removed.

Both jobs check out with the pinned `actions/checkout` and set up Node
with the pinned `actions/setup-node` from `trusted/.nvmrc` before running
`node` or `npm`, as the workflow it replaces does.

### Job `deploy`

- `needs: identify`.
- `environment: staging`, so every run waits for the owner's approval.
- **No reruns.** Its first step fails unless `github.run_attempt` is `1`.
  A retry is a new dispatch, which resolves afresh.
- `concurrency: { group: deploy-staging, cancel-in-progress: false }`.
  GitHub keeps at most one pending run in a group and cancels an older
  pending one. Every run is the owner's, so a cancelled run is visible and
  harmless.
- `timeout-minutes: 15`; permissions `actions: read` and `contents: read`.

Its steps:
1. Refuse a rerun (above).
2. Check out the workflow's own commit into `trusted/`, and `identify`'s
   `sha` output into `candidate-src/`, both with `persist-credentials:
   false`.
3. Install `wrangler` on its own: `npm ci --ignore-scripts` in
   `trusted/tools/deploy/`, whose `package.json` pins an exact version and
   whose lock file pins every dependency's integrity. The root's `npm ci`
   and scripts never run in this job.
4. Run `node trusted/tools/deploy/deploy.mjs` with the identity as
   arguments. Its step
   environment has `GITHUB_TOKEN` and the two Cloudflare secrets, and no
   other secret.

### `tools/deploy/deploy.mjs`

Two modes: `--dry-run` (CI, no credential, above) and the deploy. In
deploy mode it refuses to start unless every identity argument is present
and matches its pattern. It calls the GitHub API itself and sends
`GITHUB_TOKEN` only to the API's origin. Each child process gets an
environment built from an allowlist, and none gets `GITHUB_TOKEN`:
`wrangler` gets only the two Cloudflare values,
`WRANGLER_SEND_METRICS=false`, a fresh temporary `HOME` and `PATH`;
`check-live` and `git` get only `PATH`. It never prints the token or the
account id.

Any failed step ends the run with exit 1. If the new version has already
been activated, the summary (step 10) is written first, so the owner sees
the version to roll back from.

1. **Check the identity.** `candidate-src/`'s commit must be the `sha`.
   The resolver logic runs again in-process and must give the same
   identity, with `sha` still the head of `main`. Each identity check ends
   with a fresh read of `main`'s head, after the run and artifact lookups.
2. **Lay out the candidate** in a new, empty `$RUNNER_TEMP/candidate`:
   - copy the Worker and its imports (`worker/index.mjs`,
     `src/hosting/headers.mjs`, `src/hosting/policy.mjs`) from
     `candidate-src/`, keeping their paths. `wrangler.jsonc` is read from
     `candidate-src/` in step 4 and not copied;
   - download both artifacts by their ids. The API answers with a redirect
     to a signed URL on another origin, which is fetched with no
     credential and never logged;
   - unpack the assets into `candidate/assets` and the inventory into
     `$RUNNER_TEMP/inventory`. Neither directory may exist beforehand, and
     the unpacker refuses absolute paths, `..` components and links.
3. **Check the assets.**
   - The tree in `candidate/assets` equals `inventory.json`: the same
     paths, sizes and SHA-256 values, nothing missing or extra.
   - Only regular files and directories, no dot-files.
   - `_headers` is present and listed; `_worker.js`, `_routes.json` and
     `_redirects` are absent.
   - No file over 25 MiB, and no more than 20,000 files.
   - Every file under `candidate/` (except `assets/`), `trusted/` and
     `candidate-src/` has the type, size and SHA-256 it had before the
     downloads.
4. **Write the configuration** `candidate/wrangler.json` from an
   allowlist: `name` `ironafs-site-staging`; `main` `worker/index.mjs`;
   `compatibility_date` and the `assets` settings copied from the checked
   `wrangler.jsonc`, with `directory` `./assets` and binding `ASSETS`;
   `workers_dev: false`, `preview_urls: false`, observability off. It has
   no `routes`. It keeps `deploy.mjs`'s existing checks of the checked
   `wrangler.jsonc`: exactly the keys `name`, `main`,
   `compatibility_date`, `workers_dev`, `preview_urls`, `observability`
   and `assets`, and in `assets` exactly `directory`, `binding`,
   `not_found_handling`, `html_handling` and `run_worker_first`; and the
   values `name` `ironafs-site`, `main` `worker/index.mjs`, `workers_dev`
   and `preview_urls` false, observability `{ enabled: false }`, a
   `YYYY-MM-DD` date, `directory` `./dist-cloudflare`, binding `ASSETS`,
   `not_found_handling` `404-page`, `html_handling`
   `auto-trailing-slash`, and `run_worker_first` exactly the policy path.
   Anything else stops the deploy, so a build command, route, binding or
   trigger is never carried.
5. **Check the identity again,** as in step 1, after all the preparation.
6. **Upload.** `wrangler versions upload --config <candidate>/wrangler.json
   --tag <sha> --message <sha>`. Record the version id from its output; a
   missing or malformed id is a failure. If the Worker does not exist, the
   upload fails and nothing is created.
7. **Check the identity a third time.** If it no longer holds, the
   uploaded version is left inactive and the run fails before activation.
   So a push at any time before this check, including during the upload,
   only leaves an inactive version behind.
8. **Activate.** `wrangler versions deploy <version>@100% --yes --config
   <candidate>/wrangler.json --message <sha>`.
9. **Check staging,** on every deploy: `check-live
   https://staging.ironafs.org --staging --candidate <candidate>/assets
   --wait 300`. Cloudflare's locations do not all serve a new version at
   once, so `check-live` first waits, for up to 300 seconds, until staging
   serves the candidate. Each round sends the plain `GET` of every
   non-policy probe and the identity browser-shaped `GET`s, judged by the
   contract check's own assertions. The wait caps each sleep at the
   remaining budget and enforces the deadline during a round, cancelling
   any outstanding GET without a probe failure. The contract check runs
   once after three consecutive complete passing rounds, five seconds
   apart.
   Exit 1 is a failure. Exit 3 (rate limiting only) is a warning in the
   job, though never a pass in the checks below. Exit 4 means the wait
   timed out and the job fails. After the timeout line, the log shows any
   genuine failures from the interrupted round. If that round recorded
   none, or the deadline fell between rounds, it uses the last completed
   round's failures. A passing completed round clears earlier failures.
   The whole check has a wall-clock limit of 600 seconds. An exceptionally
   slow contract can still exhaust that limit after readiness passes. If
   `check-live` does not finish by then, or ends on a signal, the summary
   says `check-live exit: none (did not finish)` and the job fails.
   There is no
   `--expect-country`, since the runner's location is not known: the
   check relies on the policy probes agreeing and on the spoof probes.
   - **After exit 4,** run the same `check-live` by hand a few minutes
     later. If it passes, a location was still serving the previous
     version. If it fails with the same lines, the version is defective:
     roll back in the dashboard to the previous version. The summary
     names the version to roll back from. Check the restored version with
     its CI artifact and the checker and contract file from its commit.
     Require exit 0.
   - **The known limit.** The wait sends no `HEAD`, spoofed, gzip or
     policy request. A version that differs from the previous one only
     there passes the wait at once, and a location still serving the
     previous version can then fail the contract check. The log shows the
     failing lines; run `check-live` by hand a few minutes later.
10. **Summary:** the SHA, the CI run and attempt, both artifact ids, the
    `wrangler` version (from `trusted/tools/deploy/package.json`), the
    Worker version id, `check-live`'s exit status, the readiness result
    (`served after <s> s`, `timed out after <s> s`, or `unavailable`), and
    the policy mode it reported, or `unavailable` when it printed none.

    The job log also carries `check-live`'s output, passing or not, through
    an allowlist of its own line forms: probe lines, readiness lines,
    `Hosting contract passed` and the policy mode. A label shows each
    path character outside printable ASCII as its percent-encoded UTF-8
    bytes, so a file name cannot add a line. A line is withheld if it
    matches none of the forms, if it is over 300 characters, or if it
    comes after 1,200 printed lines. One closing line counts the withheld lines. All of
    `check-live`'s stderr is withheld too; it only reports an error before
    any request, which depends only on the arguments and the kept artifact,
    so it can be reproduced by hand. On a non-zero exit the log says so.

Every path passed to a child is absolute, and `wrangler` is called by its
path under `trusted/tools/deploy/node_modules`.

**The window that remains.** A push to `main` in the seconds between step
7 and step 8 activates a commit that is one behind the head. It is still
a commit that passed CI and that the owner approved, and the next deploy
replaces it. Holding `main` still during a deploy would need branch
locking that this site does not use.

A failed check leaves the new version active and the job red. Recover by
promoting a verified version or deploying a reviewed correction from `main`.

## The permanent production workflow

The `deploy production` workflow in `.github/workflows/deploy-production.yml`
uses the staging workflow's two jobs, action pins, single required `sha`
dispatch input, read-only permissions and 5- and 15-minute job limits. The
deploy job uses `production` and the `deploy-production` concurrency
group with `cancel-in-progress: false`. Its first step refuses reruns.
Retry through a fresh dispatch of the current `main` head.

A temporary workflow created the production Worker once. The permanent
workflow replaces it. The creation evidence is in the tracking record.

The job calls `deploy.mjs --production` with the same five identity
arguments and retains both checked-out trees, disabled credential
persistence, the isolated pinned Wrangler install and final-step-only
secrets. It generates configuration for `ironafs-site-production` with
the validated `compatibility_date` from the checked `wrangler.jsonc`
(currently `2026-01-01`). It disables observability, previews and
`workers_dev` and uses the same asset and Worker input checks as staging.
Dashboard routes, redirects and DNS are managed separately. Upload tags
and annotates the version with the SHA. The third identity check precedes
activation at 100%, which also uses the SHA message.

Production uses the same 600-second checker budget, summary and log
filtering as staging.

```sh
node tools/check-live.mjs https://www.ironafs.org --candidate <candidate>/assets --wait 300
```

The runner checks the public URL without a country expectation. Exit 0
passes. Exit 1 requires investigation and recovery. Exit 3 warns of rate
limiting and cannot pass activation. On exit 4, repeat the check manually
after five minutes against the same verified artifact and recover if it
still fails. A signal or unfinished check fails the job and requires
inspection of the active version.

**S2 exception for pre-switch corrective deploys.** Before switching
`www`, a corrective deploy checks the existing public site. Its neutral
privacy paragraph differs from the Cloudflare candidate, so exact browser-shaped
privacy page readiness is expected to time out with checker exit 4. The
job stays red. Proceed to rehearsal only after preparation, identity
and activation checks passed, the summary records the version UUID and all
five CI identity fields, the dashboard shows that UUID active at 100%,
and direct public checks confirm the existing site's neutral privacy page.
Rehearsal must pass against that exact version and CI artifact. After
switching `www`, the sole exception is a corrective deployment under the
[emergency policy block](#emergency-policy-block).

## Analytics on staging

`src/scripts/analytics-consent.ts` loads Google's tag only when
`location.hostname` is exactly `www.ironafs.org`, `127.0.0.1` or
`localhost`. The loopback names keep the browser tests, which mock the
tag, working.

Everything else runs on every host: the notice, the policy fetch and its
acceptance check, GPC, the stored choice, the cookie plan and clearing.
On any other host, a choice that would load the tag is recorded and loads
nothing. So staging exercises the real consent flow against the real
policy Worker, and sends nothing to Google.

Check the current Google tag on the loopback candidate and on production.
See [Regional and cache checks](#manual-google-tag-check).

## Zone rules

`tools/zone-rules.mjs` manages Z1 through Z4 for the exact staging
hostname. Add `--www` for production Z1, Z2 and Z4. Production requires
a clean trailing staging block and places its own rules immediately
before it. Unrelated rules precede both managed blocks. Keep production
free of Z3 and `noindex`. Z4 bypasses policy caching as defence in depth.
Deploy checks exercise the effective contract and S5 verifies caching.

The owner creates a one-day rules token with *Transform Rules › Edit*,
*Cache Rules › Edit* and *Zone WAF › Edit*, the latter for reading the
custom firewall phase. Review the plan before applying. Verify both
targets and require exit 0 with no planned changes.

```sh
node tools/zone-rules.mjs plan --zone <zone-id> --www
node tools/zone-rules.mjs apply --zone <zone-id> --www
node tools/zone-rules.mjs verify --zone <zone-id> --www
node tools/zone-rules.mjs verify --zone <zone-id>
```

Delete the token after verification, including on failure.

After a change to Z1, and before the next deploy, a missing page fetched
from a US exit with `Accept: text/html` must carry `Cache-Control:
no-store, no-transform` and no Cloudflare Insights beacon, and
`/` and `/404` fetched with `Accept: */*` and `Accept-Encoding: identity`
must equal the active version's artifact files. If the beacon is still
there, the rule's `no-transform` is not honoured, and the next deploy
waits for a new design.

## HTML-changing features

The normal pages carry no `no-transform`, so that Cloudflare can compress
them. Without `no-transform`, an intermediary such as a company proxy
may also change a page. Keep these Cloudflare settings off for
`ironafs.org`.

- Email Address Obfuscation (`email_obfuscation`)
- Server-side Excludes (`server_side_exclude`)
- Automatic HTTPS Rewrites (`automatic_https_rewrites`)
- Insecure JavaScript libraries replacement (`replace_insecure_js`)
- Rocket Loader (`rocket_loader`), whose same-origin script the Content
  Security Policy allows
- Mirage (`mirage`)
- Cloudflare Fonts (`fonts`)

Keep Web Analytics auto-install off and Zaraz's tool list empty. Web
Analytics auto-install inserts a beacon, and Zaraz adds a script when a
tool is configured.

The Content Security Policy blocks inline scripts and scripts from hosts it
does not list. It does not block a script that Cloudflare serves from the
site's own address, such as Rocket Loader's or Zaraz's.

Before a production deploy, use a token that can only read. Confirm all
seven settings are `off`. Confirm `auto_install: false` for `ironafs.org`
in the Web Analytics API and confirm that Zaraz has no tools. Record the
results. An older page with `no-transform` can suppress the beacon even
with auto-install on.

Immediately after activation on `www`, run `check-live` from a verified
US exit against the active version's CI artifact. Its byte comparison
catches changes from other features Cloudflare may add.
**A feature turned on between deploys goes unnoticed until the next run.**

If a Cloudflare feature changes a page, turn it off and run `check-live`
again. A rollback to pages that still carry `no-transform` can help.

## The staging hostname

`staging.ironafs.org` is a Workers Custom Domain on
`ironafs-site-staging`, created by the owner in the dashboard. Cloudflare
creates its DNS record and certificate. The deploy configuration has no
`routes`, so the deploy token never touches DNS. That a deploy without
`routes` keeps the custom domain is checked in S6.

## Checks before production (one-time)

Use the staging S0–S8 record as the prerequisite for production. Record
the UTC date, SHA, deploy run ID, active version UUID and outcome. The
checks below define the staging evidence to retain or repeat when stale.

- **S0. Protected staging access.** The staging credential and account
  identifier are confined to the protected `staging` environment. The
  initial staging evidence records that the Worker had no public binding
  before the approved version was active.
- **S1. Zone rules.** With a rules token (above), `zone-rules.mjs apply`,
  then `verify`. Pass: `verify` exits 0 with no planned changes to Z1
  through Z4. A remaining Z5 would show as `ironafs-staging-z5 retire`.
  Delete the token.
- **S2. Initial staging version.** The recorded SHA, CI identity and
  version UUID match the version shown active before the Custom Domain
  was opened. The initial check could not reach the hostname. S4 and S5
  provide the full check against that version once the hostname is live.
- **S3. Open the hostname.** The owner adds the custom domain. Pass: the
  dashboard shows the domain and its certificate active.
- **S4. The regional answer from real exits.** From the owner's machine,
  for a **US** exit and then a **non-US** exit whose country the owner
  chooses and records first (for example `DE`):
  - before and after the check, Cloudflare's own `/cdn-cgi/trace`
    endpoint on the same connection path reports `loc=US` or `loc=` with
    the exact recorded country;
  - `check-live https://staging.ironafs.org --staging --candidate <the
    active version's dist-cloudflare> --expect-country US` (or `non-US`)
    exits 0, with the spoof probes. Use the checker and contract file
    from the active version's commit.

  - in a fresh browser profile with the network panel open and its log
    kept across navigations (Preserve log), load
    `https://staging.ironafs.org/privacy/`, allow analytics, reload, then
    decline. The policy request answers that exit's mode, the notice and
    status follow each step, and the browser attempts no Google Analytics
    or Cloudflare Insights request.

  Record with the result the active version id, its CI identity and
  artifact ids, and the `verify` output of the run it relies on (S1's,
  or the fresh one of a repeat). Pass: both exits 0, both `loc`
  readings as expected, and the browser steps as stated. This is the check
  the deploy job cannot make, and because the two exits get different
  answers from the same URL, it also shows that no answer is shared
  between countries.

  Check the contents of Google hits separately on the candidate and on
  `www`. See [Regional and cache checks](#manual-google-tag-check).
- **S5. Caching.** From either exit, request the policy path three times,
  a missing `/_astro/` file and a missing page twice each, and one
  existing hashed `/_astro/` file. Pass: every policy answer is 200 with
  that exit's exact body and `Cache-Control: private, no-store`, and
  carries no `Age` header and no `cf-cache-status` `HIT`, `EXPIRED`,
  `STALE`, `REVALIDATED` or `UPDATING`; every missing path is 404 with
  `no-store, no-transform`, no `Age` header, and no `cf-cache-status`
  `EXPIRED`, `STALE`, `REVALIDATED` or `UPDATING`, and neither
  twice-requested missing path answers `MISS` on its first request and
  `HIT` on its second; the existing hashed `/_astro/` file answers 200
  with `public, max-age=31536000, immutable` and `cf-cache-status: HIT`.
  On a missing path, `cf-cache-status: HIT` passes only when the tester
  confirms it comes from the Workers static-asset store serving the shared
  `404.html` rather than an answer cached for that URL: three fresh
  never-requested probes — `/_astro/never-<random>.js`, `/never-<random>/`
  and `/_astro/never-<random>.js?<unique>` — must each answer 404 with
  `no-store, no-transform`, `cf-cache-status: HIT` on their very first
  request, and no `Age` header, matching `cf-cache-status: HIT` on that
  existing hashed `/_astro/` file.
- **S6. Deploy with the check.** The owner deploys the head of `main`
  again. Pass: the job's `check-live` exits 0, the custom
  domain is still listed, and the dashboard shows the new version active.
- **S7. Rollback.** The owner rolls back to S2's version in the dashboard.
  The dashboard must show S2's version active. Require `check-live` exit
  0 as in S4, without `--expect-country`. Use S2's `dist-cloudflare`
  artifact by its recorded ID and the checker and contract file from
  S2's commit. Then deploy the head of `main` again and require the new
  version active and the job's check to exit 0.
  - **Assets across versions.** If S2's and S6's inventories are equal,
    S7 proves the mechanism only. When two versions whose inventories
    differ in a `/_astro/` file exist, roll back between them in both
    directions, with the expected version shown active each time: under
    the version that has the file, its body's SHA-256 equals that
    version's inventory entry. Under the other, the response meets that
    version's 404 contract. If no such pair exists yet, this runs at the
    first deploy that changes a hashed file. Production activation waits
    for that result.
  - **Keeping the artifacts.** GitHub keeps CI artifacts for 7 days. For
    each version used in S7, the owner downloads both its artifacts by
    their recorded ids before they expire, checks the assets against the
    inventory, and keeps the copies until the assets-across-versions check
    has passed. The checks use those copies.
- **S8. Invocation accounting.** Compare the staging Worker's request
  count with the number of checker runs. On 2026-12-21, twenty
  missing-path requests and one policy POST produced exactly one Worker
  invocation. The owner approved Workers Paid and its costs. Repeat
  the measurement on the production rehearsal route under
  [Invocation accounting](hosting.md#invocation-accounting).

Repeat staging S4 and S5 against the active version if its Worker inputs
or zone rules change, using its recorded artifacts and fresh rule
verification. Repeat S4's browser steps whenever the consent bundle or
its starting markup changes.

## Production activation

Record the UTC date, SHA, deploy run ID, version UUID and outcome for each
step. Record the CI run, attempt and both artifact IDs once per candidate.
Keep backing addresses, credentials, account and zone identifiers and raw
traces private. Stop at any failed check. Before switching, keep public
traffic on the existing site and remove unsafe temporary bindings. After
switching, use [production recovery](#production-recovery).

1. **Check prerequisites.** Confirm staging S0–S8, including the
   differing-hashed-asset promotion exercise and any required S4/S5
   repeats. Confirm account capacity and provider privacy settings.
   Inspect relevant routing, redirects, transforms, cache, WAF, TLS and
   HTML modification settings for conflicts, including wildcard matches.
   Record the disposition of each and check the
   [HTML-changing features](#html-changing-features).
   Verify the existing DNS-only A records and their 300-second TTL,
   edge certificate coverage, Full TLS mode and the production environment
   protections. Keep zone-wide Always Use HTTPS and HSTS off and use the
   hostname-specific rules below. The owner approves changes to matching
   zone configuration.
2. **Prepare the candidate and rules.** Await green push CI with both dry
   runs, and deploy that head to staging with a passing checker. Apply
   and verify the [zone rules](#zone-rules). Prepare the [bare redirect
   and HTTP redirect](hosting.md#production-routing), HSTS transform and
   normally disabled emergency block. Use disjoint copies of Z1, Z2 and
   Z4 for the temporary rehearsal hostname and place them before the
   managed blocks. Verify both managed targets and delete the rules token.
3. **Verify the version for rehearsal.** Use the initial version recorded
   in the tracking record or the corrected version verified under the
   pre-switch S2 conditions. Confirm the version UUID active at 100%,
   disabled previews and observability, and absence of a production binding.
   Download its asset and inventory artifacts by ID and verify the
   candidate.
4. **Rehearse on `preflight.ironafs.org`.** Confirm the name is unused.
   Attach a fail-closed route for that hostname to the production Worker
   and create a temporary proxied A record with `192.0.2.1`. Confirm
   routing, the certificate and the active version. Public `www` and
   bare must still serve the existing site. Run the
   [regional and cache checks](#regional-and-cache-checks) and
   [invocation measurement](hosting.md#invocation-accounting). Then
   remove the temporary route, record and rule copies. Use a fresh
   one-day rules token to verify both managed targets without changes,
   then delete it immediately, including on failure.
5. **Switch `www`.** Confirm the approved SHA is still head and the
   rehearsed version is active. Obtain explicit owner approval. Attach
   the dormant fail-closed `www.ironafs.org/*` route before enabling
   proxying on the existing A record. Stop if the binding cannot be
   established. After enabling proxying, confirm verified HTTPS reaches
   the expected version. If the first HTTPS probe fails, enter recovery.
   Repeat the regional and cache checks via ordinary DNS. Verify the
   Cloudflare privacy wording, HSTS, absence of `noindex`, and IPv4 and
   advertised IPv6 from both exits. After the previous 300-second TTL
   expires, confirm proxied DNS through two independent recursive
   resolvers. Send a credential-free HTTP GET to `www.ironafs.org/`
   without a client-side HSTS upgrade or redirect following. It must
   reach a proxied Cloudflare address and return exactly 308 with one
   `Location` equal to `https://www.ironafs.org/`.
6. **Switch the bare name.** Enable proxying on the existing A record
   for `ironafs.org`. Confirm authoritative proxied DNS, wait at least
   the previous 300-second TTL, and confirm convergence on two
   independent recursive resolvers. Run the bare redirect checks
   through confirmed proxied Cloudflare addresses. Then
   [retire the origin immediately](#retire-the-origin-immediately).
7. **Prove the permanent workflow.** Wait for green push CI on the
   current `main` head and re-enable `deploy production` if it is still
   disabled. The owner approves the SHA in chat, dispatches it and clears
   the production environment gate. Require the new version active at
   100%, checker exit 0 and intact routing and redirects. Confirm that
   the preceding verified version has a **Promote version** control and
   record the new CI and version identity. Repeat the manual checks when
   required under [Regional and cache checks](#regional-and-cache-checks).

If rehearsal or activation fails, merge the reviewed correction and
wait for green push CI on the final `main` head. Re-enable the production
workflow if disabled before dispatching. Before switching, apply the
pre-switch S2 exception and rehearse the corrected version. After
switching, use production recovery.

### Regional and cache checks

Use the same Worker UUID and verified CI asset tree on the rehearsal host
and public `www`. Use the checker and contract file from that version's
commit. From verified US and DE exits, read the country from
Cloudflare's own `/cdn-cgi/trace` endpoint immediately before and after
the checks on the same connection path. Run `check-live` with
`--candidate <verified-assets>` and respectively `--expect-country US`
and `--expect-country non-US`. Require exit 0, the exact `opt-out` and
`opt-in` bodies, and passing spoof probes. Use public HTTPS and normal
DNS for the hostname under test.

From each exit use a fresh browser profile. Check the policy response,
notice, grant, saved grant after reload, withdrawal, cookie clearing and
GPC. On the rehearsal host require zero Google attempts throughout. On
`www` the tag may load after the US default or explicit permission.
Require zero attempts before eligibility and with GPC at startup.
After withdrawal on `www`, require zero analytics network requests. A
refused attempt in the browser console is expected.
Check for the absence of a Cloudflare Insights beacon on both hostnames.
When the version's contract requires compression, check in the browser
that `/`, `/privacy/` and `/trademarks/` arrive compressed (`gzip`, `br`
or `zstd`) with one `Vary: Accept-Encoding`.

Repeat staging S5's cache probes on both hostnames. Check the three policy
requests for their exact bodies, `private, no-store`, no `Age` and no
hit or revalidation status. Request a missing hashed file and missing
page twice each with the required 404 and `no-store, no-transform`. Use
S5's fresh first-request controls, including a unique query, for any
missing-path `HIT`. An existing hashed asset must return 200 with the
immutable value and a cache hit.

Obtain fresh rule verification and repeat public S4/S5 after changes to
Worker inputs, Wrangler behavior, production routing or zone rules.
Repeat the browser checks when the consent bundle or its starting markup
changes. After a Z1 change, retain the US browser-shaped missing-page
beacon check and the `/` and `/404` artifact comparisons with
`Accept-Encoding: identity`.

#### Manual Google tag check

Run all three modes on the candidate before deployment and on `www`
afterward when the tag loader, `src/data/analytics.ts`, the consent
component, CSP or `Referrer-Policy` changes. Run all three on `www`
after changes to the Google Analytics stream settings and monthly.

For the candidate, run `npm run build` and start
`node tests/e2e/serve.mjs`. Use `http://127.0.0.1:4321` for `URL`.
For production, use `https://www.ironafs.org`. Supply the tested
revision as `SHA`.

```sh
node tools/check-analytics-tag.mjs --url URL --mode us-default --revision SHA
node tools/check-analytics-tag.mjs --url URL --mode allow --revision SHA
node tools/check-analytics-tag.mjs --url URL --mode withdrawal --revision SHA
```

Each run downloads the tag once in a fresh browser. A separate browser
uses those bytes and intercepts collection locally. It supplies the
regional policy answer for the selected mode. S4 checks the live regional
answers separately.
The CSP is expected to block the tag's additional request to
`https://www.google.com/g/collect`.

Require a pass in all three modes for versions with the production host
gate open. The US default and Allow modes require one page view and
clean page fields on both pages, along with scroll, outbound click and
file download events. Withdrawal requires zero analytics network
requests after cutoff and a fresh tag after a valid saved Allow. The
checker also verifies cookie clearing and keeps analytics off after an
Allow without a readable grant. A browser refusal can appear in the
console. A held-scroll case fails if the checker cannot observe the
attempt carrying that scroll. Every withdrawal case fails if the tag uses
`fetchLater` or adds a frame, which the added policy may not cover.

While the gate is closed, verify on `www` that the browser makes no tag
request after a US default or Allow, including after reloading with a
saved grant. Resume the manual tag check when the gate reopens.

For a run on `www` that does not pass, act on what it reports.

- In withdrawal mode, any failure requires recovery, except the
  [results that a repeat can clear](#withdrawal-results-that-a-repeat-can-clear).
  Promote an owner-approved version that passes all three modes or has
  the production host gate closed. Use the corrective host-gate deploy
  when no eligible version can be promoted.
- For `UNCLEAN_PAGE_FIELDS`, enable the
  [emergency policy block](#emergency-policy-block) immediately.
- For `Analytics activity before Allow`, go straight to the corrective
  deploy that closes the production host gate. The policy block stops
  only the US default. If the run also reports `UNCLEAN_PAGE_FIELDS`, do
  both.
- For any other failure in the US default or Allow mode, or a run there
  that stops early, run the same mode twice more. Two passes clear it.
  Otherwise the page fields are unverified, so enable the emergency
  policy block. If only event counts are wrong, investigate tag and
  stream changes instead of blocking.
  A block enabled only for unverified fields can be lifted without a
  corrective deploy once the cause is recorded with the run evidence, the
  mode that failed passes twice in a row and the other modes pass once.

Google's tag sometimes sends a health report to
`https://www.googletagmanager.com/a` or `/td`. The checker reports it as
`EXTERNAL_REQUEST`. In the US default and Allow modes it still searches
the report for the test values.

On the candidate, the same withdrawal results can be cleared by repeats.
Stop on any other withdrawal failure, unclean page fields or analytics
activity before Allow. For other failures in the US default and Allow
modes, use the same repeats. Both repeats must pass before deployment,
even if only event counts are wrong.

If the fields are clean but views are missing or duplicated, investigate
tag and stream changes and repeat all three modes before accepting a correction.

Record the revision, Chromium version, UTC date and all results in
the deployment record. Include the withdrawal tag digest and any
failure timelines. For a deployment, verify the US exit on the same
connection path before and after the checks. Check the live regional
answer separately as in S4.
For scheduled checks and other runs, record the same evidence in a
comment on [#59](https://github.com/ironafs/site/issues/59).

##### Withdrawal results that a repeat can clear

Run withdrawal mode twice more only when every failed case reports
nothing except:

- a health report: `EXTERNAL_REQUEST` for one of the two addresses above,
  with its matching `REQUEST_FAILED` for the same address. The timeline
  must show every such request while analytics was on
- a result marked `INCONCLUSIVE`

The timeline must also show that no request left a page where analytics
was off. Blocked attempts there are expected.

Withdrawal mode passes if, over the three runs, every case passed at
least twice and every failure meets the conditions above. A health report
can appear in any case, so a whole run without one is not required. If
the tag digest changes between the runs, start again with three new runs.

A run that ends with an error before it prints the line with the revision
and tag digest has started no case and does not count as one of the
three. After two such errors, stop and find the cause.

Treat anything else as a withdrawal failure, including a timeline that
does not settle the question.

## Production recovery

Keep production names proxied once switched. Recover in Cloudflare by
promoting a verified version, applying the emergency policy block when
it contains the incident, deploying a reviewed correction from the head
of `main`, or repairing the affected Cloudflare configuration. For a
broken release or persistent contract failure, promote a safe version
or deploy a reviewed correction. For policy-only 429s with healthy
assets, investigate rate limiting and account usage. A provider outage
may continue until the provider restores service.

An analytics rollback with the production host gate open requires clean
page fields, a single page view and the withdrawal network cutoff.
Versions that lack any of these safeguards are ineligible. Require all
three modes to pass with the current Google tag before promoting the
version. A version with the gate closed loads no tag on `www` and is
exempt from the manual tag gate.
See [Regional and cache checks](#manual-google-tag-check).

With owner approval, select **Promote version** on the known-good
version and confirm its UUID active at 100%. Run the production checker
with `--wait 300` and that version's verified CI artifacts. Use the checker
and contract file from that version's own commit, because the headers they
expect can differ between versions. Keep copies
of both cutover versions' artifact pairs through the permanent deploy
check. GitHub retains artifacts for seven days. If the original artifact
has expired, verify the active UUID, HTTPS contract, policy,
representative assets, privacy wording and browser behavior directly.
Record that exact artifact comparison was unavailable and restore it
with the next reviewed deploy. Check available versions and promotion
eligibility at each deploy.

### Emergency policy block

Use a normally disabled dashboard WAF Custom Rule with action **Block**
and precedence over applicable exceptions. Match exactly
`www.ironafs.org` and path `/privacy/analytics-policy`. For an unsafe
regional default, try verified promotion first if it can correct the
answer promptly. Otherwise enable the block and confirm policy requests
return 403 while pages and assets remain healthy.

For analytics checker failures, follow the actions in the
[manual Google tag check](#manual-google-tag-check).

Confirm the policy route returns 403. The block stops new US defaults.
Pages already open, saved grants and a new Allow can still send
analytics until the corrective deploy closes the production host gate
in `canLoadTag()` in `src/scripts/analytics-consent.ts`. Update
`tests/build/hosting-unit.test.mjs` and the `www` cases in
`tests/e2e/cookie-hosts.spec.mjs` for the closed gate. The notice and
settings still reflect the visitor's choice. Decline still saves denial
and clears analytics cookies.

Keep the block enabled through the corrective deploy, except where the
manual Google tag check allows lifting it without one. Wait for green
push CI on the final corrected head. Re-enable the production workflow before
dispatch if needed. A checker exit 1 permits unblocking only when all
of the following are verified.

- Preparation, all three identity checks, upload and activation passed.
  The summary records the expected SHA, both artifact IDs, CI run and
  attempt, and version UUID. The dashboard shows that UUID active at 100%.
- Three complete readiness rounds passed and every non-policy probe passed.
- The dashboard shows the intended block active. The only contract
  failures are the expected policy-path 403 responses and the resulting
  C11 and C12 mismatches. Confirm 403 for policy GET, HEAD, spoof probes,
  POST and PUT. Keep the block enabled if there is a timeout, rate limit,
  unfinished check, independent failure or ambiguous diagnostic.

Record the red job and the evidence. Disable the block and immediately
repeat the checker on the same candidate with `--wait 300`. Require
exit 0 and complete the applicable public checks. Re-enable the block
if the unsafe answer persists.

### Cloudflare configuration repair

Restore only the affected managed rules, Worker route, dashboard
redirects, HSTS transform or proxied DNS records. For managed rules,
use a fresh one-day token and repair any staging drift before the
production rules. Review the plan, run both verifications and delete
the token immediately. Restore the exact fail-closed route and confirm
route precedence, certificate and active version. Check the HTTP
redirect, bare redirect and first-position HSTS transform where
applicable. If placeholder replacement has begun, restore the affected
proxied record to `192.0.2.1`. Read back the configuration and repeat
affected public checks before resuming. Follow the emergency block
procedure if the block is active.

## Retire the origin immediately

Start after both hostnames pass public acceptance and their 300-second
TTL and two-resolver convergence gates. With proxying enabled throughout,
replace the content of the existing `www` A record with `192.0.2.1`.
Check the active version with its CI artifact and the checker and contract
file from its commit. Confirm the record, route and certificate. Then
replace the proxied bare A record with the same placeholder and repeat
the bare redirect checks through confirmed Cloudflare addresses. Check
that both placeholders are proxied.

After both replacements and their checks pass, obtain separate explicit
owner approval to remove only the two site virtual hosts. The operator
confirms their removal, and the owner verifies both hostnames' HTTPS
responses and records retirement. On any placeholder failure, stop
before virtual-host removal and repair Cloudflare configuration while
keeping both records proxied.

## Risks and what covers each

| Risk | Covered by |
|---|---|
| A wrong regional policy answer | The Worker's unit tests, spoof probes in every `check-live`, and S4 from verified US and DE exits on the rehearsal hostname and on public `www`. See [Regional and cache checks](#regional-and-cache-checks) for when to repeat S4 and S5. |
| Deploying something CI did not test | Head-of-`main` only, checked three times; artifacts by id from that commit's push run; the inventory check; the checkout's commit check; the CI dry run of the same bundling; owner approval of every run; no reruns; `--ignore-scripts`; the configuration allowlist |
| The deploy token's reach | Only the approved deploy job holds it; it never reaches a build or test step; `SECURITY.md` states its reach |
| Shared monthly Workers usage | The owner monitors Workers Paid usage, measures production invocations before activation and investigates policy rate limiting |
| Analytics from staging | The tag loads only on `www` and loopback; the browser tests below |
| Google's tag sends uncleaned page fields or the wrong number of views | CI checks the queued commands and mock cookies. The manual probe checks real hits. See [Regional and cache checks](#manual-google-tag-check). |
| A stale or shared policy answer | `private, no-store`, Z4, S4 and S5 |

## Tests

The failure each guards against is reproduced in a test first.

- **The resolver** (fake GitHub API): a ref other than `refs/heads/main`;
  a workflow commit that differs from `SHA`;
  a SHA that is not the head of `main`, including an older commit on it; a
  CI run that failed, ran for a pull request, or came from another
  repository or branch; a missing, expired or duplicated artifact;
  artifacts from an earlier attempt than the latest; a malformed SHA. Each
  writes no output and exits 1.
- **`deploy.mjs`** (fake commands): the layout, inventory,
  input-integrity, configuration and child-environment checks above; a
  head that moved before step 1, between steps 1 and 5, or between the
  upload and step 7 stops before the next `wrangler` call, with no
  activation; the activation call carries `--yes`; each existing
  configuration check still refuses its mutated value; `check-live` runs
  on every deploy, with `--wait 300`; a failed
  `check-live` still writes the summary before exit 1, and its failure
  lines reach the job log; the log allowlist refuses a workflow command, a
  control character, a line over 300 characters, a readiness line without
  digits and lines past 1,200, and counts them exactly; exit 4 writes the
  readiness timeout to the summary and fails the run; a `check-live` that
  does not finish within its limit, or ends on a signal, writes `none (did
  not finish)` to the summary and fails the run; exit 3 warns;
  `--dry-run` needs no credential; neither the token nor the account id
  appears in any output. Production cases cover strict target selection,
  the generated configuration, the exact version upload and activation
  commands, the post-upload identity check, the public checker command and
  the deploy summary. Both targets have credential-free dry-run tests.
- **The deploy workflow files** (parsed): only `workflow_dispatch` with
  a required SHA; `permissions: {}` at the top; no `${{ }}` inside any
  `run:` line; each deploy job uses its own protected environment and
  concurrency group, and its first step
  refuses `run_attempt` other than 1; both Cloudflare values come from
  `secrets.` and appear only in `deploy.mjs`'s step; every checkout has
  `persist-credentials: false`; the candidate checkout's `ref` is
  `identify`'s `sha` output. The production workflow has one deploy path,
  which passes `--production` with the same five identity arguments.
- **Analytics:** a unit test of the host allowlist (`www.ironafs.org`,
  `127.0.0.1` and `localhost` are eligible). It checks staging, the bare
  name, a lookalike hostname and an empty hostname as exclusions. In
  the `chromium-hosts` browser project, on `staging.ironafs.org`:
  - the local server receives the policy request, and the notice shows
    the mode it answered;
  - allow, then reload with the saved grant, then decline: the stored
    choice and the status text follow each step;
  - the policy request is answered by the server, not by the test, for
    both modes;
  - across all of it, no Google
    Analytics request is attempted (counted from the
    page's request events, which fire before any interception), and no
    `ironafs_nonprod_*` cookie appears.

  On `www.ironafs.org`, the same steps exercise the mocked tag. Separate
  cases cover policy 403, 429, 503 and timeout, including explicit grant
  and GPC overriding a saved grant.

  The ordered queue and cookie mock tests establish what the site
  supplies to the tag and when it loads. Actual hit contents, batching
  and view counts require the [manual Google tag check](#manual-google-tag-check).
