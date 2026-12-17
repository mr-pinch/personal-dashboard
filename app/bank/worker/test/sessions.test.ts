import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Sessions, SIGN_OUT_BOUND_MS, fileSessionStore } from '../src/sessions.ts';
import type { SavedSession, SessionRunner, SignOutTarget } from '../src/sessions.ts';
import { CANCELLED, JobRunner } from '../src/jobs.ts';
import type { AuditEntry } from '../src/audit.ts';
import type { ConnectionStatus, Job } from '../src/jobs.ts';
import type { Connection } from '../src/config.ts';
import type { BankingSolution, SessionInfo } from '../src/types.ts';

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 21, 8, 0, 0);
const IN: SessionInfo = { loggedIn: true, expiresAt: null, bankSessionId: 'fake-session-1' };
const OUT: SessionInfo = { loggedIn: false, expiresAt: null, bankSessionId: null };

// Fake clock: delay() resolves only when the test advances past it; an
// aborted delay is dropped.
class Clock {
  now = T0;
  #waits: { at: number; resolve: () => void }[] = [];
  delay = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
    const w = { at: this.now + ms, resolve };
    this.#waits.push(w);
    signal?.addEventListener('abort', () => { this.#waits = this.#waits.filter((x) => x !== w); }, { once: true });
  });
  pending(): number {
    return this.#waits.length;
  }
  async advance(ms: number): Promise<void> {
    this.now += ms;
    for (const w of this.#waits.filter((x) => x.at <= this.now)) w.resolve();
    this.#waits = this.#waits.filter((x) => x.at > this.now);
    await settle();
  }
}
const settle = async (): Promise<void> => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); };

type Submitted = { connection: string; action: string; internal: boolean };

// Pass-through runner for the tick() tests (no queue).
function stubRunner(opts: {
  keepaliveResult?: () => SessionInfo;
  keepaliveHangs?: boolean;
  status?: Record<string, ConnectionStatus['state']>;
  logoutState?: Job['state'];
  submitThrows?: boolean;
  busy?: string[]; // connections with a job queued or running
  running?: Record<string, string>; // connection -> action of its running job
} = {}) {
  const submitted: Submitted[] = [];
  const recorded: { connection: string; info: SessionInfo }[] = [];
  let n = 0;
  const job = (connection: string, action: string, result?: unknown, state: Job['state'] = 'done'): Job => ({
    id: `job-${++n}`, connection, action: action as Job['action'], params: {}, state, events: [], result, createdAt: new Date(T0).toISOString(),
  });
  const jobs = new Map<string, Job>();
  const runner: SessionRunner = {
    submit: (connection, action) => {
      if (opts.submitThrows) throw new Error('disk full /bank-data/jobs');
      submitted.push({ connection, action, internal: false });
      const j = job(connection, action, undefined, action === 'logout' ? (opts.logoutState ?? 'done') : 'done');
      jobs.set(j.id, j);
      return j;
    },
    submitInternal: (connection, action) => {
      submitted.push({ connection, action, internal: true });
      if (opts.keepaliveHangs) return new Promise(() => {});
      return Promise.resolve(job(connection, action, (opts.keepaliveResult ?? (() => IN))()));
    },
    whenFinished: async (id) => jobs.get(id)!,
    connectionStatus: (c) => ({ session: null, state: opts.status?.[c] ?? 'unknown', lastKeepalive: null }),
    exclusive: (_c, fn) => fn(),
    emergency: (_c, fn) => fn(),
    recordSession: (connection, info) => { recorded.push({ connection, info }); },
    hasActiveJob: (c) => opts.busy?.includes(c) ?? false,
    runningAction: (c) => opts.running?.[c] ?? null,
  };
  return { runner, submitted, recorded };
}

const conn = (id: string, extra: Partial<Connection> = {}): Connection => ({ id, implementation: 'stub', accounts: [], ...extra });

function stubSolution(over: Partial<BankingSolution> = {}): BankingSolution {
  return {
    id: 'stub',
    features: () => new Set(['keepalive', 'transactions']),
    allowlist: () => ['stub.test'],
    login: async () => IN,
    isLoggedIn: async () => OUT,
    keepalive: async () => IN,
    logout: async () => {},
    accounts: async () => [],
    transactions: async () => [],
    ...over,
  };
}

