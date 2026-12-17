import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAllowed, parseAllowlist } from '../src/proxy/allowlist.ts';

test('parseAllowlist: comments, blanks, case, trailing dot', () => {
  const text = '# banks\n\n*.Sparebank1.no  # main\nexample.org.\n   \n';
  assert.deepEqual(parseAllowlist(text), ['*.sparebank1.no', 'example.org']);
});

test('parseAllowlist: drops junk entries', () => {
  assert.deepEqual(parseAllowlist('*\n*.\nfoo bar\n*.*.x.no\nok.no\n'), ['ok.no']);
});

test('wildcard matches subdomains only', () => {
  const list = ['*.sparebank1.no'];
  assert.equal(isAllowed('www.sparebank1.no', 443, list), true);
  assert.equal(isAllowed('a.b.sparebank1.no', 443, list), true);
  assert.equal(isAllowed('sparebank1.no', 443, list), false);
  assert.equal(isAllowed('sparebank1.no.evil.test', 443, list), false);
  assert.equal(isAllowed('evilsparebank1.no', 443, list), false);
  assert.equal(isAllowed('sparebank1.no', 443, ['sparebank1.no', '*.sparebank1.no']), true);
});

test('IP literals are refused', () => {
  assert.equal(isAllowed('1.2.3.4', 443, ['1.2.3.4']), false);
  assert.equal(isAllowed('[::1]', 443, ['[::1]', '::1']), false);
  assert.equal(isAllowed('::1', 443, ['::1']), false);
  assert.equal(isAllowed('127.0.0.1', 80, ['*.0.0.1']), false);
});

test('only ports 80 and 443', () => {
  const list = ['example.org'];
  assert.equal(isAllowed('example.org', 8443, list), false);
  assert.equal(isAllowed('example.org', 80, list), true);
  assert.equal(isAllowed('example.org', 443, list), true);
  assert.equal(isAllowed('example.org', 22, list), false);
});

test('host normalization', () => {
  assert.equal(isAllowed('WWW.SpareBank1.NO.', 443, ['*.sparebank1.no']), true);
  assert.equal(isAllowed('Example.ORG', 443, ['example.org']), true);
});

test('empty list refuses everything', () => {
  assert.equal(isAllowed('example.org', 443, []), false);
});

test('test mode: IP literal and any port allowed when listed', () => {
  assert.equal(isAllowed('127.0.0.1', 5555, ['127.0.0.1'], { testMode: true }), true);
  assert.equal(isAllowed('127.0.0.1', 5555, [], { testMode: true }), false);
});

test('WHATWG IPv4 forms and odd hostnames are refused', () => {
  const list = ['0x7f.0x0.0x0.0x1', '127.0x0.0.1', '2130706433', '1.2.3', 'a b.no', '*', 'x/y.no'];
  for (const h of list) assert.equal(isAllowed(h, 443, list), false, h);
  assert.equal(isAllowed('host.0x1', 443, ['host.0x1']), false);
  assert.equal(isAllowed('*.sparebank1.no', 443, ['*.sparebank1.no']), false);
});
