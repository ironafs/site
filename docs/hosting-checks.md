<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Hosting checks and candidate handoff

## Response assertions

The checker asserts status and raw occurrence counts and values for the
contract headers. These are Location, Cache-Control, the seven security
headers, X-Robots-Tag, the specified Content-Type on the manifest and
successful policy response, and Allow on a policy 405. Set-Cookie must
always be absent. Server and compression are observations. A GET page
must include the candidate's title and canonical link, using the candidate
404 title for the 404 document. HEAD must have zero body bytes on the wire.

With local mode, C2, C3, C6 and C7 may have zero or one Cache-Control
field with any value. They may have zero or one of each security field,
with the contract value required whenever present. The checker reports
these observations for each response and checks the status, Location,
Set-Cookie and body as in full mode. Local mode skips the staging
X-Robots-Tag requirement. Without staging mode, X-Robots-Tag must
still be absent.

A policy-path 429 is rate limiting of unknown cause. On every such
response Location, Set-Cookie and X-Robots-Tag must be absent, and HEAD
must have an empty body. Cache-Control and the seven security fields are
exempt in both modes, including their counts. Content-Type, Allow and
non-HEAD bodies are unspecified. Every successful policy GET must
independently pass the body and country checks and agree with other
successful policy GETs, including the spoof probes. If the baseline is
rate limited, the first successful probe supplies the comparison body.
When fewer than two probes succeed, there is no pair to compare. A
contract failure exits 1 even if a request was rate limited. Rate
limiting alone exits 3.

## Cookie migration

On non-production hosts, matching host-only legacy cookies can be removed
at startup. The disabled state also removes matching host-only cookies
with either prefix and any host-only _ga_* cookies. All old Domain
cookies are retained on non-production hosts, including cookies scoped to
that exact host or to a registrable domain. This preserves the host-only
clearing rule and protects cookies shared with other hosts. Production
clears in order at host-only, Domain=www.ironafs.org, and Domain=ironafs.org.

## Checked inputs

The candidate identity is the full SHA of the checkout that passed CI.
The candidate consists of the assets from that checkout's
dist-cloudflare/ build and these files from that same checked SHA:

- wrangler.jsonc
- worker/index.mjs
- src/hosting/headers.mjs
- src/hosting/policy.mjs

The local harness stages these inputs together and checks them as one
candidate. It supplies empty request metadata in Miniflare's temporary cache
to exercise the unknown-country default without the emulator's US fallback.
The deploy pipeline takes two artifacts from the successful
run for the checked SHA and CI attempt. `dist-cloudflare-<sha>-<attempt>`
unpacks as `candidate/assets/`, and `inventory-<sha>-<attempt>` supplies
`inventory/inventory.json` with the paths, sizes and SHA-256 hashes. A
partial CI rerun needs a full rerun if the current attempt did not produce
both artifacts.

The deploy job uses the workflow's own checkout at `trusted/` for tooling
and the pinned Wrangler install. It takes the Worker, its imports and the
base configuration from a checkout of that exact SHA at `candidate-src/`.
It places the Worker and its imports under `candidate/` with their
original paths and generates `candidate/wrangler.json` beside them. The
asset directory contains only public site files and the static header
rules.

The owner configures both deploy environments for `main` with
administrator bypass disabled and sets the required owner review on
`staging-manual`. The owner uses the pre-approval job summary to check the
manual candidate's SHA, CI run, attempt and artifact IDs. The
`STAGING_BOOTSTRAP` setting is `open` for the first deploy and closed
afterwards.

The deploy queue retains pending jobs up to GitHub's queue limit. If the
queue fills and the current head has not deployed, the owner can dispatch
the current checked SHA after the queue has drained, or a later successful
push to `main` can deploy its checked candidate.
