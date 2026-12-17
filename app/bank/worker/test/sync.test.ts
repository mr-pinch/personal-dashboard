import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HISTORY_FROM, SETTLE_DAYS, addDays, chunk, gaps, mergePeriods, missing, settleFrom, syncPlan } from '../src/sync.ts';
import { fetchedPeriods, saveTransactions, transactionsPath } from '../src/store.ts';
import { JobRunner } from '../src/jobs.ts';
import type { Job, SyncResult } from '../src/jobs.ts';
import { setAuditDir } from '../src/audit.ts';
import type { BankingSolution, Feature, SessionInfo, Transaction } from '../src/types.ts';

const TODAY = '2026-11-29';
const SETTLE = { from: '2026-10-30', to: TODAY };
const p = (from: string, to: string) => ({ from, to });
// The yearly history chunks [<year>-01-01, <year>-12-31], newest first.
const years = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => p(`${to - i}-01-01`, `${to - i}-12-31`));

test('constants', () => {
  assert.equal(HISTORY_FROM, '2000-01-01');
  assert.equal(SETTLE_DAYS, 30);
  assert.equal(addDays(TODAY, -SETTLE_DAYS), SETTLE.from);
  assert.equal(addDays('2026-02-28', 1), '2026-03-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
});

test('mergePeriods joins overlapping and back-to-back periods, skips bad ones', () => {
  assert.deepEqual(mergePeriods([p('2026-03-01', '2026-03-31'), p('2026-01-01', '2026-01-31'), p('2026-02-01', '2026-02-10'),
    p('2026-01-15', '2026-01-20'), p('2026-05-01', '2026-04-01'), p('x', '2026-01-01'), p('2026-02-30', '2026-03-01')]),
  [p('2026-01-01', '2026-02-10'), p('2026-03-01', '2026-03-31')]);
});

test('chunk: cut at each 1 January and at the given days', () => {
  assert.deepEqual(chunk([p('2024-11-15', '2026-02-10')]), [p('2024-11-15', '2024-12-31'), p('2025-01-01', '2025-12-31'), p('2026-01-01', '2026-02-10')]);
  assert.deepEqual(chunk([p('2026-01-01', '2026-11-29')], ['2026-10-30', '2026-01-01', '2027-03-01']), [p('2026-01-01', '2026-10-29'), p('2026-10-30', '2026-11-29')]);
  assert.deepEqual(chunk([p('2026-12-31', '2026-12-31')]), [p('2026-12-31', '2026-12-31')]);
});

test('plan: nothing fetched -> the settle window first, then all history by calendar year, newest first', () => {
  const plan = syncPlan([], TODAY);
  assert.deepEqual(plan, [SETTLE, p('2026-01-01', '2026-10-29'), ...years(2000, 2025)]);
  assert.deepEqual(missing([], TODAY), [p(HISTORY_FROM, '2026-10-29')]);
});

test('plan: complete history up to today -> only the settle window', () => {
  const f = [p(HISTORY_FROM, TODAY)];
  assert.deepEqual(syncPlan(f, TODAY), [SETTLE]);
  assert.deepEqual(gaps(f, TODAY), []);
  assert.deepEqual(missing(f, TODAY), []);
});

test('plan: a settle window across 1 January is two chunks, newest first', () => {
  assert.deepEqual(syncPlan([p(HISTORY_FROM, '2027-01-10')], '2027-01-10'), [p('2027-01-01', '2027-01-10'), p('2026-12-11', '2026-12-31')]);
});

test('plan: history missing, inner gap, tail gap; the settle window starts 30 days before the last covered day', () => {
  const f = [p('2025-01-01', '2025-06-30'), p('2025-08-01', '2026-09-30')];
  assert.equal(settleFrom(f, TODAY), '2026-08-31');
  assert.deepEqual(syncPlan(f, TODAY), [p('2026-08-31', TODAY), p('2025-07-01', '2025-07-31'), ...years(2000, 2024)]);
  assert.deepEqual(missing(f, TODAY), [p(HISTORY_FROM, '2024-12-31'), p('2025-07-01', '2025-07-31'), p('2026-10-01', '2026-10-29')]);
});

test('plan: after a long pause the 30 days before the last covered day are refetched too', () => {
  const f = [p(HISTORY_FROM, '2026-06-30')];
  assert.equal(settleFrom(f, TODAY), '2026-05-31');
  assert.deepEqual(syncPlan(f, TODAY), [p('2026-05-31', TODAY)]);
  assert.deepEqual(missing(f, TODAY), [p('2026-07-01', '2026-10-29')]);
});

test('plan: gaps inside the settle window are not fetched twice', () => {
  const f = [p(HISTORY_FROM, '2026-11-05'), p('2026-11-10', '2026-11-20')];
  assert.deepEqual(syncPlan(f, TODAY), [p('2026-10-21', TODAY)]);
  assert.deepEqual(missing(f, TODAY), []);
});

test('plan: a gap touching the settle window joins it, cut at the window start', () => {
  const f = [p(HISTORY_FROM, '2026-10-20'), p('2026-11-01', TODAY)];
  assert.deepEqual(syncPlan(f, TODAY), [SETTLE, p('2026-10-21', '2026-10-29')]);
  assert.deepEqual(missing(f, TODAY), [p('2026-10-21', '2026-10-29')]);
});

test('plan: history from before HISTORY_FROM counts as complete; future fetches ignored', () => {
  assert.deepEqual(syncPlan([p('1990-01-01', TODAY)], TODAY), [SETTLE]);
  assert.deepEqual(missing([p('1990-01-01', TODAY)], TODAY), []);
  assert.deepEqual(syncPlan([p('2027-01-01', '2027-02-01')], TODAY), syncPlan([], TODAY));
  assert.deepEqual(missing([p('2027-01-01', '2027-02-01')], TODAY), [p(HISTORY_FROM, '2026-10-29')]);
});

// --- the sync job ---------------------------------------------------------

const LOGGED_IN: SessionInfo = { loggedIn: true, expiresAt: null, bankSessionId: 'fake-session-1' };
const ACCOUNTS = [{ number: '1234.56.78901', name: 'Fake brukskonto' }, { number: '1234.56.78902', name: 'Fake drift' }];
const [A1, A2] = ACCOUNTS.map((a) => a.number);
const tx = (account: string, id: string, date: string): Transaction => ({ id, account, date, amount: -12.5, currency: 'NOK', text: 'Fake shop', raw: { id }, sourceFile: '' });

function setup(): { root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-'));
  setAuditDir(path.join(root, 'audit'));
  return { root };
}

function seed(root: string, account: string, from: string, to: string): void {
  saveTransactions(root, transactionsPath('fakebank', account, from, to), { connection: 'fakebank', account, from, to }, []);
}

function solution(calls: string[], over: Partial<BankingSolution> = {}, features: Feature[] = ['transactions']): BankingSolution {
  return {
    id: 'stub',
    features: () => new Set(features),
    allowlist: () => [],
    login: async () => LOGGED_IN,
    isLoggedIn: async () => LOGGED_IN,
    keepalive: async () => { calls.push('keepalive'); return LOGGED_IN; },
    logout: async () => {},
    accounts: async () => [],
    transactions: async (account, from, to) => {
      calls.push(`${account} ${from} ${to}`);
      return [tx(account, `${account}-${from}`, to)];
    },
    ...over,
  };
}

async function finished(r: JobRunner, id: string): Promise<Job> {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const j = r.get(id);
    if (j && ['done', 'failed', 'interrupted'].includes(j.state)) return j;
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error('job never finished');
}

function runner(root: string, sol: BankingSolution, extra: object = {}): JobRunner {
  return new JobRunner(path.join(root, 'jobs'), {
    connections: ['fakebank'], solution: async () => sol, dataDir: root,
    accounts: () => ACCOUNTS, now: () => new Date(`${TODAY}T12:00:00Z`), ...extra,
  });
}

function auditLines(root: string): Record<string, unknown>[] {
  const dir = path.join(root, 'audit');
  return fs.readdirSync(dir).flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)));
}

