// bank-worker: loads the connections config, writes the proxy allowlist,
// connects to each connection's Chrome, runs jobs, keeps bank sessions alive
// and ends them at the max session time (sessions.ts), and serves the API on
// :8080 (bearer worker-secret).
//
// Env (all optional; the defaults are the container layout):
//   PORT                      default 8080
//   PD_BANK_LISTEN_HOST       default bank-worker-ctl (the compose alias that
//                             exists on pd-bank-ctl only: the API listens on
//                             that network's address, never on pd-bank-browser)
//   PD_BANK_DATA              default /bank-data
//   PD_BANK_CONFIG            default <data>/config.json
//   PD_BANK_SECRETS           default /secrets (worker-secret, fnr-<connection>)
//   PD_BANK_ALLOWLIST         default /run/allowlist/allowlist.txt (read by bank-proxy)
//   PD_BANK_BANKID_ALLOWLIST  default /allowlist/bankid.txt (app/bank/allowlist/bankid.txt)
//   PD_BANK_EFAKTURA_ALLOWLIST default /allowlist/efaktura.txt (eFaktura hotels, all banks)
//   PD_BANK_CHROME_HOST       default bank-chrome-browser
//   PD_BANK_DOWNLOADS         default /downloads (volume shared with bank-chrome,
//                             same path there: Chrome saves downloads into it)
//   PD_BANK_EXPLORE           "1" allows explore connections (dev-up.sh
//                             --explore only; never set in production)
//   PD_BANK_EXPLORE_ALLOW_HTTP_FOR_TESTS  test only: "1" lets an explore
//                             connection's startUrl be http (the fake bank)
import fs from 'node:fs';
import dns from 'node:dns/promises';
import path from 'node:path';
import { formatAccountNumber } from './accounts.ts';
import type { Page } from 'playwright-core';
import { loadConfig } from './config.ts';
import type { Config } from './config.ts';
import { audit, setAuditDir } from './audit.ts';
import { JobRunner } from './jobs.ts';
import type { Job } from './jobs.ts';
import { createApi } from './api.ts';
import { Sessions, TICK_MS, fileSessionStore } from './sessions.ts';
import { capPlaywrightObjects, clearBrowserData, connectionPage, emptyDownloadsDir, memoryLine, originsToClear, recording, replacePage, setCaptureOptions } from './browser.ts';
import { implementations } from './registry.ts';
import { writeAllowlistFile } from './allowlist-file.ts';
import { parseAllowlist } from './proxy/allowlist.ts';
import { pruneDataDir } from './prune.ts';
import type { BankingSolution, Feature, JobEvent, SessionInfo } from './types.ts';

const env = process.env;
const PORT = Number(env.PORT ?? 8080);
const LISTEN_HOST = env.PD_BANK_LISTEN_HOST ?? 'bank-worker-ctl';
const DATA = env.PD_BANK_DATA ?? '/bank-data';
const CONFIG = env.PD_BANK_CONFIG ?? path.join(DATA, 'config.json');
const SECRETS = env.PD_BANK_SECRETS ?? '/secrets';
const ALLOWLIST = env.PD_BANK_ALLOWLIST ?? '/run/allowlist/allowlist.txt';
const BANKID = env.PD_BANK_BANKID_ALLOWLIST ?? '/allowlist/bankid.txt';
const EFAKTURA = env.PD_BANK_EFAKTURA_ALLOWLIST ?? '/allowlist/efaktura.txt';
const DOWNLOADS = env.PD_BANK_DOWNLOADS ?? '/downloads';
const RETRY_MS = 5000;

function die(msg: string): never {
  console.error(`bank-worker: ${msg}`);
  process.exit(1);
}

function safeAudit(entry: Parameters<typeof audit>[0]): void {
  try {
    audit(entry);
  } catch {
    console.error(`bank-worker: cannot write audit line (${entry.action} ${entry.outcome})`);
  }
}

setAuditDir(path.join(DATA, 'audit'));

// Retention (prune.ts): at start and daily, whether debug is on or not.
const prune = () => {
  try {
    pruneDataDir(DATA, Date.now());
  } catch {
    console.error('bank-worker: pruning old traffic/debug/job files failed');
  }
};
prune();
setInterval(prune, 86400_000).unref();

