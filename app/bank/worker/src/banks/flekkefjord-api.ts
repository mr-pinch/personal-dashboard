// Flekkefjord Sparebank's netbank (TietoEvry/EDB "RetailOnline", bank 3030,
// bank.flekkefjordsparebank.no): pure helpers for flekkefjord.ts (no
// Playwright; unit-tested in test/flekkefjord.test.ts).
// Notes: CLAUDE.md, Bank.
//
// Every API is under https://bank.flekkefjordsparebank.no/secesb/rest/, with
// the session cookies and a rotating token header (X-EVRY-CLIENT-ACCESSTOKEN,
// renewed from each answer's x-evry-esb-accesstoken). Hypermedia hrefs in
// the answers are relative to /secesb/rest/era. The `enc!!...` ids (account,
// transaction, eBill) change with every session: they are used within the
// session only and never stored (raw rows are saved without `id`/`links`).
import { createHash } from 'node:crypto';
import { accountKeyOf, formatAccountNumber } from '../accounts.ts';
import type { BankAccount } from '../accounts.ts';
import { isBankHost } from '../efaktura-sites.ts';
import { isUnpaidStatus } from '../invoices.ts';
import { oreText } from '../payments.ts';
import type { EFaktura, ReceiptItem, SigningLine, Transaction } from '../types.ts';
import { cleanCodeWord } from './bankid.ts';

export const BANK_NO = '3030';
export const HOST = 'bank.flekkefjordsparebank.no';
export const IDP_HOST = 'flekkefjordsparebank.idp.edb.com';
export const PUBLIC_HOST = 'flekkefjordsparebank.no';
export const BASE = `https://${HOST}`;
/** The netbank; opened logged out it starts the IdP login by itself (§0, §1 row 2). */
export const NETBANK_URL = `${BASE}/ebank/web/${BANK_NO}/`;
export const REST = '/secesb/rest/';
export const CLIENT_NAME = 'RetailOnline';
/** The IdP logout the netbank's own logout navigates to (§2); it lands on the public site's /logget-ut/. */
export const IDP_LOGOUT_URL = `https://${IDP_HOST}/secesb/rest/idp-sos-p1/realms/users-${BANK_NO}/protocol/openid-connect/logout`
  + `?client_id=${CLIENT_NAME}&post_logout_redirect_uri=${encodeURIComponent(`https://${PUBLIC_HOST}/logget-ut/`)}`;

