<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Hosting on Cloudflare, part A3. The staging rehearsal

## Requirements

| Source | Requirement | Step |
|---|---|---|
| #12 body, opening | Review the exact procedures before running them | 0 |
| #12 body, class | Class S. Block Part B until the rehearsal passes | 0, 18 |
| #12 body, bullet 1 | Vary only a staging response marker in M5 | 12 |
| #12 body, bullet 1 | Never change the consent mapping | 11, 12 |
| #12 body, bullet 1 | Prove Z4 ran on the policy requests | 12 |
| #12 body, bullet 2 | Disable JavaScript on M7 navigations | 14 |
| #12 body, bullet 2 | Keep the ten explicit policy requests as the positive control | 14 |
| #12 body, bullet 3 | Prove transmission before crediting absence in Realtime | 17 |
| #12 body, bullet 4 | Record the staged commit and Worker version for every measurement | 0, Record |
| #12 comment 1 | Restore main after M5 and record the restored version as for M6 | 12, Restore |
| #12 comment 2, item 1 | Keep staging closed through a fresh real non-US opt-in | 15, 19 |
| #12 comment 2, item 1 | Repeat through that exit with a forged US header | 15, 19 |
| #12 comment 2, item 2 | Create the route separately from the CI-equivalent deploy | 5, 7 |
| #12 comment 2, item 2 | Read routes immediately before and after that deploy | 7 |
| #12 comment 2, item 2 | Keep automatic deploys off unless that command succeeds at exact scope and preserves routes | 7, 18 |
| #12 comment 2, item 3 | Seed production cookies in the staging browser | 16 |
| #12 comment 3, item 1 | Intercept every browser request and check its own origin, including redirects | 0 |
| #12 comment 3, item 1 | Prove the second origin receives no key before real probes | 0 |
| #12 comment 3, item 1 | Turn off tracing, HAR and video | 0 |
| #12 comment 3, item 2.1 | On M-E failure remove the route immediately | 6, Close |
| #12 comment 3, item 2.2 | Confirm no Worker through a pre-change address with staging SNI and Host | Close |
| #12 comment 3, item 2.3 | Only then delete DNS, allowing for cached answers | Close |
| #12 comment 3, item 2.4 | Stay off and record each closure step against SHA and version | Close |
| #12 comment 3, item 3.1 | Switch off and enumerate all states, including old eligible jobs | 19 |
| #12 comment 3, item 3.1 | Cancel every incomplete run | 19 |
| #12 comment 3, item 3.2 | Confirm an empty list before merge | 19 |
| #12 comment 3, item 3.3 | Drain past late completion events and cancel arrivals on sight | 19 |
| #12 comment 3, item 3.4 | Resume only after keyless smoke | 19 |
| #12 comment 3, item 3.4 | Identify a late old-code check failure and verify the next CI redeploy | 19 |
| #12 comment 3, close | Keep STAGING_DEPLOY off through all gated measurements | 0–18 |
| A2, The owner's steps 1 | Account-owned deploy credential with Workers Scripts Edit alone | 1, 3, 7 |
| A2, The owner's steps 2 | Both environments, main only, owner review on manual, ready gate off | 1 |
| A2, The owner's steps 3 | Generate and store the same 32-byte gate key twice | 1 |
| A2, The owner's steps 4 | Separate one-day zone permissions, apply and delete | 1, 2, 19 |
| A2, The owner's steps 5 | Separate 72-hour read token with only Workers Routes Read on the zone and Workers Scripts Read on the account. Keep it out of GitHub and delete it after use | 0, 1, 18–19, Stops |
| A2, The owner's steps, scope | Account-wide reach of both Workers Scripts permissions and shared budget | 0, 14 |
| A2, Why a key | Support a changing exit, restrict the header to staging | 0, 15 |
| A2, Keeping the key out of every output | Allowlist diagnostics, including on refusal | 0, Tests |
| A2, Requirements carried to A3, probes | Key every gated staging request except deliberate gate negatives | 0, 5.2, 6 |
| A2, First deploy 1 | Install Z5 first, then Z4 and Z1–Z3, save verify | 2 |
| A2, First deploy 2 | Owner bootstrap before ingress, skip hostname check | 3 |
| A2, First deploy 3 | DNS, pre-route Z5 check, route, first read, immediate M-E | 5, 6 |
| A2, First deploy 4 | Full manual dispatch and second route read | 7 |
| A2, First deploy 5 | Turn on only after M-A to M-E and the rest of A3 pass | 18 |
| A2, Measured in A3, M-A | Static assets at exact scope, identify any missing permission | 3, 7 |
| A2, Measured in A3, M-B | Accept the rendered response code, status set and header array predicates | 2 |
| A2, Measured in A3, M-B | Measure rule counts on the free plan | 2 |
| A2, Measured in A3, M-B | Observe the absent entry point answer | 2 |
| A2, Measured in A3, M-B | Measure Z1 and Z2 on actual asset misses and redirects | 8–10 |
| A2, Measured in A3, M-B | Exercise Z3's policy 429 exception | 11 |
| A2, Measured in A3, M-C | Record version output for both command forms | 4, 7 |
| A2, Measured in A3, M-C | Compare the dry bundle with live bytes bound to the active version id | 4, 7 |
| A2, Measured in A3, M-D | Read every route page immediately before and after redeploy. Reject incomplete or changing lists | 0, 5, 7 |
| A2, Measured in A3, reads | Use only the read token for `routes`, `active` and `bundle`. GET only on the Cloudflare API origin | 0, 1, 3–19, Close, Tests |
| A2, Measured in A3, M-E | Block missing and wrong keys before and after routing. Reach the Worker with the right key after routing | 5.2, 6 |
| A2, Retiring Z5, condition | Require both real exit checks before taking Z5 off | 15, 19 |
| A2, Retiring Z5, 1 | Pause and drain | 19 |
| A2, Retiring Z5, 2 | Review retirement of the ref and keyed check with tests | 19, Findings against A2 |
| A2, Retiring Z5, 3 | Apply and verify absence | 19 |
| A2, Retiring Z5, 4 | Full keyless dispatch | 19 |
| A2, Retiring Z5, 5 | Delete both copies of the key and resume | 19 |
| A2, W1 decision | Reject automatic reruns, including deploy-only reruns | Dispatch, 18 |
| A2, W2 decision | Approve a full SHA and CI identity, refuse drift | Dispatch |
| A2, W2 decision | Open bootstrap once and close it | 3 |
| A2, W2 decision | Disable administrator bypass in both environments | 1 |
| A2, W3 and Checked inputs | Take both artifacts from the producing attempt | 0, Dispatch |
| A2, W4 and deploy-staging.yml:66–69 | Live check of `concurrency.queue: max` and recovery | 3, 18 |
| A2, W5 and W6 | Check the resolved checkout and freshness before upload and activation | Dispatch, 7 |
| A2, W7 | Check full phase order and refuse unresolved overlaps | 2 |
| A2, W8 | Reject malformed keys and withhold reflected values | 0, Tests |
| A1, Effective contract and hosting-checks | Check C1–C14 with the actual candidate in full staging mode | 7–11 |
| A1, Policy Worker | Test real country and forged inputs, unknown-cause rate limiting | 10–12, 15 |
| A1, Cookies and W2–W3 | Host and Domain scope, both clearing moments, disclosure and saved grant | 16 |
| PR #11, Measurements, preamble | Keep raw response header occurrences for the decision | Record |
| PR #11, M1 | Missing page, body and header counts | 8 |
| PR #11, M2 | Missing hashed file must never be immutable | 9 |
| PR #11, M3 | Unfollowed privacy redirect and counts | 10 |
| PR #11, M1–M3 decision | Stop the move for the owner's hosting decision on failure | Stops |
| PR #11, M4 | One cache value per contract row, subject to A1 C13 | 10 |
| PR #11, M5 | Real US opt-out and spoof resistance | 12 |
| PR #11, M5 | No shared answer, HIT or Age | 12 |
| PR #11, M5 | Non-US check brought forward by #12 comment 2 | 15 |
| PR #11, M6 | Hand-deploy absence then presence at both unchanged URLs | 13 |
| PR #11, M7 | Navigation and asset misses, GET and HEAD, zero Worker cost | 14 |
| PR #11, M7 | No incidental policy calls, stop the move on counted misses | 14, Stops |
| PR #11, M8 | Both hosting files return the 404 document | 10 |
| PR #11, Deploying to staging, analytics exclusion | Owner filters before announcement, no links, noindex | 1, 10, 17 |
| PR #11, Staging rehearsal 1 | Proxied discard AAAA, rules and filter while off. A2 First deploy 1–3 sets the new order | 1–5 |
| PR #11, Staging rehearsal 2 | A2 First deploy 2–4 replaces the combined deploy and route | 3–7 |
| PR #11, Staging rehearsal 3 | Full staging check and M1–M8 before B | 7–15, 18 |
| PR #11, Staging rehearsal 3 | Restore main after M6 | 13, Restore |
| PR #11, Staging rehearsal 4 | Disposable real browser and Realtime | 17 |
| PR #11, Staging rehearsal 5 | A2 The owner's steps 1–3 moves storage before bootstrap | 1 |
| PR #11, Staging rehearsal 5 | Verify the next push deploys and passes the check | 18 |
| PR #11, Open question 1 | A2 First deploy 3 selects the owner's dashboard route. No deploy with routes | 5 |
| PR #11, Open question 2 | A2 deploy.mjs step 3 and M-D select route-free config in place of `--no-routes` | 7 |
| PR #11, Open question 3 | A2 manual environment supersedes proof before storage. Prove exact scope in the workflow before enabling | 3, 7 |

## 0. Before starting

**Owner** and **controller** wait for Class S review of this design and
review and merge of the helpers under Tests. These are instructions for
that later run. No A1 or A2 code changes here. No production work, privacy
text, apex or other domain change. Leave staging unlinked. Keep Z3.

- **Owner** makes every change to credentials, environments, variables,
  workflows in the UI, zone, DNS, routes and analytics. Only the owner uses
  the Cloudflare dashboard, approves jobs or sends code, including by hand.
- **Controller** runs read-only checks and writes the results. Use the
  owner's separate read token for routes, the active Worker version and
  the deployed bundle. It cannot write. Treat Workers Scripts Read as
  reaching every Worker's settings, versions and module content on the
  account, including production's after Part B.
- **Owner** freezes merges, reruns, other dispatches, rule changes and
  other staging traffic. Agree on a quiet period with all key holders.
  Treat the deploy permission as reaching every Worker in the account.
  Budget as if requests share the account allowance. Check account ›
  Workers & Pages › Usage before the first deployment and before 14.
  Stop in **Idle** or **Held** for uncertain headroom (P3). Never
  exhaust a quota to obtain a 429.
- **Controller** uses a clean checkout of the reviewed head of `main`,
  Node from `.nvmrc`, the locked installs and the pinned Chromium. Run
  these without credentials. Use the same setup on the owner's machine.

```sh
git rev-parse --verify HEAD
npm ci
npm ci --ignore-scripts --prefix tools/deploy
npx --no-install playwright install chromium
node tools/a3/browser.mjs fixture
```

### Browser gate, before any real probe

**Controller** must get a fresh fixture pass, including after a change of
machine, browser or helper. Each live browser command repeats it before
taking a real key. Use the pinned Playwright library directly. Use a fresh
non-persistent Chromium context. Block service workers. Turn off tracing,
HAR, video, screenshots, protocol logs, retries and crash dumps.

- Run on an isolated trusted machine with no untrusted same-user
  processes, including on macOS. Require Playwright 1.58.2 and pipe-only
  control. Verify the private process handle before navigation. Requalify
  it on any upgrade. Stop before real input on a mismatch.
- Install catch-all interception before the first request. Use Chromium
  `Fetch.enable` at request stage with `urlPattern: "*"` on the sole page.
  Pause new targets before they run. Deny unhandled targets and channels.