// Memory (browser.ts capPlaywrightObjects()): without the cap, Playwright's
// kept Request/Response objects filled the 256 MB heap in ~2.5 h of
// keepalive reloads. One heap line at start and every 30 min, so slow
// growth shows in the log before it kills a live session.
if (!capPlaywrightObjects()) console.error('bank-worker: cannot cap Playwright objects (playwright-core changed?): the heap will grow with every request');
console.log(memoryLine());
setInterval(() => console.log(memoryLine()), 30 * 60_000).unref();

let config: Config;
try {
  config = loadConfig(CONFIG, {
    allowExplore: env.PD_BANK_EXPLORE === '1',
    allowHttpStartUrl: env.PD_BANK_EXPLORE_ALLOW_HTTP_FOR_TESTS === '1',
  });
} catch (e) {
  die((e as Error).message);
}
const connections = config.connections;

let secret = '';
try {
  secret = fs.readFileSync(path.join(SECRETS, 'worker-secret'), 'utf8').trim();
} catch {
  die(`cannot read ${path.join(SECRETS, 'worker-secret')}`);
}
if (secret === '') die('worker-secret is empty');

// --- allowlist: shared lists (BankID, eFaktura hotels) + each connection's ---

function sharedList(file: string, what: string): string[] {
  try {
    return parseAllowlist(fs.readFileSync(file, 'utf8'));
  } catch {
    console.error(`bank-worker: no ${what} allowlist at ${file}, continuing without it`);
    return [];
  }
}
const bankid = sharedList(BANKID, 'BankID');
const efaktura = sharedList(EFAKTURA, 'eFaktura');
const allowlists = new Map<string, string[]>(); // connection -> its allowlist(), once known
function refreshAllowlist(): void {
  const entries = writeAllowlistFile(ALLOWLIST, [bankid, efaktura, ...allowlists.values()]);
  console.log(`bank-worker: allowlist has ${entries.length} entries`);
}
refreshAllowlist();

// --- one page + implementation per connection, (re)connected on demand ----

// close() disconnects the CDP session; drop() forgets this connection
// (after a disconnect, or when its current page closes).
type Live = { page: Page; solution: BankingSolution; close(): void; drop(): void };
const live = new Map<string, Live>();
const connecting = new Map<string, Promise<Live>>();
// Features as of the last connect: still known while reconnecting.
const lastFeatures = new Map<string, string[]>();
const lastKeepaliveSeconds = new Map<string, number | undefined>();

function readFnr(id: string): string {
  let v = '';
  try {
    v = fs.readFileSync(path.join(SECRETS, `fnr-${id}`), 'utf8').trim();
  } catch {
    // reported below, without any content
  }
  if (v === '') throw new Error(`No fødselsnummer file for ${id}.`);
  return v;
}

// Capture, for every connection: the fødselsnummer (if its file exists; all
// its forms, JWTs carrying it) is redacted for the worker's lifetime; so are
// every JWT, token-named value and cookie/authorization header value
// (browser.ts defaults). Explore connections (a real bank driven by hand,
// only with PD_BANK_EXPLORE=1) also never write request bodies or non-text
// response bodies. Set before any page of the connection is captured.
for (const c of connections) {
  let fnr = '';
  try {
    fnr = fs.readFileSync(path.join(SECRETS, `fnr-${c.id}`), 'utf8').trim();
  } catch {
    // no file: nothing extra to redact
  }
  const redactValues = fnr === '' ? [] : [fnr];
  if (c.implementation !== 'explore') {
    setCaptureOptions(c.id, { redactValues });
    continue;
  }
  setCaptureOptions(c.id, { requestBodies: false, textBodiesOnly: true, redactValues });
  console.log(`bank-worker: ${c.id}: explore mode (no request bodies${fnr === '' ? ', no fødselsnummer to redact' : ''})`);
}

// The connection's current page closing (not one replaced by freshPage)
// means the connection is gone.
function watchPage(id: string, l: Live): void {
  l.page.on('close', () => { if (live.get(id)?.page === l.page) l.drop(); });
}

// Sign out: a fresh about:blank page and a new implementation on it; all
// old pages closed. The next job gets the new one through getLive().
async function freshPage(id: string): Promise<BankingSolution> {
  const l = await getLive(id);
  const conn = connections.find((c) => c.id === id)!;
  const factory = implementations[conn.implementation]!;
  let solution: BankingSolution | undefined;
  await replacePage(l.page.context(), id, { dataDir: DATA, debug: config.debug }, (page) => {
    solution = factory({ page, connection: conn, fnr: () => readFnr(id), dataDir: DATA });
    const nl: Live = { page, solution, close: l.close, drop: l.drop };
    live.set(id, nl);
    watchPage(id, nl);
  });
  return solution!;
}