// API paths (relative to /secesb/rest/).
export const ACCOUNTS_PATH = 'era/v3/accounts';
export const PROBE_PATH = 'era/v3/signorders/status'; // {numberOfPendingTasks}: a small authenticated GET
export const ESB_KEEPALIVE_PATH = 'esb/v1/keepalive?authenticated=true';
export const ERA_KEEPALIVE_PATH = 'era/keepalive';
export const LOGOUT_PATH = 'esb/v1/logout';
export const EBILLS_SEARCH_PATH = 'era/ebills/search';
export const URITOKEN_PATH = 'esb/v1/uritoken';
export const EBILLS_SEARCH_BODY = {
  eBillStatus: ['new'],
  documentTypes: ['invoice', 'enforcement_warning', 'reminder', 'payment_request', 'dunning', 'credit_note', 'collection_notice'],
};
export const PAGE_SIZE = 75;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const optStr = (v: unknown): string | null => (str(v) && v.trim() !== '' ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const parse = (url: string): URL | null => {
  try {
    return new URL(url);
  } catch {
    return null;
  }
};

export function digits(accountNumber: string): string {
  return accountNumber.replace(/\D/g, '');
}

/** 11 digits -> "1234.56.78901" (accounts.ts formatAccountNumber). */
export const formatBban = (bban: string): string => formatAccountNumber(digits(bban));

// --- pages ---------------------------------------------------------------------------

export type Stage = 'netbank' | 'idp' | 'bankid' | 'logged-out' | 'public' | 'other';

/** Where a URL is: the netbank (bank host, /ebank/web/3030/...), the EDB IdP
 * (national id, its callback), BankID (*.bankid.no, TietoEvry's
 * bankidp.evry.com relay), the public site's logout page, the public site,
 * or elsewhere. */
export function stageOf(url: string): Stage {
  const u = parse(url);
  if (!u || u.protocol !== 'https:') return 'other';
  const h = u.hostname.toLowerCase();
  if (h === 'bankid.no' || h.endsWith('.bankid.no') || h === 'bankidp.evry.com') return 'bankid';
  if (h === IDP_HOST) return 'idp';
  if (h === HOST) return u.pathname.startsWith(`/ebank/web/${BANK_NO}/`) ? 'netbank' : 'other';
  if (h === PUBLIC_HOST || h === `www.${PUBLIC_HOST}`) return u.pathname.startsWith('/logget-ut') ? 'logged-out' : 'public';
  return 'other';
}

// What the login wait sees.
export type LoginState = {
  stage: Stage;
  sessionReady: boolean;       // POST era/login answered 200 since the login started
  cancelled: boolean;          // BankID's #authenticationdevicechallengecancelledpage
  error: boolean;              // BankID's #errorpage
  sawBankId: boolean;
  idpSinceBankIdMs: number | null; // on the IdP this long after BankID was left
};
export const IDP_STUCK_MS = 30_000;

/** One look during the wait for the BankID app: done, a clear failure, or keep waiting. */
export function loginStep(s: LoginState): 'ok' | 'declined' | 'bankid-error' | 'cancelled' | 'idp-stuck' | 'wait' {
  if (s.stage === 'netbank' && s.sessionReady) return 'ok';
  if (s.stage === 'bankid' && s.cancelled) return 'declined';
  if (s.stage === 'bankid' && s.error) return 'bankid-error';
  if (s.sawBankId && (s.stage === 'public' || s.stage === 'logged-out')) return 'cancelled';
  if (s.sawBankId && s.stage === 'idp' && s.idpSinceBankIdMs !== null && s.idpSinceBankIdMs >= IDP_STUCK_MS) return 'idp-stuck';
  return 'wait';
}

// --- the API --------------------------------------------------------------------------

/** A session token as the bank sends it (printable, no spaces); else null. Never logged. */
export function cleanToken(v: unknown): string | null {
  return str(v) && /^[\x21-\x7e]{8,4096}$/.test(v) ? v : null;
}

/** X-EVRY-CLIENT-REQUESTID: 8 random digits, as the netbank sends. */
export function requestId(rand: () => number = Math.random): string {
  let s = '';
  for (let i = 0; i < 8; i++) s += String(Math.floor(rand() * 10) % 10);
  return s;
}

/** The headers of one netbank API call (§2). */
export function apiHeaders(token: string, withBody: boolean, id: string = requestId()): Record<string, string> {
  const h: Record<string, string> = {
    Accept: 'application/json, text/plain, */*',
    'X-EVRY-CLIENT-ACCESSTOKEN': token,
    'X-EVRY-CLIENT-CLIENTNAME': CLIENT_NAME,
    'X-EVRY-CLIENT-REQUESTID': id,
  };
  if (withBody) h['Content-Type'] = 'application/json';
  return h;
}

// restSignature: the X-EVRY-REST-SIGNATURE header of a "needs signing" answer (§6.1 row 4; memory only, never logged).
export type Answer = { status: number; type: string; contentType: string; body: unknown; token: string | null; restSignature?: string | null };

/** What an in-page API answer (redirect: 'manual') says about the session:
 * 2xx = logged in (an HTML 200 = a login page: out); a redirect, 401 or 403
 * = logged out, except the "needs signing" 401 (code TSG-0001, §6.1);
 * anything else unknown. The answer to a dead session was not seen (§2):
 * 401/403 is a guess. */
export function sessionVerdict(a: Pick<Answer, 'status' | 'type' | 'contentType' | 'body'>): 'in' | 'out' | 'unknown' {
  if (a.type === 'opaqueredirect' || (a.status >= 300 && a.status < 400)) return 'out';
  if (a.status === 401 && isObj(a.body) && a.body.code === 'TSG-0001') return 'unknown';
  if (a.status === 401 || a.status === 403) return 'out';
  if (a.status >= 200 && a.status < 300) return /html/i.test(a.contentType) ? 'out' : 'in';
  return 'unknown';
}

// --- hypermedia hrefs (relative to /secesb/rest/era) -----------------------------------

const ENC = '[A-Za-z0-9!=_-]{1,400}';
const SEARCH_HREF_RE = new RegExp(`^/accounts/${ENC}/transactions/search$`);
const DETAILS_HREF_RE = new RegExp(`^/accounts/${ENC}/transactions/${ENC}/details$`);
const INVOICE_HREF_RE = new RegExp(`^/ebills/${ENC}/invoice$`);
const href = (links: unknown, name: string): string | null => {
  const l = isObj(links) ? links[name] : undefined;
  return isObj(l) && str(l.href) ? l.href : null;
};
/** A link's href, when it has the expected shape, as a path below /secesb/rest/ ("era/..."). */
const eraPath = (h: string | null, re: RegExp): string | null => (h !== null && re.test(h) ? `era${h}` : null);

// --- accounts --------------------------------------------------------------------------

/** GET era/v3/accounts {list[]} -> every account the bank reports, as the
 * bank lists it (number = the bban as 1234.56.78901, the bank's name, the
 * booked balance, else the available one, and currency; accounts.ts
 * mergeAccounts adds the config), plus accountKeyOf(bban) -> its
 * transactions search path for this session (links.transactionsSearch). */
export function toAccounts(answer: unknown): { accounts: BankAccount[]; search: Map<string, string> } {
  const list = isObj(answer) ? answer.list : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected account list from the bank.');
  const accounts: BankAccount[] = [];
  const search = new Map<string, string>();
  for (const a of list) {
    if (!isObj(a)) continue;
    const bban = str(a.bban) ? digits(a.bban) : str(a.id) ? digits(a.id) : '';
    if (!/^\d{11}$/.test(bban) || accounts.some((x) => accountKeyOf(x.number) === accountKeyOf(bban))) continue;
    const bal = isObj(a.accountBalance) ? a.accountBalance : {};
    const props = isObj(a.properties) ? a.properties : {};
    const balance = num(bal.accountingBalance) ?? num(bal.availableBalance);
    const name = optStr(a.displayName) ?? (isObj(a.accountName) ? optStr(a.accountName.accountProductName) : null) ?? formatBban(bban);
    accounts.push({
      number: formatBban(bban), name,
      ...(balance !== null ? { balance } : {}),
      currency: optStr(props.currencyCode) ?? optStr(bal.originalCurrencyCode) ?? 'NOK',
    });
    const p = eraPath(href(a.links, 'transactionsSearch'), SEARCH_HREF_RE);
    if (p !== null) search.set(accountKeyOf(bban), p);
  }
  return { accounts, search };
}

// --- transactions ----------------------------------------------------------------------

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The search body: the period, the page size, and the next page's token. */
export function searchBody(from: string, to: string, pageToken: string | null): Record<string, unknown> {
  return { fromDate: from, toDate: to, pageSize: PAGE_SIZE, ...(pageToken !== null ? { pageToken } : {}) };
}

/** A transactions search answer -> its rows and next.nextPageToken (null: the last page). */
export function searchPage(answer: unknown): { rows: Record<string, unknown>[]; next: string | null } {
  const list = isObj(answer) ? answer.list : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected transaction list from the bank.');
  const next = isObj(answer) && isObj(answer.next) ? optStr(answer.next.nextPageToken) : null;
  return { rows: list.filter(isObj), next };
}

// One list row, mapped, with what the details call needs (in memory only).
export type Row = { t: Transaction; detailsPath: string | null; rowId: string | null };

const executed = (r: Record<string, unknown>): { value: number; currency: string | null } | null => {
  const a = isObj(r.amounts) ? r.amounts : {};
  const e = isObj(a.executedAmount) ? a.executedAmount : null;
  const v = e ? num(e.value) : null;
  return e && v !== null ? { value: v, currency: optStr(e.currency) } : null;
};

/** The list-only key of a row (before the running number): `pending-` for a
 * reserved row, else `row-`, plus a hash of (bban, transactionDate,
 * sequenceNumber, executedAmount, displayText, purpose), the fields that
 * were identical across sessions (§4). */
export function listKeyBase(bban: string, r: Record<string, unknown>): string {
  const ex = executed(r);
  const parts = [digits(bban), str(r.transactionDate) ? r.transactionDate : '', str(r.sequenceNumber) || typeof r.sequenceNumber === 'number' ? String(r.sequenceNumber) : '',
    ex ? String(ex.value) : '', str(r.displayText) ? r.displayText : '', str(r.purpose) ? r.purpose : ''];
  const h = createHash('sha256').update(JSON.stringify(parts)).digest('hex').substring(0, 20);
  return `${r.status === 'reserved' ? 'pending' : 'row'}-${h}`;
}

/** Ids made unique within one fetch: the second copy of an id gets `-2`, the third `-3`, ... */
export function numbered(bases: string[]): string[] {
  const seen = new Map<string, number>();
  return bases.map((b) => {
    const n = (seen.get(b) ?? 0) + 1;
    seen.set(b, n);
    return n === 1 ? b : `${b}-${n}`;
  });
}

const firstText = (...vs: unknown[]): string => (vs.map(optStr).find((v): v is string => v !== null) ?? '');
const party = (v: unknown): string | null => (isObj(v) ? optStr(v.name) : null);

/** Search rows (in the bank's order, all pages) -> Rows: id = listKey (the
 * details may replace it with the archive reference), date =
 * transactionDate, amount = executedAmount.value (signed), text =
 * displayText (else purpose, else the other party's name), reservation for
 * status "reserved". raw = the row without `id` and `links` (per-session
 * values, and links.payments encodes the account and a date). */
export function toRows(rows: Record<string, unknown>[], account: string, bban: string): Row[] {
  const keys = numbered(rows.map((r) => listKeyBase(bban, r)));
  return rows.map((r, i): Row => {
    const ex = executed(r);
    if (!str(r.transactionDate) || !DAY_RE.test(r.transactionDate) || ex === null) throw new Error('Unexpected transaction list from the bank.');
    const { id: rowId, links, ...raw } = r;
    const t: Transaction = {
      id: keys[i], listKey: keys[i], account, date: r.transactionDate, amount: ex.value, currency: ex.currency ?? 'NOK',
      text: firstText(r.displayText, r.purpose, party(r.creditor), party(r.debitor)),
      raw, sourceFile: '',
      ...(r.status === 'reserved' ? { reservation: true } : {}),
    };
    return { t, detailsPath: eraPath(href(links, 'details'), DETAILS_HREF_RE), rowId: str(rowId) ? rowId : null };
  });
}

// The fields of `detail` that `list` lacks (nested objects: their missing
// fields), so nothing of the list row is replaced. `id` and `links` are
// never taken (per-session values).
function extraFields(list: Record<string, unknown>, detail: Record<string, unknown>, top: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail)) {
    if (top && (k === 'id' || k === 'links')) continue;
    if (!(k in list)) out[k] = v;
    else if (isObj(v) && isObj(list[k])) {
      const sub = extraFields(list[k] as Record<string, unknown>, v, false);
      if (Object.keys(sub).length > 0) out[k] = sub;
    }
  }
  return out;
}

