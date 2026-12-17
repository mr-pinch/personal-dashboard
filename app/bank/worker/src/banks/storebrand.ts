// Storebrand Bank (SDC NEoS netbank on bank.storebrand.no).
// Notes: CLAUDE.md, Bank.
//
// Approach: drive the real pages and read the
// JSON the web app itself loads (an observer on every page of the
// connection's context). Only transactions over a date range (and paging)
// are re-issued, from the request the account page itself just made (a
// template, kept in memory only), with an in-page fetch from the bank tab.
// On 401 the replay renews the token like the web app does
// (POST /api/sdc/security/accesstoken/renew) and retries once.
//
// eFaktura: the approval page's own list-v2 answer is the list (observer).
// Opening one replays view-v2 (a GET) with the headers of the page's list-v2
// request, like the page's "Vis" does, and opens the hotel URL it hands back
// in a new tab of the context (openHotelUrl), as the page would. The bank
// tab is not navigated for it, except to load the eFaktura page again when
// it is off the netbank or no list-v2 was seen yet. The hotel URL carries a token: it never
// goes into a log line or an error.
//
// Keepalive: a page refresh of /nb/netbank every 150 s,
// dismissing the "Bli på denne siden" idle dialog first. The page logs out
// after 300 s without DOM input (warning at 180 s).
//
// Console log (no values ever): `storebrand: logged in`, `storebrand:
// session lived {min} min ({cause})` when the session is found gone, and
// `storebrand: {time} {event}` for accesstoken/renew, extendusersession,
// security/logout, a 401 from the SDC API and the idle dialog showing.
//
// The parts that need no browser are exported and unit-tested
// (test/storebrand.test.ts); the page driving is verified by hand.
import type { Frame, Locator } from 'playwright-core';
import { accountKeyOf, isIgnored } from '../accounts.ts';
import { blockRoutes } from '../browser.ts';
import { BankError, fillNationalId, nationalIdField } from './bankid.ts';
import { openHotelUrl } from '../efaktura-sites.ts';
import { EINVOICE_ID_RE } from '../invoices.ts';
import { parseSigningText, SigningNotStartedError } from '../payments.ts';
import type { Ask, BankFactory, BankingSolution, Emit, Feature, PaymentHooks, PaymentItem, Registered, SessionInfo, SigningPage } from '../types.ts';
import { digits, replayHeaders, templateFrom, toAccounts, toEFakturas, toTransactions, viewV2Url, withTransactionQuery } from './storebrand-sdc.ts';
import { BUNDLE_PATH, bundleBody, CREATE_V4_PATH, createManualV4Body, createV4Body, initsignBody, isDuplicateWarning, neosUrl, parseBundle, parseCreateV4, receiptPath, SIGN_HOST, signUrlFrom, toReceiptItems } from './storebrand-sdc.ts';
import type { SdcTemplate } from './storebrand-sdc.ts';

export { fillNationalId, nationalIdField, onBankIdHost } from './bankid.ts';

const BANK_HOST = 'bank.storebrand.no';
const BANK = `https://${BANK_HOST}`;
const NETBANK = `${BANK}/nb/netbank`;
const EINVOICE_PAGE = `${BANK}/netbank/payments/einvoice/e-invoice-approval`;
// sessionStorage keys of the web app's cached e-invoice answers (assumed:
// the key names the API path; not yet seen, Task 6 confirms).
export const EINVOICE_CACHE_KEY = /e-?invoice/i;
const SDC_HOST = 'api-proxy-neos.sdc.eu';
const IDLE_LOGOUT_MS = 300_000;
const STEP_MS = 30_000;
const LOGIN_STEP_MS = 60_000;
const BANKID_WAIT_MS = 3 * 60_000;
const PER_PAGE = 50;
const STAY_BUTTON = 'Bli på denne siden';

const notLoggedIn = (): SessionInfo => ({ loggedIn: false, expiresAt: null, bankSessionId: null });

// --- login page ----------------------------------------------------------------

