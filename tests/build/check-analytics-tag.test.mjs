import test from 'node:test';
import assert from 'node:assert/strict';
import { checkHits, checkRefusal, classifyPostCutoff, heldEventFailure, matchPostDataFlags, readHit } from '../../tools/check-analytics-tag.mjs';
import { measurementId } from '../../src/data/analytics.ts';
import { collectors } from '../fixtures/analytics.mjs';

const origin = 'https://www.ironafs.org';
const privacy = { address: origin + '/privacy/', referrer: '' };
const trademarks = { address: origin + '/trademarks/', referrer: origin + '/' };
const pages = [privacy, trademarks];
const outbound = 'https://example.org/out?x=1';
const download = origin + '/files/analytics-probe.pdf?x=1';
const marker = 'probe-secret-value';

for (const type of ['image', 'script']) {
  test(`post-cutoff ${type} is an attempt only with a matching unrouted CSP failure`, () => {
    const url = collectors[0] + '/g/collect?en=scroll';
    const request = { type, url, method: 'GET' };
    const cdp = { type: type === 'image' ? 'Image' : 'Script', url, method: 'GET', blockedReason: 'csp' };
    assert.equal(classifyPostCutoff(request, cdp, false), 'attempt');
    assert.equal(classifyPostCutoff(request, cdp, true), 'failure');
    assert.equal(classifyPostCutoff(request, { ...cdp, blockedReason: 'inspector' }, false), 'failure');
    assert.equal(classifyPostCutoff(request, { ...cdp, blockedReason: undefined }, false), 'failure');
    assert.equal(classifyPostCutoff(request, { ...cdp, preflight: true }, false), 'failure');
    assert.equal(classifyPostCutoff(request, { ...cdp, url: url.replace('scroll', 'page_view') }, false), 'failure');
    assert.equal(classifyPostCutoff(request, undefined, false), 'failure');
    assert.equal(classifyPostCutoff(undefined, cdp, false), 'failure');
    assert.equal(classifyPostCutoff({ ...request, method: 'OPTIONS' }, { ...cdp, method: 'OPTIONS' }, false), 'failure');
  });
}

test('held scroll must appear in an old-document off-phase attempt, in the query or a batch row', () => {
  const document = 'old-document';
  const dt = 'withdrawal-old-page';
  const query = collect({ dl: privacy.address, dt, en: 'scroll', 'epn.percent_scrolled': '90' });
  const batch = collect({ dl: privacy.address, dt }, [
    { en: 'scroll', 'epn.percent_scrolled': '90' },
    { en: 'page_view', dl: trademarks.address },
  ]);
  for (const hit of [query, batch]) {
    const attempt = { ...hit, document, phase: 'off' };
    assert.equal(heldEventFailure([attempt], document, privacy.address), null);
    assert.match(heldEventFailure([{ ...attempt, phase: 'before' }], document, privacy.address), /^INCONCLUSIVE/);
    assert.match(heldEventFailure([{ ...attempt, document: 'fresh' }], document, privacy.address), /^INCONCLUSIVE/);
    assert.match(heldEventFailure([attempt], document, trademarks.address), /^INCONCLUSIVE/);
  }
  const old = { ...query, document, phase: 'off' };
  const copy = { ...old, url: old.url.replace(collectors[0], 'https://www.google.com') };
  const untitled = { ...old, url: old.url.replace('&dt=' + dt, '') };
  for (const attempt of [copy, untitled]) assert.match(heldEventFailure([attempt], document, privacy.address), /^INCONCLUSIVE/);
  const view = { ...collect({ dl: privacy.address, dt, en: 'page_view' }), document, phase: 'off' };
  assert.match(heldEventFailure([view], document, privacy.address), /^INCONCLUSIVE/);
  assert.match(heldEventFailure([], document, privacy.address), /^INCONCLUSIVE/);
});

function collect(params, rows = []) {
  const query = new URLSearchParams(params);
  query.append('tid', measurementId);
  return {
    url: collectors[0] + '/g/collect?' + query,
    method: rows.length ? 'POST' : 'GET',
    body: rows.map(row => new URLSearchParams(row).toString()).join('\n'),
    collect: true,
  };
}