/** The details answer of a row (its `id` must be the row's) -> the fields only
 * the details have (bookingDate, valueDate, executionTime, reference,
 * addresses, remittanceInformation, product, ...), or null. */
export function detailExtras(row: Row, answer: unknown): Record<string, unknown> | null {
  if (!isObj(answer) || row.rowId === null || answer.id !== row.rowId) return null;
  return extraFields(isObj(row.t.raw) ? row.t.raw : {}, answer, true);
}

const ARCHIVE_RE = /^[A-Za-z0-9-]{1,40}$/;
/** The stable id from details: `arch-<reference.archive>`, else null. */
export function archiveId(details: Record<string, unknown>): string | null {
  const ref = isObj(details.reference) ? details.reference : null;
  const a = ref ? ref.archive : undefined;
  const s = typeof a === 'number' && Number.isSafeInteger(a) ? String(a) : a;
  return str(s) && ARCHIVE_RE.test(s) ? `arch-${s}` : null;
}

/** The row with raw.details set and, when they carry the archive reference,
 * that id and archiveReference. */
export function withDetails(t: Transaction, details: Record<string, unknown>): Transaction {
  const { detailsMissing: _drop, ...rest } = t;
  const id = archiveId(details);
  return {
    ...rest, ...(id !== null ? { id, archiveReference: id.substring('arch-'.length) } : {}),
    raw: { ...(isObj(t.raw) ? t.raw : {}), details },
  };
}

/** Saved rows (newest file first) -> listKey -> raw.details (the first
 * found); rows saved without details (or detailsMissing) are skipped. A
 * row saved without listKey is found by its id when that is a list key. */
export function savedDetails(rows: unknown[]): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const r of rows) {
    if (!isObj(r) || r.detailsMissing === true) continue;
    const key = str(r.listKey) ? r.listKey : str(r.id) && /^(pending|row)-/.test(r.id) ? r.id : null;
    const d = isObj(r.raw) ? r.raw.details : undefined;
    if (key !== null && !out.has(key) && isObj(d)) out.set(key, d);
  }
  return out;
}

/** Final ids unique within the fetch (two rows with the same archive
 * reference: the second gets `-2`). */
export function uniqueIds(rows: Transaction[]): Transaction[] {
  const ids = numbered(rows.map((t) => t.id));
  return rows.map((t, i) => (ids[i] === t.id ? t : { ...t, id: ids[i] }));
}

/** Rows inside [from, to] by date. */
export function inPeriod(rows: Row[], from: string, to: string): Row[] {
  return rows.filter((r) => r.t.date >= from && r.t.date <= to);
}

// --- eFaktura --------------------------------------------------------------------------

const DATE_RE = /^(\d{4}-\d{2}-\d{2})(?:$|T)/;
const idOf = (v: unknown): string => (str(v) ? v : typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : '');

/** POST era/ebills/search {eBills[]} -> EFaktura (eInvoiceId = the stable
 * numeric `id`; sender issuerName, no org no; amount; NOK; dueDate; KID =
 * remittanceInformationStructured; creditAccount = creditAccount.bban;
 * status eBillStatus), the unpaid ones (isUnpaidStatus). raw without
 * ebillId and links (per session). */
export function toEFakturas(answer: unknown): EFaktura[] {
  const list = isObj(answer) ? answer.eBills : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected eFaktura list from the bank.');
  return list.map((item): EFaktura => {
    if (!isObj(item)) throw new Error('Unexpected eFaktura list from the bank.');
    const { ebillId: _e, links: _l, ...raw } = item;
    const due = str(item.dueDate) ? DATE_RE.exec(item.dueDate) : null;
    const credit = isObj(item.creditAccount) ? optStr(item.creditAccount.bban) : null;
    return {
      eInvoiceId: idOf(item.id),
      sender: { name: optStr(item.issuerName) ?? '', orgNo: null },
      amount: num(item.amount),
      currency: optStr(item.currency) ?? 'NOK',
      dueDate: due ? due[1] : null,
      kid: optStr(item.remittanceInformationStructured),
      creditAccount: credit,
      status: optStr(item.eBillStatus),
      documentType: optStr(item.documentType),
      raw,
    };
  }).filter((e) => isUnpaidStatus(e.status));
}

/** The same answer -> the invoice path ("era/ebills/{ebillId}/invoice", this
 * session only) of the eBill whose stable `id` is eInvoiceId, or null. */
export function invoicePathOf(answer: unknown, eInvoiceId: string): string | null {
  const list = isObj(answer) ? answer.eBills : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected eFaktura list from the bank.');
  const item = list.find((x) => isObj(x) && idOf(x.id) === eInvoiceId);
  return isObj(item) ? eraPath(href(item.links, 'invoice'), INVOICE_HREF_RE) : null;
}