// The JSON array that starts at text[start] ('['), or null.
function balancedArray(text: string, start: number): string | null {
  let depth = 0;
  let inStr = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

const decodeEntities = (s: string) => s.replace(/&quot;/g, '"').replace(/&#34;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** The url of contextModel.loginTypes' "Redirect" entry (BankID) on the login page, absolute, on bank.storebrand.no; else null. */
/** Where a URL is in the login: the netbank, Storebrand's login page, or a
 * page on the way to BankID (the netbank may skip the login page when the
 * BankID login type is remembered and go straight to id.storebrand.no). */
export function loginStage(url: string): 'netbank' | 'login-page' | 'bankid-flow' | 'other' {
  let u: URL;
  try { u = new URL(url); } catch { return 'other'; }
  if (u.host === BANK_HOST) {
    if (u.pathname.startsWith('/nb/netbank') || u.pathname.startsWith('/netbank')) return 'netbank';
    if (u.pathname.startsWith('/nb/login')) return 'login-page';
    if (u.pathname.startsWith('/login/')) return 'bankid-flow';
    return 'other';
  }
  if (u.host === 'id.storebrand.no' || u.host.endsWith('.bankid.no')) return 'bankid-flow';
  return 'other';
}

export function findBankIdLoginUrl(html: string, pageUrl: string): string | null {
  for (const text of [html, decodeEntities(html)]) {
    const re = /["']?loginTypes["']?\s*:\s*\[/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const arr = balancedArray(text, m.index + m[0].length - 1);
      if (arr === null) continue;
      let types: unknown;
      try {
        types = JSON.parse(arr);
      } catch {
        continue;
      }
      if (!Array.isArray(types)) continue;
      for (const t of types) {
        const o = t as { loginTypeMethod?: unknown; url?: unknown } | null;
        if (o?.loginTypeMethod !== 'Redirect' || typeof o.url !== 'string') continue;
        try {
          const u = new URL(o.url, pageUrl);
          if (u.protocol === 'https:' && u.host === BANK_HOST) return u.href;
        } catch {
          // not a URL
        }
      }
    }
  }
  return null;
}

// --- observer ---------------------------------------------------------------------

export type ObsRequest = { url(): string; method(): string; headers(): Record<string, string>; allHeaders?(): Promise<Record<string, string>>; postData(): string | null };
export type ObsResponse = { url(): string; status(): number; json(): Promise<unknown>; request(): ObsRequest };
export type ObsFrame = { url(): string; parentFrame(): unknown };
type Kind = 'accounts' | 'transactions' | 'einvoices';
const KIND_SUFFIX: Record<Kind, string> = { accounts: '/accounts/list', transactions: '/transactions/list', einvoices: '/e-invoice/list-v2' };

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}
function kindOf(u: URL): Kind | null {
  if (u.host !== SDC_HOST) return null;
  for (const k of Object.keys(KIND_SUFFIX) as Kind[]) if (u.pathname.endsWith(KIND_SUFFIX[k])) return k;
  return null;
}

export function sessionLivedLine(ms: number, cause: string): string {
  return `storebrand: session lived ${(ms / 60_000).toFixed(1)} min (${cause})`;
}

/** What the web app does, as seen from its requests and responses. Values stay in memory, never in a log line. */
export class Observer {
  token: string | null = null;
  sdcSessionId: string | null = null;
  #templates = new Map<string, SdcTemplate>(); // path -> latest request
  #latest = new Map<Kind, unknown>();
  #waiters: { kind: Kind; resolve: (v: unknown) => void }[] = [];
  #pending = new WeakMap<object, Promise<void>>();
  #loginAt: number | null = null;
  #log: (line: string) => void;
  #now: () => number;

  constructor(opts: { log?: (line: string) => void; now?: () => number } = {}) {
    this.#log = opts.log ?? ((l) => console.log(l));
    this.#now = opts.now ?? Date.now;
  }

  #event(name: string): void {
    this.#log(`storebrand: ${new Date(this.#now()).toISOString()} ${name}`);
  }

  onRequest(req: ObsRequest): Promise<void> {
    const p = this.#request(req).catch(() => {});
    this.#pending.set(req, p);
    return p;
  }

  async #request(req: ObsRequest): Promise<void> {
    const u = parse(req.url());
    if (!u) return;
    if (u.host === BANK_HOST) {
      const p = u.pathname.toLowerCase();
      if (p.endsWith('/api/sdc/security/accesstoken/renew')) this.#event('accesstoken/renew');
      else if (p.endsWith('/api/sdc/security/accesstoken/extendusersession')) this.#event('accesstoken/extendusersession');
      else if (p.endsWith('/api/sdc/security/logout')) this.#event('security/logout');
      return;
    }
    if (u.host !== SDC_HOST) return;
    const headers = req.allHeaders ? await req.allHeaders().catch(() => req.headers()) : req.headers();
    const t = templateFrom({ url: () => req.url(), method: () => req.method(), headers: () => headers, postData: () => req.postData() });
    this.#templates.delete(u.pathname); // newest last (anyTemplate)
    this.#templates.set(u.pathname, t);
    const auth = t.headers.authorization;
    if (auth && /^bearer /i.test(auth)) this.token = auth.slice(7).trim();
    if (t.headers['x-sdc-session-id']) this.sdcSessionId = t.headers['x-sdc-session-id'];
  }

  async onResponse(resp: ObsResponse): Promise<void> {
    try {
      const u = parse(resp.url());
      if (!u || u.host !== SDC_HOST) return;
      const status = resp.status();
      if (status === 401) this.#event('sdc-api 401');
      const kind = kindOf(u);
      if (!kind || status !== 200) return;
      await this.#pending.get(resp.request());
      const body = await resp.json();
      this.#latest.set(kind, body);
      const ready = this.#waiters.filter((w) => w.kind === kind);
      this.#waiters = this.#waiters.filter((w) => w.kind !== kind);
      for (const w of ready) w.resolve(body);
    } catch {
      // not JSON, or the page went away
    }
  }

  onNavigated(frame: ObsFrame): void {
    if (frame.parentFrame() !== null) return;
    const u = parse(frame.url());
    if (!u) return;
    if (u.host === BANK_HOST && u.pathname.startsWith('/nb/login')) this.sessionGone('redirected to the login page');
    else if (u.host === 'www.storebrand.no' && /logget-ut-nettbank|utlogget-nettbank/.test(u.pathname)) this.sessionGone('logout redirect');
  }

  /** The next 200 JSON answer of this kind, or null after ms. Register before the navigation that loads it. */
  next(kind: Kind, ms: number): Promise<unknown | null> {
    return new Promise((resolve) => {
      const w = { kind, resolve: (v: unknown) => { clearTimeout(timer); resolve(v); } };
      const timer = setTimeout(() => {
        this.#waiters = this.#waiters.filter((x) => x !== w);
        resolve(null);
      }, ms);
      this.#waiters.push(w);
    });
  }

  latest(kind: Kind): unknown {
    return this.#latest.get(kind);
  }

  template(kind: Kind): SdcTemplate | undefined {
    let found: SdcTemplate | undefined;
    for (const [p, t] of this.#templates) if (p.endsWith(KIND_SUFFIX[kind])) found = t;
    return found;
  }

  /** The newest request of the page to the NEOS API with a bearer and the
   * subscription key: its headers serve calls the page has not made yet. */
  anyTemplate(): SdcTemplate | undefined {
    let found: SdcTemplate | undefined;
    for (const [p, t] of this.#templates) {
      if (p.includes('/ebanking-') && t.headers.authorization && t.headers['ocp-apim-subscription-key']) found = t;
    }
    return found;
  }

  idleDialogSeen(): void {
    this.#event('idle dialog showing');
  }

  loggedIn(): void {
    this.#loginAt = this.#now();
    this.#log('storebrand: logged in');
  }

  sessionGone(cause: string): void {
    this.forget();
    if (this.#loginAt === null) return;
    this.#log(sessionLivedLine(this.#now() - this.#loginAt, cause));
    this.#loginAt = null;
  }

  /** A value-free event line (time + name). */
  event(name: string): void {
    this.#event(name);
  }

  /** After a logout or a session found gone: nothing of the old session is kept. */
  forget(): void {
    this.token = null;
    this.sdcSessionId = null;
    this.#templates.clear();
    this.#latest.clear();
  }
}

// Listeners go on each page once, ever; they call the context's current
// observer (a sign out makes a new implementation, and with it a new one).
type ObsPage = { on(event: string, f: (x: never) => void): unknown };
type ObsContext = { pages(): ObsPage[]; on(event: 'page', f: (p: ObsPage) => void): unknown };
const currentObserver = new WeakMap<object, Observer>();
const wiredPages = new WeakSet<object>();
const wiredContexts = new WeakSet<object>();

export function attachObserver(context: ObsContext, observer: Observer): void {
  currentObserver.set(context, observer);
  const wire = (p: ObsPage) => {
    if (wiredPages.has(p)) return;
    wiredPages.add(p);
    const cur = () => currentObserver.get(context);
    p.on('request', (r: ObsRequest) => { cur()?.onRequest(r); });
    p.on('response', (r: ObsResponse) => { cur()?.onResponse(r); });
    p.on('framenavigated', (f: ObsFrame) => { cur()?.onNavigated(f); });
  };
  for (const p of context.pages()) wire(p);
  if (!wiredContexts.has(context)) {
    wiredContexts.add(context);
    context.on('page', wire);
  }
}

// --- replay ------------------------------------------------------------------------

export type ReplayRequest = { url: string; method: string; headers: Record<string, string>; body: string | null };
export type Answer = { status: number; body: unknown };

/** One SDC call; a 401 renews the token and retries once. Second 401 or no new token: "Not logged in." */
export async function callWithRenew(make: (token: string | null) => ReplayRequest, token: string | null,
  fetch: (r: ReplayRequest) => Promise<Answer>, renew: () => Promise<string | null>): Promise<Answer & { token: string | null }> {
  let a = await fetch(make(token));
  if (a.status !== 401) return { ...a, token };
  const fresh = await renew();
  if (!fresh) throw new Error('Not logged in.');
  a = await fetch(make(fresh));
  if (a.status === 401) throw new Error('Not logged in.');
  return { ...a, token: fresh };
}

/** transactions/list from the page's template, paging by scrollKey until absent or a page reaches before from. */
export async function replayTransactions(o: {
  template: SdcTemplate; token: string | null; key: string; from: string; to: string; perPage: number; maxPages?: number;
  fetch: (r: ReplayRequest) => Promise<Answer>; renew: () => Promise<string | null>;
}): Promise<{ list: unknown[]; token: string | null }> {
  const body0 = o.template.body;
  if (body0 === null) throw new Error('Unexpected transactions request on the account page.');
  try {
    JSON.parse(body0);
  } catch {
    throw new Error('Unexpected transactions request on the account page.');
  }
  const list: unknown[] = [];
  let token = o.token;
  let scrollKey = '';
  for (let page = 0; ; page++) {
    if (page >= (o.maxPages ?? 200)) throw new Error('Too many pages of transactions from the bank.');
    const body = withTransactionQuery(body0, { accountCombinedKey: o.key, from: o.from, to: o.to, scrollKey, perPage: o.perPage });
    const a = await callWithRenew((t) => ({ url: o.template.url, method: o.template.method, headers: replayHeaders(o.template, t), body }), token, o.fetch, o.renew);
    token = a.token;
    if (a.status !== 200) throw new Error(`The bank answered ${a.status} for transactions.`);
    const rows = (a.body as { transactionList?: unknown } | null)?.transactionList;
    if (!Array.isArray(rows)) throw new Error('Unexpected transaction list from the bank.');
    list.push(...rows);
    const next = (a.body as { scrollKey?: unknown }).scrollKey;
    const before = rows.some((r) => typeof (r as { bookingDate?: unknown })?.bookingDate === 'string' && (r as { bookingDate: string }).bookingDate < o.from);
    if (typeof next !== 'string' || next === '' || next === scrollKey || rows.length === 0 || before) return { list, token };
    scrollKey = next;
  }
}

/** view-v2 from the page's list-v2 template (its headers, as a GET) -> the
 * hotel URL. 401 renews and retries once. */
export async function replayEFakturaView(o: {
  template: SdcTemplate; token: string | null; agreementKey: string; id: string; bankHosts: string[];
  fetch: (r: ReplayRequest) => Promise<Answer>; renew: () => Promise<string | null>;
}): Promise<{ url: string; token: string | null }> {
  const url = viewV2Url(o.template.url, o.agreementKey, o.id);
  const make = (t: string | null): ReplayRequest => {
    const headers = replayHeaders(o.template, t);
    delete headers['content-type'];
    return { url, method: 'GET', headers, body: null };
  };
  const a = await callWithRenew(make, o.token, o.fetch, o.renew);
  if (a.status !== 200) throw new Error(`The bank answered ${a.status} for the eFaktura.`);
  return { url: hotelUrlFrom(a.body, o.bankHosts), token: a.token };
}

/** view-v2 answer {eInvoiceNoUrl:{url}} -> the hotel URL: https, no user
 * info, not one of the bank's own hosts. Any other host is opened: the site
 * handler saves an unknown one as "none" and the proxy refuses it unless it
 * is on the shared eFaktura list. Errors never carry the URL (it holds a token). */
export function hotelUrlFrom(body: unknown, bankHosts: string[]): string {
  const raw = (body as { eInvoiceNoUrl?: { url?: unknown } } | null)?.eInvoiceNoUrl?.url;
  if (typeof raw !== 'string' || raw === '') throw new Error('The bank did not hand over an invoice address.');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('The bank handed over an unexpected invoice address.');
  }
  // The URL parser already lowercases and drops the port; a trailing dot
  // ("bank.storebrand.no.", also from %2e) is the same host. IP literals are
  // never a hotel.
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  const ip = host.startsWith('[') || /^[\d.]+$/.test(host);
  const own = host === 'storebrand.no' || host.endsWith('.storebrand.no') || bankHosts.includes(host);
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || host === '' || ip || own) {
    throw new Error('The bank handed over an unexpected invoice address.');
  }
  return u.href;
}