function target(over: Partial<SignOutTarget> = {}, sol = stubSolution()): SignOutTarget {
  return { solution: sol, clear: async () => {}, freshPage: async () => sol, ...over };
}

function make(connections: Connection[], runner: SessionRunner, clock: Clock, live?: (id: string) => Promise<SignOutTarget>) {
  const audits: AuditEntry[] = [];
  const s = new Sessions({
    connections,
    runner,
    live: live ?? (async () => target()),
    features: () => ['keepalive'],
    audit: (e) => audits.push(e),
    delay: clock.delay,
  });
  return { s, audits };
}

// --- keepalive and max session time ------------------------------------------

test('no keepalive before 240 s, one at 240 s (internal job), then again 240 s later', async () => {
  const clock = new Clock();
  const r = stubRunner();
  const { s } = make([conn('a')], r.runner, clock);
  s.tick(clock.now);
  assert.equal(r.submitted.length, 0, 'not tracked before a login: nothing');
  s.onLoggedIn('a', IN, clock.now);
  for (const t of [30_000, 60_000, 120_000, 239_999]) {
    s.tick(T0 + t);
    await settle();
  }
  assert.equal(r.submitted.length, 0);
  s.tick(T0 + 240_000);
  await settle();
  assert.deepEqual(r.submitted, [{ connection: 'a', action: 'keepalive', internal: true }]);
  s.tick(T0 + 270_000);
  await settle();
  assert.equal(r.submitted.length, 1, 'no second keepalive 30 s later');
  s.tick(T0 + 480_000);
  await settle();
  assert.equal(r.submitted.length, 2);
});

test('keepaliveSeconds in the config overrides 240 s', async () => {
  const clock = new Clock();
  const r = stubRunner();
  const { s } = make([conn('a', { keepaliveSeconds: 60 })], r.runner, clock);
  s.onLoggedIn('a', IN, T0);
  s.tick(T0 + 59_999);
  s.tick(T0 + 60_000);
  await settle();
  assert.equal(r.submitted.length, 1);
});

test("the implementation's keepaliveSeconds is used when the config has none; the config wins", async () => {
  const clock = new Clock();
  const r = stubRunner();
  const s = new Sessions({
    connections: [conn('a'), conn('b', { keepaliveSeconds: 200 })], runner: r.runner, live: async () => target(),
    features: () => ['keepalive'], keepaliveSeconds: () => 150, audit: () => {}, delay: clock.delay,
  });
  s.onLoggedIn('a', IN, T0);
  s.onLoggedIn('b', IN, T0);
  s.tick(T0 + 149_999);
  await settle();
  assert.equal(r.submitted.length, 0);
  s.tick(T0 + 150_000);
  await settle();
  assert.deepEqual(r.submitted.map((x) => x.connection), ['a'], 'a: implementation 150 s, not 240 s');
  s.tick(T0 + 199_999);
  await settle();
  assert.equal(r.submitted.length, 1, 'b: not at the implementation 150 s');
  s.tick(T0 + 200_000);
  await settle();
  assert.deepEqual(r.submitted.map((x) => x.connection), ['a', 'b'], 'b: config 200 s');
});

test('no keepalive for an implementation without the keepalive feature', async () => {
  const clock = new Clock();
  const r = stubRunner();
  const s = new Sessions({ connections: [conn('a')], runner: r.runner, live: async () => { throw new Error('x'); }, features: () => [], audit: () => {}, delay: clock.delay });
  s.onLoggedIn('a', IN, T0);
  s.tick(T0 + 240_000);
  await settle();
  assert.equal(r.submitted.length, 0);
});

test('a keepalive in flight for 2 intervals is audited keepalive-stuck and retried', async () => {
  const clock = new Clock();
  const r = stubRunner({ keepaliveHangs: true });
  const { s, audits } = make([conn('a')], r.runner, clock);
  s.onLoggedIn('a', IN, T0);
  s.tick(T0 + 240_000);
  s.tick(T0 + 480_000);
  s.tick(T0 + 719_999);
  assert.equal(r.submitted.length, 1);
  assert.ok(!audits.some((e) => e.outcome === 'keepalive-stuck'));
  s.tick(T0 + 720_000);
  assert.ok(audits.some((e) => e.connection === 'a' && e.action === 'keepalive' && e.outcome === 'keepalive-stuck'));
  assert.equal(r.submitted.length, 2);
});