/** The uritoken body for one GET of that path. */
export const uriTokenBody = (path: string): Record<string, unknown> => ({ operation: 'GET', uris: [path] });

const ONE_TIME_RE = new RegExp(`^/secesb/rest/era/ebills/${ENC}/invoice$`);
/** POST esb/v1/uritoken {uris[0]} -> the one-time netbank URL (https on the
 * bank host, /secesb/rest/era/ebills/{id}/invoice?...uritoken=...). The
 * answer's path may be relative to /secesb/rest/ or absolute (not seen:
 * both taken). Errors never carry the URL (it holds a token). */
export function oneTimeUrl(answer: unknown): string {
  const uris = isObj(answer) ? answer.uris : undefined;
  const raw = Array.isArray(uris) ? uris[0] : undefined;
  if (!str(raw) || raw === '') throw new Error('The bank did not hand over an invoice address.');
  const full = /^https:\/\//i.test(raw) ? raw : raw.startsWith('/secesb/rest/') ? `${BASE}${raw}` : `${BASE}${REST}${raw.replace(/^\/+/, '')}`;
  const u = parse(full);
  if (!u || u.protocol !== 'https:' || u.hostname !== HOST || u.username !== '' || u.password !== '' || !ONE_TIME_RE.test(u.pathname)) {
    throw new Error('The bank handed over an unexpected invoice address.');
  }
  return u.href;
}

/** The 303's Location (the hotel URL, with its own token): https, no user
 * info, not an IP, not a bank host. Errors never carry the URL. */
export function hotelLocation(location: unknown): string {
  if (!str(location) || location === '') throw new Error('The bank did not hand over an invoice address.');
  const u = parse(location);
  if (!u) throw new Error('The bank handed over an unexpected invoice address.');
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  const ip = host.startsWith('[') || /^[\d.]+$/.test(host);
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || host === '' || ip || isBankHost(`https://${host}/`)) {
    throw new Error('The bank handed over an unexpected invoice address.');
  }
  return u.href;
}

/** The one-time URL's answer in the new tab: same host and path (the query holds the token). */
export function isOneTimeAnswer(url: string, oneTime: string): boolean {
  const a = parse(url);
  const b = parse(oneTime);
  return !!a && !!b && a.hostname === b.hostname && a.pathname === b.pathname;
}

// --- the session -------------------------------------------------------------------------

export const IDLE_LOGOUT_MS = 900_000;   // maxIdleLengthSeconds
export const MAX_SESSION_MS = 3_600_000; // maxSessionLengthSeconds

/** The bank's idle logout (last answered call + 900 s), never past its hard limit (login + 3600 s). */
export function expiresAt(lastActivity: number, loginAt: number | null): number {
  const idle = lastActivity + IDLE_LOGOUT_MS;
  return loginAt === null ? idle : Math.min(idle, loginAt + MAX_SESSION_MS);
}

// --- payments (§6) ------------------------------------------------------------------------
//
// A manual payment (§6.1, seen with a message): POST era/payments
// registers it (status pending_approval); PUT era/v3/payments/approve
// {payments: [<enc id from its self link>]} answers 401 TSG-0001 with the
// X-EVRY-REST-SIGNATURE header; POST era/transsign {signMethod: "sca",
// redirectUrl: sign.html, signature} gives the IdP's signUrl (an iframe in
// the netbank page); the IdP's initialization answer carries dynlink (what
// BankID is asked to sign); BankID's notification-iframe answer the code
// word; the IdP ends on sign.html?code=...; the same PUT again with
// X-EVRY-CLIENT-SIGNATURE (transsign's signature) and the headerParams
// (X-EVRY-IDP-CODE: the code) approves it (200, statusResult errorCode "0").
// eFaktura approval (§6.4) is from the JS only (not seen).

export const PAYMENTS_PATH = 'era/payments';
export const ALLOW_DUPLICATE_QUERY = '?allow_identical_payment=true'; // the netbank's resend after PAY-0021 (JS)
export const APPROVE_PATH = 'era/v3/payments/approve';
export const TRANSSIGN_PATH = 'era/transsign';
export const SIGN_REDIRECT_URL = `${BASE}/ebank/web/${BANK_NO}/sign.html`;
export const DUPLICATE_CODE = 'PAY-0021';
export const SIGNATURE_CODE = 'TSG-0001';
/** Payment statuses that mean the bank took the signed payment (§6.1: processing; a due one waits as pending_payment). */
export const DONE_STATUSES = ['processing', 'pending_payment'];
export const REGISTERED_STATUS = 'pending_approval';
const APPROVE_OK_CODES = ['0', '6592']; // the netbank's own success codes (JS)

const PAYMENT_HREF_RE = new RegExp(`^/payments/${ENC}$`);
const EBILL_HREF_RE = new RegExp(`^/ebills/${ENC}$`);
const ACCOUNT_RE = /^\d{11}$/;
const oneLine = (v: string | null | undefined): string => (v ?? '').replace(/[\s   ]+/g, ' ').trim();
const dayText = (iso: string): string => (DAY_RE.test(iso) ? `${iso.substring(8, 10)}.${iso.substring(5, 7)}.${iso.substring(0, 4)}` : '');

/** NOK amount -> the øre, or null (not a positive amount in whole øre). */
function ore(amount: unknown): number | null {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return null;
  const o = Math.round(amount * 100);
  return Math.abs(amount * 100 - o) < 1e-6 ? o : null;
}
/** A bank amount (number, or a dot-decimal string with at most 2 decimals, as in dynlink) -> øre, or null. */
export function bankOre(v: unknown): number | null {
  if (typeof v === 'number') return ore(v);
  if (!str(v) || !/^\d{1,12}(\.\d{1,2})?$/.test(v)) return null;
  const [w, d = ''] = v.split('.');
  const o = Number(w) * 100 + Number(d.padEnd(2, '0'));
  return Number.isSafeInteger(o) && o > 0 ? o : null;
}
/** øre -> "1234.50" (the amount as the netbank's form sends it: a string, dot, two decimals; §6.1: the length matches). */
export function amountValue(o: number): string {
  return `${Math.floor(o / 100)}.${String(o % 100).padStart(2, '0')}`;
}
/** The Oslo day of a bank date: its _iso8601 (local midnight with a +01/+02 offset), else the epoch seconds. */
export function osloDayOf(iso: unknown, epochSeconds: unknown): string | null {
  if (str(iso)) {
    const m = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(\+0[12]:?00)$/.exec(iso);
    if (m) return m[1];
  }
  if (typeof epochSeconds === 'number' && Number.isFinite(epochSeconds)) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(epochSeconds * 1000));
  }
  return null;
}
/** The end of an Oslo day in epoch ms (the netbank's eBill approval sends dueDate as dayjs endOf("day").valueOf(), JS). */
export function endOfOsloDay(day: string): number | null {
  if (!DAY_RE.test(day)) return null;
  const [y, m, d] = day.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, 23, 59, 59, 999);
  const name = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Oslo', timeZoneName: 'shortOffset' }).formatToParts(new Date(guess - 2 * 3_600_000))
    .find((p) => p.type === 'timeZoneName')?.value ?? '';
  const off = /^GMT([+-]\d{1,2})$/.exec(name);
  return off ? guess - Number(off[1]) * 3_600_000 : null;
}

