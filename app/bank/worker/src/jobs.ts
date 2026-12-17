// Job runner: every bank action is a job. One serial queue per connection
// (one job at a time per bank, others wait), jobs on different connections
// run in parallel. A job is persisted to <dir>/<id>.json (atomic) on every
// event; on startup, jobs left queued or running are marked interrupted.
//
// Typed input (input-needed): ask() emits input-needed with kind and prompt
// only and waits up to 2 minutes. The value goes straight to the waiting
// implementation; it is never put in an event, job file, audit line, log or
// error message. While the job runs it is also kept in memory (in the job's
// own closure, and handed to the browser recorder) only to redact it from
// anything the implementation emits, throws or returns and from traffic and
// debug lines; it is dropped when the job ends.
// The pay job's own questions (input kinds approve-payment and
// confirm-duplicate) carry data (what to approve and a token) and are not
// secrets: their answers are not kept for redaction and the recording is
// not paused; implementations cannot ask them (their ask() takes only
// password / one-time-code / text).
//
// A failing disk (job file, audit) never stops the queue: such errors are
// logged with a fixed text and the job goes on in memory.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { audit as defaultAudit } from './audit.ts';
import type { AuditEntry } from './audit.ts';
import { redactString, redactValue } from './redact.ts';
import { accountKeyOf, isAccountNumber, isIgnored } from './accounts.ts';
import { appendBalances, fetchedPeriods, saveAccounts, saveTransactions, transactionsPath, withSourceFile } from './store.ts';
import { syncPlan } from './sync.ts';
import { CLOSE_WAIT_MS, captureHotel as defaultCaptureHotel } from './efaktura-sites.ts';
import type { CaptureOptions, Captured, HotelTab, SourceKind } from './efaktura-sites.ts';
import { CORRUPT, EINVOICE_ID_RE, filedForPayment, invoiceMeta, markChecked, markFailed, markPaid, markSigning, mcpSpentOre, paidFields, needsSaving, unresolvedPayments, listingChanged, recordListing, saveToInbox, savedInvoice, withFilingLock } from './invoices.ts';
import type { Period } from './sync.ts';
import type { Batch, PayCandidate } from './payments.ts';
import { DEFAULT_MAX_BATCH_NOK, DEFAULT_MAX_MCP_DAILY_NOK, DEFAULT_MAX_MCP_PAYMENT_NOK, DEFAULT_MAX_PAYMENT_NOK, MAX_BATCH, allPayAccounts, buildBatch, buildManualBatch, compareSigning, isRejection, matchReceipt, oreText, osloToday, parseSigningText, receiptOutcome, SigningNotStartedError, toOre } from './payments.ts';
import type { Connection } from './config.ts';
import type { Account, Ask, BankingSolution, Emit, Feature, InputKind, JobEvent, PaymentHooks, PaymentItem, ReceiptItem, Registered, SessionInfo, SigningPage, Transaction } from './types.ts';

// User actions (submit(), POST /jobs) and internal ones (submitInternal(),
// started by the worker itself from sessions.ts: keepalive, and status to
// re-track a session after a restart or reconnect; status is also a user
// action).
export type UserAction = 'login' | 'status' | 'logout' | 'accounts' | 'transactions' | 'sync' | 'efaktura' | 'pay' | 'payManual';
export type InternalAction = 'keepalive' | 'status';
export type Action = UserAction | InternalAction;
export const ACTIONS: readonly UserAction[] = ['login', 'status', 'logout', 'accounts', 'transactions', 'sync', 'efaktura', 'pay', 'payManual'];
const INTERNAL_ACTIONS: readonly InternalAction[] = ['keepalive', 'status'];
export type JobState = 'queued' | 'running' | 'done' | 'failed' | 'interrupted';
export type Job = {
  id: string;
  connection: string;
  action: Action;
  params: object;
  state: JobState;
  events: JobEvent[];
  result?: unknown;
  createdAt: string;
};
export type ConnectionStatus = {
  session: SessionInfo | null;
  state: 'logged-in' | 'logged-out' | 'unknown';
  lastKeepalive: string | null;
};
export type Recording = {
  pause(connection: string): void;
  resumeAfterNavigation(connection: string): void;
  resume(connection: string): void;
  // Typed values to redact from traffic/debug lines, until forgetTyped().
  addTyped(connection: string, value: string): void;
  forgetTyped(connection: string): void;
};
export type RunnerOptions = {
  connections?: string[];
  solution?: (connection: string) => Promise<BankingSolution>;
  onEvent?: (job: Job, event: JobEvent) => void;
  recording?: Recording;
  // Bank data dir: transactions and balances jobs are stored there (see
  // store.ts). Unset: nothing is stored (sourceFile is still set).
  dataDir?: string;
  // A job that fails waits this long before it is marked failed: when the
  // browser went away, the page call often rejects just before the
  // disconnect is noticed, and connectionLost() then makes it interrupted.
  // Default 0 (main.ts sets it).
  lostGraceMs?: number;
  // The configured, not ignored accounts of a connection, in config order
  // (name '' when the config gives none): the sync job fetches these when
  // the bank's account list cannot be read, and also those the bank did
  // not list (they then fail as not found).
  accounts?: (connection: string) => { number: string; name: string }[];
  // The connection's config (the pay job: its accounts with subject and
  // paysEfaktura, and the payment limits).
  connection?: (connection: string) => Connection | undefined;
  // Every connection's config (the pay job: the pay-from account is chosen
  // over all banks' accounts, payments.ts payFromAccount); missing: only
  // the job's own connection.
  allConnections?: () => Connection[];
  // The connection's keepalive interval (config value), else the
  // implementation's, else 240 s: a sync calls keepalive() between
  // periods at that pace, since the queued keepalive job waits for it.
  keepaliveSeconds?: (connection: string) => number | undefined;
  // Test seam: the clock (the sync job's "today").
  now?: () => Date;
  // Test seam: how long after the signing page opened an approval is still
  // used (default SIGNING_WINDOW_MS).
  signingWindowMs?: number;
  // Test seam: what the efaktura job saves of a hotel tab (efaktura-sites.ts).
  captureHotel?: (tab: HotelTab, opts?: CaptureOptions) => Promise<Captured>;
  // The time limit on opening + capturing one eFaktura (default
  // INVOICE_TIMEOUT_MS); a test seam.
  invoiceTimeoutMs?: number;
  // After each eFaktura (its tab closed): main.ts empties the connection's
  // downloads dir.
  afterInvoice?: (connection: string) => void;
  // Test seams: the job file writer and the audit writer.
  writeJobFile?: (file: string, text: string) => void;
  audit?: (entry: AuditEntry) => void;
};

export const JOB_ID_RE = /^[a-z0-9-]+$/;
const INPUT_TIMEOUT_MS = 120_000;
const NO_INPUT = 'No input within 2 minutes.';
// Typed for the bank: secrets, and the only kinds an implementation may ask.
const SECRET_KINDS: InputKind[] = ['password', 'one-time-code', 'text'];
// The pay job's own questions (not secrets, carry data).
const OWNER_KINDS: InputKind[] = ['approve-payment', 'confirm-duplicate'];
const INPUT_KINDS: InputKind[] = [...SECRET_KINDS, ...OWNER_KINDS];
const IMPL_EVENTS = new Set<JobEvent['type']>(['progress', 'bankid-waiting']);
// A pay job started over MCP (params origin 'mcp', set only by PHP's MCP
// pay tools): the app's approve-payment question is not asked (
// the payment is approved in BankID).
const MCP_APPROVED_BY = 'bankid (mcp)';
const MCP_NOTE = 'Started over MCP: no approval in the app. Check the amount and account in BankID before approving it there.';
// A payment of an MCP job that the bank approved with no BankID step (no
// bankid-waiting while it was approved/signed): nobody approved it. Paid as
// usual, but audited (pay approved-without-bankid) and the job stops there.
const noBankIdLine = (sender: string): string => `approved by the bank without BankID: ${sender} — check the bank`;
// A pay job's origin: undefined (the app) or 'mcp'; anything else refuses it.
function payOrigin(job: Job): 'mcp' | undefined {
  const o = (job.params as { origin?: unknown }).origin;
  if (o === undefined) return undefined;
  if (o === 'mcp') return 'mcp';
  throw new Error('Payment refused: unknown origin.');
}
const KEEP_FINISHED = 200; // finished jobs also kept in memory, newest last
export const CANCELLED = 'Cancelled by sign out of all banks.';
const ABANDONED = 'Abandoned by sign out of all banks (still running).';
export const BROWSER_LOST = 'Interrupted: the connection to Chrome was lost. The bank state is unknown until a status check.';
const AFTER_ABANDON_MS = 1000; // how long emergency() then waits for the run to unwind

// A timer that a signal can cancel (a fake clock in the tests).
export type Delay = (ms: number, signal?: AbortSignal) => Promise<void>;
export const realDelay: Delay = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  t.unref?.();
  signal?.addEventListener('abort', () => clearTimeout(t), { once: true });
});
// Why a running job was abandoned: the sign-out wait ran out, or the
// connection's browser went away (connectionLost()).
type AbandonReason = 'signout' | 'browser-lost';
class Abandoned extends Error {
  reason: AbandonReason;
  constructor(reason: AbandonReason) {
    super(reason);
    this.reason = reason;
  }
}

// detailsMissing: rows saved without the details the bank has for them
// (sparebank1; a failed detail call), only when there are any.
// skipped: not fetched at all (its number is not an account number); note:
// what to do about an account that was skipped or whose every period failed
// (often an account the bank lists but cannot give transactions for: ignore it).
export type SyncAccountResult = { account: string; periods: number; fetched: number; transactions: number; failed: { from: string; to: string; error: string }[]; error?: string; detailsMissing?: number; skipped?: boolean; note?: string };
const ignoreHint = (account: string): string => `If this account is not needed, set "ignore": true for ${account} in the bank config.`;
export const SYNC_STOPPED = 'Fetch all stopped:';
export type SyncResult = { accounts: SyncAccountResult[]; efaktura?: EFakturaResult | { error: string } };
// The efaktura job's result: counts, and per invoice only id, sender and
// outcome (no KID, amounts or accounts).
export type EFakturaItem = { eInvoiceId: string; sender: string; outcome: 'saved' | 'skipped' | 'failed'; kind?: SourceKind; error?: string };
// attention: skipped ones whose saved metadata cannot be read (fix by hand).
// statusUpdated: saved ones (by this bank or another) whose listing by this
// bank changed (its banks.<c> entry, and for the bank that saved it the
// top-level status, written into their metadata.json; that never makes it
// paid: only our own payment does).
export type EFakturaResult = { found: number; saved: number; skipped: number; failed: number; none: number; attention: number; statusUpdated: number; invoices: EFakturaItem[] };
// data.counts on each efaktura progress event (savedBefore: already saved,
// skipped; savedWithoutDocument: saved as kind none).
export type EFakturaCounts = { found: number; toSave: number; saved: number; savedWithoutDocument: number; failed: number; savedBefore: number; statusUpdated: number };
// Opening + capturing one eFaktura: the handlers wait up to 30 s for a
// download or a page load, plus the page calls; past this the invoice is
// recorded as failed (TIMED_OUT), its tab closed, and the job goes on.
export const INVOICE_TIMEOUT_MS = 120_000;
export const TIMED_OUT = 'Timed out saving the invoice.';
// What the capture's deadline leaves of the limit (its last page call).
export const CAPTURE_MARGIN_MS = 25_000;
// Closing a hotel tab waits at most this long.
export const TAB_CLOSE_MS = CLOSE_WAIT_MS;

// Keepalive pacing between eFakturas: the next invoice may take up to
// invoiceMs (its time limit + closing the tab) with no ping, so ping before
// it once keepaliveMs - invoiceMs has passed since the last one, and always
// after an invoice that failed or timed out (it may have run to its limit
// or left the bank tab anywhere). So the bank's idle logout never comes
// before the next ping.
export function eFakturaPingDue(o: { now: number; lastPing: number; keepaliveMs: number; invoiceMs: number; afterFailure: boolean }): boolean {
  return o.afterFailure || o.now - o.lastPing >= Math.max(0, o.keepaliveMs - o.invoiceMs);
}
const UNREADABLE = 'The saved metadata cannot be read: check it by hand.';

