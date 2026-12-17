// Bank sessions: keepalive, max session time, sign out of all banks.
//
// Tracking starts only when a login job the user started has succeeded
// (onLoggedIn, from main.ts), or is resumed (Re-tracking, below). While
// tracked, tick() (every 30 s from main.ts):
// - at the deadline (login + maxSessionMinutes: config, else the
//   implementation's, else 4 h) submits a
//   logout job, audited `max-session-time`, and stops tracking. If that
//   logout job fails, the browser data is cleared anyway (steps e-g below).
// - else, when the last keepalive (or the login) is keepaliveSeconds ago
//   (config, else the implementation's, else 240 s), submits an internal keepalive job through the runner,
//   so it queues behind user jobs on that connection. An answer of
//   loggedIn: false stops tracking, audited `session-lost`. A keepalive job
//   that fails (an error, not an answer) keeps tracking; the next try is
//   one interval later. One still in flight after 2 intervals is audited
//   `keepalive-stuck` and no longer waited for.
// A logout job, or a status job that finds the session gone, stops tracking;
// so does losing the browser (onConnectionLost, audited `session-lost`).
// Nothing here ever logs in.
//
// Re-tracking: the tracked sessions (deadline, bankSessionId) are saved to
// the store (main.ts: <data>/worker-state/sessions.json) on every change. A
// session saved at worker start, or tracked when the browser was lost, waits
// for the connection's browser (onConnected, from main.ts): then an internal
// status job runs. Logged in: tracking resumes with the ORIGINAL deadline
// (a restart never extends it) and a keepalive is sent right away (the
// bank's idle timer kept running meanwhile), audited `session-resumed`.
// Logged out (or the check fails with "Not logged in."): audited
// `session-not-resumed`, and the runner state is logged-out. A check that
// fails otherwise is retried on the next ticks, at most RESUME_TRIES tries
// (then `session-not-resumed`, reason check-failed). A user status job or
// login meanwhile settles it too.
//
// signOutAll() is an emergency action. For every configured connection, in
// parallel, through runner.emergency():
//   a. queued jobs on the connection are cancelled (failed, audited);
//   b. a running job gets at most 10 s, then is abandoned (interrupted,
//      audited busy-timeout). From here to g nothing else runs on the
//      connection: new jobs queue behind the sign-out.
//   c. skip the bank logout if the connection is known logged out (decided
//      now, after the wait), never when it was tracked or had a job queued
//      or running when signOutAll() was called;
//   d. logout(), 30 s timeout;
//   e. whatever happened: clear cookies, cache and all storage of the
//      allowlisted origins and every origin the connection's pages have
//      used (browser.ts originsToClear);
//   f. a fresh about:blank page replaces all of the connection's pages
//      (drops sessionStorage, stops anything still driving the old page);
//      the next job uses it;
//   g. isLoggedIn() on the fresh page; the answer goes to the runner.
// Reaching Chrome, e, f and g get 10 s each. Bound per connection: 10 + 1
// (unwinding the abandoned job) + 10 + 30 + 10 + 10 + 10 = 81 s, and the
// connections run in parallel. `cleared` is true when e and f both worked.
// Each step is audited with a fixed text, never an error message.
// signOutAll() never throws.
import fs from 'node:fs';
import path from 'node:path';
import { audit as defaultAudit } from './audit.ts';
import type { AuditEntry } from './audit.ts';
import type { SignOutResult } from './api.ts';
import type { Connection } from './config.ts';
import { realDelay } from './jobs.ts';
import type { ConnectionStatus, Delay, InternalAction, Job, UserAction } from './jobs.ts';
import type { BankingSolution, Feature, SessionInfo } from './types.ts';