/** POST era/payments body for one manual payment, as the netbank's
 * toNewPaymentRequest builds it (§6.1; key order kept): dueDate, debitor's
 * account, creditor {message (a message payment), account}, the amount,
 * invoice {cid} (a KID payment: no creditor message), domain, paymentType.
 * No creditor name (the seen payment had none). Throws on a bad item. */
export function manualPaymentBody(item: { fromAccount: string; toAccount: string; amount: number; currency: string; kid: string | null; message?: string; paymentDate: string }): Record<string, unknown> {
  const from = digits(item.fromAccount);
  const to = digits(item.toAccount);
  const o = ore(item.amount);
  const kid = item.kid === null ? null : item.kid.trim();
  const msg = item.message === undefined ? null : oneLine(item.message);
  if (!ACCOUNT_RE.test(from) || !ACCOUNT_RE.test(to) || o === null || item.currency !== 'NOK' || !DAY_RE.test(item.paymentDate)) throw new Error('Bad payment.');
  if ((kid === null) === (msg === null) || (kid !== null && !/^\d{2,25}$/.test(kid)) || msg === '') throw new Error('Bad payment: a KID or a message.');
  return {
    dueDate: item.paymentDate,
    debitor: { account: { number: from } },
    creditor: { ...(msg !== null ? { message: msg } : {}), account: { number: to } },
    amounts: { instructed: { value: amountValue(o), currency: 'NOK' } },
    ...(kid !== null ? { invoice: { cid: kid } } : {}),
    domain: 'domestic',
    paymentType: 'payment',
  };
}

/** The bank's error code of an answer (body.code), or null. */
export function errorCode(a: Pick<Answer, 'body'>): string | null {
  return isObj(a.body) && str(a.body.code) ? a.body.code : null;
}
/** The duplicate warning when registering (4xx with code PAY-0021, JS). */
export const isDuplicateAnswer = (a: Pick<Answer, 'status' | 'body'>): boolean => a.status >= 400 && a.status < 500 && errorCode(a) === DUPLICATE_CODE;
/** The netbank's "needs signing" answer (§6.1 row 4): 401, system ERA, code TSG-0001. */
export const needsSigning = (a: Pick<Answer, 'status' | 'body'>): boolean => a.status === 401 && isObj(a.body) && a.body.system === 'ERA' && errorCode(a) === SIGNATURE_CODE;

// One payment as the bank holds it (POST era/payments' answer, GET its self link).
export type BankPayment = {
  id: string;              // the stable 11-digit payment id
  selfPath: string;        // era/payments/{enc} (this session)
  encId: string;           // {enc}: what PUT v3/payments/approve takes
  status: string | null;   // status.major
  from: string | null; to: string | null; amountOre: number | null; currency: string | null;
  date: string | null;     // the due date (Oslo day)
  kid: string | null;      // '?' when the bank holds several
  message: string | null;
  reference: string | null; // paymentReference (dynlink.structuredText.reference)
  approvers: number;
  domain: string | null; paymentType: string | null;
};
const kidOf = (p: Record<string, unknown>): string | null => {
  const inv = isObj(p.invoice) ? optStr(p.invoice.cid) : null;
  const cr = isObj(p.creditor) && Array.isArray(p.creditor.invoices) ? p.creditor.invoices.filter(isObj).map((x) => optStr(x.cid)).filter((x): x is string => x !== null) : [];
  const all = [...new Set([...(inv !== null ? [inv] : []), ...cr])];
  return all.length === 1 ? all[0] : all.length === 0 ? null : '?';
};
/** A payment answer -> BankPayment, or null (not a payment with a usable self link). */
export function toBankPayment(answer: unknown): BankPayment | null {
  if (!isObj(answer)) return null;
  const id = idOf(answer.id);
  // A search row (§6.5) has paymentId (the enc id) and debtor instead of debitor.
  const self = eraPath(href(answer.links, 'self'), PAYMENT_HREF_RE)
    ?? (str(answer.paymentId) && PAYMENT_HREF_RE.test(`/payments/${answer.paymentId}`) ? `era/payments/${answer.paymentId}` : null);
  if (!/^\d{11}$/.test(id) || self === null) return null;
  const acct = (v: unknown): string | null => (isObj(v) && isObj(v.account) && str(v.account.number) && ACCOUNT_RE.test(digits(v.account.number)) ? digits(v.account.number) : null);
  const am = isObj(answer.amounts) && isObj(answer.amounts.instructed) ? answer.amounts.instructed : {};
  return {
    id, selfPath: self, encId: self.substring('era/payments/'.length),
    status: isObj(answer.status) ? optStr(answer.status.major) : null,
    from: acct(answer.debitor ?? answer.debtor), to: acct(answer.creditor),
    amountOre: bankOre(am.value), currency: optStr(am.currency),
    date: osloDayOf(answer.dueDate_iso8601, answer.dueDate),
    kid: kidOf(answer),
    message: isObj(answer.creditor) ? optStr(answer.creditor.message) : null,
    reference: str(answer.paymentReference) && /^\d{1,20}$/.test(answer.paymentReference) ? answer.paymentReference : null,
    approvers: Array.isArray(answer.approvers) ? answer.approvers.length : 0,
    domain: optStr(answer.domain), paymentType: optStr(answer.paymentType),
  };
}
/** PUT era/v3/payments/approve body (§6.1, length matches): the payment's enc id. */
export const approveBody = (p: Pick<BankPayment, 'encId'>): Record<string, unknown> => ({ payments: [p.encId] });

/** The signing text of a line (payments.ts parseSigningText reads it back). */
export function lineText(l: SigningLine): string {
  return [`Fra konto: ${l.fromAccount}`, `Dato: ${l.date}`, `Beløp: ${l.amount}`, `Til konto: ${l.toAccount}`, `KID: ${l.kid}`,
    ...(l.message !== undefined ? [`Melding: ${l.message}`] : []), `Egen tekst: ${l.ownText}`, `Betalingstype: ${l.paymentType}`, ...l.extra].join('\n');
}
const amountLine = (o: number | null, currency: string | null): string => (o === null ? '' : `${oreText(o)} ${currency === 'NOK' ? 'NOK' : oneLine(currency) || '?'}`);

