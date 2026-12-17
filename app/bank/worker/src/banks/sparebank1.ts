// SpareBank 1 (SpareBank 1 Sør-Norge; netbank on www.sparebank1.no).
// Notes: CLAUDE.md, Bank.
//
// Phase 1: login, isLoggedIn, logout, keepalive, accounts, eFaktura (list +
// open). Phase 2: transactions of deposit accounts (with one detail call
// per booked row) and of credit cards. Phase 3: paying eFakturas, one
// approval per invoice (readApproval / approveEFaktura / paymentReceipt;
// the pay job's #payEach drives them).
//
// Transactions (reference §4): accounts() keeps each listed account's
// bank key (deposit) or card account id (credit card). Deposit: windows of
// at most 3 calendar months, rows get our stable id (the bank's id is new on
// every fetch: sparebank1-api.ts toDepositRows, numbered over the whole period), each row once, kept inside
// [from, to], PENDING = reservation; then the detail of each booked row
// (called with the bank's id of this fetch), its extra fields under
// raw.details, archiveReference on the row: details already saved (an
// earlier fetch's files for that account) are reused by our id, the rest fetched one at a time, at
// most one call per DETAIL_PACE_MS; a failing detail leaves the row without
// them (detailsMissing, so the next fetch tries again); 3 failures in a row
// stop the detail calls for that fetch. Card: 2-month windows, newest
// first; links.first says where the card's data starts, so windows before
// it are not asked for (Fetch all's history from 2000 costs little); the
// authorizations (reservations) are read when the period reaches today.
// A long fetch reloads the overview (keepalive) every keepalive interval.
//
// Everything banking is on one host with cookie sessions (no bearer). The
// API calls are in-page fetches from the bank tab (same origin, the page's
// cookies, redirect: 'manual'), with the API version's Accept/Content-Type
// and the page's CSRF token (SB1.config.server.xcsrftoken), as the
// netbank's own apps send them.
//
// Login: the direct BankID login URL -> app.bankid.no (national id, then
// the BankID app with a code word: read from BankID's /oidc/v1/fallback
// answer, else from the page) -> the agreement picker (velg-avtale, which
// continues by itself with one bank) -> /{bank}/nettbank-privat/oversikt.
//
// Session (SB1.config.global): idle logout after 900 s, hard limit 3600 s.
// Keepalive = a reload of the overview every 300 s (no dedicated extend call
// was seen; the idle dialog's script was blocked in the explore session);
// maxSessionMinutes 60 so the worker logs out when the bank would anyway.
//
// eFaktura approval (reference §6.1; sparebank1-api.ts has the calls):
// readApproval() = the invoice's GET and the page's account list as one
// signing line (touches nothing). approveEFaktura(): on the invoice's page
// the same read again (must give exactly the text the job compared, else
// SigningNotStartedError), then initiateApproval (the payment may be done
// from here on: plain errors). NO_SIGNING_REQUIRED = approved by that call.
// SIGNING_REQUIRED: the tab to the bank's sign service -> BankID: the text
// BankID will show in the app (its /oidc/v1/authorization answer) must say
// this invoice's amount before the national id is typed, then the code word
// as bankid-waiting -> back on efaktura/signering-fullfort -> our own
// confirmApproval with the jwt (kept in memory only: the netbank page never
// gets it, so its own completion step cannot confirm anything). Any failure
// after initiateApproval leaves BankID / the sign service for the invoice's
// page. paymentReceipt() = each invoice's GET (PROCESSED = paid); it never
// navigates away from a signing flow.
//
// Console log (never values): `sparebank1: logged in`, `sparebank1:
// session lived N min (cause)`, keepalive skips, approvals without signing.
import { accountKeyOf, activeConfigured, isAccountNumber, isIgnored, mergeAccounts } from '../accounts.ts';
import type { BankAccount } from '../accounts.ts';
import { openHotelUrl } from '../efaktura-sites.ts';
import { EINVOICE_ID_RE } from '../invoices.ts';
import { osloToday, parseSigningText, SigningNotStartedError, toOre } from '../payments.ts';
import type { BankFactory, BankingSolution, Emit, Feature, PaymentItem, SessionInfo, SigningPage } from '../types.ts';
import { savedTransactions } from '../store.ts';
import { addDays } from '../sync.ts';
import type { Transaction } from '../types.ts';
import { BankError, CODE_WORD_SELECTOR, fillNationalId, nationalIdField, readCodeWord, watchCodeWord } from './bankid.ts';
import {
  ACCOUNTS_PATH, ACCOUNTS_VERSION, AGREEMENT_PATH, AGREEMENT_VERSION, apiHeaders, cleanCsrf,
  CREDIT_PATH, CREDIT_VERSION, DEFAULT_SEGMENT, EFAKTURA_LIST_PATH, EFAKTURA_LIST_VERSION, HOST, hotelUrlFrom, INVOICE_URL_VERSION,
  invoiceUrlPath, loginUrl, logoutUrl, overviewUrl, segmentOf, sessionVerdict, stageOf, toAccounts,
  toCreditAccounts, toEFakturas,
  bankIdOf, CARD_TRANSACTIONS_VERSION, cardAuthorizationsPath, cardFirstDay, cardTransactionsPath, creditIds, depositTransactionsPath,
  detailExtras, detailsPath, DETAILS_VERSION, inPeriod, monthWindows, osloDay, savedDetails, toCardAuthorizations,
  toCardTransactions, toDepositRows, TRANSACTIONS_VERSION, wantsDetails, withDetails,
  approvalBody, approvalFrom, approvalLine, approvalText, bankIdStatement, canPayFrom, confirmApprovalPath, efakturaPageUrl,
  initiateApprovalPath, INVOICE_VERSION, invoicePath, isAuthorizationResponse, isDuplicateAnswer, isSigningDone, PAY_ACCOUNTS_PATH,
  PAY_ACCOUNTS_VERSION, receiptItemOf, SIGN_HOST, signingDoneUrl, statementAmountOre, toBankInvoice,
} from './sparebank1-api.ts';
import type { Answer } from './sparebank1-api.ts';

