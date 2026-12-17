import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendBalances, saveAccounts, saveTransactions, transactionsPath, withSourceFile } from '../src/store.ts';
import { JobRunner } from '../src/jobs.ts';
import type { Job } from '../src/jobs.ts';
import { setAuditDir } from '../src/audit.ts';
import type { BankingSolution, Transaction } from '../src/types.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'store-'));
const TX: Transaction = { id: 'fb-1', account: '1234.56.78901', date: '2026-11-03', amount: -249, currency: 'NOK', text: 'Fake Dagligvare AS', raw: { transactionId: 'fb-1' }, sourceFile: '' };

test('transactionsPath: plain segments only', () => {
  assert.equal(transactionsPath('fakebank', '1234.56.78901', '2026-11-01', '2026-11-30'), 'transactions/fakebank/1234.56.78901/2026-11-01_2026-11-30.json');
  for (const [acc, from, to] of [['../x', '2026-11-01', '2026-11-30'], ['1234..5', '2026-11-01', '2026-11-30'], ['a/b', '2026-11-01', '2026-11-30'],
    ['.hidden', '2026-11-01', '2026-11-30'], ['1234.56.78901', '2026-11-01/..', '2026-11-30'], ['1234.56.78901', '2026-11-01', 'x']]) {
    assert.throws(() => transactionsPath('fakebank', acc, from, to), /Bad parameter/, `${acc} ${from} ${to}`);
  }
  assert.throws(() => transactionsPath('../c', '1234.56.78901', '2026-11-01', '2026-11-30'), /Bad connection/);
});

test('saveTransactions writes the file that sourceFile names', () => {
  const dir = tmp();
  const rel = transactionsPath('fakebank', '1234.56.78901', '2026-11-01', '2026-11-30');
  const rows = withSourceFile([TX], rel);
  assert.equal(rows[0].sourceFile, rel);
  saveTransactions(dir, rel, { connection: 'fakebank', account: '1234.56.78901', from: '2026-11-01', to: '2026-11-30' }, rows, new Date('2026-11-22T10:00:00Z'));
  const saved = JSON.parse(fs.readFileSync(path.join(dir, rows[0].sourceFile), 'utf8'));
  assert.equal(saved.fetchedAt, '2026-11-22T10:00:00.000Z');
  assert.equal(saved.account, '1234.56.78901');
  assert.deepEqual(saved.transactions, rows);
});

test('appendBalances: one line per account with a balance', () => {
  const dir = tmp();
  const now = new Date('2026-11-22T10:00:00Z');
  const n = appendBalances(dir, 'fakebank', [
    { number: '1234.56.78901', name: 'Brukskonto', subject: 'privat', balance: 12345.67, currency: 'NOK' },
    { number: '1234.56.78902', name: 'Drift', subject: 'firma', balance: 2500, currency: 'NOK' },
    { number: '1234.56.78903', name: 'Ingen saldo', subject: 'firma' },
  ], now);
  appendBalances(dir, 'fakebank', [{ number: '1234.56.78901', name: 'Brukskonto', subject: 'privat', balance: 1, currency: 'NOK' }], now);
  assert.equal(n, 2);
  const lines = fs.readFileSync(path.join(dir, 'balances', 'fakebank.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines[0], { time: '2026-11-22T10:00:00.000Z', connection: 'fakebank', account: '1234.56.78901', balance: 12345.67, currency: 'NOK' });
  assert.equal(lines.length, 3);
});

test('saveAccounts: the last accounts result, replaced atomically', () => {
  const dir = tmp();
  const accounts = [
    { number: '1234.56.78901', name: 'Brukskonto', subject: 'privat' as const, balance: 12345.67, currency: 'NOK' },
    { number: '1234.56.78902', name: 'Drift', subject: 'firma' as const },
  ];
  const file = saveAccounts(dir, 'fakebank', accounts, new Date('2026-11-22T10:00:00Z'));
  assert.equal(file, path.join(dir, 'accounts', 'fakebank.json'));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { connection: 'fakebank', fetchedAt: '2026-11-22T10:00:00.000Z', accounts });
  saveAccounts(dir, 'fakebank', [accounts[1]], new Date('2026-11-23T10:00:00Z'));
  const again = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(again.fetchedAt, '2026-11-23T10:00:00.000Z');
  assert.deepEqual(again.accounts, [accounts[1]]);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'accounts')), ['fakebank.json']); // no tmp file left
  for (const bad of ['../x', 'a/b', '.x', 'Fake', '']) {
    assert.throws(() => saveAccounts(dir, bad, accounts), /Bad connection/, bad);
  }
});

async function finished(r: JobRunner, id: string): Promise<Job> {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const j = r.get(id);
    if (j && (j.state === 'done' || j.state === 'failed')) return j;
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error('job never finished');
}

test('the runner stores transactions and balances under dataDir', async () => {
  const root = tmp();
  setAuditDir(path.join(root, 'audit'));
  const sol = {
    id: 'stub', features: () => new Set(['transactions']), allowlist: () => [],
    transactions: async () => [TX, { ...TX, id: 'fb-2' }],
    accounts: async () => [{ number: '1234.56.78901', name: 'B', subject: 'privat', balance: 10, currency: 'NOK' }],
  } as unknown as BankingSolution;
  const r = new JobRunner(path.join(root, 'jobs'), { connections: ['fakebank'], solution: async () => sol, dataDir: root });
  const tx = await finished(r, r.submit('fakebank', 'transactions', { account: '1234.56.78901', from: '2026-11-01', to: '2026-11-30' }).id);
  assert.equal(tx.state, 'done');
  const rows = tx.result as Transaction[];
  assert.equal(rows.length, 2);
  assert.ok(rows.every((t) => t.sourceFile === 'transactions/fakebank/1234.56.78901/2026-11-01_2026-11-30.json'));
  assert.ok(fs.existsSync(path.join(root, rows[0].sourceFile)));
  const acc = await finished(r, r.submit('fakebank', 'accounts', {}).id);
  assert.equal(acc.state, 'done');
  assert.equal(fs.readFileSync(path.join(root, 'balances', 'fakebank.jsonl'), 'utf8').trim().split('\n').length, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'accounts', 'fakebank.json'), 'utf8'));
  assert.equal(saved.connection, 'fakebank');
  assert.deepEqual(saved.accounts, acc.result);
  assert.equal(typeof saved.fetchedAt, 'string');

  const bad = await finished(r, r.submit('fakebank', 'transactions', { account: '../../etc', from: '2026-11-01', to: '2026-11-30' }).id);
  assert.equal(bad.state, 'failed');
  assert.match(bad.events.at(-1)!.message!, /Bad parameter: account/);
});
