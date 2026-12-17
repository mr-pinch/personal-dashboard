// Storebrand's SDC NEoS API: pure mapping and request-template helpers
// (unit-tested, no Playwright). The page-driving implementation uses them.
import { accountKeyOf, configFor, mergeAccounts } from '../accounts.ts';
import type { BankAccount } from '../accounts.ts';
import type { ConfigAccount } from '../config.ts';
import { EINVOICE_ID_RE, isUnpaidStatus } from '../invoices.ts';
import { osloToday, parseDateText, toOre } from '../payments.ts';
import type { Account, EFaktura, PaymentItem, ReceiptItem, Transaction } from '../types.ts';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';

/** A number, {amount: number | AmountType, ...} or AmountType {integerValue, decimalValue, noOfDecimals} -> number. */
export function sdcAmount(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (isObj(v)) {
    if ('amount' in v) return sdcAmount(v.amount);
    if (typeof v.decimalValue === 'number' && Number.isFinite(v.decimalValue)) return v.decimalValue;
    if (typeof v.integerValue === 'number' && typeof v.noOfDecimals === 'number') {
      const n = v.integerValue / 10 ** v.noOfDecimals;
      if (Number.isFinite(n)) return n;
    }
  }
  throw new Error('Unexpected amount from the bank.');
}

export function digits(accountNumber: string): string {
  return accountNumber.replace(/\D/g, '');
}

/** accounts/list answer -> every account the bank lists (its accountName),
 * merged with the config (accounts.ts mergeAccounts: ignored ones left out,
 * config names over the bank's), plus accountKeyOf(the account) ->
 * accountCombinedKey. A configured account without a key is an error; another
 * one is listed without a key (its transactions: not found at the bank). */
export function toAccounts(accountList: unknown, configured: ConfigAccount[]): { accounts: Account[]; keys: Map<string, string> } {
  const list = isObj(accountList) ? accountList.accountList : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected account list from the bank.');
  const bank: BankAccount[] = [];
  const keys = new Map<string, string>();
  for (const a of list) {
    if (!isObj(a) || !str(a.accountNumber) || a.accountNumber.trim() === '') continue;
    const d = accountKeyOf(a.accountNumber);
    if (bank.some((b) => accountKeyOf(b.number) === d)) continue;
    const c = configFor(configured, a.accountNumber);
    if (c?.ignore === true) continue;
    if (str(a.accountCombinedKey)) keys.set(d, a.accountCombinedKey);
    else if (c) throw new Error('Unexpected account list from the bank.');
    const bal = isObj(a.accountBalance) ? a.accountBalance : {};
    let balance: number | undefined;
    try {
      balance = bal.balance === undefined ? undefined : sdcAmount(bal.balance);
    } catch (e) {
      if (c) throw e; // a configured account's odd balance fails the list, as before
      balance = undefined;
    }
    bank.push({
      number: a.accountNumber, name: str(a.accountName) && a.accountName.trim() !== '' ? a.accountName.trim() : null,
      ...(balance !== undefined ? { balance } : {}),
      currency: str(bal.currencyCode) ? bal.currencyCode : 'NOK',
    });
  }
  return { accounts: mergeAccounts(bank, configured), keys };
}

/** transactions/list answer -> Transaction[] (sourceFile is set by the worker when it stores them). */
export function toTransactions(transactionList: unknown, account: string): Transaction[] {
  const list = isObj(transactionList) ? transactionList.transactionList : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected transaction list from the bank.');
  return list.map((raw): Transaction => {
    if (!isObj(raw) || !str(raw.transactionCombinedKey) || !str(raw.bookingDate)) throw new Error('Unexpected transaction list from the bank.');
    let amount: number;
    try {
      amount = sdcAmount(raw.transactionAmount);
    } catch {
      throw new Error('Unexpected transaction list from the bank.');
    }
    const ta = raw.transactionAmount;
    const text = [raw.transactionText, raw.statementText, raw.individualText].find((t): t is string => str(t) && t !== '') ?? '';
    return {
      id: raw.transactionCombinedKey, account, date: raw.bookingDate, amount,
      currency: isObj(ta) && str(ta.currencyCode) ? ta.currencyCode : 'NOK',
      text, raw, sourceFile: '',
    };
  });
}

