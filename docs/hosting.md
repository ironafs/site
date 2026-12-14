<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Hosting on Cloudflare: design

## Classes and parts

The move is split into two parts.

**Part A, this design (Class S).** It covers:
- the code: the Worker, the header module and build step, the wrangler
  configuration and `check-live`;
- the staging Worker and hostname;
- a CI workflow that deploys only to staging.

Landing Part A changes nothing visitors see: `www.ironafs.org` keeps being
served by the current origin.

**Part B, a later design (Class R).** It covers:
- the production Worker's first activation;
- the switch of `www.ironafs.org`;
- routine production deploys;
- rollback and failback;
- retiring the current origin.

AI.md lists "the domain and its DNS" as R, so Part B is the owner's
decision. Part B is written after Part A has landed and staging has passed
M1 to M8 below, because its mechanisms depend on those measurements. The
requirements it must meet are listed under "Part B: requirements carried
forward".

## Goal

Make the site servable from Cloudflare Workers static assets with the same
responses visitors get today, apart from the listed departures. Prove it
on a staging hostname under the same zone rules production will use.

**Out of scope for both parts:** the apex `ironafs.org` and the `.net`
names. They keep their current DNS-only records and their redirect from the
current origin. Moving them is a later change of its own. Until it lands,
the current origin cannot be retired.

## The contract: what visitors get today

Measured on the live site on 2026-12-14. The Cloudflare version must return
the same, except where "Departures" says otherwise.

**Security headers.** Every response from `www.ironafs.org` carries these
seven, each exactly once: pages, assets, redirects, 404s, the policy answer
and its 405.

