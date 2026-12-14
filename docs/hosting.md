<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Hosting on Cloudflare, part A1: the code

## Parts and class

The move from the current origin server to Cloudflare Workers static
assets has four parts. Each is designed and reviewed on its own:

| Part | What it is | Class |
|---|---|---|
| **A1** (this design) | The code only: the header module and `_headers` generation, the policy Worker, the `check-live` tool, their tests, and a cookie fix for non-production hosts. | S |
| **A2** | The staging deploy pipeline and the staging zone rules. | S |
| **A3** | The staging rehearsal runbook (#12). | S |
| **B** | Production activation: the `www` switch, routine production deploys, rollback, failback, the privacy text, and retiring the origin. | R |

**What landing A1 does and does not do:**
- It deploys nothing. It creates no Cloudflare resource and adds no
  credential or deploy workflow.
- It changes nothing a visitor of `www.ironafs.org` gets: the HTML, CSS
  and JS the current origin serves are the same, apart from the cookie fix
  below, which applies only to other hosts.
- What it adds runs only in tests, in local `wrangler dev`, and in CI.

## The effective contract on Cloudflare

This is what `check-live` asserts and A2 to B must deliver. It is the
current origin's behaviour, measured on 2026-12-14, with the departures
the earlier review accepted.

**Security headers.** Every response from the site carries these seven,
each exactly once: pages, assets, redirects, 404s, and the policy answer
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

No hosting response sets a cookie. For `HEAD`, the status and headers are
the same as for `GET`, with an empty body.

| Request | Status | `Cache-Control` | Source on Cloudflare |
|---|---|---|---|
| `/`, `/privacy/`, `/trademarks/`, and every other HTML page directory | 200 | `no-cache` | `_headers` |
| `/privacy` (no slash) | 307, `Location: /privacy/` | `no-cache` | zone rule (A2) |
| `/_astro/*` that exists | 200 | `public, max-age=31536000, immutable` | `_headers` |
| `/_astro/*` that does not exist | 404, the site's 404 page | `no-store` | zone rule (A2) |
| any other missing path | 404, the site's 404 page | `no-store` | zone rule (A2) |
| unhashed `ico gif jpeg jpg png svg woff woff2 webp avif webmanifest txt xml` outside `/_astro/` | 200 | `public, max-age=604800` | `_headers` |
| `/site.webmanifest` | 200, `application/manifest+json` | `public, max-age=604800` | `_headers` |
| `/intro-gate.js` and other unhashed JS or CSS | 200 | `no-cache` | `_headers` |
| `GET`/`HEAD /privacy/analytics-policy` | 200, `application/json` | `private, no-store` | Worker |
| any other method on `/privacy/analytics-policy` | 405, `Allow: GET, HEAD`, empty body | `private, no-store` | Worker |
| on the staging hostname only, every response | | | adds `X-Robots-Tag: noindex`, exactly once (zone rule, A2) |

**The policy body.** It is `{"mode":"opt-out"}` when the visitor's country
is `US`, and `{"mode":"opt-in"}` otherwise, including an unknown country.

**Departures from the current origin**, accepted in the earlier review:

| | Current origin | On Cloudflare |
|---|---|---|
| Trailing-slash redirect | 308 | 307 |
| `Server` header | `Web Server` mask | `Server: cloudflare` |
| Compression | `zstd gzip` | Cloudflare's choice |
| Other methods on the policy path | answered | 405 |
| A policy request past the free plan's daily Worker limit | answered | Cloudflare's 429, without the site's headers |

The site's script treats a 429 like any failure: analytics is off by
default. `check-live` reports a 429 as its own result, distinct from a
contract failure.

## One header module

`src/hosting/headers.mjs` exports:
- the seven security headers;
- the cache values;
- the policy response headers;
- the zone-rule specification A2 will install.

Its users:

1. `tools/write-headers.mjs`, run by `npm run build` after `astro build`,
   writes `dist/_headers`;
2. the Worker;
3. `tests/e2e/serve.mjs`. Its current headers have drifted from
   production: a different HSTS and `Permissions-Policy`, and no
   `X-Frame-Options`. It takes them from the module, and nothing else in
   it changes;
4. `check-live`, for its expected values.

**`dist/_headers`.** Rules never overlap on `Cache-Control`, so no result
depends on rule order or on `!` detach:

- `/*` sets the seven security headers and nothing else;
- `/_astro/*` sets `public, max-age=31536000, immutable`;
- each HTML page directory gets one literal rule setting `no-cache`;
- each unhashed JS or CSS file gets one literal rule setting `no-cache`;
- each unhashed week-cache file outside `/_astro/` gets one literal rule
  setting `public, max-age=604800`;
- `/site.webmanifest` gets `Content-Type: application/manifest+json`,
  through its literal rule.

The inventory is every servable file in `dist/`. It excludes `dist/_astro/`
and the generated control file `dist/_headers` itself.

**The build fails if:**
- two rules can match one path and both set `Cache-Control`;
- a `/_astro/` path has a per-file rule;
- a servable file outside `/_astro/` has no cache rule;
- a line passes 2,000 characters;
- there are more than 90 rules.

## The policy Worker

`worker/index.mjs`: plain JavaScript, no dependency, using the header
module.

- **`GET` and `HEAD` on `/privacy/analytics-policy`.** The answer is 200,
  `application/json`, `Cache-Control: private, no-store`, and the seven
  security headers.
  - The body is `{"mode":"opt-out"}` only when `request.cf.country` is
    exactly `US`.
  - Otherwise it is `{"mode":"opt-in"}`: a missing `cf`, a missing or
    empty country, `XX`, `T1`, or any other code.
  - `HEAD` gets the same status and headers with an empty body.
- **Any other method** gets 405, `Allow: GET, HEAD`, the seven security
  headers, `Cache-Control: private, no-store`, and an empty body.
- **What it reads.** It reads only `request.cf.country`, never a request
  header. It never logs, stores or returns the country, and uses no Cache
  API.
- **Every other request** goes to `env.ASSETS.fetch(request)` unchanged.

## Local configuration

**`wrangler.jsonc`** has an SPDX header comment and a `REUSE.toml` entry.
It configures `wrangler dev` and nothing more:
- `main` is `worker/index.mjs`;
- assets come from `./dist`, binding `ASSETS`;
- `not_found_handling: "404-page"`, `html_handling: "auto-trailing-slash"`
  and `run_worker_first: ["/privacy/analytics-policy"]`;
- `workers_dev: false` and `preview_urls: false`;
- observability is off;
- `compatibility_date` is pinned;
- it has no routes and no environments.

A2 adds what deploying needs. A build test fails if the file gains
`routes`, `env` or `workers_dev: true` before A2.

**`wrangler`** is an exact-pinned devDependency (MIT OR Apache-2.0,
approved by the owner on 2026-12-14). It runs only in tests and CI, never
with a credential.

## `check-live`

`tools/check-live.mjs <base-url> [--staging] [--local] [--expect-country US]`
asserts every row of the contract table, for `GET` and `HEAD`:

- statuses, and redirect destinations without following redirects;
- each header's raw number of occurrences and its exact value;
- no `Set-Cookie`.

The paths include:
- every HTML page directory in `dist/`, including `/trademarks/`;
- a missing page and a missing `/_astro/` file;
- `/privacy`;
- one file of each cache class;
- `POST` to the policy path.

**`X-Robots-Tag`.** With `--staging`, it requires exactly
`X-Robots-Tag: noindex`, once. Without it, it requires the header to be
absent.

**The policy body.** It accepts only `opt-out` or `opt-in`. With
`--expect-country US` it requires `opt-out`. It also sends
`CF-IPCountry: DE` and a non-US `X-Forwarded-For`, and requires the same
answer as without them.

**Exit codes:** 0 pass, 1 contract failure, 3 the policy path answered 429
(reported separately).

**`--local`** skips exactly the assertions that need zone rules: the
404s' `Cache-Control`, the redirect's `Cache-Control` and security
headers, and `X-Robots-Tag`. It prints each skipped assertion.

**Tested in `npm test`:**
- **Local mode** against `wrangler dev` on the built `dist/`, so
  `_headers`, routing and the Worker are the real ones.
- **Full mode** against `tests/fixtures/zone-proxy.mjs`. This small
  server forwards to `wrangler dev` and applies the zone-rule
  specification from the header module as A2 will install it, so the
  specification itself is under test.
- **Each contract value broken in turn** in the fixture, and in a copied
  `dist/_headers`, showing `check-live` fails on each.
- **The 429 path**, through the fixture, showing exit code 3.

## Cookie fix for hosts other than production

Today, on any hostname, `clearCookies` expires matching cookies on every
parent domain, and Google's tag writes its cookies on the registrable
domain `.ironafs.org`. So on a staging host under `ironafs.org`, the tag
would share production's cookies, and declining would delete them.

The fix, in `src/scripts/analytics-consent.ts` and `src/data/analytics.ts`:
- `productionHost` is `www.ironafs.org`;
- on any other hostname, the tag is configured with
  `cookie_domain: 'none'` (host-only cookies) and the cookie prefix
  `ironafs_nonprod`;
- clearing touches host-only cookies only, never a parent domain.

On `www.ironafs.org`, behaviour is unchanged: the same cookie domain,
prefix and clearing.

**Unit tests** cover the domain list `clearCookies` uses (production gets
the same list as today, other hosts only the host) and the tag's cookie
configuration per host.

**Browser test.** On a non-production host, a page with cookies seeded on
the parent domain is allowed and then declined. The seeded cookies
survive.

## Repository text

- **AGENTS.md.** "It has no server code or accounts" becomes a statement
  that the repository holds a small edge Worker for the regional analytics
  check, not yet deployed, and no accounts.
- **The privacy page is not changed in A1.** Its Cloudflare wording is
  Part B's. Part B must make the deployed text accurate on both
  activation and failback, so a build served by the current origin never
  says Cloudflare.

## Tests

The failure each guards against is reproduced in a test before the code
that prevents it.

**Worker unit tests** (`node --test`):
- `US` gives `opt-out`;
- `GB`, `XX`, `T1`, an empty string, a missing country and a missing `cf`
  give `opt-in`;
- `cf.country` `DE` with a `CF-IPCountry: US` header gives `opt-in`;
- `HEAD` matches `GET` with an empty body;
- `POST` gives 405 with its headers;
- every response has the exact headers and no `Set-Cookie`;
- other paths go to `ASSETS.fetch` unchanged.

**Build tests:**
- `dist/_headers` comes from the module;
- the rule properties above;
- the inventory excludes `_headers` and `/_astro/`;
- nothing exists in `dist/` at `privacy/analytics-policy`;
- `wrangler.jsonc` holds no deploy keys.

**`check-live` tests:** as above.

**Browser tests:**
- the existing policy timeout case stays as it is;
- new: the policy answers 429, and the policy answers with a redirect. In
  each, analytics stays off by default and no third-party request is made
  before a grant;
- the non-production cookie case above.

**`serve.mjs`** uses the module. The existing browser suite must still
pass.

## Requirements carried to later parts

Each comes from the reviews of the first design (closed PR #11) and stays
a requirement of its part.

**A2, the staging deploy pipeline:**
- **The deploy job is separate from the build.** Build and test run
  without secrets. A fresh job, holding the credential, deploys an
  artifact bound to the checked SHA, using a separately installed, pinned
  `wrangler` and a validated staging-only configuration. No build hook or
  artifact-provided executable runs in it.
- **Gates.** CI success, upstream event `push`, this repository, branch
  `main`, and the exact `head_sha`.
- **Eligibility before the concurrency group.** It is checked before a
  run enters the group, with a mechanism that keeps the newest eligible
  SHA, and freshness is checked again right before the upload.
- **A ready gate.** It stays off until A3's rehearsal passes.
- **Staging zone rules,** each with an exact `staging.ironafs.org`
  hostname predicate, the cache bypass included:
  - 404: `no-store`;
  - 307 and 308: `no-cache`;
  - 404, 307 and 308: the seven headers;
  - `X-Robots-Tag: noindex`;
  - the policy bypass.

  No `www` rule is created before B.
- **The token is not a boundary.** It can reach any Worker on the account.
- **The quota is shared** with production when both are in the same
  account.

**A3, the rehearsal runbook:** as in #12.

**B, production activation:** the requirements listed in the closed
design's "Part B: requirements carried forward":
- first activation;
- candidates;
- credential isolation;
- the known-good version;
- the non-US check;
- credentials;
- quota;
- failback;
- route preservation;
- zone rules first;
- retiring the origin.

B also carries the privacy text's timing (above).