function getLive(id: string): Promise<Live> {
  const have = live.get(id);
  if (have) return Promise.resolve(have);
  const inflight = connecting.get(id);
  if (inflight) return inflight;
  const index = connections.findIndex((c) => c.id === id);
  const conn = connections[index];
  const factory = implementations[conn.implementation];
  if (!factory) return Promise.reject(new Error(`No implementation "${conn.implementation}" for ${id}.`));
  const p = (async () => {
    let downloadsDir: string | undefined = DOWNLOADS;
    try {
      if (!fs.statSync(DOWNLOADS).isDirectory()) downloadsDir = undefined;
    } catch {
      downloadsDir = undefined;
    }
    if (!downloadsDir) console.error(`bank-worker: ${id}: no downloads dir ${DOWNLOADS}: eFaktura PDF downloads cannot be read`);
    const page = await connectionPage(id, index, { dataDir: DATA, debug: config.debug, downloadsDir });
    const browser = page.context().browser();
    // Disconnect this CDP session (Chrome keeps running) so a reconnect
    // never leaves an old connection and its listeners behind.
    const close = () => { browser?.close().catch(() => {}); };
    let solution: BankingSolution;
    try {
      solution = factory({ page, connection: conn, fnr: () => readFnr(id), dataDir: DATA });
      allowlists.set(id, solution.allowlist());
      lastFeatures.set(id, [...solution.features()].sort());
      lastKeepaliveSeconds.set(id, solution.keepaliveSeconds);
    } catch (e) {
      close();
      throw e;
    }
    // Chrome restarted or the CDP link broke: the running job ends
    // interrupted, the state is unknown, keepalive stops, and we reconnect.
    const drop = () => {
      if (live.get(id)?.close !== close) return; // a newer connection
      live.delete(id);
      close();
      safeAudit({ connection: id, action: 'browser', outcome: 'disconnected' });
      onConnectionLost(id);
    };
    const l: Live = { page, solution, close, drop };
    live.set(id, l);
    watchPage(id, l);
    browser?.on('disconnected', drop);
    try {
      refreshAllowlist();
    } catch {
      console.error(`bank-worker: cannot write ${ALLOWLIST}`);
    }
    safeAudit({ connection: id, action: 'browser', outcome: 'connected' });
    // A session tracked before a worker restart or this reconnect: its
    // status check runs now (sessions.ts, re-tracking).
    try {
      sessions?.onConnected(id);
    } catch {
      console.error(`bank-worker: ${id}: re-tracking check failed to start`);
    }
    return l;
  })();
  connecting.set(id, p);
  p.then(() => connecting.delete(id), () => connecting.delete(id));
  return p;
}

// Connects the connection, retrying every RETRY_MS until it works (at
// startup while Chrome starts, and after a disconnect). One loop per
// connection at a time.
const retrying = new Set<string>();
function connectLoop(id: string): void {
  if (retrying.has(id)) return;
  retrying.add(id);
  const attempt = () => {
    getLive(id).then(() => { retrying.delete(id); }, (e: Error) => {
      console.error(`bank-worker: ${id}: cannot connect to Chrome yet (${e.message}), retrying`);
      setTimeout(attempt, RETRY_MS);
    });
  };
  attempt();
}

// Connect every connection at startup (so features and the allowlist are
// known before the first job).
for (const c of connections) {
  if (!implementations[c.implementation]) {
    console.error(`bank-worker: no implementation "${c.implementation}" for ${c.id}; its jobs will fail`);
    continue;
  }
  connectLoop(c.id);
}

// After drop(). runner and sessions exist by then (a disconnect needs a
// connection, made after the module has run up to its first await).
function onConnectionLost(id: string): void {
  try {
    runner.connectionLost(id);
    sessions?.onConnectionLost(id);
  } catch {
    console.error(`bank-worker: ${id}: handling the lost browser failed`);
  }
  connectLoop(id);
}

// --- jobs ---------------------------------------------------------------

let sessions: Sessions | undefined;