test('a keepalive waiting behind a running sync, transactions or pay job is not audited stuck (nor sent again)', async () => {
  const clock = new Clock();
  const running: Record<string, string> = { a: 'sync' };
  const r = stubRunner({ keepaliveHangs: true, running });
  const { s, audits } = make([conn('a')], r.runner, clock);
  s.onLoggedIn('a', IN, T0);
  s.tick(T0 + 240_000);
  s.tick(T0 + 720_000);
  running.a = 'transactions';
  s.tick(T0 + 1_200_000);
  // A pay job: no keepalive runs (the queue is serial) and none is queued again.
  running.a = 'pay';
  s.tick(T0 + 1_250_000);
  assert.ok(!audits.some((e) => e.outcome === 'keepalive-stuck'));
  assert.equal(r.submitted.length, 1);
  running.a = 'login';
  s.tick(T0 + 1_300_000);
  assert.ok(audits.some((e) => e.outcome === 'keepalive-stuck'));
});

test('logout at the deadline: 4 h by default, audited max-session-time', async () => {
  const clock = new Clock();
  const r = stubRunner();
  const { s, audits } = make([conn('a')], r.runner, clock);
  s.onLoggedIn('a', IN, T0);
  assert.equal(s.deadline('a'), new Date(T0 + 240 * MIN).toISOString());
  r.submitted.length = 0;
  s.tick(T0 + 240 * MIN - 1);
  await settle();
  assert.ok(!r.submitted.some((x) => x.action === 'logout'));
  s.tick(T0 + 240 * MIN);
  await settle();
  assert.deepEqual(r.submitted.filter((x) => x.action === 'logout'), [{ connection: 'a', action: 'logout', internal: false }]);
  assert.ok(audits.some((e) => e.connection === 'a' && e.action === 'logout' && e.outcome === 'max-session-time'));
  assert.equal(s.deadline('a'), null, 'tracking stopped');
  s.tick(T0 + 241 * MIN);
  await settle();
  assert.equal(r.submitted.filter((x) => x.action === 'logout').length, 1, 'only one logout');
});

test('logout at the deadline: 30 min with maxSessionMinutes: 30', async () => {
  const clock = new Clock();
  const r = stubRunner();
  const { s } = make([conn('a', { maxSessionMinutes: 30 })], r.runner, clock);
  s.onLoggedIn('a', IN, T0);
  s.tick(T0 + 30 * MIN - 1);
  await settle();
  assert.ok(!r.submitted.some((x) => x.action === 'logout'));
  s.tick(T0 + 30 * MIN);
  await settle();
  assert.equal(r.submitted.filter((x) => x.action === 'logout').length, 1);
});

test('the implementation\'s maxSessionMinutes sets the deadline; the connection\'s config overrides it', async () => {
  const clock = new Clock();
  const mk = (c: Connection) => new Sessions({
    connections: [c], runner: stubRunner().runner, live: async () => target(), features: () => ['keepalive'],
    maxSessionMinutes: () => 60, audit: () => {}, delay: clock.delay,
  });
  let s = mk(conn('a'));
  s.onLoggedIn('a', IN, T0);
  assert.equal(s.deadline('a'), new Date(T0 + 60 * MIN).toISOString());
  s = mk(conn('a', { maxSessionMinutes: 30 }));
  s.onLoggedIn('a', IN, T0);
  assert.equal(s.deadline('a'), new Date(T0 + 30 * MIN).toISOString());
  // A broken answer falls back to the default.
  s = new Sessions({ connections: [conn('a')], runner: stubRunner().runner, live: async () => target(), features: () => ['keepalive'],
    maxSessionMinutes: () => { throw new Error('x'); }, audit: () => {}, delay: clock.delay });
  s.onLoggedIn('a', IN, T0);
  assert.equal(s.deadline('a'), new Date(T0 + 240 * MIN).toISOString());
});

test('a failed deadline logout job still clears and replaces the page, audited', async () => {
  const clock = new Clock();
  const r = stubRunner({ logoutState: 'failed' });
  const calls: string[] = [];
  const { s, audits } = make([conn('a', { maxSessionMinutes: 30 })], r.runner, clock, async () => target({
    clear: async () => { calls.push('clear'); },
    freshPage: async () => { calls.push('fresh'); return stubSolution(); },
  }));
  s.onLoggedIn('a', IN, T0);
  s.tick(T0 + 30 * MIN);
  await settle();
  assert.deepEqual(calls, ['clear', 'fresh']);
  for (const o of ['cleared', 'fresh-page', 'checked']) {
    assert.ok(audits.some((e) => e.action === 'max-session-time' && e.outcome === o), o);
  }
  assert.deepEqual(r.recorded, [{ connection: 'a', info: OUT }]);
});