test('sync: each account in config order, its chunks newest first, each saved; progress n of m', async () => {
  const { root } = setup();
  seed(root, A1, HISTORY_FROM, '2026-09-30');
  seed(root, A2, HISTORY_FROM, '2025-12-31');
  const calls: string[] = [];
  const r = runner(root, solution(calls));
  const job = await finished(r, r.submit('fakebank', 'sync', {}).id);
  assert.equal(job.state, 'done');
  assert.deepEqual(calls, [`${A1} 2026-08-31 ${TODAY}`, `${A2} 2026-01-01 ${TODAY}`, `${A2} 2025-12-01 2025-12-31`]);
  const progress = job.events.filter((e) => e.type === 'progress').map((e) => e.message);
  assert.deepEqual(progress, [
    `Fake brukskonto ${A1}: 2026-08-31 – ${TODAY} (1 of 3)`,
    `Fake drift ${A2}: 2026-01-01 – ${TODAY} (2 of 3)`,
    `Fake drift ${A2}: 2025-12-01 – 2025-12-31 (3 of 3)`,
  ]);
  assert.deepEqual((job.result as SyncResult).accounts, [
    { account: A1, periods: 1, fetched: 1, transactions: 1, failed: [] },
    { account: A2, periods: 2, fetched: 2, transactions: 2, failed: [] },
  ]);
  const rel = transactionsPath('fakebank', A2, '2025-12-01', '2025-12-31');
  const saved = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
  assert.equal(saved.from, '2025-12-01');
  assert.equal(saved.transactions[0].sourceFile, rel);
  // A second sync only refetches the settle window.
  calls.length = 0;
  assert.equal((await finished(r, r.submit('fakebank', 'sync', {}).id)).state, 'done');
  assert.deepEqual(calls, [A1, A2].map((a) => `${a} ${SETTLE.from} ${TODAY}`));
});