function onEvent(job: Job, e: JobEvent): void {
  if (e.type === 'bankid-waiting') {
    safeAudit({ connection: job.connection, action: 'bankid-waiting', jobId: job.id, outcome: 'waiting', details: { referenceWord: e.referenceWord ?? null } });
  }
  if (e.type === 'done' && job.action === 'login') {
    const info = job.result as SessionInfo | undefined;
    if (info?.bankSessionId) {
      safeAudit({ connection: job.connection, action: 'login', jobId: job.id, outcome: 'session', details: { bankSessionId: info.bankSessionId, expiresAt: info.expiresAt } });
    }
    // Login jobs only come from the API: the user started this one.
    if (info) sessions?.onLoggedIn(job.connection, info, Date.now());
  }
  if (e.type === 'done' && job.action === 'logout') sessions?.onLoggedOut(job.connection);
  if (e.type === 'done' && job.action === 'status') sessions?.onStatus(job.connection, job.result as SessionInfo, job.id);
}

const runner = new JobRunner(path.join(DATA, 'jobs'), {
  connections: connections.map((c) => c.id),
  solution: async (id) => (await getLive(id)).solution,
  onEvent,
  recording,
  dataDir: DATA,
  lostGraceMs: 1000,
  accounts: (id) => (connections.find((c) => c.id === id)?.accounts ?? []).filter((a) => a.ignore !== true).map((a) => ({ number: formatAccountNumber(a.number), name: a.name ?? '' })),
  connection: (id) => connections.find((c) => c.id === id),
  allConnections: () => connections,
  afterInvoice: (id) => emptyDownloadsDir(DOWNLOADS, id),
  keepaliveSeconds: (id) => connections.find((c) => c.id === id)?.keepaliveSeconds ?? live.get(id)?.solution.keepaliveSeconds ?? lastKeepaliveSeconds.get(id),
});

// --- sessions: keepalive, max session time, sign out of all banks ---------

// The live implementation's features, else the last known ones.
const featuresOf = (id: string) => {
  const l = live.get(id);
  return (l ? [...l.solution.features()].sort() : lastFeatures.get(id) ?? []) as Feature[];
};
sessions = new Sessions({
  connections,
  runner,
  // Tracked sessions survive a worker restart (re-tracked with the same deadline).
  store: fileSessionStore(path.join(DATA, 'worker-state', 'sessions.json')),
  features: featuresOf,
  keepaliveSeconds: (id) => live.get(id)?.solution.keepaliveSeconds ?? lastKeepaliveSeconds.get(id),
  maxSessionMinutes: (id) => live.get(id)?.solution.maxSessionMinutes,
  live: async (id) => {
    const l = await getLive(id);
    return {
      solution: l.solution,
      clear: () => clearBrowserData(l.page, originsToClear(id, [...bankid, ...efaktura, ...l.solution.allowlist()])),
      freshPage: () => freshPage(id),
    };
  },
});
const sessionsRef = sessions;
setInterval(() => {
  try {
    sessionsRef.tick(Date.now());
  } catch {
    console.error('bank-worker: session tick failed');
  }
}, TICK_MS);

// --- API ----------------------------------------------------------------

const server = createApi({
  secret,
  connections,
  runner,
  features: featuresOf,
  signOutAll: () => sessionsRef.signOutAll(),
  deadline: (id) => sessionsRef.deadline(id),
  screenshot: async (id) => {
    const l = live.get(id);
    return l ? await l.page.screenshot({ type: 'png' }) : null;
  },
});
// Listen on the pd-bank-ctl address only (resolved like chrome/start.sh
// finds its own IP), retrying while Docker's DNS comes up.
let listenIp = '';
for (let i = 0; i < 50 && listenIp === ''; i++) {
  try {
    listenIp = (await dns.lookup(LISTEN_HOST, { family: 4 })).address;
  } catch {
    await new Promise((r) => setTimeout(r, 100));
  }
}
if (listenIp === '') die(`cannot resolve ${LISTEN_HOST} (own address on pd-bank-ctl)`);
server.listen(PORT, listenIp, () => console.log(`bank-worker: API on ${listenIp}:${PORT}, ${connections.length} connection(s)`));
safeAudit({ action: 'worker', outcome: 'started', details: { connections: connections.map((c) => c.id) } });

// A fixed text: the rejection could carry anything.
process.on('unhandledRejection', () => console.error('bank-worker: unhandled rejection (details not logged)'));
process.on('SIGTERM', () => {
  safeAudit({ action: 'worker', outcome: 'stopped' });
  server.close();
  process.exit(0);
});
