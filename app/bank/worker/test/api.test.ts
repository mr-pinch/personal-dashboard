import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApi } from '../src/api.ts';
import { JobRunner } from '../src/jobs.ts';
import { setAuditDir } from '../src/audit.ts';
import type { BankingSolution, SessionInfo } from '../src/types.ts';

const SECRET = 'test-secret-0123456789';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'api-'));
setAuditDir(path.join(root, 'audit'));
const LOGGED_IN: SessionInfo = { loggedIn: true, expiresAt: null, bankSessionId: 'fake-session-1' };
let askedValue = '';
const sol: BankingSolution = {
  id: 'stub',
  features: () => new Set(['transactions']),
  allowlist: () => [],
  login: async (_emit, ask) => { askedValue = await ask('password', 'Passord'); return LOGGED_IN; },
  isLoggedIn: async () => LOGGED_IN,
  keepalive: async () => LOGGED_IN,
  logout: async () => {},
  accounts: async () => [],
  transactions: async () => [],
};
const connections = [{ id: 'a', implementation: 'stub', accounts: [] }];
const runner = new JobRunner(path.join(root, 'jobs'), { connections: ['a'], solution: async () => sol });
const server = createApi({ secret: SECRET, connections, runner, features: () => ['transactions'] });
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => server.close());

const auth = { Authorization: `Bearer ${SECRET}` };

test('no bearer -> 401', async () => {
  const res = await fetch(`${base}/connections`);
  assert.equal(res.status, 401);
});

test('unauthenticated unknown path -> 401, not 404', async () => {
  assert.equal((await fetch(`${base}/nothing/here`)).status, 401);
  assert.equal((await fetch(`${base}/jobs/x/input`, { method: 'POST', body: '{"value":"x"}' })).status, 401);
});

test('a request target new URL() cannot parse gets 400, and the server keeps running', async () => {
  const net = await import('node:net');
  const { port } = server.address() as AddressInfo;
  const reply = await new Promise<string>((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    let out = '';
    s.on('data', (d) => { out += d; });
    s.on('end', () => resolve(out));
    s.on('error', reject);
  });
  assert.match(reply, /^HTTP\/1\.1 400 /);
  assert.equal((await fetch(`${base}/connections`, { headers: auth })).status, 200);
});

test('a body over 64 KiB gets 413', async () => {
  const status = await new Promise<number>((resolve, reject) => {
    const req = http.request(`${base}/jobs`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ connection: 'a', action: 'login', params: { pad: 'x'.repeat(70 * 1024) } }));
  });
  assert.equal(status, 413);
});

test('wrong bearer -> 401 (same and different length)', async () => {
  for (const s of ['x', SECRET.slice(0, -1) + 'X', SECRET + 'x']) {
    const res = await fetch(`${base}/connections`, { headers: { Authorization: `Bearer ${s}` } });
    assert.equal(res.status, 401, s);
  }
});

test('GET /connections with the secret -> 200', async () => {
  const res = await fetch(`${base}/connections`, { headers: auth });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, [{
    id: 'a', implementation: 'stub', features: ['transactions'], session: null, state: 'unknown', lastKeepalive: null, deadline: null, busy: false, accounts: [],
    maxPaymentNok: 50_000, maxBatchNok: 100_000, maxMcpPaymentNok: 10_000, maxMcpDailyNok: 20_000,
  }]);
});

test('GET /connections: each configured account with its subject and paysEfaktura (false when not set)', async () => {
  const conns = [{ id: 'b', implementation: 'stub', maxPaymentNok: 20_000, accounts: [
    { number: '1234.56.78901', name: 'Fake brukskonto', subject: 'privat' as const },
    { number: '1234.56.78902', name: 'Fake drift', subject: 'firma' as const, paysEfaktura: true },
  ] }];
  const s2 = createApi({ secret: SECRET, connections: conns, runner: new JobRunner(path.join(root, 'jobs-b'), { connections: ['b'] }) });
  await new Promise<void>((r) => s2.listen(0, '127.0.0.1', () => r()));
  try {
    const list = await (await fetch(`http://127.0.0.1:${(s2.address() as AddressInfo).port}/connections`, { headers: auth })).json();
    assert.deepEqual(list[0].accounts, [
      { number: '1234.56.78901', name: 'Fake brukskonto', subject: 'privat', paysEfaktura: false },
      { number: '1234.56.78902', name: 'Fake drift', subject: 'firma', paysEfaktura: true },
    ]);
    // The pay limits: the configured one, else the default.
    assert.deepEqual([list[0].maxPaymentNok, list[0].maxBatchNok, list[0].maxMcpPaymentNok], [20_000, 100_000, 10_000]);
  } finally {
    s2.close();
  }
});

test('POST /jobs accepts the efaktura action', async () => {
  const res = await fetch(`${base}/jobs`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ connection: 'a', action: 'efaktura', params: {} }) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).action, 'efaktura');
});

