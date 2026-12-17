// Explore mode: config shapes and the explore implementation (fake page).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig } from '../src/config.ts';
import type { Connection } from '../src/config.ts';
import { implementations } from '../src/registry.ts';
import type { Emit } from '../src/types.ts';

const OK = { allowExplore: true }; // PD_BANK_EXPLORE=1
const explore = (extra: Record<string, unknown> = {}) => ({
  connections: [{ id: 'spike', implementation: 'explore', startUrl: 'https://bank.example.test/', allowlist: ['bank.example.test', '*.api.example.test'], accounts: [], ...extra }],
});

test('config: an explore connection with startUrl and allowlist loads; accounts may be empty or missing', () => {
  const c = parseConfig(explore(), 'config', OK).connections[0];
  assert.equal(c.startUrl, 'https://bank.example.test/');
  assert.deepEqual(c.allowlist, ['bank.example.test', '*.api.example.test']);
  assert.deepEqual(c.accounts, []);
  const noAcc = explore();
  delete (noAcc.connections[0] as Record<string, unknown>).accounts;
  assert.deepEqual(parseConfig(noAcc, 'config', OK).connections[0].accounts, []);
  // Entries are normalized like the proxy list.
  assert.deepEqual(parseConfig(explore({ allowlist: ['Bank.Example.TEST.', 'x.example.test'] }), 'config', OK).connections[0].allowlist,
    ['bank.example.test', 'x.example.test']);
});

test('config: explore is refused unless PD_BANK_EXPLORE=1 (allowExplore); other implementations are unaffected', () => {
  assert.throws(() => parseConfig(explore()), /connections\[0\]\.implementation: explore is laptop-only.*PD_BANK_EXPLORE=1/);
  assert.throws(() => parseConfig(explore(), 'config', { allowExplore: false }), /laptop-only/);
  assert.equal(parseConfig(explore(), 'config', OK).connections[0].implementation, 'explore');
  const fb = { connections: [{ id: 'a', implementation: 'fakebank', accounts: [] }] };
  assert.equal(parseConfig(fb).connections[0].implementation, 'fakebank');
  assert.equal(parseConfig(fb, 'config', OK).connections[0].implementation, 'fakebank');
});

test('config: explore needs an https startUrl on its allowlist', () => {
  for (const startUrl of [undefined, '', 'bank.example.test', 'http://bank.example.test/', 'ftp://bank.example.test/', 42]) {
    assert.throws(() => parseConfig(explore({ startUrl }), 'config', OK), /connections\[0\]\.startUrl/, String(startUrl));
  }
  assert.throws(() => parseConfig(explore({ startUrl: 'https://other.example.test/' }), 'config', OK), /connections\[0\]\.startUrl/);
  assert.throws(() => parseConfig(explore({ startUrl: 'https://bank.example.test:8443/' }), 'config', OK), /connections\[0\]\.startUrl/);
  // Test only: http allowed when asked for.
  const ok = parseConfig(explore({ startUrl: 'http://bank.example.test/' }), 'config', { ...OK, allowHttpStartUrl: true });
  assert.equal(ok.connections[0].startUrl, 'http://bank.example.test/');
});

test('config: explore allowlist entries are validated like the proxy list', () => {
  for (const allowlist of [undefined, 'bank.example.test', [], [42]]) {
    assert.throws(() => parseConfig(explore({ allowlist }), 'config', OK), /connections\[0\]\.allowlist/, JSON.stringify(allowlist));
  }
  for (const bad of ['1.2.3.4', 'x:443', 'bank.example.test:443', '[::1]', '127.0.0.1', '2130706433', '*.1.2.3', 'a/b', 'https://bank.example.test', '*', '*.', 'a b', '', '# x']) {
    assert.throws(() => parseConfig(explore({ allowlist: ['bank.example.test', bad] }), 'config', OK), /connections\[0\]\.allowlist\[1\]/, bad);
  }
});

test('config: other implementations are unchanged (accounts required, startUrl/allowlist ignored)', () => {
  assert.throws(() => parseConfig({ connections: [{ id: 'a', implementation: 'fakebank' }] }), /connections\[0\]\.accounts/);
  const c = parseConfig({ connections: [{ id: 'a', implementation: 'fakebank', accounts: [], startUrl: 'x', allowlist: ['1.2.3.4'] }] }).connections[0];
  assert.deepEqual(c, { id: 'a', implementation: 'fakebank', accounts: [] });
});

function fakePage() {
  const visits: string[] = [];
  let url = 'about:blank';
  return {
    visits,
    page: { goto: async (u: string) => { visits.push(u); url = u; return null; }, url: () => url },
  };
}

test('explore implementation: no features, connection allowlist, login opens startUrl and says to log in by hand', async () => {
  assert.equal(typeof implementations.explore, 'function');
  const conn: Connection = parseConfig(explore(), 'config', OK).connections[0];
  const { page, visits } = fakePage();
  let fnrRead = false;
  const s = implementations.explore({ page: page as never, connection: conn, fnr: () => { fnrRead = true; return '01010112345'; } });
  assert.equal(s.id, 'explore');
  assert.equal(s.features().size, 0);
  assert.deepEqual(s.allowlist(), ['bank.example.test', '*.api.example.test']);

  const events: unknown[] = [];
  const emit: Emit = (e) => { events.push(e); };
  const info = await s.login(emit, async () => { throw new Error('never asks'); });
  assert.deepEqual(info, { loggedIn: false, expiresAt: null, bankSessionId: null });
  assert.deepEqual(visits, ['https://bank.example.test/']);
  assert.deepEqual(events, [{ type: 'progress', message: 'Log in yourself in the bank browser (noVNC).' }]);
  assert.deepEqual(await s.isLoggedIn(), { loggedIn: false, expiresAt: null, bankSessionId: null });
  assert.deepEqual(await s.keepalive(), { loggedIn: false, expiresAt: null, bankSessionId: null });

  await s.logout();
  assert.deepEqual(visits, ['https://bank.example.test/', 'about:blank']);
  await assert.rejects(() => s.accounts(), /Not supported in explore mode\./);
  await assert.rejects(() => s.transactions('1234.56.78901', '2026-11-01', '2026-11-28'), /Not supported in explore mode\./);
  assert.equal(fnrRead, false, 'explore never reads the fnr');
});