// agreementCombinedKey: a uuid at Storebrand; only used as a query value.
const AGREEMENT_KEY_RE = /^[A-Za-z0-9-]{1,100}$/;
const optStr = (v: unknown): string | null => (str(v) && v.trim() !== '' ? v.trim() : null);

/** e-invoice/list-v2 answer -> the Norwegian eFakturas (eInvoicesNo[]; the
 * Swedish eInvoicesSe[] are left out), plus eInvoiceId -> agreementCombinedKey
 * (view-v2 needs both). An id that is not a plain id (EINVOICE_ID_RE) is kept
 * as is in the list, so the job reports it, but gets no key. Only unpaid
 * entries (isUnpaidStatus: Unpaid/New or no status): the list is the bank's
 * unpaid list. */
export function toEFakturas(listV2: unknown): { eFakturas: EFaktura[]; agreementKeys: Map<string, string> } {
  const list = isObj(listV2) ? listV2.eInvoicesNo : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected eFaktura list from the bank.');
  const agreementKeys = new Map<string, string>();
  const eFakturas = list.map((raw): EFaktura => {
    if (!isObj(raw)) throw new Error('Unexpected eFaktura list from the bank.');
    const id = raw.eInvoiceId;
    const eInvoiceId = str(id) ? id : (typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 ? String(id) : '');
    if (EINVOICE_ID_RE.test(eInvoiceId) && str(raw.agreementCombinedKey) && AGREEMENT_KEY_RE.test(raw.agreementCombinedKey)) {
      agreementKeys.set(eInvoiceId, raw.agreementCombinedKey);
    }
    const issuer = isObj(raw.issuer) ? raw.issuer : {};
    const party = isObj(issuer.partyType) ? issuer.partyType : {};
    let amount: number | null = null;
    try {
      amount = raw.amount === undefined || raw.amount === null ? null : sdcAmount(raw.amount);
    } catch {
      amount = null;
    }
    const due = str(raw.dueDate) ? /^(\d{4}-\d{2}-\d{2})(?:$|T)/.exec(raw.dueDate) : null;
    return {
      eInvoiceId,
      sender: { name: optStr(issuer.name) ?? '', orgNo: party.partyType === 'ORG_NO' ? optStr(party.partyId) : null },
      amount,
      currency: isObj(raw.amount) && str(raw.amount.currencyCode) && raw.amount.currencyCode !== '' ? raw.amount.currencyCode : 'NOK',
      dueDate: due ? due[1] : null,
      kid: optStr(raw.kid),
      creditAccount: optStr(raw.creditAccountNumber),
      status: optStr(raw.status),
      documentType: optStr(raw.documentType),
      raw,
    };
  }).filter((e) => isUnpaidStatus(e.status));
  return { eFakturas, agreementKeys };
}

/** The view-v2 URL next to the page's list-v2 request (same host and service). */
export function viewV2Url(listV2Url: string, agreementCombinedKey: string, eInvoiceId: string): string {
  const u = new URL(listV2Url);
  if (!u.pathname.endsWith('/e-invoice/list-v2')) throw new Error('Unexpected eFaktura request on the eFaktura page.');
  u.pathname = u.pathname.slice(0, -'list-v2'.length) + 'view-v2';
  u.search = new URLSearchParams({ agreementCombinedKey, id: eInvoiceId }).toString();
  u.hash = '';
  return u.href;
}

export type SdcTemplate = { url: string; method: string; headers: Record<string, string>; body: string | null };
type ReqLike = { url(): string; method(): string; headers(): Record<string, string>; postData(): string | null };

const KEEP = new Set(['authorization', 'ocp-apim-subscription-key', 'eu-device-id', 'x-sdc-session-id', 'x-sdc-journey-id', 'accept', 'accept-language', 'content-type']);

export function templateFrom(req: ReqLike): SdcTemplate {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers())) {
    const l = k.toLowerCase();
    if (KEEP.has(l)) headers[l] = v;
  }
  return { url: req.url(), method: req.method(), headers, body: req.postData() };
}