/** A registered manual payment as the bank holds it -> one signing line
 * (the job compares it exactly with the payment). fromOk: the bank lists the
 * pay-from account as one it may pay from. Anything off a plain domestic
 * payment waiting for approval is an extra line (a mismatch). */
export function registeredLine(p: BankPayment, fromOk: boolean): SigningLine {
  const extra: string[] = [];
  if (p.status !== REGISTERED_STATUS) extra.push(`Status: ${oneLine(p.status) || 'none'}`);
  if (p.domain !== 'domestic' || p.paymentType !== 'payment') extra.push(`Type: ${oneLine(p.domain) || 'none'} ${oneLine(p.paymentType) || 'none'}`);
  if (p.kid === '?') extra.push('KID: several');
  return {
    fromAccount: fromOk && p.from !== null ? formatBban(p.from) : '',
    date: p.date === null ? '' : dayText(p.date),
    amount: amountLine(p.amountOre, p.currency),
    toAccount: p.to === null ? '' : formatBban(p.to),
    kid: p.kid === null || p.kid === '?' ? '' : oneLine(p.kid),
    ...(p.message !== null ? { message: oneLine(p.message) } : {}),
    ownText: '',
    paymentType: 'domestic payment',
    extra,
  };
}

const accountRow = (answer: unknown, account: string): Record<string, unknown> | null => {
  const list = isObj(answer) ? answer.list : undefined;
  if (!Array.isArray(list)) return null;
  const want = digits(account);
  const a = list.find((x) => isObj(x) && digits(str(x.bban) ? x.bban : str(x.id) ? x.id : '') === want);
  return isObj(a) ? a : null;
};
/** GET era/v3/accounts -> whether the bank lists this account as one it may pay from (rights.paymentFrom true, not closed). */
export function canPayFrom(answer: unknown, account: string): boolean {
  const a = accountRow(answer, account);
  return a !== null && isObj(a.rights) && a.rights.paymentFrom === true && !(isObj(a.properties) && a.properties.accountClosed === true);
}
/** The same answer -> the account's `id` (what the netbank's eBill approval sends as fromAccount, JS), or null. */
export function accountIdOf(answer: unknown, account: string): string | null {
  const a = accountRow(answer, account);
  const id = a !== null ? idOf(a.id) : '';
  return /^\d{11}$/.test(id) ? id : null;
}

/** PUT v3/payments/approve's 200 (§6.1 row 11) for this payment: ok when
 * its statusResult entry (resourceId = the stable id) has a success code
 * and is not rejected; else 'error'. */
export function approveOutcome(answer: unknown, paymentId: string): 'ok' | 'error' {
  const sr = isObj(answer) && isObj(answer.statusResult) && Array.isArray(answer.statusResult.payments) ? answer.statusResult.payments : [];
  const mine = sr.filter((x) => isObj(x) && idOf(x.resourceId) === paymentId) as Record<string, unknown>[];
  if (mine.length !== 1) return 'error';
  return APPROVE_OK_CODES.includes(idOf(mine[0].errorCode)) && mine[0].status !== 'rejected' ? 'ok' : 'error';
}

/** A payment's outcome for the job (payments.ts receiptOutcome): COMPLETED
 * (isSuccess) only when the bank shows it taken (DONE_STATUSES) and signed
 * (an approver listed, or our own signed approve answered ok); else the
 * bank's status in capitals (REJECTED -> failed; PENDING_APPROVAL and
 * anything else -> unknown). Values as the bank holds them (matchReceipt
 * compares them exactly with the payment). */
export function paymentReceiptItem(eInvoiceId: string, p: BankPayment, approvedHere: boolean): ReceiptItem {
  const done = p.status !== null && DONE_STATUSES.includes(p.status) && (approvedHere || p.approvers > 0);
  return {
    isSuccess: done,
    status: done ? 'COMPLETED' : p.status === null ? null : p.status.toUpperCase(),
    toAccount: p.to, kid: p.kid === '?' ? null : p.kid,
    amount: p.amountOre === null || p.currency !== 'NOK' ? null : p.amountOre / 100,
    paymentDate: p.date, fromAccount: p.from, eInvoiceId, message: p.message,
  };
}

// --- eFaktura approval (§6.4, from the JS: NOT seen) --------------------------------------

export type BankBill = {
  eInvoiceId: string; selfPath: string | null; paymentPath: string | null; status: string | null;
  amountOre: number | null; currency: string; dueDate: string | null; kid: string | null; toAccount: string | null;
  issuer: string | null; documentType: string | null;
};
/** An eBills search answer -> the eBill whose stable id is eInvoiceId (self = era/ebills/{ebillId} with PUT; links.payment once approved), or null. */
export function billOf(answer: unknown, eInvoiceId: string): BankBill | null {
  const list = isObj(answer) ? answer.eBills : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected eFaktura list from the bank.');
  const found = list.filter((x) => isObj(x) && idOf(x.id) === eInvoiceId) as Record<string, unknown>[];
  if (found.length !== 1) return null;
  const b = found[0];
  const self = isObj(b.links) && isObj(b.links.self) && Array.isArray(b.links.self.verbs) && b.links.self.verbs.includes('PUT')
    ? eraPath(href(b.links, 'self'), EBILL_HREF_RE) : null;
  const pay = href(b.links, 'payment');
  const due = str(b.dueDate) ? DATE_RE.exec(b.dueDate) : null;
  const credit = isObj(b.creditAccount) && str(b.creditAccount.bban) && ACCOUNT_RE.test(digits(b.creditAccount.bban)) ? digits(b.creditAccount.bban) : null;
  return {
    eInvoiceId, selfPath: self, paymentPath: eraPath(pay, PAYMENT_HREF_RE), status: optStr(b.eBillStatus),
    amountOre: bankOre(b.amount), currency: optStr(b.currency) ?? 'NOK', dueDate: due ? due[1] : null,
    kid: optStr(b.remittanceInformationStructured), toAccount: credit, issuer: optStr(b.issuerName), documentType: optStr(b.documentType),
  };
}
/** The eBill as one signing line for approving it from `fromAccount` on
 * the item's payment date (the netbank's form: the due date, today when
 * overdue). Not new, or no PUT link: an extra line (a mismatch). */