test('sync: never fetched -> the settle window first, then history year by year', async () => {
  const { root } = setup();
  const calls: string[] = [];
  const r = runner(root, solution(calls), { accounts: () => [ACCOUNTS[0]] });
  const job = await finished(r, r.submit('fakebank', 'sync', {}).id);
  assert.equal(job.state, 'done');
  assert.equal(calls.length, 28);
  assert.deepEqual(calls.slice(0, 3), [`${A1} ${SETTLE.from} ${TODAY}`, `${A1} 2026-01-01 2026-10-29`, `${A1} 2025-01-01 2025-12-31`]);
  assert.equal(calls.at(-1), `${A1} 2000-01-01 2000-12-31`);
  assert.deepEqual(mergePeriods(fetchedPeriods(root, 'fakebank', A1)), [p(HISTORY_FROM, TODAY)]);
});

test('sync: rows saved without their details are counted (detailsMissing), only when there are any', async () => {
  const { root } = setup();
  seed(root, A1, HISTORY_FROM, TODAY);
  seed(root, A2, HISTORY_FROM, TODAY);
  const calls: string[] = [];
  const r = runner(root, solution(calls, {
    transactions: async (account, from, to) => (account === A1
      ? [{ ...tx(account, 'a', to), detailsMissing: true }, tx(account, 'b', to), { ...tx(account, 'c', to), detailsMissing: true }]
      : [tx(account, 'd', to)]),
  }));
  const job = await finished(r, r.submit('fakebank', 'sync', {}).id);
  assert.deepEqual((job.result as SyncResult).accounts, [
    { account: A1, periods: 1, fetched: 1, transactions: 3, failed: [], detailsMissing: 2 },
    { account: A2, periods: 1, fetched: 1, transactions: 1, failed: [] },
  ]);
  const saved = JSON.parse(fs.readFileSync(path.join(root, transactionsPath('fakebank', A1, SETTLE.from, TODAY)), 'utf8'));
  assert.deepEqual(saved.transactions.map((t: Transaction) => t.detailsMissing ?? false), [true, false, true]);
});