function setDates(v: unknown, from: string, to: string): boolean {
  let found = false;
  if (Array.isArray(v)) {
    for (const x of v) found = setDates(x, from, to) || found;
  } else if (isObj(v)) {
    for (const k of Object.keys(v)) {
      if (k === 'fromDate') { v[k] = from; found = true; }
      else if (k === 'toDate') { v[k] = to; found = true; }
      else found = setDates(v[k], from, to) || found;
    }
  }
  return found;
}

export function withTransactionQuery(body: string, q: { accountCombinedKey: string; from: string; to: string; scrollKey: string; perPage: number }): string {
  const o = JSON.parse(body) as Record<string, unknown>;
  o.accountCombinedKey = q.accountCombinedKey;
  o.scrollKey = q.scrollKey;
  o.numTransPerPage = q.perPage;
  if (!setDates(o, q.from, q.to)) o.searchArguments = { fromDate: q.from, toDate: q.to };
  return JSON.stringify(o);
}

export function replayHeaders(t: SdcTemplate, token: string | null): Record<string, string> {
  const h: Record<string, string> = { ...t.headers };
  if (token) {
    delete h.authorization;
    h.Authorization = `Bearer ${token}`;
  }
  h.SDCGuid = crypto.randomUUID();
  return h;
}

/** Only 401 means the token is gone (403 EB00403 is "not applicable"). */
export function isAuthFailure(status: number, _body: unknown): boolean {
  return status === 401;
}

// --- payments (reference § Payments) ----------------------------------
//
// THIS MOVES MONEY. The bodies are exactly the recorded ones; every value is
// checked here before anything is sent, and the bank's answers are taken
// only in the recorded shapes (anything else fails, nothing guessed).

// uuids at SDC (accountCombinedKey, bundle requestId): only used as JSON
// values or one path segment.
const SDC_ID_RE = /^[A-Za-z0-9-]{1,100}$/;
export const REQUEST_ID_TYPE = 'ebankBundleV2';
export const SIGNING_REDIRECT_URL = 'https://bank.storebrand.no/nb/netbank/signing-receipt';
export const SIGN_HOST = 'auth.sdc.dk';
export const CREATE_V4_PATH = '/ebanking-payments/v1/api/giro-payment/create-v4';
export const BUNDLE_PATH = '/ebanking-bundles/v1/api/bundles/create-v2';
export const receiptPath = (requestId: string): string => {
  if (!SDC_ID_RE.test(requestId)) throw new Error('Bad bundle id.');
  return `/ebanking-bundles/v1/api/bundles/${requestId}/receipt-v2`;
};

/** A NEOS URL (path below /api/neos, starting /ebanking-) next to a request
 * the page made (same host and prefix). */
export function neosUrl(templateUrl: string, path: string): string {
  let u: URL;
  try { u = new URL(templateUrl); } catch { throw new Error('Unexpected request on the netbank page.'); }
  const i = u.pathname.indexOf('/ebanking-');
  if (u.protocol !== 'https:' || u.host !== 'api-proxy-neos.sdc.eu' || i < 0 || !path.startsWith('/ebanking-')) {
    throw new Error('Unexpected request on the netbank page.');
  }
  return `https://${u.host}${u.pathname.slice(0, i)}${path}`;
}

export type CreateV4Body = {
  action: 'POST'; accountCombinedKey: string; amount: number; currencyCode: 'NOK'; externalReferences: { eFaktura: string };
  giroData: { giroNumber: string; kid: string }; paymentDate: string; acceptDuplicate: boolean; paymentSpeedOptions: 'NORMAL'; updateReceiver: false;
};

