<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Hosting on Cloudflare: design

Class S: it sets the response headers and the CSP, the build and deploy
pipeline, and the regional analytics check. This design is reviewed before
any code.

## Goal

Serve `www.ironafs.org` from Cloudflare Workers static assets instead of
the current Caddy origin server, with the same responses visitors get
today, and deploy it from CI after the owner approves.

Out of scope: `ironafs.net` and `www.ironafs.net` keep their DNS and their
redirect where they are; `hooks.ironafs.org` stays a DNS-only record to its
own server. Neither changes here.

## The contract: what visitors get today

Measured on the live site on 2026-12-14. The Cloudflare version must
return the same, except where "Departures" says otherwise.

Every response, including 404s and the policy answer, carries:

| Header | Value |
|---|---|
| `Content-Security-Policy` | `default-src 'self'; script-src 'self' https://www.googletagmanager.com; style-src 'self'; img-src 'self' data: https://www.google-analytics.com https://region1.google-analytics.com https://www.googletagmanager.com; font-src 'self'; connect-src 'self' https://www.google-analytics.com https://region1.google-analytics.com https://www.googletagmanager.com; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains; preload` |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()` |
| `Cross-Origin-Opener-Policy` | `same-origin` |

No response sets a cookie. Each header appears exactly once.

| Request | Status | `Cache-Control` | Notes |
|---|---|---|---|
| `/`, `/privacy/` (HTML pages) | 200 | `no-cache` | |
| `/privacy` (no slash) | 308 to `/privacy/` | `no-cache` | |
| `/_astro/*` that exists | 200 | `public, max-age=31536000, immutable` | |
| `/_astro/*` that does not exist | 404, the site's 404 page | `no-store` | never the immutable value |
| any other missing path | 404, the site's 404 page | `no-store` | |
| unhashed `ico gif jpeg jpg png svg woff woff2 webp avif webmanifest txt xml` | 200 | `public, max-age=604800` | `.webmanifest` as `application/manifest+json` |
| `/intro-gate.js` and other unhashed JS or CSS | 200 | `no-cache` | revalidates with the HTML that loads it |
| `/privacy/analytics-policy` | 200, `application/json` | `private, no-store` | `{"mode":"opt-out"}` for a US visitor, `{"mode":"opt-in"}` for any other or unknown country |
| `https://ironafs.org/<path>?<query>` | 301 to `https://www.ironafs.org/<path>?<query>` | | `Strict-Transport-Security: max-age=31536000; includeSubDomains` |

## Design

### Static files

A wrangler configuration in the repository root deploys `dist/` as the
Worker's static assets:

- `assets.directory` is `./dist` and `assets.binding` is `ASSETS`;
- `assets.not_found_handling` is `404-page`, which serves `dist/404.html`
  with status 404;
- `assets.html_handling` is `auto-trailing-slash`, the default;
- `assets.run_worker_first` is `["/privacy/analytics-policy"]`, so the
  Worker runs for that one path and every other request is served as a
  static asset without running any code;
- `routes` holds `www.ironafs.org` with `custom_domain: true`;
- `workers_dev` is `false`, so the site has no second public address.
  Before the cutover, version preview URLs are used for checks
  (open question 5);
- `observability` is off: the Worker writes no logs;
- `compatibility_date` is pinned.

### Headers come from one module

A `_headers` file sets the headers for static responses. Cloudflare does not
apply `_headers` to responses the Worker writes itself. So the header set
lives in one module, which three places use:

1. a build step that writes `dist/_headers` after `astro build`;
2. the Worker, for the policy response;
3. `tests/e2e/serve.mjs`, the browser tests' server, whose headers have
   drifted from production (its HSTS and `Permissions-Policy` values differ
   from the table above).

`dist/_headers` contains:

- `/*`: the seven security headers, plus `Cache-Control: no-cache`;
- `/_astro/*`: `! Cache-Control`, then `Cache-Control: public, max-age=31536000, immutable`;
- one rule for each unhashed file in `dist/` with an extension in the
  week-cache list: `! Cache-Control`, then `Cache-Control: public, max-age=604800`.
  The build step lists them from `dist/` itself, so a new file cannot be
  missed. Cloudflare allows 100 rules; the build fails past 90;
- `/*.webmanifest` gets `Content-Type: application/manifest+json`, as a
  per-file rule if splats with a suffix are not supported.

### The analytics policy Worker

About 20 lines of plain JavaScript, with no dependency:

- `GET` or `HEAD` on `/privacy/analytics-policy` answers
  `{"mode":"opt-out"}` when `request.cf.country` is exactly `US`, and
  `{"mode":"opt-in"}` for anything else, including a missing value, `XX`
  and `T1`. The response is `application/json`, `Cache-Control: private,
  no-store`, with the seven security headers, and sets no cookie;
- any other method gets 405 with `Allow: GET, HEAD`;
- it reads only `request.cf.country`, never a request header. A visitor
  cannot choose their own answer, except by connecting from another
  country;
- it never logs, stores or returns the country;
- every other request goes to `env.ASSETS.fetch(request)`. Only the policy
  path reaches the Worker (`run_worker_first`), so this fall-through is
  only a guard.

The site's script already treats anything other than `opt-out` as off,
including a failed request, a redirect and a three-second timeout. On the
free plan, Worker requests past 100,000 a day get 429, so analytics is off
by default for the rest of that day. This is the safe direction. Static
files are not counted.

### The apex redirect

The owner adds a proxied DNS placeholder for `ironafs.org`, plus a
Cloudflare Single Redirect rule: `ironafs.org/*` to
`https://www.ironafs.org/${path}`, keeping the query string, status 301. The
apex's `Strict-Transport-Security: max-age=31536000; includeSubDomains`
comes from a response-header rule on the apex, or from the zone's HSTS
setting (open question 3).

### Deploying

- `wrangler` becomes an exact-pinned devDependency (MIT OR Apache-2.0). It
  runs only in CI and on the maintainer's machine, and it is never
  shipped. Per AGENTS.md "Dependencies", this needs the owner's decision
  first.
- A new workflow, `deploy.yml`, runs on `workflow_run` when CI succeeds on
  `main`, for that exact commit. It builds and runs `wrangler deploy` in a
  GitHub environment `production` whose required reviewer is the owner.
  It has `permissions: contents: read`, actions pinned by SHA as in
  `ci.yml`, and is triggered only by `main`.
- Credentials: the environment holds a secret `CLOUDFLARE_API_TOKEN`,
  scoped to Workers Scripts edit on the one account, and a variable
  `CLOUDFLARE_ACCOUNT_ID`. The custom domain is attached once by hand, so
  the CI token needs no zone permission.
- After each deploy, `tools/check-live.mjs https://www.ironafs.org` asserts
  the contract table (statuses, every header exactly once, no
  `Set-Cookie`, the policy shape, a missing `/_astro/` file). It fails
  the run if any check fails. `wrangler rollback` returns to the previous
  version.

### Cutover and rollback

1. Deploy a version without the custom domain, then run `check-live.mjs`
   against its preview URL. The policy path's country there is the
   checker's own.
2. The owner approves the cutover. The `www` A record is removed and the
   custom domain is attached; Cloudflare creates its own record for it.
   Then `check-live.mjs` runs against `https://www.ironafs.org`.
3. The apex redirect goes in, and its row is checked.
4. Rollback: detach the custom domain and restore the `www` A record to
   the old origin. The old origin keeps serving for 30 days after the
   cutover, then its site blocks are removed in its own change.

## Departures from today

- `/privacy` redirects with 307 instead of 308. Both are temporary-safe
  for a GET, and only links without the slash see it.
- `Server: cloudflare` replaces the `Web Server` mask.
- Compression is Cloudflare's choice (Brotli or gzip), not Caddy's
  `zstd gzip`.
- The policy answers 405 to methods other than GET and HEAD. Today it
  answers every method.
- Hashed files from the previous deploy are not kept, as today: each
  version serves only its own files. HTML is `no-cache`, so a page and its
  chunks come from the same version.

## Privacy page

The Hosting text says "The edge server uses your IP address to serve pages
… The edge sets no cookie, and routine access logging is off." After the
move, Cloudflare serves the pages and estimates the country. The text must
name Cloudflare and say what the site itself does and does not do: the
site sets no cookie and its Worker writes no logs. It must not promise
anything about Cloudflare's own logs beyond Cloudflare's published terms.
The owner approves the exact wording before the cutover, in the code PR.

## Tests

The failure this guards against is reproduced in a test before the code
that prevents it:

- **Worker unit tests** (`node --test`, calling its `fetch` with fake
  requests and `env`):
  - `US` gives `opt-out`; `GB`, `XX`, `T1`, an empty string and a missing
    `cf` give `opt-in`;
  - a spoofed `CF-IPCountry: US` header with `cf.country` `DE` still gives
    `opt-in`;
  - the response has exactly the contract headers and no `Set-Cookie`;
  - `POST` gives 405;
  - another path is handed to `ASSETS.fetch` unchanged.
- **Build tests:**
  - `dist/_headers` is generated from the module;
  - every week-cache file in `dist/` has its rule;
  - no rule line passes 2,000 characters;
  - fewer than 90 rules;
  - `/_astro/*` and the per-file rules detach `Cache-Control` before
    setting it.
- **`check-live.mjs`** runs against a preview before the cutover and after
  every deploy. It is tested against `serve.mjs` in CI, and with each
  contract value broken one at a time, to show it fails.

## Open questions, each with its measurement

1. Does `_headers` apply to the `404-page` response? Measure on the
   preview: the security headers on a missing path.
2. Does a missing `/_astro/*` file get the `/_astro/*` rule's immutable
   `Cache-Control` on its 404? Measure on the preview. If it does, either
   drop `immutable` and use `public, max-age=31536000` only, or make the
   rule `no-cache` and accept revalidation. Either way, a cached 404 must
   never outlive a deploy. The preview result decides, and is recorded in
   the code PR.
3. The apex HSTS header: is a response-header rule applied to a Single
   Redirect response? Measure on the apex after step 3. If not, use the
   zone HSTS setting, and measure that it does not add a second HSTS
   header to `www`.
4. Does attaching the custom domain fail while the `www` A record exists?
   The docs say only that an existing CNAME blocks it. The cutover removes
   the record first either way.
5. Can a version preview URL be used while `workers_dev` is `false`?
   Measure on the first upload. If not, enable `workers_dev` only until the
   cutover, with `X-Robots-Tag: noindex` on it.
6. Does Cloudflare send `XX` or `T1` in `request.cf.country`, or nothing?
   The Worker answers `opt-in` for all of them, so this changes no code.
   It is recorded for the privacy text only.