test('a deadline logout that cannot be submitted is audited max-session-time-submit-failed', async () => {
  const clock = new Clock();
  const r = stubRunner({ submitThrows: true });
  const { s, audits } = make([conn('a', { maxSessionMinutes: 30 })], r.runner, clock);
  s.onLoggedIn('a', IN, T0);
  s.tick(T0 + 30 * MIN);
  assert.ok(audits.some((e) => e.connection === 'a' && e.outcome === 'max-session-time-submit-failed'));
  assert.ok(!JSON.stringify(audits).includes('disk full'));
});

test('a keepalive answer of loggedIn: false stops tracking, audited session-lost', async () => {
  const clock = new Clock();
  const r = stubRunner({ keepaliveResult: () => OUT });
  const { s, audits } = make([conn('a')], r.runner, clock);
  s.onLoggedIn('a', IN, T0);
  s.tick(T0 + 240_000);
  await settle();
  assert.equal(r.submitted.length, 1);
  assert.equal(s.deadline('a'), null);
  assert.ok(audits.some((e) => e.connection === 'a' && e.outcome === 'session-lost'));
  s.tick(T0 + 480_000);
  s.tick(T0 + 241 * MIN);
  await settle();
  assert.equal(r.submitted.length, 1, 'no more keepalives, no max-session logout');
});

test('a lost browser stops tracking (no keepalive, no deadline), audited session-lost', async () => {
  const clock = new Clock();
  const r = stubRunner();
  const { s, audits } = make([conn('a')], r.runner, clock);
  s.onLoggedIn('a', IN, T0);
  s.onConnectionLost('a');
  assert.equal(s.deadline('a'), null);
  assert.ok(audits.some((e) => e.connection === 'a' && e.outcome === 'session-lost' && (e.details as { by?: string })?.by === 'browser-lost'));
  s.tick(T0 + 240_000);
  await settle();
  assert.equal(r.submitted.length, 0);
  s.onConnectionLost('a'); // not tracked: no second audit line
  assert.equal(audits.filter((e) => e.outcome === 'session-lost').length, 1);
});

test('signOutAll: a known logged-out connection with a job active at the call is logged out, not skipped', async () => {
  const clock = new Clock();
  const r = stubRunner({ status: { a: 'logged-out' }, busy: ['a'] });
  const calls: string[] = [];
  const { s } = make([conn('a')], r.runner, clock, async () => target({}, stubSolution({ logout: async () => { calls.push('logout'); } })));
  const res = await s.signOutAll();
  assert.equal(res[0].logout, 'ok');
  assert.deepEqual(calls, ['logout']);
});

test('a user logout stops tracking', async () => {
  const clock = new Clock();
  const r = stubRunner();
  const { s } = make([conn('a')], r.runner, clock);
  s.onLoggedIn('a', IN, T0);
  s.onLoggedOut('a');
  s.tick(T0 + 240_000);
  await settle();
  assert.equal(r.submitted.length, 0);
});

// --- sign out of all banks, pass-through runner --------------------------------

test('signOutAll: a hanging logout gives logout failed, cleared true within 30 s; the timers are cancelled', async () => {
  const clock = new Clock();
  const r = stubRunner();
  let cleared = 0;
  const { s, audits } = make([conn('a')], r.runner, clock, async () => target({ clear: async () => { cleared++; } }, stubSolution({ logout: () => new Promise(() => {}) })));
  s.onLoggedIn('a', IN, T0);
  let result: unknown = null;
  s.signOutAll().then((v) => { result = v; });
  await settle();
  await clock.advance(29_999);
  assert.equal(result, null, 'still waiting for the logout');
  await clock.advance(1);
  assert.deepEqual(result, [{ connection: 'a', logout: 'failed', cleared: true, loggedIn: false }]);
  assert.equal(cleared, 1);
  assert.ok(audits.some((e) => e.connection === 'a' && e.outcome === 'logout-failed'));
  assert.ok(audits.some((e) => e.connection === 'a' && e.outcome === 'cleared'));
  assert.deepEqual(r.recorded, [{ connection: 'a', info: OUT }]);
  assert.equal(s.deadline('a'), null, 'tracking stopped');
  assert.equal(clock.pending(), 0, 'no step timer left behind');
  assert.ok(SIGN_OUT_BOUND_MS <= 81_000);
});

