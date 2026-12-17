// SpareBank 1's netbank (www.sparebank1.no): pure helpers for the
// implementation in sparebank1.ts (no Playwright; unit-tested in
// test/sparebank1.test.ts).
// Notes: CLAUDE.md, Bank.
import { createHash } from 'node:crypto';
import { accountKeyOf, formatAccountNumber } from '../accounts.ts';
import type { BankAccount } from '../accounts.ts';
import { isBankHost } from '../efaktura-sites.ts';
import { EINVOICE_ID_RE, isUnpaidStatus } from '../invoices.ts';
import { addDays } from '../sync.ts';
import type { Period } from '../sync.ts';
import { accountDigits, oreText, paymentDate, parseNokText, toOre } from '../payments.ts';
import type { Account, EFaktura, PaymentItem, ReceiptItem, SigningLine, Transaction } from '../types.ts';

export const HOST = 'www.sparebank1.no';
// The bank's signing service: an eFaktura approval that needs BankID goes
// through it (reference §6.1). Payments only.
export const SIGN_HOST = 'sign.sparebank1.no';
export const BASE = `https://${HOST}`;
// The bank's semanticUrlPath (SpareBank 1 Sør-Norge). The login lands on
// /{segment}/nettbank-privat/oversikt; the implementation keeps the segment
// it landed on.
export const DEFAULT_SEGMENT = 'sor-norge';
export const START_PAGE = `${BASE}/nb/${DEFAULT_SEGMENT}/privat.html`;
const AGREEMENT_PAGE = `${BASE}/bank/nettbank-privat/avtale/velg-avtale`;
export const API = '/api/personal/banking';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const optStr = (v: unknown): string | null => (str(v) && v.trim() !== '' ? v.trim() : null);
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

// --- pages ---------------------------------------------------------------------

/** The direct BankID login (what the page's "Logg inn med BankID" opens):
 * after BankID the bank goes to the agreement picker, which continues to the
 * overview by itself when there is one bank. */
export function loginUrl(): string {
  const q = new URLSearchParams({
    app: 'nettbank-pm',
    goto: AGREEMENT_PAGE,
    onCancel: START_PAGE,
    preselect: 'bankid_substantial',
    lang: 'nb',
  });
  return `${BASE}/login/api/oidc/bankid-sparebank1/login?${q}`;
}

export const overviewUrl = (segment: string): string => `${BASE}/${segment}/nettbank-privat/oversikt`;
export const logoutUrl = (segment: string): string => `${BASE}/${segment}/nettbank-privat/sesjon/loggut`;

export type Stage = 'overview' | 'netbank' | 'agreement' | 'timed-out' | 'login' | 'bankid' | 'signing' | 'public' | 'other';
const SEGMENT = '[a-z0-9-]{1,40}';
const OVERVIEW_RE = new RegExp(`^/(${SEGMENT})/nettbank-privat/oversikt/?$`);
const NETBANK_RE = new RegExp(`^/(${SEGMENT})/nettbank-privat(/|$)`);

/** Where a URL is: the overview, another netbank page, the agreement picker
 * (velg-avtale), the timeout page, the bank's login API, BankID, the
 * bank's signing service (sign.sparebank1.no, eFaktura approval), the
 * bank's public site, or elsewhere. */
export function stageOf(url: string): Stage {
  const u = parse(url);
  if (!u || u.protocol !== 'https:') return 'other';
  const h = u.hostname.toLowerCase();
  if (h === 'bankid.no' || h.endsWith('.bankid.no')) return 'bankid';
  if (h === SIGN_HOST) return 'signing';
  if (h !== HOST) return 'other';
  const p = u.pathname;
  if (p.startsWith('/bank/nettbank-privat/avtale/')) return 'agreement';
  if (/\/nettbank-privat\/feil\/tidsavbrudd(\/|$)/.test(p)) return 'timed-out';
  if (OVERVIEW_RE.test(p)) return 'overview';
  if (NETBANK_RE.test(p) || p.startsWith('/bank/nettbank-privat/')) return 'netbank';
  if (p.startsWith('/login/')) return 'login';
  return 'public';
}

/** The bank segment of a netbank URL ("sor-norge"), or null. */
export function segmentOf(url: string): string | null {
  const u = parse(url);
  if (!u || u.hostname !== HOST) return null;
  const m = NETBANK_RE.exec(u.pathname);
  return m && m[1] !== 'bank' ? m[1] : null;
}

// --- BankID code word ---------------------------------------------------------------

// Shared with the other banks on BankID's app flow (banks/bankid.ts).
export { cleanCodeWord, codeWordFrom, isFallbackResponse } from './bankid.ts';

// --- the API --------------------------------------------------------------------------

/** Accept/Content-Type of one API version, with the page's CSRF token when given. */
export function apiHeaders(version: number, csrf: string | null): Record<string, string> {
  const type = `application/vnd.sparebank1.v${version}+json; charset=utf-8`;
  const h: Record<string, string> = { Accept: type, 'Content-Type': type };
  if (csrf) h['X-CSRFToken'] = csrf;
  return h;
}

/** A page's SB1.config.server.xcsrftoken, when it is a plain token. */
export function cleanCsrf(v: unknown): string | null {
  return str(v) && /^[\x21-\x7e]{1,512}$/.test(v) ? v : null;
}

export type Answer = { status: number; type: string; contentType: string; body: unknown };

/** What an in-page API answer (fetched with redirect: 'manual') says about
 * the session: a JSON 200 = logged in; a redirect, 401, 403 or a non-JSON
 * 200 (a login page) = logged out; anything else unknown. */
export function sessionVerdict(a: Pick<Answer, 'status' | 'type' | 'contentType'>): 'in' | 'out' | 'unknown' {
  if (a.type === 'opaqueredirect' || (a.status >= 300 && a.status < 400)) return 'out';
  if (a.status === 401 || a.status === 403) return 'out';
  if (a.status === 200) return /json/i.test(a.contentType) ? 'in' : 'out';
  return 'unknown';
}