/** giro-payment/create-v4 body for one eFaktura payment, as recorded. */
export function createV4Body(item: PaymentItem, accountCombinedKey: string, acceptDuplicate: boolean): CreateV4Body {
  if (typeof accountCombinedKey !== 'string' || !SDC_ID_RE.test(accountCombinedKey)) throw new Error('Bad account key from the bank.');
  if (!EINVOICE_ID_RE.test(item.eInvoiceId)) throw new Error('Bad eFaktura id.');
  const giro = typeof item.toAccount === 'string' && /^[0-9. ]+$/.test(item.toAccount) ? digits(item.toAccount) : '';
  if (!/^\d{11}$/.test(giro)) throw new Error(`Bad account to pay to (${item.sender}).`);
  if (typeof item.kid !== 'string' || !/^\d{1,25}$/.test(item.kid)) throw new Error(`Bad KID (${item.sender}).`);
  const ore = toOre(item.amount);
  if (ore === null || ore <= 0) throw new Error(`Bad amount (${item.sender}).`);
  if (item.currency !== 'NOK') throw new Error(`Bad currency (${item.sender}).`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(item.paymentDate) || parseDateText(item.paymentDate) !== item.paymentDate) throw new Error(`Bad payment date (${item.sender}).`);
  return {
    action: 'POST', accountCombinedKey, amount: ore / 100, currencyCode: 'NOK', externalReferences: { eFaktura: item.eInvoiceId },
    giroData: { giroNumber: giro, kid: item.kid }, paymentDate: item.paymentDate, acceptDuplicate: acceptDuplicate === true,
    paymentSpeedOptions: 'NORMAL', updateReceiver: false,
  };
}

export type CreateManualV4Body = Omit<CreateV4Body, 'externalReferences'>;

/** giro-payment/create-v4 body for one manual payment: the eFaktura body
 * without externalReferences (not recorded yet: a laptop recording must
 * confirm it before storebrand reports manualPayments). KID only: the
 * field for a message instead of a KID is not known, so one is refused. */
export function createManualV4Body(item: PaymentItem, accountCombinedKey: string, acceptDuplicate: boolean): CreateManualV4Body {
  if (item.kid === null && typeof item.message === 'string') throw new Error(`A manual payment with a message is not supported by storebrand yet (${item.sender}).`);
  const { externalReferences: _ignored, ...body } = createV4Body({ ...item, eInvoiceId: 'manual' }, accountCombinedKey, acceptDuplicate);
  return body;
}

/** create-v4's answer -> its bundleOperationsToApprove[], verbatim. */
export function parseCreateV4(body: unknown): Record<string, unknown>[] {
  const ops = isObj(body) ? body.bundleOperationsToApprove : undefined;
  if (!Array.isArray(ops) || ops.length === 0 || !ops.every(isObj)) throw new Error('Unexpected answer to the payment registration.');
  return ops as Record<string, unknown>[];
}

export function bundleBody(operations: unknown[]): { operations: unknown[] } {
  return { operations };
}

/** bundles/create-v2's answer -> {requestId, requestIdType: ebankBundleV2}. */
export function parseBundle(body: unknown): { requestId: string; requestIdType: string } {
  if (!isObj(body) || !str(body.requestId) || !SDC_ID_RE.test(body.requestId) || body.requestIdType !== REQUEST_ID_TYPE) {
    throw new Error('Unexpected answer to the signing bundle.');
  }
  return { requestId: body.requestId, requestIdType: REQUEST_ID_TYPE };
}

/** initsign's state: base64 of the recorded JSON. */
export function signingState(): string {
  return Buffer.from(JSON.stringify({ receiptType: 'EINVOICE', bundleVersion: 'v2', dynamicData: [], status: 'WAITING_FOR_SIGNING' }), 'utf8').toString('base64');
}

/** POST https://auth.sdc.dk/initsign body, as recorded. */
export function initsignBody(requestId: string): Record<string, unknown> {
  if (typeof requestId !== 'string' || !SDC_ID_RE.test(requestId)) throw new Error('Bad bundle id.');
  return {
    requestId, requestIdType: REQUEST_ID_TYPE, language: 'nb', mobile: false, signingRedirectUrl: SIGNING_REDIRECT_URL,
    urlScheme: '', state: signingState(), additionalParameters: { isAutoTest: false },
  };
}

/** The sign page URL in initsign's answer (its body was never recorded):
 * the one distinct string value, at any depth up to 3, that is an
 * https://auth.sdc.dk/sign URL (no user info, no port). Anything else: the
 * answer was not understood (no guessing). */