export const TICK_MS = 30_000;
export const KEEPALIVE_SECONDS = 240;
export const MAX_SESSION_MINUTES = 240;
export const BUSY_WAIT_MS = 10_000;     // b: a running job's grace before it is abandoned
export const LOGOUT_TIMEOUT_MS = 30_000; // d
export const STEP_TIMEOUT_MS = 10_000;   // reaching Chrome, e, f, g
export const RESUME_TRIES = 3;          // re-track status checks before giving up
export const SIGN_OUT_BOUND_MS = BUSY_WAIT_MS + 1_000 + STEP_TIMEOUT_MS + LOGOUT_TIMEOUT_MS + 3 * STEP_TIMEOUT_MS;

// The parts of JobRunner used here.
export type SessionRunner = {
  submit(connection: string, action: UserAction, params: object): Job;
  submitInternal(connection: string, action: InternalAction): Promise<Job>;
  whenFinished(id: string): Promise<Job>;
  connectionStatus(connection: string): ConnectionStatus;
  exclusive<T>(connection: string, fn: () => Promise<T>): Promise<T>;
  emergency<T>(connection: string, fn: () => Promise<T>, waitMs: number, delay?: Delay): Promise<T>;
  recordSession(connection: string, info: SessionInfo): void;
  hasActiveJob(connection: string): boolean;
  runningAction?(connection: string): string | null;
};
// A connection's implementation, clearing its browser data, and replacing
// its pages with a fresh one (resolves with the implementation on it).
export type SignOutTarget = {
  solution: BankingSolution;
  clear(): Promise<void>;
  freshPage(): Promise<BankingSolution>;
};
export type SessionsOptions = {
  connections: Connection[];
  runner: SessionRunner;
  live: (connection: string) => Promise<SignOutTarget>;
  features: (connection: string) => Iterable<Feature>;
  keepaliveSeconds?: (connection: string) => number | undefined; // the implementation's
  maxSessionMinutes?: (connection: string) => number | undefined; // the implementation's
  audit?: (entry: AuditEntry) => void;
  delay?: Delay; // test seam: a fake clock
  now?: () => number; // test seam: the clock (default Date.now)
  store?: SessionStore; // where tracked sessions are saved (none: not saved)
};

// The saved tracked sessions: connection -> deadline (epoch ms) and the
// bank's session id. No secrets.
export type SavedSession = { deadline: number; bankSessionId: string | null };
export type SessionStore = { load(): Record<string, SavedSession>; save(sessions: Record<string, SavedSession>): void };

// A JSON file {savedAt, sessions: {<connection>: {deadline: ISO, bankSessionId}}},
// written atomically. A missing or bad file loads as empty.
export function fileSessionStore(file: string): SessionStore {
  return {
    load() {
      const out: Record<string, SavedSession> = {};
      let data: { sessions?: Record<string, { deadline?: unknown; bankSessionId?: unknown }> };
      try {
        data = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        return out;
      }
      for (const [id, v] of Object.entries(data?.sessions ?? {})) {
        const deadline = typeof v?.deadline === 'string' ? Date.parse(v.deadline) : NaN;
        if (Number.isNaN(deadline)) continue;
        out[id] = { deadline, bankSessionId: typeof v.bankSessionId === 'string' ? v.bankSessionId : null };
      }
      return out;
    },
    save(sessions) {
      const json: Record<string, { deadline: string; bankSessionId: string | null }> = {};
      for (const [id, v] of Object.entries(sessions)) json[id] = { deadline: new Date(v.deadline).toISOString(), bankSessionId: v.bankSessionId };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ savedAt: new Date().toISOString(), sessions: json }, null, 1) + '\n');
      fs.renameSync(tmp, file);
    },
  };
}

type Tracked = { deadline: number; lastKeepalive: number; bankSessionId: string | null; inFlightSince: number | null };
// A session to re-track once a status check says it is still logged in.
type Pending = SavedSession & { connected: boolean; inFlight: boolean; failures: number };

class Timeout extends Error {}

export class Sessions {
  #opts: SessionsOptions;
  #byId: Map<string, Connection>;
  #tracked = new Map<string, Tracked>();
  #pending = new Map<string, Pending>();
  #delay: Delay;
  #now: () => number;