export const ACCOUNTS_PATH = `${API}/accounts?includePensionAccounts=true`;
export const ACCOUNTS_VERSION = 5;
export const CREDIT_PATH = `${API}/credit/accounts`;
export const CREDIT_VERSION = 4;
export const AGREEMENT_PATH = `${API}/efaktura/agreement`; // {isActive}: the small session probe
export const AGREEMENT_VERSION = 1;
const DOC_TYPES = 'INVOICE,REMINDER,COLLECTION_NOTICE,DUNNING,ENFORCEMENT_WARNING,PAYMENT_REQUEST';
export const EFAKTURA_LIST_PATH = `${API}/efaktura/invoice?documentType=${DOC_TYPES}&includeLogos=true`;
export const EFAKTURA_LIST_VERSION = 2;
export const INVOICE_URL_VERSION = 1;

export function invoiceUrlPath(eFakturaId: string): string {
  if (!EINVOICE_ID_RE.test(eFakturaId)) throw new Error('Bad eInvoice id from the bank.');
  return `${API}/efaktura/invoice-url/${encodeURIComponent(eFakturaId)}?consentToFetchAcrossBanks=false`;
}

// --- accounts ---------------------------------------------------------------------------

/** {integer: "-1234", fraction: "56", currency} (credit card balances) -> -1234.56. */
export function creditAmount(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (isObj(v) && str(v.integer) && /^-?\d{1,15}$/.test(v.integer) && (v.fraction === undefined || (str(v.fraction) && /^\d{0,6}$/.test(v.fraction)))) {
    const neg = v.integer.startsWith('-');
    const frac = str(v.fraction) && v.fraction !== '' ? Number(v.fraction) / 10 ** v.fraction.length : 0;
    const n = Math.abs(Number(v.integer)) + frac;
    return Math.round((neg ? -n : n) * 100) / 100;
  }
  throw new Error('Unexpected amount from the bank.');
}

/** accounts answer {accounts[]} -> every deposit account the bank lists
 * (number written NNNN.NN.NNNNN, the bank's name, balance, currency), plus
 * accountKeyOf(the account) -> the bank's account key (for the transactions
 * later). accounts.ts mergeAccounts() adds the config. */
export function toAccounts(answer: unknown): { accounts: BankAccount[]; keys: Map<string, string> } {
  const list = isObj(answer) ? answer.accounts : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected account list from the bank.');
  const accounts: BankAccount[] = [];
  const keys = new Map<string, string>();
  for (const a of list) {
    if (!isObj(a) || !str(a.accountNumber) || a.accountNumber.trim() === '') continue;
    const d = accountKeyOf(a.accountNumber);
    if (accounts.some((x) => accountKeyOf(x.number) === d)) continue;
    accounts.push({
      number: formatAccountNumber(a.accountNumber), name: optStr(a.name) ?? optStr(a.description),
      ...(typeof a.balance === 'number' && Number.isFinite(a.balance) ? { balance: a.balance } : {}),
      currency: optStr(a.currencyCode) ?? 'NOK',
    });
    if (str(a.key) && /^[A-Za-z0-9_-]{1,100}$/.test(a.key)) keys.set(d, a.key);
  }
  return { accounts, keys };
}

/** credit/accounts answer -> accountKeyOf(the card number) -> the card account's
 * `id` (the id in every card API path; digits). */
export function creditIds(answer: unknown): Map<string, string> {
  const list = isObj(answer) ? answer.accounts : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected credit card list from the bank.');
  const out = new Map<string, string>();
  for (const a of list) {
    if (!isObj(a) || !str(a.number) || a.number.trim() === '') continue;
    const id = typeof a.id === 'number' && Number.isSafeInteger(a.id) ? String(a.id) : a.id;
    if (out.has(accountKeyOf(a.number)) || !str(id) || !/^\d{1,20}$/.test(id)) continue;
    out.set(accountKeyOf(a.number), id);
  }
  return out;
}

/** credit/accounts answer {accounts[{type: CREDIT_CARD, number, product{name}, balanceDetails.balance}]}
 * -> every card (by its 10-digit number), named by its product (else
 * "Credit card"). */
export function toCreditAccounts(answer: unknown): BankAccount[] {
  const list = isObj(answer) ? answer.accounts : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected credit card list from the bank.');
  const out: BankAccount[] = [];
  for (const a of list) {
    if (!isObj(a) || !str(a.number) || a.number.trim() === '') continue;
    if (out.some((o) => accountKeyOf(o.number) === accountKeyOf(a.number as string))) continue;
    const bd = isObj(a.balanceDetails) ? a.balanceDetails : {};
    let balance: number | undefined;
    try {
      balance = bd.balance === undefined ? undefined : creditAmount(bd.balance);
    } catch {
      balance = undefined;
    }
    out.push({
      number: a.number.trim(), name: (isObj(a.product) ? optStr(a.product.name) : null) ?? 'Credit card',
      ...(balance !== undefined ? { balance } : {}),
      currency: isObj(bd.balance) && optStr(bd.balance.currency) ? optStr(bd.balance.currency)! : 'NOK',
    });
  }
  return out;
}

// --- eFaktura ----------------------------------------------------------------------------

const DATE_RE = /^(\d{4}-\d{2}-\d{2})(?:$|T)/;

/** efaktura/invoice answer (a bare array, every status) -> the unpaid ones
 * (status NEW, isUnpaidStatus: what the bank's own page lists). Amount,
 * currency and due date from updatedPaymentDetails, else originalPaymentDetails. */
