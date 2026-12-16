<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Hosting on Cloudflare, part A4: a simpler staging deploy and rehearsal

Class S. A4 replaces A2 (the staging deploy pipeline) and A3 (the staging
rehearsal, #12). A1 (`docs/hosting.md`) stands as it is, apart from the
changes listed under "Changes to A1's contract". Part B (production, class
R) stays blocked until A4's rehearsal passes.

## Why

A2 and A3 deploy automatically on every green push to `main`, keep staging
behind a secret header (Z5), and prove each platform behaviour with
dedicated tools and a dedicated read credential. Most of that machinery
exists to make automatic deploys safe. A static site with one maintainer
does not need automatic staging deploys. Without them, each deploy is an
owner-approved run that names its commit, and much of the machinery has
nothing left to protect.

Two risks are kept in full, because they are what makes this site more
than an ordinary static site:
- **Visitor privacy.** The policy Worker decides whether analytics is on
  by default. A valid but wrong answer (`opt-out` for a non-US visitor)
  starts tracking without permission, and data sent cannot be recalled.
  The browser's check rejects malformed answers, not wrong ones.
- **Deploying exactly what CI tested.** The deploy token can replace any
  Worker on the account, production's included after B. What it deploys
  must be the assets and Worker of one commit that passed CI.

## What changes

| | A2/A3 | A4 |
|---|---|---|
| When staging deploys | Automatically after each green push, behind `STAGING_DEPLOY` | Only when the owner dispatches a deploy for a named commit and approves it |
| Staging access | Closed by Z5 (secret header) | Public, unlinked, `noindex` (Z3, C14) |
| Analytics on staging | Sent, then filtered in reports | Never sent: the tag loads only on production and loopback hosts |
| Which commit | Resolved from `main`'s head, with freshness checks and a queue | Always the head of `main`, named in the dispatch's `sha` input, if its push CI run succeeded; an older commit is never deployed |
| First deploy before the hostname | `STAGING_BOOTSTRAP` variable plus a `bootstrap` input | A `before_route` input, shown in the summary the owner approves |
| Staging hostname | DNS record and Workers route, read back through the API | A Workers Custom Domain created by the owner in the dashboard, checked by `check-live` |
| Proof of platform behaviour | Measurements M-A to M-E and M1 to M8, with `tools/a3/` helpers | Rehearsal steps R1 to R8 below, using `check-live`, the deploy job's output and the dashboard |
| Credentials | Deploy token, gate key, read token, rules token | Deploy token; a short-lived rules token only when zone rules change |

## Kept

- **A1, whole:** the policy Worker, `_headers`, the cookie plan, the
  contract fixtures, `check-live`, the harness, the zone proxy and the
  browser tests.
- **Secret-free CI.** Build and test hold no credential. On a push to
  `main`, `test` publishes `dist-cloudflare-<sha>-<attempt>` and
  `inventory-<sha>-<attempt>` as today, kept for 7 days.
- **From A2's deploy job:**
  - the trusted checkout of the workflow's own commit, and the candidate
    checkout of the named SHA, both with `persist-credentials: false`;
  - the candidate checkout's actual commit checked against the SHA before
    anything is copied (A2 W6);
  - `wrangler` installed on its own from `tools/deploy/`, exact-pinned,
    `npm ci --ignore-scripts`;
  - `tools/deploy/deploy.mjs`'s candidate layout, the inventory check,
    the input-integrity check, the generated configuration from an
    allowlist, the child-process environment allowlist, and the upload of
    a version followed by its activation;
  - the unpacker's refusals (absolute paths, `..`, links);
  - the summary: SHA, CI run id and attempt, artifact ids, Worker version
    id, Wrangler version, and the `check-live` result.
- **`tools/zone-rules.mjs`**, A2's tool that renders, applies and verifies
  the zone rules. B needs it for the `www` copies.
- **Z1 to Z4**, installed since A3's step 2.

## Dropped

- The `workflow_run` trigger, `STAGING_DEPLOY`, `STAGING_BOOTSTRAP`,
  `tools/deploy/eligible.sh`, the head-of-`main` resolver and its
  freshness re-check, and the deploy queue logic.
- Z5, the `STAGING_GATE_KEY` secret and `check-live --header-env`.
- `tools/a3/` (all ten helpers) and their tests
  (`tests/build/a3-*.test.mjs`). This removes the last intermittent test
  of #17, and #29's fix is no longer needed.
- The read token and the route read-backs.
- The analytics report filter as a control. It may stay in Google
  Analytics, but nothing relies on it.
- `docs/hosting-a2.md` and `docs/hosting-a3.md`. The code PR deletes them;
  A4 is the current design and git history keeps theirs.

## The deploy workflow

`.github/workflows/deploy.yml` replaces `deploy-staging.yml`.

```
on:
  workflow_dispatch:
    inputs:
      sha:          { type: string, required: true }
      before_route: { type: boolean, default: false }
permissions: {}
```

**Job `identify`.** No secret, no environment, `timeout-minutes: 5`,
permissions `actions: read` and `contents: read`.
- It refuses unless the ref is `refs/heads/main` and `sha` is 40 lowercase
  hex characters.
- `tools/deploy/resolve.mjs --approval <sha>` (A2's resolver, keeping only
  its by-SHA path) finds the candidate:
  - the SHA is the current head of `main`;
  - it has exactly one completed run of `.github/workflows/ci.yml` with
    conclusion `success`, event `push`, branch `main`, this repository and
    that `head_sha` (the latest attempt if there are several);
  - that run has exactly one unexpired `dist-cloudflare-<sha>-<attempt>`
    and one `inventory-<sha>-<attempt>`, for that attempt.
- Its outputs are the identity (`sha`, `run_id`, `run_attempt`, the two
  artifact ids) and `before_route`. It writes them to the job summary, so
  the owner sees them before approving.
- **Only the latest.** A SHA that is not the head of `main` is refused.
  There is one way to put code on staging: the newest commit that passed
  CI. Going back is done only by Cloudflare's version rollback (R7),
  never by deploying an older commit.

**Job `deploy`.** `needs: identify`.
- `environment: staging`. The owner is its required reviewer, it allows
  only `main`, and administrator bypass is off. Every deploy waits for the
  owner's approval of the summary above.
- `concurrency: { group: deploy-staging, cancel-in-progress: false }`.
  GitHub keeps at most one pending run in a group, and replaces it with a
  newer one. That is acceptable: every run is dispatched by the owner, and
  a replaced run shows as cancelled.
- `timeout-minutes: 15`; permissions `actions: read`, `contents: read`.
- A rerun goes through the environment's review again. The job compares
  the identity it was given with a fresh `resolve.mjs --approval` result
  before it downloads anything, and again just before the upload. If
  `main` has moved or the identity changed, it stops before any `wrangler`
  call, and the owner dispatches the new head.
- Steps: the two checkouts, the `wrangler` install, then `deploy.mjs` with
  the identity arguments and `--before-route` when set. `deploy.mjs`'s
  order is A2's steps 1 to 3 and 5 to 7. A2's step 4 (freshness) becomes
  the second comparison above, made just before step 4 below:
  1. lay out the candidate and download both artifacts by id;
  2. check the assets against the inventory and the inputs' integrity;
  3. write the configuration from the allowlist, with `name`
     `ironafs-site-staging`;
  4. upload a version, tagged and messaged with the SHA, then activate it
     at 100%, recording both version ids;
  5. unless `--before-route`, run `check-live https://staging.ironafs.org
     --staging --candidate <assets>`. Its exit 1 fails the job, and exit 3
     (rate limiting only) is a warning. There is no `--expect-country`:
     the runner's location is not known;
  6. write the summary. With `--before-route`, it says in its first line
     that no hostname check ran.
- **No log or summary prints `CLOUDFLARE_ACCOUNT_ID`.** It is not secret,
  but nothing needs it in public logs. A test asserts that the
  workflow's steps do not echo it and that `deploy.mjs` never writes it.
- **No automatic rollback.** A failed check leaves the version active and
  the job red. Recovery is a dashboard rollback (R7), or a fix pushed to
  `main` and deployed.

**Credential.** `CLOUDFLARE_API_TOKEN`, account-owned, *Workers Scripts ›
Edit*, stored only in the `staging` environment. It is not a boundary: it
can replace or delete any Worker on the account. What limits it is that
only this job holds it, only after the owner's approval, and only for a
candidate CI built. B decides whether production gets its own token and
environment.

## Analytics on staging

`src/scripts/analytics-consent.ts` loads Google's tag only when
`location.hostname` is exactly `www.ironafs.org`, `127.0.0.1` or
`localhost`. The loopback names keep the existing browser tests, which
mock the tag, working.

Everything else is unchanged on every host: the notice, the policy fetch
and its acceptance check, GPC, the stored choice, the cookie plan and
clearing. On any other host, a choice that would load the tag records the
choice and loads nothing. So staging exercises the real consent flow
against the real policy Worker, and sends nothing to Google.

The `chromium-hosts` browser project gains:
- on `staging.ironafs.org`: with a stored grant, and with a US policy
  answer, no request to `www.googletagmanager.com` or either
  `google-analytics.com` host is made, and no `ironafs_nonprod_*` cookie
  appears;
- on `www.ironafs.org`: the tag request is made as today (the existing
  cookie tests).
The cookie-writing mock tests of A1's W3 that need a non-production host
that loads the tag move to `127.0.0.1`, which uses the non-production
cookie plan.

## Zone rules

- **Z5 is retired.** It moves to `tools/zone-rules.mjs`'s retired list.
  The owner runs `apply` with a short-lived rules token (the zone's
  *Transform Rules › Edit*, *Cache Rules › Edit* and *Zone WAF › Edit*,
  one-day expiry), which deletes Z5 and leaves Z1 to Z4. Then `verify`
  must exit 0. The token is deleted the same day.
- **Z1 to Z4 stay** as installed. Z1 to Z3 are part of A1's contract, and
  `check-live` checks their effect on every deploy. Z4 (the policy path's
  cache bypass) stays as defence in depth. Cloudflare's documentation says
  zone cache rules do not cache Worker-generated responses, so A4 checks
  the outcome (no cache hit on the policy path, R5) rather than proving
  that the rule ran.
- The bypass checks added by #28 (IP Access, Zone Lockdown, User Agent
  Blocking) existed because Z5 was relied on. With Z5 gone, nothing relies
  on them.