  constructor(opts: SessionsOptions) {
    this.#opts = opts;
    this.#byId = new Map(opts.connections.map((c) => [c.id, c]));
    this.#delay = opts.delay ?? realDelay;
    this.#now = opts.now ?? Date.now;
    let saved: Record<string, SavedSession> = {};
    try {
      saved = opts.store?.load() ?? {};
    } catch {
      console.error('bank-worker: cannot read the saved sessions');
    }
    for (const [id, v] of Object.entries(saved)) {
      if (this.#byId.has(id)) this.#pending.set(id, { ...v, connected: false, inFlight: false, failures: 0 });
    }
  }

  // After a user-started login job succeeded. A login that finds the same
  // bank session already tracked (or waiting to be re-tracked) keeps its
  // deadline.
  onLoggedIn(connection: string, info: SessionInfo, now: number): void {
    const c = this.#byId.get(connection);
    if (!c || info?.loggedIn !== true) return;
    const prev = this.#tracked.get(connection) ?? this.#pending.get(connection);
    this.#pending.delete(connection);
    const same = prev !== undefined && prev.bankSessionId !== null && prev.bankSessionId === (info.bankSessionId ?? null);
    if (same && this.#tracked.has(connection)) return;
    const deadline = same ? prev.deadline : now + (c.maxSessionMinutes ?? this.#solutionMaxSession(connection) ?? MAX_SESSION_MINUTES) * 60_000;
    this.#tracked.set(connection, { deadline, lastKeepalive: now, bankSessionId: info.bankSessionId ?? null, inFlightSince: null });
    this.#audit({ connection, action: 'session', outcome: 'tracking', details: { deadline: new Date(deadline).toISOString() } });
    this.#save();
  }

  // A logout job finished.
  onLoggedOut(connection: string): void {
    this.#forget(connection);
  }

  // A status job finished: a session found gone stops tracking; a session
  // waiting to be re-tracked is resumed or dropped.
  onStatus(connection: string, info: SessionInfo, jobId?: string): void {
    if (this.#pending.has(connection) && typeof info?.loggedIn === 'boolean') {
      if (info.loggedIn) this.#resume(connection, info, jobId);
      else this.#notResumed(connection, jobId, 'logged-out');
      return;
    }
    if (info?.loggedIn === false && this.#tracked.delete(connection)) {
      this.#audit({ connection, action: 'session', jobId, outcome: 'session-lost', details: { by: 'status' } });
      this.#save();
    }
  }

  // The connection's browser went away (main.ts, on disconnect): the
  // session state is unknown, so keepalive stops; the session waits to be
  // re-tracked, with its deadline, once the browser is back (onConnected).
  onConnectionLost(connection: string): void {
    const p = this.#pending.get(connection);
    if (p) p.connected = false;
    const t = this.#tracked.get(connection);
    if (!t) return;
    this.#tracked.delete(connection);
    this.#pending.set(connection, { deadline: t.deadline, bankSessionId: t.bankSessionId, connected: false, inFlight: false, failures: 0 });
    this.#audit({ connection, action: 'session', outcome: 'session-lost', details: { by: 'browser-lost' } });
  }

  // The connection's browser is (again) connected (main.ts): a session
  // waiting to be re-tracked gets its status check now.
  onConnected(connection: string): void {
    const p = this.#pending.get(connection);
    if (!p) return;
    p.connected = true;
    if (!p.inFlight) this.#check(connection, p);
  }

  // When the worker logs the connection out (max session time), or null.
  deadline(connection: string): string | null {
    const t = this.#tracked.get(connection);
    return t ? new Date(t.deadline).toISOString() : null;
  }

  tick(now: number): void {
    // Re-track checks that failed: retried while the browser is connected.
    for (const [id, p] of [...this.#pending]) {
      if (p.connected && !p.inFlight) this.#check(id, p);
    }
    for (const [id, t] of [...this.#tracked]) {
      if (now >= t.deadline) {
        this.#tracked.delete(id);
        this.#save();
        this.#deadlineLogout(id, t.deadline);
        continue;
      }
      const c = this.#byId.get(id)!;
      const interval = (c.keepaliveSeconds ?? this.#solutionKeepalive(id) ?? KEEPALIVE_SECONDS) * 1000;
      if (t.inFlightSince !== null) {
        if (now - t.inFlightSince < 2 * interval) continue;
        // Behind a long sync, transactions or efaktura job (sync and
        // efaktura call keepalive() themselves): waiting there is not stuck.
        // Behind a pay job: no keepalive may reload the bank tab while it
        // runs (signing page, BankID); the queue holds it until the job ends.
        if (['sync', 'transactions', 'efaktura', 'pay', 'payManual'].includes(this.#opts.runner.runningAction?.(id) ?? '')) continue;
        this.#audit({ connection: id, action: 'keepalive', outcome: 'keepalive-stuck', details: { since: new Date(t.inFlightSince).toISOString() } });
        t.inFlightSince = null;
      }
      if (now - t.lastKeepalive < interval) continue;
      this.#sendKeepalive(id, t, now);
    }
  }

  async signOutAll(): Promise<SignOutResult[]> {
    this.#audit({ action: 'signout-all', outcome: 'started', details: { connections: [...this.#byId.keys()] } });
    const results = await Promise.all(this.#opts.connections.map((c) => this.#signOut(c.id)));
    this.#audit({ action: 'signout-all', outcome: 'done', details: { results } });
    return results;
  }

  // --- internals -----------------------------------------------------------

  #solutionKeepalive(id: string): number | undefined {
    try {
      return this.#opts.keepaliveSeconds?.(id);
    } catch {
      return undefined;
    }
  }

  #solutionMaxSession(id: string): number | undefined {
    try {
      const m = this.#opts.maxSessionMinutes?.(id);
      return typeof m === 'number' && Number.isFinite(m) && m > 0 ? m : undefined;
    } catch {
      return undefined;
    }
  }

  #hasKeepalive(id: string): boolean {
    try {
      return [...this.#opts.features(id)].includes('keepalive');
    } catch {
      return false;
    }
  }

  #sendKeepalive(id: string, t: Tracked, now: number): void {
    if (!this.#hasKeepalive(id)) return;
    t.lastKeepalive = now;
    let p: Promise<Job>;
    try {
      p = this.#opts.runner.submitInternal(id, 'keepalive');
    } catch {
      return;
    }
    const since = now;
    t.inFlightSince = since;
    p.then((job) => this.#keepaliveDone(id, t, job, since), () => { if (t.inFlightSince === since) t.inFlightSince = null; });
  }

  #keepaliveDone(id: string, t: Tracked, job: Job, since: number): void {
    if (t.inFlightSince === since) t.inFlightSince = null;
    if (this.#tracked.get(id) !== t || job.state !== 'done') return;
    const info = job.result as SessionInfo | undefined;
    if (info?.loggedIn === false) {
      this.#tracked.delete(id);
      this.#audit({ connection: id, action: 'keepalive', jobId: job.id, outcome: 'session-lost' });
      this.#save();
    }
  }

  // The re-track status check (an internal status job). A done job with an
  // answer is settled by onStatus (main.ts calls it for every status job,
  // before the job counts as finished); here the rest.
  #check(id: string, p: Pending): void {
    p.inFlight = true;
    let job: Promise<Job>;
    try {
      job = this.#opts.runner.submitInternal(id, 'status');
    } catch {
      p.inFlight = false;
      this.#checkFailed(id, p);
      return;
    }
    job.then((j) => {
      if (this.#pending.get(id) !== p) return; // settled meanwhile
      p.inFlight = false;
      if (j.state === 'done') {
        this.#checkFailed(id, p, j.id); // done without a usable answer
      } else if (j.state === 'failed') {
        const msg = [...j.events].reverse().find((e) => e.type === 'failed')?.message ?? '';
        if (/^Not logged in/.test(msg)) this.#notResumed(id, j.id, 'logged-out');
        else this.#checkFailed(id, p, j.id);
      }
      // interrupted: the browser went away again; onConnected checks again.
    }, () => {
      if (this.#pending.get(id) !== p) return;
      p.inFlight = false;
      this.#checkFailed(id, p);
    });
  }

  #checkFailed(id: string, p: Pending, jobId?: string): void {
    if (++p.failures >= RESUME_TRIES) this.#notResumed(id, jobId, 'check-failed');
  }

  #resume(id: string, info: SessionInfo, jobId?: string): void {
    const p = this.#pending.get(id)!;
    this.#pending.delete(id);
    const now = this.#now();
    const t: Tracked = { deadline: p.deadline, lastKeepalive: now, bankSessionId: info.bankSessionId ?? p.bankSessionId, inFlightSince: null };
    this.#tracked.set(id, t);
    this.#audit({ connection: id, action: 'session', jobId, outcome: 'session-resumed', details: { deadline: new Date(p.deadline).toISOString() } });
    this.#save();
    if (now >= t.deadline) {
      this.#tracked.delete(id);
      this.#save();
      this.#deadlineLogout(id, t.deadline);
      return;
    }
    // The bank's idle timer ran on while nothing was tracked.
    this.#sendKeepalive(id, t, now);
  }

  #notResumed(id: string, jobId: string | undefined, why: 'logged-out' | 'check-failed'): void {
    if (!this.#pending.delete(id)) return;
    this.#audit({ connection: id, action: 'session', jobId, outcome: 'session-not-resumed', details: { reason: why } });
    this.#save();
  }

  // Neither tracked nor waiting any more.
  #forget(id: string): void {
    const had = this.#tracked.delete(id);
    if (this.#pending.delete(id) || had) this.#save();
  }

  // Tracked and waiting sessions to the store. Never throws.
  #save(): void {
    if (!this.#opts.store) return;
    const out: Record<string, SavedSession> = {};
    for (const [id, p] of this.#pending) out[id] = { deadline: p.deadline, bankSessionId: p.bankSessionId };
    for (const [id, t] of this.#tracked) out[id] = { deadline: t.deadline, bankSessionId: t.bankSessionId };
    try {
      this.#opts.store.save(out);
    } catch {
      console.error('bank-worker: cannot save the tracked sessions');
    }
  }

  #deadlineLogout(id: string, deadline: number): void {
    const details = { deadline: new Date(deadline).toISOString() };
    let job: Job;
    try {
      job = this.#opts.runner.submit(id, 'logout', {});
    } catch {
      this.#audit({ connection: id, action: 'logout', outcome: 'max-session-time-submit-failed', details });
      return;
    }
    this.#audit({ connection: id, action: 'logout', jobId: job.id, outcome: 'max-session-time', details });
    this.#opts.runner.whenFinished(job.id).then((done) => {
      if (done.state === 'done') return;
      // The bank logout failed: clear the browser data anyway.
      return this.#opts.runner.exclusive(id, async () => {
        const step = (outcome: string, d?: Record<string, unknown>) => this.#audit({ connection: id, action: 'max-session-time', jobId: job.id, outcome, details: d });
        let target: SignOutTarget;
        try {
          target = await this.#timeout(this.#opts.live(id), STEP_TIMEOUT_MS);
        } catch (e) {
          step('clear-failed', { reason: `no browser (${reason(e)})` });
          return;
        }
        await this.#clearSteps(id, target, step);
      });
    }).catch(() => console.error(`bank-worker: ${id}: clearing after the failed max-session-time logout failed`));
  }

  #audit(entry: AuditEntry): void {
    try {
      (this.#opts.audit ?? defaultAudit)(entry);
    } catch {
      console.error(`bank-worker: cannot write audit line (${entry.action} ${entry.outcome})`);
    }
  }

  // Races p with a timer that is cancelled once either settles.
  async #timeout<T>(p: Promise<T>, ms: number): Promise<T> {
    p.catch(() => {}); // may be abandoned
    const ac = new AbortController();
    try {
      return await Promise.race([p, this.#delay(ms, ac.signal).then((): never => { throw new Timeout(); })]);
    } finally {
      ac.abort();
    }
  }

  async #signOut(id: string): Promise<SignOutResult> {
    // No keepalive or re-track check from here on.
    const wasTracked = this.#tracked.has(id) || this.#pending.has(id);
    this.#forget(id);
    // A job running (or queued) now may be a login about to succeed, or one
    // about to be abandoned mid-way: the bank logout is never skipped then.
    let wasBusy = true;
    try {
      wasBusy = this.#opts.runner.hasActiveJob(id);
    } catch {
      // unknown: treat as busy
    }
    try {
      return await this.#opts.runner.emergency(id, () => this.#steps(id, wasTracked || wasBusy), BUSY_WAIT_MS, this.#delay);
    } catch {
      this.#audit({ connection: id, action: 'signout-all', outcome: 'logout-failed', details: { reason: 'error' } });
      return { connection: id, logout: 'failed', cleared: false, loggedIn: null };
    }
  }

  // mustLogout: tracked, or a job was active when signOutAll() was called.
  async #steps(id: string, mustLogout: boolean): Promise<SignOutResult> {
    const step = (outcome: string, details?: Record<string, unknown>) => this.#audit({ connection: id, action: 'signout-all', outcome, details });
    // c: after the wait, so a login that finished meanwhile is logged out.
    const skip = !mustLogout && !this.#tracked.has(id) && this.#opts.runner.connectionStatus(id).state === 'logged-out';
    this.#forget(id);

    let target: SignOutTarget;
    try {
      target = await this.#timeout(this.#opts.live(id), STEP_TIMEOUT_MS);
    } catch (e) {
      step('logout-failed', { reason: `no browser (${reason(e)})` });
      step('clear-failed', { reason: 'no browser' });
      return { connection: id, logout: 'failed', cleared: false, loggedIn: null };
    }

    let logout: SignOutResult['logout'] = 'skipped';
    if (skip) {
      step('logout-skipped', { reason: 'known logged out' });
    } else {
      try {
        await this.#timeout(target.solution.logout(), LOGOUT_TIMEOUT_MS);
        logout = 'ok';
        step('logout-ok');
      } catch (e) {
        logout = 'failed';
        step('logout-failed', { reason: reason(e) });
      }
    }
    const { cleared, loggedIn } = await this.#clearSteps(id, target, step);
    this.#forget(id);
    return { connection: id, logout, cleared, loggedIn };
  }

  // Steps e-g. Never throws.
  async #clearSteps(id: string, target: SignOutTarget, step: (outcome: string, details?: Record<string, unknown>) => void): Promise<{ cleared: boolean; loggedIn: boolean | null }> {
    let clearedData = false;
    try {
      await this.#timeout(target.clear(), STEP_TIMEOUT_MS);
      clearedData = true;
      step('cleared');
    } catch (e) {
      step('clear-failed', { reason: reason(e) });
    }

    let solution: BankingSolution | null = null;
    try {
      solution = await this.#timeout(target.freshPage(), STEP_TIMEOUT_MS);
      step('fresh-page');
    } catch (e) {
      step('fresh-page-failed', { reason: reason(e) });
    }

    let loggedIn: boolean | null = null;
    try {
      const info = await this.#timeout((solution ?? target.solution).isLoggedIn(), STEP_TIMEOUT_MS);
      loggedIn = info?.loggedIn === true;
      this.#opts.runner.recordSession(id, { loggedIn, expiresAt: info?.expiresAt ?? null, bankSessionId: info?.bankSessionId ?? null });
      step('checked', { loggedIn });
    } catch (e) {
      step('check-failed', { reason: reason(e) });
    }
    return { cleared: clearedData && solution !== null, loggedIn };
  }
}

function reason(e: unknown): string {
  return e instanceof Timeout ? 'timeout' : 'error';
}