export function toEFakturas(answer: unknown): EFaktura[] {
  if (!Array.isArray(answer)) throw new Error('Unexpected eFaktura list from the bank.');
  return answer.map((raw): EFaktura => {
    if (!isObj(raw)) throw new Error('Unexpected eFaktura list from the bank.');
    const id = raw.eFakturaId;
    const eInvoiceId = str(id) ? id : (typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 ? String(id) : '');
    const issuer = isObj(raw.issuer) ? raw.issuer : {};
    const orig = isObj(raw.originalPaymentDetails) ? raw.originalPaymentDetails : null;
    const upd = isObj(raw.updatedPaymentDetails) ? raw.updatedPaymentDetails : null;
    const amt = (d: Record<string, unknown> | null) => (d && isObj(d.amount) ? d.amount : null);
    const money = amt(upd) ?? amt(orig);
    let amount: number | null = null;
    if (money) {
      const v = money.amount;
      const n = typeof v === 'number' ? v : str(v) && /^-?\d{1,12}(\.\d{1,6})?$/.test(v.trim()) ? Number(v.trim()) : NaN;
      amount = Number.isFinite(n) ? n : null;
    }
    const dueRaw = (upd && str(upd.dueDate) ? upd.dueDate : null) ?? (orig && str(orig.dueDate) ? orig.dueDate : null);
    const due = dueRaw ? DATE_RE.exec(dueRaw) : null;
    return {
      eInvoiceId,
      sender: { name: optStr(issuer.name) ?? '', orgNo: str(issuer.id) && /^\d{9}$/.test(issuer.id) ? issuer.id : null },
      amount,
      currency: (money && optStr(money.currency)) ?? 'NOK',
      dueDate: due ? due[1] : null,
      kid: optStr(raw.kid),
      creditAccount: optStr(raw.toAccountNumber),
      status: optStr(raw.status),
      documentType: optStr(raw.documentType),
      raw,
    };
  }).filter((e) => isUnpaidStatus(e.status));
}

/** invoice-url answer {url} -> the hotel URL: https, no user info, not an IP,
 * not a bank host (efaktura-sites.ts BANK_HOSTS). Errors never carry the URL
 * (it holds a one-time token). */
export function hotelUrlFrom(body: unknown): string {
  const raw = isObj(body) ? body.url : undefined;
  if (!str(raw) || raw === '') throw new Error('The bank did not hand over an invoice address.');
  const u = parse(raw);
  if (!u) throw new Error('The bank handed over an unexpected invoice address.');
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  const ip = host.startsWith('[') || /^[\d.]+$/.test(host);
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || host === '' || ip || isBankHost(`https://${host}/`)) {
    throw new Error('The bank handed over an unexpected invoice address.');
  }
  return u.href;
}

// --- eFaktura approval (payments) ---------------------------------------------------------
//
// Reference §6.1. SpareBank 1 approves (accepts) one eFaktura at a time; it
// is never entered as a new payment. The netbank's own JS (betaling app,
// api-*.js, efaktura-mappers-*.js, complete-efaktura-signing-*.js):
//   1. GET  efaktura/invoice/{id} (v2): the invoice, same fields as a list item;
//   2. POST efaktura/invoice/{id}/initiateApproval?abortOnDuplicatePayment=true
//      (v2), body {paymentSource{type, accountNumber}, amount "1234.50",
//      dueDate? (only when after today), webClientSigningOptions?{redirectUrl}
//      (only when the invoice says isSigningRequiredOnApproval)} ->
//      {signingRequirement: NO_SIGNING_REQUIRED | SIGNING_REQUIRED,
//      webClientSigningData?{jwt, signingUrl}, nativeAppSigningData?};
//      NO_SIGNING_REQUIRED = approved by this call alone; an error answer
//      with errors[].code "duplicate.payment" = the bank's duplicate warning;
//   3. SIGNING_REQUIRED: the tab goes to signingUrl (sign.sparebank1.no/
//      signing/client/...) -> BankID's app flow (the same code word flow as
//      the login; BankID's /oidc/v1/authorization answer carries the text
//      shown in the app, "Godkjenn eFaktura med beløp <amount>") -> the
//      sign service's finished page -> redirectUrl (efaktura/signering-fullfort);
//   4. POST efaktura/invoice/{id}/confirmApproval?abortOnDuplicatePayment=
//      (v2), body {signingProvider: "WEB_CLIENT", jwt} (the jwt from step 2);
//   5. the invoice then has status PROCESSED, processedInBank (the bank's
//      name) and updatedPaymentDetails{amount, dueDate} (what was approved).
// The answers of steps 2 and 4 were not captured (the field names come from
// the JS); everything else was seen in a recording.

export const INVOICE_VERSION = 2; // efaktura/invoice/{id}, initiateApproval, confirmApproval
// The eFaktura page's own account list (the accounts it offers to pay from).
export const PAY_ACCOUNTS_PATH = `${API}/accounts?includeNokAccounts=true&includeBsuAccounts=false&includeCurrencyAccounts=false&includeHiddenAccounts=false&includeCreditCardAccounts=false&includeAskAccounts=false`;
export const PAY_ACCOUNTS_VERSION = 5;
// The document types the bank's eFaktura list asks for (anything else is not paid from here).
export const PAYABLE_DOC_TYPES = DOC_TYPES.split(',');

const checkedId = (id: string): string => {
  if (!EINVOICE_ID_RE.test(id)) throw new Error('Bad eInvoice id from the bank.');
  return encodeURIComponent(id);
};
export const invoicePath = (id: string): string => `${API}/efaktura/invoice/${checkedId(id)}`;
export const initiateApprovalPath = (id: string, abortOnDuplicatePayment: boolean): string =>
  `${API}/efaktura/invoice/${checkedId(id)}/initiateApproval?abortOnDuplicatePayment=${abortOnDuplicatePayment}`;
export const confirmApprovalPath = (id: string, abortOnDuplicatePayment: boolean): string =>
  `${API}/efaktura/invoice/${checkedId(id)}/confirmApproval?abortOnDuplicatePayment=${abortOnDuplicatePayment}`;