- For **each** paused request strip any inherited gate field, ignoring
  case. Parse that request's own URL. Supply exactly one
  `X-IronAFS-Staging` only for origin `https://staging.ironafs.org`.
  Use `Fetch.continueRequest` for that hop only. Abort other origins
  or allow an explicit destination without the header. Abort on a key
  reflected into a URL, body or other header before transmitting it.
  Do this again on **every redirect hop**. No context-wide headers,
  inherited overrides, automatic fetch following or decision based on the
  initiator. Refuse malformed URLs, userinfo and downgrades.
- Keep interception through bounded shutdown. Stop mode actions, disable
  scripts and verify a fresh local blank document. Reconcile every hop
  even on failure, including browser-initiated loads. Require wire and
  completion evidence for transmissions. Immediately hard-stop the
  browser group on barrier failure. Check validity after confirmed exit.
  Never close a context to release a pause.
- On `Browser containment failed. Invoke Close under P1.` stop and invoke
  **Close** immediately. Operators and wrappers must act on stderr.
  A surviving child can keep the process open and delay exit code 2.
  Keep private directories until exit is confirmed. Ordinary incomplete
  observations use exit code 1.
- **Fixture.** Use a synthetic key only. Map the exact HTTPS staging
  origin to a loopback TLS server, with trust confined to the fixture.
  It must receive one correct field, then redirect the browser to
  `https://second.invalid/` on a second loopback server. That server
  records the headers in memory and must receive a real request with
  neither the field nor the value anywhere. Require a separate interception
  on each hop, both server receipts and a completed final response. Destroy
  the headers. Record counts and booleans only. A blocked second request
  proves nothing. Fail on leakage. Missing coverage is inconclusive (P1).
  Stop in **Idle** before setup or **Held** if already gated.

### Handling inputs

**Both** use a private, unrecorded terminal and an unlocked private vault.
Disable shell tracing, debug logging, clipboard history, sync and session
recording. No command to display credentials. No literal, substitution or
expanded secret in arguments. No raw output, request log, trace (including
rule simulations with a key), HAR, screenshot, video or copied console.
The ruleset itself contains the key. Never expand or export its expression.

- Every local command below that needs a secret opens its own no-echo
  terminal prompt. The owner fills it from the vault, also on the
  controller's probe machine. No shell variable is needed. Reject a gate
  value outside `^[0-9a-f]{64}$` before networking. Prompt privately for
  account and zone ids. Keep each input in that process only.
- `rules.mjs` passes only the rules credential and, while managed, the key
  to the zone tool. `hand.mjs` gives only Wrangler the deploy credential
  and account id. `http.mjs`, `edge.mjs` and `browser.mjs` take only the
  gate key. Of the probe children only the checker gets
  `STAGING_GATE_KEY` by name. Keep it out of browser launch options.
  No credential goes to install, build or fixture code.
- For each call to `read.mjs routes`, `active` or `bundle`, **owner**
  enters the read token from 1 at the no-echo prompt in `private.mjs`.
  `read.mjs` sends it only in the `Authorization: Bearer <token>` header
  of GET requests to `https://api.cloudflare.com`. Reject redirects.
  Never print the token or fall back to another credential. Wrangler
  is for the A2 pipeline and the owner's hand deploys only.
- Use explicit child environments. No inherited options, proxies, logging
  settings or API overrides. Keep normal TLS verification. Never forward
  a credential across an origin change. Suppress raw child output even on
  errors. Wipe buffers, restore echo, close pipes and contexts, destroy
  temporary homes and terminate on success, error or interrupt. Clear
  clipboard and any temporary inputs after **each** operation. Keep only
  intended vault and service copies. The edge session holds addresses
  between commands, never the key.
- In Actions use the workflow as written. Its GitHub credential comes from
  the job, its two secrets from the selected environment. Only the deploy
  step receives the latter. `deploy.mjs:142–193` splits them between
  Wrangler and the checker. Require debug and request logging off and
  isolated disposable runners. If safe input, output or disposal cannot
  be established (P1), do not supply credentials. Suspected exposure
  invokes **Close** and revocation.
- Every data request to gated staging carries the key. The only exceptions
  are the gate negatives in 5.2 and 6 and their repeats. Never send the
  gate header to APIs, analytics or other hosts. Once Z5 is verified
  absent, never send the gate header to staging either. The
  zone tool's Z5 definition goes only to the zone rules API. Non-browser
  probes never follow a redirect.
- **Controller** starts `node tools/a3/read.mjs session` in a dedicated
  terminal before the first route read. The read commands below use this
  local process for cross-command comparisons. Retain complete route
  lists only in memory. **Owner** uses the same pattern with
  `node tools/a3/rules.mjs session` for phase projections. Retain rule
  ids, versions, order and equality flags only. Neither session holds
  an input secret between commands. Loss of a baseline invalidates the
  comparison. End each session with `finish` at its prompt.