// --- small helpers --------------------------------------------------------------------

/** The accountCombinedKey of an account the bank listed (accountKeyOf match); undefined when keys are unknown yet. */
export function accountKey(keys: Map<string, string> | null, account: string): string | undefined {
  if (keys === null) return undefined;
  for (const [n, k] of keys) if (accountKeyOf(n) === accountKeyOf(account)) return k;
  throw new Error(`Account ${account} was not found at the bank.`);
}

/** localStorage lastInteraction ("{epochMs}:{windowId}") -> epoch ms, or null. */
export function lastInteractionMs(raw: string | null): number | null {
  const m = /^(\d{10,})(?::|$)/.exec(raw ?? '');
  return m ? Number(m[1]) : null;
}

/** The page's own idle logout time: lastInteraction + 300 s; only when that is missing, fallback + 300 s. */
export function expiresAtFrom(lastInteraction: string | null, fallbackMs: number): number {
  return (lastInteractionMs(lastInteraction) ?? fallbackMs) + IDLE_LOGOUT_MS;
}

/** Whether a reload re-arms the page's idle timer: the age of lastInteraction before and after it (numbers only). */
/** A person used the bank page within the keepalive interval (input in noVNC
 * sets lastInteraction): the keepalive must not reload under them. */
export const USER_ACTIVE_MS = 150_000;

/** The bank tab is in the middle of a flow on another page (BankID, payment
 * signing): a keepalive reload would throw the person back to the start page. */
export function inSigningFlow(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  const h = u.host;
  return h.endsWith('.bankid.no') || h.endsWith('.esign-stoe.cloud') || h.endsWith('.sdc.dk') || h === 'auth.storebrand.no';
}

/** The keepalive's own lastInteraction stamp ("{epochMs}:{windowId}", the
 * page's format). Writing it reaches every netbank tab through the storage
 * event, so tabs the worker does not reload don't run out their own 300 s
 * idle timer and log the whole session out. */
export const KEEPALIVE_WINDOW = 'pd-keepalive';
export function keepaliveStamp(now: number): string {
  return `${now}:${KEEPALIVE_WINDOW}`;
}
export function userActive(lastInteraction: string | null, now: number): boolean {
  if ((lastInteraction ?? '').endsWith(`:${KEEPALIVE_WINDOW}`)) return false; // our own stamp
  const ms = lastInteractionMs(lastInteraction);
  return ms !== null && now - ms >= 0 && now - ms < USER_ACTIVE_MS;
}

export function keepaliveLine(before: string | null, after: string | null, now: number): string {
  const age = (raw: string | null) => {
    const ms = lastInteractionMs(raw);
    return ms === null ? 'absent' : `${Math.max(0, Math.round((now - ms) / 1000))}s`;
  };
  const note = lastInteractionMs(after) === null ? ' (expiresAt from the reload time)' : '';
  return `storebrand: keepalive reload, lastInteraction age ${age(before)} -> ${age(after)}${note}`;
}

export type PasswordState = { netbank: boolean; refused: boolean; fieldVisible: boolean; elapsedMs: number; clickedNext: boolean; nextAfterMs: number; timeoutMs: number };
/** After Enter on the BankID password: what to do next. Only the outcome decides, never an error from press/click. */
export function passwordStep(s: PasswordState): 'ok' | 'refused' | 'click-next' | 'wait' | 'stuck' | 'timeout' {
  if (s.netbank) return 'ok';
  if (s.refused) return 'refused';
  if (s.elapsedMs >= s.timeoutMs) return s.fieldVisible ? 'stuck' : 'timeout';
  if (s.fieldVisible && !s.clickedNext && s.elapsedMs >= s.nextAfterMs) return 'click-next';
  return 'wait';
}

function where(url: string): string {
  const u = parse(url);
  return u ? `${u.host}${u.pathname}` : 'no page';
}

// --- payment signing (reference § Payments, P1 rows 7-19) ---------------------
//
// THIS SIGNS PAYMENTS. The flow in the bank tab: auth.sdc.dk/sign (the signing
// text, #acceptCheckbox, #startSigningBtn) -> startsign -> csc-gw.esign-stoe.cloud
// -> csc.esign.bankid.no -> idp.esign-stoe.cloud (BankID: user id, app
// confirmation, password in the csfe.bankid.no frame, consent page) ->
// auth.storebrand.no/oidc/signcomplete -> bank.storebrand.no/nb/netbank/signing-receipt?result=...

export type SigningStage = 'sign-page' | 'sdc' | 'bankid' | 'signcomplete' | 'receipt' | 'outside';
const CONSENT_HOST = 'idp.esign-stoe.cloud';
const TEXT_RECHECK_MS = 5_000;

/** The BankID consent page's terms checkbox, by its id / name (terms,
 * vilkår, consent, samtykke) or label (vilkår/vilkårene, terms, samtykke,
 * godta/godtar/aksepter). Never an opt-in like "remember me". */
export function isTermsCheckbox(d: { id: string; name: string; label: string }): boolean {
  const key = `${d.id} ${d.name}`;
  if (/remember|husk|newsletter|nyhetsbrev|marketing/i.test(`${key} ${d.label}`)) return false;
  return /terms|vilk(a|å)r|consent|samtykke/i.test(key) || /vilkår|\bterms\b|samtykke|\bgodta(r)?\b|\baksepterer?\b/i.test(d.label);
}

/** Where a URL is in the signing flow. 'outside' = not a page of the flow
 * (netbank, login, blank, anything else). */
