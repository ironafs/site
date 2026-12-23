import test from 'node:test';
import assert from 'node:assert/strict';
import { checkHits, checkRefusal, readHit } from '../../tools/check-analytics-tag.mjs';
import { collectors } from '../fixtures/analytics.mjs';

const origin = 'https://www.ironafs.org';
const privacy = { address: origin + '/privacy/', referrer: '' };
const trademarks = { address: origin + '/trademarks/', referrer: origin + '/' };
const pages = [privacy, trademarks];
const outbound = 'https://example.org/out?x=1';
const download = origin + '/files/analytics-probe.pdf?x=1';
const marker = 'probe-secret-value';

function collect(params, rows = []) {
  return {
    url: collectors[0] + '/g/collect?' + new URLSearchParams(params),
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
    [['en', 'file_download'], ['ep.link_url', download], ['dr', trademarks.referrer], ['dr', '']],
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
  assert.deepEqual(check([...clean, collect({ dl: trademarks.address, en: 'scroll' })]).failures,
    ['UNCLEAN_PAGE_FIELDS request 5 is missing a page referrer']);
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
const connectionRefusal = url => `Connecting to '${url}' violates the following Content Security Policy directive: "connect-src 'self'".`;

test('the blocked Google copy is expected in a CSP event and both Chromium console forms', () => {
  const blockedURI = blockedCollector + '?' + new URLSearchParams({ ...fields(trademarks), en: 'page_view' });
  for (const refusal of [
    { blockedURI, directive: 'connect-src', disposition: 'enforce' },
    { text: connectionRefusal(blockedURI) },
    { text: `Fetch API cannot load ${blockedURI}. Refused to connect because it violates the document's Content Security Policy.` },
    { blockedURI: blockedCollector, directive: 'connect-src' },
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
  assert.deepEqual(checkBlocked({ blockedURI: blockedCollector + '?' + repeated }), {
    expected: true, failures: ['UNCLEAN_PAGE_FIELDS CSP refusal has a page field mismatch'],
  });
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
