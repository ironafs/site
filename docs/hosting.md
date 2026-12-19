<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Hosting on Cloudflare, part A1: the code

## Parts and class

The move from the current origin server to Cloudflare Workers static
assets has three parts. Each is designed and reviewed on its own.

| Part | What it is | Class |
|---|---|---|
| **A1** (this design) | The code only: the header and zone-rule module, the Cloudflare artifact, the policy Worker, `check-live` and its fixtures, tests, a cookie fix for non-production hosts, and a stricter policy check in the browser. | S |
| [**Deployment**](deployment.md) | Staging deploys, zone rules and checks before production. | S |
| **B** | Production activation: the `www` switch, routine production deploys, rollback, failback, the privacy text, and retiring the origin. | R |

## What landing A1 changes

**It deploys nothing.** It creates no Cloudflare resource and adds no
credential or deploy workflow.

**The current origin's artifact stays as it is.** `dist/`, built by
`astro build` as today, holds no new file. The Cloudflare files are
assembled in a separate directory, `dist-cloudflare/` (below), that only
`wrangler` and the tests read.

**The next ordinary release changes the consent script.** It also changes
the script's hashed bundle name and the references to it. On
`www.ironafs.org`:
- the cookies, tag commands and clearing are byte-for-byte what they are
  today;
- one thing visitors could notice: a policy response that breaks its
  contract now leaves analytics off (below). The current origin's
  response meets the contract, so this changes nothing for them today.

On other hosts, the cookie fix applies.

## The effective contract on Cloudflare