const STEP_MS = 30_000;
const LOGIN_STEP_MS = 60_000;
const BANKID_WAIT_MS = 3 * 60_000;
const CODE_WORD_WAIT_MS = 20_000;
const AGREEMENT_WAIT_MS = 20_000;
const STATEMENT_WAIT_MS = 20_000;
const PROCESSED_POLLS = 5;
const UNTOUCHED_READS = 5;
export const IDLE_LOGOUT_MS = 900_000;
export const MAX_SESSION_MS = 3_600_000;
// At most ~4 API calls a second during a transactions fetch.
export const DETAIL_PACE_MS = 250;
const DETAIL_FAILURES_STOP = 3;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const WAITING_MESSAGE = 'Approve in the BankID app. Check that it shows the same words.';

const notLoggedIn = (): SessionInfo => ({ loggedIn: false, expiresAt: null, bankSessionId: null });

/** The bank's own idle logout (last page load + 900 s), never past its hard limit (login + 3600 s). */
export function expiresAt(lastLoad: number, loginAt: number | null): number {
  const idle = lastLoad + IDLE_LOGOUT_MS;
  return loginAt === null ? idle : Math.min(idle, loginAt + MAX_SESSION_MS);
}

export function sessionLivedLine(ms: number, cause: string): string {
  return `sparebank1: session lived ${(ms / 60_000).toFixed(1)} min (${cause})`;
}

function where(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return 'no page';
  }
}

// What the login wait sees on the BankID page and in the bank tab.
export type LoginState = { stage: ReturnType<typeof stageOf>; cancelled: boolean; error: boolean; agreementSinceMs: number | null; sawBankId: boolean };
/** One look during the wait for the BankID app: done, a clear failure, or keep waiting. */
export function loginStep(s: LoginState): 'ok' | 'declined' | 'bankid-error' | 'cancelled' | 'agreement-choice' | 'timed-out-page' | 'wait' {
  if (s.stage === 'overview') return 'ok';
  if (s.stage === 'bankid' && s.cancelled) return 'declined';
  if (s.stage === 'bankid' && s.error) return 'bankid-error';
  if (s.stage === 'timed-out') return 'timed-out-page';
  if (s.sawBankId && s.stage === 'public') return 'cancelled';
  if (s.stage === 'agreement' && s.agreementSinceMs !== null && s.agreementSinceMs >= AGREEMENT_WAIT_MS) return 'agreement-choice';
  return 'wait';
}

