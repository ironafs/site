<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Hosting on Cloudflare: design

## Classes

- **Class S.** The code and pipeline: the response headers and the CSP,
  the build and deploy pipeline, and the regional analytics check. This
  design is reviewed before any code.
- **Class R.** Switching `www.ironafs.org` to Cloudflare, and any later
  DNS change for the domain. AI.md lists "the domain and its DNS" as R, so
  the switch is the owner's own decision. It is made after the S work has
  landed and staging has passed, with the record of every measurement
  below in front of the owner.

## Goal

Serve `www.ironafs.org` from Cloudflare Workers static assets instead of
the current origin server. Visitors get the same responses as today, apart
from the listed departures. CI deploys after the owner approves.

**Out of scope:** the apex `ironafs.org` and the `.net` names keep their
current DNS-only records and their redirect from the current origin. Moving
them is a later change of its own.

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

- **`ironafs-site`** serves production. **`ironafs-site-staging`** serves
  `staging.ironafs.org` from the same build.
- Both come from one wrangler configuration with a `staging` environment.
  They differ only in name and route.
- Staging runs under the same zone settings and rules as production, so
  every Cloudflare behaviour below is measured there. It is also the gate
  every routine deploy passes first (see "Deploying").
- Staging carries `X-Robots-Tag: noindex`. A zone response-header rule
  adds it, matched on `http.host eq "staging.ironafs.org"`, so it cannot
  reach production. `check-live` asserts that it is present on staging and
  absent on `www`.
- `workers_dev` and preview URLs are off for both, so the site has no
  `workers.dev` address.

### Routes, not custom domains

- Each Worker is reached by a Workers route (`www.ironafs.org/*`,
  `staging.ironafs.org/*`) on a proxied DNS record.
- The routes are in the wrangler configuration. They are applied only by
  the Class R steps, with the maintainer's login, never by CI (see
  "Deploying").
