import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateAddress, makeLookup } from '../src/proxy/private.ts';

test('private, loopback, link-local and special addresses are blocked', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.17.0.2', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', '::ffff:10.0.0.1', '::ffff:8.8.8.8', 'fe80::1', 'fd00::1', 'ff02::1', '64:ff9b::7f00:1', '64:ff9b:1::1', 'not-an-ip']) {
    assert.equal(isPrivateAddress(a), true, a);
  }
});

test('public addresses pass', () => {
  for (const a of ['93.184.216.34', '8.8.8.8', '2606:2800:220:1:248:1893:25c8:1946']) assert.equal(isPrivateAddress(a), false, a);
});

const fake = (addr: string, family: number) => ((_h: string, _o: unknown, cb: (e: null, a: unknown) => void) => cb(null, [{ address: addr, family }])) as any;
const run = (lookup: ReturnType<typeof makeLookup>, host: string, all = false) =>
  new Promise<{ err: any; addr: any }>((r) => lookup(host, { all }, (err, addr) => r({ err, addr })));

test('lookup: a name resolving to a private address is refused', async () => {
  const { err } = await run(makeLookup({ resolve: fake('10.0.0.5', 4) }), 'bank.example.org');
  assert.equal(err?.code, 'EACCES');
});

test('lookup: a name resolving to a public address passes', async () => {
  const { err, addr } = await run(makeLookup({ resolve: fake('93.184.216.34', 4) }), 'bank.example.org');
  assert.equal(err, null);
  assert.equal(addr, '93.184.216.34');
});

test('lookup: exempt host may resolve private, others may not', async () => {
  const l = makeLookup({ resolve: fake('172.20.0.9', 4), exempt: ['fakebank.test', ''] });
  assert.equal((await run(l, 'FakeBank.test')).err, null);
  assert.equal((await run(l, 'other.test')).err?.code, 'EACCES');
});