const fields = page => ({ dl: page.address, ...(page.referrer && { dr: page.referrer }) });
const clean = pages.flatMap(page => [
  collect({ ...fields(page), en: 'page_view' }),
  collect(fields(page), [
    { en: 'scroll' },
    { en: 'click', 'ep.link_url': outbound },
    { en: 'file_download', 'ep.link_url': download },
  ]),
]);
const check = hits => checkHits(hits, pages, [marker]);

test('clean query events and batched rows pass for both pages', () => {
  const result = check(clean);
  assert.deepEqual(result.failures, []);
  assert.equal(result.unattributed, 0);
  for (const counts of result.counts.values()) {
    assert.deepEqual(counts, { page_view: 1, scroll: 1, click: 1, file_download: 1 });
  }
  const mixed = collect({ dl: privacy.address, en: 'page_view' }, [{ en: 'scroll' }]);
  assert.deepEqual(readHit(mixed).events.map(event => event.name), ['page_view', 'scroll']);
});

test('eight clean GET hits with null bodies pass', () => {
  const hits = pages.flatMap(page => [
    { en: 'page_view' },
    { en: 'scroll' },
    { en: 'click', 'ep.link_url': outbound },
    { en: 'file_download', 'ep.link_url': download },
  ].map(event => ({ ...collect({ ...fields(page), ...event }), body: null })));
  assert.deepEqual(check(hits).failures, []);
});

test('a GET with a non-empty body is malformed', () => {
  const hit = { ...collect({ ...fields(privacy), en: 'scroll' }), body: 'en=scroll' };
  assert.deepEqual(check([...clean, hit]).failures, ['UNRECOGNIZED_PAYLOAD request 5']);
});

test('a leaking first view reports unclean fields and the duplicate view', () => {
  const first = collect({ dl: privacy.address + '?utm_source=' + marker, en: 'page_view' });
  const result = check([first, ...clean]);
  assert.deepEqual(result.failures, [
    'UNCLEAN_PAGE_FIELDS request 1 contains a marker',
    'UNCLEAN_PAGE_FIELDS request 1 has a page field mismatch',
    'PAGE_VIEW_COUNT /privacy/ has 2 views, expected 1',
  ]);
  const encoded = '%2570%2572%256f%2562%2565-secret-value';
  assert.deepEqual(check([...clean, {
    url: 'https://www.googletagmanager.com/gtag/js',
    method: 'GET',
    headers: { 'x-synthetic': encoded },
  }]).failures, ['UNCLEAN_PAGE_FIELDS request 5 contains a marker']);
});

test('a batched row inherits absent fields and every explicit override is checked', () => {
  const batch = collect(fields(trademarks), [
    { en: 'scroll' },
    [['en', 'click'], ['ep.link_url', outbound], ['dl', trademarks.address], ['dl', privacy.address]],
    { en: 'file_download', 'ep.link_url': download },
  ]);
  const result = check([...clean.slice(0, -1), batch]);
  assert.deepEqual(result.failures, [
    'UNCLEAN_PAGE_FIELDS request 4 has a page field mismatch',
    'UNCLEAN_PAGE_FIELDS request 4 has an unattributed event',
    'MISSING_EVENT /trademarks/ has no matching click',
  ]);
  assert.equal(result.unattributed, 1);
  assert.equal(result.counts.get(trademarks.address).scroll, 1);
  assert.equal(result.counts.get(trademarks.address).file_download, 1);
  const badReferrer = collect(fields(trademarks), [
    [['en', 'scroll'], ['dr', trademarks.referrer], ['dr', '']],
  ]);
  assert.deepEqual(check([...clean, badReferrer]).failures, ['UNCLEAN_PAGE_FIELDS request 5 has a page field mismatch']);
  assert.deepEqual(check([...clean, collect({ dl: trademarks.address, en: 'scroll' })]).failures,
    ['UNCLEAN_PAGE_FIELDS request 5 is missing a page referrer']);
});

test('a marker confined to a batch row body fails', () => {
  const batch = collect(fields(privacy), [{ en: 'scroll', 'ep.value': marker }]);
  assert.deepEqual(check([...clean, batch]).failures, ['UNCLEAN_PAGE_FIELDS request 5 contains a marker']);
});

test('a batch row without en fails even if every required event arrived', () => {
  const batch = collect(fields(privacy), [{ en: 'scroll' }, { 'ep.value': 'ordinary' }]);
  assert.deepEqual(check([...clean, batch]).failures, ['UNRECOGNIZED_PAYLOAD request 5']);
});