## The staging hostname

`staging.ironafs.org` becomes a **Workers Custom Domain** on
`ironafs-site-staging`, created by the owner in the dashboard. Cloudflare
creates its DNS record and certificate. There is no existing record for
that name, so nothing conflicts. The generated configuration still has no
`routes`, so the deploy token never touches DNS. Whether a deploy without
`routes` leaves the custom domain in place is checked by R6, by its effect.

## Changes to A1's contract

None to the response contract. `check-live` loses `--header-env`, and its
other options stay. Its tests for the header go with it.

## Rehearsal

Run once, in this order, after A4's code PR has landed and a push CI run
on `main` is green on it. Each step records the date, the SHA, the deploy
run id and the active Worker version id in #12. A failed step stops the
rehearsal, with the staging Worker left as it is and the custom domain
removed if it exists.

- **R1. Clean up the old pipeline's state.** The owner deletes
  `STAGING_GATE_KEY` from both environments, the `staging-manual`
  environment, and the `STAGING_DEPLOY` and `STAGING_BOOTSTRAP`
  variables, and deletes the read token "IronAFS staging reads" (it
  expires on 2026-12-18 anyway). The deploy token moves to the `staging`
  environment only. Check: the repository and environment settings pages
  list no other secret or variable.
- **R2. Deploy before the hostname.** The owner dispatches `deploy.yml`
  with the A4 SHA and `before_route: true`, checks the summary and
  approves. Pass: the job is green, the summary names the SHA, the run,
  both artifact ids and a new version id, and says no hostname check ran.
  This version replaces `b588726b`, the A1-era version that would send
  analytics from staging.
