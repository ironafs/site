<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Deploying the site

Class S. This is how the site reaches `staging.ironafs.org`, and the
checks that must pass before production (Part B, class R) is designed. The
code, the policy Worker and the response contract are in
`docs/hosting.md`. The checker's assertions and the candidate's inputs are
in `docs/hosting-checks.md`.

## Principles

- **One way to deploy.** The owner starts a deploy of the latest commit on
  `main` and approves it. Nothing deploys on its own, and an older commit
  is never deployed.
- **Ship exactly what CI tested.** The assets come from that commit's CI
  run, and the Worker from that commit's checkout. Nothing is rebuilt in
  the deploy job.
- **Going back is a rollback, not a redeploy.** Cloudflare keeps earlier
  versions. The owner rolls back to one in the dashboard.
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
| Staging Worker | `ironafs-site-staging` |
| Staging hostname | `staging.ironafs.org`, a Workers Custom Domain on that Worker |
| CI workflow | `.github/workflows/ci.yml`, workflow name `ci` |
| Deploy workflow | `.github/workflows/deploy.yml` |
| GitHub environment | `staging`: only `main`, the owner as required reviewer, administrator bypass off |
| Deploy credential | environment secret `CLOUDFLARE_API_TOKEN`: account-owned, *Workers Scripts › Edit* only |
| Account id | environment variable `CLOUDFLARE_ACCOUNT_ID` (not a secret, never printed) |

## CI publishes the candidate

On a push to `main` only, the `test` job uploads two artifacts with
`actions/upload-artifact`, pinned by commit SHA, kept for 7 days, with
`if-no-files-found: error`:
- **`dist-cloudflare-<sha>-<attempt>`:** the `dist-cloudflare/` directory;
- **`inventory-<sha>-<attempt>`:** `inventory.json`, listing every file of
  `dist-cloudflare/` with its size and SHA-256, written outside it.

The job holds no secret, and pull requests upload nothing. A build test
fails if `dist-cloudflare/` holds a dot-file.

## The deploy workflow

```
on:
  workflow_dispatch:
    inputs:
      sha:          { type: string, required: true }
      before_route: { type: boolean, default: false }
permissions: {}
```

### Job `identify`

No secret and no environment. `timeout-minutes: 5`, permissions
`actions: read` and `contents: read`. It checks out the workflow's own
commit into `trusted/` with `persist-credentials: false`, then runs
`trusted/tools/deploy/resolve.mjs <sha>`. The candidate is accepted only
when all of these hold:
- the ref is `refs/heads/main`, and `sha` is 40 lowercase hex characters;
- `sha` is the current head of `main`;
- that commit has a completed run of `.github/workflows/ci.yml` with
  conclusion `success`, event `push`, branch `main`, this repository and
  that `head_sha`. If it has several attempts, the latest is used;
- that attempt has exactly one unexpired `dist-cloudflare-<sha>-<attempt>`
  and exactly one `inventory-<sha>-<attempt>`.

Its outputs are the candidate's identity: `sha`, `run_id`, `run_attempt`,
`assets_artifact_id` and `inventory_artifact_id`, each validated, plus
`before_route`. It writes them to the job summary, which the owner reads
before approving. If any check fails it writes no identity, and `deploy`
does not run.

### Job `deploy`

- `needs: identify`, and runs only when `identify` wrote an identity.
- `environment: staging`, so every run waits for the owner's approval.
  A rerun waits for it again.
- `concurrency: { group: deploy-staging, cancel-in-progress: false }`.
  GitHub keeps at most one pending run in a group and cancels an older
  pending one. Every run is the owner's, so a cancelled run is visible and
  harmless.
- `timeout-minutes: 15`; permissions `actions: read` and `contents: read`.

Its steps:
1. Check out the workflow's own commit into `trusted/`, and `identify`'s
   `sha` into `candidate-src/`, both with `persist-credentials: false`.
2. Install `wrangler` on its own: `npm ci --ignore-scripts` in
   `trusted/tools/deploy/`, whose `package.json` pins an exact version and
   whose lock file pins every dependency's integrity. The root's `npm ci`
   and scripts never run in this job.