The checker enforces this contract on staging and production. It was
measured on the live site on 2026-12-14, with the departures the earlier
review accepted. Its literal values live in
`tests/fixtures/hosting-contract.json`, transcribed from the tables below
and never imported from the code it checks.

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
- **zone**: the zone rules, defined and tested in A1 and installed as in [Deployment](deployment.md#zone-rules);
- **Worker**: `worker/index.mjs`.

| # | Request | Status, body | `Cache-Control` | Security headers | Source |
|---|---|---|---|---|---|
| C1 | `/` and every HTML page directory (`/privacy/`, `/trademarks/`, …) | 200, the page | `no-cache, no-transform` | all seven | `_headers` |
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
| C13 | the policy path past the free plan's daily limit | Cloudflare's 429 | exempt | exempt | platform |
| C14 | every response on the staging hostname except C13 | | | | adds `X-Robots-Tag: noindex`, exactly once (zone, staging only; never on `www`) |

**"Zone (set)"** means the rule replaces a header if the assets layer has
already sent it. So whatever `_headers` does or does not apply to
`not_found_handling` and `html_handling` responses, each header is present
exactly once. The local harness (below) records what the pinned `wrangler`
actually sends on C2, C3, C6 and C7, for the record.

**`no-transform` on HTML.** Every response whose body is HTML (C1, C4, C6
and C7) carries `no-transform`. Cloudflare documents that it stops body
changes by its features, among them the Web Analytics beacon, which it
otherwise inserted into HTML answered to `Accept: text/html` on a US exit
(#32). It also stops Cloudflare compressing those responses. Redirects (C2,
C3) have no body, and unhashed JS and CSS (C10) keep `no-cache`.

**Departures from the current origin**, accepted in the earlier review:

| | Current origin | On Cloudflare |
|---|---|---|
| Trailing-slash redirect | 308 | 307 |
| `/404.html` | 200 | redirects to `/404` |
| `Server` header | `Web Server` mask | `Server: cloudflare` |
| Compression | `zstd gzip` | Cloudflare's choice; HTML is expected to be uncompressed under `no-transform`, until the first deploy's measurement confirms it |
| Other methods on the policy path | answered | 405 |
| Past the free plan's daily limit | answered | C13 |

## The hosting module

`src/hosting/headers.mjs` exports:
- the seven security headers;
- the cache values;
- the policy response headers;
- **the zone rules as data**: each rule has a hostname list, a path
  predicate, a status predicate and its `set` actions.

**Zone rules for staging.** [Deployment](deployment.md#zone-rules) installs all four. B adds `www` copies of Z1, Z2 and Z4 only. Z3 is never installed for `www`.

| | Hostname | Path | Status | Action |
|---|---|---|---|---|
| Z1 | exactly `staging.ironafs.org` | any | 404 | set `Cache-Control: no-store, no-transform` and the seven headers |
| Z2 | exactly `staging.ironafs.org` | any | 307, 308 | set `Cache-Control: no-cache` and the seven headers |
| Z3 | exactly `staging.ironafs.org` | any, except the status 429 response on exactly `/privacy/analytics-policy` (C13) | any | set `X-Robots-Tag: noindex` |
| Z4 | exactly `staging.ironafs.org` | exactly `/privacy/analytics-policy` | request phase | cache bypass |

**Its users:**

1. **`tools/build-cloudflare.mjs`.** Run by a new `npm run
   build:cloudflare` after `astro build`, it copies `dist/` to
   `dist-cloudflare/` and writes `dist-cloudflare/_headers`.
2. **The Worker.**
3. **`tests/e2e/serve.mjs`.** It takes the seven headers from the module,
   and nothing else in it changes. Its current values have drifted from
   production: a different HSTS and `Permissions-Policy`, and no
   `X-Frame-Options`.
4. **`tests/fixtures/zone-proxy.mjs`.** It executes the zone rules
   (below).

`check-live` does **not** use the module. Its expectations come from
`tests/fixtures/hosting-contract.json`. A golden test asserts that the
module's values equal that file's, so a wrong value in the module fails a
test instead of spreading to every checker.

**`dist-cloudflare/_headers`.** Rules never overlap on `Cache-Control`:

- `/*` sets the seven security headers and nothing else;
- `/_astro/*` sets C5's value;
- one literal rule each:
  - for `/`, for every HTML page directory, and for `/404`: C1 and C4's
    `no-cache, no-transform`;
  - for every unhashed JS or CSS file: `no-cache`;
  - for every unhashed week-cache file: C8's value;
- `/site.webmanifest` sets C9's content type, as well as its cache value.

**The inventory.** It covers every file in `dist-cloudflare/` except
`_headers` itself and `/_astro/`. Each HTML file maps to the URL Cloudflare
serves it at: `x/index.html` to `/x/`, and `404.html` to `/404`.

**The build fails if:**
- an inventory file has no cache rule;
- two rules can match one path and both set `Cache-Control`;
- a `/_astro/` path has a literal rule;
- a line passes 2,000 characters;
- there are more than 90 rules.

## The policy Worker

`worker/index.mjs`: plain JavaScript, no dependency, using the module.

- **`GET` and `HEAD` on exactly `/privacy/analytics-policy`.** The
  response is C11. The body is `{"mode":"opt-out"}` only when
  `request.cf?.country === 'US'`. Otherwise it is `{"mode":"opt-in"}`:
  a missing `cf`, a missing or empty country, `XX`, `T1`, any other code.
- **Any other method** gets C12.
- **What it reads.** Only `request.cf.country`, never a request header. It
  never logs, stores or returns the country, and uses no Cache API.
- **Every other request** goes to `env.ASSETS.fetch(request)` unchanged.

## The browser's policy check

The consent script accepts a policy answer only if all of these hold:
- the status is exactly 200;
- the `Content-Type` media type is exactly `application/json` (parameters
  ignored);
- the body parses to an object whose only key is `mode`, with the value
  `opt-in` or `opt-out`.

Anything else is treated as a failed check: analytics is off by default,
as today for a non-2xx answer, a redirect or a timeout. The current
origin's answer meets all three conditions.

## Cookies on hosts other than production

The consent script loads Google's tag only on `www.ironafs.org`,
`127.0.0.1` and `localhost`. On every host it checks the policy,
shows the notice, honours Global Privacy Control, saves choices and
clears cookies. On staging neither the US default nor a grant loads
the tag. See [Analytics on staging](deployment.md#analytics-on-staging).

- `src/data/analytics.ts` keeps its static production constants. The
  privacy page's cookie table reads them at build time.
- It gains:
  - `productionHost = 'www.ironafs.org'`;
  - `nonProductionPrefix = 'ironafs_nonprod'`;
  - a pure function `cookiePlan(hostname)`, returning the tag's cookie
    settings, the names to clear and the domains to clear them on.
  
  The consent script calls `cookiePlan(location.hostname)`, and no
  module-scope value depends on the host.
- **Two clearing moments, kept as today.** The plan returns two name
  sets:
  - **at startup:** only the exact legacy names (`legacyCookieNames`),
    so a reload with a saved grant keeps the active prefixed cookies;
  - **when analytics is disabled:** the broad match: `_ga`, `_ga_*`, and
    the prefixed names of the host's plan.
- **On `www.ironafs.org`,** the plan reproduces today's behaviour exactly:
  - the same `gtag('set', …)` and `config` cookie settings (no
    `cookie_domain`, prefix `ironafs`);
  - the same two name sets;
  - the same expiries: host-only, then each parent domain;
  - the same order of calls.
- **On any other host:**
  - the plan specifies `cookie_domain: 'none'` and the prefix `ironafs_nonprod`.
    On loopback these apply to both the initial `gtag('set', …)` and the `config`.
  - at startup it clears the exact legacy names; when analytics is
    disabled, `_ga`, `_ga_*`, the non-production prefixed names and the
    production prefixed names;
  - every expiry is host-only, with no `Domain` attribute, so it never
    touches a cookie scoped to a parent domain.
- **The privacy page's cookie table** is built with the production names,
  as today. On a non-production host, the consent script replaces each
  cookie name in it with the plan's name, including on staging where
  the tag never runs. On `www.ironafs.org` the table stays unchanged.

## Local configuration and harness

**`wrangler.jsonc`** has an SPDX header comment.
- `main` is `worker/index.mjs`.
- Assets come from `./dist-cloudflare`, binding `ASSETS`, with
  `not_found_handling: "404-page"`, `html_handling: "auto-trailing-slash"`
  and `run_worker_first: ["/privacy/analytics-policy"]`.
- `workers_dev: false` and `preview_urls: false`; observability off;
  `compatibility_date` pinned.
- It has no routes and no environments. A build test fails if it gains
  `routes`, `env` or `workers_dev: true`.

**`wrangler`** is an exact-pinned devDependency (MIT OR Apache-2.0,
approved by the owner on 2026-12-14). It is recorded with the build and
test dependencies in `docs/provenance.md`.

**The harness, `tests/fixtures/wrangler-harness.mjs`,** starts `wrangler
dev --local` as a subprocess:
- with an environment cleared of all but `PATH` and `HOME`, which points
  to a fresh temporary directory, so no `CLOUDFLARE_*` variable or
  developer configuration is inherited;
- with `WRANGLER_SEND_METRICS=false`;
- with temporary config and state directories;
- on a free local port.

It stops the process and removes the directories on exit or failure.

**In CI,** the job that runs it checks out with `persist-credentials:
false`.

## `check-live`

`tools/check-live.mjs <base-url> [--connect HOST:PORT] [--staging]
[--local] [--expect-country US|non-US] [--candidate DIR] [--wait SECONDS]`

- **`--connect`** sends every request to that address while keeping the
  base URL's `Host`. This lets tests use the exact `staging.ironafs.org`
  hostname against a local fixture.
  - Fixtures are plain HTTP on loopback, so their base URL is
    `http://staging.ironafs.org`.
  - Live checks use `https://` with normal TLS verification, and refuse
    `--connect` together with an `https` base URL.
- **What it probes,** for `GET` and `HEAD` unless noted:
  - **C1:** every page directory in `dist/`, `/trademarks/` included;
  - **C2:** `/privacy`;
  - **C3 and C4:** `/404.html` and `/404`;
  - **C5:** one hashed file;
  - **C6 and C7:** a missing `/_astro/` file and a missing page;
  - **C8:** one file per week-cache extension present;
  - **C9:** `/site.webmanifest`;
  - **C10:** `/intro-gate.js`;
  - **C11:** the policy path, with `GET` and `HEAD`;
  - **C12:** `POST` and `PUT`;
  - **browser-shaped:** one more `GET` of every C1 page, of C4 and of C7,
    with the contract file's browser `Accept` and `User-Agent` and
    `Accept-Encoding: identity`, and one of `/` with
    `Accept-Encoding: gzip`.
- **What it checks on every probe:**
  - the status and its exact `Location`, without following redirects;
  - each header's raw number of occurrences and its exact value;
  - the body: the 404 document's marker on C4, C6 and C7, an empty body
    on `HEAD` and on C12, and the exact JSON on C11;
  - on a browser-shaped probe, also that the body equals the candidate's
    file byte for byte (`x/index.html` for `/x/`, `404.html` for C4 and
    C7). The identity probes must have no `Content-Encoding`. The gzip
    probe accepts none or exactly `gzip`, decodes it, and logs which one
    it saw (`gzip`, `none` or `other`, never the raw value): this is the
    compression measurement;
  - no `Set-Cookie`.
- **`--expect-country`** requires `opt-out` (`US`) or `opt-in` (`non-US`).
  Without it, either exact body passes. Each run also sends spoofed
  `CF-IPCountry` headers, `US` and `DE`, and a non-US `X-Forwarded-For`,
  and requires the same answer as without them.
- **`--staging`** requires C14. Without it, `X-Robots-Tag` must be absent.
- **`--wait SECONDS`** (a whole number from 30 to 600) first waits until
  the server serves the candidate. Each round sends the plain `GET` of
  every probe but C11 and C12, and the identity browser-shaped `GET`s, and
  judges them by the same assertions as the contract check. A request that
  cannot be read fails its round. Three passing rounds in a row, five
  seconds apart, mean ready; a failing round starts the count again. It
  logs each round's count, then the time it took, or on timeout the last
  round's failing lines. It sends no `HEAD`, spoofed, gzip or policy
  request. The deploy job uses `--wait 300`.
- **`--local`** skips only what depends on zone rules:
  - on C2, C3, C6 and C7: the `Cache-Control` value, and "exactly once"
    for the security headers, which may be absent or present once, with
    the exact value;
  - C14.

  It prints every skipped assertion.
- **Exit codes:**
  - **0:** pass;
  - **1:** any contract failure, even if C13 also occurred;
  - **3:** only C13 failed and everything else passed;
  - **4:** the `--wait` limit passed before the candidate was served. No
    contract check ran.

**Tests, in `npm test`:**
- **Self-tests** against `tests/fixtures/scripted-server.mjs`, which can
  serve a correct response for each class, or one with a single value
  broken: a status, a `Location`, a header value, a header count, a body,
  a `Set-Cookie`, a policy body inverted for the expected country, a
  spoofed header changing the answer, or a 429 alone or alongside another
  failure. Also a page changed only for browser-shaped requests (the
  beacon), one changed byte with its markers intact, and the gzip probe
  with a correct gzip body, a gzip body of a changed page, another
  encoding, and an encoded reply to an identity probe.

  Readiness, with an injected clock: a page that is stale for a few
  rounds and then fresh, which also fails the contract check alone; a page
  never fresh, which times out with the last round's failing lines and
  only readiness `GET`s; an edge that flips back to the previous page once;
  a previous `Cache-Control` value; a refused request; stale bodies and
  headers carrying a marker that never reaches the log; a page directory
  whose name holds a newline, which the label shows percent-encoded, so it
  cannot forge a readiness line; and, through the
  command line with real timers, `--wait 30` passing and timing out, and
  each invalid `--wait` value refused.

  `check-live` must pass the correct set and fail each broken one with
  the right exit code. The broken cases are generated from the contract
  file, one per assertion.
- **Integration, local mode:** against the harness, on the built
  `dist-cloudflare/`, with `--expect-country non-US`, since the local
  runtime supplies no US country.
- **Integration, full mode:**
  - check-live runs against `tests/fixtures/zone-proxy.mjs` in front of the
    harness, with `--connect`, the base URL `http://staging.ironafs.org`,
    `--staging` and `--expect-country non-US`;
  - it runs a second time with the base URL `http://www.ironafs.org`,
    `--expect-country non-US` and without `--staging`.
    - For that hostname, the proxy applies the `www` copies of Z1, Z2 and
      Z4 that B will install, defined in the module beside the staging
      rules. Z3 has no `www` copy.
    - The full contract must pass, with no `X-Robots-Tag` on any
      response. This also tests B's rule copies;
  - the proxy executes Z1 to Z4 from the module, matching on the `Host`
    header, the path and the status;
  - it logs each request-phase cache decision.

  The proxy has its own tests:
  - each rule variant is tested on its own, for matching inputs and for
    a non-matching host, path or status:
    - a staging variant must not fire for `www.ironafs.org` or
      `staging.ironafs.org.example`;
    - a `www` variant must fire for `www.ironafs.org` and not for
      `staging.ironafs.org` or `www.ironafs.org.example`;
  - Z4's log shows a bypass for the policy path and a cache lookup for
    other paths;
  - **Mutating a rule fails the proxy's own tests, not `check-live`.**
    Each rule is mutated in turn in a copy of the module:
    - removing it;
    - broadening its hostname (a suffix match, or adding `www`);
    - changing its path or status predicate;
    - for Z4, removing the bypass.

    Each mutation must fail at least one proxy test: the match and
    non-match cases, and Z4's decision log. `check-live`'s own mutations
    are the contract values (above).

## Repository text

- **AGENTS.md:**
  - "It has no server code or accounts" becomes: the repository holds a
    small edge Worker for the regional analytics check, not yet deployed,
    and no accounts;
  - the Commands section's `test` line names the new unit, `check-live`
    and Worker tests, and `build:cloudflare`.
- **`REUSE.toml`:** its GPL annotation gains `src/hosting/**`,
  `worker/**`, `wrangler.jsonc` and `docs/hosting.md`.
- **`.gitignore`:** gains `dist-cloudflare/`.
- **`.github/workflows/ci.yml`:**
  - a matrix slice runs the `chromium-hosts` project;
  - every checkout in the job that runs the harness uses
    `persist-credentials: false`.
- **`tools/ci-local.mjs`** gains the same slice.
- **`tests/build/ci-matrix.test.mjs`:**
  - its rule that every spec file is reachable on `chromium-desktop` gets
    one explicit, named exception: `cookie-hosts.spec.mjs` must instead be
    reachable on `chromium-hosts` in its slice;
  - a test asserts that the exception names exactly that file;
  - its other rules stay unchanged.
- **The privacy page is not changed in A1.** Its Cloudflare wording is
  Part B's. B must make the deployed text accurate on both activation and
  failback, so a build served by the current origin never says
  Cloudflare.

## Tests

The failure each guards against is reproduced in a test before the code
that prevents it.

**Unit tests** (`node --test`, in `npm test`):

- **The Worker.**
  - `US` gives `opt-out`.
  - `GB`, `XX`, `T1`, an empty string, a missing country and a missing
    `cf` give `opt-in`.
  - `cf.country` `DE` with a `CF-IPCountry: US` header gives `opt-in`.
  - `HEAD` matches `GET` with an empty body.
  - `POST` gives C12.
  - The exact headers come from the contract file, with no `Set-Cookie`.
  - Other paths go to `ASSETS.fetch` unchanged.
- **`cookiePlan`.**
  - For `www.ironafs.org` it equals a literal copy of today's values.
  - For `staging.ironafs.org`, `127.0.0.1` and `localhost` it gives
    host-only clearing, prefix `ironafs_nonprod` and `cookie_domain:
    'none'`.
- **The policy acceptance check.** A wrong status (201, 204), a wrong
  media type, an extra key, a non-string mode, and an unknown mode are
  all rejected. Only the two exact bodies are accepted.
- **The golden test:** the module equals the contract file.

**Build tests:**
- `dist/` is unchanged by the Cloudflare build: no `_headers` file, and
  the same file list as `astro build` alone;
- the `_headers` rule properties and the inventory above;
- nothing at `privacy/analytics-policy` in `dist-cloudflare/`;
- `wrangler.jsonc` holds no deploy keys.

**`check-live` tests:** as above.

**Browser tests** (`tests/e2e/privacy.spec.mjs`, already in the CI
matrix):

- **The existing assertions that depend on the host move to the
  non-production shape,** since the suite runs on `127.0.0.1`:
  - the tag's cookie settings;
  - the disclosure test that reads the cookie table, which now expects
    the `ironafs_nonprod` names. The
  production shape is covered by `cookiePlan`'s unit test and by the
  production-host case below.
- **The existing policy timeout case** stays as it is.
- **New: a 429 policy answer.** Analytics stays off by default, and no
  third-party request is made before a grant.
- **New: the policy answer redirects** to a URL that would answer
  `{"mode":"opt-out"}`. Analytics stays off by default, and the redirect
  target receives no request.
- **New: a 200 that breaks the contract** (wrong media type, extra key).
  Analytics stays off by default.
- **Cookie isolation.** `tests/e2e/cookie-hosts.spec.mjs` runs only in
  `chromium-hosts`, which maps `*.ironafs.org` to the local server.
  The tag can load only on `www.ironafs.org` and the two loopback names
  `127.0.0.1` and `localhost`. The test mocks any tag request.
  - On staging and `www`, the local server answers C11 in each mode. The
    notice matches the answer. The stored choice and status follow
    allow, reload with a saved grant, then decline.
  - On staging no request to Google is attempted and no
    `ironafs_nonprod_*` cookie appears. Exact-host and parent-domain
    cookies survive. The dialog shows the non-production names.
  - On `127.0.0.1` the mock writes host-only `ironafs_nonprod_*` cookies
    and declining clears them.
  - On `www.ironafs.org` the dialog shows the production names. The mock
    loads, a saved grant keeps the active cookies on reload, and declining
    clears both exact-host and parent-domain cookies.

**`serve.mjs`** uses the module. The existing browser suite must still
pass with only the cookie-shape updates above.

## Acceptance criteria for the code PR

The whole-change read of this design (GPT `gpt-6.2-sol`, xhigh, 2026-12-14)
raised the points below. They settle how A1 is built, not what it
decides, so the code PR must meet each one, and its reviewers check each.
Each is quoted as the reviewer wrote it: the defect, then the fix
required. Where a point and the text above differ, the point governs.

- **W1** (major; docs/hosting.md:175–184, 402–404). The browser rule accepts a parsed object with one key, while the unit-test contract says only the two exact response bodies are accepted. JSON parsing collapses duplicate keys, so a response with two conflicting `mode` members can pass the browser rule with `opt-out` as its final value. Required: Use C11’s two literal bodies for browser acceptance after checking status and media type. Preserve the existing redirect, timeout and credential settings. Test duplicate members and whitespace explicitly.

- **W2** (major; docs/hosting.md:204–223, 397–401, 440–445; src/scripts/analytics-consent.ts:24–34, 103, 170). The promise to preserve production clearing exactly conflicts with the recipe to expire host-only cookies and then each parent domain. Today’s code also sends a `Domain=www.ironafs.org` expiry between the host-only and `Domain=ironafs.org` expiries. The proposed browser test seeds only the parent-domain case. Required: Specify all three production expiries in order and preserve the two existing name predicates. Seed both exact-host and parent-domain cookies in the browser test and verify that production clears both.

- **W3** (major; docs/hosting.md:216–227, 419–448; src/components/AnalyticsConsent.astro:42–50; tests/e2e/privacy.spec.mjs:42–56, 162–174, 218–258). The non-production plan isolates new cookies but leaves migration of old Domain-scoped cookies unspecified. A previous tag can have used a Domain cookie on a non-production host that is itself a registrable domain, and the prescribed host-only expiry leaves that cookie in place. The browser recipe also says to mock the tag as today, although today’s mock sets no cookies. The table it needs to exercise is in the shared preferences dialog. Required: Define which old Domain cookies are deliberately retained to protect production and which can be removed safely. Give the host test a cookie-writing mock driven by the queued settings, assert the actual cookie scope, and test the shared dialog’s disclosure on both hosts.

- **W4** (major; docs/hosting.md:23–35, 122–124, 407–412; package.json:7–12). The Cloudflare build check compares only `dist/` filenames, although A1 promises that the Cloudflare build leaves the ordinary artifact untouched. The copy step also has no clean-output requirement, so copying over an existing `dist-cloudflare/` can retain assets deleted from the current build. Required: Keep `npm run build` on the existing Astro path. Build the Cloudflare output from a fresh copy of that candidate, compare `dist/` paths and file hashes before and after assembly, and test a rebuild after deleting a source asset.

- **W5** (minor; docs/hosting.md:77–78, 138–151; src/pages/site.webmanifest.ts:3–4). `/site.webmanifest` qualifies for the C8 rule for every unhashed `.webmanifest` file, and the generation recipe separately gives it C9’s cache value. The recipe does not say that these instructions produce a single literal rule. Required: Make C9 an explicit specialization of C8. Emit one `/site.webmanifest` rule with one cache value and the manifest content type. The remaining extension and HTML rules cover the current `public/` and Astro outputs.

- **W6** (major; docs/hosting.md:104–118, 319–352). The zone-rule data model describes independent path and status predicates with header `set` actions. Z3 needs a joint path-and-status condition, and Z4 needs a request-phase cache action. The proxy examples also leave gaps in the mutation requirements. The stated lookalike hosts do not catch an `endsWith` mutation, and the full-mode probes never exercise Z2’s 308 branch. Required: Define the rule phases, actions and combined Z3 predicate in A1. Give the proxy independent expected cases for both Z2 statuses, a 429 on the policy path and elsewhere, successful policy responses, hostnames with misleading prefixes and suffixes, and replacement of upstream header values.

- **W7** (major; docs/hosting.md:60–83, 282–315). Local mode skips the `Cache-Control` value on C2, C3, C6 and C7, while the general rule still requires a header count. It is unclear whether an absent cache header passes locally. C13 similarly exempts cache and security headers, while universal response checks and exit-code rules leave the remaining assertions implicit. The checker has no criterion to distinguish a daily-limit 429 from another policy-path 429. Required: List the exact local and C13 assertions for each affected response, including cache-header cardinality, `Set-Cookie`, robots and spoof comparisons when a baseline is unavailable. Treat a policy-path 429 as rate limiting of unknown cause unless there is a defined distinguishing signal. Test both checker modes and exit-code precedence.

- **W8** (major; docs/hosting.md:39–45, 70–83, 91–100, 271–315). The probes and mutations do not cover the full stated contract. C1 requires the requested page, but the body checks omit C1, so swapping two HTML responses can pass. C2 describes every page directory but probes only `/privacy`. The departure table gives a literal `Server` value without saying whether it is asserted or observational. An ordinary Node HTTP fixture also suppresses HEAD bodies, so a normal fixture response cannot exercise the promised nonempty-HEAD mutation. Required: Probe each page and its slash redirect from the candidate inventory, and verify page identity on GET. Define which headers belong to the asserted contract. Use a wire-level fixture for an illegal HEAD body if the checker claims to detect it, and test the Worker’s HEAD response directly.

- **W9** (major; docs/hosting.md:122–125, 231–235, 458–464). A1 builds an assets-only `dist-cloudflare/`, while Wrangler’s entry point and its imported headers module live outside it. The A2 handoff binds the asset artifact to the checked SHA but leaves the corresponding Worker input unspecified. Required: Define an A1 handoff that binds both the static assets and the Worker input to the same checked revision. Keep the Worker outside the public asset directory and leave credential handling and deployment orchestration to A2.

## Requirements carried to later parts

[Deployment](deployment.md) covers the staging pipeline, Z1 to Z4 and
the checks before production. Its [requirements for Part B](deployment.md#carried-to-b)
include the regional checks, deployment credentials, shared quota,
rollback and failback. Part B also covers the timing of the privacy
text, the `www` copies of Z1, Z2 and Z4 only, and retiring the origin.