test('signOutAll: ok, skipped for known logged-out, unreachable Chrome fails without throwing', async () => {
  const clock = new Clock();
  const r = stubRunner({ status: { a: 'logged-in', b: 'logged-out', c: 'unknown' } });
  const calls: string[] = [];
  const { s, audits } = make([conn('a'), conn('b'), conn('c')], r.runner, clock, async (id) => {
    if (id === 'c') throw new Error('connect ECONNREFUSED 10.0.0.1:9302');
    return target({ clear: async () => { calls.push(`${id}:clear`); } }, stubSolution({ logout: async () => { calls.push(`${id}:logout`); } }));
  });
  const res = await s.signOutAll();
  assert.deepEqual(res, [
    { connection: 'a', logout: 'ok', cleared: true, loggedIn: false },
    { connection: 'b', logout: 'skipped', cleared: true, loggedIn: false },
    { connection: 'c', logout: 'failed', cleared: false, loggedIn: null },
  ]);
  assert.deepEqual(calls.sort(), ['a:clear', 'a:logout', 'b:clear']);
  assert.ok(audits.some((e) => e.connection === 'c' && e.outcome === 'logout-failed'));
  assert.ok(audits.some((e) => e.connection === 'c' && e.outcome === 'clear-failed'));
  assert.ok(!JSON.stringify(audits).includes('ECONNREFUSED'), 'fixed texts in the audit, not error messages');
});

test('signOutAll: a failed clear or page reset gives cleared false; loggedIn from isLoggedIn() on the fresh page', async () => {
  const clock = new Clock();
  const r = stubRunner();
  const old = stubSolution({ isLoggedIn: async () => { throw new Error('old page is closed'); } });
  const { s } = make([conn('a'), conn('b')], r.runner, clock, async (id) => id === 'a'
    ? target({ clear: async () => { throw new Error('CDP gone'); }, freshPage: async () => stubSolution({ isLoggedIn: async () => IN }) }, old)
    : target({ freshPage: async () => { throw new Error('no page'); } }, stubSolution()));
  assert.deepEqual(await s.signOutAll(), [
    { connection: 'a', logout: 'ok', cleared: false, loggedIn: true },
    { connection: 'b', logout: 'ok', cleared: false, loggedIn: false },
  ]);
});

// --- sign out of all banks, real queuing runner --------------------------------

function realRunner(current: { sol: BankingSolution }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-'));
  const audits: AuditEntry[] = [];
  const runner = new JobRunner(path.join(root, 'jobs'), { connections: ['a'], solution: async () => current.sol, audit: (e) => audits.push(e) });
  return { runner, audits };
}

async function until(f: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (f()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`never: ${what}`);
}