test('sync: a failed chunk is recorded and audited, the account goes on with its next chunk', async () => {
  const { root } = setup();
  seed(root, A1, HISTORY_FROM, '2025-12-31');
  seed(root, A2, HISTORY_FROM, TODAY);
  const calls: string[] = [];
  const sol = solution(calls, {
    transactions: async (account, from, to) => {
      calls.push(`${account} ${from} ${to}`);
      if (account === A1 && from === '2026-01-01') throw new Error('Too many pages of transactions from the bank.');
      return [];
    },
  });
  const r = runner(root, sol);
  const job = await finished(r, r.submit('fakebank', 'sync', {}).id);
  assert.equal(job.state, 'done');
  assert.deepEqual(calls, [`${A1} 2026-01-01 ${TODAY}`, `${A1} 2025-12-01 2025-12-31`, `${A2} ${SETTLE.from} ${TODAY}`]);
  const res = (job.result as SyncResult).accounts;
  assert.deepEqual(res[0], { account: A1, periods: 2, fetched: 1, transactions: 0, error: 'Too many pages of transactions from the bank.',
    failed: [{ from: '2026-01-01', to: TODAY, error: 'Too many pages of transactions from the bank.' }] });
  assert.equal(res[1].error, undefined);
  assert.ok(job.events.some((e) => e.type === 'progress' && e.message === `Fake brukskonto ${A1}: 2026-01-01 – ${TODAY} failed: Too many pages of transactions from the bank.`));
  const failed = auditLines(root).filter((l) => l.action === 'sync' && l.outcome === 'period-failed');
  assert.deepEqual(failed.map((l) => l.details), [{ account: A1, from: '2026-01-01', to: TODAY, message: 'Too many pages of transactions from the bank.' }]);
  assert.equal(fs.existsSync(path.join(root, transactionsPath('fakebank', A1, '2026-01-01', TODAY))), false);
  assert.equal(fs.existsSync(path.join(root, transactionsPath('fakebank', A1, '2025-12-01', '2025-12-31'))), true);
});

test('sync: one account failing entirely, the next still runs', async () => {
  const { root } = setup();
  seed(root, A1, HISTORY_FROM, TODAY);
  seed(root, A2, HISTORY_FROM, TODAY);
  const sol = solution([], { transactions: async (account) => { if (account === A1) throw new Error('The bank answered 500 for transactions.'); return []; } });
  const r = runner(root, sol);
  const job = await finished(r, r.submit('fakebank', 'sync', {}).id);
  assert.equal(job.state, 'done');
  const res = (job.result as SyncResult).accounts;
  assert.equal(res[0].error, 'The bank answered 500 for transactions.');
  assert.equal(res[0].fetched, 0);
  assert.equal(res[1].fetched, 1);
});

test('sync: "Not logged in." stops the whole sync, the job fails and the state is logged-out', async () => {
  const { root } = setup();
  seed(root, A1, HISTORY_FROM, '2025-12-31');
  const calls: string[] = [];
  const sol = solution(calls, { transactions: async (account, from, to) => { calls.push(`${account} ${from} ${to}`); throw new Error('Not logged in.'); } });
  const r = runner(root, sol);
  const job = await finished(r, r.submit('fakebank', 'sync', {}).id);
  assert.equal(job.state, 'failed');
  assert.equal(job.events.at(-1)!.message, 'Fetch all stopped: the bank session ended (Not logged in.). Log in and run Fetch all again.');
  assert.equal(calls.length, 1);
  assert.equal(r.connectionStatus('fakebank').state, 'logged-out');
});

test('sync: an in-sync keepalive that finds the session gone stops the sync', async () => {
  const { root } = setup();
  const calls: string[] = [];
  const sol = solution(calls, { keepalive: async () => ({ loggedIn: false, expiresAt: null, bankSessionId: null }) }, ['transactions', 'keepalive']);
  const r = runner(root, sol, { keepaliveSeconds: () => 0 });
  const job = await finished(r, r.submit('fakebank', 'sync', {}).id);
  assert.equal(job.state, 'failed');
  assert.match(job.events.at(-1)!.message!, /^Fetch all stopped: the bank session ended/);
  assert.equal(calls.length, 0);
});

test('sync: every account failing fails the job', async () => {
  const { root } = setup();
  seed(root, A1, HISTORY_FROM, TODAY);
  seed(root, A2, HISTORY_FROM, TODAY);
  const r = runner(root, solution([], { transactions: async () => { throw new Error('Nope.'); } }));
  const job = await finished(r, r.submit('fakebank', 'sync', {}).id);
  assert.equal(job.state, 'failed');
  assert.equal(job.events.at(-1)!.message, 'Fetch all failed for every account: Nope.');
});

