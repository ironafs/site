<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Hosting checks

## Response assertions

The checker asserts status and raw occurrence counts and values for the
contract headers. These are Location, Cache-Control, the seven security
headers, X-Robots-Tag, the specified Content-Type on the manifest and
successful policy response, and Allow on a policy 405. Set-Cookie must
always be absent. Server is an observation, and so is compression, except
that a browser-shaped identity probe must have no Content-Encoding (below). A GET page
must include the candidate's title and canonical link, using the candidate
404 title for the 404 document. HEAD must have zero body bytes on the wire.

A browser-shaped GET of every page, of `/404` and of a missing page sends
the contract's browser Accept and User-Agent, and its body must equal the
candidate's file byte for byte. These identity probes must have no
Content-Encoding. One more of `/` sends `Accept-Encoding: gzip`: it accepts
no encoding or exactly gzip, compares the decoded body the same way, and
logs only the token `gzip`, `none` or `other`. The browser-shaped probes
run in local mode too.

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

The deploy job adds `--wait SECONDS` to wait until staging serves the
candidate before the contract check. If the wait times out, the checker
exits 4 and runs no contract check. Manual and local runs need no wait.

## Cookie migration

On non-production hosts, matching host-only legacy cookies can be removed
at startup. The disabled state also removes matching host-only cookies
with either prefix and any host-only _ga_* cookies. All old Domain
cookies are retained on non-production hosts, including cookies scoped to
that exact host or to a registrable domain. This preserves the host-only
clearing rule and protects cookies shared with other hosts. Production
clears in order at host-only, Domain=www.ironafs.org, and Domain=ironafs.org.

## Local Worker harness

The local harness stages the Worker, its imports, `wrangler.jsonc` and
`dist-cloudflare/` together. It supplies empty request metadata in
Miniflare's temporary cache to exercise the unknown-country default
without the emulator's US fallback.