/** The invoice's approve page (/efaktura/endre/{id}), where the netbank approves it. */
export const efakturaPageUrl = (segment: string, id: string): string => `${BASE}/${segment}/nettbank-privat/betaling/efaktura/endre/${checkedId(id)}`;
/** Where the sign service sends the tab back (the page's signingRedirectUrl). */
export const signingDoneUrl = (segment: string): string => `${BASE}/${segment}/nettbank-privat/betaling/efaktura/signering-fullfort`;
const DONE_RE = new RegExp(`^/${SEGMENT}/nettbank-privat/betaling/efaktura/signering-fullfort/?$`);
/** The tab is back from the sign service on the netbank's signering-fullfort page. */
export function isSigningDone(url: string): boolean {
  const u = parse(url);
  return !!u && u.protocol === 'https:' && u.hostname === HOST && DONE_RE.test(u.pathname);
}

/** One eFaktura as efaktura/invoice/{id} answers it. amountOre: the amount
 * to pay (updatedPaymentDetails, else originalPaymentDetails) in øre, null
 * when not a plain non-negative decimal with at most 2 decimals. */
export type BankInvoice = {
  eInvoiceId: string;
  status: string | null;
  documentType: string | null;
  issuer: string;
  amountOre: number | null;
  currency: string | null;
  dueDate: string | null;
  kid: string | null;
  toAccount: string | null;
  signingRequired: boolean;
  useToday: boolean;
  processedInBank: string | null;
  updated: boolean;
};

const AMOUNT_RE = /^(\d{1,12})(?:\.(\d{1,2}))?$/;
/** "1234.5" / "1234.50" / 1234.5 -> øre; anything else null. */
export function amountOre(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? toOre(v) : null;
  const m = str(v) ? AMOUNT_RE.exec(v.trim()) : null;
  if (!m) return null;
  const ore = Number(m[1]) * 100 + Number((m[2] ?? '0').padEnd(2, '0'));
  return Number.isSafeInteger(ore) ? ore : null;
}

/** efaktura/invoice/{id} answer -> BankInvoice; throws unless it is an object for this id. */
export function toBankInvoice(answer: unknown, id: string): BankInvoice {
  if (!isObj(answer)) throw new Error('Unexpected eFaktura from the bank.');
  const got = answer.eFakturaId;
  const gotId = str(got) ? got : typeof got === 'number' && Number.isSafeInteger(got) ? String(got) : null;
  if (gotId !== id) throw new Error('The bank answered with another eFaktura.');
  const orig = isObj(answer.originalPaymentDetails) ? answer.originalPaymentDetails : null;
  const upd = isObj(answer.updatedPaymentDetails) ? answer.updatedPaymentDetails : null;
  const pay = upd ?? orig;
  const money = pay && isObj(pay.amount) ? pay.amount : null;
  const due = pay && str(pay.dueDate) ? DATE_RE.exec(pay.dueDate) : null;
  const issuer = isObj(answer.issuer) ? answer.issuer : {};
  return {
    eInvoiceId: id,
    status: optStr(answer.status),
    documentType: optStr(answer.documentType),
    issuer: optStr(issuer.name) ?? '',
    amountOre: money ? amountOre(money.amount) : null,
    currency: money ? optStr(money.currency) : null,
    dueDate: due ? due[1] : null,
    kid: optStr(answer.kid),
    toAccount: optStr(answer.toAccountNumber),
    signingRequired: answer.isSigningRequiredOnApproval === true,
    useToday: answer.shouldUseTodayAsDueDate === true,
    processedInBank: optStr(answer.processedInBank),
    updated: upd !== null,
  };
}

/** The account list answer {accounts[]}: the account is there, the bank
 * lets it pay (accountProperties.isPaymentFromEnabled) and it is not blocked. */
export function canPayFrom(answer: unknown, fromAccount: string): boolean {
  const list = isObj(answer) ? answer.accounts : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected account list from the bank.');
  const want = accountDigits(fromAccount);
  if (want === null) return false;
  return list.some((a) => {
    if (!isObj(a) || !str(a.accountNumber) || digits(a.accountNumber) !== want) return false;
    const p = isObj(a.accountProperties) ? a.accountProperties : {};
    return p.isPaymentFromEnabled === true && p.isBlocked !== true;
  });
}

const oneLine = (v: string | null): string => (v ?? '').replace(/[\s   ]+/g, ' ').trim();
const dayText = (iso: string): string => `${iso.substring(8, 10)}.${iso.substring(5, 7)}.${iso.substring(0, 4)}`;

/** The bank's view of approving one eFaktura, as a signing line the pay job
 * compares with the expected payment exactly as it compares a signing text:
 * from account = the payment's own when the bank offers it to pay from (else
 * empty: a mismatch); date = the day the bank pays (its due date, today when
 * that is today or earlier or the bank says shouldUseTodayAsDueDate); amount,
 * to account and KID as the bank has them; own text = the issuer; payment
 * type = the document type. Anything that makes it not a plain unpaid
 * invoice is an extra line (a mismatch): status not NEW, a document type the
 * list does not ask for, an amount already changed (updatedPaymentDetails). */
export function approvalLine(item: PaymentItem, inv: BankInvoice, fromOk: boolean, today: string): SigningLine {
  const extra: string[] = [];
  if (inv.status !== 'NEW') extra.push(`Status: ${oneLine(inv.status) || 'none'}`);
  if (inv.documentType === null || !PAYABLE_DOC_TYPES.includes(inv.documentType)) extra.push(`Dokumenttype: ${oneLine(inv.documentType) || 'none'}`);
  if (inv.updated) extra.push('Endret: updatedPaymentDetails');
  const date = inv.dueDate === null ? '' : dayText(inv.useToday ? today : paymentDate(inv.dueDate, today));
  const amount = inv.amountOre === null ? '' : `${oreText(inv.amountOre)} ${inv.currency === 'NOK' ? 'NOK' : oneLine(inv.currency) || '?'}`;
  return {
    fromAccount: fromOk ? oneLine(item.fromAccount) : '',
    date,
    amount,
    toAccount: oneLine(inv.toAccount),
    kid: oneLine(inv.kid),
    ownText: oneLine(inv.issuer),
    paymentType: oneLine(inv.documentType),
    extra,
  };
}

