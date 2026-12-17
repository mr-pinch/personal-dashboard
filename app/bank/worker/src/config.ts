// Bank connections config (/config/config.json, from data/bank/config.json).
// See config.example.json for the shape. loadConfig() validates it and
// throws with the offending path, e.g. "connections[0].accounts[0].subject".
import fs from 'node:fs';
import type { Subject } from './types.ts';
import { isAllowed, isValidAllowEntry, normalizeHost } from './proxy/allowlist.ts';
import { accountKeyOf } from './accounts.ts';

// The bank lists its accounts itself (accounts()); config only adds to them:
// name (overrides the bank's), subject (what it is for: only accounts with
// one can pay eFakturas), paysEfaktura (when a connection has several
// accounts with one subject, the one that pays that subject's eFakturas, else
// the first; needs a subject), ignore (true: left out of the account list,
// transactions and Fetch all; takes no subject or paysEfaktura).
export type ConfigAccount = { number: string; name?: string; subject?: Subject; paysEfaktura?: boolean; ignore?: boolean };
export type Connection = {
  id: string;
  implementation: string;
  accounts: ConfigAccount[];
  maxSessionMinutes?: number; // else the implementation's, else 240 (4 h)
  keepaliveSeconds?: number;  // default 240 (4 min), at least 30
  // Pay job limits (payments.ts): one payment / one batch at most this
  // many NOK, else refused before anything is registered. Defaults 50 000
  // and 100 000.
  maxPaymentNok?: number;
  maxBatchNok?: number;
  // A pay job started over MCP (params origin 'mcp'): each payment AND the
  // batch sum at most this many NOK (and within the two above). Default 10 000.
  maxMcpPaymentNok?: number;
  // MCP-started payments of this connection in any 24 hours (markers with
  // origin mcp, paid or unknown): at most this many NOK. Default 20 000.
  maxMcpDailyNok?: number;
  // implementation "explore" only (laptop spikes, dev-up.sh --explore):
  startUrl?: string;          // https, its host on the allowlist
  allowlist?: string[];       // hosts / *.domain, proxy allowlist rules
};
export type ParseOptions = {
  // PD_BANK_EXPLORE=1 on bank-worker (dev-up.sh --explore only, never in
  // production): without it an explore connection is a config error.
  allowExplore?: boolean;
  // Test only (PD_BANK_EXPLORE_ALLOW_HTTP_FOR_TESTS=1): an explore startUrl
  // may be http (the fake bank).
  allowHttpStartUrl?: boolean;
};
export type Config = { connections: Connection[]; debug: boolean };

const SUBJECTS: Subject[] = ['privat', 'firma', 'firma2'];
// Same rule as chrome/start.sh: ids name profile dirs and file names.
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '';
}

