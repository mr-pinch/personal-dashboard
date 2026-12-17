import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobRunner } from '../src/jobs.ts';
import type { Job } from '../src/jobs.ts';
import { setAuditDir } from '../src/audit.ts';
import type { BankingSolution, Feature, SessionInfo, Emit, Ask } from '../src/types.ts';

const SENTINEL = 'S3cret-sentinel';
const LOGGED_IN: SessionInfo = { loggedIn: true, expiresAt: null, bankSessionId: 'fake-session-1' };

function tmp(): { jobs: string; audit: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-'));
  const out = { jobs: path.join(root, 'jobs'), audit: path.join(root, 'audit') };
  setAuditDir(out.audit);
  return out;
}

function realDelay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Yields with setImmediate (never mocked here), so it works under fake
// setTimeout too.
async function waitState(runner: JobRunner, id: string, states: Job['state'][]): Promise<Job> {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const j = runner.get(id);
    if (j && states.includes(j.state)) return j;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`job ${id} never reached ${states.join('|')} (is ${runner.get(id)?.state})`);
}

type Spans = { name: string; start: number; end: number }[];

function stub(features: Feature[], over: Partial<BankingSolution> = {}, spans?: Spans, conn = 'a'): BankingSolution {
  const span = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      spans?.push({ name: `${conn}:${name}`, start, end: performance.now() });
    }
  };
  return {
    id: 'stub',
    features: () => new Set(features),
    allowlist: () => ['stub.test'],
    login: (_emit: Emit, _ask: Ask) => span('login', async () => { await realDelay(60); return LOGGED_IN; }),
    isLoggedIn: async () => LOGGED_IN,
    keepalive: async () => LOGGED_IN,
    logout: async () => {},
    accounts: () => span('accounts', async () => { await realDelay(30); return [{ number: '1234.56.78901', name: 'Fake brukskonto' }, { number: '1234.56.78902', name: 'Fake drift' }]; }),
    transactions: async () => [],
    ...over,
  };
}

function runnerWith(dirs: { jobs: string }, sols: Record<string, BankingSolution>): JobRunner {
  return new JobRunner(dirs.jobs, { connections: Object.keys(sols), solution: async (c) => sols[c] });
}

test('two submit(a, login) calls return the same id', async () => {
  const d = tmp();
  const r = runnerWith(d, { a: stub([]) });
  const j1 = r.submit('a', 'login', {});
  const j2 = r.submit('a', 'login', {});
  assert.equal(j1.id, j2.id);
  assert.match(j1.id, /^[a-z0-9-]+$/);
  await waitState(r, j1.id, ['done']);
  // Once finished, a new submit makes a new job.
  const j3 = r.submit('a', 'login', {});
  assert.notEqual(j3.id, j1.id);
  await waitState(r, j3.id, ['done']);
});

test('transactions dedupe on params: different accounts are separate serial jobs', async () => {
  const d = tmp();
  const spans: Spans = [];
  const sol = stub(['transactions'], {
    transactions: async (account) => {
      const start = performance.now();
      await realDelay(30);
      spans.push({ name: account, start, end: performance.now() });
      return [];
    },
  });
  const r = runnerWith(d, { a: sol });
  const p1 = { account: '1234.56.78901', from: '2026-01-01', to: '2026-01-31' };
  const p2 = { account: '1234.56.78902', from: '2026-01-01', to: '2026-01-31' };
  const j1 = r.submit('a', 'transactions', p1);
  const j2 = r.submit('a', 'transactions', p2);
  assert.notEqual(j1.id, j2.id);
  // Same params, keys in another order: the same job.
  assert.equal(r.submit('a', 'transactions', { to: p1.to, from: p1.from, account: p1.account }).id, j1.id);
  await waitState(r, j1.id, ['done']);
  await waitState(r, j2.id, ['done']);
  assert.deepEqual(spans.map((s) => s.name), [p1.account, p2.account]);
  assert.ok(spans[0].end <= spans[1].start, `overlap: ${JSON.stringify(spans)}`);
});