test('sync: a listed account with no account number is skipped, one the bank refuses gets a note; neither fails the job', async () => {
  const { root } = setup();
  for (const a of [A1, A2]) seed(root, a, HISTORY_FROM, TODAY);
  const calls: string[] = [];
  const listed = [
    { number: A1, name: 'Fake brukskonto' },
    { number: '**** 1234', name: 'Fake pensjon' },
    { number: A2, name: 'Fake drift' },
  ];
  const r = runner(root, solution(calls, {
    accounts: async () => listed,
    transactions: async (account, from, to) => {
      calls.push(`${account} ${from} ${to}`);
      if (account === A2) throw new Error('The bank answered 400 for the transaction list.');
      return [tx(account, `${account}-${from}`, to)];
    },
  }));
  const job = await finished(r, r.submit('fakebank', 'sync', {}).id);
  assert.equal(job.state, 'done');
  const res = (job.result as SyncResult).accounts;
  assert.deepEqual(res.map((a) => [a.account, a.fetched, a.skipped ?? false]), [[A1, 1, false], ['**** 1234', 0, true], [A2, 0, false]]);
  assert.equal(res[1].note, 'Skipped: its number is not an account number. If this account is not needed, set "ignore": true for **** 1234 in the bank config.');
  assert.equal(res[2].note, `Nothing fetched (The bank answered 400 for the transaction list.). If this account is not needed, set "ignore": true for ${A2} in the bank config.`);
  assert.ok(!calls.some((c) => c.startsWith('****')));
  // Only accounts that cannot be fetched: the job fails, saying so.
  const r2 = runner(root, solution([], { accounts: async () => [{ number: '**** 1234', name: 'x' }] }), { accounts: () => [] });
  const j2 = await finished(r2, r2.submit('fakebank', 'sync', {}).id);
  assert.equal(j2.state, 'failed');
  assert.match(j2.events.at(-1)!.message!, /^Fetch all found nothing to fetch: Skipped: its number is not an account number\./);
});

test('sync: every account the bank lists (also unconfigured ones), then configured ones it did not list; the list saved', async () => {
  const { root } = setup();
  const A3 = '1234.56.78903';
  for (const a of [A1, A2, A3]) seed(root, a, HISTORY_FROM, TODAY);
  const calls: string[] = [];
  const listed = [
    { number: A1, name: 'Fake brukskonto', subject: 'privat' as const, balance: 1, currency: 'NOK' },
    { number: A3, name: 'Fake sparekonto (bank name)', balance: 2, currency: 'NOK' },
  ];
  const r = runner(root, solution(calls, { accounts: async () => listed }));
  const job = await finished(r, r.submit('fakebank', 'sync', {}).id);
  assert.equal(job.state, 'done');
  assert.deepEqual(calls, [A1, A3, A2].map((a) => `${a} ${SETTLE.from} ${TODAY}`));
  assert.deepEqual((job.result as SyncResult).accounts.map((a) => a.account), [A1, A3, A2]);
  assert.equal(job.events.filter((e) => e.type === 'progress')[1].message, `Fake sparekonto (bank name) ${A3}: ${SETTLE.from} – ${TODAY} (2 of 3)`);
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'accounts', 'fakebank.json'), 'utf8'));
  assert.deepEqual(saved.accounts.map((a: { number: string }) => a.number), [A1, A3]);
  assert.equal(fs.readFileSync(path.join(root, 'balances', 'fakebank.jsonl'), 'utf8').trim().split('\n').length, 2);
});