export const sparebank1Factory: BankFactory = ({ page, connection, fnr, dataDir }) => {
  let segment = DEFAULT_SEGMENT; // the bank's path segment, from the overview URL we land on
  let lastLoad = Date.now();
  let loginAt: number | null = null;
  let keys: Map<string, string> | null = null; // account digits -> the bank's account key (deposit transactions)
  let cards: Map<string, string> | null = null; // card number digits -> the card account id (card transactions)
  const cardFirst = new Map<string, string>(); // card number digits -> links.first startDate (its oldest data)
  // eFakturas this worker's approval succeeded for (the bank answered OK): only
  // their PROCESSED status is read as paid by us (receiptItemOf).
  const approvedHere = new Set<string>();
  let lastCall = 0;

  const step = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof BankError || (e instanceof Error && e.message === 'Not logged in.')) throw e;
      const timedOut = e instanceof Error && e.name === 'TimeoutError';
      throw new BankError(`${what}: ${timedOut ? 'timed out' : 'failed'} (on ${where(page.url())}).`);
    }
  };
  const stage = () => stageOf(page.url());
  const onBankPage = () => ['overview', 'netbank'].includes(stage());
  const info = (): SessionInfo => ({ loggedIn: true, expiresAt: expiresAt(lastLoad, loginAt), bankSessionId: null });
  const sessionGone = (cause: string) => {
    keys = null;
    cards = null;
    if (loginAt !== null) console.log(sessionLivedLine(Date.now() - loginAt, cause));
    loginAt = null;
  };

  // SB1.config.user.userLoggedIn on a netbank page (false only when the page says so).
  const pageSaysLoggedIn = async (): Promise<boolean> => await page.evaluate(() => {
    const w = window as unknown as { SB1?: { config?: { user?: { userLoggedIn?: unknown } } } };
    return w.SB1?.config?.user?.userLoggedIn !== false;
  }).catch(() => true);
  const csrf = async (): Promise<string | null> => cleanCsrf(await page.evaluate(() => {
    const w = window as unknown as { SB1?: { config?: { server?: { xcsrftoken?: unknown } } } };
    return w.SB1?.config?.server?.xcsrftoken ?? null;
  }).catch(() => null));

  // One in-page GET on the bank's origin. Never logs the answer.
  const apiGet = async (path: string, version: number, what: string): Promise<Answer> => {
    if (!onBankPage()) throw new BankError(`The bank page went away during the ${what}.`);
    const headers = apiHeaders(version, await csrf());
    try {
      return await page.evaluate(async (q) => {
        const res = await fetch(q.path, { method: 'GET', headers: q.headers, credentials: 'same-origin', redirect: 'manual' });
        const contentType = res.headers.get('content-type') ?? '';
        let body: unknown = null;
        if (/json/i.test(contentType)) {
          try { body = await res.json(); } catch { /* not JSON */ }
        }
        return { status: res.status, type: res.type, contentType, body };
      }, { path, headers });
    } catch {
      throw new BankError(`Could not reach the bank's API (${what}).`);
    }
  };
  // One in-page POST with a JSON body (the eFaktura approval calls). The
  // caller checks the page first: a throw from here means the request may
  // have been sent. Never logs the body or the answer.
  const apiPost = async (path: string, version: number, body: unknown, what: string): Promise<Answer> => {
    const headers = apiHeaders(version, await csrf());
    try {
      return await page.evaluate(async (q) => {
        const res = await fetch(q.path, { method: 'POST', headers: q.headers, body: q.body, credentials: 'same-origin', redirect: 'manual' });
        const contentType = res.headers.get('content-type') ?? '';
        let answer: unknown = null;
        if (/json/i.test(contentType)) {
          try { answer = await res.json(); } catch { /* not JSON */ }
        }
        return { status: res.status, type: res.type, contentType, body: answer };
      }, { path, headers, method: 'POST', body: JSON.stringify(body) });
    } catch {
      throw new BankError(`Could not reach the bank's API (${what}): its outcome is unknown.`);
    }
  };
  // An API answer that must be a JSON 200; a logged-out answer -> "Not logged in.".
  const apiJson = async (path: string, version: number, what: string): Promise<unknown> => {
    const a = await apiGet(path, version, what);
    const v = sessionVerdict(a);
    if (v === 'out') {
      sessionGone(`${what} found the session gone`);
      throw new Error('Not logged in.');
    }
    if (a.status !== 200) throw new BankError(`The bank answered ${a.status} for the ${what}.`);
    return a.body;
  };

  const goOverview = async (what: string): Promise<void> => {
    await step(what, () => page.goto(overviewUrl(segment), { timeout: STEP_MS }));
    lastLoad = Date.now();
  };
  // After a navigation to the overview: logged in, or the session is gone.
  const landed = async (cause: string): Promise<SessionInfo> => {
    if (stage() === 'overview' && await pageSaysLoggedIn()) return info();
    sessionGone(cause);
    return notLoggedIn();
  };
  // A probe from a netbank page (no navigation): 'in', 'out' or 'unknown'.
  const probe = async (): Promise<'in' | 'out' | 'unknown'> => {
    if (!onBankPage()) return 'unknown';
    try {
      return sessionVerdict(await apiGet(AGREEMENT_PATH, AGREEMENT_VERSION, 'session check'));
    } catch {
      return 'unknown';
    }
  };
  const requireSession = async (what: string): Promise<void> => {
    if (onBankPage()) {
      const v = await probe();
      if (v === 'in') return;
      if (v === 'out') {
        sessionGone(`${what.toLowerCase()} found the session gone`);
        throw new Error('Not logged in.');
      }
    }
    await goOverview(what);
    if (!(await landed(`${what.toLowerCase()} found no overview`)).loggedIn) throw new Error('Not logged in.');
  };

  // One API call of a transactions fetch: paced, and the session kept
  // alive (an overview reload) once the last page load is a keepalive
  // interval old.
  const keepaliveMs = (connection.keepaliveSeconds ?? 300) * 1000;
  const paced = async (path: string, version: number, what: string): Promise<unknown> => {
    if (Date.now() - lastLoad >= keepaliveMs) {
      const s = await solution.keepalive();
      if (!s.loggedIn) throw new Error('Not logged in.');
    }
    const wait = lastCall + DETAIL_PACE_MS - Date.now();
    if (wait > 0) await page.waitForTimeout(wait);
    lastCall = Date.now();
    return await apiJson(path, version, what);
  };
  const isNotLoggedIn = (e: unknown): boolean => e instanceof Error && e.message === 'Not logged in.';

  const depositTransactions = async (account: string, key: string, from: string, to: string): Promise<Transaction[]> => {
    const bodies: unknown[] = [];
    let errors = 0;
    for (const w of monthWindows(from, to, 3)) {
      const body = await paced(depositTransactionsPath(key, w.from, w.to), TRANSACTIONS_VERSION, 'transaction list');
      const e = (body as { errors?: unknown } | null)?.errors;
      if (Array.isArray(e)) errors += e.length;
      bodies.push(body);
    }
    if (errors > 0) console.log(`sparebank1: the transaction list answered with ${errors} error entries`);
    // Ids (and twins' running numbers) over the whole period, each row once.
    const rows = inPeriod(toDepositRows(bodies, account), from, to);
    let saved = new Map<string, Record<string, unknown>>();
    try {
      if (dataDir !== undefined) saved = savedDetails(savedTransactions(dataDir, connection.id, account, from, to));
    } catch {
      console.log('sparebank1: saved transactions could not be read, fetching every detail');
    }
    let reused = 0, fetched = 0, missing = 0, failuresInRow = 0;
    const out: Transaction[] = [];
    for (const t of rows) {
      if (!wantsDetails(t)) {
        out.push(t);
        continue;
      }
      const have = saved.get(t.id);
      if (have) {
        out.push(withDetails(t, have));
        reused++;
        continue;
      }
      if (failuresInRow >= DETAIL_FAILURES_STOP) {
        out.push({ ...t, detailsMissing: true });
        missing++;
        continue;
      }
      try {
        const extras = detailExtras(t, await paced(detailsPath(bankIdOf(t)!), DETAILS_VERSION, 'transaction details'));
        if (extras === null) throw new Error('Not this row\'s details.');
        out.push(withDetails(t, extras));
        fetched++;
        failuresInRow = 0;
      } catch (e) {
        if (isNotLoggedIn(e)) throw e;
        out.push({ ...t, detailsMissing: true });
        missing++;
        failuresInRow++;
      }
    }
    console.log(`sparebank1: ${rows.length} transactions, details fetched ${fetched}, reused ${reused}, missing ${missing}`);
    return out;
  };

  const cardTransactions = async (number: string, account: string, id: string, from: string, to: string): Promise<Transaction[]> => {
    const all: Transaction[] = [];
    let skipped = 0;
    for (const w of monthWindows(from, to, 2)) {
      const first = cardFirst.get(number);
      if (first !== undefined && w.to < first) {
        skipped++;
        continue;
      }
      const body = await paced(cardTransactionsPath(id, w.from, w.to), CARD_TRANSACTIONS_VERSION, 'credit card transactions');
      const f = cardFirstDay(body);
      if (f !== null) cardFirst.set(number, f);
      all.push(...toCardTransactions(body, account));
    }
    if (skipped > 0) console.log(`sparebank1: ${skipped} card windows before the card's first data not asked for`);
    if (to >= addDays(osloDay(Date.now()), -1)) {
      try {
        const r = toCardAuthorizations(await paced(cardAuthorizationsPath(id), CARD_TRANSACTIONS_VERSION, 'credit card reservations'), account);
        if (r.unrecognised > 0) console.log(`sparebank1: ${r.unrecognised} card reservations in a shape not seen before, ignored`);
        all.push(...r.rows);
      } catch (e) {
        if (isNotLoggedIn(e)) throw e;
        console.log('sparebank1: card reservations could not be read, left out');
      }
    }
    return inPeriod(all, from, to);
  };

  // BankID's app flow after a navigation that leads to app.bankid.no (login
  // and eFaktura signing): the national id field (or, already known to
  // BankID, straight on), then the code word (heard(): BankID's
  // /oidc/v1/fallback answer, else the page) as bankid-waiting. left(): the
  // tab already left BankID for where the flow ends (nothing more to do).
  const bankIdApp = async (emit: Emit, id: string, heard: () => string | null, left: () => boolean): Promise<void> => {
    const deadline = Date.now() + LOGIN_STEP_MS;
    let field: Awaited<ReturnType<typeof nationalIdField>> = null;
    for (;;) {
      if (left()) break;
      if (stage() === 'bankid') {
        field = await nationalIdField(page.frames());
        if (field) break;
        if (await page.locator(CODE_WORD_SELECTOR).isVisible().catch(() => false)) break;
      }
      if (Date.now() > deadline) throw new BankError(`Timed out waiting for BankID (on ${where(page.url())}).`);
      await page.waitForTimeout(500);
    }
    if (field) {
      await step('Filling in the national id', () => fillNationalId(field!, id, STEP_MS));
    }

    if (!left()) {
      // The code word: the fallback answer, else the page (shared, bankid.ts).
      const word = await readCodeWord(page, heard, () => stage() === 'bankid', CODE_WORD_WAIT_MS);
      if (word === null) console.log('sparebank1: no BankID code word seen, waiting for the app anyway');
      emit({ type: 'bankid-waiting', ...(word !== null ? { referenceWord: word } : {}), message: WAITING_MESSAGE });
    }
  };

  // In BankID or the bank's sign service: nothing may navigate the tab.
  const inSigningFlow = () => stage() === 'bankid' || stage() === 'signing';
  const readInvoice = async (id: string) => toBankInvoice(await apiJson(invoicePath(id), INVOICE_VERSION, 'eFaktura'), id);
  // After a failure in the approval flow: off BankID / the sign service (an
  // approval left there can never come back to be confirmed), best effort.
  const leaveSigning = async (id: string): Promise<void> => {
    if (!inSigningFlow()) return;
    await page.goto(efakturaPageUrl(segment, id), { timeout: STEP_MS }).then(() => { lastLoad = Date.now(); }, () => {});
  };

  // The approval of one eFaktura after initiateApproval asked for signing:
  // the sign service -> BankID (its text must say this amount before the
  // national id is typed) -> back on signering-fullfort -> confirmApproval.
  const signApproval = async (item: PaymentItem, signingUrl: string, jwt: string, abort: boolean, emit: Emit): Promise<void> => {
    const id = fnr();
    if (!/^\d{11}$/.test(id)) throw new BankError('The fødselsnummer file does not hold 11 digits. Set it again (dev-up.sh asks for it).');
    let statement: string | null = null;
    let heardStatement = false;
    const authorization = page.waitForResponse((r) => isAuthorizationResponse(r.url(), r.request().method()), { timeout: LOGIN_STEP_MS + STATEMENT_WAIT_MS });
    authorization.then(async (r) => { statement = bankIdStatement(await r.json().catch(() => null)); heardStatement = true; }, () => { heardStatement = true; });
    const heard = watchCodeWord(page, LOGIN_STEP_MS + STATEMENT_WAIT_MS + CODE_WORD_WAIT_MS);

    // The netbank page's own signing keys (its jwt): gone before the tab
    // goes to sign, so the page's completion step cannot confirm anything.
    // Not cleared: stop here. The bank answered SIGNING_REQUIRED (nothing
    // approved by that call) and nothing of the signing has started, so
    // nothing can be approved: SigningNotStartedError.
    const cleared = await page.evaluate(() => {
      for (const k of Object.keys(sessionStorage)) if (k.startsWith('@pm-betaling/SIGN_EFAKTURA')) sessionStorage.removeItem(k);
      return true;
    }).catch(() => false);
    if (cleared !== true) throw new SigningNotStartedError('The netbank page\'s signing keys could not be cleared: stopped before the signing, nothing was confirmed.');
    await step('Opening the signing', () => page.goto(signingUrl, { timeout: LOGIN_STEP_MS }));
    // What BankID will ask the owner to approve: this invoice's amount, before anything is typed.
    const statementBy = Date.now() + STATEMENT_WAIT_MS;
    while (!heardStatement && Date.now() < statementBy && inSigningFlow()) await page.waitForTimeout(250);
    const want = toOre(item.amount);
    const shown = statementAmountOre(statement);
    if (want === null || shown === null || shown !== want) {
      throw new BankError(statement === null
        ? 'BankID\'s text for this approval was not seen: stopped before BankID.'
        : 'BankID\'s text does not show this invoice\'s amount: stopped before BankID.');
    }
    await bankIdApp(emit, id, heard, () => isSigningDone(page.url()));

    // The app approval, then the sign service sends the tab back.
    const waitEnd = Date.now() + BANKID_WAIT_MS;
    for (;;) {
      if (isSigningDone(page.url())) break;
      const st = stage();
      const visible = async (sel: string) => await page.locator(sel).isVisible().catch(() => false);
      if (st === 'bankid' && await visible('#authenticationdevicechallengecancelledpage')) throw new BankError('The approval was declined in the BankID app.');
      if (st === 'bankid' && await visible('#errorpage')) throw new BankError('BankID showed an error page.');
      if (st === 'signing' && await visible('#errordiv')) throw new BankError('SpareBank 1\'s signing service says the signing ended, was cancelled or failed.');
      if (st !== 'bankid' && st !== 'signing') throw new BankError(`The signing ended somewhere else (on ${where(page.url())}).`);
      if (Date.now() > waitEnd) {
        throw new BankError(st === 'bankid' ? 'Timed out waiting for the BankID app approval.' : `Timed out waiting for the signing to finish (on ${where(page.url())}).`);
      }
      await page.waitForTimeout(500);
    }
    await step('Waiting for the netbank', () => page.waitForLoadState('load', { timeout: STEP_MS }));
    lastLoad = Date.now();
    const a = await apiPost(confirmApprovalPath(item.eInvoiceId, abort), INVOICE_VERSION, { signingProvider: 'WEB_CLIENT', jwt }, 'approval confirmation');
    if (a.status < 200 || a.status >= 300) throw new BankError(`The bank answered ${a.status} when the signed approval was confirmed.`);
    approvedHere.add(item.eInvoiceId);
  };

  const solution: BankingSolution = {
    id: 'sparebank1',
    // payments: eFakturas one at a time (readApproval / approveEFaktura).
    features: () => new Set<Feature>(['transactions', 'keepalive', 'eFaktura', 'payments']),
    keepaliveSeconds: 300,
    maxSessionMinutes: 60,
    // BankID's hosts come from allowlist/bankid.txt, the hotels from efaktura.txt.
    // sign.sparebank1.no: the eFaktura approval's signing.
    allowlist: () => [HOST, 'cdn.sparebank1.no', SIGN_HOST],

    async isLoggedIn() {
      // Never navigate away from BankID or the sign service (a login or a signing by hand in noVNC).
      if (inSigningFlow()) {
        console.log(`sparebank1: status check without reload, page on ${where(page.url())}`);
        return notLoggedIn();
      }
      const v = await probe();
      if (v === 'in') return info();
      if (v === 'out') {
        sessionGone('status found the session gone');
        return notLoggedIn();
      }
      await goOverview('Opening the netbank');
      return await landed('status found no overview');
    },

    async login(emit) {
      if (stage() !== 'bankid') {
        const now = await solution.isLoggedIn();
        if (now.loggedIn) {
          emit({ type: 'progress', message: 'Already logged in.' });
          return now;
        }
      }
      const id = fnr(); // its own error ("No fødselsnummer file ...")
      if (!/^\d{11}$/.test(id)) throw new BankError('The fødselsnummer file does not hold 11 digits. Set it again (dev-up.sh asks for it).');

      // The code word comes in BankID's /oidc/v1/fallback answer, after the national id.
      const heard = watchCodeWord(page, LOGIN_STEP_MS + CODE_WORD_WAIT_MS);

      await step('Opening BankID', () => page.goto(loginUrl(), { timeout: LOGIN_STEP_MS }));
      await bankIdApp(emit, id, heard, () => stage() === 'overview');

      // The app approval, then the agreement picker, then the overview.
      const waitEnd = Date.now() + BANKID_WAIT_MS;
      let agreementSince: number | null = null;
      let sawBankId = stage() === 'bankid';
      for (;;) {
        const st = stage();
        if (st === 'bankid') sawBankId = true;
        if (st === 'agreement') agreementSince ??= Date.now();
        else agreementSince = null;
        const visible = async (sel: string) => st === 'bankid' && await page.locator(sel).isVisible().catch(() => false);
        const r = loginStep({
          stage: st, sawBankId,
          cancelled: await visible('#authenticationdevicechallengecancelledpage'),
          error: await visible('#errorpage'),
          agreementSinceMs: agreementSince === null ? null : Date.now() - agreementSince,
        });
        if (r === 'ok') break;
        if (r === 'declined') throw new BankError('The login was declined in the BankID app.');
        if (r === 'bankid-error') throw new BankError('BankID showed an error page.');
        if (r === 'cancelled') throw new BankError('The BankID login was cancelled (back on the bank\'s start page).');
        if (r === 'timed-out-page') throw new BankError('SpareBank 1 showed its session timeout page.');
        if (r === 'agreement-choice') throw new BankError('SpareBank 1 asks to choose an agreement or bank (velg-avtale): choose it by hand in noVNC, then check the status.');
        if (Date.now() > waitEnd) {
          throw new BankError(st === 'bankid' ? 'Timed out waiting for the BankID app approval.' : `Timed out waiting for the netbank (on ${where(page.url())}).`);
        }
        await page.waitForTimeout(500);
      }
      await step('Waiting for the netbank to load', () => page.waitForLoadState('load', { timeout: STEP_MS }));
      segment = segmentOf(page.url()) ?? segment;
      lastLoad = Date.now();
      if (!(await pageSaysLoggedIn())) throw new BankError('The netbank page says it is not logged in.');
      loginAt = Date.now();
      console.log('sparebank1: logged in');
      return info();
    },

    // A reload of the overview, never while the tab is at BankID or the sign service.
    async keepalive() {
      if (inSigningFlow()) {
        console.log(`sparebank1: keepalive skipped, page on ${where(page.url())}`);
        return loginAt !== null ? info() : notLoggedIn();
      }
      await goOverview('Keepalive');
      return await landed('keepalive found no overview');
    },

    // SB1.config.urls.logOut; then a probe from where it landed must not say logged in.
    async logout() {
      sessionGone('signed out');
      await step('Logging out', () => page.goto(logoutUrl(segment), { timeout: 20_000, waitUntil: 'commit' }));
      await page.waitForLoadState('load', { timeout: 10_000 }).catch(() => {});
      if (stage() === 'overview') throw new BankError('Still on the netbank after logging out.');
      if (stage() !== 'bankid' && stage() !== 'other') {
        const a = await page.evaluate(async (q) => {
          try {
            const res = await fetch(q.path, { headers: q.headers, credentials: 'same-origin', redirect: 'manual' });
            return { status: res.status, type: res.type, contentType: res.headers.get('content-type') ?? '' };
          } catch {
            return null;
          }
        }, { path: AGREEMENT_PATH, headers: apiHeaders(AGREEMENT_VERSION, null) }).catch(() => null);
        if (a && sessionVerdict(a) === 'in') throw new BankError('The bank still answers as logged in after the logout.');
      }
    },

    // Every deposit account (accounts API) and every credit card (credit
    // API, by its card number), merged with the config (mergeAccounts:
    // ignored ones left out, config names over the bank's). A card list that
    // cannot be read leaves the cards out, unless a configured account is
    // then missing.
    async accounts() {
      await requireSession('Opening the netbank');
      const deposits = toAccounts(await apiJson(ACCOUNTS_PATH, ACCOUNTS_VERSION, 'account list'));
      keys = deposits.keys;
      const bank: BankAccount[] = [...deposits.accounts];
      const cardIds = new Map<string, string>();
      try {
        const credit = await apiJson(CREDIT_PATH, CREDIT_VERSION, 'credit card list');
        const ids = creditIds(credit);
        for (const c of toCreditAccounts(credit)) {
          const d = accountKeyOf(c.number);
          if (bank.some((b) => accountKeyOf(b.number) === d)) continue;
          bank.push(c);
          const id = ids.get(d);
          if (id !== undefined) cardIds.set(d, id);
        }
      } catch (e) {
        if (isNotLoggedIn(e)) throw e;
        const missing = activeConfigured(connection.accounts).some((c) => !bank.some((b) => accountKeyOf(b.number) === accountKeyOf(c.number)));
        if (missing) throw e;
        console.log('sparebank1: the credit card list could not be read, cards left out');
      }
      // Ignored accounts get no key: transactions() cannot reach them under any spelling.
      for (const c of connection.accounts) {
        if (c.ignore !== true) continue;
        keys.delete(accountKeyOf(c.number));
        cardIds.delete(accountKeyOf(c.number));
      }
      cards = cardIds;
      return mergeAccounts(bank, connection.accounts);
    },

    // Only an account number (accounts.ts isAccountNumber) the bank listed
    // (accounts()), never one ignored in the config; keys by accountKeyOf.
    async transactions(account, from, to) {
      if (!DAY_RE.test(from) || !DAY_RE.test(to) || from > to) throw new BankError('Bad period.');
      if (!isAccountNumber(account)) throw new BankError(`Account ${account} is not an account number.`);
      if (isIgnored(connection.accounts, account)) throw new BankError(`Account ${account} is ignored in the config.`);
      const d = accountKeyOf(account);
      await requireSession('Opening the netbank');
      if (!keys?.has(d) && !cards?.has(d)) await solution.accounts();
      const key = keys?.get(d);
      if (key !== undefined) return await depositTransactions(account, key, from, to);
      const card = cards?.get(d);
      if (card !== undefined) return await cardTransactions(d, account, card, from, to);
      throw new BankError(`Account ${account} was not found at the bank.`);
    },

    async eFakturas() {
      await requireSession('Opening the netbank');
      return toEFakturas(await apiJson(EFAKTURA_LIST_PATH, EFAKTURA_LIST_VERSION, 'eFaktura list'));
    },

    // invoice-url/{id} -> {url} (a one-time hotel URL with a token, never
    // logged), opened in a new tab like the page's "Se eFaktura".
    async openEFaktura(id) {
      if (!EINVOICE_ID_RE.test(id)) throw new Error('Bad eInvoice id from the bank.');
      await requireSession('Opening the netbank');
      const body = await apiJson(invoiceUrlPath(id), INVOICE_URL_VERSION, 'eFaktura');
      return await openHotelUrl(page, hotelUrlFrom(body));
    },

    // The bank's data for approving this invoice (its GET, and whether the
    // page's account list offers the account to pay from) as one signing
    // line and its text. Touches nothing.
    async readApproval(item) {
      if (!EINVOICE_ID_RE.test(item.eInvoiceId)) throw new BankError('Bad eInvoice id.');
      if (inSigningFlow()) throw new BankError(`The bank tab is in a signing flow (on ${where(page.url())}).`);
      await requireSession('Opening the netbank');
      const inv = await readInvoice(item.eInvoiceId);
      const fromOk = canPayFrom(await apiJson(PAY_ACCOUNTS_PATH, PAY_ACCOUNTS_VERSION, 'account list'), item.fromAccount);
      const text = approvalText(approvalLine(item, inv, fromOk, osloToday(new Date())));
      const parsed = parseSigningText(text);
      return { text, lines: parsed.lines, unknown: parsed.unknown, data: { signingRequired: inv.signingRequired } } satisfies SigningPage;
    },

    async approveEFaktura(item, checked, emit, _ask, hooks) {
      const id = item.eInvoiceId;
      approvedHere.delete(id);
      // After a 4xx: the invoice read back still NEW and unchanged (no
      // updatedPaymentDetails) is the only proof the bank did not take it.
      // Read UNTOUCHED_READS times about a second apart: every read must say so.
      const untouched = async (): Promise<boolean> => {
        for (let i = 0; i < UNTOUCHED_READS; i++) {
          if (i > 0) await page.waitForTimeout(1_000);
          try {
            const now = await readInvoice(id);
            if (now.status !== 'NEW' || now.updated) return false;
          } catch {
            return false;
          }
        }
        return true;
      };
      // Before anything is sent: on the invoice's page, the bank's data unchanged.
      let body: ReturnType<typeof approvalBody>;
      try {
        if (!EINVOICE_ID_RE.test(id)) throw new BankError('Bad eInvoice id.');
        if (inSigningFlow()) throw new BankError(`The bank tab is in a signing flow (on ${where(page.url())}).`);
        await requireSession('Opening the netbank');
        await step('Opening the eFaktura', () => page.goto(efakturaPageUrl(segment, id), { timeout: STEP_MS }));
        lastLoad = Date.now();
        const again = await solution.readApproval!(item);
        if (again.text !== checked.text) throw new BankError('The bank\'s data for this invoice changed since it was checked.');
        const signingRequired = (again.data as { signingRequired?: unknown } | undefined)?.signingRequired === true;
        body = approvalBody(item, osloToday(new Date()), signingRequired, signingDoneUrl(segment));
        if (!onBankPage()) throw new BankError(`The bank page went away (on ${where(page.url())}).`);
      } catch (e) {
        throw new SigningNotStartedError(`${e instanceof Error ? e.message : String(e)} Nothing was sent to the bank.`);
      }

      // initiateApproval: from here the outcome may be "paid".
      let abort = true;
      try {
        let a = await apiPost(initiateApprovalPath(id, abort), INVOICE_VERSION, body, 'approval');
        if (a.status >= 400 && a.status < 500 && isDuplicateAnswer(a.body)) {
          // The bank refused it as a possible duplicate: the owner decides.
          if (!(await untouched())) throw new BankError('The bank warned of a duplicate payment, and the invoice no longer reads as untouched: its outcome is unknown.');
          if (!(await hooks.confirmDuplicate(item))) throw new SigningNotStartedError('The bank warned of a duplicate payment and it was not confirmed: not approved.');
          if (!onBankPage()) throw new SigningNotStartedError(`The bank page went away (on ${where(page.url())}): not approved.`);
          abort = false;
          a = await apiPost(initiateApprovalPath(id, abort), INVOICE_VERSION, body, 'approval');
        }
        // A refusal, when the invoice reads back untouched: not approved.
        if (a.status >= 400 && a.status < 500) {
          if (await untouched()) throw new SigningNotStartedError(`The bank refused the approval (${a.status}).`);
          throw new BankError(`The bank answered ${a.status} for the approval, and the invoice no longer reads as untouched: its outcome is unknown.`);
        }
        if (a.status < 200 || a.status >= 300) throw new BankError(`The bank answered ${a.status} for the approval.`);
        const approval = approvalFrom(a.body);
        if (approval.signing === 'none') {
          approvedHere.add(id);
          console.log('sparebank1: approved without signing (the bank asked for none)');
        } else await signApproval(item, approval.signingUrl, approval.jwt, abort, emit);
      } catch (e) {
        await leaveSigning(id);
        throw e;
      }
      // Give the bank a moment to show it (the receipt reads the status
      // next): while it still says NEW, look again, at most PROCESSED_POLLS times.
      for (let i = 0; i < PROCESSED_POLLS; i++) {
        const now = await readInvoice(id).catch(() => null);
        if (now === null || now.status !== 'NEW') break;
        await page.waitForTimeout(1_000);
      }
    },

    // Each invoice's GET: PROCESSED = paid (receiptItemOf). Never away from a signing flow.
    async paymentReceipt(r) {
      if (inSigningFlow()) throw new BankError(`The bank tab is in a signing flow (on ${where(page.url())}): the outcome is read later.`);
      await requireSession('Opening the netbank');
      const out = [];
      const today = osloToday(new Date());
      for (const it of r.items) out.push(receiptItemOf(it, await readInvoice(it.eInvoiceId), approvedHere.has(it.eInvoiceId), today));
      return out;
    },
  };
  return solution;
};