3. Run `trusted/tools/deploy/deploy.mjs` with the identity and
   `--before-route` when set. Its environment has `GITHUB_TOKEN`,
   `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and nothing else
   secret.

### `tools/deploy/deploy.mjs`

It refuses to start unless every identity argument is present and matches
its pattern. It calls the GitHub API itself and sends `GITHUB_TOKEN` only
to the API's origin. Each child process gets an environment built from an
allowlist, and none gets `GITHUB_TOKEN`: `wrangler` gets only the two
Cloudflare values, `WRANGLER_SEND_METRICS=false`, a fresh temporary
`HOME` and `PATH`; `check-live` gets only `PATH`. It never prints a
secret or the account id. It stops with exit 1 at the first failed step:

1. **Check the identity.** `candidate-src/`'s commit must be the `sha`.
   The resolver runs again and must give the same identity, with `sha`
   still the head of `main`. If not, stop before any download.
2. **Lay out the candidate** in a new, empty `$RUNNER_TEMP/candidate`:
   - copy the checked inputs listed in `docs/hosting-checks.md` from
     `candidate-src/`, keeping their paths;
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
   no `routes`. It refuses if the checked `wrangler.jsonc` has any other
   top-level or `assets` key, so a build command, route, binding or
   trigger stops the deploy.
5. **Check the identity again,** as in step 1. If `main` has moved, stop
   before any `wrangler` call; the owner deploys the new head.
6. **Upload and activate.** `wrangler versions upload`, tagged and
   messaged with the SHA, then `wrangler versions deploy <version>@100%`.
   Record the version id; a missing or malformed id is exit 1. Every path
   passed to `wrangler` is absolute, and `wrangler` is called by its path
   under `trusted/tools/deploy/node_modules`.
7. **Check staging,** unless `--before-route`:
   `check-live https://staging.ironafs.org --staging --candidate
   <assets>`. Exit 1 fails the job; exit 3 (rate limiting only) is a
   warning. There is no `--expect-country`, since the runner's location
   is not known: the check relies on the policy probes agreeing and on
   the spoof probes.
8. **Summary:** the SHA, the CI run and attempt, both artifact ids, the
   `wrangler` version, the Worker version id, and the policy mode
   `check-live` reported. With `--before-route`, its first line says that
   no hostname check ran.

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
`tools/zone-rules.mjs`. Z1 to Z3 are part of the response contract and
`check-live` checks their effect on every deploy. Z4, the policy path's
cache bypass, is defence in depth: Cloudflare documents that zone cache
rules do not cache Worker-generated responses. The outcome, no cached
policy answer, is checked in S4 below.

Changing the rules uses a short-lived token created by the owner (the
zone's *Transform Rules › Edit* and *Cache Rules › Edit*, one-day expiry),
then `apply` and `verify`. The token is deleted the same day.

## The staging hostname

`staging.ironafs.org` is a Workers Custom Domain on
`ironafs-site-staging`, created by the owner in the dashboard. Cloudflare
creates its DNS record and certificate. The deploy configuration has no
`routes`, so the deploy token never touches DNS. That a deploy without
`routes` keeps the custom domain is checked in S5.

## Checks before production

Run once, after this design's code has landed and a push CI run on `main`
is green. Each step records the date, the SHA, the deploy run id and the
active version id in #12. A failed step stops the sequence; if the
hostname exists, the owner removes the custom domain.

- **S1. Deploy before the hostname.** The owner deploys the head of
  `main` with `before_route: true`. Pass: the job is green and the summary
  names the SHA, the run, both artifact ids and a version id, and says
  that no hostname check ran.
- **S2. Open the hostname.** The owner adds the custom domain.
- **S3. The regional answer from real exits.** From the owner's machine,
  `check-live https://staging.ironafs.org --staging --candidate <that
  commit's dist-cloudflare>` passes from a **US** exit with
  `--expect-country US`, and from a **non-US** exit with `--expect-country
  non-US`. The spoof probes run in both. This is the check the deploy job
  cannot make.
- **S4. Caching.** Request the policy path three times, and a missing
  `/_astro/` file and a missing page twice each. Pass: no response has
  `cf-cache-status: HIT`; the policy answers carry `private, no-store`;
  the missing paths answer 404 with `no-store`.