test('signOutAll: cancels queued jobs, gives the running one 10 s, abandons it; the next job uses the fresh page', async () => {
  const clock = new Clock();
  const calls: string[] = [];
  const fresh = stubSolution({ isLoggedIn: async () => { calls.push('fresh:isLoggedIn'); return OUT; } });
  const current = {
    sol: stubSolution({
      accounts: () => new Promise(() => {}), // hangs
      logout: async () => { calls.push('old:logout'); },
    }),
  };
  const { runner, audits } = realRunner(current);
  const running = runner.submit('a', 'accounts', {});
  const queued = runner.submit('a', 'transactions', { account: '1234.56.78901', from: '2026-11-01', to: '2026-11-30' });
  await until(() => runner.get(running.id)?.state === 'running', 'accounts running');

  const s = new Sessions({
    connections: [conn('a')],
    runner,
    features: () => ['keepalive'],
    delay: clock.delay,
    audit: () => {},
    live: async () => ({
      solution: current.sol,
      clear: async () => { calls.push('clear'); },
      freshPage: async () => { calls.push('freshPage'); current.sol = fresh; return fresh; },
    }),
  });
  let result: unknown = null;
  s.signOutAll().then((v) => { result = v; });
  await settle();
  const q = runner.get(queued.id)!;
  assert.equal(q.state, 'failed');
  assert.equal(q.events.at(-1)?.message, CANCELLED);
  assert.ok(audits.some((e) => e.jobId === queued.id && e.outcome === 'cancelled'));

  // A job submitted during the sign-out waits for it.
  const later = runner.submit('a', 'status', {});

  await clock.advance(9_999);
  assert.equal(result, null);
  assert.equal(runner.get(running.id)!.state, 'running');
  assert.deepEqual(calls, [], 'nothing done while the running job has its 10 s');
  await clock.advance(1);
  await until(() => result !== null, 'sign-out finished');
  assert.equal(runner.get(running.id)!.state, 'interrupted');
  assert.ok(audits.some((e) => e.jobId === running.id && e.outcome === 'busy-timeout'));
  assert.deepEqual(result, [{ connection: 'a', logout: 'ok', cleared: true, loggedIn: false }]);

  const st = await runner.whenFinished(later.id);
  assert.equal(st.state, 'done');
  assert.deepEqual(calls, ['old:logout', 'clear', 'freshPage', 'fresh:isLoggedIn', 'fresh:isLoggedIn'],
    'the queued status job ran after the sign-out, on the fresh page');
});

test('signOutAll: a login that finishes during the wait is logged out, not skipped', async () => {
  const clock = new Clock();
  let release: () => void = () => {};
  const logouts: string[] = [];
  const current = {
    sol: stubSolution({
      login: () => new Promise<SessionInfo>((res) => { release = () => res(IN); }),
      logout: async () => { logouts.push('logout'); },
    }),
  };
  const { runner } = realRunner(current);
  await runner.whenFinished(runner.submit('a', 'logout', {}).id);
  assert.equal(runner.connectionStatus('a').state, 'logged-out');
  logouts.length = 0;
  const login = runner.submit('a', 'login', {});
  await until(() => runner.get(login.id)?.state === 'running', 'login running');

  const s = new Sessions({ connections: [conn('a')], runner, features: () => [], delay: clock.delay, audit: () => {}, live: async () => target({}, current.sol) });
  const p = s.signOutAll();
  await settle();
  release();
  const res = await p;
  assert.equal(runner.get(login.id)!.state, 'done');
  assert.deepEqual(res, [{ connection: 'a', logout: 'ok', cleared: true, loggedIn: false }]);
  assert.deepEqual(logouts, ['logout']);
});

test('signOutAll on an idle known logged-out connection skips the bank logout (real runner)', async () => {
  const clock = new Clock();
  const logouts: string[] = [];
  const current = { sol: stubSolution({ logout: async () => { logouts.push('logout'); } }) };
  const { runner } = realRunner(current);
  await runner.whenFinished(runner.submit('a', 'logout', {}).id);
  logouts.length = 0;
  const s = new Sessions({ connections: [conn('a')], runner, features: () => [], delay: clock.delay, audit: () => {}, live: async () => target({}, current.sol) });
  assert.deepEqual(await s.signOutAll(), [{ connection: 'a', logout: 'skipped', cleared: true, loggedIn: false }]);
  assert.deepEqual(logouts, []);
});

// --- re-tracking after a worker restart or a Chrome reconnect ---------------------

// A real runner wired like main.ts (status jobs go to onStatus), a memory
// store and the fake clock.
function retrack(sol: BankingSolution, saved: Record<string, SavedSession> = {}) {
  const clock = new Clock();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-'));
  const audits: AuditEntry[] = [];
  const store = { data: saved, load() { return structuredClone(this.data); }, save(d: Record<string, SavedSession>) { this.data = structuredClone(d); } };
  let s: Sessions | undefined;
  const runner = new JobRunner(path.join(root, 'jobs'), {
    connections: ['a'],
    solution: async () => sol,
    audit: (e) => audits.push(e),
    onEvent: (job, e) => {
      if (e.type === 'done' && job.action === 'status') s!.onStatus(job.connection, job.result as SessionInfo, job.id);
    },
  });
  s = new Sessions({ connections: [conn('a')], runner, live: async () => target({}, sol), features: () => ['keepalive'], audit: (e) => audits.push(e), delay: clock.delay, now: () => clock.now, store });
  return { s, runner, audits, store, clock };
}