export function signingStage(url: string): SigningStage {
  const u = parse(url);
  if (!u) return 'outside';
  const h = u.hostname.toLowerCase();
  if (h === SIGN_HOST) return u.protocol === 'https:' && u.port === '' && u.pathname === '/sign' ? 'sign-page' : 'sdc';
  if (h.endsWith('.sdc.dk')) return 'sdc';
  if (h.endsWith('.esign-stoe.cloud') || h.endsWith('.bankid.no') || h === 'bankid.no') return 'bankid';
  if (h === 'auth.storebrand.no') return 'signcomplete';
  if (h === BANK_HOST && /^\/(nb\/)?netbank\/signing-receipt(\/|$)/i.test(u.pathname)) return 'receipt';
  return 'outside';
}

/** How cancelSigning() leaves the flow from a URL: the sign page's own
 * cancel form; from any other page of the flow (BankID, consent, the way
 * back) the bank tab goes back to the netbank, which ends any BankID wait.
 * Never a click on consent or approve. */
export function signCancelAction(url: string): 'cancel-form' | 'netbank' | 'none' {
  const s = signingStage(url);
  if (s === 'sign-page') return 'cancel-form';
  if (s === 'sdc' || s === 'bankid' || s === 'signcomplete') return 'netbank';
  return 'none';
}

/** signing-receipt?result=<word> -> the word ('ok' when signed), or null. */
export function signingResult(url: string): string | null {
  if (signingStage(url) !== 'receipt') return null;
  const r = parse(url)!.searchParams.get('result');
  if (r === null) return 'missing';
  return /^[A-Za-z0-9_-]{1,40}$/.test(r) ? r : 'unexpected';
}

/** The page actions sign() needs (the real one drives Playwright; tests use a stand-in). */
export type SignPort = {
  url(): string;
  /** Every main-frame URL of the bank tab since openSigning() opened the sign page (null: not known). */
  history(): string[] | null;
  signingText(): Promise<string>;
  tickAccept(): Promise<void>;
  /** Clicks "Signer med BankID" and waits until the tab leaves the sign page. */
  clickStart(): Promise<void>;
  userIdField(): Promise<boolean>;
  fillUserId(): Promise<void>;
  /** The visible BankID password field's label, or null. */
  passwordField(): Promise<string | null>;
  /** Fills the password field and presses Enter. */
  fillPassword(value: string): Promise<void>;
  clickNext(): Promise<void>;
  passwordRefused(): Promise<boolean>;
  /** The BankID consent page (idp.esign-stoe.cloud) is showing its consent button. */
  consentVisible(): Promise<boolean>;
  /** Ticks the consent page's terms box and clicks consent-yes (only on idp.esign-stoe.cloud). */
  consent(): Promise<void>;
};
export type SignTiming = { bankIdWaitMs: number; stepMs: number; now(): number; sleep(ms: number): Promise<void> };

/** sign(): the signing of a bundle whose text the job compared and the
 * owner approved.
 *
 * SigningNotStartedError (the job then marks nothing signed) is thrown ONLY
 * in the part before the first page action (the tick), and only when
 * nothing can have been signed: the tab never went past the sign page since
 * openSigning() opened it (history) and it is now outside the flow, or it is
 * on the sign page but the text cannot be read or changed. A tab that is
 * anywhere in the flow (someone may have clicked by hand in noVNC) is a
 * plain Error: the receipt decides. Every failure from the tick on is a
 * plain Error. */
export async function signPayment(p: SignPort, sp: SigningPage, emit: Emit, ask: Ask, o: SignTiming): Promise<void> {
  // ---- before any page action ------------------------------------------------
  // The proof that nothing can have been signed: the tab's history since the
  // sign page opened never went past it. Read fresh at every decision (the
  // text read is async: the tab may move meanwhile).
  const untouched = (): boolean => {
    const h = p.history();
    return h !== null && h.every((u) => { const s = signingStage(u); return s === 'sign-page' || s === 'outside'; });
  };
  const here = p.url();
  const stage = signingStage(here);
  if (stage !== 'sign-page') {
    if (stage === 'outside' && untouched()) throw new SigningNotStartedError(`Not on the signing page any more (on ${where(here)}): nothing signed.`);
    throw new Error(`The bank tab is not on the signing page but in the signing flow (on ${where(here)}): the result is unknown.`);
  }
  let now: string | null = null;
  try {
    now = await p.signingText();
  } catch {
    now = null;
  }
  // After the read (success or failure): still exactly on the sign page, and
  // the history still shows no navigation past it? Only then can a failed
  // check be "nothing signed".
  const stillClean = signingStage(p.url()) === 'sign-page' && untouched();
  if (now === null) {
    if (stillClean) throw new SigningNotStartedError('The signing text could not be read again: nothing signed.');
    throw new Error(`The signing text could not be read again, and the tab is or was in the signing flow (on ${where(p.url())}): the result is unknown.`);
  }
  if (now !== sp.text) {
    if (stillClean) throw new SigningNotStartedError('The signing text changed before signing: nothing signed.');
    throw new Error(`The signing text changed, and the tab is or was in the signing flow (on ${where(p.url())}): the result is unknown.`);
  }
  if (!stillClean) throw new Error(`The bank tab went through the signing flow outside this job, or is not on the signing page (on ${where(p.url())}): the result is unknown.`);

  // ---- the first page action: from here on every failure is a plain Error ----
  await p.tickAccept();
  await p.clickStart();

  const receiptUrl = (): string | null => [...(p.history() ?? []), p.url()].find((u) => signingStage(u) === 'receipt') ?? null;
  let deadline = o.now() + o.bankIdWaitMs;
  let userIdDone = false;
  let waitingSent = false;
  let passwordDone = false;
  let consentDone = false;
  for (;;) {
    if (receiptUrl() !== null) break;
    const url = p.url();
    const st = signingStage(url);
    if (st === 'outside') throw new Error(`The signing left the signing flow (on ${where(url)}): the result is unknown.`);
    if (o.now() > deadline) {
      const what = consentDone ? 'the bank after the BankID consent' : passwordDone ? 'the BankID consent page' : 'the BankID app approval';
      throw new Error(`Timed out waiting for ${what} (on ${where(url)}): the result is unknown.`);
    }
    if (!consentDone && st === 'bankid' && parse(url)?.hostname === CONSENT_HOST && await p.consentVisible()) {
      await p.consent();
      consentDone = true;
      deadline = o.now() + 2 * o.stepMs;
      continue;
    }
    if (!consentDone && !passwordDone && st === 'bankid') {
      if (!userIdDone && await p.userIdField()) {
        await p.fillUserId();
        userIdDone = true;
        continue;
      }
      const label = await p.passwordField();
      if (label !== null) {
        if (!waitingSent) emit({ type: 'bankid-waiting', message: 'Approve the payment in the BankID app.' });
        waitingSent = true;
        const value = await ask('password', label !== '' && label.length <= 100 ? label : 'Your BankID password');
        await p.fillPassword(value);
        const started = o.now();
        let clickedNext = false;
        for (;;) {
          const past = receiptUrl() !== null || await p.consentVisible();
          const visible = past ? false : (await p.passwordField()) !== null;
          const r = passwordStep({
            netbank: past, refused: !past && await p.passwordRefused(), fieldVisible: visible,
            elapsedMs: o.now() - started, clickedNext, nextAfterMs: 4_000, timeoutMs: 2 * o.stepMs,
          });
          if (r === 'ok') break;
          if (r === 'refused') throw new Error('The bank did not accept the BankID password: the result is unknown.');
          if (r === 'stuck') throw new Error('The BankID password step did not continue: the result is unknown.');
          if (r === 'timeout') throw new Error(`Timed out after the BankID password (on ${where(p.url())}): the result is unknown.`);
          if (r === 'click-next') {
            clickedNext = true;
            await p.clickNext();
            continue;
          }
          await o.sleep(500);
        }
        passwordDone = true;
        deadline = o.now() + 2 * o.stepMs;
        continue;
      }
      if (!waitingSent) {
        emit({ type: 'bankid-waiting', message: 'Approve the payment in the BankID app.' });
        waitingSent = true;
      }
    }
    await o.sleep(500);
  }
  const result = signingResult(receiptUrl()!);
  if (result !== 'ok') throw new Error(`The bank did not complete the signing (result ${result}).`);
}