test('a batch row with two en values fails', () => {
  const batch = collect(fields(privacy), [[['en', 'scroll'], ['en', 'scroll']]]);
  assert.deepEqual(check([...clean, batch]).failures, ['UNRECOGNIZED_PAYLOAD request 5']);
});

test('a collection hit with a method other than GET or POST fails', () => {
  const hit = { ...collect({ ...fields(privacy), en: 'scroll' }), method: 'PUT' };
  assert.deepEqual(check([...clean, hit]).failures, ['UNRECOGNIZED_PAYLOAD request 5']);
});

test('a malformed percent escape in an otherwise valid row fails', () => {
  const batch = collect(fields(privacy), [{ en: 'scroll' }]);
  batch.body += '&ep.value=%ZZ';
  assert.deepEqual(check([...clean, batch]).failures, ['UNRECOGNIZED_PAYLOAD request 5']);
});

test('a valid row override cannot rescue conflicting shared page addresses', () => {
  const batch = collect([['dl', privacy.address], ['dl', trademarks.address]], [
    { en: 'scroll', dl: privacy.address },
  ]);
  const result = check([...clean, batch]);
  assert.equal(result.unattributed, 1);
  assert.deepEqual(result.failures, [
    'UNCLEAN_PAGE_FIELDS request 5 has a page field mismatch',
    'UNCLEAN_PAGE_FIELDS request 5 has an unattributed event',
  ]);
});

test('a download for the wrong URL cannot satisfy file_download', () => {
  const batch = collect(fields(privacy), [
    { en: 'scroll' },
    { en: 'click', 'ep.link_url': outbound },
    { en: 'file_download', 'ep.link_url': download.replace('x=1', 'x=2') },
  ]);
  assert.deepEqual(check([clean[0], batch, ...clean.slice(2)]).failures,
    ['MISSING_EVENT /privacy/ has no matching file_download']);
});

test('the query must carry exactly one tid for the configured stream', () => {
  for (const ids of [[], ['G-OTHER'], [measurementId, measurementId]]) {
    const hit = collect(fields(privacy), [{ en: 'scroll', tid: measurementId }]);
    const url = new URL(hit.url);
    url.searchParams.delete('tid');
    for (const id of ids) url.searchParams.append('tid', id);
    hit.url = url.href;
    assert.deepEqual(check([...clean, hit]).failures, ['UNRECOGNIZED_PAYLOAD request 5']);
  }
});

test('a null collection POST body fails when CDP or Content-Length reports a body', () => {
  const hit = { ...collect({ ...fields(privacy), en: 'scroll' }), method: 'POST', body: null };
  assert.deepEqual(check([...clean, { ...hit, headers: { 'content-length': '0' } }]).failures, []);
  for (const metadata of [{ hasPostData: true }, { headers: { 'content-length': '32' } }]) {
    assert.deepEqual(check([...clean, { ...hit, ...metadata }]).failures, ['UNRECOGNIZED_PAYLOAD request 5']);
  }
});

test('an empty POST body is malformed when CDP reports a body', () => {
  const hit = { ...collect({ ...fields(privacy), en: 'scroll' }), method: 'POST', hasPostData: true };
  assert.deepEqual(check([...clean, hit]).failures, ['UNRECOGNIZED_PAYLOAD request 5']);
});

test('a bodyless POST accepts only an absent or all-zero Content-Length', () => {
  const hit = { ...collect({ ...fields(privacy), en: 'scroll' }), method: 'POST', body: null };
  assert.deepEqual(check([...clean, hit]).failures, []);
  for (const length of ['0', '000']) {
    assert.deepEqual(check([...clean, { ...hit, headers: { 'content-length': length } }]).failures, []);
  }
  for (const length of ['', '0e0', '-1', 'invalid']) {
    assert.deepEqual(check([...clean, { ...hit, headers: { 'content-length': length } }]).failures,
      ['UNRECOGNIZED_PAYLOAD request 5'], JSON.stringify(length));
  }
});