function counting(over: Partial<BankingSolution> = {}) {
  const calls: string[] = [];
  const sol = stubSolution({
    isLoggedIn: async () => { calls.push('isLoggedIn'); return IN; },
    keepalive: async () => { calls.push('keepalive'); return IN; },
    logout: async () => { calls.push('logout'); },
    ...over,
  });
  return { sol, calls };
}

const outcomes = (audits: AuditEntry[]) => audits.filter((e) => e.action === 'session').map((e) => e.outcome);

test('restart with a saved logged-in session: status check on connect, tracking resumed with the old deadline, keepalive at once', async () => {
  const deadline = T0 + 100 * MIN;
  const { sol, calls } = counting();
  const { s, runner, audits, store, clock } = retrack(sol, { a: { deadline, bankSessionId: 'fake-session-1' } });
  clock.now = T0 + 60 * MIN; // worker restarted an hour into the session
  s.tick(clock.now);
  await settle();
  assert.deepEqual(calls, [], 'nothing before the browser is connected');
  assert.equal(s.deadline('a'), null);
  s.onConnected('a');
  await until(() => calls.includes('keepalive'), 'keepalive after the resume');
  assert.deepEqual(calls, ['isLoggedIn', 'keepalive']);
  assert.equal(s.deadline('a'), new Date(deadline).toISOString(), 'the original deadline, not a new 4 h');
  assert.equal(runner.connectionStatus('a').state, 'logged-in');
  assert.deepEqual(outcomes(audits), ['session-resumed']);
  const resumed = audits.find((e) => e.outcome === 'session-resumed')!;
  assert.equal(resumed.connection, 'a');
  assert.deepEqual(resumed.details, { deadline: new Date(deadline).toISOString() });
  assert.ok(typeof resumed.jobId === 'string');
  assert.equal(store.data.a.deadline, deadline, 'still saved with the same deadline');
  await settle();
  // Keepalives on the normal interval from here on.
  clock.now += 239_000;
  s.tick(clock.now);
  await settle();
  assert.equal(calls.filter((c) => c === 'keepalive').length, 1);
  clock.now += 1_000;
  s.tick(clock.now);
  await until(() => calls.filter((c) => c === 'keepalive').length === 2, 'second keepalive');
  await settle();
  // At the old deadline the worker logs out.
  clock.now = deadline;
  s.tick(clock.now);
  await until(() => calls.includes('logout'), 'max-session-time logout');
  assert.ok(audits.some((e) => e.outcome === 'max-session-time'));
  assert.deepEqual(store.data, {});
});

test('a saved session whose deadline passed while the worker was down is logged out after the check', async () => {
  const { sol, calls } = counting();
  const { s, audits, clock } = retrack(sol, { a: { deadline: T0, bankSessionId: 'fake-session-1' } });
  clock.now = T0 + MIN;
  s.onConnected('a');
  await until(() => calls.includes('logout'), 'logout');
  assert.deepEqual(calls, ['isLoggedIn', 'logout'], 'no keepalive');
  assert.ok(audits.some((e) => e.outcome === 'max-session-time'));
  assert.equal(s.deadline('a'), null);
});

test('no saved session (logged out or unknown before): no status check on connect or tick', async () => {
  const { sol, calls } = counting();
  const { s, audits, clock } = retrack(sol);
  s.onConnected('a');
  s.tick(clock.now + 30_000);
  await settle();
  assert.deepEqual(calls, []);
  assert.deepEqual(outcomes(audits), []);
});

test('saved sessions of unknown connections are ignored', async () => {
  const { sol, calls } = counting();
  const { s } = retrack(sol, { zz: { deadline: T0 + MIN, bankSessionId: null } });
  s.onConnected('a');
  await settle();
  assert.deepEqual(calls, []);
});

for (const [what, isLoggedIn] of [
  ['says logged out', async (): Promise<SessionInfo> => OUT],
  ['fails with Not logged in.', async (): Promise<SessionInfo> => { throw new Error('Not logged in.'); }],
] as const) {
  test(`the re-track check ${what}: not resumed, state logged-out, audited`, async () => {
    const { sol, calls } = counting({ isLoggedIn });
    const { s, runner, audits, store, clock } = retrack(sol, { a: { deadline: T0 + 100 * MIN, bankSessionId: 'fake-session-1' } });
    s.onConnected('a');
    await until(() => outcomes(audits).includes('session-not-resumed'), 'not resumed');
    assert.deepEqual(audits.find((e) => e.outcome === 'session-not-resumed')!.details, { reason: 'logged-out' });
    assert.equal(runner.connectionStatus('a').state, 'logged-out');
    assert.equal(s.deadline('a'), null);
    assert.deepEqual(store.data, {});
    s.tick(clock.now + 240_000);
    await settle();
    assert.deepEqual(calls, [], 'no keepalive, no second check');
  });
}