test('sync: the account list failing -> the configured accounts, with a progress line; "Not logged in." stops it', async () => {
  const { root } = setup();
  for (const a of [A1, A2]) seed(root, a, HISTORY_FROM, TODAY);
  const calls: string[] = [];
  const r = runner(root, solution(calls, { accounts: async () => { throw new Error('The bank answered 500 for the account list.'); } }));
  const job = await finished(r, r.submit('fakebank', 'sync', {}).id);
  assert.equal(job.state, 'done');
  assert.deepEqual(calls, [A1, A2].map((a) => `${a} ${SETTLE.from} ${TODAY}`));
  assert.equal(job.events.find((e) => e.type === 'progress')!.message, 'The account list failed: The bank answered 500 for the account list. Fetching the configured accounts.');
  const r2 = runner(root, solution(calls, { accounts: async () => { throw new Error('Not logged in.'); } }));
  const j2 = await finished(r2, r2.submit('fakebank', 'sync', {}).id);
  assert.equal(j2.state, 'failed');
  assert.match(j2.events.at(-1)!.message!, /^Fetch all stopped: the bank session ended \(Not logged in\.\)/);
});

test('sync: needs the transactions feature and configured accounts', async () => {
  const { root } = setup();
  const r1 = runner(root, solution([], {}, []));
  assert.equal((await finished(r1, r1.submit('fakebank', 'sync', {}).id)).events.at(-1)!.message, 'Not supported by fakebank.');
  const r2 = runner(root, solution([]), { accounts: () => [] });
  assert.equal((await finished(r2, r2.submit('fakebank', 'sync', {}).id)).events.at(-1)!.message, 'No accounts at fakebank: the bank listed none and none are configured.');
});

test('sync: params are dropped, so a second sync joins the first', async () => {
  const { root } = setup();
  const r = runner(root, solution([]), { accounts: () => [ACCOUNTS[0]] });
  seed(root, A1, HISTORY_FROM, TODAY);
  const j1 = r.submit('fakebank', 'sync', {});
  const j2 = r.submit('fakebank', 'sync', { account: A1 });
  assert.equal(j2.id, j1.id);
  assert.deepEqual(j2.params, {});
  await finished(r, j1.id);
});

test('sync: keepalive between chunks when the interval has passed; it sets lastKeepalive', async () => {
  const { root } = setup();
  seed(root, A1, HISTORY_FROM, TODAY);
  seed(root, A2, HISTORY_FROM, TODAY);
  const calls: string[] = [];
  const r = runner(root, solution(calls, {}, ['transactions', 'keepalive']), { keepaliveSeconds: () => 0 });
  assert.equal((await finished(r, r.submit('fakebank', 'sync', {}).id)).state, 'done');
  assert.deepEqual(calls.map((c) => c.split(' ')[0]), ['keepalive', A1, 'keepalive', A2]);
  assert.notEqual(r.connectionStatus('fakebank').lastKeepalive, null);
});

test('sync: runningAction is sync while it runs', async () => {
  const { root } = setup();
  seed(root, A1, HISTORY_FROM, TODAY);
  let release: () => void = () => {};
  const r = runner(root, solution([], { transactions: () => new Promise((res) => { release = () => res([]); }) }), { accounts: () => [ACCOUNTS[0]] });
  const j = r.submit('fakebank', 'sync', {});
  while (r.runningAction('fakebank') !== 'sync') await new Promise((res) => setTimeout(res, 5));
  await new Promise((res) => setTimeout(res, 20));
  release();
  await finished(r, j.id);
  assert.equal(r.runningAction('fakebank'), null);
});

test('sync: abandoned by sign out, no later chunk is fetched or saved', async () => {
  const { root } = setup();
  const calls: string[] = [];
  let release: () => void = () => {};
  const sol = solution(calls, {
    transactions: async (account, from, to) => {
      calls.push(`${account} ${from} ${to}`);
      await new Promise<void>((res) => { release = res; });
      return [tx(account, 'x', to)];
    },
  });
  const r = runner(root, sol);
  const job = r.submit('fakebank', 'sync', {});
  while (calls.length === 0) await new Promise((res) => setTimeout(res, 5));
  const fake = (ms: number) => new Promise<void>((res) => setTimeout(res, Math.min(ms, 10)));
  await r.emergency('fakebank', async () => 'ok', 0, fake);
  assert.equal((await finished(r, job.id)).state, 'interrupted');
  release();
  await new Promise((res) => setTimeout(res, 30));
  assert.equal(calls.length, 1);
  assert.equal(fs.existsSync(path.join(root, 'transactions')), false);
});
