<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Hosting on Cloudflare

Cloudflare Workers Static Assets serves `www.ironafs.org` and
`staging.ironafs.org`, with a small Worker for the regional analytics
check. [Deploying the site](deployment.md) covers the checked candidate,
managed zone rules, cutover and recovery.

## Production routing

The production Worker is `ironafs-site-production`. The dashboard
binds exactly `www.ironafs.org/*` in fail-closed mode. The temporary
rehearsal route `preflight.ironafs.org/*` uses the same Worker and
fail-closed setting. Staging keeps its Workers Custom Domain.
Only the analytics policy path matches `run_worker_first`. Deployments
carry the Worker and its static assets, with route and DNS management
handled in the dashboard.

Use a dashboard Single Redirect on exactly `ironafs.org` that returns
308 with destination
`concat("https://www.ironafs.org", raw.http.request.uri.path)`
and query preservation enabled. The bare name has no Worker route.
Set `Strict-Transport-Security` to
`max-age=31536000; includeSubDomains; preload` on bare 308 responses
with an exact-host response-header transform placed first in the phase.
Keep zone-wide HSTS settings unchanged. A separate Single
Redirect matches `http.host eq "www.ironafs.org" and not ssl` and
returns 308 with the same destination expression and query preservation.

Check the bare redirect with GET and HEAD without following redirects,
using `/`, `/privacy/`, `/privacy?x=1&y=2`, `/a%2Fb/%7Ename?x=%2F`,
a missing page and the policy path. Require one absolute HTTPS
`Location` preserving the path, percent-encoding and query,
exactly one HSTS field, no cookie or indexing restriction and empty
HEAD bodies. Follow separately to verify the destination without a
loop. The [activation runbook](deployment.md#production-activation)
requires these checks through confirmed proxied addresses on the bare
name and an exact HTTP 308 check on `www`.

## The effective contract on Cloudflare

`check-live` enforces this contract on staging and production. Its literal values live in `tests/fixtures/hosting-contract.json`,
transcribed from the tables below and never imported from the code it
checks.

**Security headers.** Each of these seven is present exactly once on
every response class marked "all seven" below.

| Header | Value |
|---|---|
| `Content-Security-Policy` | `default-src 'self'; script-src 'self' https://www.googletagmanager.com; style-src 'self'; img-src 'self' data: https://www.google-analytics.com https://region1.google-analytics.com https://www.googletagmanager.com; font-src 'self'; connect-src 'self' https://www.google-analytics.com https://region1.google-analytics.com https://www.googletagmanager.com; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains; preload` |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()` |
| `Cross-Origin-Opener-Policy` | `same-origin` |

**Response classes.** For `HEAD`, the status and headers are the same as
for `GET`, with an empty body. No response in any class sets a cookie.

The "Source" column says where each value comes from:
- **`_headers`**: `dist-cloudflare/_headers`;
- **zone**: the zone rules, defined in `src/hosting/headers.mjs` and installed as in [Deployment](deployment.md#zone-rules);
- **Worker**: `worker/index.mjs`.

| # | Request | Status, body | `Cache-Control` | Security headers | Source |
|---|---|---|---|---|---|
| C1 | `/` and every HTML page directory (`/privacy/`, `/trademarks/`, …) | 200, the page, with `Vary: Accept-Encoding` | `no-cache` | all seven | `_headers` |
| C2 | a page directory without its slash (`/privacy`) | 307, `Location: /privacy/` | `no-cache` | all seven | zone (set), on top of whatever assets send |
| C3 | `/404.html` | 307, `Location: /404` | `no-cache` | all seven | zone (set) |
| C4 | `/404` | 200, the 404 document | `no-cache, no-transform` | all seven | `_headers` (literal rule) |
| C5 | `/_astro/` file that exists | 200 | `public, max-age=31536000, immutable` | all seven | `_headers` |
| C6 | missing path under `/_astro/` | 404, the 404 document | `no-store, no-transform` | all seven | zone (set) |
| C7 | any other missing path | 404, the 404 document | `no-store, no-transform` | all seven | zone (set) |
| C8 | unhashed week-cache file (`ico gif jpeg jpg png svg woff woff2 webp avif webmanifest txt xml`) outside `/_astro/` | 200 | `public, max-age=604800` | all seven | `_headers` |
| C9 | `/site.webmanifest` | 200, `Content-Type: application/manifest+json` | `public, max-age=604800` | all seven | `_headers` |
| C10 | unhashed JS or CSS (`/intro-gate.js`) | 200 | `no-cache` | all seven | `_headers` |
| C11 | `GET`/`HEAD /privacy/analytics-policy` | 200, `Content-Type: application/json`, body exactly `{"mode":"opt-out"}` for country `US`, else exactly `{"mode":"opt-in"}` | `private, no-store` | all seven | Worker |
| C12 | another method on the policy path | 405, `Allow: GET, HEAD`, empty body | `private, no-store` | all seven | Worker |
| C13 | the policy path with a qualifying platform 429 | rate limiting of unknown cause | exempt | exempt | platform |
| C14 | every response on the staging hostname except C13 | | | | adds `X-Robots-Tag: noindex`, exactly once (zone, staging only; never on `www`) |

**"Zone (set)"** means the rule replaces a header if the assets layer has
already sent it. Whatever `_headers` does or does not apply to
`not_found_handling` and `html_handling` responses, each header is present
exactly once. The local harness test records what the pinned `wrangler`
sends on C2, C3, C6 and C7.

**`no-transform` on error pages.** The 404 document (C4, C6 and C7)
carries `no-transform`. Cloudflare documents that it stops body changes by
its features, and it also stops compression. Redirects (C2, C3) have no
body, and unhashed JS and CSS (C10) keep `no-cache`.

**Compressed pages.** The normal pages (C1) leave `no-transform` out so
that Cloudflare compresses them. For a client that offers only gzip, the
answer is gzip. On staging, Chromium, which offers more encodings, received
zstd. A client that asks for `identity` receives the plain file. Every C1
answer carries `Vary: Accept-Encoding` exactly once, so that a shared cache
does not hand a compressed page to a client that cannot read it. The header
comes from `_headers`: on staging, Cloudflare did not add it by itself.

Without `no-transform`, a Cloudflare feature that rewrites HTML could change
a page. Keep the [listed features](deployment.md#html-changing-features)
off. `check-live` compares every C1 `GET` and the browser-shaped C4 and C7
`GET`s with their files byte for byte.

The policy-path exemption is limited to C13. A failed policy request
leaves the browser off by default. A failure affecting ordinary pages
requires [production recovery](deployment.md#production-recovery).

## The hosting module

`src/hosting/headers.mjs` exports:
- the seven security headers (`securityHeaders`);
- the six `Cache-Control` values (`cache`);
- the `Vary` value of the normal pages (`pageVary`);
- the week-cache extension list (`weekExtensions`) and manifest media type
  (`manifestType`);
- the policy response headers (`policyHeaders`);
- **the zone rules as data (`zoneRules`)**: each rule has an `id`, an exact
  hostname list (`hosts`), a `phase` (`response` or `request`), a `when`
  condition, and an `action`. A `when` condition combines its optional
  `path` and `statuses` with AND, and its optional `except` excludes only
  the intersection of its `path` and `statuses`. Response rules carry a
  `set` map of headers; request rules carry `{ cache: 'bypass' }`.

`src/hosting/policy.mjs` exports the policy path (`/privacy/analytics-policy`),
media type (`application/json`), `Allow` value (`GET, HEAD`), exact policy
bodies (`policyBodies`), and the browser's policy acceptance function
(`acceptedPolicy`).

**Managed zone rules.** [Deployment](deployment.md#zone-rules) installs
Z1 through Z4 for the exact staging hostname. The exact `www.ironafs.org`
copies use refs `ironafs-www-z1`, `ironafs-www-z2`, and `ironafs-www-z4`
and description prefix `IronAFS www `. They use the same actions and
path or status conditions as staging. Z3 is staging-only. Each phase
orders foreign rules first, then the production block, then staging.

| | Hostname | Path | Status | Action |
|---|---|---|---|---|
| Z1 | exactly `staging.ironafs.org` | any | 404 | set `Cache-Control: no-store, no-transform` and the seven headers |
| Z2 | exactly `staging.ironafs.org` | any | 307, 308 | set `Cache-Control: no-cache` and the seven headers |
| Z3 | exactly `staging.ironafs.org` | any, except the status 429 response on exactly `/privacy/analytics-policy` (C13) | any | set `X-Robots-Tag: noindex` |
| Z4 | exactly `staging.ironafs.org` | exactly `/privacy/analytics-policy` | request phase | cache bypass |

**Users of the hosting modules:**

1. **`tools/build-cloudflare.mjs`.** Run by `npm run build:cloudflare`
   after `npm run build` (`astro build`), it removes any existing
   `dist-cloudflare/`, copies `dist/` into a fresh `dist-cloudflare/`,
   writes `dist-cloudflare/_headers`, and writes `inventory.json` outside
   `dist-cloudflare/` with each asset's path, size and SHA-256. The
   ordinary `dist/` output stays byte-for-byte untouched and holds no
   `_headers` file.
2. **`worker/index.mjs`.** Uses `policyHeaders` and `src/hosting/policy.mjs`.
3. **`tools/zone-rules.mjs`.** Renders the selected host's entries from
   `zoneRules` for Cloudflare's Rulesets API ([Deployment](deployment.md#zone-rules)).
4. **`src/scripts/analytics-consent.ts`.** Uses `policyPath` and
   `acceptedPolicy`.
5. **`tests/e2e/serve.mjs`.** Uses `securityHeaders`, `policyHeaders` and
   `src/hosting/policy.mjs` for the local browser test server.
6. **`tests/fixtures/zone-proxy.mjs`.** Executes `zoneRules` against local
   requests and responses.
7. **`tools/deploy/deploy.mjs`.** Imports `policyPath` to check
   `wrangler.jsonc`'s `run_worker_first` and copies
   `src/hosting/headers.mjs` and `src/hosting/policy.mjs` into the deploy
   candidate via `workerInputs`.
8. **`tests/e2e/cookie-hosts.spec.mjs`.** Imports `policyPath` to wait for
   the server's policy response.
9. **`tools/mobile-budget.mjs`.** Uses `policyPath` and `acceptedPolicy` to
   verify opt-in mode before the Lighthouse runs.
10. **`tests/build/bundle.test.mjs`.** Checks that the CSP in `securityHeaders`
    permits the phone's graphics worker through `script-src`.
11. **`tests/build/hosting-unit.test.mjs`.** Checks headers and policy
    against the hosting contract.
12. **`tests/build/zone-proxy.test.mjs`.** Checks each host's `zoneRules`.
13. **`tests/e2e/analytics.mjs`.** Imports `policyPath` to count policy
    requests and check the browser's fetch options.
14. **`tests/e2e/privacy.spec.mjs`.** Imports `policyPath` to route policy
    requests and wait for the server's policy response.
15. **`tools/check-analytics-tag.mjs`.** Uses `policyPath`, `policyMediaType`
    and `policyBodies` to serve the policy for each manual check mode.

`check-live` does **not** use the hosting modules. Its expectations come
from `tests/fixtures/hosting-contract.json`. A golden test asserts that the
modules' values equal that file's, so a wrong value in code fails a test
instead of spreading to the checker.

**`dist-cloudflare/_headers`.** Rules never overlap on `Cache-Control`:

- `/*` sets the seven security headers and nothing else;
- `/_astro/*` sets C5's `public, max-age=31536000, immutable`;
- one literal rule each for every other file in `dist/`:
  - for `/` and for every HTML page directory (`x/index.html` mapped to
    `/x/`): `no-cache` and `Vary: Accept-Encoding`;
  - for `/404` (`404.html`): `no-cache, no-transform`;
  - for every unhashed `.js` or `.css` file: `no-cache`;
  - for every unhashed week-cache file: `public, max-age=604800`;
  - `/site.webmanifest` is a specialization of C8: one literal rule setting
    both `Cache-Control: public, max-age=604800` and
    `Content-Type: application/manifest+json`.

**The build fails if:**
- `dist/` contains a dot-file, a dot-directory, a non-regular file,
  `_headers`, or a path at or under `/privacy/analytics-policy` (including
  `/privacy/analytics-policy.html`);
- an inventory file has no cache rule, or its literal path contains
  whitespace, `*`, `:` or `#`;
- two rules can match one path and both set `Cache-Control`;
- a `/_astro/` path has a literal rule;
- a `_headers` line passes 2,000 characters;
- `_headers` has more than 90 rules;
- `dist-cloudflare/` contains `_worker.js`, `_routes.json`, `_redirects`,
  an empty directory, a file over 25 MiB, or more than 20,000 files.

**Candidate handoff.** Static assets live in `dist-cloudflare/`, verified
against `inventory.json`. The Worker entry point (`worker/index.mjs`), its
imports (`src/hosting/headers.mjs` and `src/hosting/policy.mjs`) and
`wrangler.jsonc` stay outside `dist-cloudflare/`. CI and the deploy
workflow bind both the assets and the Worker inputs to the same commit SHA
([Deployment](deployment.md)).

## The policy Worker

`worker/index.mjs` is plain JavaScript with no third-party dependency,
importing from `src/hosting/headers.mjs` and `src/hosting/policy.mjs`.

- **`GET` and `HEAD` on exactly `/privacy/analytics-policy`.** The
  response is C11. The body is `{"mode":"opt-out"}` only when
  `request.cf?.country === 'US'`. Otherwise it is `{"mode":"opt-in"}`:
  a missing `cf`, a missing or empty country, `XX`, `T1`, or any other
  code. `HEAD` returns a `null` body.
- **Any other method on `/privacy/analytics-policy`** gets C12 with a
  `null` body.
- **What it reads.** Only `request.cf?.country`, never a request header. It
  never logs, stores or returns the country, and uses no Cache API.
- **Every other path** goes to `env.ASSETS.fetch(request)` unchanged.

## Invocation accounting

On 2026-12-21, staging recorded exactly one Worker invocation for twenty
missing-path requests and one policy POST. The static `404-page` handler
answered the misses. Qualifying requests to the analytics policy path
invoke the Worker. Successful static assets are free and unlimited.

In the production rehearsal, take before-and-after counts for ten
distinct missing hashed paths, ten distinct missing page paths, one
policy POST and twenty GETs of existing assets. Expect 404, 405 and 200
respectively. The policy POST is the invocation control. Record any
difference in missing-path accounting and require zero Worker
invocations attributable to the twenty successful asset requests.
If successful assets invoke the Worker or unrelated traffic prevents
attribution, stop before activation. Establish the cause, correct any
configuration or routing defect and repeat the measurement.

The owner approved keeping Workers Paid and its costs on 2026-12-21.
The account includes 10 million requests and 30 million CPU milliseconds
monthly. Additional requests cost $0.30 per million and there is no daily
request limit. Staging and production share that allowance. The zone plan
and the account's Workers allowance are separate. Where supported, set
included-usage notifications at 70% and 90%. At 90%, suspend optional
checks and inspect usage. Without alerts, inspect usage at deploys and
during incidents.

Keep routes fail closed. Investigate a policy-path 429 using the account
meter and provider status. With healthy assets, a policy-only failure
leaves analytics off by default and explicit choices still apply.

## Hosting disclosure

The [privacy policy](https://www.ironafs.org/privacy/) explains that
Cloudflare serves the site and receives the visitor's IP address. The page
makes one extra request when it can read browser storage, finds no saved
analytics choice and Global Privacy Control is off. Cloudflare estimates
the visitor's country and the Worker returns only the default setting. The answer
lasts for the current page. The Worker sets no cookies and keeps no
routine access log. The published paragraph describes the site's Worker.
Its approved review date is 2026-12-26.

The Cloudflare artifact carries this paragraph from its first deploy.
`dist-cloudflare/` contains the same bytes as `dist/` plus `_headers`.
The existing public site retains its neutral wording until the switch.
During DNS convergence, a page can request a hashed asset from the
other release and need a reload.

## The browser's policy check

When the page can read browser storage, finds no saved choice and
Global Privacy Control is off, `src/scripts/analytics-consent.ts` fetches
`/privacy/analytics-policy` with
`cache: 'no-store'`, `credentials: 'omit'`, `redirect: 'error'` and a
three-second timeout. `acceptedPolicy` in `src/hosting/policy.mjs` accepts
the response only if all of these hold:
- the status is exactly 200;
- there is a single `Content-Type` header (no comma-combined field) whose
  media type is `application/json` (case-insensitive, parameters ignored);
- the UTF-8 body bytes (preserving any byte-order mark) equal
  `{"mode":"opt-out"}` or `{"mode":"opt-in"}` byte for byte.

Anything else — a non-200 status, a redirect, a timeout, a wrong or
combined media type, extra whitespace, extra keys, duplicate `mode`
members or a byte-order mark — is treated as a failed check, leaving
analytics off by default.

The page reads the saved choice again when the response arrives, unless
it already holds a refusal. A failed read immediately ends the checking
state and keeps the US default off for the life of the document. An
explicit permission still applies if a later read fails. An unreadable
change reported by another tab turns analytics off.

A saved permission needs a finite expiry later than now and at most 180
days away. The page discards a permission beyond that limit as soon as it
reads it. If removal fails, the page still treats it as no choice. Allow
saves an expiry one minute short of 180 days.

## Analytics tag startup

The first global `gtag('set', …)` supplies the page address as origin
plus pathname, the referrer as origin plus `/` or an empty string, and
the cookie settings. The script queues this command before consent,
`js` and `config`, and appends the async tag after the queue is ready.

Google sends the single page view. The site leaves `send_page_view`
unset so `config` retains Google's documented default. The global page
fields also apply to enhanced measurement events for scroll, outbound
clicks and file downloads.
The CSP's `connect-src` directive blocks the tag's second copy to
`www.google.com`.

## Analytics withdrawal

Once the tag has been inserted, the page adds a Content Security Policy
as soon as analytics turns off: on a refusal here or in another tab, on
return to a page refused meanwhile, when a grant expires and the US
default does not apply, when a failed read ends the US default, or under
Global Privacy Control. It adds the policy before it saves a refusal. The
policy stays in force for the life of the document and applies alongside
the response header.
It restricts connections and scripts to the site's origin and images to
the site's origin or data URLs. The regional check and site assets can
still load. The browser may report a refused analytics attempt in the
console. A Content Security Policy does not cover page navigation,
prefetching, preconnections or WebRTC.

The page cancels any pending tag start, sets the disable flag, clears
analytics cookies, removes the tag and queues a denial when a tag was
present. A readable saved denial reloads the page if the tag was removed.
Declining from the notice shows a one-second acknowledgement before
that reload. Without a readable denial the page stays open with analytics
off. So does a page that finds the refusal only as it is left, if the
browser later restores it. If the browser dropped the denial without an error and still holds
an older grant, that grant applies again after a return from the
browser's history or a change in another tab. Grant expiry also stops analytics when the US default
does not apply.

After the policy is added, Allow starts a fresh page and tag queue only
with a readable valid saved grant. If no valid grant can be read back,
analytics stays off and the notice or preferences explains why.
Until withdrawal adds the policy, an Allow that cannot be saved applies
only to the current page. A readable saved permission takes its place.

## Cookies on hosts other than production

The consent script (`canLoadTag` in `src/scripts/analytics-consent.ts`)
loads Google's tag only on `www.ironafs.org`, `127.0.0.1` and `localhost`.
On every host it checks the policy, shows the notice, honours Global
Privacy Control, saves choices and clears cookies. On staging neither the
US default nor a grant loads the tag. See
[Analytics on staging](deployment.md#analytics-on-staging).

- `src/data/analytics.ts` keeps the static production constants and exports
  `productionHost` (`www.ironafs.org`), `nonProductionPrefix`
  (`ironafs_nonprod`), and the pure function `cookiePlan(hostname)`. The
  plan returns the tag's cookie settings, the active cookie names, the
  legacy cookie names, the ordered clearing domains and the disabled-state
  name predicate. The consent script calls `cookiePlan(location.hostname)`,
  and no module-scope value depends on the host.
- **Two clearing moments:**
  - **at startup:** only the exact legacy names (`_ga` and
    `_ga_RZM2LM714L`), so a reload with a saved grant keeps the active
    prefixed cookies;
  - **when analytics is disabled:** `_ga`, any `_ga_*` name, and the
    plan's disabled names.
- **On `www.ironafs.org`:**
  - the tag uses `cookie_prefix: 'ironafs'` with no `cookie_domain`;
  - disabled-state clearing matches `_ga`, `_ga_*` and the production
    prefixed names;
  - clearing runs in order at host-only, `Domain=www.ironafs.org`, and
    `Domain=ironafs.org`.
- **On any other host:**
  - the plan specifies `cookie_domain: 'none'` and
    `cookie_prefix: 'ironafs_nonprod'`. On loopback these apply to both the
    initial `gtag('set', …)` and the `config`;
  - matching host-only legacy cookies are removed at startup; when
    analytics is disabled, matching host-only cookies with either prefix
    and any host-only `_ga` or `_ga_*` cookies are removed;
  - every expiry is host-only, with no `Domain` attribute. All old `Domain`
    cookies are retained on non-production hosts, including cookies scoped
    to that exact host or to a registrable domain. This preserves the
    host-only clearing rule and protects cookies shared with other hosts.
- **The shared preferences dialog's cookie table**
  (`src/components/AnalyticsConsent.astro`, reading `consent.cookieTable`
  from `src/content/privacy.ts`) is built with the production cookie names.
  On any host other than `www.ironafs.org`, the consent script replaces
  each cookie name in the table with the plan's name, including on staging
  where the tag never runs. On `www.ironafs.org` the table stays unchanged.

## Local configuration and harness

**`wrangler.jsonc`** carries an SPDX header comment and only its
allowlisted keys:
- `name` is `ironafs-site`, `main` is `worker/index.mjs`, and
  `compatibility_date` is pinned;
- `assets` points to `./dist-cloudflare` with binding `ASSETS`,
  `not_found_handling: "404-page"`, `html_handling: "auto-trailing-slash"`
  and `run_worker_first: ["/privacy/analytics-policy"]`;
- `workers_dev` and `preview_urls` are `false`, and `observability` is
  `{ "enabled": false }`.
- It has no `routes`, `env` or remote bindings. A build test checks the
  exact key set, a `YYYY-MM-DD` `compatibility_date` and the values of
  `main`, `workers_dev`, `preview_urls`, `observability` and `assets`;
  `tools/deploy/deploy.mjs` (including its CI `--dry-run`) checks all of
  those and `name`.

**`wrangler`** is an exact-pinned devDependency (MIT OR Apache-2.0,
approved by the owner on 2026-12-14) and is recorded with the build and
test dependencies in `docs/provenance.md`.

**The local Worker harness (`tests/fixtures/wrangler-harness.mjs`)** starts
`wrangler dev --local` as a subprocess:
- staging `wrangler.jsonc`, `worker/index.mjs`, `src/hosting/headers.mjs`,
  `src/hosting/policy.mjs` and `dist-cloudflare/` together in a temporary
  project directory;
- writing empty request metadata (`{}`) to `.wrangler/cache/cf.json` in
  Miniflare's temporary cache, so local runs exercise the unknown-country
  (`opt-in`) default without the emulator's US fallback or a network
  refresh;
- preloading `tests/fixtures/loopback-only.mjs`, which permits loopback TCP
  and IPC sockets and blocks outbound TCP connections to non-loopback hosts;
- clearing the child environment to `PATH`, a fresh temporary `HOME` and
  `WRANGLER_SEND_METRICS=false`, so no `CLOUDFLARE_*` variable or
  developer configuration is inherited;
- binding to `127.0.0.1` on a free local port with a temporary state
  directory, stopping the process and removing all temporary directories on
  exit or failure.

**In CI** (`.github/workflows/ci.yml`), every checkout in the `test` job
sets `persist-credentials: false`.

## `check-live`

`tools/check-live.mjs <base-url> [--connect HOST:PORT] [--staging]
[--local] [--expect-country US|non-US] [--candidate DIR] [--wait SECONDS]`

- **`--candidate DIR`** selects the built site directory to probe and
  compare against (default `dist/`). It must contain `index.html`,
  `404.html`, at least one file under `_astro/`, `site.webmanifest`, and
  `intro-gate.js`. A missing required file fails before any request,
  including with `--wait`.
- **`--connect HOST:PORT`** sends every request to that loopback address
  while keeping the base URL's `Host`. The base URL must be an origin
  without path, query, fragment or credentials.
  - Local fixtures use plain `http://` on a loopback address (such as
    `http://staging.ironafs.org` with `--connect 127.0.0.1:<port>`).
  - Live checks use `https://` with normal TLS verification and refuse
    `--connect` together with an `https://` base URL.
- **What it probes,** for `GET` and `HEAD` unless noted:
  - **C1:** every page directory in the candidate, `/trademarks/` included;
  - **C2:** every non-root page directory without its trailing slash,
    checking `Location` equals the slashed path;
  - **C3 and C4:** `/404.html` and `/404`;
  - **C5:** one hashed file under `/_astro/`;
  - **C6 and C7:** a missing `/_astro/` file and a missing page;
  - **C8:** every candidate file with a week-cache extension outside
    `/_astro/`, excluding the dedicated `/site.webmanifest` probe;
  - **C9:** `/site.webmanifest`;
  - **C10:** `/intro-gate.js`;
  - **C11:** `/privacy/analytics-policy`, with `GET`, `HEAD`, and three
    spoofed `GET` probes (`CF-IPCountry: US`, `CF-IPCountry: DE`, and a
    non-US `X-Forwarded-For`);
  - **C12:** `POST` and `PUT` on `/privacy/analytics-policy`;
  - **browser-shaped:** one more `GET` of every C1 page, of `/404` (C4) and
    of the missing page (C7) with the contract's browser `Accept` and
    `User-Agent` and `Accept-Encoding: identity`, and one more `GET` of every
    C1 page with the same browser headers and `Accept-Encoding: gzip`. The
    browser-shaped probes run in local mode too.
- **Response assertions:**
  - Status and raw occurrence counts and exact values for the contract
    headers: `Location` (without following redirects), `Cache-Control`, the
    seven security headers, `X-Robots-Tag`, `Vary` on C1, `Content-Type`
    on C9 and C11, and `Allow` on C12.
  - Every C1 answer, `HEAD` included, has one `Content-Type` field whose
    media type is `text/html`. Parameters such as a charset are allowed.
  - `Set-Cookie` must always be absent.
  - `Server` is not asserted or recorded by `check-live`.
  - A page `GET` (C1) must include the candidate's `<title>` and canonical
    link. C4, C6 and C7 must include the candidate `404.html`'s `<title>`.
    Plain `GET`s of C4, C6 and C7 check only that marker for body identity.
  - Each plain C1 `GET` sends `Accept-Encoding: identity`, must have no
    `Content-Encoding`, and its body must equal the candidate file byte
    for byte.
  - Each C1 `HEAD` sends `Accept-Encoding: identity`. The answer must have
    zero `Content-Encoding` fields in full and local modes.
  - Static-file `GET`s (C5, C8, C9 and C10) send
    `Accept-Encoding: identity` and require zero `Content-Encoding` fields.
    The body must match the corresponding candidate file byte for byte,
    including binary files. Both readiness and the contract check apply
    these assertions in full and local modes.
  - `HEAD` must have zero body bytes on the wire (checked on a raw TCP or
    TLS connection through close), and C12 must have an empty body.
  - Each browser-shaped identity `GET` must have no `Content-Encoding` and
    its body must equal the candidate file byte for byte (`x/index.html`
    for `/x/`, `404.html` for C4 and C7).
  - Each browser-shaped gzip `GET` must have exactly one
    `Content-Encoding: gzip`. The checker decodes the body (bounded to the
    artifact's length plus one byte), compares it byte for byte, and logs
    only `gzip`, `none` or `other` (never the raw header value).
  - Diagnostic lines never echo response header or body values, and
    percent-encode path characters outside printable ASCII in probe labels.
- **Response limits** apply in local and live modes, in readiness and the
  contract check. All byte limits are inclusive. `A` is the size in bytes
  of the corresponding candidate file.

  | Response | Byte limit |
  | --- | ---: |
  | C1 page, plain or browser identity | A + 65,536 |
  | C2 and C3 redirects | 65,536 |
  | C4, C6 and C7, including browser identity where applicable | `404.html` size + 65,536 |
  | C5, C8, C9 and C10 static files | A + 65,536 |
  | C11 policy GET, including spoofs | 1,024 |
  | C12 policy POST and PUT | 1,024 |
  | C13 policy 429, any non-HEAD method | 262,144 |
  | Every raw HEAD, including C13 | 65,536 for the entire response |
  | Browser gzip GET of a C1 page, received body | A + 65,536 |
  | Browser gzip GET of a C1 page, decoded gzip output | A + 1 |

  HTTP body limits count bytes after HTTP framing and before decoding.
  They do not use `Content-Length`. Node's usual HTTP header parsing
  limits apply. Raw HEAD counts every byte through socket EOF, including
  status lines, informational and final headers, delimiters, unfinished
  header blocks and any bytes after the headers. A small illegal HEAD body
  still fails with `expected an empty body`.

  The gzip probe checks received and decoded bytes independently as they
  arrive. An answer without an encoding uses the received-body limit and is
  compared directly. A gzip error or an empty compressed input reports
  `could not decode the gzip body` after checking status and headers and
  recording `content-encoding: gzip`. A valid member producing zero bytes
  reaches body comparison. Decoded overflow has its own numeric failure.
  The allowances bound application-retained data. Transport and decoder
  buffers have their own overhead.

  A policy-path 429 selects the separate C13 allowance. Cloudflare's actual
  429 body size is unverified, so a larger legitimate reply fails the probe.
  Other unexpected statuses keep the requested probe's allowance.
- **Request time limits** apply independently. Each request has 30 seconds
  total from before request or socket construction through address
  resolution, connection setup, TLS, request transmission, response
  headers and body, gzip completion or raw HEAD EOF. Activity does not
  restart that deadline. The existing 10-second inactivity timeout still
  reports `could not read the response`. The total allowance was chosen
  from workstation cache-HIT measurements. Runner and cache-MISS timings
  are unmeasured. Sequential requests can collectively exhaust the
  deploy's existing 600-second checker budget.

  A limit crossing closes the connection immediately and fails that probe.
  The checker prints the configured limit once per reported crossing.
  The failure lines use these forms with decimal numbers.

  ```text
  <label> failed: response body exceeded <N> bytes
  <label> failed: raw HEAD response exceeded <N> bytes
  <label> failed: decoded gzip body exceeded <N> bytes
  <label> failed: request exceeded <M> ms
  ```

  The contract check continues with subsequent probes and exits 1 on any
  failure, including an oversized 429 or a failure alongside an allowed
  429. Deploy log forwarding still applies its line length and count caps.
- **Policy checks, `--expect-country` and C13:**
  - `--expect-country` requires `opt-out` (`US`) or `opt-in` (`non-US`).
    Without it, either exact body passes.
  - Every successful policy `GET` must independently pass the body and
    country checks and agree with every other successful policy `GET`,
    including the spoof probes.
  - A policy-path `429` (C13) is rate limiting of unknown cause. On every
    such response, `Location`, `Set-Cookie` and `X-Robots-Tag` must be
    absent, and `HEAD` must have an empty body. `Cache-Control` and the
    seven security headers are exempt in both modes, including their
    counts. `Content-Type`, `Allow` and non-`HEAD` body contents are unspecified.
  - If the baseline policy `GET` is rate limited, the first successful
    probe supplies the comparison body. When fewer than two policy `GET`
    probes succeed, there is no pair to compare.
  - On exit 0 or 3, the last line printed is `policy mode: opt-out`,
    `policy mode: opt-in` or `policy mode: none succeeded`.
- **`--staging`:** requires C14 (`X-Robots-Tag: noindex`, except on C13).
  Without `--staging`, `X-Robots-Tag` must be absent on every response.
- **`--local`:** skips only what depends on the zone:
  - on C2, C3, C6 and C7: allows zero or one `Cache-Control` field with any
    value, and zero or one of each security field with the contract value
    required whenever present. The checker reports these skips and observed
    counts for each response and checks status, `Location`, `Set-Cookie`
    and body as in full mode;
  - on the gzip `GET`s: allows an answer without `Content-Encoding`,
    because the local server does not compress, and reports the skip;
  - skips the `--staging` `X-Robots-Tag` requirement. Without `--staging`,
    `X-Robots-Tag` must still be absent.
- **`--wait SECONDS`** (a whole number from 30 to 600, validated with
  `--expect-country` before waiting) waits until the server serves the
  candidate before running the contract check. Each round sends the plain
  `GET` of every probe except C11 and C12, plus the browser-shaped identity
  `GET`s, judged by the same contract assertions. A read error or request
  limit failure fails its probe and the checker continues the round while
  wait budget remains. Readiness requires three consecutive complete
  passing rounds, five seconds apart. A failing round resets the count. The deadline
  applies within each round. If it wins before the individual request
  settles, it cancels the outstanding request without adding a probe
  failure. A request limit that wins first remains a probe failure. An
  interrupted round cannot count toward readiness, and each sleep is
  capped at the remaining wait budget.
  Each started round reports the number of passing requests out of the
  full planned count. The timeout line reports whole seconds elapsed,
  followed by all genuine failures from the interrupted round if it has
  any. Otherwise it reports the immediately preceding completed round's
  failures, if any. Between rounds it uses the last completed round.
  A passing completed round replaces any earlier failures.
  Readiness sends no `HEAD`, spoofed, gzip or policy request. The deploy
  job uses `--wait 300`. Manual and local runs need no wait.
- **Exit codes:**
  - **0:** pass;
  - **1:** any contract failure (even if C13 also occurred), or invalid
    arguments;
  - **3:** only C13 occurred and everything else passed;
  - **4:** the `--wait` limit passed before the candidate was served. No
    contract check ran.

## Tests

The build and browser checks run in `npm test` and `npm run test:e2e`.
The browser tests check the ordered command queue and cookies written by
the mock tag. Google's hit contents, batching and view counts are checked
with the [manual Google tag check](deployment.md#manual-google-tag-check).

**Unit tests** (`tests/build/hosting-unit.test.mjs`, in `npm test`):
- **Golden test:** `src/hosting/headers.mjs` and `src/hosting/policy.mjs`
  match `tests/fixtures/hosting-contract.json`.
- **The Worker:** `US` gives `opt-out`; `GB`, `XX`, `T1`, empty string,
  missing country and missing `cf` give `opt-in`; `cf.country` `DE` with
  `CF-IPCountry: US` gives `opt-in`; `HEAD` matches `GET` with a `null`
  body; `POST` and `PUT` give C12 with a `null` body; exact headers come
  from the contract file with no `Set-Cookie`; other paths go to
  `ASSETS.fetch` unchanged.
- **Tag host allowlist:** `www.ironafs.org`, `127.0.0.1` and `localhost`
  allow the tag. The test checks staging, the bare name, a lookalike
  hostname and an empty hostname as exclusions.
- **`cookiePlan`:** for `www.ironafs.org` it matches the production
  settings, names, legacy names, disabled predicate and all three ordered
  domains; for `staging.ironafs.org`, `127.0.0.1`, `localhost` and another
  non-production host it gives host-only clearing, `cookie_prefix:
  'ironafs_nonprod'`, `cookie_domain: 'none'` and disabled clearing for
  both prefixes.
- **Policy acceptance:** accepts only the two exact bodies with status 200
  and `application/json` (parameters allowed, case-insensitive); rejects
  201, 204, wrong or comma-combined `Content-Type`, extra keys, non-string
  or unknown modes, duplicate `mode` members, leading/interior/trailing
  whitespace and a UTF-8 byte-order mark.

**Build tests** (`tests/build/hosting-build.test.mjs`, in `npm test`):
- `npm run build` runs `astro build` alone; `dist-cloudflare/` equals
  `dist/` byte for byte plus `_headers`; `dist/` has no `_headers`;
  rebuilding after deleting a `public/` asset drops it from
  `dist-cloudflare/` and `_headers` and leaves `dist/` untouched;
- `_headers` has the exact wildcard and literal rules, single-rule
  `/site.webmanifest` specialization, <= 90 rules and <= 2,000 characters
  per line;
- the assembler rejects unclassified extensions, overlapping
  `Cache-Control` rules, literal `/_astro/` rules, rule/line limits,
  dot-files, dot-directories, and asset size (> 25 MiB) or count (> 20,000)
  limits;
- `dist-cloudflare/` holds nothing at `/privacy/analytics-policy`, no
  Worker source or `wrangler.jsonc`, and `inventory.json` sits outside it
  with every asset's path, size and SHA-256;
- `wrangler.jsonc` has the exact allowlisted key set, a `YYYY-MM-DD`
  `compatibility_date` and the expected values for `main`, `workers_dev`,
  `preview_urls`, `observability` and `assets` (`tools/deploy/deploy.mjs`
  checks `name` as well);
- `deploy.mjs`'s `workerInputs` matches `worker/index.mjs`'s full import
  graph;
- every checkout in the `npm test` CI job sets `persist-credentials: false`.

**`check-live` self-tests** (`tests/build/check-live.test.mjs`, against
`tests/fixtures/scripted-server.mjs`, in `npm test`):
- both host contracts, both policy bodies, `--local`, `--candidate`, CLI
  `--connect` and rejection of HTTPS with `--connect`;
- single-assertion mutations generated from the contract file across C1 to
  C12: status, `Set-Cookie`, missing/wrong/duplicate headers, unexpected
  `Location`, wrong bodies and wire-level illegal `HEAD` bodies;
- every candidate C1 page and C2 redirect probed, and swapping two C1 pages
  fails. A byte change confined to plain C1 `GET`s fails too. One confined
  to plain C4, C6 and C7 `GET`s passes when their markers match;
- exact static files pass in readiness and the contract check, with
  identity `GET`s and contract `HEAD`s covering both binary C8 files
  alongside C5, C9 and C10. Same-length substitutions in each class and
  truncation in C5 fail both checks. Encoded and raw bodies carrying
  `Content-Encoding` fail, with raw field counts and no reflection;
- missing `site.webmanifest` or `intro-gate.js` fails probe construction,
  readiness and the contract check before any request;
- `--expect-country` mismatch and each spoof header changing the answer;
- local mode's C2/C3/C6/C7 allowances and failures, and `X-Robots-Tag`
  rejection without `--staging`;
- C13 in both modes, exit-code precedence (1 over 3), baseline rate-limited
  with agreeing or disagreeing spoof probes and `--expect-country`, and the
  `policy mode:` closing line;
- no reflection of header or body values and no redirect following on `GET`
  or wire-level `HEAD`;
- browser-shaped probes: a beacon injected only for browser-shaped
  requests, a one-byte page change with markers intact, and the gzip probe
  on every page (valid gzip, no encoding, which passes only in local mode,
  modified gzip body, other encoding without
  reflection, encoded reply to an identity probe, malformed and zero-input
  gzip, empty decoded output, and decoded overflow);
- exact and one-byte-over body allowances across probe classes, including
  C13, and a poster-sized candidate file that passes both phases. Raw HEAD
  counts informational headers and illegal body bytes against the same
  allowance. Open streams demonstrate early connection closure for an
  undeclared-length GET in both phases, HEAD with complete and incomplete
  headers, and received and decoded gzip crossings. Limit lines report
  only configured values and a limit failure takes precedence over C13;
- injected per-request deadlines close dripping GET and raw HEAD replies,
  including an unfinished GET header. Readiness completes a failed round
  after a request deadline and cancels the request when its own deadline
  wins. Invalid programmatic request deadlines fail before dispatch or
  readiness timing;
- readiness (`waitForCandidate` with an injected clock and CLI `--wait 30`
  with real timers): stale then fresh, timeout with only readiness `GET`s
  and completed-round failures, an edge flipping back once, a stale
  header, a refused connection, no body/header reflection and whole-second
  output, a transient limit failure followed by recovery, CLI exit 4
  with a persistent limit failure, expiry inside a round and during sleep,
  no real readiness timer for an injected clock, bounded sleep,
  cancellation of an outstanding `GET`
  without a read failure, and selection of interrupted-round or
  completed-round failures without reviving older failures. A newline in a
  page directory name is percent-encoded so it cannot forge a readiness
  line. Invalid `--wait` values and an invalid `--expect-country` fail
  before waiting.

**Zone proxy tests** (`tests/build/zone-proxy.test.mjs`, in `npm test`):
- each staging rule (Z1 to Z4) and `www` copy (Z1, Z2 and Z4) tested on
  its own across matching and non-matching hosts (exact, other, prefix and
  suffix lookalikes), paths and statuses (`200`, `307`, `308`, `404`,
  `429`), including replacement of upstream headers;
- exact count of four staging rules and three `www` copies, with no `www`
  Z3 and no firewall rule;
- rule mutations (removing a rule, adding hosts, changing predicates,
  dropping `308` from Z2, removing or broadening Z3's exception, removing
  Z4's bypass) each fail the proxy's own tests;
- Z4's decision log shows `bypass` on `/privacy/analytics-policy` and
  `lookup` on `/` for both hostnames and fails when either bypass is
  removed.

**Harness and integration tests** (`tests/build/wrangler-harness.test.mjs`,
in `npm test`):
- the harness environment allowlist, `loopback-only.mjs` socket guard,
  staged candidate file identity, and cleanup on exit or failure;
- local mode: `check-live --local --expect-country non-US` against the
  harness on `dist-cloudflare/`, recording observed header counts on C2,
  C3, C6 and C7;
- full mode: `check-live` against `tests/fixtures/zone-proxy.mjs` in front
  of the harness for `http://staging.ironafs.org` (with `--staging`) and
  `http://www.ironafs.org` (without `--staging`, testing the `www` copies
  of Z1, Z2 and Z4 with no `X-Robots-Tag`), checking Z4's `bypass` and
  `lookup` decisions and recording `GET` and `HEAD` coverage for every C8
  path on both hosts.

**Zone-rules tool tests** (`tests/build/zone-rules.test.mjs`, in `npm test`)
verify the rendered staging and `--www` rules, staging Z5 retirement,
production placement before staging, sibling preservation, foreign-rule
notices and precedence checks. They also cover concurrent edits, retry
after a partial write and a second apply with no writes.

**Browser tests** (`npm run test:e2e`, using `tests/e2e/serve.mjs`):
- **`tests/e2e/privacy.spec.mjs`** runs on `127.0.0.1` and covers the
  non-production cookie settings, the shared preferences dialog's
  `ironafs_nonprod` cookie names, startup and withdrawal cookie clearing,
  Global Privacy Control, policy timeout (3 s), a 429 policy answer, a
  redirected policy answer (verifying the redirect target receives no
  request), and 200 answers that break the contract (wrong media type,
  extra key, duplicate `mode` members and JSON whitespace).
- **`tests/e2e/cookie-hosts.spec.mjs`** runs only in the `chromium-hosts`
  project (its own CI slice, verified by `tests/build/ci-matrix.test.mjs`),
  mapping `*.ironafs.org` to `127.0.0.1` with a cookie-writing mock tag
  (`tests/fixtures/analytics.mjs`) driven by queued `dataLayer` settings:
  - on `staging.ironafs.org` and `www.ironafs.org` (`opt-in` and `opt-out`
    answered by `serve.mjs`) and on `127.0.0.1` (`opt-in`), the notice and
    status follow the server answer, allow, reload with saved grant and
    decline;
  - on `staging.ironafs.org`, no request to Google is attempted, no
    `ironafs_nonprod_*` cookie appears, seeded exact-host and parent-domain
    `Domain` cookies survive, and the shared dialog shows the
    non-production names;
  - on `127.0.0.1`, the mock writes host-only `ironafs_nonprod_*` cookies
    and declining clears them along with host-only legacy and production
    cookies;
  - on `www.ironafs.org`, the shared dialog shows the production names, the
    mock writes `.ironafs.org` cookies, a saved grant keeps them across
    reload while clearing legacy cookies, and declining clears both
    exact-host and parent-domain cookies.
  - on `www.ironafs.org`, policy 403, 429, 503 and a timeout keep
    analytics off until an explicit grant. GPC then overrides the saved
    grant, disables permission controls and saves a denial.