// --- the implementation ------------------------------------------------------------------

// The bank tab's main-frame navigations go to the page's current
// implementation (one listener per page, ever; like attachObserver).
const navHandlers = new WeakMap<object, (url: string) => void>();
const navWired = new WeakSet<object>();
const MAX_SIGN_HISTORY = 500;

export const storebrandFactory: BankFactory = ({ page, connection, fnr }) => {
  const ready = blockRoutes(page, [/^https:\/\/www\.storebrand\.no\/dd\/rum/]); // Datadog RUM
  ready.catch(() => {});
  const obs = new Observer();
  const ctx = page.context() as unknown as ObsContext;
  attachObserver(ctx, obs);
  // Main-frame URLs since openSigning() opened the sign page (sign() proves
  // from it that nothing went past the sign page); null before that, or when
  // it grew too long (then nothing can be proved).
  let signHistory: string[] | null = null;
  navHandlers.set(page, (u) => {
    if (signHistory === null) return;
    if (signHistory.length >= MAX_SIGN_HISTORY) signHistory = null;
    else signHistory.push(u);
  });
  if (!navWired.has(page)) {
    navWired.add(page);
    page.on('framenavigated', (f) => { if (f.parentFrame() === null) navHandlers.get(page)?.(f.url()); });
  }
  let keys: Map<string, string> | null = null;
  let agreementKeys = new Map<string, string>(); // eInvoiceId -> agreementCombinedKey, from the last list
  let lastLoad = Date.now();

  // A Playwright error carries URLs and selectors: replaced by a short text naming the step and the page.
  const step = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof BankError || (e instanceof Error && e.message === 'Not logged in.')) throw e;
      const timedOut = e instanceof Error && e.name === 'TimeoutError';
      throw new BankError(`${what}: ${timedOut ? 'timed out' : 'failed'} (on ${where(page.url())}).`);
    }
  };
  const url = () => parse(page.url());
  const onLogin = () => { const u = url(); return u?.host === BANK_HOST && u.pathname.startsWith('/nb/login'); };
  const onNetbank = () => { const u = url(); return u?.host === BANK_HOST && (u.pathname.startsWith('/nb/netbank') || u.pathname.startsWith('/netbank')); };

  const stayButton = () => page.getByRole('button', { name: STAY_BUTTON });
  const dialogShowing = async () => await stayButton().isVisible().catch(() => false);
  const dismissDialog = async () => {
    if (!(await dialogShowing())) return;
    obs.idleDialogSeen();
    await step('Closing the idle dialog', () => stayButton().click({ timeout: 10_000 }));
  };

  const goNetbank = async (what: string) => {
    await ready;
    await step(what, () => page.goto(NETBANK, { timeout: STEP_MS }));
    lastLoad = Date.now();
  };

  const readLastInteraction = async (): Promise<string | null> =>
    await page.evaluate(() => { try { return localStorage.getItem('lastInteraction'); } catch { return null; } }).catch(() => null);
  // Our own lastInteraction stamp (keepaliveStamp; see there).
  const writeStamp = async (): Promise<void> => {
    await page.evaluate((v) => { try { localStorage.setItem('lastInteraction', v); } catch { /* storage blocked */ } }, keepaliveStamp(Date.now())).catch(() => {});
  };
  // The web app's sessionStorage entries for e-invoice answers (EINVOICE_CACHE_KEY; key name to confirm by hand).
  const clearEInvoiceCache = async (): Promise<void> => {
    await page.evaluate((src) => {
      try {
        const re = new RegExp(src, 'i');
        for (const k of Object.keys(sessionStorage)) if (re.test(k)) sessionStorage.removeItem(k);
      } catch { /* storage blocked */ }
    }, EINVOICE_CACHE_KEY.source).catch(() => {});
  };
  const info = async (): Promise<SessionInfo> =>
    ({ loggedIn: true, expiresAt: expiresAtFrom(await readLastInteraction(), lastLoad), bankSessionId: obs.sdcSessionId });

  // After a navigation to the netbank: logged in, or the session is gone.
  const landed = async (cause: string): Promise<SessionInfo> => {
    if (onNetbank()) return await info();
    if (onLogin()) obs.sessionGone(cause);
    return notLoggedIn();
  };
  const requireSession = async (what: string) => {
    await goNetbank(what);
    if (!onNetbank()) {
      if (onLogin()) obs.sessionGone(`${what.toLowerCase()} found the login page`);
      throw new Error('Not logged in.');
    }
  };

  // In-page calls from the bank tab (origin bank.storebrand.no).
  const sdcFetchFor = (what: string) => async (r: ReplayRequest): Promise<Answer> => {
    if (!onNetbank()) throw new BankError(`The bank page went away during the ${what}.`);
    try {
      return await page.evaluate(async (q) => {
        const res = await fetch(q.url, { method: q.method, headers: q.headers, body: q.body ?? undefined, mode: 'cors', credentials: 'omit' });
        let body: unknown = null;
        try { body = await res.json(); } catch { /* not JSON */ }
        return { status: res.status, body };
      }, r);
    } catch {
      throw new BankError(`Could not reach the bank's API (${what}).`);
    }
  };
  const sdcFetch = sdcFetchFor('transactions');
  const renew = async (): Promise<string | null> => {
    const token = await page.evaluate(async () => {
      try {
        const res = await fetch('/api/sdc/security/accesstoken/renew', { method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json, text/plain, */*' } });
        if (res.status !== 200) return null;
        const b = await res.json() as { accessToken?: unknown };
        return typeof b?.accessToken === 'string' && b.accessToken !== '' ? b.accessToken : null;
      } catch {
        return null;
      }
    }).catch(() => null);
    if (token) obs.token = token;
    else obs.event('renew failed');
    return token;
  };

  // The csfe.bankid.no frame's password field, in any (nested) frame.
  const csfeFrames = (): Frame[] => page.frames().filter((f) => parse(f.url())?.host === 'csfe.bankid.no');
  const passwordField = async (): Promise<{ frame: Frame; field: Locator } | null> => {
    for (const f of csfeFrames()) {
      const l = f.locator('input[type=password]').first();
      if (await l.isVisible().catch(() => false)) return { frame: f, field: l };
    }
    return null;
  };
  const passwordRefused = async (): Promise<boolean> => {
    for (const f of csfeFrames()) {
      const t = await f.locator('body').innerText({ timeout: 2000 }).catch(() => '');
      if (/feil passord|passordet er feil|ugyldig passord|wrong password|incorrect password/i.test(t)) return true;
    }
    return false;
  };
  const poll = async <T>(ms: number, check: () => Promise<T | null>): Promise<T | null> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await check();
      if (v !== null) return v;
      await new Promise((r) => setTimeout(r, 500));
    }
    return null;
  };
  const fieldLabel = async (field: Locator): Promise<string> => await field.evaluate((el) => {
    const i = el as HTMLInputElement;
    const l = i.labels && i.labels[0];
    return ((l && l.innerText) || i.getAttribute('aria-label') || i.getAttribute('placeholder') || '').trim();
  }).catch(() => '');

  // --- payments ---------------------------------------------------------------

  // The headers of a NEOS request the page made (list-v2 preferred): calls
  // the page has not made yet (create-v4, bundles, initsign, receipt) use
  // them, with a new SDCGuid and the current bearer.
  const sdcTemplate = async (): Promise<SdcTemplate> => {
    const t = obs.template('einvoices') ?? obs.anyTemplate();
    if (t) return t;
    await requireSession('Opening the netbank');
    const found = await poll(10_000, async () => obs.template('einvoices') ?? obs.anyTemplate() ?? null);
    if (!found) throw new BankError('The netbank made no request to take the headers from (step: netbank).');
    return found;
  };
  const jsonHeaders = (t: SdcTemplate, tok: string | null): Record<string, string> => {
    const h = replayHeaders(t, tok);
    h['content-type'] = 'application/json';
    return h;
  };
  const postJson = async (url: string, body: unknown, what: string): Promise<Answer> => {
    const t = await sdcTemplate();
    const text = JSON.stringify(body);
    return await callWithRenew((tok) => ({ url, method: 'POST', headers: jsonHeaders(t, tok), body: text }), obs.token, sdcFetchFor(what), renew);
  };
  const errCode = (b: unknown): string => {
    const c = (b as { code?: unknown } | null)?.code;
    return typeof c === 'string' && /^[A-Z0-9]{1,20}$/.test(c) ? ` ${c}` : '';
  };
  const CONSENT_YES = '#consent-yes, button[name="consent"][value="yes"]';
  const onConsentHost = () => url()?.hostname === CONSENT_HOST;
  const signPort: SignPort = {
    url: () => page.url(),
    history: () => (signHistory === null ? null : [...signHistory]),
    // Short: the page is already loaded; a long wait only widens the window in which the tab can move.
    signingText: async () => await page.locator('div#signingText').innerText({ timeout: TEXT_RECHECK_MS }),
    tickAccept: async () => {
      await step('Ticking "Innholdet er forstått"', () => page.locator('#acceptCheckbox').check({ timeout: STEP_MS }));
    },
    clickStart: async () => {
      await step('Starting the signing with BankID', () => Promise.all([
        page.waitForURL((u) => signingStage(u.href) !== 'sign-page', { timeout: STEP_MS, waitUntil: 'commit' }),
        page.locator('#startSigningBtn').click({ timeout: STEP_MS }),
      ]));
    },
    // Any frame on a BankID host (the main frame on idp.esign-stoe.cloud, csfe.bankid.no, ...).
    userIdField: async () => (await nationalIdField(page.frames())) !== null,
    fillUserId: async () => {
      const found = await nationalIdField(page.frames());
      if (!found) return;
      const id = fnr(); // its own error ("No fødselsnummer file ...")
      if (!/^\d{11}$/.test(id)) throw new BankError('The fødselsnummer file does not hold 11 digits.');
      await step('Filling in the BankID national id', () => fillNationalId(found, id, STEP_MS));
    },
    passwordField: async () => {
      const f = await passwordField();
      return f ? await fieldLabel(f.field) : null;
    },
    fillPassword: async (value) => {
      const f = await passwordField();
      if (!f) throw new BankError('The BankID password field went away.');
      await step('Filling in the BankID password', () => f.field.fill(value, { timeout: STEP_MS }));
      // May throw because the frame detaches on a good submit: only the outcome decides.
      await f.field.press('Enter', { timeout: 5_000 }).catch(() => {});
    },
    clickNext: async () => {
      const f = await passwordField();
      if (f) await f.frame.getByRole('button', { name: /^(Neste|Next)$/i }).first().click({ timeout: 5_000 }).catch(() => {});
    },
    passwordRefused,
    consentVisible: async () => onConsentHost() && await page.locator(CONSENT_YES).first().isVisible().catch(() => false),
    consent: async () => {
      if (!onConsentHost()) throw new BankError(`Not on the BankID consent page (on ${where(page.url())}).`);
      // Only the terms checkbox (isTermsCheckbox: by its id, name or label),
      // exactly one visible; none or several -> a plain failure, nothing ticked.
      const terms = await step('Finding the BankID terms checkbox', async () => {
        const boxes = page.locator('input[type="checkbox"]');
        const n = Math.min(await boxes.count(), 10);
        const found: Locator[] = [];
        for (let i = 0; i < n; i++) {
          const b = boxes.nth(i);
          if (!(await b.isVisible().catch(() => false))) continue;
          const d = await b.evaluate((el) => {
            const i = el as HTMLInputElement;
            const own = i.labels ? [...i.labels].map((l) => l.innerText).join(' ') : '';
            return { id: i.id, name: i.getAttribute('name') ?? '', label: `${own} ${i.getAttribute('aria-label') ?? ''}`.trim() };
          });
          if (isTermsCheckbox(d)) found.push(b);
        }
        return found;
      });
      if (terms.length !== 1) throw new BankError(`The BankID consent page has ${terms.length === 0 ? 'no' : 'more than one'} terms checkbox we know: nothing ticked there.`);
      await step('Ticking the BankID terms', async () => {
        if (!(await terms[0].isChecked())) await terms[0].check({ timeout: STEP_MS });
      });
      await step('Confirming the signing at BankID', () => page.locator(CONSENT_YES).first().click({ timeout: STEP_MS }));
    },
  };

  // create-v4 per item (in-page, the page's NEOS headers, 401 -> renew),
  // then one bundles/create-v2 of all bundleOperationsToApprove verbatim.
  // bodyOf: the create-v4 body (eFaktura: createV4Body; manual:
  // createManualV4Body), built before anything is sent for that item.
  const registerWith = async (items: PaymentItem[], hooks: PaymentHooks, bodyOf: (item: PaymentItem, key: string, acceptDuplicate: boolean) => object): Promise<Registered> => {
    await ready;
    if (inSigningFlow(page.url())) throw new BankError(`The bank tab is in a signing flow (on ${where(page.url())}): finish or cancel it first.`);
    if (!onNetbank()) await requireSession('Opening the netbank');
    // Every pay-from account's key first: a missing one refuses before anything is registered.
    const keyOf = new Map<string, string>();
    for (const it of items) {
      if (keyOf.has(it.fromAccount)) continue;
      let k: string | undefined;
      try { k = accountKey(keys, it.fromAccount); } catch { k = undefined; }
      if (k === undefined) {
        await solution.accounts();
        k = accountKey(keys, it.fromAccount); // throws "Account ... was not found at the bank."
      }
      if (k === undefined) throw new BankError(`Account ${it.fromAccount} was not found at the bank.`);
      keyOf.set(it.fromAccount, k);
    }
    const t = await sdcTemplate();
    const createUrl = neosUrl(t.url, CREATE_V4_PATH);
    const operations: Record<string, unknown>[] = [];
    for (const item of items) {
      const key = keyOf.get(item.fromAccount)!;
      let a = await postJson(createUrl, bodyOf(item, key, false), 'payment registration');
      if (isDuplicateWarning(a.status, a.body)) {
        // Never accepted by itself: only the owner's explicit yes resends.
        if (!(await hooks.confirmDuplicate(item))) throw new Error(`Not paid: the possible duplicate (${item.sender}) was not confirmed.`);
        a = await postJson(createUrl, bodyOf(item, key, true), 'payment registration');
        if (isDuplicateWarning(a.status, a.body)) throw new BankError(`The bank refused the payment to ${item.sender} as a duplicate again.`);
      }
      if (a.status !== 200) throw new BankError(`The bank did not register the payment to ${item.sender} (${a.status}${errCode(a.body)}).`);
      hooks.registered(item); // the bank has it (unsigned) even if its answer is odd
      operations.push(...parseCreateV4(a.body));
    }
    const b = await postJson(neosUrl(t.url, BUNDLE_PATH), bundleBody(operations), 'signing bundle');
    if (b.status !== 200) throw new BankError(`The bank did not make a signing bundle (${b.status}${errCode(b.body)}).`);
    const bundle = parseBundle(b.body);
    return { bundleId: bundle.requestId, items, data: { requestIdType: bundle.requestIdType, operations: operations.length } };
  };

  const solution: BankingSolution = {
    id: 'storebrand',
    features: () => new Set<Feature>(['transactions', 'keepalive', 'eFaktura', 'payments']),
    keepaliveSeconds: 150,
    // api.storebrand.no: Storebrand's chat and texts (opened on request).
    // auth.sdc.dk (POST /initsign after bundles/create-v2) and
    // azure-sign-p1.sdc.dk: SDC's signing of payments (BankID step-up).
    allowlist: () => [BANK_HOST, 'www.storebrand.no', 'id.storebrand.no', 'assets.storebrand.no', SDC_HOST, 'azure-sign-p1.sdc.dk', 'auth.sdc.dk', 'api.storebrand.no', 'auth.storebrand.no'],

    async isLoggedIn() {
      await ready;
      if (onNetbank() && !(await dialogShowing())) return await info();
      // Never navigate away from a signing (BankID, the sign page, the way back).
      if (inSigningFlow(page.url())) {
        console.log(`storebrand: status check without reload, page on ${where(page.url())}`);
        return await info();
      }
      await dismissDialog();
      await goNetbank('Opening the netbank');
      return await landed('status found the login page');
    },

    async login(emit, ask) {
      await goNetbank('Opening the netbank');
      const now = await landed('login found the login page');
      if (now.loggedIn) return now;
      const stage = loginStage(page.url());
      if (stage === 'login-page') {
        // BankID: the login page's "Redirect" login type.
        const html = await step('Reading the login page', () => page.content());
        const bankIdUrl = findBankIdLoginUrl(html, page.url());
        if (bankIdUrl) {
          await step('Opening BankID', () => page.goto(bankIdUrl, { timeout: LOGIN_STEP_MS }));
        } else {
          const link = page.getByRole('link', { name: /BankID/i }).or(page.getByRole('button', { name: /BankID/i })).first();
          if (!(await link.isVisible().catch(() => false))) throw new BankError("Could not find the BankID login on Storebrand's login page.");
          await step('Opening BankID', () => link.click({ timeout: STEP_MS }));
        }
      } else if (stage !== 'bankid-flow') {
        throw new BankError(`Expected Storebrand's login page or BankID (on ${where(page.url())}).`);
      }

      // id.storebrand.no may show a choice of login methods: pick BankID
      // (#idp-bankid-oidc, the /broker/bankid-oidc/login link). Then the
      // national id at app.bankid.no (or straight to login.bankid.no).
      const atBankId = () => {
        const u = url();
        return !!u && ((u.host === 'app.bankid.no' && u.pathname.startsWith('/authorization')) || u.host === 'login.bankid.no');
      };
      let pickedBankId = false;
      const reached = await poll(LOGIN_STEP_MS, async () => {
        if (atBankId()) return true;
        if (!pickedBankId && url()?.host === 'id.storebrand.no') {
          const choice = page.locator('#idp-bankid-oidc, a[href*="/broker/bankid-oidc/login"]').first();
          if (await choice.isVisible().catch(() => false)) {
            pickedBankId = true;
            await choice.click({ timeout: STEP_MS }).catch(() => {});
          }
        }
        return null;
      });
      if (reached === null) throw new BankError(`Timed out waiting for BankID (step: choosing BankID, on ${where(page.url())}).`);
      const nnin = page.locator('#nnin');
      const id = fnr(); // its own error ("No fødselsnummer file ...")
      if (!/^\d{11}$/.test(id)) throw new BankError('The fødselsnummer file does not hold 11 digits. Set it again (dev-up.sh asks for it).');
      // BankID may skip the national id when it already knows it.
      if (new URL(page.url()).host === 'app.bankid.no' && await nnin.waitFor({ timeout: STEP_MS }).then(() => true, () => false)) {
        await step('Filling in the national id', async () => {
          await nnin.fill(id);
          await page.locator('#nnin-next-button').click({ timeout: STEP_MS });
        });
      } else {
        console.log('storebrand: no national id field at BankID, continuing');
      }
      emit({ type: 'bankid-waiting', message: 'Approve in the BankID app.' });

      // Approval in the app, then the BankID password in the csfe iframe.
      const found = await poll(BANKID_WAIT_MS, async () => (onNetbank() ? 'netbank' as const : await passwordField()));
      if (found === null) throw new BankError('Timed out waiting for the BankID app approval (step: BankID app).');
      if (found !== 'netbank') {
        const { field } = found;
        const label = await fieldLabel(field);
        const value = await ask('password', label !== '' && label.length <= 100 ? label : 'Your BankID password');
        await step('Filling in the BankID password', () => field.fill(value, { timeout: STEP_MS }));
        // Enter, and Next if the field is still there a few seconds later.
        // press/click may throw because the frame detaches on a successful
        // submit: ignored, only the outcome decides.
        await field.press('Enter', { timeout: 5_000 }).catch(() => {});
        const started = Date.now();
        let clickedNext = false;
        for (;;) {
          const netbank = onNetbank();
          const visible = netbank ? null : await passwordField();
          const r = passwordStep({
            netbank, refused: !netbank && await passwordRefused(), fieldVisible: visible !== null,
            elapsedMs: Date.now() - started, clickedNext, nextAfterMs: 4_000, timeoutMs: LOGIN_STEP_MS,
          });
          if (r === 'ok') break;
          if (r === 'refused') throw new BankError('The bank did not accept the password.');
          if (r === 'stuck') throw new BankError('The BankID password step did not continue.');
          if (r === 'timeout') throw new BankError(`Timed out waiting for the netbank after the BankID password (on ${where(page.url())}).`);
          if (r === 'click-next' && visible) {
            clickedNext = true;
            await visible.frame.getByRole('button', { name: /^(Neste|Next)$/i }).first().click({ timeout: 5_000 }).catch(() => {});
            continue;
          }
          await new Promise((res) => setTimeout(res, 500));
        }
      }
      await step('Waiting for the netbank to load', () => page.waitForLoadState('load', { timeout: STEP_MS }));
      lastLoad = Date.now();
      if (!onNetbank()) throw new BankError(`Not logged in after the password (on ${where(page.url())}).`);
      obs.loggedIn();
      return await info();
    },

    async keepalive() {
      await ready;
      if (inSigningFlow(page.url())) {
        console.log(`storebrand: keepalive skipped, page on ${where(page.url())}`);
        return await info();
      }
      const before = onNetbank() ? await readLastInteraction() : null;
      // Someone is working in the bank page (noVNC): their input already
      // resets the idle timer, and a reload would throw away a half-filled form.
      if (userActive(before, Date.now())) {
        console.log(`storebrand: keepalive skipped, page used ${Math.round((Date.now() - (lastInteractionMs(before) ?? 0)) / 1000)}s ago`);
        return await info();
      }
      await page.bringToFront().catch(() => {});
      await dismissDialog();
      await goNetbank('Keepalive');
      if (onNetbank()) {
        // Let the page's own scripts run (they may write lastInteraction just after load).
        await page.waitForTimeout(2000).catch(() => {});
        console.log(keepaliveLine(before, await readLastInteraction(), Date.now()));
        await writeStamp();
      }
      return await landed('keepalive found the login page');
    },

    async logout() {
      await ready;
      obs.sessionGone('signed out');
      keys = null;
      agreementKeys = new Map();
      await step('Logging out', () => page.goto(`${BANK}/logout?active=1`, { timeout: 20_000, waitUntil: 'commit' }));
      const done = (u: URL) => u.host !== BANK_HOST || u.pathname.startsWith('/nb/login');
      const u = url();
      if (!u || !done(u)) await step('Waiting for the logout', () => page.waitForURL(done, { timeout: 8_000, waitUntil: 'commit' }));
      obs.forget();
    },

    async accounts() {
      const answer = obs.next('accounts', STEP_MS);
      await requireSession('Opening the accounts');
      let data = await answer;
      if (data === null) {
        // The web app caches API answers in sessionStorage for 5 min, so a
        // reload may not call accounts/list: replay its last request.
        const t = obs.template('accounts');
        if (!t) throw new BankError('The account list did not load (step: accounts page).');
        const a = await callWithRenew((tok) => ({ url: t.url, method: t.method, headers: replayHeaders(t, tok), body: t.body }), obs.token, sdcFetch, renew);
        if (a.status !== 200) throw new BankError(`The bank answered ${a.status} for the account list.`);
        data = a.body;
      }
      const r = toAccounts(data, connection.accounts);
      keys = r.keys;
      return r.accounts;
    },

    async transactions(account, from, to) {
      // Only an account the bank listed (accountKey throws otherwise), never an ignored one.
      if (isIgnored(connection.accounts, account)) throw new BankError(`Account ${account} is ignored in the config.`);
      let key: string | undefined;
      try {
        key = accountKey(keys, account);
      } catch {
        key = undefined; // the bank's list may have changed: read it again
      }
      if (key === undefined) {
        await solution.accounts();
        key = accountKey(keys, account);
      }

      // The account page makes the transactions/list request we replay.
      const answer = obs.next('transactions', STEP_MS);
      await ready;
      await step('Opening the account page', () => page.goto(`${BANK}/netbank/accounts/account?accountId=${encodeURIComponent(key!)}`, { timeout: STEP_MS }));
      lastLoad = Date.now();
      if (!onNetbank()) {
        if (onLogin()) obs.sessionGone('transactions found the login page');
        throw new Error('Not logged in.');
      }
      await answer;
      const template = obs.template('transactions');
      if (!template) throw new BankError('The account page did not load its transactions (step: account page).');
      const r = await replayTransactions({ template, token: obs.token, key, from, to, perPage: PER_PAGE, fetch: sdcFetch, renew });
      const seen = new Set<string>();
      return toTransactions({ transactionList: r.list }, account)
        .filter((t) => t.date >= from && t.date <= to)
        .filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)));
    },

    // The approval page loads list-v2 itself; its answer is the list.
    async eFakturas() {
      await ready;
      // The web app may answer from its 5-min sessionStorage cache and not
      // call list-v2. With a template from earlier in this session that is
      // covered by the replay below; without one (e.g. a new login in the
      // same tab), drop the page's cached e-invoice answers so it asks again.
      if (!obs.template('einvoices') && onNetbank()) await clearEInvoiceCache();
      const answer = obs.next('einvoices', STEP_MS);
      await step('Opening the eFaktura page', () => page.goto(EINVOICE_PAGE, { timeout: STEP_MS }));
      lastLoad = Date.now();
      if (!onNetbank()) {
        if (onLogin()) obs.sessionGone('eFaktura found the login page');
        throw new Error('Not logged in.');
      }
      let data = await answer;
      // Our page load is not a person's input: stamp it as the keepalive's,
      // so the next keepalive really reloads (userActive ignores our stamp).
      await writeStamp();
      if (data === null) {
        // The web app answered from its cache: replay its last list-v2.
        const t = obs.template('einvoices');
        if (!t) throw new BankError('The eFaktura list did not load (step: eFaktura page).');
        const a = await callWithRenew((tok) => ({ url: t.url, method: t.method, headers: replayHeaders(t, tok), body: t.body }), obs.token, sdcFetchFor('eFaktura list'), renew);
        if (a.status !== 200) throw new BankError(`The bank answered ${a.status} for the eFaktura list.`);
        data = a.body;
      }
      const r = toEFakturas(data);
      agreementKeys = r.agreementKeys;
      return r.eFakturas;
    },

    // view-v2 with the page's own headers, then the hotel URL in a new tab.
    // Normally the bank tab stays where it is (the eFaktura page, or the
    // netbank after a keepalive). Only when it is off the netbank (session
    // gone?) or there is no list-v2 template yet is the eFaktura page loaded
    // again (eFakturas()); an id without an agreement key fails at once.
    async openEFaktura(id) {
      if (!EINVOICE_ID_RE.test(id)) throw new Error('Bad eInvoice id from the bank.');
      if (!onNetbank() || !obs.template('einvoices')) await solution.eFakturas!();
      const agreementKey = agreementKeys.get(id);
      if (agreementKey === undefined) throw new BankError('No agreement key for this eFaktura in the bank\'s list.');
      const template = obs.template('einvoices');
      if (!template) throw new BankError('The eFaktura list did not load (step: eFaktura page).');
      await ready;
      const r = await replayEFakturaView({ template, token: obs.token, agreementKey, id, bankHosts: solution.allowlist(), fetch: sdcFetchFor('eFaktura'), renew });
      return await openHotelUrl(page, r.url);
    },

    // Payments (reference § Payments). The pay job (jobs.ts #pay)
    // calls these in order; nothing here decides to sign.

    // create-v4 per item (in-page, the page's NEOS headers, 401 -> renew),
    // then one bundles/create-v2 of all bundleOperationsToApprove verbatim.
    async registerPayments(items, hooks) {
      return await registerWith(items, hooks, createV4Body);
    },

    // Manual payments: the eFaktura flow without externalReferences
    // (createManualV4Body; KID only). Not reported as a feature yet: a
    // recording must confirm the body and the signing text first.
    async registerManualPayments(items, hooks) {
      // A message payment is refused before anything is sent.
      const msg = items.find((it) => it.kid === null);
      if (msg) throw new BankError(`A manual payment with a message is not supported by storebrand yet (${msg.sender}).`);
      return await registerWith(items, hooks, createManualV4Body);
    },

    // initsign (in-page, CORS, the NEOS headers) -> the sign page URL in its
    // answer -> the bank tab goes there -> div#signingText. Touches nothing.
    async openSigning(reg) {
      await ready;
      const body = initsignBody(reg.bundleId);
      const a = await postJson(`https://${SIGN_HOST}/initsign`, body, 'signing start');
      if (a.status !== 200) throw new BankError(`The bank did not start the signing (${a.status}${errCode(a.body)}).`);
      const signUrl = signUrlFrom(a.body);
      signHistory = [];
      await step('Opening the signing page', () => page.goto(signUrl, { timeout: STEP_MS }));
      if (signingStage(page.url()) !== 'sign-page') throw new BankError(`The signing page did not open (on ${where(page.url())}).`);
      const text = await step('Reading the signing text', () => page.locator('div#signingText').innerText({ timeout: STEP_MS }));
      return { text, ...parseSigningText(text) } satisfies SigningPage;
    },

    async sign(sp, emit, ask) {
      await ready;
      await signPayment(signPort, sp, emit, ask, {
        bankIdWaitMs: BANKID_WAIT_MS, stepMs: STEP_MS, now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      });
      lastLoad = Date.now();
    },

    // Leaves the signing flow from wherever the bank tab is in it: the sign
    // page's own cancel form; any other page of the flow (BankID, consent,
    // the way back) -> the netbank, which ends a BankID wait. Never ticks,
    // consents or approves anything.
    async cancelSigning() {
      await ready;
      if (signCancelAction(page.url()) === 'cancel-form') {
        const submitted = await page.evaluate(() => {
          const f = document.querySelector('form#cancelForm') ?? document.querySelector('form[name="cancelForm"]');
          if (!(f instanceof HTMLFormElement)) return false;
          f.submit();
          return true;
        }).catch(() => false);
        await page.waitForURL((u) => signingStage(u.href) !== 'sign-page', { timeout: submitted ? STEP_MS : 2_000, waitUntil: 'commit' }).catch(() => {});
      }
      if (signCancelAction(page.url()) !== 'none') await goNetbank('Leaving the signing');
    },

    // receipt-v2 of the bundle (in-page GET, the NEOS headers, 401 -> renew).
    async paymentReceipt(reg) {
      await ready;
      const path = receiptPath(reg.bundleId);
      if (!onNetbank()) {
        if (inSigningFlow(page.url())) throw new BankError(`The bank tab is in a signing flow (on ${where(page.url())}): the receipt is read later.`);
        await requireSession('Opening the netbank');
      }
      const t = await sdcTemplate();
      const u = neosUrl(t.url, path);
      const a = await callWithRenew((tok) => {
        const headers = replayHeaders(t, tok);
        delete headers['content-type'];
        return { url: u, method: 'GET', headers, body: null };
      }, obs.token, sdcFetchFor('receipt'), renew);
      if (a.status !== 200) throw new BankError(`The bank answered ${a.status} for the receipt.`);
      return toReceiptItems(a.body);
    },
  };
  return solution;
};