| Header | Value |
|---|---|
| `Content-Security-Policy` | `default-src 'self'; script-src 'self' https://www.googletagmanager.com; style-src 'self'; img-src 'self' data: https://www.google-analytics.com https://region1.google-analytics.com https://www.googletagmanager.com; font-src 'self'; connect-src 'self' https://www.google-analytics.com https://region1.google-analytics.com https://www.googletagmanager.com; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains; preload` |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()` |
| `Cross-Origin-Opener-Policy` | `same-origin` |

Hosting responses set no cookie. The optional analytics cookies are set by
Google's script, after consent or a US default, as the privacy page
discloses. This design does not change them.

**Statuses and caching.** For `HEAD`, the status and headers are the same
as for `GET`, with an empty body.

| Request | Status | `Cache-Control` | Notes |
|---|---|---|---|
| `/`, `/privacy/` (HTML pages) | 200 | `no-cache` | |
| `/privacy` (no slash) | 308 to `/privacy/` | `no-cache` | |
| `/_astro/*` that exists | 200 | `public, max-age=31536000, immutable` | |
| `/_astro/*` that does not exist | 404, the site's 404 page | `no-store` | never a long-lived value |
| any other missing path | 404, the site's 404 page | `no-store` | |
| unhashed `ico gif jpeg jpg png svg woff woff2 webp avif webmanifest txt xml` outside `/_astro/` | 200 | `public, max-age=604800` | `.webmanifest` as `application/manifest+json` |
| `/intro-gate.js` and other unhashed JS or CSS | 200 | `no-cache` | revalidates with the HTML that loads it |
| `GET`/`HEAD /privacy/analytics-policy` | 200, `application/json` | `private, no-store` | `{"mode":"opt-out"}` for a US visitor; `{"mode":"opt-in"}` for any other or unknown country |

## Design

### Two Workers, same build

- **`ironafs-site-staging`** serves `staging.ironafs.org`. It is the only
  Worker Part A defines: `wrangler.jsonc` names it and its route, and
  nothing else.
- **`ironafs-site`**, the production Worker, is added to the configuration
  by Part B, from the same build. Until then, no configuration in the
  repository names it.
- Staging runs under the same zone settings and rules as production, so
  every Cloudflare behaviour below is measured there. Part B will make it
  the gate every production deploy passes first.
- Staging carries `X-Robots-Tag: noindex`. A zone response-header rule
  adds it, matched on `http.host eq "staging.ironafs.org"`, so it cannot
  reach production. `check-live --staging` asserts that it is present.
  Without `--staging`, `check-live` asserts that it is absent.
- `workers_dev` and preview URLs are off for both, so the site has no
  `workers.dev` address.

### Routes, not custom domains

- Each Worker is reached by a Workers route (`www.ironafs.org/*`,
  `staging.ironafs.org/*`) on a proxied DNS record.
- The routes are in the wrangler configuration. They are applied only by
  hand, with the maintainer's login: the staging route in the rehearsal,
  and the `www` route in Part B. CI never applies them (see "Deploying to
  staging").
- With a route, the `www` A record to the current origin can stay in place
  when Part B proxies it. This is why routes are chosen. Part B designs
  and rehearses the switch itself.

### Static files

- `assets.directory` is `./dist` and `assets.binding` is `ASSETS`.
- `assets.not_found_handling` is `404-page`, which serves `dist/404.html`
  with status 404.
- `assets.html_handling` is `auto-trailing-slash`, the default.
- `assets.run_worker_first` is `["/privacy/analytics-policy"]`. Only that
  path runs code; every other request is served as a static asset and
  costs no Worker request, once M7 has confirmed it.
- `observability` is off: the Worker writes no logs.
- `compatibility_date` is pinned.

A build test fails if `dist/` contains anything at
`privacy/analytics-policy`, so the policy path is never shadowed by a
static file.

### Headers: one module, three layers

**One module holds the header set:** the seven security headers, the
cache values, and the policy's JSON headers. Four places use it:

1. the build step that writes `dist/_headers`;
2. the Worker;
3. the zone-rule specification in this document (the build test compares
   them);
4. `tests/e2e/serve.mjs`, whose headers have drifted from production
   (different HSTS and `Permissions-Policy` values, no `X-Frame-Options`).

**Layer 1: `dist/_headers`, for static responses that exist.** Rules
cannot overlap on `Cache-Control`, so no result depends on Cloudflare's
rule order or on the `!` detach:

- `/*` sets the seven security headers and nothing else;
- `/_astro/*` sets `Cache-Control` to A (below);
- each unhashed HTML page directory and each unhashed JS or CSS file gets
  `no-cache` through one literal rule per file;
- each unhashed file outside `/_astro/` with a week-cache extension gets
  `public, max-age=604800`, through one literal rule per file;
- `/site.webmanifest` gets `Content-Type: application/manifest+json`
  through a literal rule.

The build step lists the files from `dist/` itself, excluding `dist/_astro/`.
The build fails if:

- any two rules can match the same path and both set `Cache-Control`;
- a path under `/_astro/` gets a per-file rule;
- a line passes 2,000 characters;
- there are more than 90 rules.

Today about 20 rules are needed; the 74 hashed files share the one splat.

**Layer 2: zone rules on the two hostnames, for what `_headers` cannot
do.** Response-header rules keyed on the status code:

- status 404: set `Cache-Control: no-store`;
- status 307 or 308: set `Cache-Control: no-cache`;
- status 404, 307 or 308: set the seven security headers.

A set replaces a header rather than adding a second copy. Every
routing-generated response therefore has its cache value and headers from
these rules, whatever path it was for. A Cache Rule makes
`/privacy/analytics-policy` bypass cache on both hostnames.

These rules sit in the zone's configuration, so the build test cannot see
them. They are written out in the PR that adds them, created by the owner,
and checked by `check-live` on staging.

**Layer 3: the Worker,** for its own responses (below).

**The zone rules are required, not a fallback.** The staging measurements
(below) must show all of these:

- the status-keyed rules apply to the static-assets 404 and 307 responses;
- each header comes out exactly once;
- a missing `/_astro/` file gets `no-store`, not the splat's immutable
  value.

If they do, value A is `public, max-age=31536000, immutable` and the
contract holds. If any of them fails, the move stops before Part B: on the
free plan, nothing else can set these headers without running code on
every request. The owner then decides between staying on the current
origin and Workers Paid, where `run_worker_first: true` lets the Worker set
them on every response.

### The analytics policy Worker

About 30 lines of plain JavaScript, with no dependency:

- `GET` and `HEAD` on `/privacy/analytics-policy` answer status 200,
  `application/json`, `Cache-Control: private, no-store`, and the seven
  security headers. The body is `{"mode":"opt-out"}` when
  `request.cf.country` is exactly `US`, and `{"mode":"opt-in"}` for
  anything else: missing `cf`, missing or empty country, `XX`, `T1`, any
  other code. `HEAD` gets the same status and headers with an empty body.
- Any other method gets 405, with `Allow: GET, HEAD`, the seven security
  headers, `Cache-Control: private, no-store`, and an empty body.
- It reads only `request.cf.country`, never a request header, so a
  `CF-IPCountry` or `X-Forwarded-For` header sent by the visitor changes
  nothing. It never logs, stores or returns the country, and uses no Cache
  API, so no response is stored at Cloudflare's edge and shared with
  another visitor.
- Any other request it receives goes to `env.ASSETS.fetch(request)`
  unchanged. With `run_worker_first` limited to the policy path, this is
  only a guard.

The site's script (`src/scripts/analytics-consent.ts`) treats everything
other than a successful JSON `opt-out` as "off by default":

- a non-2xx status;
- a redirect;
- invalid JSON;
- the three-second timeout.

So every failure fails toward analytics off. That includes the free plan's
429 past 100,000 Worker requests a day, which Cloudflare generates without
these headers (departure D5).

### Deploying to staging

- **Dependency.** `wrangler` is an exact-pinned devDependency (MIT OR
  Apache-2.0, approved by the owner on 2026-12-14). It runs only in CI and
  on the maintainer's machine.
- **The configuration file** is `wrangler.jsonc`. It carries an SPDX
  header in a comment and a `REUSE.toml` entry, like the other root
  configuration files.
- **Trigger and gates.** `deploy-staging.yml` runs on `workflow_run` for
  the workflow named `ci`, type `completed`. Its job continues only if all
  of these hold:
  - `workflow_run.conclusion == 'success'`;
  - `workflow_run.event == 'push'`;
  - `workflow_run.head_repository.full_name == github.repository`;
  - `workflow_run.head_branch == 'main'`.

  A pull request run, including a fork PR from a branch named `main`, never
  passes. The job has `permissions: contents: read`, and its actions are
  pinned by SHA, as in `ci.yml`.
- **The exact commit.** Checkout uses
  `ref: ${{ github.event.workflow_run.head_sha }}`, and the job summary
  shows the SHA.
- **Serialized and fresh.**
  - A `concurrency` group keyed on the workflow serializes staging
    deploys.
  - Immediately before the upload, inside the group, the job compares its
    SHA with the current head of `main` through the API. If `main` has
    moved on, it stops as stale. An older passing commit therefore never
    replaces a newer staging deployment.
  - A staging deploy is for the latest commit, never a release record.
    The production procedure is Part B's.
- **Ready gate.** The job also requires the repository variable
  `STAGING_DEPLOY` to equal `on`. The owner sets it after the rehearsal has
  verified the route, the zone rules and the token. While M6 and M7 run,
  it is `off`, so no CI upload changes the version under measurement.
  Until it is set, merging Part A deploys nothing.
- **Credentials.**
  - The GitHub environment `staging`, limited to `main`, holds the secret
    `CLOUDFLARE_API_TOKEN`, scoped to Workers Scripts edit on the one
    account, and the variable `CLOUDFLARE_ACCOUNT_ID`.
  - Only the `wrangler` step receives the token. `npm ci` and the build
    run without it.
- **Steps.**
  1. Build and `npm test` at the exact SHA.
  2. `wrangler deploy --no-routes` (open question 2).
  3. `check-live https://staging.ironafs.org --staging`.
- **What a failure does.** It marks the run red. Staging is not public
  traffic, so a failed staging version stays until the next run or a
  manual `wrangler rollback`.
- **What confines CI.** CI has no production deploy step, and in Part A
  no configuration names a production Worker. The token is not a
  boundary: Cloudflare scopes Workers Scripts edit to the whole account,
  so once a production Worker exists, the staging token could edit it.
  What confines CI to staging is the workflow's own steps, changed only by
  owner-approved merges. Part B must close this before it creates the
  production Worker (see "Credential isolation").
- **Staging visits stay out of the production analytics stream.** Before
  staging is announced anywhere, the owner adds a hostname filter that
  excludes `staging.ironafs.org` to the analytics property. Staging is
  linked from nowhere and is `noindex`.

### `check-live`

`tools/check-live.mjs <base-url> [--staging]` asserts:

- every row of the contract table, for `GET` and `HEAD`;
- for each header, the raw number of occurrences, not only the value;
- no `Set-Cookie`;
- `X-Robots-Tag` present with `--staging` and absent without it;
- a missing `/_astro/` file and a missing page;
- the un-followed `/privacy` redirect;
- `POST` to the policy path giving 405.

For the policy body:
- it accepts only `{"mode":"opt-out"}` or `{"mode":"opt-in"}`;
- with `--expect-country US` it requires `opt-out`;
- it sends `CF-IPCountry: DE` and `X-Forwarded-For` from a non-US address
  and requires the same answer as without them.

**In CI, where it is tested:**
- `npm test` gains the Worker unit tests and a `check-live` test. That
  test runs against `wrangler dev` with the real configuration and
  `dist/`, so `_headers`, routing and the Worker are the real ones.
- The rows that come from zone rules (M1 to M3) cannot exist locally.
  `--local` skips exactly those rows and names them in its output. They
  are checked on staging at every staging deploy.
- Each contract value is broken in turn in a fixture copy, and the test
  shows `check-live` fails on each.
- `tests/e2e/serve.mjs` stays the browser tests' server. It gains the
  shared header module, and nothing else.

### Staging rehearsal

These steps happen once, after Part A lands:
1. The owner creates a proxied `staging` record (`AAAA 100::`), the zone
   rules for `staging.ironafs.org`, and the analytics hostname filter.
   `STAGING_DEPLOY` stays `off`.
2. The maintainer runs `wrangler deploy` once, from the commit on `main`,
   to apply the staging route. Open questions 1 to 3 are settled.
3. M1 to M8 are measured, and the full contract with
   `check-live --staging`.
   - Every measurement records the staged commit SHA and the Worker
     version id it was taken against.
   - M6 deploys its own versions by hand and ends by redeploying the
     commit on `main`.
4. The analytics exclusion is checked in a fresh, disposable browser
   profile, so no production cookie is touched:
   - **Positive control:** allow analytics on `www.ironafs.org` and load
     a page. Confirm the visit appears in the property's real-time view,
     which shows the reporting delay.
   - **The check:** in the same profile, allow analytics on staging and
     load a page. After at least twice the control's delay, confirm the
     staging visit is not reported.
   - Then discard the profile.
5. The owner stores the token in the `staging` environment and sets
   `STAGING_DEPLOY` to `on`. The next push to `main` must deploy and pass
   `check-live --staging`.

Nothing for `www` changes in Part A.

### Part B: requirements carried forward

Part B is designed after the measurements. It must meet each of these,
which the reviews of this design raised:

- **First activation.** The first production release has no previous
  Worker version. Production activation is an explicit Class R gate. It
  activates the exact candidate that passed staging, checks `www` only
  after routing is active, and uses the current origin as the first
  release's rollback.
- **Candidates.** Eligibility is checked before a candidate enters
  production concurrency. The newest eligible candidate is never
  displaced by an ineligible or stale run. The SHA is checked again just
  before promotion.
- **Credential isolation.** The staging credential must not be able to
  edit the production Worker, or the owner must accept, in the Part B
  review, that it can and why. Cloudflare cannot scope Workers Scripts
  edit to one Worker. The options are a separate Cloudflare account for
  staging, or another mechanism Part B names and rehearses.
- **Known-good version.** The known-good version is the last production
  version that passed `check-live` on `www`, recorded when it passed. It
  is never simply "whatever was active", because an interrupted deploy
  can leave an unchecked version active. Each promotion is checked with
  `check-live` on `www`. If the release regressed, the recorded
  known-good version is restored and checked again.
- **Non-US check.** Before activation, the owner checks the policy answer
  from a non-US address (for example a VPN exit), and the result is
  recorded.
- **Credentials.** Every authenticated production step has the
  credentials it needs, and each is rehearsed with the exact token scope:
  - version lookup;
  - deploy;
  - rollback;
  - verification.
- **Quota.** A quota 429 on the policy path is reported as its own
  operational result. It never triggers a version rollback that cannot
  fix it.
- **Failback.** For clients holding proxied answers, failback is
  rehearsed and its recovery window measured. Proxied answers are not
  bounded by the DNS-only record's TTL. Both paths stay usable through
  that window.
- **Route preservation.** Existing routes are confirmed to survive
  routine deploys with the chosen command and token.
- **Zone rules first.** The `www` zone rules exist and have been checked
  before the `www` record is proxied.
- **Retiring the origin.** The current origin is retired only after the
  apex and `.net` names have moved off it, and with a tested recovery path
  for a routing or zone failure.

## Departures from today

- **D1.** `/privacy` redirects with 307 instead of 308. Only links
  without the slash see it.
- **D2.** `Server: cloudflare` replaces the `Web Server` mask.
- **D3.** Compression is Cloudflare's choice (Brotli or gzip), not
  `zstd gzip`.
- **D4.** The policy answers 405 to methods other than `GET` and `HEAD`.
  Today it answers every method.
- **D5.** Past 100,000 Worker requests in a day, the policy path gets
  Cloudflare's 429 without the site's headers, until midnight UTC. The
  budget is per account and shared with staging. Analytics is then off by
  default for new visitors. `check-live` reports a 429 as its own result,
  distinct from a contract failure (see Part B).
- **D6.** This is the same as today, recorded because a review asked:
  - Each deploy serves only its own hashed files, as the current
    origin's deploy does.
  - A page loaded before a deploy that then requests a chunk that was
    removed gets the 404 page for that chunk. That chunk fails; reloading
    the page fixes it.
  - Keeping old chunks would need a mechanism neither host has. It is
    not part of this change.

## Privacy page

The Hosting text says "The edge server uses your IP address to serve pages
… The edge sets no cookie, and routine access logging is off."

The new text must:
- name Cloudflare as the host that serves the pages and estimates the
  country from the IP address;
- say that hosting responses set no cookie and the site's Worker writes no
  logs;
- leave the analytics cookie disclosure as it is;
- promise nothing about Cloudflare's own processing beyond pointing to
  Cloudflare's published privacy terms;
- say that an unknown country means analytics is off by default, as it
  does today.

The owner approves the exact wording in the code PR, before the switch.

## Tests

The failure each guards against is reproduced in a test before the code
that prevents it.

**Worker unit tests** (`node --test`, in `npm test`), calling `fetch` with
fake requests and `env`:

- `US` gives `opt-out`;
- `GB`, `XX`, `T1`, an empty string, missing `country` and missing `cf`
  give `opt-in`;
- `cf.country` `DE` with a `CF-IPCountry: US` header gives `opt-in`;
- `HEAD` gives the `GET` headers and an empty body;
- `POST` gives 405 with its headers;
- every response has the exact header set and no `Set-Cookie`;
- another path goes to `ASSETS.fetch` unchanged.

**Build tests:**

- `dist/_headers` is generated from the module;
- no two rules set `Cache-Control` on the same path;
- no `/_astro/` path has a per-file rule;
- every unhashed file has exactly one cache rule;
- no line passes 2,000 characters;
- at most 90 rules;
- nothing in `dist/` at `privacy/analytics-policy`;
- the zone-rule values in this document equal the module's.

**`check-live`:** as above, in `npm test` against `wrangler dev`, and on
staging at every staging deploy.

**Browser tests:** existing cover with no saved choice, GPC and a saved
choice; the policy request is intercepted as today. New cases: the policy
answers 429, the policy redirects, and the policy times out. In each, no
third-party request is made before a grant.

## Measurements on staging, each settling one question

Each is recorded with the raw response headers, for Part B's design and
the owner's R decision.

- **M1.** A missing path: status, body, and the occurrences of
  `Cache-Control` (`no-store`, once) and of each security header (once).
- **M2.** A missing `/_astro/` file: the same as M1. It must show
  `no-store`, never the immutable value.
- **M3.** The un-followed `/privacy` redirect: status, `Cache-Control`
  (`no-cache`, once) and each security header (once).

  M1 to M3 decide whether the move continues (see "The zone rules are
  required").
- **M4.** For every row of the contract table, the raw occurrences of
  `Cache-Control`: exactly one value each.
- **M5.** The policy path from a US address gives `opt-out`.
  - **The property that matters:** no cache between the visitor and the
    Worker can store one answer and hand it to another request.
  - **Shown by a canary, during the rehearsal with `STAGING_DEPLOY` off:**
    1. Request the policy path twice from the US address, and record the
       answers and the `cf-cache-status` and `Age` headers.
    2. Deploy, by hand, a rehearsal-only build whose Worker inverts the
       mapping (`US` gives `opt-in`). It is never committed to `main`.
    3. Request twice again: both answers must be the inverted ones
       immediately. A cached answer would still show the first build's.
    4. Redeploy the commit on `main` and request again: the answer must
       be `opt-out`.

    No response in the canary may carry `cf-cache-status: HIT` or an `Age`
    header.
  - The zone's Cache Rules list is recorded. The policy bypass rule is
    the only rule that matches the path. If the canary shows Worker
    responses are never cached, the rule is defence in depth. If they can
    be, it is what the canary proved effective.
  - Unit tests and `check-live`'s spoofed-header requests cover non-US
    behaviour. Only a real non-US address can confirm the classification,
    and none is available, so Part B carries a non-US check.
- **M6.** Deploy a staging version without some file X under `/_astro/`
  and at the root. Request each (404), deploy a version with X, then
  request each again: both 200 with X's bytes, without changing the URL.
- **M7.** Missing paths must cost no Worker request.
  - **Procedure.** With `STAGING_DEPLOY` off and no other traffic, send:
    - 50 `GET` and 50 `HEAD` for missing page paths, sent with a real
      browser navigation's request headers (`Accept: text/html,...`,
      `Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`,
      `Sec-Fetch-Site: none`, `Upgrade-Insecure-Requests: 1`), plus 10
      real navigations from Playwright;
    - 50 `GET` and 50 `HEAD` for missing `/_astro/` and root asset paths;
    - as a positive control, 10 `GET` to the policy path.

    Wait until the dashboard shows the 10 control requests, at least 15
    minutes.
  - **Pass.** The Worker's request count rose by the 10 control requests
    and nothing else.
  - **If misses are counted.** Anyone could spend the shared daily budget
    on 404s and force policy 429s. The move stops before Part B, and the
    owner decides between Workers Paid and staying on the current origin.
    The sentence under "Static files" that misses cost no Worker request
    holds only once M7 passes.
- **M8.** `GET /_headers` and `GET /wrangler.jsonc`: 404 with the 404
  page.

## Open questions, each with how it is settled

1. **Can `wrangler deploy` with the staging route run under
   the maintainer's login,** which has `workers_routes` write and zone
   read? Settled by the rehearsal's second step. If not, the owner adds
   the routes in the dashboard.
2. **Does the pinned wrangler support `--no-routes`, and does a deploy
   with it leave routes alone?** Settled on staging: deploy with the flag
   and check the route list before and after. If not, CI keeps a
   route-free configuration of its own. The build test checks it is
   otherwise identical, and the same before-and-after route check is run
   with it on staging.
3. **Does the CI token scope above suffice for the deploy CI will run?**
   That is `wrangler deploy --no-routes`, or the route-free configuration
   if question 2 chose it. Settled on staging with a token of exactly that
   scope, running exactly that command, before the token is stored in
   GitHub.
