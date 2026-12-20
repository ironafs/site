<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Deploying the site

Class S. This is how the site reaches `staging.ironafs.org`, and the
checks that must pass before production (Part B, class R) is designed. The
code, the policy Worker, the response contract and the checker's
assertions are in `docs/hosting.md`.

One section is one-time: "Checks before production". Once the checks
have run, it moves to #12 with their results, and this document keeps only
what stays true.

## Principles

- **One way to deploy.** The owner starts a deploy of the latest commit on
  `main` and approves it. Nothing deploys on its own, and an older commit
  is never deployed.
- **Ship what CI tested.** The assets are the files of that commit's CI
  run, checked byte for byte against its inventory. The Worker is that
  commit's source, bundled by the same pinned `wrangler` that bundles it
  in CI (`deploy.mjs --dry-run`). Nothing from the candidate is executed
  in the deploy job.
- **Going back is a rollback, not a redeploy.** Cloudflare keeps earlier
  versions. The owner rolls back to one in the dashboard, never to a
  version uploaded before this design's first deploy (S2 below, whose
  version id is recorded in #12): older staging versions load the
  analytics tag.
- **Staging is public, unlinked and `noindex`**, and never sends anything
  to Google Analytics.

Two risks shape the checks below:
- **Visitor privacy.** The policy Worker decides whether analytics is on
  by default. A valid but wrong answer (`opt-out` for a non-US visitor)
  starts tracking without permission, and data sent cannot be recalled.
  The browser rejects malformed answers, not wrong ones.
- **The deploy token's reach.** It can replace or delete any Worker on
  the account, production's included once B exists. Only the approved
  deploy job holds it, and only for a commit CI built.

## Names

| Thing | Value |
|---|---|
| Staging Worker | `ironafs-site-staging`. It exists already: the deploy job updates it and never creates it |
| Staging hostname | `staging.ironafs.org`, a Workers Custom Domain on that Worker |
| CI workflow | `.github/workflows/ci.yml`, workflow name `ci` |
| Deploy workflow | `.github/workflows/deploy.yml` |
| GitHub environment | `staging`: deployment branch `main` only; the owner as required reviewer, with self-review allowed; administrator bypass off |
| Deploy credential | environment secret `CLOUDFLARE_API_TOKEN`: account-owned, *Workers Scripts › Edit* only |
| Account id | environment secret `CLOUDFLARE_ACCOUNT_ID`. It is not sensitive, but as a secret GitHub masks it in the step's logged environment |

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
fails if `dist-cloudflare/` holds a dot-file. The same job runs
`node tools/deploy/deploy.mjs --dry-run`, which lays out a candidate from
the checkout and bundles the Worker with the pinned `wrangler`, so a
Worker that does not bundle fails CI.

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

## The deploy workflow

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
  pin and lock file are the ones CI's dry run used;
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
     names the version to roll back from.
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

A failed check leaves the new version active and the job red. Recovery is
a rollback in the dashboard, or a fix pushed to `main` and deployed.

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

## Zone rules

Z1 to Z4 (`docs/hosting.md`) are installed for `staging.ironafs.org` by
`tools/zone-rules.mjs`. Z1 to Z3 are part of the response contract, and
`check-live` checks their effect on every deploy. Z4, the policy path's
cache bypass, is defence in depth: Cloudflare documents that zone cache
rules do not cache Worker-generated responses. What matters, that no
policy answer is served from a cache, is checked in S5 below, not the
rule's precedence. `verify` keeps its existing checks of the managed
rules' order and of overlapping foreign rules.

Changing the rules uses a short-lived token the owner creates, with the
zone's *Transform Rules › Edit*, *Cache Rules › Edit* and *Zone WAF ›
Edit* (the last for the custom firewall phase that `zone-rules.mjs` reads),
expiring in one day. The owner runs `apply` and `verify` with it, and
deletes it the same day.

After a change to Z1, and before the next deploy, a missing page fetched
from a US exit with `Accept: text/html` must carry `Cache-Control:
no-store, no-transform` and no `static.cloudflareinsights.com` beacon, and
`/` and `/404` fetched with `Accept: */*` must equal the active version's
artifact files. If the beacon is still there, the rule's `no-transform` is
not honoured, and the next deploy waits for a new design.