test('transactions job: only an account number the bank lists, never an ignored one (every bank, before its transactions()); saved under the list\'s spelling', async () => {
  const d = tmp();
  const asked: string[] = [];
  const sol = stub(['transactions'], {
    // A bank whose list leaves nothing out by itself (the job checks the config too).
    accounts: async () => [{ number: '1234.56.78901', name: 'Fake' }, { number: '1234.56.78909', name: 'Old' }],
    transactions: async (account) => { asked.push(account); return []; },
  });
  const r = new JobRunner(d.jobs, {
    connections: ['a'], solution: async () => sol,
    connection: () => ({ id: 'a', implementation: 'stub', accounts: [{ number: '12345678909', ignore: true }] }),
  });
  const run = async (account: string) => {
    const j = await waitState(r, r.submit('a', 'transactions', { account, from: '2026-01-01', to: '2026-01-31' }).id, ['done', 'failed']);
    return `${j.state}${j.state === 'failed' ? ': ' + j.events.at(-1)!.message : ''}`;
  };
  assert.equal(await run('1234.56.78901a'), 'failed: Bad parameter: account (an account number: digits, dots or spaces).');
  assert.equal(await run('x12345678901'), 'failed: Bad parameter: account (an account number: digits, dots or spaces).');
  assert.equal(await run('1234.56.78909'), 'failed: Account 1234.56.78909 is ignored in the config.');
  assert.equal(await run('5555.55.55555'), "failed: Account 5555.55.55555 is not in the bank's account list.");
  assert.deepEqual(asked, []);
  // Another spelling of a listed account: fetched under the list's spelling.
  const j = await waitState(r, r.submit('a', 'transactions', { account: '12345678901', from: '2026-01-01', to: '2026-01-31' }).id, ['done', 'failed']);
  assert.equal(j.state, 'done');
  assert.deepEqual(asked, ['1234.56.78901']);
  assert.equal((j.params as { account: string }).account, '1234.56.78901');
});

test('login and accounts on one connection run in order, never overlapping', async () => {
  const d = tmp();
  const spans: Spans = [];
  const r = runnerWith(d, { a: stub([], {}, spans) });
  const login = r.submit('a', 'login', {});
  const accounts = r.submit('a', 'accounts', {});
  assert.equal(r.get(accounts.id)?.state, 'queued');
  await waitState(r, accounts.id, ['done']);
  assert.equal(r.get(login.id)?.state, 'done');
  assert.deepEqual(spans.map((s) => s.name), ['a:login', 'a:accounts']);
  assert.ok(spans[0].end <= spans[1].start, `overlap: ${JSON.stringify(spans)}`);
  const le = r.get(login.id)!.events;
  const ae = r.get(accounts.id)!.events;
  assert.ok(le.at(-1)!.time <= ae[0].time);
});

test('jobs on different connections overlap', async () => {
  const d = tmp();
  const spans: Spans = [];
  const r = runnerWith(d, { a: stub([], {}, spans, 'a'), b: stub([], {}, spans, 'b') });
  const ja = r.submit('a', 'login', {});
  const jb = r.submit('b', 'login', {});
  await waitState(r, ja.id, ['done']);
  await waitState(r, jb.id, ['done']);
  const [sa, sb] = [spans.find((s) => s.name === 'a:login')!, spans.find((s) => s.name === 'b:login')!];
  assert.ok(sa.start < sb.end && sb.start < sa.end, `no overlap: ${JSON.stringify(spans)}`);
});

test('transactions without the feature fails with Not supported by a.', async () => {
  const d = tmp();
  let called = false;
  const r = runnerWith(d, { a: stub(['keepalive'], { transactions: async () => { called = true; return []; } }) });
  const j = r.submit('a', 'transactions', { account: '1234.56.78901', from: '2026-01-01', to: '2026-01-31' });
  const done = await waitState(r, j.id, ['failed']);
  assert.equal(done.events.at(-1)!.type, 'failed');
  assert.equal(done.events.at(-1)!.message, 'Not supported by a.');
  assert.equal(called, false);
});