- On **every** `routes` call read the complete list twice. Start each
  pass without a `page` parameter. If the reply omits `result_info`,
  `result` is the whole list in one request
  ([Cloudflare's List Worker Routes](https://developers.cloudflare.com/api/resources/workers/subresources/routes/methods/list/),
  read 2026-12-15). Otherwise require page 1 and read each remaining
  page in order. Require `page`, `total_count` and `total_pages` on
  every page, stable totals and page counts and the full reported
  number of routes. Require unique route ids on each pass. Compare the
  complete lists, including every routing field. Partial paging data,
  a missing page, a change of reply shape or any difference on the
  second pass makes the read inconclusive (P13). Stop without updating
  the baseline.

### Read before each step

**Owner** reads both values in repository Settings › Secrets and variables ›
Actions › Variables › Repository variables. For any change use New repository
variable › Name and Value › Add variable, or the row's Edit › Update variable.
Reload the list and compare exact lowercase values. **Controller** records
both before and after every step, subtest, dispatch and restore.

- **Off** means `STAGING_DEPLOY=off`, `STAGING_BOOTSTRAP=closed`.
  **Open** means `off`, `open`, only in 3. **On** means `on`, `closed`.
  The first read may show unset variables. Only 1 may initialize them.
  Unexpected values, access failure or another writer stop the run.
- **Gated** requires Off, Z5 verified and M-E passed on this route.
  Require the same checked main head, expected active version and route,
  no competing run and no change of rules throughout a sample. **Owner**
  checks Actions › deploy-staging › all runs and Workers & Pages ›
  `ironafs-site-staging` › Deployments › active version, 100%, tag and
  message. Before and after each sample, **Owner** reads the four
  dashboard lists in 2. Require zero IP Access rules at zone scope and
  account scope (all websites), and zero Zone Lockdown and User Agent
  Blocking rules for the zone (P15). **Controller** runs
  `node tools/a3/read.mjs routes` and `node tools/a3/read.mjs active`
  before and after. Reconcile all reads. A non-empty or unverified list
  makes the sample inconclusive. Invoke **Close** immediately.
  During 5–6 take these readings in the order given there, with no delay
  before M-E. The four lists come before 5.1 and after `gate` in 6.
- **Controller** runs `node tools/a3/candidate.mjs head`. Call its full
  SHA **H**. Require agreement with the local checkout and the owner's
  repository Code › main › latest commit. Require a successful completed
  push to main in this repository's `.github/workflows/ci.yml`.
  Read the run id, attempt and two unexpired artifact ids. Require exactly
  one `dist-cloudflare-<H>-<attempt>` and one `inventory-<H>-<attempt>`
  for that run. Repeat the identity check at every dispatch. For a partial
  CI rerun missing the pair, or expired artifacts, stop. With Off
  confirmed, **owner** uses Actions › ci › run › Re-run jobs › Re-run
  all jobs and starts over with the new identity.
- **Owner** downloads the two ZIPs from that run's Summary › Artifacts,
  checking the link ids against the selected pair. **Controller** runs
  `node tools/a3/candidate.mjs check` with the two files selected at its
  prompts. Use the checked unpacked assets for every main check.
  No signed link in evidence.

In each measurement **pass** requires every expected observation and the
Record fields, including the staged SHA and Worker version id. A contrary
observation **fails**. An unavailable, ambiguous, stale or incomplete
observation is **inconclusive**. Both stop immediately. Only containment,
cleanup and the required restores continue. Use the named stop state.
P1–P15 refer to Assumptions below. These rules apply on every repetition.
Run commands one at a time. Check each result before the next command.
Before ingress the default stop is **Idle**. With verified ingress behind
Z5 it is **Held**. With uncertain ingress or during removal use **Close**.

## 1. Prepare the accounts

**Owner**, starting with no staging hostname, route or Worker. Check zone
`ironafs.org` › DNS › Records and Workers Routes, then account › Workers &
Pages. Check the controls needed here under P2, P3, P6, P12 and P13.

**Create the read token.** Before the controller's first route read,
**owner** opens My Profile › API Tokens › Create Token › Custom token ›
Get started. Name it `IronAFS staging reads`. Select only Zone › Workers
Routes › Read with Include › Specific zone › `ironafs.org`, and Account ›
Workers Scripts › Read with Include › Specific account › this account. No
other grant. Set expiry 72 hours from creation. Continue to summary ›
verify both permissions, both specific resources and the expiry › Create
Token. Save it in a temporary
vault entry. Never put it in GitHub or use the deploy token for these
reads.

Plan two days for setup, the 36-hour analytics wait and the measurements.
Allow a third day for a delayed push and cleanup. Keep the read token
ready for **Close**. If it is missing or expired at any read, follow
**Stops**. **Owner** deletes the old token and vault entry if present
and repeats **Create the read token** with the same permissions.
**Controller** repeats the read. A late read can prove containment
but cannot replace a missed immediate measurement.

**Controller** reads the complete route list with
`node tools/a3/read.mjs routes`. **Owner** supplies the zone id from the
zone overview privately. Stop for an existing or overlapping route,
wildcard, custom domain or unexpected exposure. Stop in **Idle** unless
already exposed, in which case use **Close**.

1. **Owner** sets Off by the path in 0. Check for old runs. If any are
   incomplete use the drain in 19 without merging or resuming.
2. **Owner** opens the Analytics property whose web stream matches
   `measurementId` in `src/data/analytics.ts`. Before DNS, any real tag
   traffic or announcement, open Admin › Data collection and modification ›
   Data filters › Create filter › Web hostname traffic. Enter
   `IronAFS staging`, Exclude, exactly matches, `staging.ironafs.org`.
   Check the spelling and scope twice. Choose Active › Create › Done.
   Reopen and verify, or verify the identical existing active exclusion.
   Record activation UTC. Wait at least 36 hours before sending an event.
   Active filtering is permanent for affected incoming data
   ([Google's hostname filter instructions](https://support.google.com/analytics/answer/16608575?hl=en),
   read 2026-12-15). Leave it in place. If absent or wrong, stop here (P10).
3. **Owner** opens repository Settings › Environments › New environment.
   Create `staging`, then `staging-manual`. In each, Deployment branches
   and tags › Selected branches and tags › Add rule › Branch › `main`.
   Remove no existing protection. Require only that exact branch and no
   tags. Uncheck Allow administrators to bypass configured protection
   rules. In manual only, enable Required reviewers, select the owner
   alone and allow the dispatching owner to review. Save protection rules.
   Reopen both. No bypass, no review on automatic, owner review on manual.
4. **Owner** opens Cloudflare › account › Manage Account › Account API
   Tokens › Create Token › Custom token › Get started. Name it
   `IronAFS staging deploy`. Select only Account › Workers Scripts › Edit
   and Include › Specific account › this account. No zone or user grant.
   Continue to summary › verify › Create Token. Transfer directly into the
   vault. Reopen the permission summary and verify scope and ownership.
5. **Owner** opens the private vault › New entry › Generate › random
   bytes › 32 › lowercase hex › Save. Require 64 digits, generated once.
   In each environment from item 3, Environment secrets › Add secret,
   fill `CLOUDFLARE_API_TOKEN`
   from the deploy entry, then `STAGING_GATE_KEY` from the same gate entry
   in both. Environment variables › Add variable › `CLOUDFLARE_ACCOUNT_ID`
   from the account overview. Save and reopen. Verify names, scope and
   variable privately. Secret names alone do not prove values.
6. **Owner** creates the separate rules credential immediately before 2.
   Use My Profile › API Tokens › Create Token › Custom token › Get started.
   Name it `IronAFS staging rules`. Choose only Zone › Transform Rules ›
   Edit, Zone › Cache Rules › Edit and Zone › Zone WAF › Edit. Include ›
   Specific zone › `ironafs.org`. Set expiry one day from creation.
   Continue to summary › verify › Create Token. Fill the temporary vault
   entry.

**Delete rules credential** and **Delete read token** always mean
**owner**, My Profile › API Tokens › that entry › … › Delete › confirm,
refresh to check absence and erase its vault entry. Create and delete
the rules credential around each rules session. Delete the read token
after the rehearsal and use a fresh one for the later retirement in 19.
Do both cleanups even after an error. Never widen any permission.

## 2. M-B, install and verify

**Owner**, Off, no ingress. Use the approved free-plan zone. Check account ›
Billing › Subscriptions and the zone's Security › WAF › Custom rules,
Caching › Cache Rules and Rules › Transform Rules › Modify Response Header.
Record the plan and used and available counts in each phase before and after.
Leave room for one firewall, one cache and three response rules.

Before the first `inspect`, **Owner** reads the four complete dashboard
lists (P15). Expect zone › Security › WAF › Tools for zone IP Access,
Zone Lockdown and User Agent Blocking. Expect Tools › IP Access rules ›
All websites for account IP Access. Require each list empty as in P15
before any installation write. **Controller** records each count or
status. Never record addresses, ranges, ASNs, countries, user agents or
rule contents.

At each four-list check, stop for any rule of any action or if P15 is
false or unknown. Before ingress stop in **Idle**. From the first route
attempt invoke **Close** immediately. **Controller** records the stop
and the counts or statuses. **Owner** reviews the scope of any rule
found, decides whether it may be removed and records the reason in the
Record. If a rule must stay, keep the rehearsal stopped pending a
reviewed amendment.

```sh
node tools/a3/rules.mjs inspect
node tools/a3/rules.mjs plan
node tools/a3/rules.mjs apply
node tools/a3/rules.mjs verify
node tools/a3/rules.mjs inspect
```

- `inspect` reads the zone rulesets list and each of the three entry
  points by GET. On the **first pre-install read**, for a phase
  independently absent from the list, require
  HTTP 404, `success: false` and a single error, numeric code `10003`
  (`tools/zone-rules.mjs:85–87`). Keep the actual status and code.
  A different answer fails. With no genuine absent phase the measurement
  is inconclusive. Never delete an entry point to manufacture one.
  On all subsequent reads compare against that first receipt and the
  expected writes. Require every installed phase present after apply.
- The other calls run `node tools/zone-rules.mjs <verb> --zone <zone-id>`
  with `CLOUDFLARE_ZONE_RULES_TOKEN` and `STAGING_GATE_KEY` supplied as in
  0. A first plan must show exactly the five adds and exit 1 for drift.
  Distinguish an API error at the same exit. On a recovery require exactly
  the remaining reviewed changes, or exit 0 for equality. Stop before
  writing for errors, exit 2, foreign skip, ambiguity or any unrelated edit.
- Require apply and separate verify both 0. Keep their safe output.
  Compare in memory to `renderRules` from this head. Require exactly
  `ironafs-staging-z5` first in `http_request_firewall_custom`, including
  the negated `any` header test. Require Z4 last in
  `http_request_cache_settings` with `cache: false`. Require Z1, Z2, Z3
  last in `http_response_headers_transform`, in order. Check
  `http.response.code`, `in {307 308}` and the joint policy/429 exception.
  Require unchanged foreign ids, versions and order. No `www` changes.
  Save managed refs, order and projection equality, never expressions.

After the final `inspect`, **Owner** repeats the four dashboard checks.
**Owner** deletes the rules credential even on a stop.

These are installation receipts. Before there is a Worker, record H and
`no Worker yet`. Do not award a measurement. After 3, **Owner** repeats
inspect and verify with a fresh one-day credential. Repeat the four
dashboard checks before and after. Compare the same phase versions to
the receipts and record H and the bootstrap id. Delete the credential
even on a stop.
Complete M-B only after 8–11 and 12. Any refusal, mismatch or unavailable
evidence (P4, P15) stops in **Idle**. Preserve Z5 on a partial write.
After review, resume at the failed check. Keep any first pre-install
receipt. Re-plan against the actual state before retrying a write.

## Dispatch

**Owner** uses this procedure for **every** dispatch, including restores.
Read Off unless 3 explicitly says Open. Ask the controller to recheck H
and all five fields in 0. Use a new dispatch, never Re-run jobs.

1. Repository › Actions › deploy-staging › Run workflow › branch `main`.
   Enter the 40 lowercase hex characters of H in the required `sha` field.
   Check `bootstrap` only in 3. Click Run workflow. Record the deploy run
   id and require attempt 1. Check its event, workflow revision and inputs.
2. Open that run › Summary › Candidate for manual approval from `eligible`.
   Before approval compare `sha`, `run_id`, `run_attempt`,
   `assets_artifact_id` and `inventory_artifact_id` with 0. The attempt
   here belongs to CI. Require a pending review for `staging-manual` and
   reread both switches and the current candidate. If different, Cancel
   workflow and stop. Otherwise Review deployments › select only
   `staging-manual` › Approve and deploy.
3. Require the post-approval resolver to accept that identity, checkout of
   the resolved SHA, the pinned install and **Deploy the checked candidate**
   to run. Inspect the Summary › Staging deploy. Match SHA, CI run,
   bootstrap flag, version id and policy result. Recheck the five fields
   and active version. A missing approval, skip, stale candidate, no-op,
   warning or mere green workflow cannot pass.
4. For a full dispatch require `bootstrap=false`, a successful hostname
   check and `opt-in` or `opt-out` with no rate-limit warning. The runner
   has no country expectation. The gated check from `deploy.mjs:186–187`
   is below. The workflow supplies the value to the checker in its
   environment. After the change in 19 omit both `--header-env` and its
   argument and supply no gate variable.

The following command and the Wrangler commands with angle brackets
describe the exact child arguments. The workflow or helper substitutes
the indicated values and absolute paths directly, without a shell.

```sh
node <trusted>/tools/check-live.mjs https://staging.ironafs.org --staging --candidate <candidate>/assets --header-env STAGING_GATE_KEY
```

W1 applies to the **deploy run**. The automatic job requires
`github.run_attempt == '1'`, including a partial rerun with saved
eligibility. W2 binds a manual approval before review. The post-review
resolver and the in-process checks can stop without uploading. See
`eligible.sh:5–32`, `resolve.mjs:132–155`, `deploy.mjs:105–113,154–180`
under `tools/deploy/` and the workflow at lines 60–125. Stop in the
caller's state on failure or uncertainty (P2, P3).

## 3. First dispatch, queue and M-A

### Live queue check

**Owner**, Off, 2 installed, no DNS or route. Set only
`STAGING_BOOTSTRAP=open`. Read Open. Start Dispatch once with
`bootstrap=true`. Observe the workflow containing `queue: max` at
job level, group `deploy-staging`, `cancel-in-progress: false`.

Expect an accepted dispatch, `eligible`, the review wait and, after
approval, admission of `deploy` to the group and execution. Record the
run, job transitions and H/version from M-A. This measures acceptance.
Capacity and ordering under load remain untested. A validation error on
`queue` means the landed serialization design cannot be used here.
Missing run, unexplained cancellation or no admission is inconclusive.
Do not drop `queue` or bypass the group. Stop in **Idle** for review
(P2). Close bootstrap even on rejection.

### M-A. Exact permission

**Owner**, same dispatch, Open. Recheck the deploy token's scope in 1
and that only the manual environment is in use. Complete Dispatch.
The workflow calls the separately installed Wrangler 4.173.1 from the
candidate directory. Here and below `W` stands for the absolute
`trusted/tools/deploy/node_modules/wrangler/bin/wrangler.js` and
`C` for the absolute `candidate/wrangler.json`. The actual argument
sequence is

```sh
node <W> deploy --config <C> --tag <H> --message <H>
```

**Owner** closes bootstrap immediately after this one attempt, even on
failure or cancellation. Read Off. Drain unexpected runs per 19. Require
the summary to say bootstrap true, policy skipped. Check Workers & Pages ›
`ironafs-site-staging` › Deployments for the new active id, H and assets.
Check Settings › Domains & Routes for no route, public development URL
or previews. **Controller** confirms with `read.mjs active` and
`read.mjs routes` as in 0. Now finish the installation read in 2.

Record scope, run, H, id, asset presence and absence of a hostname check.
M-A needs this success **and** static delivery and full activation at
unchanged scope in 7. Failure stops in **Idle**. **Owner** checks account ›
Audit Logs › matching time and operation for a specific missing permission.
Record only the operation and confirmed permission name. If the denial is
opaque, report unknown and inconclusive (P3). Require a reviewed A2
amendment for any added permission. Never test by broadening the token.

## 4. M-C. Output and bundle

**Controller**, Off, successful bootstrap, no ingress. Repeat this step
against the full deployment in 7 with the route gated. Run

```sh
node tools/a3/candidate.mjs dry
node tools/a3/read.mjs bundle
```

- Reproduce the CI dry run on the checked inputs of 0, from the candidate
  directory, `node --import <guard> <W> deploy --config <C> --dry-run --outdir <fresh>`
  with `tests/fixtures/loopback-only.mjs` as guard and no credentials.
  Compare with the successful
  ci › test › Dry run the staging candidate step. Keep the local output
  modules for comparison.
- Read the active deployment on either side of downloading its deployed
  module content. Require the content endpoint itself to bind the bytes
  to that version id (P14). Matching active reads alone cannot prove it.
  Require both reads to show one version at 100%, with the same id and
  SHA H. Match the entry point, module names, types and SHA-256 of
  **each module's bytes** to the dry bundle. Compare binding and asset
  configuration separately and require the checked inventory and live
  asset checks in 7–10.
  Exclude only transport framing and dry-run files outside the upload
  manifest. No approximate size match.
- Record the unique trimmed line accepted by `deploy.mjs:115–120` from
  the successful summary and that parser. It must be
  `Current Version ID: <uuid>` for bootstrap and
  `Worker Version ID: <uuid>` for upload, lowercase hex groups
  8-4-4-4-12. Mark these as reconstructed from a strict match. Match the
  actual id independently. Retain only that validated line from hand
  uploads too. See Findings against A2.

Save the two comparisons with H, active ids and digests. Missing or
malformed version output or different bytes fails. Unavailable content,
uncertain binding to a version or an unprovable line is inconclusive
(P5, P12, P14). Stop in **Idle** here or **Held** in 7. **Controller** runs
`node tools/a3/candidate.mjs replay` after 7. Feed the two validated
lines at its prompts. Require the parser tests to pass on both. Carry
the public forms into the reviewed fixture update with the results.

## 5. M-D. DNS and the first route read

**Owner** and **controller**, Off. Require 2–4 through bootstrap, no other
entry point and the original empty staging route read. Before adding a
route, have the owner ready at the removal control with the read token
available for the immediate checks.

Before 5.1, **Owner** repeats the four dashboard checks in 2 (P15).
Stop in **Idle** on a non-empty or unverified list. Add DNS only after
all four checks pass.

1. **Owner** opens `ironafs.org` › DNS › Records › Add record. Set type
   AAAA, name `staging`, value `100::`, proxy status Proxied, TTL Auto.
   Save. Refresh and verify that single record. Do not create a custom
   domain. **Controller** repeats `node tools/a3/read.mjs routes`.
   Require no change.
2. **Controller** starts `node tools/a3/edge.mjs` in a dedicated terminal.
   Enter `pin`. Resolve the hostname now. Keep the answers in memory.
   Connect directly on 443 to each usable address with SNI, certificate
   verification and Host all for `staging.ironafs.org`. Require at least
   one usable address. On each, GET `/privacy/analytics-policy` and `/`
   with the right key. Follow step 0 for all key handling. Never follow
   redirects. Require an identifiable non-Worker 5xx fallback on both
   paths. Exclude a gate block, TLS failure, timeout, ambiguous error or
   site response. Save the status and stable origin-error signature in
   memory. Record only the status and a validated numeric fallback code.

   Before adding the route, `pin` repeats both GETs on every pin, first
   without the gate header, then with one well-formed wrong key generated
   and checked unequal in memory. Require Z5 to block both cases with
   HTTP 403, distinct from the keyed fallback, with no site or policy
   body. **Owner** confirms each block against the Z5 rule id as in 6.
   Record the statuses and attribution only. A fallback for either
   negative means Z5 did not block it. Stop on any mismatch or uncertain
   attribution as specified below. Proceed to 5.3 only if every check
   passes. Keep this process open until the route is gone or handed
   over. Before later changes enter `refresh` to resolve again and retain
   the original pins as well.
3. **Owner** separately opens Workers & Pages › `ironafs-site-staging` ›
   Settings › Domains & Routes › Add › Route. Select zone `ironafs.org`,
   pattern `staging.ironafs.org/*`, fail closed, Add route. No upload.
4. **Controller** immediately runs `node tools/a3/read.mjs routes`.
   Require just one addition with that exact pattern, pointing to
   `ironafs-site-staging`, no overlapping or bypass entry. Save the
   complete comparison in memory. **Run 6 now.**

For a later session with the route already present, **controller** starts
`node tools/a3/edge.mjs` and enters `rearm`. Supply the validated
pre-route status and fallback code for each path from the record. Resolve
and pin **before** any change. Check the current route, then run `gate`
through those addresses. Never rearm after removal to replace lost pins.

Record H, bootstrap id, DNS flags, successful pin count and route delta.
An unexpected route or reachable site fails. Uncertain resolution,
fallback or list coverage is inconclusive (P6, P12, P13). If 5.2 fails or is
inconclusive, keep Off and stop before 5.3. **Controller** verifies
route absence and the keyed fallback. If both are confirmed, no route
exists and no **Close** is needed. If any route matches the hostname, or
the site is reachable, follow **Close**. Only then may **owner** remove the new DNS record and return
to **Idle**. Without that proof leave DNS alone in **Incident**. From the
moment route creation is attempted any failure goes straight to **Close**.

## 6. M-E. Gate and immediate closure

**Controller**, Off as read in 5, same H and bootstrap id. Enter `gate`
in the edge session immediately after the route read to repeat both
negatives from 5.2 and check Worker delivery. **Owner** stands
by to remove the route. Check the normal hostname and each pinned
connection with fresh TLS requests. For both `/privacy/analytics-policy`
and `/`, run in order and stop on the first bad or uncertain result.

1. GET with **no** gate header.
2. GET with exactly one different, well-formed key generated and checked
   unequal in memory.
3. GET with the right key.

Require both negatives blocked at the edge, HTTP 403, no site body, no
policy response. **Owner** matches each denial by request and UTC
to Security › Events › custom rules › Block by the Z5 rule id, without
opening request headers. Require the positive policy C11 and the
candidate home page C1, both with C14. Require no Age or cache HIT on
policy. Record H, id, status matrix, attribution and body checks.
A wrong outcome fails. An unclassified block, propagation uncertainty,
429 or missing observation is inconclusive (P6, P7). Both invoke **Close**
immediately. Do not wait for another deploy, DNS expiry or a second try.

After `gate` and its attribution checks pass, **Owner** repeats the four
dashboard checks in 2 before recording an M-E pass. A non-empty or
unverified list makes M-E inconclusive (P15). Invoke **Close**
immediately.

### Close

Run on any failed or inconclusive M-E, including repeats, or loss of
confidence in ingress. This takes precedence over every restore and drain.

1. **Owner immediately deletes the route** in Workers & Pages ›
   `ironafs-site-staging` › Settings › Domains & Routes ›
   `staging.ironafs.org/*` › … › Remove › confirm. Leave DNS untouched.
   **Controller** immediately runs `node tools/a3/read.mjs routes` and
   requires the route gone with no alternate match. Never delay removal
   for a read token. Without a complete read proving absence, keep DNS
   and the pins and stay in **Incident** (P12, P13). For a missing or
   expired token, **owner** issues a fresh one as in 1. **Controller**
   immediately repeats the full route read.
2. **Controller**, before touching DNS, enters `closed` in the still-open
   session. Connect to the **already resolved addresses**, with no fresh
   DNS lookup. Keep TLS verification, SNI and Host as in 5. Run `closed`
   with the correct key while Z5 is present or its removal is uncertain.
   Omit the key only after Z5 is verified absent. A 403 cannot prove
   route removal. Require the known pre-route fallback on both paths
   and no Worker or candidate response on every pin.
   Record status, signature match and absence of Worker for each pin by
   ordinal only. Without proof, keep DNS, stay in **Incident**, escalate
   to the owner and repeat containment checks only.
3. **Only after proof**, **owner** opens DNS › Records › that staging
   AAAA › Edit › Delete › confirm. Refresh and verify absence.
   **Controller** repeats `closed` through retained pins. Treat cached
   answers as live through at least the roughly 300 s planning interval
   in #12 and possibly longer (P6). The route must already be harmless.
4. **Owner** keeps or sets Off, verifies it and drains as in 19.
   **Controller** records UTC, H or the actual staged SHA and Worker id
   on **each** deletion, route read, pinned check and switch read,
   including unsuccessful attempts. End in **Idle** only with proof.
   Never publish an address.

## 7. M-D. The full redeploy

**Controller** and **owner**, Gated, H and bootstrap id unchanged. This is
the CI-equivalent test, separate from 5. Freeze the route. No hand command
can stand in for this dispatch.

1. **Controller** runs `node tools/a3/read.mjs routes` immediately before
   dispatch. Require equality to 5. **Owner** rechecks the deploy scope
   in 1 and runs Dispatch with `sha=H`, `bootstrap=false`. The commands
   from `tools/deploy/deploy.mjs:171–181` are

   ```sh
   node <W> versions upload --config <C> --tag <H> --message <H>
   node <W> versions deploy <uuid>@100% --yes --config <C> --message <H>
   ```

   Require freshness before each, then the full hostname check.
2. **Controller** runs `node tools/a3/read.mjs routes` immediately after
   the attempt, **even on failure**. Compare all pages, route ids, patterns,
   targets and other routing fields in memory. Require identical lists,
   including the same staging route id. Repeat `gate` and check the active
   upload id. **Owner** checks Deployments and the workflow summary.
3. **Controller** repeats 4 for this version and runs
   `node tools/a3/http.mjs contract`. This invokes the full checker in
   Dispatch locally against the checked assets. Require exit 0 and actual
   asset delivery. No `--local` or `--connect`. Save both route comparisons,
   commands, exact permission set, H, old and new ids, mode and exits.
   Complete M-D and M-A here. Complete M-C with both bundle comparisons.

A rejected command, route drift, check failure or different scope fails.
A skipped activation, missing list page, uncertain version or rate-limit
warning is inconclusive (P2, P3, P5–P7, P12–P14). Route or gate uncertainty
invokes **Close**. Otherwise stop in **Held**. Keep Off. A passing route
read alone cannot qualify a failed command.

## 8. M1. Missing page

**Controller**, Gated, full main deployment from 7. Run
`node tools/a3/http.mjs m1`. GET and HEAD `/hosting-probe-missing/`.
Require C7 and C14. Expect 404, the candidate 404 document on GET and
zero body bytes on HEAD, one `Cache-Control: no-store` and one of each
of the seven security fields. Record the raw fields, status and body
checks. A mismatch fails. An incomplete response is inconclusive (P7).
Stop in **Held**. This tests Z1 on a static miss.

## 9. M2. Missing hashed file

**Controller**, Gated, same main version. Run
`node tools/a3/http.mjs m2`. GET and HEAD
`/_astro/hosting-probe-missing.js`. Require C6 and C14 and every M1
assertion. Record the same evidence. Any immutable value, even alongside
`no-store`, fails. An uncertain miss or truncated read is inconclusive
(P7). Stop in **Held**. This checks Z1 against the hashed-file rule.

## 10. Redirects, the whole contract and private files

### M3. Redirect

**Controller**, Gated, same main version. Run
`node tools/a3/http.mjs m3`. GET and HEAD `/privacy` without following.
Require C2 and C14, 307, one `Location: /privacy/`, one
`Cache-Control: no-cache`, all seven once and empty HEAD. Record raw
fields, status and that no hop was followed. A 308 here fails even
though Z2 also matches 308. Unobserved first response is inconclusive
(P7). Stop in **Held**.

### M4. Counts and full contract

**Controller**, Gated, same version. Run both

```sh
node tools/a3/http.mjs contract
node tools/a3/http.mjs m4
```

Require exit 0 and a policy mode from the first. The second keeps the
uncombined field occurrences the checker compares but does not print.
Use `tests/fixtures/hosting-contract.json` and `docs/hosting-checks.md`
as the independent expectations. GET and HEAD every row except C12.
For every normal response require exactly one cache field with the
literal value below, each of the seven security headers exactly once
with its literal value, and C14, one `X-Robots-Tag: noindex`. No cookies
or unexpected Location. HEAD has no bytes after the header block.

| Class | Cases and expected response | Cache-Control |
|---|---|---|
| C1 | Every page directory, 200, candidate title and canonical | `no-cache` |
| C2 | Each non-root page without slash, 307 to its slash path | `no-cache` |
| C3 | `/404.html`, 307 to `/404` | `no-cache` |
| C4 | `/404`, 200, 404 document | `no-cache` |
| C5 | Existing hashed asset, 200, candidate bytes | `public, max-age=31536000, immutable` |
| C6, C7 | Both misses from 8 and 9, 404 and 404 document | `no-store` |
| C8 | One outside `/_astro/` per other week extension present, 200 | `public, max-age=604800` |
| C9 | `/site.webmanifest`, 200, one `application/manifest+json` type | `public, max-age=604800` |
| C10 | `/intro-gate.js` and other unhashed JS and CSS, 200 | `no-cache` |
| C11 | Policy, 200, one `application/json` type, exact GET bytes | `private, no-store` |
| C12 | Policy POST and PUT, 405, one `Allow: GET, HEAD`, empty | `private, no-store` |

Check C11 against the two literal bodies in 12 and 15. Repeat the
checker's forged US, DE and non-US forwarded-address requests. All
successful policy GETs must agree, including if the first was limited.
No policy Age or HIT. Save raw fields by method, path and class, body
checks, mode and totals. Server and compression are observations.

C13 is a policy-path 429 of unknown cause. Require no Location, Set-Cookie
or X-Robots-Tag and empty HEAD. Cache and security counts and values are
exempt. Record observed counts. A contract error is exit 1, even with a
429. Any such error fails. Exit 3 alone, absent coverage or a real 429
makes the run inconclusive even if CI only warned (P7). Stop in **Held**.
Do not roll a version back for rate limiting. Test the exception in 11.

### M8. Hosting files

**Controller**, Gated, same version. Run
`node tools/a3/http.mjs m8`. GET `/_headers` and `/wrangler.jsonc`
directly. Require C7 and C14 on each with the candidate 404 document.
Save status, raw fields and body match only. File content, redirect or
other mismatch fails. Ambiguous identity is inconclusive (P7).
Stop in **Held**.

## 11. Hand deployments and the end of M-B

### Hand deployment

Use this procedure only for the four named fixtures below. **Owner**
reads Gated, H and the last active id. **Controller** checks the empty
run list with the owner and reads routes. Never open bootstrap, dispatch
a fixture SHA, push a fixture or build in a credentialed process.

1. **Owner** runs `node tools/a3/hand.mjs prepare <kind>`. Replace
   `<kind>` with `rate`, `marker`, `absent` or `present` as specified.
   It makes a disposable local branch from H in `scratch/a3/<kind>/`.
   In that checkout it materializes the reviewed fixture inputs and
   a manifest of kind, H, CI identity, input paths and hashes. Check
   `git diff --cached --stat` and `git diff --cached` there. Require only
   the specified input delta and manifest. Keep it public-safe. Create
   the local fixture commit with the repository's branch attribution
   rules. The helper supplies a proposed branch message at
   `scratch/message` in that checkout. **Owner** checks the message and
   author, then runs there. Use the maintainer identity in `AGENTS.md`
   for both author and committer. Require accurate `Assisted-by` and no
   sign-off on a branch commit.

   ```sh
   git commit -F scratch/message
   git rev-parse --verify HEAD
   git status --short
   ```

   Require clean status. Substitute that full commit for **F** below.
   It is the staged commit, distinct from its parent H, even for the
   absence fixture.
2. **Owner** returns to the trusted H checkout. Run
   `node tools/a3/hand.mjs layout <kind> <F>`. Verify parent, clean tree,
   exact patch and manifest. Read inputs from F. Start with the verified
   H assets. For the two X fixtures reconstruct `dist/` by excluding
   `_headers` from that tree. Reassemble with H's
   `tools/build-cloudflare.mjs` from an empty target, first proving a
   no-change round trip against the CI inventory, then applying only the
   committed file additions. Verify every delta, including the new root
   cache rule. Keep inventory outside the candidate.
3. The helper builds a new empty `candidate/` as in
   `tools/deploy/deploy.mjs:30–82,154–169`. Copy only
   `worker/index.mjs`, `src/hosting/headers.mjs` and
   `src/hosting/policy.mjs` at their relative paths. Place the checked
   static tree including `_headers` in `assets/`. Write `wrangler.json`
   from the checked `wrangler.jsonc` with A2's exact allowlist.
   Require equality to `tests/fixtures/staging-wrangler.json`, staging
   name, `./assets`, no routes, build hook, previews, development URL or
   observability. Verify the inventory, protected snapshots and dry bundle.
   Never ship a manifest, source checkout or executable from an artifact.
4. **Owner** runs `node tools/a3/hand.mjs deploy <kind> <F>`. Only this
   command prompts for the same account id and Workers Scripts Edit
   credential as 1. Use the separate trusted pin, fresh empty home,
   `PATH` and `WRANGLER_SEND_METRICS=false`. From the candidate directory
   the helper runs these exact commands with absolute paths

   ```sh
   node <W> versions upload --config <C> --tag <F> --message <F>
   node <W> versions deploy <uuid>@100% --yes --config <C> --message <F>
   ```

   Recheck H, CI identity, F and snapshots before both calls. Use only
   the unique validated upload id for activation. No other upload target.
5. **Controller** repeats the route and active reads and `gate`.
   **Owner** verifies 100% active, tag and message F and repeats the four
   dashboard checks in 2. Invoke **Close** first on a non-empty or
   unverified list (P15). Record parent, fixture SHA, inventory and
   bundle digests, id, commands, times and comparisons. No intervening
   deploy or rule change. Failure or doubt after any upload invokes
   Restore. If gate or route is suspect, Close first. P1, P3, P5, P6,
   P12, P13 and P15 apply.

### Restore

**Owner** and **controller** run this at the end of **each** of 11, 12
and 13, including failure, interruption or inconclusive evidence. Record
the original outcome separately. A successful restore cannot erase it.

1. Read Off and drain competing runs. **Controller** resolves main afresh
   and checks its artifacts as in 0. Require H. If main moved, stop the
   measurement. Restore only a newly checked, reviewed current main,
   recording the change and invalidating the old series.
2. **Controller** reads routes. **Owner** runs a fresh **full Dispatch**
   for that main SHA through `staging-manual`, bootstrap false. Never
   promote the old id by hand. **Controller** reads routes again.
3. **Owner** verifies the new main version, SHA and 100% activation.
   **Controller** repeats `gate`. **Owner** repeats the four dashboard
   checks in 2. Invoke **Close** immediately on a non-empty or
   unverified list (P15). **Controller** runs `node tools/a3/http.mjs contract`
   and `node tools/a3/http.mjs restored`. Require the unmodified policy,
   absent fixture headers, normal OPTIONS 405 and both X paths back to
   404. In 12 run `restored` on both exits. Require unchanged routes.
   Record **restored SHA and version id** and check results in that
   measurement's row.
4. If restoration cannot be proved, **Close**. With ingress already
   removed, keep it closed. A full pipeline activation may then fail
   its hostname check. Record active version separately, mark restoration
   unverified and remain in **Idle** pending a reviewed recovery.
   Never reopen bootstrap to make the job green.

### M-B. Z3 on a 429

**Owner**, Gated, main checked through 10. Use Hand deployment with
`rate`. In that temporary Worker only, on the exact staging host and
policy path, return an empty 429 for OPTIONS carrying
`X-IronAFS-A3-Probe: rate`. Add `X-IronAFS-A3-Rate: 1` to that response.
Do not supply robots. Leave normal OPTIONS and every GET, HEAD, POST,
PUT and country decision alone.

**Controller** runs `node tools/a3/http.mjs rate`. Alternate plain
OPTIONS, marked OPTIONS and GET twice on the same path. Require the
unmarked 405 and normal 200 to carry one noindex each. Require the
marked 429, its marker and C13 absences from 10. This measures the
response transform on an actual edge response. It says nothing about
the cause of a future platform 429.

Save F, id, method, marker presence, raw fields and status for each,
then **Restore**. Wrong robots or a broken control fails. A 429 without
the marker or unknown origin is inconclusive (P7). Stop in **Held** after
Restore only with Z5 verified and the four lists verified empty at that
restore (P15). Otherwise follow **Close** as in Restore. Combine these
observations with 2, 8–10 and the Z4 result in 12 for M-B.

## 12. M5. Policy isolation and Z4

**Owner**, Gated, restored H. Arrange a known US exit and a real non-US
exit of the owner's choice. Confirm each independently of the site
before and after use. Keep only the classifications. Do not simulate
geography with headers. **Controller** on each connection runs
`node tools/a3/http.mjs country US` or
`node tools/a3/http.mjs country non-US` as applicable. These run the
full check of 7 with `--expect-country US` or
`--expect-country non-US`, including the three spoofs. Each helper also
repeats those policy cases with the raw reader to check Age and HIT.
Require exit 0, US `{"mode":"opt-out"}` and non-US `{"mode":"opt-in"}`.

1. **Owner** uses Hand deployment with `marker`. On successful policy
   GET and HEAD on the exact staging origin add only
   `X-IronAFS-A3-Marker`, with a new random UUID for **each response**
   inside the Worker. No request nonce, country, identifier or gate value
   in it. No change to status, cache directives, body, inputs to the
   country test or consent mapping. Both exits use this one F and id.
2. **Owner** opens `ironafs.org` › Caching › Cache Rules › the installed
   Z4 › rule analytics. Use only direct evidence of **actual executions**
   of the exact rule id in the cache settings phase at the verified
   revision, with action cache bypass. Confirm that id and action with
   `rules.mjs inspect` as in 2, then delete the rules credential. Require
   exact, unsampled completed UTC intervals or per-request matches
   joinable in memory to the probe responses. P8 is an explicit
   availability test. If unavailable, stop as inconclusive and Restore.
3. **Controller** isolates the window. No other staging requests.
   Use consecutive whole five-minute UTC buckets, with a quiet bucket
   before and after. In the first test bucket run
   `node tools/a3/http.mjs z4-control` (four GETs to `/privacy/`).
   In the next run `node tools/a3/http.mjs marker US`, then
   `node tools/a3/http.mjs marker non-US` on the corresponding exits,
   and repeat that pair once. Each call sends two GETs and one HEAD
   on fresh connections to the identical policy URL. No query, purge,
   revalidation header, request cache bypass, changing gate or redeploy.
4. **Owner** refreshes the same view every minute until the final bucket
   is complete and unchanged on three reads, up to 30 minutes after its
   end. Require **0, 0, 12, 0** Z4 executions, in order, with exclusive
   attribution, or twelve distinct matching request receipts and none
   for controls. Require bypass to be the final effective cache action.
   **Owner** rechecks phase identity as in item 2. **Controller** compares
   the recorded revision and counts.
   Configuration, simulated matches, cache status and fresh bytes after
   a deploy cannot by themselves prove Z4 ran.
5. Require twelve distinct markers, C11 and C14, the correct exact body
   per GET, zero bytes per HEAD, no `Age` field even with value zero
   and no `CF-Cache-Status: HIT` on **any** policy response. Reject
   evidence of reuse regardless of status spelling. Save H and F with
   their ids, exit classes, spoof outcomes, status and field counts,
   marker uniqueness, bucket boundaries, rule ref, action, revision
   equality and counts. Do not retain raw analytics events.
6. **Owner** and **controller** finish with **Restore** and record the
   restored main SHA and version id. Require the marker gone on both exits.

A wrong mode, repeated marker, cache hit, Age, proven missing bypass or
override fails. Unverified exit, missing marker evidence, sampling,
background traffic, late data or any real 429 is inconclusive (P7, P8).
Stop in **Held** after Restore. Keep Z5 regardless of this result.

## 13. M6. Negative caching

**Owner** and **controller**, Gated, main restored after 12. Define X as
`a3-<H>.txt` using the full main SHA. Require the checked main inventory
to lack both X and `_astro/X`. Use the same exit, hostname and two
literal paths throughout. Keep the client free of local caching. Never
purge, change a query or force a refresh.

1. **Owner** uses Hand deployment with `absent`, an explicit absence
   manifest and unchanged H assets. **Controller** runs
   `node tools/a3/http.mjs absent`. GET `/X` and `/_astro/X` with X
   expanded. Require two 404 documents, C7 and C6, with `no-store`.
2. **Owner** uses Hand deployment with `present`. Its commit adds
   `public/X` and `public/_astro/X`, both with ASCII bytes
   `IronAFS <H>` followed by one LF. Require just these two assets
   and the generated root week-cache rule as the asset delta.
3. **Controller** immediately runs `node tools/a3/http.mjs present`.
   The **first** GET at each of those same URLs must be 200, with
   exactly X's bytes. Require C8 at the root and C5 under `/_astro/`.
   Compare edge location in memory to the miss pair. Record both F/id
   pairs, edge equality, raw fields and expected and observed file hashes.
4. **Owner** and **controller** finish with **Restore** and record its
   main SHA and version id.

Stale 404, other wrong status or different bytes fails. A changed or
unknown edge, missed first GET or ambiguous version is inconclusive
(P6, P7). Stop in **Held** after Restore.

## 14. M7. The cost of misses

**Owner** and **controller**, Gated, restored H and id fixed. Isolate
this test from all other traffic, including checks, approvals, monitoring,
hand uploads, GA and other key holders. Do the gate and contract checks
**before** the quiet interval. Do no probing while waiting for the counts.

**Owner** opens Workers & Pages › `ironafs-site-staging` › Metrics ›
Requests. Read the **Worker invocation request count** for this script
across all outcomes, summed in fixed UTC buckets. Require exact integers,
clear coverage and a way to tell the period is complete. Reject account
usage, zone HTTP requests, combined static delivery totals, rates,
estimates and sampled or rounded data (P9).

**Controller** assigns separate, consecutive five-minute UTC buckets.
Start at the next boundary. Use the middle three minutes of each for
its entire batch. Leave the first and last buckets empty.

| Bucket | Controller command or action | Required invocation count |
|---|---|---|
| 1 | Quiet baseline | 0 |
| 2 | `node tools/a3/browser.mjs misses` | 0 |
| 3 | `node tools/a3/http.mjs misses` | 0 |
| 4 | `node tools/a3/http.mjs ten` | 10 |
| 5 | Quiet tail | 0 |

- Bucket 2 uses **JavaScript disabled** before navigation, no service
  workers, empty cache and an intercept that aborts and flags any policy
  attempt. Navigate ten times per method and path class, each time
  to a new missing page or a new missing `/_astro/` path. Leave GET
  intact. For HEAD override the method at the paused top-level document
  request in the same handler as the key. Require 20 GETs and 20 HEADs,
  navigation fetch metadata, 404, the candidate 404 body for GET and
  empty HEAD. Check the transmitted method and response in memory.
  Abort subresources before the network. Count every transmitted request.
  If actual HEAD cannot be established, stop as inconclusive.
- Bucket 3 sends ten of each combination of page and hashed miss,
  navigation and asset request, GET and HEAD (80 requests). Use unique
  absent paths, no redirects. For navigation send `Accept: text/html`,
  `Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`. For assets use
  `Accept: */*`, `no-cors` and `script` respectively. This includes
  navigation-shaped HEAD in addition to the real browser navigations.
  Require C6 or C7 and C14, including empty wire HEAD. **Zero** policy
  attempts or transmissions in either miss batch.
- Bucket 4 sends **exactly ten** explicit policy GETs. Require ten
  C11 responses with C14. No implicit retries, browser or full checker.
- **Owner** rereads the same five buckets every minute after the last
  closes. Allow up to 30 minutes for reporting. Require data complete
  through the quiet tail, the positive control visible in its own
  period and three consecutive identical complete reads. A blank graph
  or stable partial totals cannot pass. **Controller** checks the version
  again and records H, id, source, UTC bounds, request matrix, zero
  incidental calls, sample times, lag and final counts.

Only the exact series above passes. Attributable invocations for misses
fail. Noise, a missing or different control, an incomplete batch, uncertain
lag, incidental policy call or inability to distinguish zero from no data
is inconclusive (P1, P7, P9). Stop in **Held**. Do not conclude static
misses cost nothing until this passes.

## 15. Real non-US exit

**Owner** chooses a real non-US exit. Confirm its actual egress region
independently before and after the probe, with no location override or
split path. No provider, address or account goes in the instructions or
record. **Controller**, Gated, restored H, runs through that exit

```sh
node tools/a3/http.mjs fresh-pair
node tools/a3/http.mjs country non-US
```

Use two fresh clients, separate connections, no cookies or local cache.
First GET the exact policy URL with the key and no country override.
Then repeat with `CF-IPCountry: US` forged on that request only.
Require two C11 200s, each exactly `{"mode":"opt-in"}`, no Age or HIT,
and C14. Require exit 0 and opt-in from the second command including all
spoofs. Record H, id, independent non-US confirmation, times, modes and
field checks separately. Wrong result fails. Uncertain egress, a
redirect that prevents measurement, a 429 or incomplete data is never
a pass (P7, P8). Stop in **Held** with Z5. Repeat the pair on the
actual version about to be opened in 19.

## 16. Cookie isolation

**Controller**, Gated, same H and id, confirmed non-US connection. Run
`node tools/a3/browser.mjs cookies`. Use the gate from 0. Follow
`tests/e2e/cookie-hosts.spec.mjs` with the real staging policy and a
cookie-writing tag mock. Do not visit production.

1. In a fresh context with no choice or GPC, seed synthetic cookies
   with distinct sentinel values, path `/`. Set a true host-only
   `ironafs_ga` using URL `https://www.ironafs.org/` without Domain.
   Set `ironafs_ga_RZM2LM714L` with Domain `.ironafs.org`. Also seed
   production and legacy Domain cookies on `.www.ironafs.org`,
   `.staging.ironafs.org` and `.ironafs.org`, and host-only staging
   `_ga` and `_ga_RZM2LM714L`. Check scope and values in the **whole
   context jar** and both URL views. Require the parent cookie visible
   on staging and the production host cookie invisible there.
2. Open `/privacy/`. Require the actual opt-in response and no external
   transmission. Check the banner. Open Manage › preferences › details.
   Require `ironafs_nonprod_ga` and `ironafs_nonprod_ga_RZM2LM714L`
   in the dialog. Both staging legacy host cookies must be gone.
3. Choose Allow. Fulfil only the exact tag URL locally. Drive the mock
   from both queued `set` and `config` settings. Require
   `cookie_prefix=ironafs_nonprod`, `cookie_domain=none`, path `/`,
   30 days and no update. Verify both **actual** new cookies host-only
   on staging. Replace their values with sentinels, add host-only
   staging legacy names and `_ga_other`, reload with the saved grant.
   Require only the two exact legacy names cleared at startup, both
   active values and `_ga_other` preserved.
4. Seed host-only staging copies of both production-prefixed names.
   Open footer settings › Decline. Wait for reload and denied status.
   Require all matching staging host-only cookies gone, including
   `_ga_other`, both prefixes and active names. At every checkpoint
   compare the whole jar. The original production host and **all**
   Domain cookies must survive unchanged. Dispose of the context.

Save H, id, counts by scope and checkpoint, settings, disclosure and
survival booleans only. A changed seed, shared write or wrong clearing
fails. Missing seed or unobserved reload is inconclusive (P1, P10).
Stop in **Held**.

## 17. Analytics exclusion

**Owner** verifies the exact active filter in 1, elapsed time at least
36 hours, and the same web stream. Check that no other filter, debug
setting or internal traffic rule explains absence. **Controller**, Gated,
same main version, real non-US exit, opens a **new disposable profile**
with a real visible browser, no saved state, GPC or blockers. Use the
gate from 0 with **no mock**. Run `node tools/a3/browser.mjs analytics`.

1. The helper selects a fresh public test path
   `/a3-view-<random-hex>/` absent from the candidate. **Owner** opens
   Reports › Realtime pages › Last 1 hour. Check that path is absent
   initially. Use the page path table, without a view that hides staging.
   **Controller** continues at the helper's prompt. Load the candidate
   404 page at that path. It uses the shared analytics code. Require
   opt-in, no earlier Google request, then choose Allow.
2. **Prove send first.** On every request and redirect hop allow only
   these exact non-staging origins without the gate header, as in
   `src/hosting/headers.mjs:4`. Allow `https://www.googletagmanager.com`
   for the tag and `https://www.google-analytics.com` or
   `https://region1.google-analytics.com` for collection. Abort all
   other non-staging origins. Require the real tag and a completed
   HTTPS collection request with
   `en=page_view`, `tid` equal to the site's stream and decoded `dl`
   equal to the exact staging origin and test path. Check query and
   POST data in memory. Require a 2xx response and no gate field or key
   on either Google request. A queued command, tag load or attempted
   send alone cannot pass. Record only UTC, test path, event name, stream
   and origin equality, status and header absence. Close the profile.
3. **Owner** checks Reports › Realtime pages › Last 1 hour › page path
   and Views every minute for 30 minutes from the send. Check every
   row. Require a fresh, independent ordinary page view in the same
   stream during the window as a reporting control. Use existing traffic,
   never change production. Record the control as a boolean. Record
   H, id, check times and zero views for the unique test path.

The exact sent event must stay absent throughout. Seeing it fails.
A failed send, quiet or partial report, other suppression, uncertain
delivery or missing control is inconclusive (P1, P10). Stop in **Held**.
Keep the filter. This is bounded evidence. Google describes Realtime as
best effort in its [Realtime pages guide](https://support.google.com/analytics/answer/17154557?hl=en)
(read 2026-12-15).

## 18. Release the automatic gate

**Owner** and **controller**, Gated. Read the complete Record together.
Require a pass for M-A through M-E, M1 through M8, queue acceptance, 15,
16 and 17 and each restoration, with no open failure or inconclusive item.
Check that the parser replay in step 4 passed. Confirm current H,
restored version, unchanged route and scope, Z5, both secrets by name,
bootstrap closed, empty queue and a fresh full contract pass. Repeat
`gate`. Keep Part B blocked.

1. **Owner** sets only `STAGING_DEPLOY=on` by 0. Read On. Release the
   freeze for the next reviewed push to main. Keep Z5. No bootstrap.
2. **Owner** opens Actions › ci › that push. Check success and both
   artifacts. Then Actions › deploy-staging › its `workflow_run`.
   Require `eligible`, attempt 1, `staging`, a full deploy and a
   warning-free check. **Controller** checks the new main identity,
   unchanged route, active id and full contract with the new candidate.
   **Owner** compares the summary and Deployments. Record both run ids,
   new SHA, version and mode. This is the first automatic acceptance
   check. Only its success completes the gated rehearsal. **Owner**
   deletes the read token after the last check.
3. A missing deployment after queue saturation requires Off and the
   drain in 19. **Owner** may use a fresh full Dispatch for the checked
   head after drainage. Recheck the entry criteria of 18 and repeat
   from item 1. Never rerun an automatic deploy. A manual success cannot
   replace this observation.

On failure or uncertainty (P2, P3, P5–P7, P12, P13) return to **Held** or
**Close** for route or gate doubt. If no push has occurred, record pending and
keep B blocked. Do not manufacture a push. The retirement below is a
separate reviewed change. Nothing in 18 makes staging public.

## 19. Retiring Z5

**Owner** and **controller** perform this later, only with the complete
rehearsal record. Require On, Z5 still installed, a current successful
main deployment, the analytics exclusion, no links and both checks in
15 passed. Review the change and have it ready to merge **before**
the pause. **Owner** creates a fresh read token as in 1. **Controller**
repeats the fixture and candidate checks in 0 and starts fresh read
sessions with the owner. If evidence or a control is unavailable, stop
in **Held** only with Z5 verified and the four lists verified empty
at that check (P15). Otherwise invoke **Close**. Leave Z5 in place.
A failed gate check always invokes **Close**.

### Pause and drain

**Owner** freezes new merges, dispatches, reruns and upstream CI starts.
Set `STAGING_DEPLOY=off` and read Off. Record switch UTC. Start the
following watch immediately. When another step calls for the drain,
use this same procedure through the last empty check only.

1. **Owner** opens Actions › deploy-staging › all runs. Clear all filters.
   **Controller** runs `node tools/a3/candidate.mjs watch` read-only.
   In the UI enumerate **all pages and states**, regardless of age.
   Give `watch` the ids of older runs with unfinished work or recent
   reruns. Check the group queue, pending and requested runs, runs
   waiting for `staging-manual` review, running jobs and `eligible`
   jobs started before the switch. Include
   manual runs, partial reruns and completed runs with unfinished jobs.
   Keep a list of every non-complete run or job.
2. **Owner** opens each incomplete run › … › Cancel workflow › confirm.
   Do not approve a waiting deployment. Refresh through terminal state,
   including children and the deployment queue. A cancellation request
   is insufficient. Cancel **on sight** any arrival after the switch,
   even a late `workflow_run` still in `eligible`. Keep watching the UI
   between API polls. The resolver and final in-process freshness check
   do **not** reread `STAGING_DEPLOY`. The drain is the only barrier.
3. **Controller** also lists Actions › ci › all runs in the UI. Include
   older open runs, recent reruns and unmatched completions in `watch`.
   Wait out all upstream jobs. Reconcile every completion pending delivery
   at the switch or observed since, by upstream run and attempt to its
   downstream event. Include failed and PR CI. Resolve any gaps before
   starting the quiet window. **Owner** keeps watching and cancelling.
4. Require a continuous **30-minute minimum** after the latest switch,
   upstream completion, downstream arrival or terminal transition.
   Extend it through any longer known delivery or backlog window.
   Refresh both UI lists at least every minute. Require a bounded
   `watch` scan at the start and final empty check of each drain. Between
   them poll at most once every ten minutes, less often as the remaining
   budget requires. Keep Off and keep watching the UI if a required scan
   must wait for reset. Restart the clock on any activity.
   No platform bound is assumed. A missing delivery, queue incident,
   truncated list, outstanding run, loss of watch or uncertain end
   to the delivery window blocks
   merge (P11). Never infer drainage from a timer alone.
5. **Both** reread Off, the main head and the lists. Before the first
   deploy confirm `no Worker yet` as in 1. Otherwise **controller** runs
   `node tools/a3/read.mjs active` and matches the id to the owner's
   Deployments view. Never certify the drain on a missing read.
   Require no incomplete run, no queued or waiting deployment, no old
   eligible job and no upstream completion unaccounted for. Record switch
   time, scans, counts by state, cancellation ids and final empty times.
   Recheck immediately before merge. Continue the watch through
   retirement, admitting **only** the named new manual smoke run below.

### Change, verify and resume

1. After the drain, **Owner** repeats the four dashboard checks in 2.
   Invoke **Close** immediately on a non-empty or unverified list (P15).
   **Controller** uses `rearm` in 5, then repeats 15 against the
   still-gated active version. **Owner** checks the empty run lists
   again and opens the reviewed retirement PR › checks and
   approvals › Squash and merge ›
   verify the approved message › Confirm. Require the ref
   `ironafs-staging-z5` moved from managed to retired, removal of the
   keyed check and its prerequisite, and the tests under Findings
   against A2. Leave Z1–Z4 unchanged. No rule has yet been removed live.
2. **Owner** waits for successful push CI on the merged head. Cancel
   unexpected deploy runs on sight, including the completion-triggered
   run. **Controller** checks the merged candidate as in 0. Keep the
   edge session open. Repeat the drain. The merged SHA is now H for
   Dispatch. The still-active version must remain at the pre-merge
   SHA and id. Record both identities. Any drift, failed check or
   inconclusive observation stops in **Held** only with Z5 verified and
   the four lists verified empty at that check (P15). Otherwise invoke
   **Close**. Recheck Off.
3. **Owner** uses a fresh one-day rules credential as in 1. From the
   reviewed merged checkout run `node tools/a3/rules.mjs plan`.
   Require just the Z5 retirement. No key input
   to the rules tool for the retired list. **Owner** repeats the four
   dashboard checks in 2 before removal. Invoke **Close** immediately on
   a non-empty or unverified list (P15). **Controller** enters `refresh`,
   then repeats the keyed **fresh pair** from 15 on the still-active
   version. Both must pass immediately before removal. On failure stop
   in **Held** only with Z5 and the four empty lists verified at that
   check. Otherwise invoke **Close**. From the first attempted removal
   any failure or ambiguity invokes **Close**. Treat Z5 as retired only
   after verifying its absence. If removal is uncertain, run `closed`
   with the key. **Owner** runs

   ```sh
   node tools/a3/rules.mjs apply
   node tools/a3/rules.mjs verify
   node tools/a3/rules.mjs inspect
   ```

   Require apply and verify 0, Z5 absent, Z1–Z4 intact and all foreign
   entries preserved. **Owner** repeats the four dashboard checks in 2.
   Invoke **Close** immediately on a non-empty or unverified list (P15).
   Delete the rules credential, even on a stop. **Controller** verifies
   the route unchanged.
4. **Owner**, Off, runs full Dispatch at the merged SHA, bootstrap false.
   Only this approved run is exempt from cancellation. Require the
   keyless staging hostname check to run and pass without a warning.
   **Controller** reads the route before and after, verifies the active
   version, then runs `node tools/a3/http.mjs contract --keyless` and
   `node tools/a3/http.mjs fresh-pair --keyless` through the real
   non-US exit. Require the full contract and both opt-ins. Record
   merged SHA, actual version, checks and empty queue.
5. **Owner**, after smoke only, opens Settings › Environments ›
   `staging-manual` › Environment secrets › `STAGING_GATE_KEY` › Delete
   › confirm. Repeat in `staging`. Verify both names gone, remove the
   vault copy, leave the deploy credential and account variable intact.
   Recheck drainage, set `STAGING_DEPLOY=on` and read On. Require the
   next successful main CI completion to redeploy green as in 18, now
   keyless.
6. If a pre-merge straggler ran after key deletion and failed **only**
   its obsolete keyed check, identify the old workflow SHA, job, time
   and actual active version. Record and ignore that obsolete check.
   Do not recreate the key or rerun the job. Verify the route, current
   deployment and next green CI redeploy. An unexplained activation or
   any other failure invokes **Close**.

**Owner** deletes the read token after the last check.

## Stops

**Owner** enforces the state. **Controller** verifies it independently
where possible. Stop the sequence at the first failure or inconclusive
result, including preconditions. Keep B blocked. Never advance on a
warning, substitute a local test or silently discard an attempt.

- **Idle.** No ingress, Off, no active job. Before setup leave absent
  variables absent and create nothing. After setup close bootstrap,
  drain and leave no route or DNS. Keep verified rules, including Z5,
  even after a partial apply. A Worker may exist without a route.
- **Held.** Off, drained, verified Z5 and route, current version identified.
  Z5 verification requires the four dashboard lists verified empty (P15).
  Restore any hand version by Restore. A failed ordinary check can
  leave the identified main deployment behind Z5. Mark it unchecked.
  No automatic rollback. Recheck the gate if it is in doubt or Close
  immediately if it cannot be trusted.
- **Incident.** Off, no approvals. In 5.2 keep DNS until route absence
  and the keyed fallback are confirmed. **Close** is needed there only
  if a route matches or the site is reachable. From the first route
  attempt follow **Close**. If route
  removal or proof fails, **owner** keeps trying removal and checks zone ›
  Workers Routes for another staging match. Escalate to the account
  owner for edge containment. Leave DNS untouched until Close proves
  isolation. Keep monitoring, never describe unverified containment
  as safe. After retirement, a failure leaves ingress removed, Off.
- If the read token is missing or expired, stop in **Idle** or **Held**
  only with the proof above. Keep Off and continue containment. Never
  defer **Close** or cancellation for re-issue. If proof is missing,
  keep DNS and stay in **Incident**. Resume checks only when **owner**
  issues a fresh token with the same permissions as in 1.
- **Both** end sessions and destroy local sensitive inputs. **Owner**
  deletes every temporary rules credential and, after the last required
  containment and drain reads, the read token. On possible exposure Close
  first, drain, revoke affected credentials at their creation pages
  (entry › … › Delete › confirm), remove affected environment secrets
  and arrange reviewed replacement before reuse. Never record the value.
- A demonstrated M1–M3 or M7 failure stops the move. **Owner** decides
  whether to stay on the current origin or investigate Workers Paid in
  a new design. Other failures also require correction and a fresh run
  from verified state. Repeat all affected measurements and their
  controls. Never reuse an old pass across a changed input without
  showing it unchanged.

## Assumptions

No live GitHub or Cloudflare behaviour is asserted here. The command
sequences come from the checkout. The following are all the unverified
platform expectations, including the proposed UI paths, API surfaces and
timing. Test them at the cited steps. A missing control, inaccessible
view or different meaning stops that step. Never substitute a weaker
signal. The time limits are rehearsal decisions.

| Ref | Assumption to test | If false or unknown |
|---|---|---|
| P1 | Private entry and transport, an isolated trusted runner and pipe-only control protect credentials. Require a decision per hop, wire proof for transmissions and confirmed exit. Silent interception loss can precede detection. Killing cannot recall a sent request. Treat suspected release or unconfirmed containment as exposure. | 0, no real input or probe. Close on exposure. |
| P2 | Repository controls, branch restrictions, review without bypass, variable reads, dispatch inputs, attempt and artifact identities, job summaries, queue syntax and automatic events work as required. | 0, 1, 3, Dispatch, 7, 18. Stay off, drain, require review. |
| P3 | The account credential and exact permissions exist, cover both pinned asset commands and activation, and permit the intended isolated Worker settings. Assume account-wide impact and shared quota. | 1, 3, 7, 11, 14. Stop without expanding permissions or spending down the quota. |
| P4 | The one-day zone scope, entry point response, free-plan capacity, predicates, writes, ordering and read-back work as specified. | 2, 12, 19. Stop before ingress or hold behind Z5. Close on uncertain removal. |
| P5 | The pinned CLI emits both unique lines. Deployment and version metadata identify a single active version and supply its settings for comparison. | 3–4, 7, 11 and every active check, including the drain in 19. No bundle or identity inference from size or time. |
| P6 | Proxied discard DNS, verified TLS, unique route, route persistence, identifiable fallback, edge block attribution and removal work. Cached answers may persist. | 5–7, 11, 13, 18–19. Stop before routing in 5.2. From the first route attempt, Close on uncertainty. Preserve DNS until proof. |
| P7 | Static assets, transforms, caching, robots exception, policy routing and rate-limit responses satisfy the measured contract. | 6–15, 18–19. Stop and restore as applicable. |
| P8 | Independent exits reflect actual egress, country and spoof behaviour hold, and live Z4 execution evidence is available and attributable. | 12, 15, 19. No cache or regional pass by inference. |
| P9 | Exact per-script invocation totals and complete intervals, including zeros, are available within the chosen wait. | 14. No quota conclusion without the control. |
| P10 | The browser exposes cookie scope faithfully. The intended stream, active exclusion, observable collection and a timely independent Realtime control are available. | 1, 16–17. No exclusion by silence. |
| P11 | Complete run, job and event listings, reliable correlation, cancellation and an observable end to late delivery allow a drain. | 19 and every pause. Stay off, no merge or resume on doubt. |
| P12 | The read token in 1 can be issued at the stated scope and expiry. Zone › Workers Routes › Read permits GET of the zone's routes. Account › Workers Scripts › Read permits GET of the staging script's deployments, version metadata with settings and module content. | Stop in 1 for issuance or routes, 3 for the active version, 4 for content and at every affected repeat, including Close and the drain in 19. Never add a permission. |
| P13 | The zone routes endpoint returns the whole list without `result_info` or supplies page numbers, totals and page counts on every page. Both passes use the same form. | Stop in 1 and at every later route read, including 5, 7 and Close. On route uncertainty after a route attempt use Close. Keep DNS until proof. |
| P14 | The script's content endpoint binds the returned module bytes to a version id independently of the deployment reads. | 4, 7. Mark M-C inconclusive. Stop in Idle after bootstrap or Held after redeploy. |
| P15 | The dashboard shows complete zone and account IP Access, Zone Lockdown and User Agent Blocking lists. Empty means no such rule applies to the zone. Only these non-ruleset features can bypass custom rules. | 2 before and after writes and after 3, 5–6, every Gated check, 11 Hand deployment, Restore in 11–13, 19. Stop in Idle before ingress. Close from the first route attempt. Never infer emptiness from a missing view. |

**P15.** If the dashboard states that a feature is unavailable on this
zone's plan, record `not offered on plan` and treat its list as empty.
Require that statement on screen. A missing, failed or ambiguous view
is `unknown`. Stop as above.

## Findings against A2

Line references are to the landed inputs to this design.

- **Key retirement needs a further edit in the retirement PR.**
  `tools/deploy/deploy.mjs:142–146` requires the gate key before any
  deployment. Removing only the checker flag at lines 186–187 would
  leave the next deploy unable to start after deletion. The workflow
  still passes the secret at `.github/workflows/deploy-staging.yml:107–112`.
  In 19 require removal of that wiring, prerequisite and child input,
  alongside moving the ref in `tools/zone-rules.mjs:11–14`. Test a
  secret-free gate path with no key in either process and a real full
  check, then run smoke before deleting the stored copies.
- **Deployment diagnostics are deliberately narrow.**
  `tools/deploy/deploy.mjs:21–27,115–120,172–180,195–197` retains a
  parsed id on success, no raw version line or underlying permission
  error in the summary. The dry run at lines 201–221 reports output
  without publishing the bundle. Use the parser proof, independent
  deployed-content comparison and permission evidence in 3–4. If these
  cannot establish the required result, keep Off pending a reviewed
  change for safe evidence. Never enable raw logging.
- **The rules tool consumes an absent-phase result.**
  `tools/zone-rules.mjs:85–87,217–220` turns that pair into an empty
  phase. A successful plan alone cannot record the observation. Use
  the independent pre-write GET in 2.
- **Off cannot drain admitted work.** `tools/deploy/eligible.sh:5–27`
  reads the automatic switch only on the automatic path.
  `tools/deploy/resolve.mjs:132–155` and
  `tools/deploy/deploy.mjs:105–113,171–180` check candidate freshness
  without reading that switch. The attempt condition at
  `.github/workflows/deploy-staging.yml:62` excludes automatic reruns
  only. Thus the watch in 19 also covers dispatches and manual reruns.
- **Pinned HTTPS needs a separate probe.** `tools/check-live.mjs:66–75`
  refuses HTTPS with `--connect`. Keep that guard. Use the dedicated
  TLS connection in 5 and Close. Lines 146–174 check raw occurrences
  without exporting raw values. Use the separate evidence reader in 10.

## Tests for the later helper PR

These files are specifications only. Use the repository pins and built-in
modules. Keep live execution explicit and outside CI. In
`tests/build/a3-*.test.mjs` reproduce each failure first. Use isolated
temporary trees, synthetic credentials, fake APIs and commands, and
loopback-only network fixtures. For each item test success and break
each condition alone. Run the tests in `npm test`. Provision pinned
Chromium for the browser fixture in its CI slice. Give new files SPDX
coverage.

- **`tools/a3/private.mjs`**, shared input, subprocess and evidence
  handling. `tests/build/a3-private.test.mjs` drives no-echo prompts,
  malformed input before network access, cancellation, timeouts and
  exceptions. Inspect fake child arguments, environments, origins and
  disposal. Reflect synthetic current and old secrets in headers, bodies,
  redirects, rule text, malformed ids, CLI output and errors. Fail for
  any secret in output, exception, file, report, process arguments or
  secondary request. Assert no debugging, recording or session residue.
- **`tools/a3/candidate.mjs`**, `head`, `check`, `dry`, `replay` and
  `watch`.
  `tests/build/a3-candidate.test.mjs` drives the same read-only public
  repository lookups and selection as `tools/deploy/resolve.mjs`.
  Use public GETs without a credential, reject redirects and incomplete
  pagination. Check both ZIPs by artifact identity and available digest
  before `tools/deploy/unpack.py`, then `verifyInventory` and `snapshot`
  from `tools/deploy/files.mjs`. Test wrong SHA, pair, digest, partial
  rerun, unsafe ZIP, modified protected input and mismatched assets.
  Assert the exact guarded dry command, staging golden and byte manifest.
  Replay both version lines using a fake Wrangler in the
  `tests/build/deploy-run.test.mjs` layout. Check the actual summary
  ids, activation argument and bootstrap skip. Break labels, spacing,
  multiplicity and UUID format. No live upload or credential.
  For `watch`, page through `ci.yml` and `deploy-staging.yml` runs
  created since 30 minutes before Off was confirmed for this drain.
  Include older runs by id from the UI if they have unfinished work,
  a rerun in that window or an unmatched completion. Read jobs
  only for open attempts and attempts active or completed in that
  window. Keep unresolved jobs in scope until terminal. Reuse verified
  terminal results only for the same unchanged attempt.
  Use conditional GETs with each page's ETag in `If-None-Match`.
  Budget every request, including a possible 304, against the reported
  remaining allowance and reset time. Reserve a final scan before
  scheduling another poll. Never certify a partial scan.
  Compare with the owner's event and queue views. Test two drains
  sharing a budget, long completed history, old reruns, ETag reuse,
  budget exhaustion and reset, page shifts, throttling,
  missing correlations, stale eligible, waiting and queued jobs,
  cancellation still in progress, late arrivals and quiet-window reset.
  It never cancels or approves.
- **`tools/a3/read.mjs`**, `session`, `routes`, `active` and `bundle`.
  `tests/build/a3-read.test.mjs` drives the token transport against a
  fake Cloudflare API. For each of the three reads supply a synthetic
  token at the no-echo prompt. Require every request to be a GET to
  `https://api.cloudflare.com` with exactly one
  `Authorization: Bearer <token>` header. Reject redirects and any other
  origin. Assert no token in output even when errors reflect it. Test
  missing and expired tokens and denial at each endpoint. Require no
  Wrangler call or fallback to the deploy token.
  Start both passes at `/client/v4/zones/<zone>/workers/routes` without
  a query. Test the documented reply without `result_info` and a
  paginated list with `?page=N` only from page 2. Reject partial paging
  data and a switch between forms within or between passes. Test
  truncation, skipped and repeated pages and changing totals or page
  counts. In both forms test duplicate ids and changes to routing
  fields at unchanged counts. Reject a torn read without replacing the
  baseline. Test route id replacement, wildcard and target change.
  For the fixed staging script under
  `/client/v4/accounts/<account>/workers/scripts/ironafs-site-staging`
  read `/deployments`, `/versions/<id>` and, for `bundle`, `/content`.
  Test split traffic, active change during read, wrong entry, missing
  module, same-sized byte change and failed content lookup. Reject a
  wrong or unbound content version even with identical active reads.
  For both local sessions test owner-only local IPC, no listener on
  the network, no credential in a message, lost baseline, clean exit
  and interruption. Keep API calls inside the short-lived clients.
- **`tools/a3/rules.mjs`**, `session`, `inspect` and the three wrapped verbs.
  `tests/build/a3-rules.test.mjs` extends the cases in
  `tests/fixtures/rulesets-api.mjs`. Check read-only phase discovery,
  exact 404 pair, all-present inconclusive, errors sharing plan exit 1,
  exact child inputs, ordering, foreign drift, rendered equality,
  partial writes, redaction and no gate input after retirement.
- **`tools/a3/edge.mjs`**, interactive `pin`, `refresh`, `rearm`, `gate`,
  `closed` and `finish`. `tests/build/a3-edge.test.mjs` changes DNS after pinning
  between two TLS fixtures. Assert the original address, staging SNI,
  certificate and Host, all three gate cases and both paths. For `pin`
  require a keyed 5xx fallback and distinct 403s for missing and wrong
  keys on every address. Fail each negative separately by returning
  the fallback on one path at one address. Reject
  equivalent wrong keys, redirects, generic blocks, no connection,
  certificate errors, a remaining Worker on one address and lost pins.
  Test rearming against a prior fallback, retaining old and new pins
  on refresh, no DNS lookup on `closed` and disposal on finish.
- **`tools/a3/http.mjs`**, full checker launcher and raw HTTP/1.1
  observations in 7–15 and 19. `tests/build/a3-http.test.mjs` checks
  URL-first arguments, the named key environment, keyless mode only on
  explicit request, exact candidate and country, no redirect following,
  spoof classes, wire HEAD through close, duplicate fields, wrong page,
  429 alone and with errors, each C1–C14 case, both M8 paths and body
  identity. Test the marked OPTIONS control, same-URL repeated UUIDs,
  Age zero, HIT, X bytes, restored absence, exact miss matrix, no
  policy in misses, ten calls without retry and fresh non-US pair.
- **`tools/a3/hand.mjs`**, prepare, layout and deploy.
  `tests/build/a3-hand.test.mjs` verifies four separate fixture commits
  in a disposable repository, H parent, reproducible manifests, golden
  config and same layout as the A2 handoff. Mutate each file and
  allowlist field, introduce an extra asset, stale head, switched commit,
  symlink, stale CI identity or changed snapshot. Expect no upload or,
  after upload, no activation. Assert the explicit pin, arguments,
  environment split and validated version. Check unchanged country
  branches including missing country under every fixture, exact rate
  scope, per-response marker variation, both X deltas and clean main
  restore. Use fake activations only. Replay both observed trimmed
  version forms through the A2 parser fixture tests before enabling.
- **`tools/a3/browser.mjs`** and **`tests/fixtures/a3-redirect.mjs`**.
  `tests/build/a3-browser.test.mjs` runs the real browser gate fixture
  of 0. Test same-origin and cross-origin redirect chains, subresources,
  workers, lookalike hosts, alternate ports, header case, failed
  interception, second server never reached and an attempted header
  carry-over. Assert request-specific decisions and recording off.
  With synthetic sites test JS-disabled misses, both navigation methods
  as received by the server, wrong method after interception, incidental policy
  attempts, settings-driven cookie writes and both seeded scopes,
  startup, reload, denial and dialog. Use fake tag and collection
  servers for analytics tests. Break the stream, event, location,
  transport completion and send status separately. Never send a CI
  event to the property. Preserve both redirect receipts. Test held
  default icons on worker refusal and abort, forced early detach, delayed
  and lost keepalive refusals, verified process death and the containment
  diagnostic. Exercise both UI modes with local doubles, including a tag
  that flushes on pagehide. Confirm forty M7 navigations and no other
  transmissions. Reject missing or contradictory cancellation evidence.

## Record

**Controller** prepares `docs/hosting-a3-results.md` in a separate
reviewed results PR, with the same SPDX header and a GPL path entry.
Append subsequent attempts, the automatic check and retirement there.
**Owner** checks the public fields before approval. Keep failed and
inconclusive rows. Do not commit a transcript or private working files.

Use one row per observation, including controls, switches, closure and
each restore. Repeat the actual full staged SHA and version id on each.
For a transition record both sides. Before a first activation use
`no Worker yet` only on preparation or failure rows. An unknown id
cannot support a pass. Record the assigned run and reconcile against
Deployments on any failed upload.

```text
Rehearsal date (UTC) / reviewed design and helper revisions / plan
Step and case / role / start and end UTC / pass, fail or inconclusive
STAGING_DEPLOY and STAGING_BOOTSTRAP before and after / gate state
Main SHA / staged SHA / Worker version id / active percentage
CI run and attempt / asset and inventory artifact ids / deploy run and attempt
Scope names / bootstrap / mode / command kind / exit / warnings
Inventory and module SHA-256 / dry comparison / validated version line
Rule refs, order, counts, status and numeric code / unchanged foreign rules
Counts for zone and account IP Access, Zone Lockdown and User Agent Blocking
Dashboard list statuses / rule removal decision and reason
Route pattern and target / delta and identity equality / pin count and checks
Method, public test path, class, status / raw fields below / body check
Exit class / spoof kind / mode / marker distinct count / effective Z4 action
Counter source, UTC buckets, counts, lag, completeness and controls
Cookie scope counts and survival / sent event check / Realtime interval and control
Failure reason category / containment action and UTC / resulting state
Restored main SHA / restored Worker version id / route and check outcomes
Drain scans, cancellations, empty times / smoke / next automatic result
Owner decision / outstanding blockers
```

For M1–M8 retain **raw response field occurrences** in wire order for
each distinct response shape. Map identical samples to the same block
with count and case ids. Preserve field names, separate lines, literal
public contract values and zero counts for absences. Compare before
redaction. Use a fixed allowlist of contract values, public locations,
safe cache states and status codes. Replace any other value with a
withheld marker and record the mismatch and count. Withhold unknown
names too. Never dump a whole response. Retain no request headers,
Set-Cookie values, account or zone ids, keys, tokens, signed URLs,
addresses, exit provider, personal identifiers or private paths.
Record only validated public ids, equality and counts for sensitive
comparisons. **Both** close the edge session with `finish` after
handover or confirmed closure and clear the remaining temporary data.