test('a collection POST with no queued CDP flag reports a capture mismatch', () => {
  const hit = { ...collect({ ...fields(privacy), en: 'scroll' }), method: 'POST', body: null };
  const mismatch = 'REQUEST_CAPTURE_MISMATCH ' + collectors[0] + '/g/collect';
  assert.deepEqual(matchPostDataFlags([hit], []), [mismatch]);
  assert.deepEqual(matchPostDataFlags([{ ...hit }, { ...hit }], [{ url: hit.url, hasPostData: false }]), [mismatch]);
  const differentQuery = collect({ ...fields(privacy), en: 'page_view' }).url;
  assert.deepEqual(matchPostDataFlags([hit], [{ url: differentQuery, hasPostData: false }]), [mismatch, mismatch]);
});

test('a leftover CDP flag reports a capture mismatch', () => {
  const hit = { ...collect({ ...fields(privacy), en: 'scroll' }), method: 'POST', body: null };
  const records = [{ url: hit.url, hasPostData: false }, { url: hit.url, hasPostData: true }];
  assert.deepEqual(matchPostDataFlags([hit], records), ['REQUEST_CAPTURE_MISMATCH ' + collectors[0] + '/g/collect']);
});

test('POST flags match in order across fragments and an omitted CDP flag value means no body', () => {
  const hit = { ...collect({ ...fields(privacy), en: 'scroll' }), method: 'POST', body: null };
  const hits = [
    { ...hit, url: hit.url + '#playwright-first' },
    { ...hit, url: hit.url + '#playwright-second', body: 'en=scroll' },
  ];
  const records = [{ url: hit.url + '#cdp-first' }, { url: hit.url + '#cdp-second', hasPostData: true }];
  assert.deepEqual(matchPostDataFlags(hits, records), []);
  assert.deepEqual(hits.map(post => post.hasPostData), [false, true]);
  assert.deepEqual(check([...clean, ...hits]).failures, []);
});

test('plain markers match without case', () => {
  const hit = collect({ ...fields(privacy), en: 'scroll', 'ep.value': marker.toUpperCase() });
  assert.deepEqual(check([...clean, hit]).failures, ['UNCLEAN_PAGE_FIELDS request 5 contains a marker']);
});

test('base64 markers match at each byte offset in both alphabets and preserve case', () => {
  const encodedMarker = 'probe-~~~secret-???-value';
  const checkEncoded = value => {
    const hit = collect({ ...fields(privacy), en: 'scroll', 'ep.value': value });
    return checkHits([...clean, hit], pages, [encodedMarker]).failures;
  };
  for (const offset of [0, 1, 2]) {
    const bytes = Buffer.from('!'.repeat(offset) + encodedMarker + 'finished');
    for (const encoding of ['base64', 'base64url']) {
      const value = bytes.toString(encoding);
      assert.deepEqual(checkEncoded(value), ['UNCLEAN_PAGE_FIELDS request 5 contains a marker'], encoding + ' offset ' + offset);
      assert.deepEqual(checkEncoded(value.toLowerCase()), [], encoding + ' case changed at offset ' + offset);
    }
  }
});

test('a missing, malformed or unmatched dl leaves the event unattributed', () => {
  for (const value of [undefined, '/privacy/', origin + '/other/']) {
    const hit = collect({ en: 'page_view', ...(value && { dl: value }) });
    const result = check([...clean, hit]);
    assert.match(result.failures.join('\n'), /UNCLEAN_PAGE_FIELDS/);
    assert.ok(result.failures.includes('PAGE_VIEW_COUNT 1 unattributed views'));
    assert.equal(result.unattributed, 1);
    assert.equal(result.counts.get(privacy.address).page_view, 1);
    assert.equal(result.counts.get(trademarks.address).page_view, 1);
  }
});

test('a duplicate clean view fails only the page view count', () => {
  assert.deepEqual(check([...clean, clean[0]]).failures, ['PAGE_VIEW_COUNT /privacy/ has 2 views, expected 1']);
});

test('an absent interaction or a link event for another URL fails', () => {
  const batch = collect(fields(privacy), [
    { en: 'scroll' },
    { en: 'click', 'ep.link_url': outbound.replace('x=1', 'x=2') },
  ]);
  assert.deepEqual(check([clean[0], batch, ...clean.slice(2)]).failures, [
    'MISSING_EVENT /privacy/ has no matching click',
    'MISSING_EVENT /privacy/ has no matching file_download',
  ]);
  assert.deepEqual(check([...clean, { ...batch, body: '{"event":"scroll"}' }]).failures,
    ['UNRECOGNIZED_PAYLOAD request 5']);
});