// PHP lets only app devices start it (never over MCP); the worker takes it from PHP.
test('POST /jobs accepts the pay action', async () => {
  const res = await fetch(`${base}/jobs`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ connection: 'a', action: 'pay', params: { invoices: ['fake-ef-1'] } }) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).action, 'pay');
});

// origin 'mcp' is set only by PHP's MCP pay tools: only that value, only on pay / payManual.
test('POST /jobs: params.origin only "mcp", only on pay / payManual', async () => {
  const post = (body: unknown) => fetch(`${base}/jobs`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  for (const [action, origin] of [['transactions', 'mcp'], ['login', 'mcp'], ['pay', 'app'], ['payManual', 'MCP'], ['pay', true], ['payManual', null]] as const) {
    const res = await post({ connection: 'a', action, params: { invoices: ['fake-ef-1'], origin } });
    assert.equal(res.status, 400, `${action} ${String(origin)}`);
  }
  const ok = await post({ connection: 'a', action: 'pay', params: { invoices: ['fake-ef-2'], origin: 'mcp' } });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).params.origin, 'mcp');
});

test('jobs: submit, get, input 204 then 409, bad input', async () => {
  const post = (p: string, body: unknown) => fetch(`${base}${p}`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await post('/jobs', { connection: 'zz', action: 'login', params: {} })).status, 404);
  assert.equal((await post('/jobs', { connection: 'a', action: 'nope', params: {} })).status, 400);
  const res = await post('/jobs', { connection: 'a', action: 'login', params: {} });
  assert.equal(res.status, 200);
  const job = await res.json();
  assert.match(job.id, /^[a-z0-9-]+$/);
  let cur = job;
  for (let i = 0; i < 200 && !cur.events.some((e: { type: string }) => e.type === 'input-needed'); i++) {
    await new Promise((r) => setTimeout(r, 10));
    cur = await (await fetch(`${base}/jobs/${job.id}`, { headers: auth })).json();
  }
  assert.ok(cur.events.some((e: { type: string }) => e.type === 'input-needed'));
  assert.equal((await post(`/jobs/${job.id}/input`, {})).status, 400);
  assert.equal((await post(`/jobs/${job.id}/input`, { value: 'S3cret-sentinel' })).status, 204);
  assert.equal((await post(`/jobs/${job.id}/input`, { value: 'S3cret-sentinel' })).status, 409);
  assert.equal(askedValue, 'S3cret-sentinel');
  assert.equal((await fetch(`${base}/jobs/no-such-job`, { headers: auth })).status, 404);
  assert.equal((await post('/jobs/no-such-job/input', { value: 'x' })).status, 404);
});

test('signout-all without signOutAll is 501; with it, its results; /connections has deadline', async () => {
  assert.equal((await fetch(`${base}/signout-all`, { method: 'POST', headers: auth })).status, 501);
  const results = [{ connection: 'a', logout: 'failed' as const, cleared: true, loggedIn: false }];
  const s2 = createApi({ secret: SECRET, connections, runner, signOutAll: async () => results, deadline: () => '2026-11-21T12:00:00.000Z' });
  await new Promise<void>((r) => s2.listen(0, '127.0.0.1', () => r()));
  try {
    const b2 = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`;
    const res = await fetch(`${b2}/signout-all`, { method: 'POST', headers: auth });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), results);
    const list = await (await fetch(`${b2}/connections`, { headers: auth })).json();
    assert.equal(list[0].deadline, '2026-11-21T12:00:00.000Z');
  } finally {
    s2.close();
  }
});

test('screenshot without a page is 503', async () => {
  assert.equal((await fetch(`${base}/screenshot/a`, { headers: auth })).status, 503);
  assert.equal((await fetch(`${base}/screenshot/zz`, { headers: auth })).status, 404);
  assert.equal((await fetch(`${base}/nothing`, { headers: auth })).status, 404);
});

test('GET /connections: busy is true while the runner has a queued or running job', async () => {
  const busyRunner = {
    connectionStatus: runner.connectionStatus.bind(runner),
    hasActiveJob: (id: string) => id === 'a',
  } as unknown as JobRunner;
  const busyServer = createApi({ secret: SECRET, connections, runner: busyRunner, features: () => ['transactions'] });
  await new Promise<void>((r) => busyServer.listen(0, '127.0.0.1', () => r()));
  try {
    const url = `http://127.0.0.1:${(busyServer.address() as AddressInfo).port}/connections`;
    const body = await (await fetch(url, { headers: auth })).json();
    assert.equal(body[0].busy, true);
  } finally {
    busyServer.close();
  }
});

test('GET /active-payments: the queued/running pay jobs (none here); needs the bearer', async () => {
  assert.equal((await fetch(`${base}/active-payments`)).status, 401);
  const res = await fetch(`${base}/active-payments`, { headers: auth });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), []);
});