test('a persisted running job becomes interrupted on startup, and is audited', () => {
  const d = tmp();
  fs.mkdirSync(d.jobs, { recursive: true });
  const old: Job = {
    id: 'old-job-1', connection: 'a', action: 'login', params: {}, state: 'running',
    events: [{ time: '2026-01-01T00:00:00.000Z', type: 'started' }], createdAt: '2026-01-01T00:00:00.000Z',
  };
  fs.writeFileSync(path.join(d.jobs, 'old-job-1.json'), JSON.stringify(old));
  const r = new JobRunner(d.jobs);
  const saved = JSON.parse(fs.readFileSync(path.join(d.jobs, 'old-job-1.json'), 'utf8'));
  assert.equal(saved.state, 'interrupted');
  assert.equal(saved.events.at(-1).type, 'interrupted');
  assert.equal(r.get('old-job-1')?.state, 'interrupted');
  const lines = fs.readdirSync(d.audit).flatMap((f) =>
    fs.readFileSync(path.join(d.audit, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)));
  assert.ok(lines.some((l) => l.action === 'job' && l.outcome === 'interrupted' && l.jobId === 'old-job-1' && l.connection === 'a'),
    JSON.stringify(lines));
});

test('typed input reaches the job but is written nowhere', async () => {
  const d = tmp();
  let got = '';
  const r = runnerWith(d, {
    a: stub([], {
      login: async (emit, ask) => {
        emit({ type: 'bankid-waiting', referenceWord: 'blå hest' });
        got = await ask('password', 'Passord');
        return LOGGED_IN;
      },
    }),
  });
  const j = r.submit('a', 'login', {});
  await waitState(r, j.id, ['running']);
  for (let i = 0; i < 2000 && !r.get(j.id)!.events.some((e) => e.type === 'input-needed'); i++) {
    await new Promise((res) => setImmediate(res));
  }
  const need = r.get(j.id)!.events.find((e) => e.type === 'input-needed')!;
  assert.deepEqual({ kind: need.kind, prompt: need.prompt }, { kind: 'password', prompt: 'Passord' });
  assert.equal(r.provideInput(j.id, SENTINEL), 'ok');
  assert.equal(r.provideInput(j.id, SENTINEL), 'not-waiting');
  const done = await waitState(r, j.id, ['done']);
  assert.equal(got, SENTINEL);
  const given = done.events.find((e) => e.type === 'input-given')!;
  assert.equal(given.kind, 'password');
  assert.ok(!JSON.stringify(done).includes(SENTINEL));
  const jobFile = fs.readFileSync(path.join(d.jobs, `${j.id}.json`), 'utf8');
  assert.ok(!jobFile.includes(SENTINEL));
  const auditText = fs.readdirSync(d.audit).map((f) => fs.readFileSync(path.join(d.audit, f), 'utf8')).join('');
  assert.ok(auditText.includes('input given (password)'), auditText);
  assert.ok(!auditText.includes(SENTINEL));
});

test('an exception carrying the typed value is redacted', async () => {
  const d = tmp();
  const r = runnerWith(d, {
    a: stub([], {
      login: async (_emit, ask) => {
        const v = await ask('one-time-code', 'Engangskode');
        throw new Error(`bank refused ${v}`);
      },
    }),
  });
  const j = r.submit('a', 'login', {});
  for (let i = 0; i < 2000 && !r.get(j.id)!.events.some((e) => e.type === 'input-needed'); i++) {
    await new Promise((res) => setImmediate(res));
  }
  assert.equal(r.provideInput(j.id, SENTINEL), 'ok');
  const failed = await waitState(r, j.id, ['failed']);
  assert.ok(!JSON.stringify(failed).includes(SENTINEL), JSON.stringify(failed));
  assert.ok(!fs.readFileSync(path.join(d.jobs, `${j.id}.json`), 'utf8').includes(SENTINEL));
  const auditText = fs.readdirSync(d.audit).map((f) => fs.readFileSync(path.join(d.audit, f), 'utf8')).join('');
  assert.ok(!auditText.includes(SENTINEL));
});

