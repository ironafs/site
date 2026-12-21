<!-- SPDX-FileCopyrightText: 2026 Adrian Ana <adrian@adrianana.com> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Security policy

Cloudflare Workers Static Assets serves the IronAFS website. The site has
no accounts and a strict Content Security Policy. The bare name redirects
to `www.ironafs.org` over HTTPS.

On www.ironafs.org, Google Analytics follows a regional default.
Staging uses the same policy and consent controls and never loads
Google's tag.

- Cloudflare receives the visitor's IP address. When there is no saved choice
  and Global Privacy Control is off, Cloudflare estimates the visitor's
  country from that address. The Worker answers only whether analytics is on
  by default. The Worker sets no cookies and keeps no routine access log.
- For visits from the US, analytics is on by default, with a notice and a
  one-click opt-out.
- Everywhere else, and whenever the check fails, analytics stays off until
  the visitor allows it.
- Once analytics is on, Google receives the visitor's IP address, the pages
  they view and cookie identifiers. The full details are at
  https://www.ironafs.org/privacy.
- Global Privacy Control and an opt-out always turn analytics off.

A security flaw could let someone run their code in a visitor's browser, or
send visitors to a site that is not IronAFS.

Staging and production have separate Cloudflare deployment credentials
in protected GitHub environments. Each token can deploy, replace or delete
any Worker on the Cloudflare account. Only the approved deploy step gets
its environment's credentials. The owner dispatches and personally approves
each deploy of the head of `main`.

## Reporting a vulnerability

Report it privately, never in a public issue. Either:

- email adrian@adrianana.com, with "ironafs.org security" in the subject, or
- use the **Report a vulnerability** button on the repository's Security tab.

Say what you found, how to reproduce it, and which page, browser or commit
is affected. You will get a reply within 7 days. Fixes are made in private.
They are disclosed once the fixed site is live, with credit to you unless
you prefer otherwise.

The site is built with AI models (see [AI.md](AI.md)). Until a
vulnerability is disclosed, its details go only to the Anthropic (Claude)
and OpenAI (GPT) models, and the fix is prepared in private. The other
models see it once it is public. IronAFS's workflow does the same
("Embargoed security fixes").

## Supported versions

The live site and `main`. There are no releases.

## Scope

In scope are this repository's code, its build and CI, and the pages and
response headers served at ironafs.org.

A vulnerability in IronAFS itself belongs in
[IronAFS's security policy](https://github.com/ironafs/ironafs/blob/main/SECURITY.md).
A vulnerability in a dependency, such as Astro or three.js, belongs with that
project. Please tell us too if it affects the site.