export function billLine(item: { fromAccount: string; paymentDate: string }, b: BankBill, fromOk: boolean, payDate: string | null): SigningLine {
  const extra: string[] = [];
  if (b.status !== 'new') extra.push(`Status: ${oneLine(b.status) || 'none'}`);
  if (b.selfPath === null) extra.push('Endre: not offered');
  return {
    fromAccount: fromOk ? formatBban(item.fromAccount) : '',
    date: payDate === null ? '' : dayText(payDate),
    amount: amountLine(b.amountOre, b.currency),
    toAccount: b.toAccount === null ? '' : formatBban(b.toAccount),
    kid: oneLine(b.kid),
    ownText: oneLine(b.issuer),
    paymentType: oneLine(b.documentType),
    extra,
  };
}
/** The first PUT's 2xx as an approval without signing: only the bank's own
 * answer for this eBill (its stable id) reading approved (the JS takes the
 * answer as the updated eBill). Anything else: the outcome is unknown. */
export function billApproved(answer: unknown, eInvoiceId: string): boolean {
  return isObj(answer) && idOf(answer.id) === eInvoiceId && (answer.eBillStatus === 'approved' || answer.status === 'approved');
}
/** PUT era/ebills/{ebillId} body (the netbank's approveEBill, JS): status
 * approved, the amount, dueDate = end of the payment day (epoch ms), the
 * account's id, no receipt. */
export function billApprovalBody(item: { amount: number; paymentDate: string }, accountId: string): Record<string, unknown> {
  const due = endOfOsloDay(item.paymentDate);
  if (ore(item.amount) === null || due === null || !/^\d{11}$/.test(accountId)) throw new Error('Bad payment.');
  return { status: 'approved', amount: item.amount, dueDate: due, fromAccount: accountId, receipt: 'NONE' };
}
/** The eBill's outcome: COMPLETED when it reads approved/paid and either our
 * own approval call succeeded (values = the eBill's, the date and account
 * ours) or its payment (links.payment, read back) is taken and signed with
 * exactly the item's values; else the eBill's status in capitals (unknown). */
export function billReceiptItem(item: { eInvoiceId: string; fromAccount: string; paymentDate: string }, b: BankBill, approvedHere: boolean, payment: BankPayment | null): ReceiptItem {
  const approved = b.status === 'approved' || b.status === 'paid';
  if (approved && approvedHere) {
    return { isSuccess: true, status: 'COMPLETED', toAccount: b.toAccount, kid: b.kid, amount: b.amountOre === null || b.currency !== 'NOK' ? null : b.amountOre / 100,
      paymentDate: item.paymentDate, fromAccount: digits(item.fromAccount), eInvoiceId: item.eInvoiceId };
  }
  if (approved && payment !== null) {
    const r = paymentReceiptItem(item.eInvoiceId, payment, false);
    if (r.isSuccess) return r;
  }
  return { isSuccess: false, status: b.status === null ? null : b.status.toUpperCase(), toAccount: b.toAccount, kid: b.kid,
    amount: b.amountOre === null ? null : b.amountOre / 100, paymentDate: b.dueDate, fromAccount: null, eInvoiceId: item.eInvoiceId };
}

// --- the signing (§6.1 rows 5-11, §6.2, §6.3) ----------------------------------------------

export type Signing = { signUrl: string; signature: string; headerParams: [string, string][] };
const IDP_AUTH_PATH = `/secesb/rest/idp-sos-p1/realms/users-${BANK_NO}/protocol/openid-connect/auth`;
/** POST era/transsign {signMethod, redirectUrl, signature} (JS initiateSigning). */
export const transsignBody = (restSignature: string): Record<string, unknown> => ({ signMethod: 'sca', redirectUrl: SIGN_REDIRECT_URL, signature: restSignature });
/** transsign's answer -> the signing (web client only, signUrl on the
 * bank's IdP returning to our sign.html, printable signature, headerParams
 * header name -> sign.html param), or null. */
export function toSigning(answer: unknown): Signing | null {
  if (!isObj(answer) || answer.signMethod !== 'sca' || answer.signClient !== 'web') return null;
  const u = str(answer.signUrl) ? parse(answer.signUrl) : null;
  if (!u || u.protocol !== 'https:' || u.hostname !== IDP_HOST || u.username !== '' || u.password !== '' || u.pathname !== IDP_AUTH_PATH) return null;
  if (u.searchParams.get('redirect_uri') !== SIGN_REDIRECT_URL) return null;
  const signature = cleanToken(answer.signature);
  if (signature === null) return null;
  const hp = isObj(answer.headerParams) ? answer.headerParams : null;
  if (hp === null) return null;
  const headerParams: [string, string][] = [];
  for (const [h, p] of Object.entries(hp)) {
    if (!/^X-EVRY-[A-Z0-9-]{1,40}$/i.test(h) || !str(p) || !/^[a-z_]{1,40}$/i.test(p)) return null;
    headerParams.push([h, p]);
  }
  if (headerParams.length === 0) return null;
  return { signUrl: u.href, signature, headerParams };
}
/** The replayed approve's extra headers: X-EVRY-CLIENT-SIGNATURE plus each headerParam from sign.html's params, or null when one is missing. */
export function replayHeaders(s: Signing, params: URLSearchParams): Record<string, string> | null {
  const h: Record<string, string> = { 'X-EVRY-CLIENT-SIGNATURE': s.signature };
  for (const [name, param] of s.headerParams) {
    const v = params.get(param);
    if (v === null || !/^[\x21-\x7e]{1,4096}$/.test(v)) return null;
    h[name] = v;
  }
  return h;
}
/** Where the signing iframe ends (§6.1 row 10): our sign.html with a code or an error, or null. */
export function signReturn(url: string): URLSearchParams | null {
  const u = parse(url);
  if (!u || u.protocol !== 'https:' || u.hostname !== HOST || `${u.origin}${u.pathname}` !== SIGN_REDIRECT_URL) return null;
  return u.searchParams.has('code') || u.searchParams.has('error') ? u.searchParams : null;
}
const at = (url: string, host: string, path: string, method: string, want: string): boolean => {
  const u = parse(url);
  return !!u && u.protocol === 'https:' && u.hostname === host && u.pathname === path && method.toUpperCase() === want;
};
/** The IdP's initialization call (its answer carries dynlink). */
export const isInitialization = (url: string, method: string): boolean => at(url, IDP_HOST, '/secesb/rest/scs-sos-frontend/v1/public/auth-client/initialization', method, 'POST');
const AUTH_CLIENT = '/secesb/rest/scs-sos-frontend/v1/public/auth-client/';
/** Held during a signing until dynlink is checked: every IdP auth-client
 * call but initialization (no-bankid-substantial passes the national id on
 * to BankID, §6.1 row 8; the other methods' calls too), and every request to
 * BankID's hosts (*.bankid.no, TietoEvry's bankidp.evry.com). */