test('an error message with the value JSON- or form-encoded is redacted', async () => {
  const HARD = `Hemm "el\\ig!'(1)~ x`;
  const d = tmp();
  const r = runnerWith(d, {
    a: stub([], {
      login: async (_emit, ask) => {
        const v = await ask('password', 'Passord');
        throw new Error(`bank said ${JSON.stringify({ pw: v })} / ${new URLSearchParams({ pw: v })}`);
      },
    }),
  });
  const j = r.submit('a', 'login', {});
  for (let i = 0; i < 2000 && !r.get(j.id)!.events.some((e) => e.type === 'input-needed'); i++) {
    await new Promise((res) => setImmediate(res));
  }
  r.provideInput(j.id, HARD);
  const failed = await waitState(r, j.id, ['failed']);
  assert.equal(failed.events.at(-1)!.message, 'bank said {"pw":"[redacted]"} / pw=[redacted]');
  const all = fs.readFileSync(path.join(d.jobs, `${j.id}.json`), 'utf8')
    + fs.readdirSync(d.audit).map((f) => fs.readFileSync(path.join(d.audit, f), 'utf8')).join('');
  for (const v of [HARD, JSON.stringify(HARD).slice(1, -1), new URLSearchParams({ x: HARD }).toString().slice(2)]) {
    assert.ok(!all.includes(v), v);
  }
});

test('with no input the job fails after 120 s', async () => {
  const d = tmp();
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const r = runnerWith(d, {
      a: stub([], { login: async (_emit, ask) => { await ask('password', 'Passord'); return LOGGED_IN; } }),
    });
    const j = r.submit('a', 'login', {});
    for (let i = 0; i < 2000 && !r.get(j.id)!.events.some((e) => e.type === 'input-needed'); i++) {
      await new Promise((res) => setImmediate(res));
    }
    mock.timers.tick(119_999);
    for (let i = 0; i < 50; i++) await new Promise((res) => setImmediate(res));
    assert.equal(r.get(j.id)!.state, 'running');
    mock.timers.tick(1);
    const failed = await waitState(r, j.id, ['failed']);
    assert.equal(failed.events.at(-1)!.message, 'No input within 2 minutes.');
    assert.equal(r.provideInput(j.id, SENTINEL), 'not-waiting');
  } finally {
    mock.timers.reset();
  }
});

test('provideInput on a job that is not waiting', async () => {
  const d = tmp();
  const r = runnerWith(d, { a: stub([]) });
  const j = r.submit('a', 'login', {});
  assert.equal(r.provideInput(j.id, 'x'), 'not-waiting');
  await waitState(r, j.id, ['done']);
  assert.equal(r.provideInput(j.id, 'x'), 'not-waiting');
  assert.equal(r.provideInput('no-such-job', 'x'), 'not-waiting');
});

test('connection status follows login, status and logout jobs', async () => {
  const d = tmp();
  const r = runnerWith(d, { a: stub([]) });
  assert.equal(r.connectionStatus('a').state, 'unknown');
  await waitState(r, r.submit('a', 'login', {}).id, ['done']);
  assert.equal(r.connectionStatus('a').state, 'logged-in');
  assert.deepEqual(r.connectionStatus('a').session, LOGGED_IN);
  await waitState(r, r.submit('a', 'logout', {}).id, ['done']);
  assert.equal(r.connectionStatus('a').state, 'logged-out');
  await waitState(r, r.submit('a', 'status', {}).id, ['done']);
  assert.equal(r.connectionStatus('a').state, 'logged-in');
});

test('connectionLost: the running job ends interrupted (audited), state unknown; the next job runs', async () => {
  const d = tmp();
  const audits: { outcome: string; jobId?: string; details?: unknown }[] = [];
  let release: () => void = () => {};
  const sol = stub([], { login: () => new Promise<SessionInfo>((res) => { release = () => res(LOGGED_IN); }) });
  const r = new JobRunner(d.jobs, { connections: ['a'], solution: async () => sol, audit: (e) => audits.push(e) });
  await waitState(r, r.submit('a', 'status', {}).id, ['done']);
  assert.equal(r.connectionStatus('a').state, 'logged-in');
  const login = r.submit('a', 'login', {});
  await waitState(r, login.id, ['running']);
  r.connectionLost('a');
  const j = await waitState(r, login.id, ['interrupted']);
  assert.match(j.events.at(-1)!.message!, /connection to Chrome was lost/);
  assert.ok(audits.some((e) => e.jobId === login.id && e.outcome === 'interrupted'));
  assert.equal(r.connectionStatus('a').state, 'unknown');
  assert.equal(r.connectionStatus('a').session, null);
  release(); // the old run finishing late changes nothing
  await waitState(r, r.submit('a', 'status', {}).id, ['done']);
  assert.equal(r.connectionStatus('a').state, 'logged-in');
  assert.equal(r.get(login.id)!.state, 'interrupted');
});