- **R3. Retire Z5.** `zone-rules.mjs apply`, then `verify` exits 0 with
  Z1 to Z4 present and Z5 absent. The rules token is deleted.
- **R4. Open the hostname.** The owner adds the custom domain. Then, from
  the owner's machine:
  - `check-live https://staging.ironafs.org --staging --candidate <the
    A4 SHA's dist-cloudflare>` passes, from a **US** exit with
    `--expect-country US`, and from a **non-US** exit with
    `--expect-country non-US`. The spoof probes run in both;
  - Pass: both exit 0. This is the regional answer from real exits, which
    the deploy job cannot check.
- **R5. Caching.** From any exit, request the policy path three times and
  a missing `/_astro/` path and a missing page twice each. Pass: no
  response carries `cf-cache-status: HIT`, the policy path answers
  `private, no-store` each time, and the missing paths answer 404 with
  `no-store`.
- **R6. Redeploy with the check.** The owner dispatches the same SHA with
  `before_route: false`. Pass: the job's `check-live` passes, the custom
  domain is still listed in the dashboard, and the new version id is
  active.
- **R7. Rollback.** The owner rolls back to R2's version in the dashboard
  (Workers › Deployments). Pass: `check-live` passes against it. Then
  roll forward by dispatching the head of `main` again, and `check-live`
  passes.
  - **Assets across versions.** If by then `main` has two A4-era commits
    whose inventories differ in a `/_astro/` file, the rollback runs
    between their versions instead, and a file present in only one of
    them answers 200 or 404 accordingly before and after. Otherwise this
    check runs at the first later deploy that changes a hashed file, and
    B stays blocked until it has.
- **R8. Quota.** The owner reads the staging Worker's request count in the
  dashboard for the day of R4 to R7 and records it, with the number of
  `check-live` runs. Pass: recorded. It gives B a measured cost per check,
  and the size of the risk below.

A passing rehearsal unblocks B's design, not production. B decides
production's own deploy, rollback and failback.

## Risks kept, and what covers each