export function signUrlFrom(body: unknown): string {
  const found = new Set<string>();
  const visit = (v: unknown, depth: number): void => {
    if (typeof v === 'string') {
      let u: URL;
      try { u = new URL(v); } catch { return; }
      if (u.protocol === 'https:' && u.host === SIGN_HOST && u.username === '' && u.password === '' && u.pathname === '/sign') found.add(u.href);
      else if (u.host.endsWith(SIGN_HOST) || /\/sign\b/.test(u.pathname)) found.add(`bad:${v}`);
    } else if (depth < 3 && (isObj(v) || Array.isArray(v))) {
      for (const x of Object.values(v)) visit(x, depth + 1);
    }
  };
  visit(body, 0);
  const good = [...found];
  if (good.length !== 1 || good[0].startsWith('bad:')) throw new Error("The bank's initsign answer was not understood.");
  return good[0];
}

/** The bank's duplicate warning on create-v4: 400 EB00999 / KSOP665E. */
export function isDuplicateWarning(status: number, body: unknown): boolean {
  if (status !== 400 || !isObj(body) || body.code !== 'EB00999') return false;
  const ext = isObj(body.extensions) ? body.extensions : {};
  return body.subCode === 'KSOP665E' || ext.subCode === 'KSOP665E';
}

// executionResult.from.bankAccountNumber -> 11 digits: accountNumber when it
// is 11 digits itself, else clearingNumber + accountNumber; else null.
function fromAccountDigits(v: unknown): string | null {
  if (!isObj(v)) return null;
  const part = (x: unknown) => (str(x) && /^[0-9. ]+$/.test(x) ? digits(x) : (typeof x === 'number' && Number.isSafeInteger(x) ? String(x) : ''));
  const a = part(v.accountNumber);
  if (/^\d{11}$/.test(a)) return a;
  const both = part(v.clearingNumber) + a;
  return /^\d{11}$/.test(both) && a !== '' ? both : null;
}

/** A receipt paymentDate -> the Oslo calendar date (the bank's day),
 * YYYY-MM-DD: a plain date (YYYY-MM-DD, or DD-MM-YYYY / DD.MM.YYYY as
 * receipt-v2 writes it, e.g. 18-12-2026) or a date-time without a zone as
 * written (no UTC shift); a date-time with Z or an offset converted to
 * Europe/Oslo; anything else null (no match -> unknown). */
export function receiptDate(v: string): string | null {
  const t = v.trim();
  const dmy = /^(\d{2})([-.])(\d{2})\2(\d{4})$/.exec(t);
  if (dmy) return parseDateText(`${dmy[4]}-${dmy[3]}-${dmy[1]}`);
  const plain = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)?$/.exec(t);
  if (plain) return parseDateText(plain[1]);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(t)) {
    const ms = Date.parse(t);
    return Number.isFinite(ms) ? osloToday(new Date(ms)) : null;
  }
  return null;
}

/** receipt-v2's answer -> ReceiptItem[] (the job matches them to its payments). */
export function toReceiptItems(body: unknown): ReceiptItem[] {
  const list = isObj(body) ? body.items : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected receipt from the bank.');
  return list.map((raw): ReceiptItem => {
    const o = isObj(raw) ? raw : {};
    const r = isObj(o.executionResult) ? o.executionResult : {};
    let amount: number | null = null;
    const oa = r.originalAmount;
    if (isObj(oa) && (oa.currencyCode === undefined || oa.currencyCode === 'NOK')) {
      try { amount = sdcAmount(oa); } catch { amount = null; }
    }
    const giro = str(r.giroNumber) && /^[0-9. ]+$/.test(r.giroNumber) ? digits(r.giroNumber) : '';
    const date = str(r.paymentDate) ? receiptDate(r.paymentDate) : null;
    const from = isObj(r.from) ? r.from.bankAccountNumber : undefined;
    return {
      isSuccess: o.isSuccess === true,
      status: optStr(r.status),
      toAccount: /^\d{11}$/.test(giro) ? giro : null,
      kid: optStr(r.kid),
      amount,
      paymentDate: date,
      fromAccount: fromAccountDigits(from),
    };
  });
}