test('connectionLost just after the page call failed: interrupted, not failed (lostGraceMs)', async () => {
  const d = tmp();
  let fail: (e: Error) => void = () => {};
  const sol = stub([], { login: () => new Promise<SessionInfo>((_res, rej) => { fail = rej; }) });
  const r = new JobRunner(d.jobs, { connections: ['a'], solution: async () => sol, lostGraceMs: 50 });
  const login = r.submit('a', 'login', {});
  await waitState(r, login.id, ['running']);
  fail(new Error('Target page, context or browser has been closed'));
  await realDelay(5);
  r.connectionLost('a');
  assert.equal((await waitState(r, login.id, ['interrupted', 'failed'])).state, 'interrupted');
  // A plain failure (browser still there) is still failed, after the grace.
  const st = stub([], { isLoggedIn: async () => { throw new Error('bank said no'); } });
  const r2 = new JobRunner(tmp().jobs, { connections: ['a'], solution: async () => st, lostGraceMs: 50 });
  assert.equal((await waitState(r2, r2.submit('a', 'status', {}).id, ['interrupted', 'failed'])).state, 'failed');
});

test('a failing job-file and audit writer never wedges the queue', async () => {
  const d = tmp();
  let failWrites = true;
  let failAudits = 3;
  const r = new JobRunner(d.jobs, {
    connections: ['a'],
    solution: async () => stub([]),
    writeJobFile: (file, text) => {
      if (failWrites) throw new Error('disk full');
      fs.writeFileSync(file, text);
    },
    audit: () => {
      if (failAudits-- > 0) throw new Error('disk full');
    },
  });
  const j1 = r.submit('a', 'login', {});
  const j2 = r.submit('a', 'accounts', {});
  const done1 = await waitState(r, j1.id, ['done', 'failed']);
  assert.equal(done1.state, 'done');
  failWrites = false;
  const done2 = await waitState(r, j2.id, ['done']);
  assert.equal(done2.state, 'done');
  assert.ok(fs.existsSync(path.join(d.jobs, `${j2.id}.json`)));
  // The dedupe entry was cleared: a new login is a new job.
  assert.notEqual(r.submit('a', 'login', {}).id, j1.id);
});

test('a throwing audit in the input timeout does not crash, the job still fails', async () => {
  const d = tmp();
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const r = new JobRunner(d.jobs, {
      connections: ['a'],
      solution: async () => stub([], { login: async (_e, ask) => { await ask('password', 'Passord'); return LOGGED_IN; } }),
      audit: (e) => { if (e.outcome === 'timeout') throw new Error('disk full'); },
    });
    const j = r.submit('a', 'login', {});
    for (let i = 0; i < 2000 && !r.get(j.id)!.events.some((e) => e.type === 'input-needed'); i++) {
      await new Promise((res) => setImmediate(res));
    }
    assert.doesNotThrow(() => mock.timers.tick(120_000));
    const failed = await waitState(r, j.id, ['failed']);
    assert.equal(failed.events.at(-1)!.message, 'No input within 2 minutes.');
  } finally {
    mock.timers.reset();
  }
});

test('the input timeout fails the job even if the implementation swallows it and hangs', async () => {
  const d = tmp();
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const r = runnerWith(d, {
      a: stub([], {
        login: async (_e, ask) => {
          try { await ask('one-time-code', 'Kode'); } catch { /* swallowed */ }
          await new Promise(() => {}); // never ends
          return LOGGED_IN;
        },
      }),
    });
    const j = r.submit('a', 'login', {});
    for (let i = 0; i < 2000 && !r.get(j.id)!.events.some((e) => e.type === 'input-needed'); i++) {
      await new Promise((res) => setImmediate(res));
    }
    mock.timers.tick(120_000);
    const failed = await waitState(r, j.id, ['failed']);
    assert.equal(failed.events.at(-1)!.message, 'No input within 2 minutes.');
  } finally {
    mock.timers.reset();
  }
});