## The staging hostname

`staging.ironafs.org` is a Workers Custom Domain on
`ironafs-site-staging`, created by the owner in the dashboard. Cloudflare
creates its DNS record and certificate. The deploy configuration has no
`routes`, so the deploy token never touches DNS. That a deploy without
`routes` keeps the custom domain is checked in S6.

## Checks before production (one-time)

Run in order, after the code has landed and a push CI run on `main` is
green. Each step records the date, the SHA, the deploy run id and the
active version id (from the dashboard) in #12. A step passes only on the
results it names. Any other result stops the sequence; if the hostname
exists, the owner removes the custom domain.

- **S0. Retire the old pipeline.** Confirm that no `deploy-staging` run is
  queued, waiting or running. Delete `STAGING_GATE_KEY` from both
  environments, the `staging-manual` environment, the `STAGING_DEPLOY`
  and `STAGING_BOOTSTRAP` variables, and the read token "IronAFS staging
  reads". Move `CLOUDFLARE_ACCOUNT_ID` to a `staging` environment secret,
  and set the `staging` environment as in "Names". Check that staging
  has no way in yet: the dashboard lists no route, custom domain or
  `workers.dev` URL for `ironafs-site-staging`, and `staging.ironafs.org`
  has no DNS record. Pass: the settings pages list only the deploy token
  and the account id, both in `staging`, and staging has no way in.
- **S1. Zone rules.** With a rules token (above), `zone-rules.mjs apply`,
  then `verify`. Pass: `verify` exits 0 and prints no planned change. It prints
  nothing when the zone matches the managed rules (Z1 to Z4 present), and
  a Z5 still present would show as `ironafs-staging-z5 retire`. Delete the token.
- **S2. Deploy before the hostname.** The owner deploys the head of
  `main`. Its only purpose is to make this design's code the active
  version before anyone can reach it. The hostname does not exist yet (S0
  confirmed there is no DNS record), so the job's check cannot reach it
  and the job ends red; that result is disregarded. S4 and S5 run the full
  check against this same version once the hostname exists. Pass: the
  summary names the SHA, the run, both artifact ids and a version id, and
  the dashboard shows that version active. A run that ends before
  activation (no version id in the summary) stops the sequence.
- **S3. Open the hostname.** The owner adds the custom domain. Pass: the
  dashboard shows the domain and its certificate active.
- **S4. The regional answer from real exits.** From the owner's machine,
  for a **US** exit and then a **non-US** exit whose country the owner
  chooses and records first (for example `DE`):
  - before and after the check, `https://www.cloudflare.com/cdn-cgi/trace`
    on the same connection path reports `loc=US`, or `loc=` exactly the
    recorded country;
  - `check-live https://staging.ironafs.org --staging --candidate <the
    active version's dist-cloudflare> --expect-country US` (or `non-US`)
    exits 0, with the spoof probes.

  - in a fresh browser profile with the network panel open and its log
    kept across navigations (Preserve log), load
    `https://staging.ironafs.org/privacy/`, allow analytics, reload, then
    decline. The policy request answers that exit's mode, the notice and
    status follow each step, and no request is attempted to
    `www.googletagmanager.com`, either `google-analytics.com` host or
    `static.cloudflareinsights.com`.

  Record with the result the active version id, its CI identity and
  artifact ids, and the `verify` output of the run it relies on (S1's,
  or the fresh one of a repeat). Pass: both exits 0, both `loc`
  readings as expected, and the browser steps as stated. This is the check
  the deploy job cannot make, and because the two exits get different
  answers from the same URL, it also shows that no answer is shared
  between countries.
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
  Pass: the dashboard shows S2's version active, and `check-live` (as in
  S4, without `--expect-country`, with that version's `dist-cloudflare`
  artifact, by its recorded artifact id) exits 0. Then deploy the head of `main` again: a new
  version is active and the job's check exits 0.
  - **Assets across versions.** If S2's and S6's inventories are equal,
    S7 proves the mechanism only. When two versions whose inventories
    differ in a `/_astro/` file exist, roll back between them in both
    directions, with the expected version shown active each time: under
    the version that has the file, its body's SHA-256 equals its
    inventory entry; under the other, it answers the contract's 404. If
    no such pair exists yet, this runs at the first deploy that changes a
    hashed file, and B stays blocked until it has.
  - **Keeping the artifacts.** GitHub keeps CI artifacts for 7 days. For
    each version used in S7, the owner downloads both its artifacts by
    their recorded ids before they expire, checks the assets against the
    inventory, and keeps the copies until the assets-across-versions check
    has passed. The checks use those copies.