const blockedCollector = 'https://www.google.com/g/collect';
const checkBlocked = refusal => checkRefusal(refusal, pages, [marker]);
const connectionRefusal = (url, directive = 'connect-src') =>
  `Connecting to '${url}' violates the following Content Security Policy directive: "${directive} 'self'". The action has been blocked.`;

test('the blocked Google copy is expected in a CSP event and both Chromium console forms', () => {
  const blockedURI = blockedCollector + '?' + new URLSearchParams({ ...fields(trademarks), en: 'page_view' });
  for (const refusal of [
    { blockedURI, directive: 'connect-src', disposition: 'enforce' },
    { text: connectionRefusal(blockedURI) },
    { text: `Fetch API cannot load ${blockedURI}. Refused to connect because it violates the document's Content Security Policy.` },
    { blockedURI: blockedCollector, directive: 'connect-src', disposition: 'enforce' },
  ]) {
    assert.deepEqual(checkBlocked(refusal), { expected: true, failures: [] });
  }
});

test('a blocked copy still fails for a marker in the address or elsewhere in the report', () => {
  const params = new URLSearchParams({ dl: privacy.address + '?marker=' + marker });
  assert.deepEqual(checkBlocked({ text: connectionRefusal(blockedCollector + '?' + params) }), {
    expected: true,
    failures: ['UNCLEAN_PAGE_FIELDS CSP refusal contains a marker', 'UNCLEAN_PAGE_FIELDS CSP refusal has a page field mismatch'],
  });
  assert.deepEqual(checkBlocked({ text: connectionRefusal(blockedCollector) + ' ' + marker }), {
    expected: true, failures: ['UNCLEAN_PAGE_FIELDS CSP refusal contains a marker'],
  });
  const repeated = new URLSearchParams([...Object.entries(fields(trademarks)), ['dr', '']]);
  assert.deepEqual(checkBlocked({ blockedURI: blockedCollector + '?' + repeated, directive: 'connect-src', disposition: 'enforce' }), {
    expected: true, failures: ['UNCLEAN_PAGE_FIELDS CSP refusal has a page field mismatch'],
  });
});

test('the expected address still fails for other directives or without enforcement evidence', () => {
  for (const directive of ['script-src', 'default-src']) {
    for (const refusal of [
      { blockedURI: blockedCollector, directive, disposition: 'enforce' },
      { text: connectionRefusal(blockedCollector, directive) },
    ]) {
      assert.deepEqual(checkBlocked(refusal), { expected: false, failures: ['CSP ' + blockedCollector] });
    }
  }
  for (const refusal of [
    { blockedURI: blockedCollector, directive: 'connect-src' },
    { text: `Fetch API cannot load ${blockedCollector}. The Content Security Policy reported a violation.` },
    { text: connectionRefusal(blockedCollector) + ' The policy is report-only.' },
  ]) {
    assert.deepEqual(checkBlocked(refusal), { expected: false, failures: ['CSP ' + blockedCollector] });
  }
});

test('a refusal query requires dl and the second page also requires dr', () => {
  for (const query of ['?', '?en=page_view', '?dr=' + encodeURIComponent(origin + '/'), '?dl=' + encodeURIComponent(trademarks.address)]) {
    assert.deepEqual(checkBlocked({ text: connectionRefusal(blockedCollector + query) }), {
      expected: true, failures: ['UNCLEAN_PAGE_FIELDS CSP refusal has a page field mismatch'],
    });
  }
});

test('a refused origin or path outside the expected collector fails without echoing its query', () => {
  for (const address of ['https://www.google.com.example/g/collect', 'https://www.google.com/g/collect/']) {
    assert.deepEqual(checkBlocked({ text: connectionRefusal(address + '?synthetic=private') }), {
      expected: false, failures: ['CSP ' + address],
    });
  }
  assert.deepEqual(checkBlocked({ blockedURI: blockedCollector, directive: 'connect-src', disposition: 'report' }), {
    expected: false, failures: ['CSP ' + blockedCollector],
  });
});

test('an unparseable refusal fails with its directive when available', () => {
  assert.deepEqual(checkBlocked({ text: connectionRefusal('not-a-url') }), {
    expected: false, failures: ['CSP connect-src'],
  });
  assert.deepEqual(checkBlocked({ blockedURI: 'not-a-url' }), {
    expected: false, failures: ['CSP unparseable blocked address'],
  });
});