test('a re-track check failing otherwise is retried on the ticks, then given up (check-failed)', async () => {
  let n = 0;
  const { sol } = counting({ isLoggedIn: async () => { n++; throw new Error('Page crashed.'); } });
  const { s, audits, store, clock } = retrack(sol, { a: { deadline: T0 + 100 * MIN, bankSessionId: null } });
  s.onConnected('a');
  await until(() => n === 1, 'first check');
  await settle();
  s.tick(clock.now + 30_000);
  await until(() => n === 2, 'second check');
  await settle();
  assert.deepEqual(outcomes(audits), []);
  s.tick(clock.now + 60_000);
  await until(() => outcomes(audits).includes('session-not-resumed'), 'given up');
  assert.equal(n, 3);
  assert.deepEqual(audits.find((e) => e.outcome === 'session-not-resumed')!.details, { reason: 'check-failed' });
  assert.deepEqual(store.data, {});
});

test('Chrome lost and reconnected: keepalive stops, then the status check resumes tracking with the same deadline', async () => {
  const { sol, calls } = counting();
  const { s, runner, audits, store, clock } = retrack(sol);
  s.onLoggedIn('a', IN, T0);
  const deadline = s.deadline('a');
  assert.equal(store.data.a.deadline, T0 + 240 * MIN, 'saved at login');
  clock.now = T0 + 10 * MIN;
  runner.connectionLost('a');
  s.onConnectionLost('a');
  assert.equal(s.deadline('a'), null);
  assert.ok(audits.some((e) => e.outcome === 'session-lost' && (e.details as { by?: string })?.by === 'browser-lost'));
  s.tick(clock.now + 240_000);
  await settle();
  assert.deepEqual(calls, [], 'no keepalive and no check while the browser is gone');
  assert.equal(store.data.a.deadline, T0 + 240 * MIN, 'still saved, for a restart meanwhile');
  s.onConnected('a');
  await until(() => calls.includes('keepalive'), 'keepalive after the resume');
  assert.deepEqual(calls, ['isLoggedIn', 'keepalive']);
  assert.equal(s.deadline('a'), deadline);
  assert.equal(runner.connectionStatus('a').state, 'logged-in');
  assert.ok(outcomes(audits).includes('session-resumed'));
});

test('a login of the same bank session while waiting to be re-tracked keeps the deadline', async () => {
  const deadline = T0 + 100 * MIN;
  const { sol } = counting();
  const { s } = retrack(sol, { a: { deadline, bankSessionId: 'fake-session-1' } });
  s.onLoggedIn('a', IN, T0 + 60 * MIN);
  assert.equal(s.deadline('a'), new Date(deadline).toISOString());
  s.onLoggedIn('a', { ...IN, bankSessionId: 'fake-session-2' }, T0 + 70 * MIN);
  assert.equal(s.deadline('a'), new Date(T0 + 70 * MIN + 240 * MIN).toISOString(), 'a new session: a new deadline');
});

test('fileSessionStore: saves ISO deadlines, loads them back; a missing or bad file is empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-store-'));
  const file = path.join(dir, 'worker-state', 'sessions.json');
  const store = fileSessionStore(file);
  assert.deepEqual(store.load(), {});
  store.save({ a: { deadline: T0 + MIN, bankSessionId: 'fake-session-1' }, b: { deadline: T0, bankSessionId: null } });
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.sessions.a.deadline, new Date(T0 + MIN).toISOString());
  assert.deepEqual(store.load(), { a: { deadline: T0 + MIN, bankSessionId: 'fake-session-1' }, b: { deadline: T0, bankSessionId: null } });
  fs.writeFileSync(file, '{not json');
  assert.deepEqual(store.load(), {});
  fs.writeFileSync(file, JSON.stringify({ sessions: { a: { deadline: 'soon' } } }));
  assert.deepEqual(store.load(), {});
});