test('connection status is set from the redacted SessionInfo', async () => {
  const d = tmp();
  const r = runnerWith(d, {
    a: stub([], {
      login: async (_e, ask) => {
        const v = await ask('text', 'Brukernavn');
        return { loggedIn: true, expiresAt: null, bankSessionId: `sess-${v}` };
      },
    }),
  });
  const j = r.submit('a', 'login', {});
  for (let i = 0; i < 2000 && !r.get(j.id)!.events.some((e) => e.type === 'input-needed'); i++) {
    await new Promise((res) => setImmediate(res));
  }
  r.provideInput(j.id, SENTINEL);
  await waitState(r, j.id, ['done']);
  const s = r.connectionStatus('a');
  assert.equal(s.state, 'logged-in');
  assert.ok(!JSON.stringify(s).includes(SENTINEL), JSON.stringify(s));
});

test('unknown connection is refused at submit', () => {
  const d = tmp();
  const r = runnerWith(d, { a: stub([]) });
  assert.throws(() => r.submit('zz', 'login', {}), /Unknown connection/);
});

test('keepalive is an internal job: not a user action, sets lastKeepalive and the session', async () => {
  const d = tmp();
  const expiresAt = Date.UTC(2026, 10, 21, 9, 0, 0);
  const r = runnerWith(d, { a: stub(['keepalive'], { keepalive: async () => ({ loggedIn: true, expiresAt, bankSessionId: 'fake-session-1' }) }) });
  assert.throws(() => r.submit('a', 'keepalive' as never, {}), /Unknown action/);
  const job = await r.submitInternal('a', 'keepalive');
  assert.equal(job.state, 'done');
  assert.equal(job.action, 'keepalive');
  const s = r.connectionStatus('a');
  assert.equal(s.state, 'logged-in');
  assert.equal(s.session?.expiresAt, expiresAt);
  assert.ok(s.lastKeepalive !== null && Date.now() - Date.parse(s.lastKeepalive) < 5000);
});

test('keepalive without the feature fails; loggedIn false sets logged-out', async () => {
  const d = tmp();
  const r = runnerWith(d, { a: stub([]), b: stub(['keepalive'], { keepalive: async () => ({ loggedIn: false, expiresAt: null, bankSessionId: null }) }) });
  assert.equal((await r.submitInternal('a', 'keepalive')).state, 'failed');
  assert.equal((await r.submitInternal('b', 'keepalive')).state, 'done');
  assert.equal(r.connectionStatus('b').state, 'logged-out');
  assert.equal(r.connectionStatus('b').lastKeepalive, null);
});

test('exclusive() waits for the running job and holds the queue; recordSession sets the state', async () => {
  const d = tmp();
  const spans: Spans = [];
  const r = runnerWith(d, { a: stub([], {}, spans) });
  r.submit('a', 'login', {});
  const ex = r.exclusive('a', async () => {
    const start = performance.now();
    await realDelay(40);
    spans.push({ name: 'a:exclusive', start, end: performance.now() });
    return 'ok';
  });
  const acc = r.submit('a', 'accounts', {});
  assert.equal(await ex, 'ok');
  await waitState(r, acc.id, ['done']);
  const by = (n: string) => spans.find((s) => s.name === n)!;
  assert.ok(by('a:login').end <= by('a:exclusive').start, 'after the login');
  assert.ok(by('a:exclusive').end <= by('a:accounts').start, 'before the queued accounts job');
  await assert.rejects(r.exclusive('a', async () => { throw new Error('boom'); }), /boom/);
  r.recordSession('a', { loggedIn: false, expiresAt: null, bankSessionId: null });
  assert.equal(r.connectionStatus('a').state, 'logged-out');
  assert.throws(() => r.exclusive('zz', async () => 1), /Unknown connection/);
});

test('a job failing with Not logged in. sets the connection logged out', async () => {
  const d = tmp();
  const r = runnerWith(d, { a: stub(['transactions'], { transactions: async () => { throw new Error('Not logged in.'); } }) });
  await waitState(r, r.submit('a', 'login', {}).id, ['done']);
  assert.equal(r.connectionStatus('a').state, 'logged-in');
  await waitState(r, r.submit('a', 'transactions', { account: '1234.56.78901', from: '2026-01-01', to: '2026-01-31' }).id, ['failed']);
  assert.equal(r.connectionStatus('a').state, 'logged-out');
});