/** A signing line as the text payments.ts parseSigningText reads back to the same line. */
export function approvalText(l: SigningLine): string {
  return [`Fra konto: ${l.fromAccount}`, `Dato: ${l.date}`, `Beløp: ${l.amount}`, `Til konto: ${l.toAccount}`, `KID: ${l.kid}`,
    `Egen tekst: ${l.ownText}`, `Betalingstype: ${l.paymentType}`, ...l.extra].join('\n');
}

export type ApprovalBody = {
  paymentSource: { type: 'DEBIT_ACCOUNT'; accountNumber: string };
  amount: string;
  dueDate?: string;
  webClientSigningOptions?: { redirectUrl: string };
};
/** initiateApproval's body, as the page's mapper builds it: the account as
 * 11 digits (a deposit account: DEBIT_ACCOUNT), the amount with two
 * decimals, the payment date only when it is after today (else the bank
 * pays today), the redirect only when the invoice needs signing. */
export function approvalBody(item: PaymentItem, today: string, signingRequired: boolean, redirectUrl: string): ApprovalBody {
  const account = accountDigits(item.fromAccount);
  if (account === null) throw new Error('The account to pay from is not 11 digits.');
  const ore = item.currency === 'NOK' ? toOre(item.amount) : null;
  if (ore === null || ore <= 0) throw new Error('The amount is not a NOK amount in whole øre.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(item.paymentDate)) throw new Error('Bad payment date.');
  return {
    paymentSource: { type: 'DEBIT_ACCOUNT', accountNumber: account },
    amount: `${Math.floor(ore / 100)}.${String(ore % 100).padStart(2, '0')}`,
    ...(item.paymentDate > today ? { dueDate: item.paymentDate } : {}),
    ...(signingRequired ? { webClientSigningOptions: { redirectUrl } } : {}),
  };
}

export type Approval = { signing: 'none' } | { signing: 'web'; jwt: string; signingUrl: string };
/** The sign service's URL: https on sign.sparebank1.no, no user info. */
export function isSignUrl(url: string): boolean {
  const u = parse(url);
  return !!u && u.protocol === 'https:' && u.hostname === SIGN_HOST && u.username === '' && u.password === '';
}
/** initiateApproval's answer -> approved already (NO_SIGNING_REQUIRED) or
 * the web signing to do. Errors never carry the jwt or the URL. */
export function approvalFrom(answer: unknown): Approval {
  if (!isObj(answer)) throw new Error('The bank answered the approval in an unexpected way.');
  if (answer.signingRequirement === 'NO_SIGNING_REQUIRED') return { signing: 'none' };
  if (answer.signingRequirement !== 'SIGNING_REQUIRED') throw new Error('The bank answered the approval in an unexpected way.');
  const w = isObj(answer.webClientSigningData) ? answer.webClientSigningData : null;
  if (!w || !str(w.jwt) || !/^[\x21-\x7e]{1,20000}$/.test(w.jwt) || !str(w.signingUrl) || !isSignUrl(w.signingUrl)) {
    throw new Error('The bank asked for signing without a usable signing address.');
  }
  return { signing: 'web', jwt: w.jwt, signingUrl: w.signingUrl };
}
/** An error answer {errors[{code: "duplicate.payment"}]}: the bank's duplicate warning. */
export function isDuplicateAnswer(answer: unknown): boolean {
  const e = isObj(answer) ? answer.errors : undefined;
  return Array.isArray(e) && e.some((x) => isObj(x) && x.code === 'duplicate.payment');
}

/** BankID's authorization call (POST https://app.bankid.no/oidc/v1/authorization). */
export function isAuthorizationResponse(url: string, method: string): boolean {
  const u = parse(url);
  return !!u && method.toUpperCase() === 'POST' && u.protocol === 'https:' && u.hostname === 'app.bankid.no' && u.pathname === '/oidc/v1/authorization';
}
/** The text BankID shows in the app, from the authorization answer:
 * permission.statement is base64 of JSON {nonce, text, lang}; null when not
 * there or not that shape. */
export function bankIdStatement(answer: unknown): string | null {
  const p = isObj(answer) && isObj(answer.permission) ? answer.permission : null;
  if (!p || !str(p.statement) || !/^[A-Za-z0-9+/=_-]{1,20000}$/.test(p.statement)) return null;
  try {
    const j: unknown = JSON.parse(Buffer.from(p.statement, 'base64').toString('utf8'));
    return isObj(j) && str(j.text) ? j.text : null;
  } catch {
    return null;
  }
}
/** "Godkjenn eFaktura med beløp 1 234,50" (line breaks anywhere) -> øre; anything else null. */
export function statementAmountOre(text: string | null): number | null {
  const t = oneLine(text);
  const m = /^Godkjenn eFaktura med beløp (.+)$/.exec(t);
  return m ? parseNokText(m[1]) : null;
}

// processedInBank of an invoice SpareBank 1 itself processed ("SPAREBANK 1 SØR-NORGE ASA" seen).
const PROCESSED_HERE_RE = /^SPAREBANK\s*1\b/i;
/** The invoice after an approval -> the receipt item of its payment.
 * approvedHere: this worker's approval of it succeeded (the bank answered OK
 * to the approval without signing, or to the signed confirmation). Only then
 * is PROCESSED with processedInBank ours (COMPLETED, paid from the payment's
 * own account: the bank names no account, and the approval sent only that
 * one); PROCESSED otherwise (approved elsewhere, or an outcome we cannot
 * tie to our call) stays the bank's word with no account: unknown. Any other
 * status is the bank's word (DELETED a final rejection, NEW unknown).
 * Amount: what the bank approved (updatedPaymentDetails, else the
 * original). Date: the bank's (updatedPaymentDetails, else the invoice's due
 * date); a date before ours when ours was today or earlier (an overdue or
 * due-today invoice: the approval sent no date and the bank pays at once,
 * keeping the invoice's own due date) or no date at all -> ours, the day it
 * was approved. A date after ours (moved off a holiday) is kept. */
export function receiptItemOf(item: PaymentItem, inv: BankInvoice, approvedHere: boolean, today: string): ReceiptItem {
  const processed = inv.status === 'PROCESSED' && inv.processedInBank !== null && PROCESSED_HERE_RE.test(inv.processedInBank);
  let date = inv.dueDate;
  if (processed && (date === null || (date < item.paymentDate && item.paymentDate <= today))) date = item.paymentDate;
  return {
    isSuccess: processed,
    status: processed ? 'COMPLETED' : inv.status,
    toAccount: inv.toAccount,
    kid: inv.kid,
    amount: inv.amountOre === null || inv.currency !== 'NOK' ? null : inv.amountOre / 100,
    paymentDate: date,
    // Processed elsewhere: no account, so it never matches our payment.
    fromAccount: (inv.status === 'PROCESSED' && !processed) || (processed && !approvedHere) ? null : item.fromAccount,
    eInvoiceId: inv.eInvoiceId,
    ...(processed && !approvedHere ? { payerConfirmed: false, note: 'paid at SpareBank 1; the paying account was not confirmed' } : {}),
  };
}

// --- transactions -------------------------------------------------------------------------
//
// Deposit accounts (reference §4.1/4.2): transactions/classified per window
// of at most 3 calendar months (dates are epoch ms: Oslo days), bookingStatus
// PENDING = a reservation, one detail call per booked row whose extra fields
// go under raw.details. The bank's transaction.id is new on every fetch
// (reference §4.1; also within one session), so it is only
// used for the detail call; the row's id is our own, stable one
// (toDepositRows()). Credit cards (§4.3): credit/accounts/{id}/transactions
// per 2 calendar months, amounts {integer, fraction} (postedAmount is the
// signed one), links.first = the oldest window with data (row ids are stable
// across sessions); reservations from .../transactions/authorizations (item
// shape not seen yet: guessed).

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// Deposit transaction.id: 130 chars of [A-Za-z0-9_=-] seen (older answers:
// "<digits>|<digits>"); only used in the detail call's path.
const DEPOSIT_ID_RE = /^[A-Za-z0-9_=.|-]{1,400}$/;
// Card row id: "NNNNNNN-NNNNNNNNN" seen.
const CARD_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
export const TRANSACTIONS_VERSION = 1;
export const DETAILS_VERSION = 1;
export const CARD_TRANSACTIONS_VERSION = 3;

const OSLO = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Epoch ms -> the Oslo day YYYY-MM-DD (the bank's dates are Oslo midnights or times of day). */
export function osloDay(ms: number): string {
  const parts = Object.fromEntries(OSLO.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** [from, to] cut into windows of at most `months` calendar months (the
 * first from `from` to the end of its months-th month, then 1st .. last
 * day), newest first. */
export function monthWindows(from: string, to: string, months: number): Period[] {
  if (!DAY_RE.test(from) || !DAY_RE.test(to) || months < 1) throw new Error('Bad period.');
  const out: Period[] = [];
  let f = from;
  while (f <= to) {
    const d = new Date(`${f.substring(0, 7)}-01T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + months);
    const end = addDays(d.toISOString().substring(0, 10), -1);
    const t = end < to ? end : to;
    out.push({ from: f, to: t });
    f = addDays(t, 1);
  }
  return out.reverse();
}

export function depositTransactionsPath(accountKey: string, from: string, to: string): string {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(accountKey)) throw new Error('Bad account key from the bank.');
  const q = new URLSearchParams({ fromDate: from, toDate: to, accountKey, enrichWithMerchantLogo: 'true' });
  return `${API}/transactions/classified?${q}`;
}

export function detailsPath(transactionId: string): string {
  if (!DEPOSIT_ID_RE.test(transactionId)) throw new Error('Bad transaction id from the bank.');
  return `${API}/transactions/${encodeURIComponent(transactionId)}/details/classified?enrichWithMerchantData=true`;
}

export function cardTransactionsPath(cardAccountId: string, from: string, to: string): string {
  if (!/^\d{1,20}$/.test(cardAccountId)) throw new Error('Bad credit card id from the bank.');
  const q = new URLSearchParams({ fromDate: from, toDate: to, orderBy: 'TRANSACTION_DATE' });
  return `${API}/credit/accounts/${cardAccountId}/transactions?${q}`;
}

export function cardAuthorizationsPath(cardAccountId: string): string {
  if (!/^\d{1,20}$/.test(cardAccountId)) throw new Error('Bad credit card id from the bank.');
  return `${API}/credit/accounts/${cardAccountId}/transactions/authorizations`;
}

const firstText = (...vs: unknown[]): string => (vs.map(optStr).find((v): v is string => v !== null) ?? '');

// A list item's transaction: transactions/classified wraps it
// ({transaction, categories, ...}); the plain transactions list (not
// called) has it flat.
const txOf = (item: unknown): Record<string, unknown> | null => (isObj(item) ? (isObj(item.transaction) ? item.transaction : item) : null);

/** The bank's own id of a deposit row (raw's transaction.id): the detail
 * call's path id, new on every fetch; null when it has none usable. */
export function bankIdOf(t: Transaction): string | null {
  const tx = txOf(t.raw);
  return tx && str(tx.id) && tx.id !== '0' && DEPOSIT_ID_RE.test(tx.id) ? tx.id : null;
}

const short = (parts: unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex').substring(0, 20);

/**
 * Our stable id of a deposit row, without its running number (the bank's
 * transaction.id changes on every fetch). Booked: `sb1-` + a hash of
 * (account digits, nonUniqueId (stable across sessions, nearly unique; ''
 * when missing), the Oslo day, amount, the bank's description); a
 * reservation: `pending-` + a hash of (account, day, amount, description).
 * toDepositRows() adds `-2`, `-3`, ... to rows alike in all of these.
 */
export function depositBaseId(account: string, tx: Record<string, unknown>, date: string, reservation: boolean): string {
  const text = firstText(tx.description, tx.cleanedDescription, tx.typeText);
  const amount = tx.amount;
  return reservation
    ? `pending-${short(['pending', digits(account), date, amount, text])}`
    : `sb1-${short(['booked', digits(account), str(tx.nonUniqueId) || typeof tx.nonUniqueId === 'number' ? String(tx.nonUniqueId) : '', date, amount, text])}`;
}

/** A deposit row that is a reservation: bookingStatus PENDING, or the bank's
 * id '0' (a recent row without full data). A BOOKED row stays booked
 * whatever canShowDetails says. */
export function isPendingRow(tx: Record<string, unknown>): boolean {
  return tx.bookingStatus === 'PENDING' || tx.id === '0' || tx.id === 0;
}

// The fields of a row that stay the same between fetches (not the bank's
// per-fetch ids): the order of twins (rows with one base id).
const VOLATILE = new Set(['id', 'detailsUrl', 'classificationInput', 'source']);
function steadyKey(tx: Record<string, unknown>): string {
  return JSON.stringify(Object.keys(tx).filter((k) => !VOLATILE.has(k)).sort().map((k) => [k, tx[k]]));
}

/**
 * The answers of one fetch's windows (transactions/classified
 * {transactions[{transaction, categories, ...}], errors[]}; items of the
 * plain transactions list, flat, are taken too) -> Transaction[], each row
 * once: id = our stable id (depositBaseId + running number), date = the Oslo
 * day of transaction.date, amount (signed, account currency), text
 * cleanedDescription/description, raw = the whole item; a pending row
 * (isPendingRow) -> reservation: true. A row the bank gives in two windows
 * (a window may hold rows a few days before its start) counts once:
 * per base id the window with the most such rows is taken. Twins (rows
 * with one base id) are numbered over the whole fetch, ordered by their
 * steady fields (everything but the bank's per-fetch ids), so they keep
 * their numbers between fetches; twins alike in every steady field too can
 * still swap numbers (and so details).
 */
export function toDepositRows(answers: unknown[], account: string): Transaction[] {
  type Entry = { base: string; t: Record<string, unknown>; item: unknown; date: string; reservation: boolean; steady: string };
  const windows: Entry[][] = answers.map((answer) => {
    const list = isObj(answer) ? answer.transactions : undefined;
    if (!Array.isArray(list)) throw new Error('Unexpected transaction list from the bank.');
    return list.map((item): Entry => {
      const t = txOf(item);
      if (!t || typeof t.amount !== 'number' || !Number.isFinite(t.amount)) {
        throw new Error('Unexpected transaction list from the bank.');
      }
      const date = typeof t.date === 'number' && Number.isFinite(t.date) ? osloDay(t.date)
        : str(t.date) && DAY_RE.test(t.date) ? t.date : null;
      if (date === null) throw new Error('Unexpected transaction list from the bank.');
      const reservation = isPendingRow(t);
      return { base: depositBaseId(account, t, date, reservation), t, item, date, reservation, steady: steadyKey(t) };
    });
  });
  // Per base id: the entries of the window that has most of them.
  const chosen = new Map<string, Entry[]>();
  for (const w of windows) {
    const by = new Map<string, Entry[]>();
    for (const e of w) by.set(e.base, [...(by.get(e.base) ?? []), e]);
    for (const [base, es] of by) if ((chosen.get(base)?.length ?? 0) < es.length) chosen.set(base, es);
  }
  const ids = new Map<Entry, string>();
  for (const [base, es] of chosen) {
    [...es].sort((x, y) => (x.steady < y.steady ? -1 : x.steady > y.steady ? 1 : 0))
      .forEach((e, i) => ids.set(e, i === 0 ? base : `${base}-${i + 1}`));
  }
  const out: Transaction[] = [];
  for (const w of windows) {
    for (const e of w) {
      const id = ids.get(e);
      if (id === undefined) continue; // the same row from another window
      out.push({
        id, account, date: e.date, amount: e.t.amount as number,
        currency: optStr(e.t.accountCurrency) ?? optStr(e.t.currencyCode) ?? 'NOK',
        text: firstText(e.t.cleanedDescription, e.t.description, e.t.typeText),
        raw: e.item, sourceFile: '',
        ...(e.reservation ? { reservation: true } : {}),
      });
    }
  }
  return out;
}

/** One answer -> Transaction[] (toDepositRows of a single window). */
export function toDepositTransactions(answer: unknown, account: string): Transaction[] {
  return toDepositRows([answer], account);
}

/** A deposit row the detail call is made for (owner's rule: details for
 * every transaction): any row with a usable bank id, unless the bank says
 * canShowDetails false; a reservation only when canShowDetails is true. */
export function wantsDetails(t: Transaction): boolean {
  const tx = txOf(t.raw);
  if (!tx || bankIdOf(t) === null || tx.canShowDetails === false) return false;
  return tx.canShowDetails === true || !t.reservation;
}

// The fields of `detail` that `list` lacks (nested objects: their missing
// fields), so nothing of the list row is replaced.
function extraFields(list: Record<string, unknown>, detail: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail)) {
    if (!(k in list)) out[k] = v;
    else if (isObj(v) && isObj(list[k])) {
      const sub = extraFields(list[k] as Record<string, unknown>, v);
      if (Object.keys(sub).length > 0) out[k] = sub;
    }
  }
  return out;
}

/** The detail answer {transaction{...}} of row t -> the fields only the
 * detail has (bookedDate, postingDate, valueDate, archiveReference,
 * exchangeRate, ...), or null when the answer is not this row's detail. */
export function detailExtras(t: Transaction, answer: unknown): Record<string, unknown> | null {
  const d = isObj(answer) && isObj(answer.transaction) ? answer.transaction : null;
  const l = txOf(t.raw);
  const id = bankIdOf(t);
  if (!d || !l || id === null || d.id !== id) return null;
  return extraFields(l, d);
}

/** The row with raw.details set (the list item itself is kept as it is) and
 * the detail's archiveReference on the row. */
export function withDetails(t: Transaction, details: Record<string, unknown>): Transaction {
  const { detailsMissing: _drop, archiveReference: _old, ...rest } = t;
  const ref = details.archiveReference;
  const archiveReference = str(ref) && ref.trim() !== '' ? ref.trim() : typeof ref === 'number' && Number.isFinite(ref) ? String(ref) : null;
  return { ...rest, ...(archiveReference !== null ? { archiveReference } : {}), raw: { ...(isObj(t.raw) ? t.raw : {}), details } };
}

/** Saved rows (newest file first) -> our stable transaction id -> its
 * raw.details (the first one found); rows saved without details are
 * skipped. Rows saved before the stable ids (the bank's per-fetch id) never
 * match: their details are fetched once more. */
export function savedDetails(rows: unknown[]): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const r of rows) {
    if (!isObj(r) || !str(r.id) || out.has(r.id) || r.detailsMissing === true) continue;
    const d = isObj(r.raw) ? r.raw.details : undefined;
    if (isObj(d)) out.set(r.id, d);
  }
  return out;
}

/** Rows inside [from, to] by date, the first copy of each id. */
export function inPeriod(rows: Transaction[], from: string, to: string): Transaction[] {
  const seen = new Set<string>();
  return rows.filter((t) => t.date >= from && t.date <= to && (seen.has(t.id) ? false : (seen.add(t.id), true)));
}

/** credit card transactions answer {transactions[], links} -> Transaction[]:
 * date = transactionDate (the calls filter on it), amount = postedAmount
 * (signed: purchases, interest, cash negative, payments and refunds
 * positive; transactionAmount/billingAmount carry no sign), its currency,
 * text description, else the merchant name. */
export function toCardTransactions(answer: unknown, account: string): Transaction[] {
  const list = isObj(answer) ? answer.transactions : undefined;
  if (!Array.isArray(list)) throw new Error('Unexpected credit card transaction list from the bank.');
  return list.map((raw): Transaction => {
    if (!isObj(raw) || !str(raw.id) || !CARD_ID_RE.test(raw.id) || !str(raw.transactionDate) || !DAY_RE.test(raw.transactionDate)) {
      throw new Error('Unexpected credit card transaction list from the bank.');
    }
    let amount: number;
    try {
      amount = creditAmount(raw.postedAmount);
    } catch {
      throw new Error('Unexpected credit card transaction list from the bank.');
    }
    const m = isObj(raw.merchant) ? raw.merchant : {};
    return {
      id: raw.id, account, date: raw.transactionDate, amount,
      currency: (isObj(raw.postedAmount) && optStr(raw.postedAmount.currency)) || 'NOK',
      text: firstText(raw.description, m.merchantName, raw.type),
      raw, sourceFile: '',
    };
  });
}

/** links.first of a card answer ("...transactions?startDate=YYYY-MM-DD&endDate=...")
 * -> its startDate: the first day the card has data; null when absent. */
export function cardFirstDay(answer: unknown): string | null {
  const links = isObj(answer) ? answer.links : undefined;
  const first = isObj(links) ? links.first : undefined;
  if (!str(first)) return null;
  const u = parse(`${BASE}${first.startsWith('/') ? '' : '/'}${first}`);
  const d = u?.searchParams.get('startDate') ?? null;
  return d !== null && DAY_RE.test(d) && addDays(d, 0) === d ? d : null;
}

const pick = (o: Record<string, unknown>, keys: string[]): unknown => keys.map((k) => o[k]).find((v) => v !== undefined && v !== null);

/** authorizations answer {authorizations[]} -> reservations. The item shape
 * was never seen (empty in the explore session): an item is used only when
 * it has an id (authorizationId/id), a day (transactionDate/authorizationDate/
 * date, YYYY-MM-DD or an ISO time) and an {integer, fraction} amount
 * (postedAmount: signed; else billingAmount/transactionAmount/amount,
 * unsigned on the booked rows, so taken as money out). Ids get the prefix
 * `authorization-`. The rest is counted, not used (unrecognised; an answer
 * without an authorizations array counts 1). */
export function toCardAuthorizations(answer: unknown, account: string): { rows: Transaction[]; unrecognised: number } {
  const list = isObj(answer) ? answer.authorizations : undefined;
  if (!Array.isArray(list)) return { rows: [], unrecognised: 1 };
  const rows: Transaction[] = [];
  let unrecognised = 0;
  for (const raw of list) {
    try {
      if (!isObj(raw)) throw new Error('shape');
      const idv = pick(raw, ['authorizationId', 'id']);
      const id = typeof idv === 'number' && Number.isSafeInteger(idv) ? String(idv) : idv;
      const dayv = pick(raw, ['transactionDate', 'authorizationDate', 'date']);
      const day = str(dayv) ? /^(\d{4}-\d{2}-\d{2})(?:$|T)/.exec(dayv)?.[1] : undefined;
      if (!str(id) || !CARD_ID_RE.test(id) || !day) throw new Error('shape');
      let amount: number;
      let money: unknown;
      if (raw.postedAmount !== undefined && raw.postedAmount !== null) {
        money = raw.postedAmount;
        amount = creditAmount(money);
      } else {
        money = pick(raw, ['billingAmount', 'transactionAmount', 'amount']);
        amount = -Math.abs(creditAmount(money));
      }
      const m = isObj(raw.merchant) ? raw.merchant : {};
      rows.push({
        id: `authorization-${id}`, account, date: day, amount,
        currency: (isObj(money) && optStr(money.currency)) || 'NOK',
        text: firstText(raw.description, m.merchantName, raw.type),
        raw, sourceFile: '', reservation: true,
      });
    } catch {
      unrecognised++;
    }
  }
  return { rows, unrecognised };
}