export function heldUntilChecked(url: string): boolean {
  const u = parse(url);
  if (!u) return false;
  if (stageOf(url) === 'bankid' || (u.protocol === 'https:' && (u.hostname.endsWith('.bankid.no') || u.hostname === 'bankid.no'))) return true;
  return u.protocol === 'https:' && u.hostname === IDP_HOST && u.pathname.startsWith(AUTH_CLIENT) && u.pathname !== `${AUTH_CLIENT}initialization`;
}
/** BankID's notification-iframe call (its answer carries the code word, §6.3). */
export const isNotification = (url: string, method: string): boolean => at(url, 'app.bankid.no', '/oidc/v1/notification-iframe', method, 'POST');
/** The code word in notification-iframe's answer (userChallenge.value), or null. */
export function notificationWord(answer: unknown): string | null {
  const c = isObj(answer) && isObj(answer.userChallenge) ? answer.userChallenge : null;
  return c !== null ? cleanCodeWord(c.value) : null;
}

export type Expected = { fromAccount: string; toAccount: string; amount: number; currency: string; paymentDate: string };
const TEXT_RE = /^Bekreft betaling til (\d{4} \d{2} \d{5}) \(([^()\n]{1,200})\) på (\d{1,3}(?: \d{3})*|\d+),(\d{2}) ([A-Z]{3})$/;
const PAYMENT_KEYS = ['amount', 'currencyCode', 'dueDate', 'fromAccount', 'toAccount', 'product'];
/** The IdP's initialization answer in the signing (§6.2) checked against
 * the one payment being signed: flow SIGNING, dynlink of type PAYMENT whose
 * structuredText is exactly one PAYMENT with paymentCount 1, this payment's
 * reference, one payment (amount, NOK, due date, from and to account,
 * product norwegian-domestic, no other fields) and the same total, and whose
 * text (what BankID shows) has the seen form with this to account and
 * amount. Any difference, or anything missing or unknown, is a problem. */
export function checkDynlink(answer: unknown, e: Expected, reference: string | null): { ok: boolean; problems: string[]; text: string } {
  const problems: string[] = [];
  const want = ore(e.amount);
  const from = digits(e.fromAccount);
  const to = digits(e.toAccount);
  if (want === null || e.currency !== 'NOK') problems.push('bad expected payment');
  const d = isObj(answer) && isObj(answer.dynlink) ? answer.dynlink : null;
  const text = d !== null && str(d.text) ? d.text : '';
  if (!isObj(answer) || answer.flow !== 'SIGNING') problems.push('not a signing');
  if (d === null) return { ok: false, problems: [...problems, 'no signing text'], text };
  if (d.type !== 'PAYMENT') problems.push('type');
  const st = Array.isArray(d.structuredText) ? d.structuredText : [];
  if (st.length !== 1 || !isObj(st[0])) {
    problems.push(`${st.length} structured texts`);
  } else {
    const s = st[0];
    if (s.type !== 'PAYMENT') problems.push('structured type');
    if (String(s.paymentCount) !== '1') problems.push('payment count');
    if (reference === null || idOf(s.reference) !== reference) problems.push('payment reference');
    const totals = Array.isArray(s.totalAmounts) ? s.totalAmounts : [];
    if (totals.length !== 1 || !isObj(totals[0]) || bankOre(totals[0].amount) !== want || totals[0].currencyCode !== 'NOK') problems.push('total amount');
    const ps = Array.isArray(s.payments) ? s.payments : [];
    if (ps.length !== 1 || !isObj(ps[0])) {
      problems.push(`${ps.length} payments`);
    } else {
      const p = ps[0];
      const other = Object.keys(p).filter((k) => !PAYMENT_KEYS.includes(k));
      if (other.length > 0) problems.push(`unknown fields (${other.join(', ')})`);
      if (bankOre(p.amount) !== want || p.currencyCode !== 'NOK') problems.push('amount');
      if (p.dueDate !== e.paymentDate) problems.push('date');
      const num = (v: unknown): string | null => (isObj(v) && (str(v.number) || typeof v.number === 'number') ? String(v.number) : null);
      if (num(p.fromAccount) !== from) problems.push('from account');
      if (num(p.toAccount) !== to) problems.push('to account');
      if (p.product !== 'norwegian-domestic') problems.push('product');
    }
  }
  const m = TEXT_RE.exec(text.replace(/[   ]/g, ' '));
  if (!m) problems.push('the text BankID shows has an unknown form');
  else {
    if (m[1].replace(/ /g, '') !== to) problems.push('to account in the text');
    if (want === null || Number(m[3].replace(/ /g, '')) * 100 + Number(m[4]) !== want || m[5] !== 'NOK') problems.push('amount in the text');
  }
  return { ok: problems.length === 0, problems, text };
}

// --- finding a payment again (another session; §6.5, the body from the JS: not seen) -------

export const PAYMENTS_SEARCH_PATH = 'era/v3/payments/search';
/** The eBills search for reading an approval's outcome: new and approved ones (the JS knows "approved"; not seen as a filter). */
export const EBILLS_RECEIPT_BODY = { ...EBILLS_SEARCH_BODY, eBillStatus: ['new', 'approved'] };
const addDay = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().substring(0, 10);
/** The payments search for one to account and payment day (up to 7 days later): the JS's field names. */
export function searchPaymentsBody(toAccount: string, day: string): Record<string, unknown> | null {
  if (!ACCOUNT_RE.test(toAccount) || !DAY_RE.test(day)) return null;
  return { pageSize: 100, creditAccount: { number: toAccount }, requestedExecutionDate: { fromDate: day, toDate: addDay(day, 7) } };
}
/** The search answer {payments[]} -> the payments (a row's self link, else its paymentId). */
export function searchedPayments(answer: unknown): BankPayment[] {
  const list = isObj(answer) ? answer.payments : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected payment list from the bank.');
  return list.map(toBankPayment).filter((p): p is BankPayment => p !== null);
}
/** A payment the bank holds is exactly this one (to, amount, from, KID or message, due date up to 7 days later). */
export function paymentMatches(p: BankPayment, it: { fromAccount: string; toAccount: string; amount: number; currency: string; kid: string | null; message?: string; paymentDate: string }): boolean {
  const ref = it.kid !== null ? p.kid === it.kid && p.message === null : p.kid === null && it.message !== undefined && oneLine(p.message) === oneLine(it.message);
  return p.to === digits(it.toAccount) && p.from === digits(it.fromAccount) && p.amountOre !== null && p.amountOre === ore(it.amount)
    && p.currency === 'NOK' && it.currency === 'NOK' && ref
    && p.date !== null && p.date >= it.paymentDate && p.date <= addDay(it.paymentDate, 7);
}