export function parseConfig(data: unknown, source = 'config', opts: ParseOptions = {}): Config {
  const bad = (path: string, why: string): never => {
    throw new Error(`${source}: ${path}: ${why}`);
  };
  if (!isObject(data)) bad('(top level)', 'must be an object');
  const top = data as Record<string, unknown>;
  if (top.debug !== undefined && typeof top.debug !== 'boolean') bad('debug', 'must be true or false');
  if (!Array.isArray(top.connections) || top.connections.length === 0) bad('connections', 'must be a non-empty array');

  const seen = new Set<string>();
  const connections = (top.connections as unknown[]).map((c, i): Connection => {
    const p = `connections[${i}]`;
    if (!isObject(c)) bad(p, 'must be an object');
    const conn = c as Record<string, unknown>;
    if (typeof conn.id !== 'string' || !ID_RE.test(conn.id)) bad(`${p}.id`, 'must match [a-z0-9][a-z0-9-]*');
    // "manual" is the app's URL segment for manual invoices (no bank).
    else if (conn.id === 'manual') bad(`${p}.id`, 'must not be "manual" (reserved for manual invoices)');
    const id = conn.id as string;
    if (seen.has(id)) bad(`${p}.id`, `duplicate id "${id}"`);
    seen.add(id);
    if (!nonEmptyString(conn.implementation)) bad(`${p}.implementation`, 'must be a non-empty string');
    if (conn.maxSessionMinutes !== undefined
        && (typeof conn.maxSessionMinutes !== 'number' || !Number.isFinite(conn.maxSessionMinutes) || conn.maxSessionMinutes <= 0)) {
      bad(`${p}.maxSessionMinutes`, 'must be a positive number');
    }
    if (conn.keepaliveSeconds !== undefined
        && (typeof conn.keepaliveSeconds !== 'number' || !Number.isFinite(conn.keepaliveSeconds) || conn.keepaliveSeconds < 30)) {
      bad(`${p}.keepaliveSeconds`, 'must be a number of at least 30');
    }
    for (const k of ['maxPaymentNok', 'maxBatchNok', 'maxMcpPaymentNok', 'maxMcpDailyNok'] as const) {
      const v = conn[k];
      if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v <= 0)) bad(`${p}.${k}`, 'must be a positive number');
    }
    const explore = conn.implementation === 'explore';
    if (explore && opts.allowExplore !== true) {
      bad(`${p}.implementation`, 'explore is laptop-only (dev-up.sh --explore); the worker needs PD_BANK_EXPLORE=1 for it');
    }
    const rawAccounts = explore && conn.accounts === undefined ? [] : conn.accounts; // explore: may be left out
    if (!Array.isArray(rawAccounts)) bad(`${p}.accounts`, 'must be an array');
    const numbers = new Set<string>(); // digits: one entry per account
    const accounts = (rawAccounts as unknown[]).map((a, j): ConfigAccount => {
      const ap = `${p}.accounts[${j}]`;
      if (!isObject(a)) bad(ap, 'must be an object');
      const acc = a as Record<string, unknown>;
      if (!nonEmptyString(acc.number)) bad(`${ap}.number`, 'must be a non-empty string');
      if (acc.name !== undefined && !nonEmptyString(acc.name)) bad(`${ap}.name`, 'must be a non-empty string when given');
      if (acc.subject !== undefined && !SUBJECTS.includes(acc.subject as Subject)) bad(`${ap}.subject`, `must be one of ${SUBJECTS.join(', ')}`);
      if (acc.paysEfaktura !== undefined && typeof acc.paysEfaktura !== 'boolean') bad(`${ap}.paysEfaktura`, 'must be true or false');
      if (acc.paysEfaktura === true && acc.subject === undefined) bad(`${ap}.paysEfaktura`, 'needs a subject');
      if (acc.ignore !== undefined && typeof acc.ignore !== 'boolean') bad(`${ap}.ignore`, 'must be true or false');
      if (acc.ignore === true && (acc.subject !== undefined || acc.paysEfaktura !== undefined)) bad(`${ap}.ignore`, 'an ignored account takes no subject or paysEfaktura');
      const d = accountKeyOf(acc.number as string);
      if (numbers.has(d)) bad(`${ap}.number`, `duplicate account number "${acc.number as string}"`);
      numbers.add(d);
      const out: ConfigAccount = { number: acc.number as string };
      if (acc.name !== undefined) out.name = acc.name as string;
      if (acc.subject !== undefined) out.subject = acc.subject as Subject;
      if (acc.paysEfaktura !== undefined) out.paysEfaktura = acc.paysEfaktura as boolean;
      if (acc.ignore === true) out.ignore = true;
      return out;
    });
    const out: Connection = { id, implementation: conn.implementation as string, accounts };
    if (conn.maxSessionMinutes !== undefined) out.maxSessionMinutes = conn.maxSessionMinutes as number;
    if (conn.keepaliveSeconds !== undefined) out.keepaliveSeconds = conn.keepaliveSeconds as number;
    if (conn.maxPaymentNok !== undefined) out.maxPaymentNok = conn.maxPaymentNok as number;
    if (conn.maxBatchNok !== undefined) out.maxBatchNok = conn.maxBatchNok as number;
    if (conn.maxMcpPaymentNok !== undefined) out.maxMcpPaymentNok = conn.maxMcpPaymentNok as number;
    if (conn.maxMcpDailyNok !== undefined) out.maxMcpDailyNok = conn.maxMcpDailyNok as number;
    if (explore) {
      if (!Array.isArray(conn.allowlist) || conn.allowlist.length === 0) bad(`${p}.allowlist`, 'must be a non-empty array of hosts');
      const allowlist = (conn.allowlist as unknown[]).map((h, j): string => {
        const entry = typeof h === 'string' ? normalizeHost(h) : '';
        if (!isValidAllowEntry(entry)) bad(`${p}.allowlist[${j}]`, 'must be a hostname or *.domain (no IP, port or path)');
        return entry;
      });
      let u: URL | null = null;
      try {
        u = typeof conn.startUrl === 'string' ? new URL(conn.startUrl) : null;
      } catch {
        // reported below
      }
      const schemes = opts.allowHttpStartUrl === true ? ['https:', 'http:'] : ['https:'];
      if (!u || !schemes.includes(u.protocol)) bad(`${p}.startUrl`, 'must be an https URL');
      const url = u as URL;
      const port = url.port !== '' ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
      if (!isAllowed(url.hostname, port, allowlist)) bad(`${p}.startUrl`, 'its host must be on the allowlist (port 443/80)');
      out.startUrl = conn.startUrl as string;
      out.allowlist = allowlist;
    }
    return out;
  });
  return { connections, debug: top.debug === true };
}

export function loadConfig(path: string, opts: ParseOptions = {}): Config {
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`${path}: cannot read config: ${(e as Error).message}`);
  }
  return parseConfig(data, path, opts);
}
