<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Part B — Activate production on Cloudflare

**Design v5 · Class R · Base `49000e08`**

## 1. Decision

Use a Workers Route for `www.ironafs.org`, a Single Redirect for `ironafs.org`, and the existing A records for both. Retire the current origin immediately after the post-switch public checks pass.

Production gets its own Worker, protected GitHub environment, token and dispatch workflow. It uses staging's checked candidate and deployment machinery. Creation is a one-time operation removed from the implementation after use.

The owner approved the v3 design and its §12 decisions on 2026-12-20. On 2026-12-21 the owner approved Workers Paid costs and decided that recovery is exclusively Cloudflare-side. These decisions supersede the earlier quota and origin recovery decisions.

**Required amendment to the carried regional check.** Cloudflare [requires proxied DNS for Workers Routes](https://developers.cloudflare.com/workers/configuration/routing/routes/). Exercising the exact `www` route while its record remains DNS-only is unavailable. Rehearse the actual production Worker and assets through a temporary proxied hostname, then perform the exact-host S4 and S5 immediately after enabling the `www` proxy. The owner accepted this exception with v3.

All live account, DNS, provider and origin conditions marked **UNVERIFIED** below have a named check and a gate. Pre-implementation checks precede implementation approval. Rehearsal checks precede the public switch. Retirement checks precede retirement alone.

The supplied measurements, controller's verified documentation and owner-approved live checks of 2026-12-21 are the operational baseline. No additional live checks were performed in this review.

## 2. Topology and prerequisites

| Item | Decision |
|---|---|
| Production Worker | `ironafs-site-production` |
| Production route | `www.ironafs.org/*`, fail closed |
| Rehearsal route | `preflight.ironafs.org/*`, same Worker, fail closed |
| Production DNS | Existing A records, switched individually from DNS-only to proxied |
| Retired-origin DNS | Both A records contain `192.0.2.1` and remain proxied |
| Bare redirect | Exact `ironafs.org`, 308 to HTTPS `www`, preserving path and query |
| Staging | Existing Worker and Custom Domain, unchanged |
| Recovery | Dashboard **Promote version**, emergency policy block, corrected head-of-`main` deploy or Cloudflare configuration repair |

Routes allow the existing records to remain in place during activation. Cloudflare explicitly documents a Custom Domain conflict with an existing CNAME. Its treatment of an existing A record is **UNVERIFIED**. This design requires no record replacement or assumption about that behavior.

Fail open bypasses the Worker and can reach the backing address. Select **fail closed** on both routes. Cloudflare documents error 1027 for route failure at the limit and a 429 for over-limit `run_worker_first` requests. Handle either as a failed policy check. Only a qualifying policy-path 429 receives `check-live`'s existing C13 exemption.

### 2.1 Before implementation approval

The following evidence was established by owner-approved live checks on 2026-12-21.

| Condition | Evidence |
|---|---|
| Account plan | Free Website zone, Workers Paid account. The owner approved the cost under §5.2. |
| DNS | `www` and bare have DNS-only A records, TTL Auto (300 seconds), with no conflicting record. |
| Edge TLS | Active Universal edge certificate covering `ironafs.org` and `*.ironafs.org`, valid to 2027-03-14. SSL mode Full. |
| HTTPS and HSTS settings | Always Use HTTPS off, zone HSTS off. The hostname-specific HTTP redirect in §2.2 and bare HSTS transform in §4.2 are required. |
| Zone conflicts | No Workers routes, Page Rules, redirect, transform, configuration or origin rules, Snippets or custom WAF rules other than staging Z1–Z4. |
| Web Analytics | Cloudflare Web Analytics auto-install was on and was disabled with owner approval. |
| Route creation order | The dashboard accepted a dormant route on a hostname without a DNS record. With a proxied placeholder record, the route served the staging Worker. |
| Bare redirect and HSTS | A Single Redirect using `concat("https://www.ironafs.org", raw.http.request.uri.path)` with query preservation and an exact-host 308 HSTS response-header rule placed first passed all 12 probes. Results included one correct `Location`, preserved path, query and percent-encoding, one HSTS field, no cookie, no robots header and empty HEAD bodies. The redirect ran before the Worker route. Staging `zone-rules.mjs verify` exited 0 with the foreign rule first. |
| Emergency policy block | A staging policy-path WAF Block returned 403 for GET and HEAD. Pages and assets returned 200. A fresh browser stayed off by default and made no Google request. Staging `check-live` exited 0 after removal. |
| Missing-path accounting | Twenty missing-path requests and one policy POST produced exactly one Worker invocation. The missing paths did not invoke the Worker. |
| Wrangler | `4.173.1` is pinned. `versions deploy` supports `--message`. |

All temporary live-check resources were removed after the checks.

The remaining prerequisites are:

| UNVERIFIED condition | Pass condition and evidence |
|---|---|
| Staging prerequisites | Tracking record contains S0–S8, including S7's successful differing-hashed-asset exercise and any required S4/S5 repeats. |
| Account capacity | Dashboard confirms sufficient Worker, route, redirect, transform, cache and custom firewall rule capacity for production and the temporary rehearsal together. |
| Provider privacy | Owner checks Cloudflare's applicable data-processing terms, analytics settings and logging controls against §6's proposed copy. |
| Bootstrap CLI | Implementer inspects the pinned Wrangler `4.173.1` command help and output implementation for top-level `deploy` message support and the version-ID label. Record the supported invocation and exact label for the bootstrap test. |

Use `preflight.ironafs.org` only for the production rehearsal. Confirm the name is unused. Use a temporary proxied A record containing `192.0.2.1`.

**Expected checker exit before switching.** In `tools/check-live.mjs`, `candidateProbes()` includes `/privacy/` as C1, `waitForCandidate()` includes its browser-shaped identity GET in every readiness round, and `assess()` requires exact artifact bytes for that GET. The current site's neutral privacy paragraph necessarily differs from the production candidate. Consequently no complete readiness round can pass while the current site serves that page. With valid inputs and a completed `--wait 300`, `cli()` returns 4 before running the contract check. Exit 1 remains outside the §3.4 exception.

### 2.2 Zone conflict inspection

`tools/zone-rules.mjs` examines three Rulesets phases. The owner also inspects the dashboard for matches on `www`, bare, the temporary name and wildcard expressions covering them:

- Workers Routes, Custom Domains and Snippets.
- Page Rules, Configuration Rules and Origin Rules.
- Single and Bulk Redirects, URL-rewrite and response-header Transform Rules.
- Cache Rules, custom WAF rules and challenge settings.
- SSL/TLS mode, Always Use HTTPS, HSTS, HTML modification features and Web Analytics injection.

Record `none` or each matching rule's effect and disposition. Remove or narrow conflicting behavior under owner approval before activation. Do not change unrelated hosts or enable zone-wide features to solve a hostname-specific problem.

Always Use HTTPS is off. Install an exact-host Single Redirect matching `http.host eq "www.ironafs.org" and not ssl`, returning 308 to HTTPS `www` with §4.2's verified path expression and query preservation. Install that redirect in step 5. Verify the effective redirect in step 9.

## 3. Production deployment

### 3.1 Environment and workflow

Add `.github/workflows/deploy-production.yml`. Keep `deploy.yml` unchanged. A separate workflow makes the environment, concurrency group and production target literal and prevents a dispatch input from selecting credentials or a hostname.

Use the staging workflow's two jobs, exact action pins and single required `sha` input.

- `identify` runs unchanged `resolve.mjs`, with its five validated outputs and approval summary.
- `deploy` uses `environment: production`, concurrency group `deploy-production`, `cancel-in-progress: false` and the existing first-step refusal of `github.run_attempt` other than 1.
- Retain the 5/15-minute job limits, read-only permissions, trusted and candidate checkouts, disabled credential persistence, isolated pinned Wrangler install and final-step-only secrets.
- The workflow name identifies production. There is no operation input or additional resolver output.

The owner creates `production` with `main` as its only deployment branch, the owner as required reviewer, self-review allowed and administrator bypass disabled. Use separate environment secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The account-owned token has Workers Scripts › Edit only.

**UNVERIFIED:** actual GitHub protection settings and token scope. The owner verifies both before the first dispatch.

Both deployment tokens can replace or delete other Workers on the account. Separate credentials permit independent revocation. DNS, route and rules changes remain outside the deploy job.

### 3.2 Candidate and configuration

Extend `tools/deploy/deploy.mjs` with a literal production selection. Existing invocations continue to select staging. Reject unknown or repeated target arguments.

Use the existing resolver and candidate preparation without relaxing any check. Require the head of `main`, its successful push CI run, the exact artifact IDs, matching checkout, protected-input snapshots, safe extraction and complete inventory verification. Keep child environment restrictions and diagnostic filtering.

Keep `wrangler.jsonc` unchanged. Generate the existing allowlisted configuration with these production values:

| Key | Value |
|---|---|
| `name` | `ironafs-site-production` |
| `main` | `worker/index.mjs` |
| `compatibility_date` | `2026-01-01` |
| `assets.directory` | `./assets` |
| `assets.binding` | `ASSETS` |
| `assets.not_found_handling` | `404-page` |
| `assets.html_handling` | `auto-trailing-slash` |
| `assets.run_worker_first` | `["/privacy/analytics-policy"]` |
| `workers_dev`, `preview_urls` | `false` |
| `observability` | `{ "enabled": false }` |

No routes, remote bindings, additional environments, triggers or build commands.

Add `node tools/deploy/deploy.mjs --dry-run --production` to `ci.yml` immediately after the existing staging dry run. Use the same installation and candidate. Both dry runs precede the unchanged two artifact uploads.

### 3.3 One-time creation

Use a temporary creation form of the production workflow and production branch of `deploy.mjs`. The first implementation PR contains this form. The next PR replaces it with §3.4 and removes the creation branch and its temporary tests. Prepare and review both changes before the creation dispatch.

The temporary workflow is visibly named `create production once`, with the same protected environment, SHA-only dispatch and candidate checks as §3.1. The owner confirms the Worker is absent in the dashboard before approving.

After preparation and the second identity check, invoke the pinned Wrangler:

```text
wrangler deploy --config <candidate>/wrangler.json --message <sha>
```

Use `--message` if supported by the pinned CLI as established in §2.1. Otherwise omit that flag and associate the SHA with the version in the job summary and tracking record.

Require exactly one UUID under the creation command's verified output label. Write the identity, Wrangler pin and resulting UUID to the job summary **before** the post-creation identity recheck or any live check. Failure to determine the version reports uncertain creation and requires dashboard reconciliation.

Creation combines upload and activation. Recheck the full CI identity afterwards. The owner holds merges throughout the dispatch and confirms the UUID active at 100% in the dashboard.

Disable this workflow immediately after the attempt. Never run creation against an existing Worker. If creation occurred despite an error, reconcile the result and use the normal update path for corrections. If creation demonstrably did not occur, a new approved dispatch is required.

The temporary implementation is the only production path calling `wrangler deploy`. No permanent bootstrap operation, arming variable, Cloudflare REST client or extra token permission is introduced.

### 3.4 Normal deployment

The permanent production workflow invokes `deploy.mjs --production` with the same five identity arguments as staging.

Preserve the three identity checks, including the check after upload. Use `wrangler versions upload` with SHA tag and message, then `wrangler versions deploy <version>@100% --yes` with the SHA message.

Every production deploy, including creation, runs:

```text
node tools/check-live.mjs https://www.ironafs.org \
  --candidate <candidate>/assets --wait 300
```

No `--staging`, `--local`, `--connect` or runner `--expect-country`. Preserve the 600-second checker budget, summary, log allowlist and exit handling.

| Result | Action |
|---|---|
| 0 | Pass |
| 1 | Failed contract, investigate and recover. The verified emergency-block exception in §9.3 permits proceeding only to unblock and recheck. |
| 3 | Existing warning, investigate rate limiting, never an activation pass |
| 4 | Repeat manually after five minutes against the same artifact. Persistent failure requires recovery |
| Signal or unfinished check | Failure, inspect the active version |

**S2 exception before the public switch.** Creation and a pre-switch corrective update run the checker against the current site. Expect readiness exit 4 because it does not serve the Cloudflare candidate. Disregard only that expected live-check failure after confirming the earlier identity checks passed, the summary contains the version UUID and complete CI identity, the dashboard shows that UUID active and direct public checks confirm the existing site's neutral privacy page. The canary rehearsal must then pass against that exact version.

Never disregard failed preparation, activation, identity checks, absent UUID or unexpected checker failure. After `www` is proxied, the only exception is a corrective deployment meeting every emergency-block condition in §9.3. The job remains red and successful live verification is required after unblocking.

The owner approves every dispatch in chat and clears its environment gate personally. No reruns. Retry through a new dispatch resolved against the current head.

## 4. Zone rules, redirect and containment

### 4.1 Managed `www` rules

Reuse the existing definitions in `src/hosting/headers.mjs`.

| Ref | Match on exactly `www.ironafs.org` | Action |
|---|---|---|
| `ironafs-www-z1` | Response 404 | Set seven security headers and `no-store, no-transform` |
| `ironafs-www-z2` | Response 307 or 308 | Set seven security headers and `no-cache` |
| `ironafs-www-z4` | Request path exactly `/privacy/analytics-policy` | Cache bypass |

Never install Z3 on `www`.

Extend `tools/zone-rules.mjs` with `--www`. Keep the default staging command. Production mode requires a clean staging verification and only manages the three production refs, with description prefix `IronAFS www `.

Insert the production block immediately before the existing staging block. The resulting phase order is:

- Cache settings — foreign rules, www Z4, staging Z4.
- Response headers — foreign rules, www Z1/Z2, staging Z1/Z2/Z3.

In production mode, verify the complete trailing staging block on every initial read, refresh and read-back. For `ordered()` and the working rule list in `applyPhase()`, exclude that verified suffix and apply the existing tail-placement algorithm to the remaining prefix. With `n` rules in the current prefix, insert a missing rule at one-based position `n + 1` and move an existing rule to final position `n`. Update the working prefix after each operation. These are also the physical phase positions because the prefix begins at the first rule. Keep full-phase inspection and foreign-rule preservation checks. Never move the staging suffix.

Staging mode treats `ironafs-www-*` as foreign, preserves their IDs, versions and relative order, and recognizes their disjoint exact hostname. The existing staging description prefix does not match `IronAFS www `. Production mode similarly preserves staging.

Generalize the conservative hostname-exclusion and precedence checks to the selected host. Include `X-Robots-Tag` among controlled production headers. Refuse a production Z3, ambiguous overlaps, malformed managed identity or foreign firewall skip. Preserve the existing refresh, individual writes, read-back and failure behavior. Production mode cannot retire staging rules.

The owner uses the existing one-day rules token with Transform Rules › Edit, Cache Rules › Edit and Zone WAF › Edit.

```text
node tools/zone-rules.mjs plan   --zone <zone-id> --www
node tools/zone-rules.mjs apply  --zone <zone-id> --www
node tools/zone-rules.mjs verify --zone <zone-id> --www
node tools/zone-rules.mjs verify --zone <zone-id>
```

Require the reviewed plan and both verifications exiting 0 with no planned changes. Delete the token the same day.

For the short rehearsal, use dashboard copies of Z1, Z2 and Z4 with the exact temporary hostname, separate descriptions and refs outside the managed namespaces. Place them before the managed blocks and check their effective behavior. Remove them immediately afterwards.

### 4.2 Bare-domain redirect and HSTS

The owner creates a dashboard Single Redirect matching exactly `http.host eq "ironafs.org"`.

- Return 308.
- Use `concat("https://www.ironafs.org", raw.http.request.uri.path)` with query preservation enabled.
- Use an exact-host response-header Transform Rule matching 308 to **set** `Strict-Transport-Security` to `max-age=31536000; includeSubDomains; preload`.
- Place this HSTS transform first in the phase, before the managed response-header blocks. Move it there if the dashboard appends it. Even a disjoint foreign rule after the staging block causes the existing `ordered()` check to report order drift.
- Leave zone-wide HSTS settings unchanged. No Worker route applies to the bare name.

These dashboard rules are separate from staging and `www` management, with independent descriptions and disjoint hostname expressions.

The pre-implementation rehearsal in §2.1 established the raw-path expression, query preservation, response transform and rule placement. The temporary redirect and HSTS transform were removed after the rehearsal.

Check GET and HEAD without following redirects for `/`, `/privacy/`, `/privacy?x=1&y=2`, `/a%2Fb/%7Ename?x=%2F`, a missing page and the policy path. Require one absolute HTTPS `Location` retaining path and query, status 308, no cookie or indexing restriction, and empty HEAD bodies. Follow separately to verify the expected `www` destination without a loop.

Require exactly one correct HSTS header on the redirect and on staging responses.

Repeat these checks on the actual bare name immediately after proxying.

### 4.3 Emergency policy block

Use a dashboard WAF Custom Rule, separate from the managed Z rules, normally disabled:

```text
(http.host eq "www.ironafs.org" and
 http.request.uri.path eq "/privacy/analytics-policy")
```

Action **Block**, with precedence over any applicable exception.

The staging experiment in §2.1 established that the equivalent rule returns 403 for policy GET and HEAD, leaves ordinary pages and existing assets healthy, and keeps a fresh browser off by default. The temporary rule was removed and staging `check-live` passed.

For an unsafe policy answer, the owner enables the production rule immediately if safe promotion cannot correct the answer promptly. Confirm the policy is blocked and static delivery continues. Keep the block until a verified safe version is active. Existing explicit grants still apply. This control contains incorrect defaults, not malicious HTML or previously transmitted data.

## 5. Shared allowance

### 5.1 Evidence and measurement

Cloudflare's [Workers Static Assets billing documentation](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) establishes that static-asset requests are free and unlimited, while matching `run_worker_first` requests invoke the Worker.

S8 recorded 52 invocations, forty 200s and twelve 405s, with zero errors. Six complete `check-live` runs account for thirty policy 200s and twelve 405s. Missing-path requests produced no recorded 404 invocation.

The staging measurement on 2026-12-21 settled the missing-path question for this configuration. Twenty missing-path requests and one policy POST produced exactly one Worker invocation. The static `404-page` handler answered the misses without invoking the Worker.

**UNVERIFIED:** whether the production route differs from staging's Custom Domain.

During the production canary rehearsal, repeat the batch of ten distinct missing hashed paths, ten distinct missing page paths and one policy POST, with twenty additional GETs of existing assets. Require the expected 404, 405 and 200 responses and compare the production Worker's before-and-after invocation counts using the policy POST as the control. Record any difference from staging.

**Pass condition:** the POST control is visible and the twenty successful existing-asset requests cause no Worker invocations. If existing assets unexpectedly invoke the Worker, or unrelated traffic prevents attributing the result, stop before activation. Establish the cause, correct any configuration or routing defect and repeat the measurement until the existing-asset condition passes.

### 5.2 Owner decision and handling

**Approved on 2026-12-21:** retain Workers Paid and accept its costs.

| Account allowance | Included monthly |
|---|---:|
| Worker requests | 10 million |
| CPU time | 30 million ms |

Additional requests cost $0.30 per million. There is no daily request limit. The Free Website zone plan does not determine the account's Workers allowance.

Staging and production share the account's monthly included usage. Budget for policy requests and the account's other Workers. Ordinary static assets and the measured missing-path responses do not consume Worker invocations. If production missing-path accounting differs, record the additional usage exposure under the approved paid plan. The paid-plan decision does not waive §5.1's existing-asset pass condition.

**UNVERIFIED:** existing account consumption and available usage alerts. Read them from the dashboard. Enable 70% and 90% notifications for included monthly usage where supported. At 90%, suspend optional checks and inspect usage. Without those notifications, inspect usage at deploys and during incidents.

Keep fail-closed routing. A policy-path 429 remains rate limiting of unknown cause. Investigate the account meter and provider status. Treat a policy-only failure with healthy assets as a degraded analytics default. A failure affecting ordinary pages enters §9.

### 5.3 Browser behavior

No browser or Worker changes.

With no saved choice and no GPC, the browser performs its credential-free, uncached check with redirects rejected and a three-second timeout. Only an accepted 200 JSON response with the exact `opt-out` body enables the US default.

A 403, 429, 5xx, redirect, connection failure, timeout or malformed response leaves analytics off until allowed. Saved grants and denials retain their existing semantics. GPC forces analytics off. Closing the notice gives no consent.

## 6. Privacy

### 6.1 Cloudflare wording

The maintainer changes `privacy.hosting.text` in `src/content/privacy.ts` to:

> Cloudflare serves this site and receives your IP address. If you have no saved analytics choice and Global Privacy Control is off, the page makes one extra request. Cloudflare estimates your country from your IP address. Our Worker returns only whether analytics is on by default, never your country. The page keeps that answer only for the current page. The Worker sets no cookies and keeps no routine access log.

Set `privacy.reviewDate` to the actual owner review date. Retain the existing regional policy and rights wording.

The statement concerns the site's Worker. It makes no claim about provider-wide retention.

### 6.2 Hosting copy at activation

The Cloudflare candidate carries the new wording from its first deploy. The current site continues to serve its existing wording until the public switch.

The carried requirement **“a build served by the current origin on failback never says Cloudflare” is moot** under the owner's decision. There is no failback. After retirement the current origin never serves the site again.

Keep the build invariant that `dist-cloudflare/` equals `dist/` plus `_headers`. No cross-backend asset inventory or validator compatibility requirement is introduced. During DNS convergence a visitor fetching a dependency from the other release can encounter a missing hashed file and need to reload.

## 7. Production acceptance

### 7.1 Rehearsal and public regional checks

Use one pre-switch rehearsal on `preflight.ironafs.org` and one post-switch acceptance on `www.ironafs.org`. Both must reach the same production Worker version and its verified CI assets.

After creation, the owner attaches the fail-closed temporary route to the proxied rehearsal name. Confirm the dashboard binding, certificate, hostname and active version. Confirm `www` and bare still resolve directly to the current site.

From the owner's workstation select US and DE exits, recording the expected countries first. For each exit, verify `https://www.cloudflare.com/cdn-cgi/trace` reports the exact corresponding `loc` immediately before and after the checks on the same connection path.

For the rehearsal and public checks, use the checker and contract file from the active version's commit and set `<host>` to the hostname under test.

```text
node tools/check-live.mjs https://<host> \
  --candidate <verified-assets> --expect-country US

node tools/check-live.mjs https://<host> \
  --candidate <verified-assets> --expect-country non-US
```

Require exit 0 including spoof probes and exact `opt-out` for US, `opt-in` for DE.

For each exit use a fresh browser profile with Preserve log enabled. Open `/privacy/`, inspect the policy response and notice, allow, reload with the saved grant and decline. Check stored choices, status and cookie clearing. Check GPC with a fresh profile.

- On the temporary hostname, require no Google attempt throughout, including after permission. The existing host allowlist enforces this.
- On `www`, allow Google only after the applicable US default or explicit grant. Require no attempt before eligibility, after withdrawal or under GPC.
- Require no Cloudflare Insights beacon on either hostname.

No local resolver override, HTTP rehearsal or TLS exception. The temporary host cannot establish `www`-specific rule behavior or production tag behavior. The immediate public check covers both.

### 7.2 Caching

Complete staging S5 once on each of the two acceptance hostnames.

- Three policy requests must return 200, the exit's exact body, `private, no-store`, no `Age`, and no `HIT`, `EXPIRED`, `STALE`, `REVALIDATED` or `UPDATING`.
- Request a missing hashed file and a missing page twice each. Require 404, `no-store, no-transform`, no `Age`, no stale/revalidation statuses and no initial `MISS` followed by `HIT`.
- Require an existing hashed asset to return 200, the immutable cache value and `HIT`.
- Accept a missing-path `HIT` only with S5's three fresh first-request controls, including its unique-query control.

### 7.3 Later changes

After any change to the Worker inputs, Wrangler behavior, production route or zone rules, obtain fresh rule verification and repeat public S4/S5 against the active version's own artifacts. Repeat the browser portion when the consent bundle or its starting markup changes.

After Z1 changes, repeat the US browser-shaped missing-page beacon check and compare `/` and `/404` with their files using `Accept-Encoding: identity` before the next deploy.

An unchanged Worker and rules do not require another manual regional rehearsal merely because a fresh version was uploaded.

## 8. Activation runbook

**Record for each step in the tracking issue:** UTC date, SHA, deploy run ID, active version UUID and pass/fail. Use `not yet created` where applicable. Record CI run, attempt and both artifact IDs once per candidate. Reference that identity from subsequent steps. Add only the named evidence for each step.

Keep addresses, credentials, account identifiers, raw traces and operator details private.

**[Owner]** identifies credentialed or approval work. **[Operator]** identifies origin operations.

Any failed pass condition stops progression. Before switching, leave public traffic on the current site. Remove unsafe temporary bindings. After switching, use §9. The only expected red jobs are the narrowly defined S2 exception in §3.4 and the corrective deployment under the verified emergency block in §9.3. Neither waives final live acceptance.

1. **Verify feasibility [Owner].** Record §2.1's completed checks and §5's staging measurement and approved Workers Paid decision. Complete the remaining staging evidence, capacity, provider privacy and Wrangler checks.  
   **Pass:** record the results and conflict dispositions. No unresolved prerequisite remains.

2. **Confirm cutover settings [Owner].** Record DNS settings and TTLs privately. Confirm the edge certificate coverage and zone settings established in §2.1.  
   **Pass:** both existing A records are DNS-only with TTL Auto (300 seconds), the edge certificate is active for both names and Web Analytics auto-install remains off.

3. **Approve and merge implementation [Owner].** Obtain both independent class R design reviews, the owner's design decision, implementation reviews, security review, failure-first tests and exact merge approval. Merge the initial creation form. Await green push CI and deploy the head to staging through its existing gate.  
   **Pass:** staging `check-live` exits 0, required S4/S5 repeats pass and both candidate dry runs succeed.

4. **Prepare production access [Owner].** Configure §3.1. Confirm the Worker name is unused and no production deploy is pending.  
   **Pass:** protection settings and token scope are correct and direct HTTPS still serves the existing site.

5. **Install rules before the Worker [Owner].** Apply and verify §4's production rules, bare redirect, HSTS treatment, disabled emergency block and temporary rule copies. Install §2.2's required hostname-specific HTTP redirect.  
   **Pass:** both verifications exit 0 with no planned changes, staging remains correct and no `www` Z3 exists. Delete the temporary rules token.

6. **Create production [Owner].** Hold merges. Approve the exact head in chat, dispatch the one-time workflow, inspect the resolved identity and clear the environment gate. Disable the creation workflow after the attempt.  
   **Pass:** the dashboard confirms **P0** at 100%, the summary records its UUID and CI identity, and the §3.4 S2 exception is satisfied. Confirm no production binding, preview URL, `workers.dev` exposure, logs or observability. Download and verify P0's artifact pair by ID.

7. **Rehearse the production version [Owner].** Attach the temporary route and create its proxied placeholder record. Complete §§7.1–7.2 and §5's production-route measurement against P0.  
   **Pass:** both exits, browser checks, cache checks and §5.1's production invocation measurement pass, including zero Worker invocations attributable to the twenty successful existing-asset requests. Public `www` and bare still serve the existing site. Remove the temporary route, DNS record and rule copies. Mint a fresh one-day rules token with §4.1's permissions. Run both §4.1 verifications against the remaining rules, require exit 0 with no planned changes and delete the token immediately afterwards, including on failure.

8. **Authorize and switch `www` [Owner].** Confirm the approved SHA remains head and P0 remains active. Obtain explicit switch approval in chat. Attach `www.ironafs.org/*` to P0 in fail-closed mode first and confirm the dashboard binding. Then enable the proxy on the existing A record. If the dormant binding cannot be established, stop before proxying.  
   **Pass:** proxied DNS is visible, verified HTTPS reaches the expected production version and the dashboard shows the correct fail-closed route. If the first HTTPS probe fails, enter §9 immediately.

9. **Verify public `www`.** Complete §§7.1–7.2 through ordinary public DNS. Check the actual Cloudflare privacy wording, HSTS and absence of `noindex`. Confirm public IPv4 and advertised IPv6 connectivity from the two exits. After the previous 300-second TTL has elapsed, confirm convergence with two independent recursive resolvers. Send one credential-free GET to `http://www.ironafs.org/` using a client that sends the HTTP request without a local HSTS upgrade and does not follow redirects. Confirm the connection reaches a proxied Cloudflare address.  
   **Pass:** both exits and all checks pass against P0. Both resolvers return proxied DNS answers. The HTTP probe returns exactly 308 with exactly one `Location` equal to `https://www.ironafs.org/`, without serving the site over HTTP.

10. **Switch bare [Owner].** Enable the proxy on its existing A record. Confirm authoritative DNS shows proxied answers for `ironafs.org`. Wait at least the previous 300-second TTL from that confirmation and verify convergence with two independent recursive resolvers. Complete §4.2's public redirect tests, confirming that the probe connections reach proxied Cloudflare addresses.  
    **Pass:** both resolvers return proxied answers, the previous TTL has elapsed and the exact HTTPS redirect, query and encoded-path behavior, certificate and single HSTS field pass. Record the convergence evidence. Immediately complete §10 before proceeding to step 11.

11. **Remove creation and prove normal deployment [Owner].** Approve and merge the prepared replacement PR, removing all bootstrap code. Wait for that head's green push CI. Re-enable the normal production workflow, approve a fresh dispatch in chat and clear the environment gate.  
    **Pass:** **P1** is active, automated `check-live` exits 0, the route and redirect remain intact and P0's **Promote version** control is available. Record P1's identity. No live promotion round-trip. Repeat manual regional checks only for changes specified in §7.3.

If rehearsal or activation fails after P0 exists, approve and merge the prepared replacement PR before any further production deploy. Correct defects through reviewed changes on `main`. After the last required merge, await green push CI for the final head and re-enable the normal production workflow before dispatch. Before switching, use §3.4's pre-switch exception and rehearse the corrected version. After switching, use §9. If the replacement PR was already merged during recovery, step 11 uses the resulting normal workflow without repeating that merge.

**Visitor experience.** During convergence, old DNS answers reach the current site and new answers reach Cloudflare. Both require valid HTTPS. A mid-load change of backend can require a reload. The bare redirect continues to target HTTPS `www` on either backend. Clients retaining stale origin addresses past retirement may encounter an error until they resolve the new addresses. HSTS permits no HTTP recovery step.

## 9. Cloudflare-side incident recovery

Recovery is limited to dashboard promotion of a verified production version, the tested emergency policy block, a corrected head-of-`main` deployment and repair of the Cloudflare configuration under §9.4. Once a production hostname is proxied, keep it proxied. Never direct traffic back to the current origin.

### 9.1 Select the response

| Trigger | Owner action |
|---|---|
| Incorrect regional default | Promote the last safe version immediately. If unavailable or ineffective, enable the §4.3 block and deploy a reviewed correction. |
| Unauthorized tracking, injected content or serious security regression | Immediately promote a safe version. If the defect persists, deploy a reviewed correction. Use the policy block where it contains the defect. |
| Broken release or persistent failed contract | Promote the previous verified version or deploy a corrected head. |
| Policy-only rate limiting | Follow §5.2. |
| Managed rule, Worker route, dashboard redirect, HSTS transform or proxied DNS configuration failure | Stop progression and repair the affected configuration under §9.4. |
| Certificate or provider failure | Keep the affected hostname proxied. Stop progression and record the incident. Check the configuration under §9.4 and repeat the affected acceptance checks before proceeding. |

If no verified earlier version exists, including immediately after P0's activation, use the emergency policy block where applicable and the corrected head deployment.

A version promotion cannot repair a provider-wide outage, certificate failure or an independent dashboard rule. Where the available recovery actions cannot restore service, the outage continues until the Cloudflare-side problem is resolved.

### 9.2 Dashboard recovery

Obtain owner approval in chat. On the known-good production version's row select **Promote version**. Confirm its UUID active at 100%.

With `--wait 300`, use the checker and contract file from the promoted version's commit and its original CI artifact by recorded ID. For cutover, retain verified local copies of P0's and P1's artifact pairs through completion of §8 step 11. GitHub retains CI artifacts for seven days.

For later recovery, use the original artifact while available. If an older promoted version's artifact has expired, verify the active UUID and live HTTPS contract, policy, representative assets, privacy wording and browser behavior directly. Record that exact artifact comparison was unavailable. Do not claim a fresh build reproduces the original live milestone data. Restore exact artifact-based assurance through the next reviewed head deploy.

**UNVERIFIED:** production version retention and promotion eligibility. Confirm the dashboard's available versions at each deploy.

Never redeploy an old SHA. A failed check does not automatically undo an active deployment.

### 9.3 Emergency policy block and corrective deployment

1. **Owner:** record the incident, active version, last verified version and recovery decision. Enable §4.3's block immediately when an unsafe regional answer cannot be corrected promptly by promotion.
2. **Owner:** confirm the blocked policy response and healthy static delivery. Keep the block enabled while preparing the correction.
3. **Owner:** if the temporary creation implementation still exists, first approve and merge the prepared replacement PR. Approve the reviewed correction and exact merge message in chat. After the last required merge, await green push CI for the final head and re-enable the normal production workflow if disabled.
4. **Owner:** approve and dispatch the normal production deployment and clear the environment gate. With the emergency block active, proceed to step 5 only if every condition below holds:
   - All candidate preparation and identity checks passed, including the post-upload check.
   - Upload and activation succeeded. The summary records the expected SHA, CI run and attempt, both artifact IDs and the new version UUID. The dashboard confirms that UUID active at 100%.
   - Readiness passed with three consecutive complete rounds. The contract check finished with exit 1 and every non-policy probe passed.
   - The dashboard confirms the intended emergency block is active. The only contract failures are the expected policy-path 403 rejections from that block and the resulting mismatches against C11 and C12. Confirm the 403 responses for the policy GET, HEAD, spoof probes, POST and PUT.
   - No independent failure, timeout, rate limit, unfinished check or ambiguous diagnostic remains. If the evidence cannot establish the 403-only exception, keep the block enabled and investigate.

   Record the red run and evidence for the exception. It permits only the next verification step. Without an active emergency block, require the normal §3.4 result.

5. **Owner:** after the preceding conditions pass, disable the block and immediately repeat the production checker with the same verified candidate and `--wait 300`. Require exit 0 and complete the applicable §7.3 checks. Re-enable the block immediately if the unsafe answer persists.
6. **Owner:** record the resulting version, check results and incident resolution. Resume any interrupted activation or retirement step only after its pass conditions hold.

### 9.4 Cloudflare configuration repair

The owner keeps the affected production records proxied throughout. Inspect §2.2's matching configuration and repair the affected settings using the existing tools and dashboard.

1. **Managed zone rules.** Mint a fresh one-day rules token with §4.1's permissions. Restore the verified rule definitions using §4.1's plan and apply commands. If the staging block itself has drifted, restore it first using the existing staging plan and apply commands without `--www`. Review each plan before applying. Run both verifications and require exit 0 with no planned changes. Delete the token immediately afterwards, including on failure.
2. **Worker route.** Restore the exact `www.ironafs.org/*` binding to `ironafs-site-production` in fail-closed mode. Confirm the intended active version, route precedence and edge certificate in the dashboard. Keep the bare name free of Worker routes.
3. **Redirects and HSTS.** Restore §2.2's exact-host HTTP-to-HTTPS 308 redirect and §4.2's bare 308 redirect, raw-path expression, query preservation and first-position HSTS transform as applicable. Resolve any competing rule identified in §2.2. Verify the managed blocks remain correctly ordered.
4. **Proxied DNS and placeholder checks.** Inspect the affected A record, proxy state, corresponding route or redirect and edge certificate. For each hostname whose placeholder replacement has begun, correct the record content to `192.0.2.1` while keeping the proxy enabled. Never restore the previous backing address or publish the placeholder DNS-only.
5. **Verification.** Read back the repaired settings. After route or zone-rule changes, obtain fresh verification of both managed rule sets and repeat public S4/S5 under §7.3. Repeat §8 step 9's HTTP probe and §4.2's bare redirect probes where applicable. Repeat any failed §10 placeholder check before authorizing virtual-host removal. If the emergency block is active, follow §9.3's conditions before unblocking for full verification.

Record the repaired settings and verification results. Stop if any applicable check still fails.

## 10. Retire the origin immediately

Begin immediately after §8 steps 9 and 10 pass, including the previous TTL and two-resolver convergence checks for each hostname. No retention period or subsequent production deploy is required before retirement.

1. **Owner:** confirm that both production names are proxied, the fail-closed `www` route serves the verified version and the bare redirect passes its public checks.  
   **Pass:** the tracking record contains the successful public acceptance results and DNS convergence evidence for both names.

2. **Owner:** replace the content of the existing proxied `www` A record with the documented placeholder `192.0.2.1`. Keep the proxy enabled throughout.  
   **Pass:** the production contract against the active artifact and the policy request pass. The dashboard confirms the new record content, proxy status, route and certificate.

3. **Owner:** replace the content of the existing proxied bare A record with `192.0.2.1`. Keep the proxy enabled throughout.  
   **Pass:** §4.2's public redirect checks pass through confirmed proxied Cloudflare addresses. The dashboard confirms both A records contain the placeholder and remain proxied. No additional two-exit rehearsal is needed for an address-only change.

4. **Owner:** obtain separate explicit approval in chat for removal of the site's virtual hosts. Tell the origin operator that the two virtual hosts can now be removed.  
   **Pass:** approval is recorded after both hostname convergence gates, both placeholder replacements and their checks.

5. **Operator:** remove only the site's `www.ironafs.org` and `ironafs.org` virtual hosts. Nothing else on the shared host changes.  
   **Pass:** the operator confirms removal of those two virtual hosts only.

6. **Owner:** record retirement and confirm both production names continue to serve their expected HTTPS responses.

If either placeholder check fails, stop before virtual-host removal, retain proxying and use §9.4. Repeat the failed check before proceeding. Never publish either placeholder as DNS-only.

## 11. Implementation and failure-first tests

Reproduce each failure in a test before its implementation. Use existing local fixtures and synthetic credentials. No dependency is added.

| Files | Required change and failure covered |
|---|---|
| `.github/workflows/deploy-production.yml` | Temporary creation form followed by permanent SHA-only dispatch. Extend `tests/build/deploy-workflow.test.mjs` to reject the wrong environment, concurrency, trigger, checkout, input, secret placement, rerun policy or production invocation. Require the permanent form to contain no creation path. |
| `.github/workflows/ci.yml` | Add production dry run before the unchanged uploads. Test both dry runs, pin equality, secret-free CI and existing artifact conditions. |
| `tools/deploy/deploy.mjs` | Add strict production selection, generated configuration and production checker arguments. Extend `tests/build/deploy-run.test.mjs` for wrong target, cross-target configuration, identity changes, unsafe extraction, incorrect checker flags, summary and redaction. Retain all staging cases. |
| Temporary creation portion of `deploy.mjs` and `deploy-run.test.mjs` | Reproduce malformed or ambiguous creation UUID, unsupported argument use, post-creation identity failure without a version summary and accidental version upload during creation. Remove this portion in the replacement PR. |
| `tests/fixtures/production-wrangler.json` | Independent production golden configuration. Detect wrong Worker, enabled logging, preview exposure, routes and changed asset routing. |
| `tools/zone-rules.mjs` | Implement `--www`, exact scope, sibling preservation, placement and overlap checks. Extend `tests/build/zone-rules.test.mjs`, `tests/fixtures/rulesets-api.mjs` and add `tests/fixtures/www-zone-rules.json`. Reproduce production Z3, foreign `noindex`, hostname lookalikes, staging displacement, duplicate refs, partial writes and concurrent edits. Run staging plan, verify and apply with www rules present and require unchanged siblings. Require a no-op second apply. |
| `src/content/privacy.ts` | Maintainer-approved hosting wording and review date. Extend `tests/build/copy.test.mjs` with independent expected wording and `tests/build/hosting-build.test.mjs` to retain build identity and verify the Cloudflare artifact's privacy page. |
| `tests/e2e/cookie-hosts.spec.mjs` | Reproduce production-host policy 403, 429, 5xx and timeout. Require no default Google attempt, correct explicit grant behavior and GPC override. Preserve staging isolation. |
| `tests/e2e/serve.mjs` | Correct the comment describing the Caddy compression baseline. Preserve existing test-server and budget behavior. |
| `docs/deployment.md` | Document the permanent production workflow, S2 exception, hostname sequence, emergency block, Cloudflare-side recovery and immediate retirement. Keep the one-time creation evidence in the tracking record. Replace the unsupported unconditional missing-path invocation claim with the measured result and approved Workers Paid decision. |
| `docs/hosting.md` | Document production routing, rules, redirect, paid-plan accounting and Cloudflare hosting wording. Preserve the response contract and checker semantics. |
| `SECURITY.md`, `AGENTS.md` | Describe live hosting, both protected credentials and their account-wide reach, and owner-approved deployments. |

Keep `deploy.yml`, `resolve.mjs`, the inventory and unpacking machinery, `wrangler.jsonc`, the Worker, hosting modules, analytics logic, Cloudflare assembler and `check-live` unchanged.

Retain all existing resolver, hosting, checker, proxy, Wrangler harness, consent, cookie-host and CI matrix tests. Run `npm test`, the complete browser suite and `reuse lint` for each implementation PR. Existing `REUSE.toml` path coverage applies.

The DNS, WAF, TLS, provider billing and actual geographic checks require the recorded live rehearsals.

## 12. Owner decisions and remaining risks

| Decision or risk | Approved handling |
|---|---|
| Exact-host pre-switch S4 is unavailable | Temporary-host exception and immediate public S4/S5. |
| DNS and TLS transition | Preserve A records during the switch, attach the dormant fail-closed route first and require HTTPS redirects on both names. |
| Incorrect analytics default | Tested emergency policy block and immediate safe promotion. |
| Account-wide token authority | Distinct protected credentials and removal of creation code after use. |
| Shared quota | Workers Paid costs approved on 2026-12-21. Monthly account usage and metered overages apply. No daily request cutoff. |
| Hosting disclosure | Approve §6's wording after provider and logging checks. |
| DNS convergence | Accept transient mixed-release asset failures recoverable by reload. |
| Recovery | Cloudflare-side recovery only. An outage that cannot be corrected there remains an outage. |
| Retirement | Immediately replace both proxied backing addresses with `192.0.2.1` after public acceptance. Require separate owner approval for the operator to remove only the site's two virtual hosts. |

### Requirements mapping

| Carried requirement | Covered by |
|---|---|
| Deployment B1 — production regional checks, including the pre-switch mechanism | §§1, 7, 8 |
| Deployment B2 — rules, creation, hostname order | §§3, 4, 8 |
| Deployment B3 — existing DNS, routing choice and retained origin | §§2, 8–10. The owner's 2026-12-21 decision supersedes origin retention. |
| Deployment B4 — production environment and token | §3 |
| Deployment B5 — activation and failback privacy wording | §6. The failback portion is moot. |
| Deployment B6 — shared quota and S8 | §5 |
| Deployment B7 — promotion and head-only deployment | §§3, 9 |
| Hosting — regional checks | §7 |
| Hosting — deployment credentials | §3 |
| Hosting — shared quota | §5 |
| Hosting — rollback | §9.1–9.2 |
| Hosting — failback | Superseded by the owner's Cloudflare-only recovery decision, §9 |
| Hosting — Z1, Z2 and Z4 only on `www` | §4.1 |
| Hosting — retiring the origin | §10 |
| Hosting — no Cloudflare hosting claim on the current origin on failback | Moot under §6.2 because the origin never serves the site again after retirement. |

## Fix round 1

The two fix-round tables preserve the review dispositions and section references from the reviewed designs. The amendment table following them identifies the superseding owner decisions. Sections 1–12 above govern implementation and activation.

| Finding | Disposition |
|---|---|
| A1 | **Fixed — §§1, 2, 7, 8.** Removed forced resolution of DNS-only records. Use the actual production Worker on a temporary proxied route, followed by immediate public acceptance. |
| A2 | **Fixed — §6.2.** Removed cross-backend asset-superset and conditional-validator requirements. Accept the bounded mixed-release risk. |
| A3 | **Fixed — §§1, 2, 8, 10.** Separate pre-implementation feasibility, live rehearsal, public acceptance and retirement gates. |
| A4 | **Fixed — §§3.4, 8, 9.4.** Define the S2 exception for pre-switch corrections and post-failback updates, with mandatory version confirmation and rehearsal. |
| A5 | **Fixed — §4.2.** Specify the bare HSTS mechanism, exact-header check, raw-path preference and pre-implementation redirect rehearsal. |
| A6 | **Fixed — §§6.2, 9.3–9.4.** Record actual certificate expiry and ACME method, require sufficient initial validity and verify renewal after failback. |
| A7 | **Fixed — §§4.3, 9.** Specify and rehearse an exact policy-path WAF Block. |
| A8 | **Fixed — §3.** Remove the custom API client, operation input and arming variable. Keep the five-output resolver unchanged. |
| A9 | **Fixed — §§3.3, 8, 11.** Use a temporary gated creation implementation, then remove it. The environment gate rules out a local deployment. |
| A10 | **Fixed — §5.** Use documented billing, S8 and a short missing-path measurement. No separate allowance meter or vendor determination required. |
| A11 | **Fixed — §§6–10.** One rehearsal and one public acceptance, limited O hashes, maintenance-window retention and cutover-only artifact preservation. |
| A12 | **Fixed — §§4.1, 11.** Explicit sibling classification, ordering and preservation, with both-mode coexistence tests. |
| A13 | **Fixed — §9.4.** Require direct IPv4 and disappearance of proxied AAAA answers after failback. |
| A14 | **Fixed — §3.3.** Verify creation message support, retain SHA association and write the UUID summary before subsequent failure points. |
| B1 | **Fixed — §§1, 2, 7, 8.** The documented proxy prerequisite settles the unavailable grey-cloud mechanism. Rehearse via a proxied canary and verify public `www` immediately. |
| B2 | **Fixed — §5.** Production-route measurement uses twenty misses, twenty existing assets and a control with a single counter comparison. |
| B3 | **Fixed — §9.3.** Short incident readiness gate for unchanged, recently verified O. Full checks only for changed or stale O. |
| B4 | **Fixed — §8 step 11.** Removed live promotion round-trip. Retain staging S7 evidence and confirm the production promotion control. |
| B5 | **Fixed — §§6.2, 8 step 2.** Require and record direct 200 and actual forwarded non-200 policy evidence. |
| B6 | **Fixed — §§8 step 2, 9.4.** Agree the notification procedure beforehand and bound acknowledgement waiting at 15 minutes without bypassing maintenance or notification requirements. |
| B7 | **Fixed — §2.2.** Enumerate dashboard rule and feature inspections outside the three managed Rulesets phases and record each disposition. |

## Fix round 2

| Finding | Disposition |
|---|---|
| N1 | **Fixed — §§2.1, 4.2, 6.2, 8 steps 1–2.** Remove both temporary redirect rules and confirm cleanup before reusing the hostname. Require the exact Caddy guard rejection status and distinctive body. |
| N2 | **Fixed — §2.1.** Documented the checkout evidence. `candidateProbes()`, `waitForCandidate()` and `assess()` require exact browser-shaped privacy page bytes during readiness. O's neutral wording prevents readiness, so `cli()` returns 4. The exception remains limited to exit 4. |
| N3 | **Fixed — §8 step 7.** Mint a fresh one-day rules token for both post-cleanup verifications and delete it immediately afterwards. |
| N4 | **Fixed — §4.2.** Place bare and temporary HSTS transforms before the managed blocks. Document the existing tail-order check's treatment of appended foreign rules. |
| G1 | **Fixed — §§2.2, 8 steps 5 and 9.** Record Always Use HTTPS coverage, require the hostname-specific redirect where necessary and verify the actual HTTP response without client-side HSTS upgrading. |
| G2 | **Fixed — §9.1.** Limit DNS-only bare recovery to the retained origin address. Keep the placeholder proxied and repair edge redirects after replacement. |
| G3 | **Fixed — §9.2.** Removed the stale recovery-drill reference while retaining the cutover artifact requirement. |
| G4 | **Fixed — §4.1.** Specify verified staging-suffix exclusion for production `ordered()` and `applyPhase()`, exact insertion and movement positions, and full-phase preservation checks. |

## Amendment (owner decisions 2026-12-21)

| Changed section | Amendment |
|---|---|
| §1 | Record approval of Workers Paid costs, exclusive Cloudflare-side recovery and immediate origin retirement. |
| §2 | Specify permanent proxied placeholder records and the three authorized recovery actions. |
| §2.1 | Record the completed DNS, certificate, zone, routing, redirect, HSTS, WAF, accounting and Wrangler checks. Remove origin recovery prerequisites. Retain the implementer's top-level Wrangler flag and output check. |
| §2.2 | Settle the Always Use HTTPS setting and require the exact-host HTTP redirect. |
| §3.4 | Restrict the expected readiness-timeout exception to creation and pre-switch corrections. |
| §4.2 | Adopt the successfully rehearsed raw-path redirect and first-position HSTS transform. |
| §4.3 | Record the successful staging WAF exercise and retain containment until a safe version is active. |
| §§5.1–5.2 | Record the measured missing-path behavior and approved Workers Paid account allowances, pricing and absence of a daily limit. |
| §6 | Remove the frozen origin release and its recovery requirements. Explicitly retire the carried privacy requirement that depends on failback. |
| §7.1 | Remove the frozen-release dependency from production rehearsal. |
| §8 | Use the completed evidence, required HTTP redirect and dormant route. Remove origin recovery preparation and retention. Proceed immediately to retirement after public checks. |
| §9 | Replace origin failback with verified version promotion, the tested emergency policy block and a corrected head-of-`main` deployment. |
| §10 | Replace both backing addresses with `192.0.2.1` while retaining proxying, then obtain separate owner approval to remove only the site's virtual hosts. |
| §11 | Align implementation documentation and verification obligations with the amended hosting, billing and recovery decisions. |
| §12 and requirements mapping | Record the approved decisions, remaining availability risk and superseded carried requirements. |

## Amendment fix round 1

| Finding | Disposition |
|---|---|
| M1 | **Fixed — §8 step 10 and §10 steps 1, 3–4.** Require authoritative proxied DNS, expiry of the bare name's previous 300-second TTL, convergence on two independent recursive resolvers and confirmed Cloudflare connections for the redirect probes. Both hostname convergence gates precede virtual-host removal. |
| M2 | **Fixed — §§2, 9.1, 9.4 and 10.** Restore explicit Cloudflare-side configuration repair for managed rules, Worker routes, dashboard redirects, HSTS transforms and proxied placeholder records. Require fresh rules credentials, verification and the affected acceptance checks. No origin failback. |
| M3 | **Fixed — §§3.4, 8 and 9.3.** Define the narrowly scoped emergency-block exit 1 exception. Require complete identity, activation, version, readiness and non-policy evidence, with failures confined to verified policy-path 403 responses. Require exit 0 after unblocking. |
| M4 | **Fixed — §8 following step 11 and §9.3 step 3.** Remove the creation implementation before corrective deployment, await green push CI on the final head after all required merges and re-enable the normal production workflow before dispatch. |
| M5 | **Fixed — §§5.1–5.2 and 8 step 7.** Require zero Worker invocations attributable to successful existing assets. Stop before activation on unexpected or unresolved attribution, establish the cause and repeat the measurement. |
| M6 | **Fixed — §8 step 9.** Require exactly 308 for the HTTP redirect probe after DNS convergence and confirm that the connection reaches a proxied Cloudflare address. |