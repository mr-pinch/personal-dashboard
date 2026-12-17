// What the worker keeps from jobs, under the bank data dir (/bank-data):
//   transactions/<connection>/<account>/<from>_<to>.json   one file per fetch
//   balances/<connection>.jsonl   {time, connection, account, balance, currency}
//                                 per account per accounts job (checkpoints)
//   accounts/<connection>.json    {connection, fetchedAt, accounts} the last
//                                 accounts job's result (replaced each time)
// Each transaction's sourceFile is its file's path relative to the data dir.
import fs from 'node:fs';
import path from 'node:path';
import type { Account, Transaction } from './types.ts';

const CONNECTION_RE = /^[a-z0-9][a-z0-9-]*$/;
const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Relative path of a transactions fetch; throws on anything that is not a
// plain path segment (the params come from the API).
export function transactionsPath(connection: string, account: string, from: string, to: string): string {
  if (!CONNECTION_RE.test(connection)) throw new Error('Bad connection id.');
  if (!ACCOUNT_RE.test(account) || account.includes('..')) throw new Error('Bad parameter: account.');
  if (!DATE_RE.test(from)) throw new Error('Bad parameter: from (YYYY-MM-DD).');
  if (!DATE_RE.test(to)) throw new Error('Bad parameter: to (YYYY-MM-DD).');
  return path.posix.join('transactions', connection, account, `${from}_${to}.json`);
}

// The periods already fetched for an account: from the file names
// (<from>_<to>.json, written by saveTransactions). Only regular files.
export function fetchedPeriods(dataDir: string, connection: string, account: string): { from: string; to: string }[] {
  const dir = path.join(dataDir, path.posix.dirname(transactionsPath(connection, account, '2000-01-01', '2000-01-01')));
  let names: string[];
  try {
    if (!fs.lstatSync(dir).isDirectory()) return []; // not a symlink either
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: { from: string; to: string }[] = [];
  for (const name of names) {
    const m = /^(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})\.json$/.exec(name);
    if (!m) continue;
    try {
      if (!fs.lstatSync(path.join(dir, name)).isFile()) continue;
    } catch {
      continue;
    }
    out.push({ from: m[1], to: m[2] });
  }
  return out;
}

// The rows saved for an account by fetches whose period overlaps [from, to]
// (the files fetchedPeriods() lists), newest file first (fetchedAt, else
// mtime). Unreadable files are skipped. Read only, for reuse (sparebank1
// details); the PHP side does the real merging.
export function savedTransactions(dataDir: string, connection: string, account: string, from: string, to: string): unknown[] {
  const files: { rows: unknown[]; at: number }[] = [];
  for (const p of fetchedPeriods(dataDir, connection, account)) {
    if (p.to < from || p.from > to) continue;
    const file = path.join(dataDir, transactionsPath(connection, account, p.from, p.to));
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile()) continue;
      const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as { fetchedAt?: unknown; transactions?: unknown };
      if (!Array.isArray(doc.transactions)) continue;
      const at = typeof doc.fetchedAt === 'string' && !Number.isNaN(Date.parse(doc.fetchedAt)) ? Date.parse(doc.fetchedAt) : st.mtimeMs;
      files.push({ rows: doc.transactions, at });
    } catch {
      continue;
    }
  }
  return files.sort((a, b) => b.at - a.at).flatMap((f) => f.rows);
}

export function withSourceFile(rows: Transaction[], rel: string): Transaction[] {
  return rows.map((t) => ({ ...t, sourceFile: rel }));
}

export function saveTransactions(dataDir: string, rel: string, meta: { connection: string; account: string; from: string; to: string }, rows: Transaction[], now = new Date()): void {
  const file = path.join(dataDir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...meta, fetchedAt: now.toISOString(), transactions: rows }, null, 1) + '\n');
  fs.renameSync(tmp, file);
}

export function appendBalances(dataDir: string, connection: string, accounts: Account[], now = new Date()): number {
  if (!CONNECTION_RE.test(connection)) throw new Error('Bad connection id.');
  const lines = accounts
    .filter((a) => typeof a.balance === 'number')
    .map((a) => JSON.stringify({ time: now.toISOString(), connection, account: a.number, balance: a.balance, currency: a.currency ?? null }) + '\n');
  if (lines.length === 0) return 0;
  const dir = path.join(dataDir, 'balances');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `${connection}.jsonl`), lines.join(''));
  return lines.length;
}

// The last accounts job's result, replaced each time (tmp + rename like
// saveTransactions): PHP lists the accounts from it while signed out.
export function saveAccounts(dataDir: string, connection: string, accounts: Account[], now = new Date()): string {
  if (!CONNECTION_RE.test(connection)) throw new Error('Bad connection id.');
  const file = path.join(dataDir, 'accounts', `${connection}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ connection, fetchedAt: now.toISOString(), accounts }, null, 1) + '\n');
  fs.renameSync(tmp, file);
  return file;
}