// The pay job's result (no KID or accounts; amounts as in the app's list).
// completed: the bank's receipt says COMPLETED; paid: and its metadata now
// says paidBy personal-dashboard.
// outcome: paid (receipt COMPLETED), failed (the receipt says not
// completed: payable again), unknown (the marker stays: refused until resolved).
// payerConfirmed false + note: paid at the bank, the paying account not confirmed.
export type PayItemResult = { eInvoiceId: string; sender: string; amount: number; paymentDate: string; status: string | null; completed: boolean; paid: boolean;
  outcome: 'paid' | 'failed' | 'unknown'; error?: string; payerConfirmed?: boolean; note?: string };
// bundleIds: one per invoice when the bank approves them one at a time (#payEach; bundleId is then the first).
export type PayResult = { bundleId: string; bundleIds?: string[]; count: number; sumNok: number; paid: number; notPaid: number; unknown: number; items: PayItemResult[] };

// What our own metadata says about earlier attempts, for the duplicate
// question (an unresolved marker never gets this far: buildBatch refuses it).
export function duplicateHistory(marker: unknown): string {
  const m = (typeof marker === 'object' && marker !== null ? marker : {}) as { state?: unknown; startedAt?: unknown; status?: unknown; clearedAt?: unknown };
  if (marker === null || marker === undefined) {
    return 'Personal Dashboard has no record of signing a payment of this invoice (an unsigned registration from an earlier try is likely; the bank never pays those).';
  }
  if (m.state === 'failed' && m.status === NOT_SIGNED) return `Personal Dashboard's earlier try ${String(m.startedAt ?? '')} stopped before anything was signed.`;
  if (m.state === 'failed' && isRejection(m.status)) return `Personal Dashboard tried to pay it ${String(m.startedAt ?? '')}; the bank's receipt said ${String(m.status)}.`;
  return `A payment of it started ${String(m.startedAt ?? '')} has an unknown result (${m.state === 'cleared' ? `cleared by hand ${String(m.clearedAt ?? '')}` : String(m.state ?? 'no state')}): check the bank's outgoing payments before answering.`;
}

// The status a payment marker gets when we know nothing was signed.
export const NOT_SIGNED = 'NOT_SIGNED';

// For payments whose outcome is unknown: what to do (the app's eFaktura view
// settles a marker after the owner checked the bank: PHP payment-clear when it
// was not paid, payment-paid when it was).
export function unknownText(k: number): string {
  const one = k === 1;
  return `The result of ${k} payment${one ? '' : 's'} is unknown: check the bank's outgoing payments before paying ${one ? 'it' : 'them'} again. `
    + `${one ? 'It stays' : 'They stay'} marked "payment started" and ${one ? 'is' : 'are'} refused here until a later receipt shows the result. `
    + `If the bank shows ${one ? 'it was' : 'they were'} not paid, release ${one ? 'it' : 'them'} in the app's eFaktura view ("Not paid — release so it can be paid again" on the invoice); if it shows ${one ? 'it was' : 'they were'} paid, choose "It was paid — mark as paid" there.`;
}
// The bank's signing page times out by itself (Storebrand: 260 s): an
// approval later than this after it opened is not used.
export const SIGNING_WINDOW_MS = 200_000;

type Pending = { kind: InputKind; give(value: string): void; cancel(): void };

// JSON with object keys sorted at every level, so equal params give equal text.
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