- **S8. Quota.** Read the staging Worker's request count in the dashboard
  for the window from S3 to the end of S7, and record it with the number
  of `check-live` runs in that window. This is a measurement, not a pass
  or fail. B uses it to decide how shared-quota exhaustion is handled.

If the Worker inputs or the zone rules change after S4 and before B
starts, S4 and S5 are repeated against the active version, using that
version's own recorded artifacts and a fresh `verify`. S4's browser steps
are also repeated whenever the consent script's bundle, or the page
markup that loads and starts it, changes, even if the Worker and the
rules have not. Passing them
unblocks B's design, not production.

## Risks and what covers each

| Risk | Covered by |
|---|---|
| A wrong regional policy answer | The Worker's unit tests; spoof probes in every `check-live`; S4 from verified US and non-US exits; B repeats S4 on `www` before switching it, and after any change to the Worker or the zone rules |
| Deploying something CI did not test | Head-of-`main` only, checked three times; artifacts by id from that commit's push run; the inventory check; the checkout's commit check; the CI dry run of the same bundling; owner approval of every run; no reruns; `--ignore-scripts`; the configuration allowlist |
| The deploy token's reach | Only the approved deploy job holds it; it never reaches a build or test step; `SECURITY.md` states its reach |
| The shared daily quota | A missing path invokes the Worker, so anyone can spend the account's daily allowance through the public staging hostname. Past the limit, the policy path fails and the browser treats that as no answer (analytics off by default). S8 measures the cost; B decides how exhaustion is handled before activation |
| Analytics from staging | The tag loads only on `www` and loopback; the browser tests below |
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
  appears in any output.
- **The workflow file** (parsed): only `workflow_dispatch`; `permissions:
  {}` at the top; no `${{ }}` inside any `run:` line; `deploy` uses the
  `staging` environment and the concurrency group, and its first step
  refuses `run_attempt` other than 1; both Cloudflare values come from
  `secrets.` and appear only in `deploy.mjs`'s step; every checkout has
  `persist-credentials: false`; the candidate checkout's `ref` is
  `identify`'s `sha` output.
- **Analytics:** a unit test of the host allowlist (`www.ironafs.org`,
  `127.0.0.1` and `localhost` load the tag; `staging.ironafs.org`,
  `ironafs.org`, `www.ironafs.org.example` and an empty host do not). In
  the `chromium-hosts` browser project, on `staging.ironafs.org`:
  - the local server receives the policy request, and the notice shows
    the mode it answered;
  - allow, then reload with the saved grant, then decline: the stored
    choice and the status text follow each step;
  - the policy request is answered by the server, not by the test, for
    both modes;
  - across all of it, no request to `www.googletagmanager.com` or either
    `google-analytics.com` host is even attempted (counted from the
    page's request events, which fire before any interception), and no
    `ironafs_nonprod_*` cookie appears.

  The same steps on `www.ironafs.org` load the mocked tag as today.

## Carried to B

- S4's two-exit regional check on `www`, before the switch and after any
  change to the Worker or the zone rules. B defines how the check reaches
  `www`'s Worker before the switch.
- Zone rules first (the `www` copies of Z1, Z2 and Z4, never Z3), then
  the production Worker, then the hostname. Production's first deploy
  creates its Worker, so it uses `wrangler deploy` once; B specifies it.
- `www` has an existing DNS record and origin, and a Custom Domain
  conflicts with an existing record. B chooses between a route and a
  custom domain, and keeps the origin available for failback.
- Production's own environment and token, or a stated reason to share
  staging's.
- The privacy page's wording on activation and on failback.
- How shared-quota exhaustion is handled, using S8.
- Production rollback: the dashboard rollback of S7. A deploy still ships
  only the head of `main`.