- **S5. Deploy with the check.** The owner deploys the head of `main` with
  `before_route: false`. Pass: the job's `check-live` passes, the custom
  domain is still listed, and the new version is active.
- **S6. Rollback.** The owner rolls back to S1's version in the dashboard
  (Workers › Deployments). Pass: `check-live` passes. Then deploy the head
  of `main` again, and `check-live` passes.
  - **Assets across versions.** When two versions whose inventories differ
    in a `/_astro/` file exist, roll back between them, and that file
    answers 200 or 404 according to the active version. If no such pair
    exists yet, this runs at the first deploy that changes a hashed file,
    and B stays blocked until it has.
- **S7. Quota.** The owner reads the staging Worker's request count for
  the day of S2 to S6 in the dashboard, and records it with the number of
  `check-live` runs.

Passing them unblocks B's design, not production.

## Risks and what covers each

| Risk | Covered by |
|---|---|
| A wrong regional policy answer | The Worker's unit tests; spoof probes in every `check-live`; S3 from real US and non-US exits; B repeats S3 on `www` before switching it, and after any change to the Worker or the zone rules |
| Deploying something CI did not test | Head-of-`main` only; artifacts by id from that commit's push run; the inventory check; the checkout's commit check; owner approval of every run; `--ignore-scripts`; the configuration allowlist |
| The deploy token's reach | Only the approved deploy job holds it; it never reaches a build or test step; `SECURITY.md` states its reach |
| The shared daily quota | A missing path invokes the Worker, so anyone can spend the account's daily allowance through the public staging hostname. Past the limit, the policy path fails closed (analytics off by default) and existing assets are still served. S7 measures the cost; B decides whether staging needs a rate-limiting rule |
| Analytics from staging | The tag loads only on `www` and loopback |
| A stale or shared policy answer | `private, no-store`, Z4 and S4 |

## Tests

The failure each guards against is reproduced in a test first.

- **The resolver** (fake GitHub API): a SHA that is not the head of
  `main`, including an older commit on it; a CI run that failed, ran for a
  pull request, or came from another repository or branch; a missing,
  expired or duplicated artifact; artifacts from an earlier attempt than
  the latest; a malformed SHA. Each gives no identity.
- **`deploy.mjs`** (fake commands): the layout, inventory, input-integrity,
  configuration and child-environment checks above; a head that moved
  between `identify` and step 1, or between steps 1 and 5, stops before
  any `wrangler` call; `--before-route` skips `check-live` and says so
  first in the summary; without it, `check-live`'s exit 1 fails and exit 3
  warns; neither the token nor the account id appears in any output.
- **The workflow file** (parsed): only `workflow_dispatch`; `permissions:
  {}` at the top; `deploy` uses the `staging` environment and the
  concurrency group; the secret appears only in `deploy.mjs`'s step; every
  checkout has `persist-credentials: false`; the candidate checkout's
  `ref` is `identify`'s `sha`.
- **Analytics:** a unit test of the host allowlist (`www.ironafs.org`,
  `127.0.0.1` and `localhost` load the tag; `staging.ironafs.org`,
  `ironafs.org`, `www.ironafs.org.example` and an empty host do not). In
  the `chromium-hosts` browser project, on `staging.ironafs.org` with a
  stored grant and with a US policy answer, no request reaches
  `www.googletagmanager.com` or either `google-analytics.com` host, and no
  `ironafs_nonprod_*` cookie appears; on `www.ironafs.org` the tag loads
  as today. The cookie-writing tests that need a non-production host that
  loads the tag run on `127.0.0.1`.

## Carried to B

- S3's two-exit regional check on `www`, before the switch and after any
  change to the Worker or the zone rules.
- Zone rules first (the `www` copies of Z1, Z2 and Z4, never Z3), then the
  production Worker, then the hostname. A Worker's very first deploy uses
  `wrangler deploy`, since `versions upload` needs an existing Worker.
- `www` has an existing DNS record and origin, and a Custom Domain
  conflicts with an existing record. B chooses between a route and a
  custom domain, and keeps the origin available for failback.
- Production's own environment and token, or a stated reason to share
  staging's.
- The privacy page's wording on activation and on failback.
- S7's measurement, and whether staging needs a rate-limiting rule.
- Production rollback: the dashboard rollback of S6. A deploy still ships
  only the head of `main`.