function atomicWrite(file: string, text: string): void {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

export class JobRunner {
  #dir: string;
  #opts: RunnerOptions;
  #jobs = new Map<string, Job>();          // queued and running jobs
  #finished = new Map<string, Job>();      // the last KEEP_FINISHED finished jobs
  #active = new Map<string, string>();     // "<connection> <action> <params JSON>" -> job id
  #chains = new Map<string, Promise<void>>();
  #pending = new Map<string, Pending>();   // job id -> waiting ask()
  #status = new Map<string, ConnectionStatus>();
  #waiters = new Map<string, ((job: Job) => void)[]>(); // job id -> whenFinished() callers
  #abandon = new Map<string, (reason: AbandonReason) => void>(); // running job id -> abandons it
  #lost = new Set<string>();                             // running job ids whose browser went away

  constructor(dir: string, opts: RunnerOptions = {}) {
    this.#dir = dir;
    this.#opts = opts;
    fs.mkdirSync(dir, { recursive: true });
    this.#interruptLeftovers();
  }

  submit(connection: string, action: UserAction, params: object): Job {
    if (!ACTIONS.includes(action)) throw new Error(`Unknown action: ${action}`);
    // origin 'mcp' (PHP's MCP pay tools only): only on a pay job (api.ts refuses it too).
    if (params !== null && typeof params === 'object' && 'origin' in params
      && ((action !== 'pay' && action !== 'payManual') || (params as { origin?: unknown }).origin !== 'mcp')) {
      throw new Error('params.origin is only "mcp", on a pay or payManual job.');
    }
    // sync takes no params: any given are dropped, so a second sync joins the first.
    return this.#submit(connection, action, action === 'sync' ? {} : params);
  }

  // An internal job (not reachable over the API). Resolves with the
  // finished job (done or failed); never rejects.
  submitInternal(connection: string, action: InternalAction): Promise<Job> {
    if (!INTERNAL_ACTIONS.includes(action)) throw new Error(`Unknown action: ${action}`);
    return this.whenFinished(this.#submit(connection, action, {}).id);
  }

  // Resolves with the job once it has finished (done, failed or interrupted).
  whenFinished(id: string): Promise<Job> {
    if (!this.#jobs.has(id)) {
      const j = this.get(id);
      return j ? Promise.resolve(j) : Promise.reject(new Error('No such job.'));
    }
    return new Promise((resolve) => {
      const list = this.#waiters.get(id) ?? [];
      list.push(resolve);
      this.#waiters.set(id, list);
    });
  }

  // Sign out of all banks: cancels the connection's queued jobs, waits at
  // most waitMs for the running one, then abandons it (interrupted,
  // audited busy-timeout), and runs fn exclusively: jobs submitted from now
  // on queue behind it.
  emergency<T>(connection: string, fn: () => Promise<T>, waitMs: number, delay: Delay = realDelay): Promise<T> {
    this.#checkConnection(connection);
    for (const job of [...this.#jobs.values()]) {
      if (job.connection === connection && job.state === 'queued') this.#cancel(job);
    }
    const prev = this.#chains.get(connection) ?? Promise.resolve();
    const settled = prev.then(() => true, () => true);
    const waitFor = async (ms: number): Promise<boolean> => {
      const ac = new AbortController();
      try {
        return await Promise.race([settled, delay(ms, ac.signal).then(() => false)]);
      } finally {
        ac.abort();
      }
    };
    const result = (async () => {
      if (!(await waitFor(waitMs))) {
        for (const job of [...this.#jobs.values()]) {
          if (job.connection === connection && job.state === 'running') this.#abandon.get(job.id)?.('signout');
        }
        await waitFor(AFTER_ABANDON_MS);
      }
      return await fn();
    })();
    this.#chains.set(connection, result.then(() => {}, () => {}));
    return result;
  }

  // Runs fn in the connection's queue: after the jobs queued before it, and
  // before any submitted after it. Not a job (no job file); the caller
  // audits. Rejects if fn does.
  exclusive<T>(connection: string, fn: () => Promise<T>): Promise<T> {
    this.#checkConnection(connection);
    const prev = this.#chains.get(connection) ?? Promise.resolve();
    const result = prev.then(fn, fn);
    this.#chains.set(connection, result.then(() => {}, () => {}));
    return result;
  }

  // Session state found outside a job (sessions.ts, after sign-out).
  recordSession(connection: string, info: SessionInfo): void {
    this.#setSession(connection, info);
  }

  // The connection's browser went away (Chrome restarted, CDP dropped): its
  // running job ends interrupted (audited), and the session state becomes
  // unknown until a status job has run. Queued jobs stay; they reconnect.
  connectionLost(connection: string): void {
    for (const job of this.#jobs.values()) {
      if (job.connection !== connection || job.state !== 'running') continue;
      this.#lost.add(job.id);
      this.#abandon.get(job.id)?.('browser-lost');
    }
    const prev = this.connectionStatus(connection);
    this.#status.set(connection, { session: null, state: 'unknown', lastKeepalive: prev.lastKeepalive });
  }

  #checkConnection(connection: string): void {
    if (this.#opts.connections && !this.#opts.connections.includes(connection)) {
      throw new Error(`Unknown connection: ${connection}`);
    }
  }

  #submit(connection: string, action: Action, params: object): Job {
    this.#checkConnection(connection);
    // Same connection + action + params (canonical JSON) while queued or
    // running: the same job (a double-tapped login). Other params: a new job.
    const key = `${connection} ${action} ${canonicalJson(params ?? {})}`;
    const existing = this.#active.get(key);
    if (existing !== undefined) return structuredClone(this.#jobs.get(existing)!);

    const job: Job = {
      id: crypto.randomUUID(),
      connection,
      action,
      params: params ?? {},
      state: 'queued',
      events: [],
      createdAt: new Date().toISOString(),
    };
    this.#jobs.set(job.id, job);
    this.#active.set(key, job.id);
    this.#persist(job);
    const run = () => this.#run(job, key);
    const prev = this.#chains.get(connection) ?? Promise.resolve();
    // #run catches everything itself; the handlers here are the last guard,
    // so one bad job can never wedge the connection's queue.
    const next = prev.then(run, run).catch(() => console.error('bank-worker: job runner error (queue continues)'));
    this.#chains.set(connection, next);
    return structuredClone(job);
  }

  get(id: string): Job | undefined {
    if (!JOB_ID_RE.test(id)) return undefined;
    const mem = this.#jobs.get(id) ?? this.#finished.get(id);
    if (mem) return structuredClone(mem);
    try {
      return JSON.parse(fs.readFileSync(this.#file(id), 'utf8')) as Job;
    } catch {
      return undefined;
    }
  }

  // kind (when given): the question the answer is for; another pending
  // question = not waiting (so an approve:<token> is never typed into BankID
  // as the password, and a stale Cancel never answers another question).
  provideInput(jobId: string, value: string, kind?: string): 'ok' | 'not-waiting' {
    const p = this.#pending.get(jobId);
    if (!p || typeof value !== 'string') return 'not-waiting';
    if (kind !== undefined && kind !== p.kind) return 'not-waiting';
    p.give(value);
    return 'ok';
  }

  // A queued or running job for this connection (deploy-bank.sh checks this).
  hasActiveJob(connection: string): boolean {
    for (const job of this.#jobs.values()) if (job.connection === connection) return true;
    return false;
  }

  // Queued or running pay / payManual jobs and their invoice ids (PHP refuses
  // to edit or delete a manual invoice while one of these has it).
  activePayments(): { id: string; connection: string; action: Action; invoices: string[] }[] {
    const out: { id: string; connection: string; action: Action; invoices: string[] }[] = [];
    for (const job of this.#jobs.values()) {
      if (job.action !== 'pay' && job.action !== 'payManual') continue;
      const ids = (job.params as { invoices?: unknown }).invoices;
      out.push({ id: job.id, connection: job.connection, action: job.action, invoices: Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [] });
    }
    return out;
  }

  // The action of the connection's running job, or null.
  runningAction(connection: string): Action | null {
    for (const job of this.#jobs.values()) if (job.connection === connection && job.state === 'running') return job.action;
    return null;
  }

  connectionStatus(connection: string): ConnectionStatus {
    const s = this.#status.get(connection);
    return s ? structuredClone(s) : { session: null, state: 'unknown', lastKeepalive: null };
  }

  // --- internals (none of these throw) -----------------------------------

  #file(id: string): string {
    return path.join(this.#dir, `${id}.json`);
  }

  #persist(job: Job): void {
    try {
      (this.#opts.writeJobFile ?? atomicWrite)(this.#file(job.id), JSON.stringify(job, null, 1) + '\n');
    } catch {
      console.error(`bank-worker: cannot write job file ${job.id}.json`);
    }
  }

  #audit(entry: AuditEntry): void {
    try {
      (this.#opts.audit ?? defaultAudit)(entry);
    } catch {
      console.error(`bank-worker: cannot write audit line (${entry.action} ${entry.outcome})`);
    }
  }

  #event(job: Job, e: Omit<JobEvent, 'time'>): void {
    const ev: JobEvent = { time: new Date().toISOString(), ...e };
    job.events.push(ev);
    this.#persist(job);
    try {
      this.#opts.onEvent?.(structuredClone(job), structuredClone(ev));
    } catch {
      console.error(`bank-worker: onEvent handler failed (${ev.type})`);
    }
  }

  #rec(f: (r: Recording) => void): void {
    try {
      if (this.#opts.recording) f(this.#opts.recording);
    } catch {
      console.error('bank-worker: recording control failed');
    }
  }

  #interruptLeftovers(): void {
    for (const name of fs.readdirSync(this.#dir)) {
      if (!name.endsWith('.json')) continue;
      let job: Job;
      try {
        job = JSON.parse(fs.readFileSync(path.join(this.#dir, name), 'utf8')) as Job;
      } catch {
        continue;
      }
      if (job.state !== 'queued' && job.state !== 'running') continue;
      if (typeof job.id !== 'string' || !JOB_ID_RE.test(job.id) || `${job.id}.json` !== name) continue;
      const was = job.state;
      job.state = 'interrupted';
      job.events = Array.isArray(job.events) ? job.events : [];
      job.events.push({ time: new Date().toISOString(), type: 'interrupted', message: `Worker restarted while the job was ${was}.` });
      this.#persist(job);
      this.#audit({ connection: job.connection, action: 'job', jobId: job.id, outcome: 'interrupted', details: { action: job.action, was } });
    }
  }

  #applyStatus(job: Job): void {
    if (!['login', 'status', 'logout', 'keepalive'].includes(job.action)) return;
    const i = job.result as SessionInfo | null | undefined;
    if (!i || typeof i.loggedIn !== 'boolean') return;
    this.#setSession(job.connection, i, job.action === 'keepalive' && i.loggedIn);
  }

  #setSession(connection: string, i: SessionInfo, keepalive = false): void {
    const prev = this.connectionStatus(connection);
    this.#status.set(connection, {
      session: { loggedIn: i.loggedIn, expiresAt: i.expiresAt ?? null, bankSessionId: i.bankSessionId ?? null },
      state: i.loggedIn ? 'logged-in' : 'logged-out',
      lastKeepalive: keepalive ? new Date().toISOString() : prev.lastKeepalive,
    });
  }

  #key(job: Job): string {
    return `${job.connection} ${job.action} ${canonicalJson(job.params ?? {})}`;
  }

  #cancel(job: Job): void {
    job.state = 'failed';
    this.#event(job, { type: 'failed', message: CANCELLED });
    this.#audit({ connection: job.connection, action: job.action, jobId: job.id, outcome: 'cancelled', details: { message: CANCELLED } });
    this.#finish(job, this.#key(job));
  }

  #finish(job: Job, key: string): void {
    this.#active.delete(key);
    this.#jobs.delete(job.id);
    this.#finished.set(job.id, job);
    while (this.#finished.size > KEEP_FINISHED) this.#finished.delete(this.#finished.keys().next().value!);
    const waiters = this.#waiters.get(job.id) ?? [];
    this.#waiters.delete(job.id);
    for (const w of waiters) w(structuredClone(job));
  }

  async #run(job: Job, key: string): Promise<void> {
    if (job.state !== 'queued') return; // cancelled while queued
    const conn = job.connection;
    // Typed values of this job, for redaction only. Lives in this closure.
    const typed: string[] = [];
    const redact = (s: string): string => redactString(s, typed);
    const redactDeep = (v: unknown): unknown => redactValue(v, typed);
    let inputTimedOut = false;
    // Rejects when the input timeout fires, so the job fails then even if
    // the implementation swallows ask()'s rejection and keeps going.
    let timeoutFail: (e: Error) => void = () => {};
    const timedOut = new Promise<never>((_, reject) => { timeoutFail = reject; });
    timedOut.catch(() => {});
    let abandonFail: (e: Error) => void = () => {};
    const abandoned = new Promise<never>((_, reject) => { abandonFail = reject; });
    abandoned.catch(() => {});
    this.#abandon.set(job.id, (why) => abandonFail(new Abandoned(why)));

    try {
      this.#rec((r) => r.resume(conn));
      job.state = 'running';
      this.#event(job, { type: 'started' });
      this.#audit({ connection: conn, action: job.action, jobId: job.id, outcome: 'started' });

      const emit: Emit = (e) => {
        if (job.state !== 'running' || !IMPL_EVENTS.has(e.type)) return;
        const ev: Omit<JobEvent, 'time'> = { type: e.type };
        if (e.message !== undefined) ev.message = redact(String(e.message));
        if (e.referenceWord !== undefined) ev.referenceWord = redact(String(e.referenceWord));
        if (e.data !== undefined) ev.data = redactDeep(e.data);
        this.#event(job, ev);
      };

      const ask: Ask = (kind, prompt, data) => new Promise<string>((resolve, reject) => {
        if (job.state !== 'running' || inputTimedOut) return reject(new Error('Job is not running.'));
        if (!INPUT_KINDS.includes(kind)) return reject(new Error('Unknown input kind.'));
        if (this.#pending.has(job.id)) return reject(new Error('Already waiting for input.'));
        const secret = SECRET_KINDS.includes(kind);
        if (secret) this.#rec((r) => r.pause(conn));
        const ev: Omit<JobEvent, 'time'> = { type: 'input-needed', kind, prompt: redact(String(prompt)) };
        if (data !== undefined) ev.data = redactDeep(data);
        this.#event(job, ev);
        const timer = setTimeout(() => {
          this.#pending.delete(job.id);
          inputTimedOut = true;
          reject(new Error(NO_INPUT));
          timeoutFail(new Error(NO_INPUT));
          this.#audit({ connection: conn, action: 'input', jobId: job.id, outcome: 'timeout', details: { kind } });
        }, INPUT_TIMEOUT_MS);
        this.#pending.set(job.id, {
          kind,
          give: (value: string) => {
            clearTimeout(timer);
            this.#pending.delete(job.id);
            if (secret) {
              typed.push(value);
              this.#rec((r) => r.addTyped(conn, value));
            }
            // Hand the value over first: nothing below can keep the
            // implementation waiting.
            resolve(value);
            this.#event(job, { type: 'input-given', kind });
            this.#audit({ connection: conn, action: 'input', jobId: job.id, outcome: 'given', details: { message: `input given (${kind})` } });
            if (secret) this.#rec((r) => r.resumeAfterNavigation(conn));
          },
          cancel: () => {
            clearTimeout(timer);
            this.#pending.delete(job.id);
          },
        });
      });

      try {
        const work = (async () => {
          const sol = this.#opts.solution ? await this.#opts.solution(conn) : undefined;
          if (!sol) throw new Error(`No implementation for ${conn}.`);
          return await this.#perform(job, sol, emit, ask, redact, redactDeep);
        })();
        work.catch(() => {}); // may be abandoned after a timeout or by sign out
        const result = await Promise.race([work, timedOut, abandoned]);
        if (inputTimedOut) throw new Error(NO_INPUT);
        if (result !== undefined) job.result = redactDeep(result);
        this.#store(job);
        job.state = 'done';
        this.#applyStatus(job);
        this.#event(job, { type: 'done' });
        this.#audit({ connection: conn, action: job.action, jobId: job.id, outcome: 'done' });
      } catch (e) {
        let why: AbandonReason | null = e instanceof Abandoned ? e.reason : null;
        if (why === null && !inputTimedOut && (this.#opts.lostGraceMs ?? 0) > 0) {
          await realDelay(this.#opts.lostGraceMs!);
          if (this.#lost.has(job.id)) why = 'browser-lost';
        }
        if (why === 'browser-lost') {
          job.state = 'interrupted';
          this.#event(job, { type: 'interrupted', message: BROWSER_LOST });
          this.#audit({ connection: conn, action: job.action, jobId: job.id, outcome: 'interrupted', details: { reason: 'browser-lost', message: BROWSER_LOST } });
          return;
        }
        if (why === 'signout') {
          job.state = 'interrupted';
          this.#event(job, { type: 'interrupted', message: ABANDONED });
          this.#audit({ connection: conn, action: job.action, jobId: job.id, outcome: 'busy-timeout', details: { message: ABANDONED } });
          return;
        }
        const message = inputTimedOut ? NO_INPUT : redact(e instanceof Error ? e.message : String(e));
        job.state = 'failed';
        // Any job that finds the bank session gone says so in the state too.
        if (/^Not logged in/.test(message)) this.#setSession(conn, { loggedIn: false, expiresAt: null, bankSessionId: null });
        this.#event(job, { type: 'failed', message });
        this.#audit({ connection: conn, action: job.action, jobId: job.id, outcome: 'failed', details: { message } });
      }
    } catch {
      // Only reachable through a bug above; never leave the job running.
      console.error(`bank-worker: job ${job.id} crashed`);
      if (job.state === 'running' || job.state === 'queued') {
        job.state = 'failed';
        job.events.push({ time: new Date().toISOString(), type: 'failed', message: 'Internal worker error.' });
        this.#persist(job);
      }
    } finally {
      this.#abandon.delete(job.id);
      this.#lost.delete(job.id);
      this.#pending.get(job.id)?.cancel();
      this.#rec((r) => r.forgetTyped(conn));
      typed.length = 0;
      this.#finish(job, key);
    }
  }

  // Writes the (redacted) result of a transactions or accounts job; a
  // failure fails the job (fixed text: fs errors carry paths).
  #store(job: Job): void {
    const dir = this.#opts.dataDir;
    if (dir === undefined) return;
    try {
      if (job.action === 'transactions') {
        const p = job.params as { account: string; from: string; to: string };
        saveTransactions(dir, transactionsPath(job.connection, p.account, p.from, p.to),
          { connection: job.connection, account: p.account, from: p.from, to: p.to }, job.result as Transaction[]);
      } else if (job.action === 'accounts') {
        if (!Array.isArray(job.result)) throw new Error('Bad accounts result.');
        appendBalances(dir, job.connection, job.result as Account[]);
        saveAccounts(dir, job.connection, job.result as Account[]);
      }
    } catch {
      throw new Error(`Cannot store the ${job.action} result.`);
    }
  }

  async #perform(job: Job, sol: BankingSolution, emit: Emit, ownerAsk: Ask, redact: (s: string) => string, redactDeep: (v: unknown) => unknown): Promise<unknown> {
    const need = (f: Feature): void => {
      if (!sol.features().has(f)) throw new Error(`Not supported by ${job.connection}.`);
    };
    // What the implementation may ask: only what the bank needs typed.
    const ask: Ask = (kind, prompt) => (SECRET_KINDS.includes(kind) ? ownerAsk(kind, prompt) : Promise.reject(new Error('Unknown input kind.')));
    switch (job.action) {
      case 'login':
        return await sol.login(emit, ask);
      case 'status':
        return await sol.isLoggedIn();
      case 'keepalive':
        need('keepalive');
        return await sol.keepalive();
      case 'logout': {
        await sol.logout();
        const info: SessionInfo = { loggedIn: false, expiresAt: null, bankSessionId: null };
        return info;
      }
      case 'accounts':
        return await sol.accounts();
      case 'transactions': {
        need('transactions');
        const p = job.params as { account?: unknown; from?: unknown; to?: unknown };
        for (const k of ['account', 'from', 'to'] as const) {
          if (typeof p[k] !== 'string' || p[k] === '') throw new Error(`Missing parameter: ${k}.`);
        }
        // The account comes from the request: only an account number the bank
        // lists now (sol.accounts(): ignored ones left out), never one ignored
        // in the config, for every bank before its implementation is asked.
        // Fetched and saved under the list's spelling (one directory per account).
        const asked = p.account as string;
        if (!isAccountNumber(asked)) throw new Error('Bad parameter: account (an account number: digits, dots or spaces).');
        transactionsPath(job.connection, asked, p.from as string, p.to as string); // bad dates fail here, before the bank is asked
        const conf = this.#opts.connection?.(job.connection);
        if (conf && isIgnored(conf.accounts, asked)) throw new Error(`Account ${asked} is ignored in the config.`);
        const listed = await sol.accounts();
        const found = Array.isArray(listed) ? listed.find((a) => a && typeof a.number === 'string' && accountKeyOf(a.number) === accountKeyOf(asked)) : undefined;
        if (!found) throw new Error(`Account ${asked} is not in the bank's account list.`);
        p.account = found.number;
        const rel = transactionsPath(job.connection, found.number, p.from as string, p.to as string);
        const rows = await sol.transactions(found.number, p.from as string, p.to as string);
        if (!Array.isArray(rows)) throw new Error('Bad transactions result.');
        return withSourceFile(rows, rel);
      }
      case 'sync':
        need('transactions');
        return await this.#sync(job, sol, emit, redact, redactDeep);
      case 'efaktura':
        need('eFaktura');
        return await this.#efaktura(job, sol, emit, redact);
      case 'pay': {
        need('payments');
        const mcp = payOrigin(job) === 'mcp';
        // A bank that approves eFakturas one at a time (SpareBank 1).
        if (sol.readApproval && sol.approveEFaktura) return await this.#payEach(job, sol, emit, ask, ownerAsk, 'efaktura', mcp);
        return await this.#pay(job, sol, emit, ask, ownerAsk, 'efaktura', mcp);
      }
      case 'payManual': {
        need('manualPayments');
        const mcp = payOrigin(job) === 'mcp';
        const each = !!(sol.readApproval && sol.approveManual && sol.registerManualPayments);
        // Started over MCP (no approval in the app): only where every payment
        // is signed with its own BankID showing it, checked before BankID starts.
        if (mcp && (!sol.features().has('bankIdPerPayment') || !each)) {
          this.#audit({ connection: job.connection, action: 'pay', jobId: job.id, outcome: 'refused', details: { kind: 'manual', origin: 'mcp', reason: 'no bankIdPerPayment' } });
          throw new Error(`Payment refused: ${job.connection} does not sign each payment with its own BankID showing it, so manual payments started over MCP are not allowed there. Pay them in the Personal Dashboard app.`);
        }
        // A bank that signs one payment per BankID (Flekkefjord).
        if (each) return await this.#payEach(job, sol, emit, ask, ownerAsk, 'manual', mcp);
        return await this.#pay(job, sol, emit, ask, ownerAsk, 'manual', mcp);
      }
    }
  }

  // The accounts Fetch all covers: the bank's list (saved like an accounts
  // job's result), then the configured, not ignored accounts not in it. A
  // list that cannot be read: the configured ones only (progress line);
  // "Not logged in." stops the sync.
  async #syncAccounts(job: Job, sol: BankingSolution, emit: Emit, redact: (s: string) => string): Promise<{ number: string; name: string }[]> {
    const conn = job.connection;
    const configured = this.#opts.accounts?.(conn) ?? [];
    let listed: Account[] = [];
    try {
      const r = await sol.accounts();
      if (!Array.isArray(r)) throw new Error('Bad accounts result.');
      listed = r.filter((a) => a && typeof a.number === 'string' && a.number !== '');
      const dir = this.#opts.dataDir;
      if (dir !== undefined && listed.length > 0) {
        try {
          appendBalances(dir, conn, listed);
          saveAccounts(dir, conn, listed);
        } catch {
          emit({ type: 'progress', message: 'The account list could not be stored.' });
        }
      }
    } catch (e) {
      if (job.state !== 'running' || this.#lost.has(job.id)) throw e;
      const message = redact(e instanceof Error ? e.message : String(e));
      if (/^Not logged in/.test(message)) {
        this.#setSession(conn, { loggedIn: false, expiresAt: null, bankSessionId: null });
        throw new Error(`${SYNC_STOPPED} the bank session ended (${message}). Log in and run Fetch all again.`);
      }
      emit({ type: 'progress', message: `The account list failed: ${message} Fetching the configured accounts.` });
    }
    const key = accountKeyOf;
    const out = listed.map((a) => ({ number: a.number, name: typeof a.name === 'string' ? a.name : '' }));
    for (const c of configured) if (!out.some((a) => key(a.number) === key(c.number))) out.push(c);
    return out;
  }

  // Fetch all: for each account the bank lists (sol.accounts(): configured
  // ones first in config order, ignored ones left out; saved like an
  // accounts job's result), then each configured account it did not list,
  // the chunks of syncPlan() (newest first, at most a calendar year each), each saved like
  // a transactions job. A failing chunk is recorded (progress event + audit
  // period-failed) and the account goes on with its next chunk. When the
  // bank session is gone ("Not logged in.", or the in-sync keepalive says
  // logged out) the whole sync stops and the job fails. It also fails when
  // nothing at all could be fetched.
  async #sync(job: Job, sol: BankingSolution, emit: Emit, redact: (s: string) => string, redactDeep: (v: unknown) => unknown): Promise<SyncResult> {
    const conn = job.connection;
    const dir = this.#opts.dataDir;
    const accounts = await this.#syncAccounts(job, sol, emit, redact);
    if (accounts.length === 0) throw new Error(`No accounts at ${conn}: the bank listed none and none are configured.`);
    const today = (this.#opts.now?.() ?? new Date()).toISOString().substring(0, 10);
    // All plans first (each from its own account's files), for "n of m".
    const plans = accounts.map((a): { account: { number: string; name: string }; periods: Period[]; error?: string; skip?: string } => {
      if (!isAccountNumber(a.number)) return { account: a, periods: [], skip: 'its number is not an account number' };
      try {
        transactionsPath(conn, a.number, today, today); // a bad account number fails here
        return { account: a, periods: syncPlan(dir === undefined ? [] : fetchedPeriods(dir, conn, a.number), today) };
      } catch (e) {
        return { account: a, periods: [], error: e instanceof Error ? e.message : String(e) };
      }
    });
    const total = plans.reduce((n, p) => n + p.periods.length, 0);
    const hasKeepalive = sol.features().has('keepalive');
    const keepaliveMs = (this.#opts.keepaliveSeconds?.(conn) ?? sol.keepaliveSeconds ?? 240) * 1000;
    // From the last keepalive the runner knows of, else from now.
    const known = Date.parse(this.connectionStatus(conn).lastKeepalive ?? '');
    let lastPing = Number.isNaN(known) ? Date.now() : known;
    let done = 0; // chunks of the accounts before this one
    const out: SyncAccountResult[] = [];
    const stillRunning = (): void => {
      if (job.state !== 'running') throw new Error('Job is not running.');
    };
    const sessionGone = (why: string): never => {
      this.#setSession(conn, { loggedIn: false, expiresAt: null, bankSessionId: null });
      throw new Error(`${SYNC_STOPPED} the bank session ended (${why}). Log in and run Fetch all again.`);
    };
    for (const plan of plans) {
      const a = plan.account;
      const label = a.name ? `${a.name} ${a.number}` : a.number;
      const res: SyncAccountResult = { account: a.number, periods: plan.periods.length, fetched: 0, transactions: 0, failed: [] };
      out.push(res);
      if (plan.skip !== undefined) {
        res.skipped = true;
        res.note = redact(`Skipped: ${plan.skip}. ${ignoreHint(a.number)}`);
        emit({ type: 'progress', message: `${label}: ${res.note}`, data: { account: a.number, skipped: true } });
        this.#audit({ connection: conn, action: 'sync', jobId: job.id, outcome: 'account-skipped', details: { account: a.number, message: plan.skip } });
      }
      if (plan.error !== undefined) {
        res.error = redact(plan.error);
        emit({ type: 'progress', message: `${label}: failed: ${res.error}`, data: { account: a.number, error: res.error } });
        this.#audit({ connection: conn, action: 'sync', jobId: job.id, outcome: 'account-failed', details: { account: a.number, message: res.error } });
      }
      for (const [i, p] of plan.periods.entries()) {
        stillRunning();
        const n = done + i + 1;
        try {
          if (hasKeepalive && Date.now() - lastPing >= keepaliveMs) {
            // Timed before the call: a keepalive that throws is not retried
            // before every later chunk; the chunk is still fetched.
            lastPing = Date.now();
            const info = await sol.keepalive().catch((e: unknown) => {
              emit({ type: 'progress', message: `Keepalive failed: ${e instanceof Error ? e.message : String(e)}` });
              return null;
            });
            stillRunning();
            if (info && typeof info.loggedIn === 'boolean') this.#setSession(conn, info, info.loggedIn);
            if (info && info.loggedIn === false) sessionGone('keepalive found it logged out');
          }
          emit({ type: 'progress', message: `${label}: ${p.from} – ${p.to} (${n} of ${total})`, data: { account: a.number, from: p.from, to: p.to, n, of: total } });
          const rel = transactionsPath(conn, a.number, p.from, p.to);
          const rows = await sol.transactions(a.number, p.from, p.to);
          if (!Array.isArray(rows)) throw new Error('Bad transactions result.');
          stillRunning();
          if (dir !== undefined) {
            try {
              saveTransactions(dir, rel, { connection: conn, account: a.number, from: p.from, to: p.to }, redactDeep(withSourceFile(rows, rel)) as Transaction[]);
            } catch {
              throw new Error('Cannot store the sync result.');
            }
          }
          res.fetched++;
          res.transactions += rows.length;
          const noDetails = rows.filter((r) => r && r.detailsMissing === true).length;
          if (noDetails > 0) res.detailsMissing = (res.detailsMissing ?? 0) + noDetails;
        } catch (e) {
          // Abandoned, the browser lost, or the session gone: the job ends here.
          if (job.state !== 'running' || this.#lost.has(job.id)) throw e;
          const message = redact(e instanceof Error ? e.message : String(e));
          if (message.startsWith(SYNC_STOPPED)) throw e;
          if (/^Not logged in/.test(message)) sessionGone(message);
          res.failed.push({ from: p.from, to: p.to, error: message });
          res.error ??= message;
          emit({ type: 'progress', message: `${label}: ${p.from} – ${p.to} failed: ${message}`, data: { account: a.number, from: p.from, to: p.to, error: message } });
          this.#audit({ connection: conn, action: 'sync', jobId: job.id, outcome: 'period-failed', details: { account: a.number, from: p.from, to: p.to, message } });
        }
      }
      done += plan.periods.length;
      if (res.fetched === 0 && res.error !== undefined) {
        res.note = redact(`Nothing fetched (${res.error}). ${ignoreHint(a.number)}`);
      }
    }
    // One account the bank refuses (or a number that is no account number)
    // does not fail the job; only when nothing could be fetched at all.
    const tried = out.filter((r) => !r.skipped);
    if (tried.length === 0) throw new Error(`Fetch all found nothing to fetch: ${out[0].note}`);
    if (tried.every((r) => r.fetched === 0 && r.error !== undefined)) {
      throw new Error(`Fetch all failed for every account: ${tried[0].error}`);
    }
    const result: SyncResult = { accounts: out };
    // eFaktura after the transactions (feature eFaktura only). Its failure
    // is recorded and does not fail the sync.
    if (sol.features().has('eFaktura')) {
      try {
        result.efaktura = await this.#efaktura(job, sol, emit, redact);
      } catch (e) {
        if (job.state !== 'running' || this.#lost.has(job.id)) throw e;
        const message = redact(e instanceof Error ? e.message : String(e));
        if (/^Not logged in/.test(message)) this.#setSession(conn, { loggedIn: false, expiresAt: null, bankSessionId: null });
        result.efaktura = { error: message };
        emit({ type: 'progress', message: `eFaktura failed: ${message}` });
      }
    }
    return result;
  }

  // eFaktura: the bank's list, then each invoice not yet saved (inbox or
  // filed; a "none" one is tried again): open it through the bank (hotel
  // tab), capture the document (efaktura-sites.ts), save it to the inbox
  // (invoices.ts), close the tab. One failing invoice is recorded and the
  // rest go on; "Not logged in." ends the job. keepalive() between invoices
  // (eFakturaPingDue: early enough that a slow invoice still fits before the
  // bank's idle logout, and after a failed one). Audited: counts only.
  async #efaktura(job: Job, sol: BankingSolution, emit: Emit, redact: (s: string) => string): Promise<EFakturaResult> {
    const conn = job.connection;
    if (!sol.eFakturas || !sol.openEFaktura) throw new Error(`Not supported by ${conn}.`);
    const dir = this.#opts.dataDir;
    const capture = this.#opts.captureHotel ?? ((t: HotelTab, o?: CaptureOptions) => defaultCaptureHotel(t, o));
    const stillRunning = (): void => {
      if (job.state !== 'running') throw new Error('Job is not running.');
    };
    await this.#resolveMarkers(job, sol, emit);
    stillRunning();
    const list = await sol.eFakturas();
    if (!Array.isArray(list)) throw new Error('Bad eFaktura result.');
    stillRunning();
    const validId = (id: unknown): id is string => typeof id === 'string' && EINVOICE_ID_RE.test(id);
    const isTodo = list.map((e) => !validId(e?.eInvoiceId) || dir === undefined || needsSaving(dir, conn, e.eInvoiceId));
    const m = isTodo.filter(Boolean).length;
    const res: EFakturaResult = { found: list.length, saved: 0, skipped: 0, failed: 0, none: 0, attention: 0, statusUpdated: 0, invoices: [] };
    // On every progress event, so the job line can say how far it is.
    const counts = (): EFakturaCounts => ({ found: res.found, toSave: m, saved: res.saved, savedWithoutDocument: res.none,
      failed: res.failed, savedBefore: res.found - m, statusUpdated: res.statusUpdated });
    emit({ type: 'progress', message: `eFaktura: ${list.length} found, ${m} to save`, data: { eFaktura: true, counts: counts(), found: list.length, of: m } });
    const hasKeepalive = sol.features().has('keepalive');
    const keepaliveMs = (this.#opts.keepaliveSeconds?.(conn) ?? sol.keepaliveSeconds ?? 240) * 1000;
    const known = Date.parse(this.connectionStatus(conn).lastKeepalive ?? '');
    let lastPing = Number.isNaN(known) ? Date.now() : known;
    const invoiceTimeoutMs = this.#opts.invoiceTimeoutMs ?? INVOICE_TIMEOUT_MS;
    let afterFailure = false;
    let n = 0;
    for (const [i, e] of list.entries()) {
      const id = String(e?.eInvoiceId ?? '');
      const sender = (typeof e?.sender?.name === 'string' && e.sender.name.trim() !== '') ? e.sender.name.trim() : 'Unknown sender';
      if (!isTodo[i]) {
        res.skipped++;
        if (dir !== undefined && validId(id) && savedInvoice(dir, id)?.kind === CORRUPT) {
          res.attention++;
          res.invoices.push({ eInvoiceId: id, sender, outcome: 'skipped', error: UNREADABLE });
          emit({ type: 'progress', message: `${sender}: skipped: ${UNREADABLE}`, data: { eFaktura: true, counts: counts(), error: UNREADABLE } });
        } else {
          res.invoices.push({ eInvoiceId: id, sender, outcome: 'skipped' });
          // Already saved (by this bank or another): this bank's listing of
          // it (and, for the bank that saved it, its status: paid?) goes
          // into the saved metadata, under the filing lock.
          if (dir !== undefined) {
            try {
              const r = listingChanged(dir, conn, e)
                ? await withFilingLock(dir, () => recordListing(dir, conn, e, this.#opts.now?.() ?? new Date()))
                : { written: false, statusChanged: false };
              if (r.statusChanged || r.written) {
                res.statusUpdated++;
                emit({ type: 'progress', message: `${sender}: ${r.statusChanged ? 'status' : 'bank data'} updated`, data: { eFaktura: true, counts: counts(), statusUpdated: true } });
              }
            } catch (err) {
              if (job.state !== 'running' || this.#lost.has(job.id)) throw err;
              emit({ type: 'progress', message: `${sender}: status not updated: ${redact(err instanceof Error ? err.message : String(err))}`, data: { eFaktura: true, counts: counts(), error: 'status' } });
            }
          }
        }
        continue;
      }
      n++;
      try {
        if (!validId(e.eInvoiceId)) throw new Error('Bad eInvoice id from the bank.');
        stillRunning();
        if (hasKeepalive && eFakturaPingDue({ now: Date.now(), lastPing, keepaliveMs, invoiceMs: invoiceTimeoutMs + TAB_CLOSE_MS, afterFailure })) {
          lastPing = Date.now();
          afterFailure = false;
          const info = await sol.keepalive().catch(() => null);
          stillRunning();
          if (info && typeof info.loggedIn === 'boolean') this.#setSession(conn, info, info.loggedIn);
          if (info && info.loggedIn === false) throw new Error('Not logged in.');
        }
        // Open + capture under one time limit. The tab is closed in every
        // case: when the work settles, at the time limit, or (opened only
        // after the limit) as soon as it arrives.
        let tab: HotelTab | null = null;
        let gaveUp = false;
        const closeTab = async (t: HotelTab) => { await t.close().catch(() => {}); };
        // No new document of a multi-document invoice is started past this
        // (the capture returns what it has before the time limit).
        const deadline = Date.now() + Math.max(0, invoiceTimeoutMs - CAPTURE_MARGIN_MS);
        const work = (async () => {
          const t = await sol.openEFaktura!(id);
          if (gaveUp) {
            await closeTab(t);
            throw new Error(TIMED_OUT);
          }
          tab = t;
          return await capture(t, { deadline });
        })();
        work.catch(() => {});
        let timer: NodeJS.Timeout | undefined;
        let c: Captured;
        try {
          c = await Promise.race([work, new Promise<never>((_, reject) => {
            timer = setTimeout(() => { gaveUp = true; reject(new Error(TIMED_OUT)); }, invoiceTimeoutMs);
          })]);
        } finally {
          clearTimeout(timer);
          const t = tab as HotelTab | null;
          if (t) await closeTab(t);
          try {
            this.#opts.afterInvoice?.(conn);
          } catch {
            console.error(`bank-worker: ${conn}: cleaning the downloads dir failed`);
          }
        }
        stillRunning();
        if (dir !== undefined) {
          try {
            const meta = invoiceMeta(conn, e, c, this.#opts.now?.() ?? new Date());
            await withFilingLock(dir, () => saveToInbox(dir, conn, meta, c.files, c.documents ?? []));
          } catch (err) {
            throw new Error(err instanceof Error && /already saved/.test(err.message) ? err.message : 'Cannot store the eFaktura.');
          }
        }
        res.saved++;
        if (c.kind === 'none') res.none++;
        res.invoices.push({ eInvoiceId: id, sender, outcome: 'saved', kind: c.kind });
        emit({ type: 'progress', message: `${sender}: saved (${c.kind}) ${n} of ${m}`, data: { eFaktura: true, counts: counts(), n, of: m, kind: c.kind } });
      } catch (err) {
        if (job.state !== 'running' || this.#lost.has(job.id)) throw err;
        const message = redact(err instanceof Error ? err.message : String(err));
        if (/^Not logged in/.test(message)) throw err;
        afterFailure = true;
        res.failed++;
        res.invoices.push({ eInvoiceId: id, sender, outcome: 'failed', error: message });
        emit({ type: 'progress', message: `${sender}: failed: ${message} (${n} of ${m})`, data: { eFaktura: true, counts: counts(), n, of: m, error: message } });
      }
    }
    this.#audit({ connection: conn, action: 'efaktura', jobId: job.id, outcome: 'summary',
      details: { found: res.found, saved: res.saved, skipped: res.skipped, failed: res.failed, none: res.none, attention: res.attention, statusUpdated: res.statusUpdated } });
    return res;
  }

  // Pay filed eFakturas that pay from this connection in one signing
  // (params {invoices: [eInvoiceId]}). THIS MOVES MONEY; the order is fixed:
  //  1. the filed metadata of each, found by id whatever connection saved
  //     it (under the filing lock), through the batch rules (payments.ts
  //     buildBatch: filed, unpaid, document, banks agree, pay-from account
  //     over all connections and in this one, limits, ...): any problem
  //     refuses the whole batch before the bank is touched;
  //  2. registerPayments(): the bank's duplicate warning pauses for the
  //     owner (input confirm-duplicate; only "yes:<token>" resends);
  //  3. openSigning(): the bank's signing text, compared with the payments
  //     (compareSigning, exact): any difference stops here, nothing ticked;
  //  4. the owner approves exactly these lines (input approve-payment, data
  //     {token, expected, signing, matches, sumNok}; only
  //     "approve:<token>" with this question's fresh random token counts,
  //     anything else, a timeout or a late answer stops here);
  //  5. the payment marker {state: signing, connection, bundleId, ...} on each invoice
  //     (invoices.ts PaymentMarker, under the lock): until resolved, no batch
  //     takes it again (the outcome may be "paid");
  //  6. sign() (BankID); 7. paymentReceipt(), read once also when sign()
  //     failed: COMPLETED -> paidBy/paidAt, marker completed (markPaid);
  //     explicitly not completed -> marker failed (payable again); else the
  //     marker stays (unknown) and the message says to check the bank.
  // Unresolved markers paid from the connection get their bundle's receipt
  // read at the start of every pay and efaktura job (#resolveMarkers).
  // Never calls keepalive(): nothing may reload the bank tab while signing
  // (the queued keepalive job waits for this job). Registered payments
  // that were not signed are reported (the bank never pays them); none are
  // deleted. Audited (action pay): batch, each registration (amount,
  // accounts, KID), signing verified / mismatch (fields), approved /
  // cancelled, signed, receipt (status per item).
  // kind manual (job payManual): the same flow for manual invoices
  // (buildManualBatch: manual ones only, KID or message, check digits;
  // registerManualPayments); pay (kind efaktura) refuses manual invoices.
  // The marker and the audit carry the message of a message payment.
  // mcp (params origin 'mcp', set only by PHP's MCP pay tools; jobs.ts
  // #perform refuses a manual one without bankIdPerPayment): step 4 is not
  // asked, the owner approves in BankID only (audit approved with approvedBy
  // 'bankid (mcp)'); the limits are capped by maxMcpPaymentNok (#payBatch);
  // everything else is the same.
  async #pay(job: Job, sol: BankingSolution, emit: Emit, implAsk: Ask, ownerAsk: Ask, kind: 'efaktura' | 'manual', mcp = false): Promise<PayResult> {
    const conn = job.connection;
    const register = kind === 'manual' ? sol.registerManualPayments?.bind(sol) : sol.registerPayments?.bind(sol);
    if (!register || !sol.openSigning || !sol.sign || !sol.paymentReceipt) throw new Error(`Not supported by ${conn}.`);
    const { dir, found, batch } = await this.#payBatch(job, sol, emit, kind, mcp);
    const now = (): Date => this.#opts.now?.() ?? new Date();
    const items = batch.items;
    const sumNok = batch.sumOre / 100;
    const kr = (amount: number): string => `${oreText(toOre(amount) ?? 0)} kr`;
    const count = (n: number): string => `${n} payment${n === 1 ? '' : 's'}`;
    const audit = (outcome: string, details: Record<string, unknown> = {}): void => {
      this.#audit({ connection: conn, action: 'pay', jobId: job.id, outcome, details });
    };
    const stillRunning = (): void => {
      if (job.state !== 'running') throw new Error('Job is not running.');
    };
    audit('batch', { ...(kind === 'manual' ? { kind } : {}), ...(mcp ? { origin: 'mcp' } : {}), invoices: items.map((i) => i.eInvoiceId), count: items.length, sumNok });
    emit({ type: 'progress', message: `Registering ${count(items.length)}, ${kr(sumNok)} in all`, data: { pay: true, step: 'register', count: items.length, sumNok } });

    const counter = { n: 0 };
    let page: SigningPage | null = null;
    let left = false;
    const leave = async (): Promise<void> => {
      if (left || page === null || !sol.cancelSigning) return;
      left = true;
      await sol.cancelSigning(page).catch(() => {});
    };
    let reg: Registered;
    try {
      reg = await this.#register(job, items, found, register, emit, ownerAsk, counter);
      stillRunning();
      if (counter.n !== items.length || typeof reg?.bundleId !== 'string' || reg.bundleId === '') throw new Error('The bank did not register every payment.');
      emit({ type: 'progress', message: 'Reading what the bank asks to sign', data: { pay: true, step: 'open-signing' } });
      page = await sol.openSigning(reg);
      const openedAt = Date.now();
      stillRunning();
      // The job reads the raw text itself (the text sign() checks is still
      // on the page); the implementation's own reading must agree with it.
      const text = typeof page?.text === 'string' ? page.text : '';
      const parsed = parseSigningText(text);
      const cmp = compareSigning(items, parsed.lines, parsed.unknown);
      if (cmp.ok && JSON.stringify({ lines: page.lines, unknown: page.unknown }) !== JSON.stringify(parsed)) {
        cmp.ok = false;
        cmp.problems.push('the signing text was read in two different ways');
      }
      if (!cmp.ok) {
        audit('signing-mismatch', { problems: cmp.problems });
        await leave();
        throw new Error(`The bank's signing text does not match the payments (${cmp.problems.join('; ')}): stopped before signing.`);
      }
      audit('signing-verified', { count: parsed.lines.length });
      if (mcp) {
        // Started over MCP: no question in the app; approved only in BankID.
        audit('approved', { approvedBy: MCP_APPROVED_BY });
        emit({ type: 'progress', message: MCP_NOTE, data: { pay: true, step: 'approved', approvedBy: MCP_APPROVED_BY } });
      } else {
        const token = crypto.randomBytes(16).toString('hex');
        const windowMs = this.#opts.signingWindowMs ?? SIGNING_WINDOW_MS;
        const answer = await ownerAsk('approve-payment', `Approve and sign ${count(items.length)}, ${kr(sumNok)} in all, with BankID?`, {
          token,
          expected: items.map((it, i) => ({ ...it, dueDate: batch.dueDates[i] })),
          signing: parsed.lines,
          matches: cmp.matches,
          sumNok,
          // The bank's own text as read (the app shows it whole), and how long
          // an answer still counts: the 200 s signing window or the 2-minute
          // input timeout, whichever ends first (the app's countdown).
          text,
          secondsLeft: Math.max(0, Math.floor(Math.min(windowMs - (Date.now() - openedAt), INPUT_TIMEOUT_MS) / 1000)),
        });
        if (answer !== `approve:${token}`) {
          audit('cancelled');
          await leave();
          throw new Error('Not approved: nothing was signed.');
        }
        if (Date.now() - openedAt > windowMs) {
          audit('cancelled', { reason: 'late' });
          await leave();
          throw new Error('Approved too late for the bank\'s signing page: nothing was signed.');
        }
        stillRunning();
        audit('approved');
      }
    } catch (e) {
      await leave();
      const msg = e instanceof Error ? e.message : String(e);
      const notSigned = counter.n === 0 ? ''
        : ` ${counter.n} registered payment${counter.n === 1 ? ' was' : 's were'} not signed; the bank never pays unsigned payments.`;
      throw new Error(`${msg}${notSigned}`);
    }

    // The payment marker on every invoice before anything is ticked: from
    // here on the outcome may be "paid", so no later batch may take these
    // invoices until a receipt (or the owner, by hand) resolves it.
    const startedAt = now().toISOString();
    // Nothing signed yet: every marker of this bundle back to failed
    // (NOT_SIGNED), best effort, one by one.
    const notSigned = (ids: string[]): void => {
      for (const id of ids) {
        try {
          markFailed(dir, id, reg.bundleId, NOT_SIGNED, now());
        } catch {
          console.error('bank-worker: pay: cannot roll back a payment marker');
        }
      }
    };
    let marked: string[] = [];
    try {
      marked = await withFilingLock(dir, () => {
        const done: string[] = [];
        for (const it of items) {
          let ok = false;
          try {
            ok = markSigning(dir, it.eInvoiceId, { connection: conn, bundleId: reg.bundleId, startedAt, jobId: job.id, fromAccount: it.fromAccount,
              toAccount: it.toAccount, amount: it.amount, kid: it.kid, ...(it.message !== undefined ? { message: it.message } : {}), paymentDate: it.paymentDate,
              ...(mcp ? { origin: 'mcp' as const } : {}) },
              // Unchanged since the batch was built (an edit while the job ran refuses it).
              paidFields(found.find((c) => c.eInvoiceId === it.eInvoiceId)?.meta));
          } catch {
            ok = false;
          }
          if (!ok) break;
          done.push(it.eInvoiceId);
        }
        if (done.length !== items.length) notSigned(done);
        return done;
      });
    } catch {
      marked = [];
    }
    if (marked.length !== items.length) {
      await leave();
      audit('cancelled', { reason: 'marker' });
      throw new Error(`Could not record the payments before signing: nothing was signed. An invoice may have been changed or paid meanwhile. ${counter.n} registered payment${counter.n === 1 ? ' was' : 's were'} not signed; the bank never pays unsigned payments.`);
    }
    audit('signing-started', { bundleId: reg.bundleId, invoices: items.map((i) => i.eInvoiceId) });

    emit({ type: 'progress', message: 'Signing with BankID', data: { pay: true, step: 'sign' } });
    let signError: string | null = null;
    // mcp: whether BankID was shown at all (a bankid-waiting while signing).
    let bankIdShown = false;
    const signEmit: Emit = (e) => {
      if (e.type === 'bankid-waiting') bankIdShown = true;
      emit(e);
    };
    try {
      await sol.sign(page!, signEmit, implAsk);
      audit('signed', { bundleId: reg.bundleId });
    } catch (e) {
      signError = e instanceof Error ? e.message : String(e);
      audit('sign-failed', { message: signError, started: !(e instanceof SigningNotStartedError) });
      await leave();
      if (e instanceof SigningNotStartedError) {
        // Nothing was ticked or clicked: nothing can be signed. No receipt needed.
        await withFilingLock(dir, () => notSigned(items.map((i) => i.eInvoiceId))).catch(() => {});
        throw new Error(`Signing did not start: ${signError} Nothing was signed. ${counter.n} registered payment${counter.n === 1 ? ' was' : 's were'} not signed; the bank never pays unsigned payments.`);
      }
    }

    // The receipt, read once (read-only), also after a failed signing: it is
    // the only way to know whether the bank got the signature.
    let receipt: ReceiptItem[] | null = null;
    let receiptError: string | null = null;
    try {
      const r = await sol.paymentReceipt(reg);
      if (!Array.isArray(r)) throw new Error('Bad receipt.');
      receipt = r;
    } catch (e) {
      receiptError = e instanceof Error ? e.message : String(e);
      audit('receipt-failed', { message: receiptError });
    }
    const out = await this.#applyReceipt(job, dir, reg.bundleId, items, receipt, emit, signError === null);
    audit('receipt', { bundleId: reg.bundleId, read: receipt !== null, items: out.map((o) => ({ eInvoiceId: o.eInvoiceId, status: o.status, outcome: o.outcome })) });
    // mcp: paid with no BankID step: nobody approved it (one bundle: nothing left to stop).
    const noBankId = mcp && !bankIdShown ? out.filter((o) => o.outcome === 'paid') : [];
    if (noBankId.length > 0) {
      audit('approved-without-bankid', { bundleId: reg.bundleId, invoices: noBankId.map((o) => o.eInvoiceId) });
      const lines = noBankId.map((o) => noBankIdLine(o.sender !== '' ? o.sender : o.eInvoiceId));
      emit({ type: 'progress', message: lines.join('; '), data: { pay: true, step: 'alarm', approvedWithoutBankId: noBankId.map((o) => o.eInvoiceId) } });
      throw new Error(`Stopped: ${lines.join('; ')}. ${out.filter((x) => x.outcome === 'paid').length} of ${items.length} paid.`);
    }
    const n = (o: PayItemResult['outcome']): number => out.filter((x) => x.outcome === o).length;
    const unknownNote = (k: number): string => (k === 0 ? '' : ` ${unknownText(k)}`);
    const summary = `${n('paid')} paid, ${n('failed')} not paid, ${n('unknown')} unknown`;
    if (signError !== null) {
      const rc = receipt === null ? `The receipt could not be read (${receiptError}).` : `The bank's receipt: ${summary}.`;
      throw new Error(`Signing did not complete: ${signError} ${rc}${unknownNote(n('unknown'))}`);
    }
    if (receipt === null) {
      throw new Error(`Signed, but the receipt could not be read (${receiptError}).${unknownNote(n('unknown'))}`);
    }
    if (n('unknown') > 0) throw new Error(`Signed. The bank's receipt: ${summary}.${unknownNote(n('unknown'))}`);
    const paid = n('paid');
    return { bundleId: reg.bundleId, count: items.length, sumNok, paid, notPaid: items.length - paid, unknown: n('unknown'), items: out };
  }

  // Step 1 of #pay and #payEach: the batch from the filed metadata (under the
  // filing lock; markers of this connection resolved first). Any problem
  // refuses the whole batch before the bank is touched.
  // mcp: each payment and the sum also at most maxMcpPaymentNok (default 10 000).
  async #payBatch(job: Job, sol: BankingSolution, emit: Emit, kind: 'efaktura' | 'manual', mcp: boolean): Promise<{ dir: string; found: PayCandidate[]; batch: Batch }> {
    const conn = job.connection;
    const dir = this.#opts.dataDir;
    if (dir === undefined) throw new Error('Payment refused: no data dir.');
    const ids = (job.params as { invoices?: unknown }).invoices;
    if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string' && EINVOICE_ID_RE.test(x))) {
      throw new Error('Payment refused: invoices must be a list of eInvoice ids.');
    }
    const config = this.#opts.connection?.(conn);
    if (!config) throw new Error(`Payment refused: no configuration for ${conn}.`);
    const limits = { maxPaymentNok: config.maxPaymentNok ?? DEFAULT_MAX_PAYMENT_NOK, maxBatchNok: config.maxBatchNok ?? DEFAULT_MAX_BATCH_NOK };
    if (mcp) {
      const cap = config.maxMcpPaymentNok ?? DEFAULT_MAX_MCP_PAYMENT_NOK;
      limits.maxPaymentNok = Math.min(limits.maxPaymentNok, cap);
      limits.maxBatchNok = Math.min(limits.maxBatchNok, cap);
    }
    const accounts = allPayAccounts(this.#opts.allConnections?.() ?? [config]);
    const now = (): Date => this.#opts.now?.() ?? new Date();
    await this.#resolveMarkers(job, sol, emit);
    const found = ids.length >= 1 && ids.length <= MAX_BATCH
      ? await withFilingLock(dir, () => [...new Set(ids as string[])].map((id) => filedForPayment(dir, id)))
      : [];
    const batch = kind === 'manual'
      ? buildManualBatch(ids as string[], found, accounts, conn, limits, osloToday(now()), { message: sol.features().has('manualPaymentsMessage') })
      : buildBatch(ids as string[], found, accounts, conn, limits, osloToday(now()));
    if (batch.errors.length > 0) throw new Error(`Payment refused: ${batch.errors.join('; ')}.`);
    if (mcp) {
      // The daily MCP total: payments started over MCP from this connection in the last
      // 24 hours (markers origin mcp; paid or unknown) plus this batch.
      const daily = config.maxMcpDailyNok ?? DEFAULT_MAX_MCP_DAILY_NOK;
      const spent = await withFilingLock(dir, () => mcpSpentOre(dir, conn, now()));
      if (spent + batch.sumOre > daily * 100) {
        throw new Error(`Payment refused: over the limit of ${oreText(daily * 100)} kr per 24 hours for payments started over MCP (${oreText(spent)} kr already). Pay it in the Personal Dashboard app.`);
      }
    }
    return { dir, found, batch };
  }

  // Registers the batch with the bank (#pay, and #payEach for manual
  // payments): the bank's duplicate warning asks the owner (only
  // "yes:<token>" resends), each registration is audited, and a job that is no
  // longer running stops after the current one. counter.n = how many the bank
  // accepted (also when this throws).
  async #register(job: Job, items: PaymentItem[], found: PayCandidate[], register: (items: PaymentItem[], hooks: PaymentHooks) => Promise<Registered>,
    emit: Emit, ownerAsk: Ask, counter: { n: number }): Promise<Registered> {
    const conn = job.connection;
    const kr = (amount: number): string => `${oreText(toOre(amount) ?? 0)} kr`;
    const audit = (outcome: string, details: Record<string, unknown> = {}): void => {
      this.#audit({ connection: conn, action: 'pay', jobId: job.id, outcome, details });
    };
    const stillRunning = (): void => {
      if (job.state !== 'running') throw new Error('Job is not running.');
    };
    return await register(items, {
      confirmDuplicate: async (item: PaymentItem) => {
        stillRunning();
        const token = crypto.randomBytes(16).toString('hex');
        const earlier = found.find((c) => c.eInvoiceId === item.eInvoiceId)?.meta?.payment ?? null;
        const answer = await ownerAsk('confirm-duplicate',
          `The bank says this looks like a payment already registered: ${item.sender} ${kr(item.amount)}. ${duplicateHistory(earlier)} Pay anyway?`,
          { token, item: { ...item }, earlier });
        const yes = answer === `yes:${token}`;
        audit(yes ? 'duplicate-confirmed' : 'duplicate-declined', { eInvoiceId: item.eInvoiceId });
        stillRunning();
        return yes;
      },
      registered: (item: PaymentItem) => {
        counter.n++;
        audit('registered', { eInvoiceId: item.eInvoiceId, amount: item.amount, currency: item.currency, toAccount: item.toAccount, kid: item.kid,
          ...(item.message !== undefined ? { message: item.message } : {}), fromAccount: item.fromAccount, paymentDate: item.paymentDate });
        emit({ type: 'progress', message: `${item.sender}: registered (${counter.n} of ${items.length})`, data: { pay: true, step: 'registered', eInvoiceId: item.eInvoiceId, n: counter.n, of: items.length } });
        // Cancelled (sign out) while this one was being registered: no
        // further create. The implementation calls this after each
        // registration, so throwing here stops it before the next one.
        if (job.state !== 'running') {
          audit('stopped', { reason: 'job not running', registered: counter.n, of: items.length });
          throw new Error(`Job is not running: stopped after ${counter.n} of ${items.length} registrations.`);
        }
      },
    });
  }

  // Pay one per approval at the bank: filed eFakturas (kind efaktura, a bank
  // that approves eFakturas one at a time: readApproval + approveEFaktura,
  // SpareBank 1) or manual invoices (kind manual, a bank that signs one
  // payment per BankID: registerManualPayments + readApproval +
  // approveManual, Flekkefjord). THIS MOVES MONEY; the same rules as #pay,
  // per invoice, in a fixed order:
  //  1. the batch as #pay (#payBatch: every rule and limit, all or nothing);
  //     kind manual: then every payment registered with the bank as in #pay
  //     (#register: duplicate warning asks the owner; registered payments
  //     are never signed by registering, and never deleted);
  //  2. readApproval() for each invoice: the bank's own data for approving
  //     it (manual: the registered payment as the bank holds it), as a
  //     signing line; the job parses the text itself and it must
  //     match the expected payment exactly (compareSigning; the
  //     implementation's reading must agree): any difference stops here,
  //     nothing sent to the bank (manual: nothing signed);
  //  3. the owner approves the whole batch once (input approve-payment, the
  //     same data as #pay: {token, expected, signing, matches, sumNok, text,
  //     secondsLeft, oneByOne}, manual also bankIdEach; only
  //     "approve:<token>" counts);
  //  4. then one invoice at a time, in order: readApproval() again and the
  //     same exact compare (a difference stops before this invoice is sent
  //     to the bank); its payment marker (under the lock; a failed write
  //     stops); approveEFaktura() / approveManual() (the bank's approve
  //     call, BankID with the code word when the bank asks; manual: the
  //     implementation compares what BankID will be asked to sign with the
  //     payment before the code word is shown; the bank's duplicate warning
  //     asks the owner as in #pay); paymentReceipt() of that one invoice
  //     (read also when the approval failed after it was sent):
  //     paid -> the next invoice; SigningNotStartedError -> marker failed
  //     (NOT_SIGNED), payable again; a rejection -> failed; else unknown
  //     (the marker stays: locked until resolved). Anything but paid stops
  //     the rest (not started, no marker); the ones paid stay paid.
  // Never calls keepalive(). Audited like #pay (batch with oneByOne,
  // registered, signing-verified / signing-mismatch, approved / cancelled,
  // per invoice signing-started, signed / sign-failed, receipt, stopped).
  // mcp: as #pay (step 3 not asked; approvedBy 'bankid (mcp)'; MCP cap).
  async #payEach(job: Job, sol: BankingSolution, emit: Emit, implAsk: Ask, ownerAsk: Ask, kind: 'efaktura' | 'manual', mcp = false): Promise<PayResult> {
    const conn = job.connection;
    const manual = kind === 'manual';
    if (!sol.readApproval || !sol.paymentReceipt || (manual ? !sol.approveManual || !sol.registerManualPayments : !sol.approveEFaktura)) {
      throw new Error(`Not supported by ${conn}.`);
    }
    const { dir, found, batch } = await this.#payBatch(job, sol, emit, kind, mcp);
    const now = (): Date => this.#opts.now?.() ?? new Date();
    const items = batch.items;
    const sumNok = batch.sumOre / 100;
    const kr = (amount: number): string => `${oreText(toOre(amount) ?? 0)} kr`;
    const count = (n: number): string => `${n} payment${n === 1 ? '' : 's'}`;
    const label = (it: PaymentItem): string => (it.sender !== '' ? it.sender : it.eInvoiceId);
    // A message without its closing period (more text follows it).
    const bare = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/[.\s]+$/, '');
    const audit = (outcome: string, details: Record<string, unknown> = {}): void => {
      this.#audit({ connection: conn, action: 'pay', jobId: job.id, outcome, details });
    };
    const stillRunning = (): void => {
      if (job.state !== 'running') throw new Error('Job is not running.');
    };
    // Manual: registered payments that were not signed (the bank never pays them).
    const unsigned = (k: number): string => (!manual || k === 0 ? ''
      : ` ${k} registered payment${k === 1 ? ' was' : 's were'} not signed; the bank never pays unsigned payments.`);
    // The bank's view of one invoice, read and compared exactly (as #pay
    // compares a signing text). Throws the stop message on any difference.
    const verified = async (it: PaymentItem): Promise<SigningPage> => {
      const page = await sol.readApproval!(it);
      const text = typeof page?.text === 'string' ? page.text : '';
      const parsed = parseSigningText(text);
      const cmp = compareSigning([it], parsed.lines, parsed.unknown);
      if (cmp.ok && JSON.stringify({ lines: page.lines, unknown: page.unknown }) !== JSON.stringify(parsed)) {
        cmp.ok = false;
        cmp.problems.push('the bank\'s data was read in two different ways');
      }
      if (!cmp.ok) {
        audit('signing-mismatch', { eInvoiceId: it.eInvoiceId, problems: cmp.problems });
        throw new Error(`What the bank shows for ${label(it)} does not match the payment (${cmp.problems.join('; ')})`);
      }
      return page;
    };
    audit('batch', { ...(manual ? { kind } : {}), ...(mcp ? { origin: 'mcp' } : {}), invoices: items.map((i) => i.eInvoiceId), count: items.length, sumNok, oneByOne: true });

    // 1. (manual) Every payment registered with the bank.
    const counter = { n: 0 };
    if (manual) {
      emit({ type: 'progress', message: `Registering ${count(items.length)}, ${kr(sumNok)} in all`, data: { pay: true, step: 'register', count: items.length, sumNok } });
      try {
        const reg = await this.#register(job, items, found, sol.registerManualPayments!.bind(sol), emit, ownerAsk, counter);
        stillRunning();
        if (counter.n !== items.length || typeof reg?.bundleId !== 'string' || reg.bundleId === '') throw new Error('The bank did not register every payment.');
      } catch (e) {
        throw new Error(`${bare(e)}: stopped, nothing was signed.${unsigned(counter.n)}`);
      }
    }
    emit({ type: 'progress', message: `Reading ${count(items.length)} at the bank, ${kr(sumNok)} in all`, data: { pay: true, step: 'read', count: items.length, sumNok } });

    // 2. + 3. Every invoice as the bank shows it, then the owner's approval of the batch.
    const pages: SigningPage[] = [];
    try {
      for (const it of items) {
        pages.push(await verified(it));
        stillRunning();
      }
    } catch (e) {
      throw new Error(manual ? `${bare(e)}: stopped, nothing was signed.${unsigned(counter.n)}` : `${bare(e)}: stopped, nothing was sent to the bank.`);
    }
    const lines = pages.flatMap((p) => parseSigningText(p.text).lines);
    audit('signing-verified', { count: lines.length });
    if (mcp) {
      // Started over MCP: no question in the app; each payment is approved only in BankID.
      audit('approved', { approvedBy: MCP_APPROVED_BY });
      emit({ type: 'progress', message: MCP_NOTE, data: { pay: true, step: 'approved', approvedBy: MCP_APPROVED_BY } });
    } else {
      const token = crypto.randomBytes(16).toString('hex');
      const answer = await ownerAsk('approve-payment', manual
        ? `Approve and sign ${count(items.length)}, ${kr(sumNok)} in all, with BankID? The bank signs them one at a time, with a BankID request for each.`
        : `Approve and pay ${count(items.length)}, ${kr(sumNok)} in all? The bank approves them one at a time, with BankID when it asks.`, {
        token,
        expected: items.map((it, i) => ({ ...it, dueDate: batch.dueDates[i] })),
        signing: lines,
        matches: items.map(() => true),
        sumNok,
        text: pages.map((p) => p.text).join('\n\n'),
        secondsLeft: Math.floor(INPUT_TIMEOUT_MS / 1000),
        oneByOne: true,
        ...(manual ? { bankIdEach: true } : {}),
      });
      if (answer !== `approve:${token}`) {
        audit('cancelled');
        throw new Error(manual ? `Not approved: nothing was signed.${unsigned(counter.n)}` : 'Not approved: nothing was sent to the bank.');
      }
      stillRunning();
      audit('approved');
    }

    // 4. One at a time.
    const out: PayItemResult[] = [];
    const bundleIds: string[] = [];
    let stop: string | null = null;
    for (const [i, it] of items.entries()) {
      const n = `${i + 1} of ${items.length}`;
      if (job.state !== 'running') {
        stop = 'Job is not running';
        break;
      }
      emit({ type: 'progress', message: `${label(it)}: checking at the bank (${n})`, data: { pay: true, step: 'check', eInvoiceId: it.eInvoiceId, n: i + 1, of: items.length } });
      let page: SigningPage;
      try {
        page = await verified(it);
        stillRunning();
      } catch (e) {
        stop = `${bare(e)}: stopped before it was sent to the bank`;
        break;
      }
      const bundleId = `${job.id}-${i + 1}`;
      const startedAt = now().toISOString();
      // Manual: the bank's id of the registered payment, so a later receipt finds exactly that payment.
      const bankId = (page.data as { bankPaymentId?: unknown } | undefined)?.bankPaymentId;
      const bankPaymentId = manual && typeof bankId === 'string' && /^\d{1,40}$/.test(bankId) ? bankId : undefined;
      let marked = false;
      try {
        marked = await withFilingLock(dir, () => markSigning(dir, it.eInvoiceId, { connection: conn, bundleId, startedAt, jobId: job.id, fromAccount: it.fromAccount,
          toAccount: it.toAccount, amount: it.amount, kid: it.kid, ...(it.message !== undefined ? { message: it.message } : {}), paymentDate: it.paymentDate,
          ...(bankPaymentId !== undefined ? { bankPaymentId } : {}), ...(mcp ? { origin: 'mcp' as const } : {}) },
          paidFields(found.find((c) => c.eInvoiceId === it.eInvoiceId)?.meta)));
      } catch {
        marked = false;
      }
      if (!marked) {
        audit('cancelled', { reason: 'marker', eInvoiceId: it.eInvoiceId });
        stop = `Could not record the payment of ${label(it)} before approving it (it may have been changed or paid meanwhile): stopped before it was sent to the bank`;
        break;
      }
      bundleIds.push(bundleId);
      audit('signing-started', { bundleId, invoices: [it.eInvoiceId] });
      emit({ type: 'progress', message: `${label(it)}: ${manual ? 'signing' : 'approving'} at the bank (${n})`, data: { pay: true, step: 'sign', eInvoiceId: it.eInvoiceId, n: i + 1, of: items.length } });
      let signError: string | null = null;
      // mcp: whether BankID was shown for this payment (a bankid-waiting while approving).
      let bankIdShown = false;
      const itemEmit: Emit = (e) => {
        if (e.type === 'bankid-waiting') bankIdShown = true;
        emit(e);
      };
      try {
        if (manual) {
          await sol.approveManual!(it, page, itemEmit, implAsk);
        } else {
          await sol.approveEFaktura!(it, page, itemEmit, implAsk, {
            confirmDuplicate: async (item: PaymentItem) => {
              stillRunning();
              const t = crypto.randomBytes(16).toString('hex');
              const earlier = found.find((c) => c.eInvoiceId === item.eInvoiceId)?.meta?.payment ?? null;
              const a = await ownerAsk('confirm-duplicate',
                `The bank says this looks like a payment already made: ${item.sender} ${kr(item.amount)}. ${duplicateHistory(earlier)} Pay anyway?`,
                { token: t, item: { ...item }, earlier });
              const yes = a === `yes:${t}`;
              audit(yes ? 'duplicate-confirmed' : 'duplicate-declined', { eInvoiceId: item.eInvoiceId });
              stillRunning();
              return yes;
            },
          });
        }
        audit('signed', { bundleId });
      } catch (e) {
        signError = e instanceof Error ? e.message : String(e);
        audit('sign-failed', { bundleId, message: signError, started: !(e instanceof SigningNotStartedError) });
        if (e instanceof SigningNotStartedError) {
          // Nothing was sent (or the bank refused it): not paid, payable again.
          await withFilingLock(dir, () => markFailed(dir, it.eInvoiceId, bundleId, NOT_SIGNED, now())).catch(() => {
            console.error('bank-worker: pay: cannot roll back a payment marker');
          });
          out.push({ eInvoiceId: it.eInvoiceId, sender: it.sender, amount: it.amount, paymentDate: it.paymentDate, status: NOT_SIGNED, completed: false, paid: false,
            outcome: 'failed', error: `not approved (${signError})` });
          emit({ type: 'progress', message: `${label(it)}: not approved: ${signError}`, data: { pay: true, step: 'receipt', eInvoiceId: it.eInvoiceId, paid: false, outcome: 'failed' } });
          stop = `${label(it)} was not approved: ${bare(signError)}`;
          break;
        }
      }
      // Its outcome from the bank, read once (read-only), also after a failure.
      let receipt: ReceiptItem[] | null = null;
      let receiptError: string | null = null;
      try {
        const r = await sol.paymentReceipt({ bundleId, items: [it] });
        if (!Array.isArray(r)) throw new Error('Bad receipt.');
        receipt = r;
      } catch (e) {
        receiptError = e instanceof Error ? e.message : String(e);
        audit('receipt-failed', { bundleId, message: receiptError });
      }
      const [res] = await this.#applyReceipt(job, dir, bundleId, [it], receipt, emit, signError === null);
      audit('receipt', { bundleId, read: receipt !== null, items: [{ eInvoiceId: res.eInvoiceId, status: res.status, outcome: res.outcome }] });
      out.push(res);
      if (mcp && res.outcome === 'paid' && !bankIdShown) {
        // Approved with no BankID step (the bank asked for none): nobody approved it.
        // It is paid; nothing more is sent in this job.
        audit('approved-without-bankid', { bundleId, eInvoiceId: it.eInvoiceId });
        emit({ type: 'progress', message: noBankIdLine(label(it)), data: { pay: true, step: 'alarm', eInvoiceId: it.eInvoiceId } });
        stop = noBankIdLine(label(it));
        break;
      }
      if (res.outcome !== 'paid') {
        const why = signError !== null ? `approving it did not complete: ${bare(signError)}` : 'the bank does not show it approved';
        const rc = receipt === null ? ` (its status could not be read: ${bare(receiptError)})` : '';
        stop = `${label(it)}: ${why}${rc}`;
        break;
      }
    }
    const k = (o: PayItemResult['outcome']): number => out.filter((x) => x.outcome === o).length;
    const paid = k('paid');
    if (stop !== null) {
      const notStarted = items.length - out.length;
      audit('stopped', { reason: stop, paid, of: items.length, notStarted });
      const rest = notStarted === 0 ? '' : ` ${notStarted} not started.`;
      const unknown = k('unknown') === 0 ? '' : ` ${unknownText(k('unknown'))}`;
      // Manual: those never signed (not started, or stopped before signing) stay registered, unsigned.
      throw new Error(`${stop}. ${paid} of ${items.length} paid.${rest}${unknown}${unsigned(notStarted + out.filter((x) => x.status === NOT_SIGNED).length)}`);
    }
    return { bundleId: bundleIds[0] ?? '', bundleIds, count: items.length, sumNok, paid, notPaid: items.length - paid, unknown: k('unknown'), items: out };
  }

  // Applies a receipt (null: could not be read) to the payments of a bundle:
  // completed -> paid (markPaid), a final rejection word -> marker failed
  // (payable again; payments.ts receiptOutcome), anything else unknown (the
  // marker stays). Under the
  // filing lock, one invoice at a time; never throws.
  // signedOk: sign() returned ok, so no receipt word can make it failed.
  async #applyReceipt(job: Job, dir: string, bundleId: string, items: PaymentItem[], receipt: ReceiptItem[] | null, emit: Emit, signedOk = false): Promise<PayItemResult[]> {
    const matched = receipt === null ? items.map(() => null) : matchReceipt(items, receipt);
    const now = this.#opts.now?.() ?? new Date();
    const out: PayItemResult[] = [];
    for (const [i, it] of items.entries()) {
      const r = matched[i];
      const outcome = receiptOutcome(r, signedOk);
      const res: PayItemResult = { eInvoiceId: it.eInvoiceId, sender: it.sender, amount: it.amount, paymentDate: it.paymentDate,
        status: r?.status ?? null, completed: outcome === 'completed', paid: false, outcome: 'unknown' };
      out.push(res);
      try {
        if (outcome === 'completed') {
          const unconfirmed = r!.payerConfirmed === false;
          if (unconfirmed) {
            res.payerConfirmed = false;
            res.note = r!.note ?? 'paid at the bank; the paying account was not confirmed';
          }
          res.paid = await withFilingLock(dir, () => markPaid(dir, it.eInvoiceId, bundleId, 'COMPLETED', now, unconfirmed ? { payerConfirmed: false } : {}));
          res.outcome = 'paid';
          if (!res.paid) res.error = 'paid, but its filed copy was not found or already marked paid';
        } else if (outcome === 'failed') {
          await withFilingLock(dir, () => markFailed(dir, it.eInvoiceId, bundleId, r!.status!, now));
          res.outcome = 'failed';
          res.error = `not completed (${r!.status})`;
        } else {
          res.error = receipt === null ? 'result unknown (no receipt)' : r === null ? 'result unknown (not in the bank\'s receipt)' : `result unknown (${r.status ?? 'no status'})`;
          // A real receipt read, still unknown: when (PHP's release waits for
          // one after the job ended). A failed read is no check at all.
          if (receipt !== null) await withFilingLock(dir, () => markChecked(dir, it.eInvoiceId, bundleId, now));
        }
      } catch {
        res.error = outcome === 'completed' ? 'paid, but its metadata could not be written: mark it by hand' : 'its metadata could not be written';
      }
      const label = it.sender !== '' ? it.sender : it.eInvoiceId;
      emit({ type: 'progress', message: `${label}: ${res.outcome === 'paid' && res.paid ? (res.note ?? 'paid') : res.error}`,
        data: { pay: true, step: 'receipt', eInvoiceId: it.eInvoiceId, paid: res.paid, outcome: res.outcome } });
    }
    void job;
    return out;
  }

  // Unresolved payment markers paid from the connection (marker connection,
  // else the invoice's; a signing whose outcome
  // was never read: a failed receipt, a worker restart, a lost browser):
  // each bundle's receipt read once (read-only) and applied. Run at the
  // start of every efaktura and pay job; never throws (a bank that cannot
  // answer leaves the markers as they are).
  async #resolveMarkers(job: Job, sol: BankingSolution, emit: Emit): Promise<void> {
    const dir = this.#opts.dataDir;
    if (dir === undefined || !sol.paymentReceipt || !(sol.features().has('payments') || sol.features().has('manualPayments'))) return;
    let open: ReturnType<typeof unresolvedPayments>;
    try {
      open = unresolvedPayments(dir, job.connection);
    } catch {
      return;
    }
    const bundles = new Map<string, PaymentItem[]>();
    for (const { eInvoiceId, marker: m } of open) {
      if (typeof m.bundleId !== 'string' || m.bundleId === '') continue;
      const list = bundles.get(m.bundleId) ?? [];
      list.push({ eInvoiceId, fromAccount: String(m.fromAccount ?? ''), amount: typeof m.amount === 'number' ? m.amount : NaN, currency: 'NOK',
        toAccount: String(m.toAccount ?? ''), kid: typeof m.kid === 'string' ? m.kid : null, ...(typeof m.message === 'string' ? { message: m.message } : {}),
        paymentDate: String(m.paymentDate ?? ''), sender: '', ...(typeof m.bankPaymentId === 'string' ? { bankPaymentId: m.bankPaymentId } : {}) });
      bundles.set(m.bundleId, list);
    }
    for (const [bundleId, items] of bundles) {
      if (job.state !== 'running') return;
      let receipt: ReceiptItem[] | null = null;
      try {
        const r = await sol.paymentReceipt({ bundleId, items });
        if (Array.isArray(r)) receipt = r;
      } catch {
        receipt = null;
      }
      if (receipt === null) {
        // No receipt read (refused while the tab is in a signing flow, no
        // session, or the bank failed): not a check, so no receiptCheckedAt.
        emit({ type: 'progress', message: `${items.length} earlier payment${items.length === 1 ? '' : 's'} with an unknown result: the bank's receipt could not be read`, data: { pay: true, step: 'resolve', bundleId, resolved: false } });
        continue;
      }
      const out = await this.#applyReceipt(job, dir, bundleId, items, receipt, emit);
      this.#audit({ connection: job.connection, action: 'pay', jobId: job.id, outcome: 'marker-resolved',
        details: { bundleId, items: out.map((o) => ({ eInvoiceId: o.eInvoiceId, status: o.status, outcome: o.outcome })) } });
    }
  }
}