- With a route, the `www` A record to the current origin stays in place.
  This is what makes the switch and its rollback a single proxy toggle,
  with no window where `www` has no record (see "Switching and rolling
  back").

### Static files

- `assets.directory` is `./dist` and `assets.binding` is `ASSETS`.
- `assets.not_found_handling` is `404-page`, which serves `dist/404.html`
  with status 404.
- `assets.html_handling` is `auto-trailing-slash`, the default.
- `assets.run_worker_first` is `["/privacy/analytics-policy"]`. Only that
  path runs code; every other request is served as a static asset and
  costs no Worker request.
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

**Layer 2: zone response-header rules on the two hostnames, for what
`_headers` cannot do.** They depend on the status code:

- status 404: set `Cache-Control: no-store`;
- status 404, 307 or 308: set the seven security headers.

A set replaces a header rather than adding a second copy. These rules sit
in the zone's configuration, so the build test cannot see them. They are
written out in the PR that adds them, created by the owner, and checked by
`check-live` on staging and on `www`.

**Layer 3: the Worker,** for its own responses (below).

**Value A and the 404 header rows depend on staging measurements M1 to
M3.** Every outcome below is correct as written:

| M1, M2: does a missing `/_astro/` file get the zone 404 rule's `no-store`, as one value? | M3: do the 404 and 307 responses carry the seven headers, by `_headers` or by the zone rule? | Result |
|---|---|---|
| yes | yes | A is `public, max-age=31536000, immutable`. The contract holds. |
| no | yes | A is `no-cache`: hashed files revalidate with an ETag, and a 404 can never be cached past a deploy. The 404 row's `no-store` becomes `no-cache` (departure D6). |
| either | no | The move stops before the switch. Without code on every request, the free plan cannot add the headers. The owner decides between staying on the current origin and Workers Paid, where `run_worker_first: true` lets the Worker add them to every response. |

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

### Deploying

- **Dependency.** `wrangler` is an exact-pinned devDependency (MIT OR
  Apache-2.0, approved by the owner on 2026-12-14). It runs only in CI and
  on the maintainer's machine.
- **Trigger and gates.** `deploy.yml` runs on `workflow_run` for the
  workflow named `ci`, type `completed`. Its first job continues only if
  all of these hold:
  - `workflow_run.conclusion == 'success'`;
  - `workflow_run.event == 'push'`. `ci.yml` runs on `push` only for
    `main`, and the check also refuses pull request runs, including fork
    PRs with a branch named `main`;
  - `workflow_run.head_repository.full_name == github.repository`;
  - `workflow_run.head_branch == 'main'`.

  `permissions: contents: read`. Actions are pinned by SHA, as in
  `ci.yml`.
- **The exact commit.**
  - Checkout uses `ref: ${{ github.event.workflow_run.head_sha }}`.
  - Before building, the job compares that SHA with the current head of
    `main` via the API. If `main` has moved on, it stops as stale, and
    the newer commit's own run deploys instead.
  - The SHA is shown in the job summary the owner approves.
- **Serialized.** `concurrency: { group: deploy, cancel-in-progress: false }`
  covers the whole workflow, so promotion, checks and rollback never
  interleave. The stale check runs again inside the group, after any wait.
- **Approval.** The production job runs in the GitHub environment
  `production`. Deployments are limited to `main`, and the owner is the
  required reviewer.
- **Credentials.**
  - The environment holds the secret `CLOUDFLARE_API_TOKEN`, scoped to
    Workers Scripts edit on the one account, and the variable
    `CLOUDFLARE_ACCOUNT_ID`.
  - Only the two `wrangler` steps receive the token as an environment
    variable. `npm ci` and the build run before them without it.
  - CI deploys with `wrangler deploy --no-routes` (open question 2), so
    it never changes a route.
- **Order, with automatic rollback:**
  1. Build, then `npm test`, at the exact SHA.
  2. Deploy to `ironafs-site-staging`, then run `check-live` against
     `https://staging.ironafs.org`. On failure, stop. Production is
     untouched.
  3. Record production's current version id, then deploy to
     `ironafs-site`.
  4. Run `check-live` against `https://www.ironafs.org`. On failure, run
     `wrangler rollback` to the recorded version id, check again, and fail
     the run.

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
  are checked on staging before every production deploy.
- Each contract value is broken in turn in a fixture copy, and the test
  shows `check-live` fails on each.
- `tests/e2e/serve.mjs` stays the browser tests' server. It gains the
  shared header module, and nothing else.

### Switching and rolling back (Class R)

**Rehearsal on staging, before any production step:**
- the owner creates a proxied `staging` record (`AAAA 100::`) and the
  zone rules;
- `wrangler deploy --env staging` applies the staging route;
- M1 to M5 are measured, and the contract with `check-live --staging`.

Nothing in production changes until all of that passes.

**The switch.** The record of the measurements goes to the owner for the
R decision. Then:

1. Lower the `www` A record's TTL to 60 seconds. Wait out the old TTL.
2. Run `wrangler deploy` with the routes, which applies `www.ironafs.org/*`.
   The record is still DNS only, so the route has no effect yet.
3. Set the `www` record to proxied. Requests then reach the Worker.
   Resolvers holding the old answer reach the current origin, which still
   serves the same site. `www` never has no record.
4. Run `check-live https://www.ironafs.org --expect-country US`.

**Rollback.** Set the `www` record back to DNS only. Within the 60-second
TTL, requests reach the current origin again. Then remove the route.

**Keeping the old origin.** The current origin keeps serving `www` until
the owner retires it, at least 30 days after the switch, in its own
change. Until then, rollback needs nothing but the toggle.

## Departures from today

- **D1.** `/privacy` redirects with 307 instead of 308. Only links
  without the slash see it.
- **D2.** `Server: cloudflare` replaces the `Web Server` mask.
- **D3.** Compression is Cloudflare's choice (Brotli or gzip), not
  `zstd gzip`.
- **D4.** The policy answers 405 to methods other than `GET` and `HEAD`.
  Today it answers every method.
- **D5.** Past 100,000 policy requests in a day, the policy path gets
  Cloudflare's 429 without the site's headers, until midnight UTC.
  Analytics is then off by default for new visitors. `check-live`
  reports a 429 as a failure, so it is noticed.
- **D6.** This applies only if M1 or M2 says no: hashed files are
  `no-cache` with ETag revalidation instead of immutable, and 404s are
  `no-cache` instead of `no-store`.
- **D7.** This is the same as today, recorded because a review asked:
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
staging and `www` at every deploy.

**Browser tests:** existing cover with no saved choice, GPC and a saved
choice; the policy request is intercepted as today. New cases: the policy
answers 429, the policy redirects, and the policy times out. In each, no
third-party request is made before a grant.

## Measurements on staging, each settling one question

Each is recorded in the R decision's record, with the raw response
headers.

- **M1.** A missing path: status, body, `Cache-Control`, and the number of
  occurrences of each security header.
- **M2.** A missing `/_astro/` file: the same as M1. This decides value A
  and D6.
- **M3.** The un-followed `/privacy` redirect and both 404s: the seven
  headers, each exactly once. This decides whether the move continues.
- **M4.** For every row of the contract table, the raw `Cache-Control`
  occurrences: the literal rules and the splat produce exactly one value
  each.
- **M5.** The policy path from a US address gives `opt-out`. Unit tests
  and `check-live`'s spoofed-header requests cover non-US behaviour. Only
  a real non-US address can confirm the classification, and no such
  vantage point is available. This limit is recorded, not assumed away.

## Open questions, each with how it is settled

1. **Can `wrangler deploy` with `--env staging` and the routes run under
   the maintainer's login,** which has `workers_routes` write and zone
   read? Settled by the rehearsal's first step. If not, the owner adds
   the routes in the dashboard.
2. **Does the pinned wrangler support `--no-routes`, and does a deploy
   with it leave routes alone?** Settled on staging: deploy with the flag
   and check the route list before and after. If not, CI keeps a
   route-free configuration of its own, and the build test checks it is
   otherwise identical.
3. **Does the CI token scope above suffice for `wrangler deploy
   --no-routes`?** Settled on staging, with a token of exactly that
   scope, before the token is stored in GitHub.