| Risk | Covered by |
|---|---|
| A wrong regional policy answer | A1's Worker tests; spoof probes in every `check-live`; R4 from real US and non-US exits; B repeats R4 on `www` before switching it and after any change to the Worker or the zone |
| Deploying something CI did not test | The SHA input, the by-SHA resolver, artifacts by id, the inventory check, the checkout's commit check, owner approval on every deploy, `--ignore-scripts` and the configuration allowlist |
| The deploy token's reach | Only the approved deploy job holds it; it never reaches a build or test step; its blast radius is stated in `SECURITY.md` |
| The shared daily quota | Staging is unlinked and `noindex`; a missing path invokes the Worker, so anyone can spend the allowance by requesting missing paths. Past the limit, the policy path fails closed (analytics off by default) and assets that exist are still served. R8 measures the cost; B decides whether staging needs a rate-limiting rule or should be taken offline between rehearsals |
| Analytics from staging | The tag loads only on `www` and loopback; R2 replaces the version that would send it before the hostname opens |
| Stale or cached policy answers | `private, no-store`, Z4, and R5 |

## Live state at the start, and what happens to it

| Thing | Now | A4 |
|---|---|---|
| Z1 to Z4 | Installed | Kept |
| Z5 | Installed | Deleted in R3 |
| Worker `ironafs-site-staging` | Version `b588726b`, no route | Replaced in R2, then given the custom domain in R4 |
| `deploy-staging.yml` | On `main`, gated off | Deleted by the code PR |
| Deploy token | In `staging` and `staging-manual` | In `staging` only (R1) |
| Gate key, `staging-manual`, `STAGING_DEPLOY`, `STAGING_BOOTSTRAP` | Present | Deleted in R1 |
| Read token | Expires 2026-12-18 | Deleted in R1 |
| Rules token | None | Created for R3, deleted the same day |
| #29 (A3 browser shutdown) | Parked | Closed when the code PR lands |
| #17 | Open, on the A3 browser test | Closed when the code PR lands and a push run on `main` is green |

## Tests

The failure each guards against is reproduced in a test first.

- **`identify`/resolver** (fake GitHub API): a SHA that is not the head
  of `main`, including an older commit on it; a CI run
  that failed, was a pull request, came from another repository or
  branch; a missing, expired or duplicated artifact; artifacts from an
  earlier attempt than the latest; a malformed SHA. Each produces no
  identity.
- **`deploy.mjs`** (fake commands), keeping A2's tests for layout,
  inventory, configuration and child environments, plus: an identity that
  changed, or a head of `main` that moved, between `identify` and the
  download or between the download and the upload, stops before any
  `wrangler` call;
  `--before-route` skips `check-live` and says so first in the summary;
  without it, `check-live`'s exit 1 fails the job and exit 3 warns; the
  account id never appears in any output.
- **The workflow file** (parsed): only `workflow_dispatch`; `permissions:
  {}` at the top; `deploy` uses the `staging` environment and the
  concurrency group; the secret appears only in the `deploy.mjs` step;
  every checkout has `persist-credentials: false`; the candidate checkout's
  `ref` is `identify`'s `sha`.
- **Analytics:** the browser tests above, and a unit test of the host
  allowlist (`www.ironafs.org`, `127.0.0.1` and `localhost` load the tag;
  `staging.ironafs.org`, `ironafs.org`, `www.ironafs.org.example` and an
  empty host do not).
- **Retirement:** a build test that no file under `tools/a3/` exists and
  that no workflow references `STAGING_GATE_KEY`, `STAGING_DEPLOY` or
  `STAGING_BOOTSTRAP`.

## Repository text

- `AGENTS.md`: staging deploys are the owner's dispatched, approved runs;
  the deploy workflow holds the only credential.
- `SECURITY.md`: the deploy credential's reach, unchanged in substance.
- `docs/hosting-checks.md`: "Checked inputs" names `deploy.yml` and the
  `identify` job; the owner's steps for
  `staging-manual` and `STAGING_BOOTSTRAP` go.
- `docs/hosting.md`: the parts table lists A4 in place of A2 and A3, and
  "Requirements carried to later parts" points A2's and A3's items at A4.
- `REUSE.toml`: `docs/hosting-a4.md`.

## Carried to B

- R4's two-exit regional check on `www`, before the switch and after any
  change to the Worker or the zone rules.
- Zone rules first (the `www` copies of Z1, Z2 and Z4, never Z3), then
  the production Worker deployed with `before_route`, then the hostname.
- `www` has an existing DNS record and origin. A Custom Domain conflicts
  with an existing record, so B decides between a route and a custom
  domain, and keeps the origin available for failback.
- Production's own environment and token, or a stated reason to share
  staging's.
- The privacy page's wording on activation and on failback (A1).
- R8's quota measurement, and whether staging needs a rate-limiting rule.
- Rollback for production: the dashboard rollback rehearsed in R7. A
  deploy still ships only the head of `main`.
