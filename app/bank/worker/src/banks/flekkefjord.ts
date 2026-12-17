// Flekkefjord Sparebank (TietoEvry/EDB "RetailOnline" netbank, bank 3030,
// bank.flekkefjordsparebank.no).
// Pure parts in flekkefjord-api.ts. Notes: CLAUDE.md, Bank.
//
// Phase 1: login, isLoggedIn, keepalive, logout, accounts, transactions
// (with the details of every row), eFaktura (list + open). Phase 2:
// manual payments, one BankID signing per payment (the payManual job's
// #payEach: registerManualPayments / readApproval / approveManual /
// paymentReceipt), and eFaktura approval built from the JS
// (approveEFaktura) but NOT reported as feature payments until one real
// approval is recorded (features() below).
//
// Payments (§6): registering = POST era/payments (the netbank's body; a
// pending_approval payment, never paid without a signed approval). Signing
// one = PUT v3/payments/approve -> 401 TSG-0001 -> POST era/transsign -> the
// IdP's signUrl in an iframe of the netbank page (as the netbank's own
// modal) -> the IdP's initialization answer's dynlink (what BankID will be
// asked to sign) is compared exactly with the payment (checkDynlink) while
// every IdP auth-client call but initialization and every request to
// BankID's hosts are held (page.route, heldUntilChecked): a mismatch aborts
// them, so BankID is never asked -> BankID's code word (notification-iframe) as
// bankid-waiting -> the iframe ends on sign.html?code -> the same PUT with
// X-EVRY-CLIENT-SIGNATURE and X-EVRY-IDP-CODE approves it. Only that replay
// can approve: any stop before it reads the payment back and, still
// pending_approval without an approver, is "not signed" (payable again).
// The outcome: the payment read back (processing / pending_payment + an
// approver or our own ok replay = paid; rejected = failed; else unknown).
//
// Login (§1): the netbank URL starts the EDB IdP's login by itself -> the
// national id in the IdP's `input[data-test="ssn"]`, its Next button ->
// BankID's app flow on app.bankid.no (no national id there: the IdP passed
// it on) with the code word (shared with sparebank1, bankid.ts:
// /oidc/v1/fallback's backchannel.userChallenge.value, else
// p#consumption_device_challenge_value) as bankid-waiting -> back on
// /ebank/web/3030/?code=, where the SPA's PUT async-esb/v1/login and POST
// era/login (200) open the session.
//
// API calls are in-page fetches from the netbank tab (same origin, its
// cookies, redirect: 'manual') with the headers of §2. The token
// (X-EVRY-CLIENT-ACCESSTOKEN) rotates: every answer's x-evry-esb-accesstoken
// replaces it (the SPA's own answers too, seen by a response listener); the
// latest is kept in memory only, never logged, and written back to the SPA's
// own storage key (*esb-token) so the page keeps using the live one.
//
// Session (§2): idle logout after 900 s, hard limit 3600 s. Keepalive = the
// SPA's own pair, POST esb/v1/keepalive?authenticated=true + POST
// era/keepalive, every 90 s, plus a synthetic mousemove for the SPA's own idle
// timer (the SPA sends keepalives only on user activity; whether it also
// logs out on its own after 15 idle minutes was not seen). maxSessionMinutes
// 60 so the worker logs out when the bank would anyway.
//
// Transactions (§4): POST era/v3/accounts/{accountId}/transactions/search
// (the account's transactionsSearch link of this session; accountId changes
// every login, so it is looked up by bban after each login), paged by
// next.nextPageToken. Every row gets its details (GET the row's details
// link), also reserved rows (a details answer that fails or is not that
// row's: detailsMissing). Ids: the `enc!!` ids change every session, so the
// id is the details' reference.archive (`arch-...`), else the list-only key
// (`pending-`/`row-` + hash, + running number for duplicates), which is
// saved on the row as listKey: saved details are found again by it (no
// call). Calls paced (DETAIL_PACE_MS), a keepalive inside a long fetch, 3
// failing details in a row stop the detail calls of that fetch.
//
// eFaktura (§5): POST era/ebills/search; opening = POST esb/v1/uritoken for
// the eBill's invoice link (ebillId looked up by the stable id in a fresh
// search) -> a new tab on the one-time URL, whose 303 goes to the hotel; the
// hotel URL (the 303's Location) pins the hotel tab (openHotelTab). URLs are
// never logged.
//
// Console log (never values): `flekkefjord: logged in`, `flekkefjord:
// session lived N min (cause)`, skips, transaction counts.
import type { Page, Request, Response, Route } from 'playwright-core';
import { accountKeyOf, isAccountNumber, isIgnored, mergeAccounts } from '../accounts.ts';
import { openHotelTab } from '../efaktura-sites.ts';
import { EINVOICE_ID_RE } from '../invoices.ts';
import { osloToday, parseSigningText, paymentDate, SigningNotStartedError } from '../payments.ts';
import { savedTransactions } from '../store.ts';
import type { BankFactory, BankingSolution, Emit, Feature, PaymentItem, ReceiptItem, SessionInfo, SigningLine, SigningPage, Transaction } from '../types.ts';
import { BankError, cleanCodeWord, readCodeWord, watchCodeWord } from './bankid.ts';
import {
  ACCOUNTS_PATH, apiHeaders, archiveId, cleanToken, detailExtras, EBILLS_SEARCH_BODY, EBILLS_SEARCH_PATH, ERA_KEEPALIVE_PATH,
  ESB_KEEPALIVE_PATH, expiresAt, hotelLocation, HOST, IDP_HOST, IDP_LOGOUT_URL, inPeriod, invoicePathOf, isOneTimeAnswer, loginStep,
  LOGOUT_PATH, NETBANK_URL, oneTimeUrl, PROBE_PATH, REST, savedDetails, searchBody, searchPage, sessionVerdict, stageOf, toAccounts,
  toEFakturas, toRows, uniqueIds, URITOKEN_PATH, uriTokenBody, withDetails,
  accountIdOf, ALLOW_DUPLICATE_QUERY, APPROVE_PATH, approveBody, approveOutcome, billApprovalBody, billLine, billOf, billReceiptItem, canPayFrom,
  billApproved, checkDynlink, digits, EBILLS_RECEIPT_BODY, errorCode, heldUntilChecked, isDuplicateAnswer, isInitialization, isNotification, lineText,
  manualPaymentBody, needsSigning, notificationWord, paymentMatches, paymentReceiptItem, PAYMENTS_PATH, PAYMENTS_SEARCH_PATH, registeredLine,
  REGISTERED_STATUS, replayHeaders, searchedPayments, searchPaymentsBody, signReturn, toBankPayment, toSigning, TRANSSIGN_PATH, transsignBody,
} from './flekkefjord-api.ts';
import type { Answer, BankBill, BankPayment, Expected, Row } from './flekkefjord-api.ts';

const STEP_MS = 30_000;
const LOGIN_STEP_MS = 60_000;
const BANKID_WAIT_MS = 3 * 60_000;
const CODE_WORD_WAIT_MS = 20_000;
const SESSION_CHECK_MS = 20_000;
const OPEN_INVOICE_MS = 30_000;
// At most ~4 API calls a second during a transactions fetch.
export const DETAIL_PACE_MS = 250;
// The bank's idle logout is 900 s; the SPA itself sent its pair about once a minute.
export const KEEPALIVE_SECONDS = 90;
const DETAIL_FAILURES_STOP = 3;
const MAX_PAGES = 400;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const WAITING_MESSAGE = 'Approve in the BankID app. Check that it shows the same words.';
const SSN_SELECTOR = 'input[data-test="ssn"], input[formcontrolname="ssn"]';
const NEXT_SELECTOR = 'ebank-button[data-test="next"] button';
const NEXT_HOST_SELECTOR = 'ebank-button[data-test="next"]';
// Payment signing (§6.1-6.3).
const DYNLINK_WAIT_MS = 30_000;          // transsign -> the IdP's initialization answer (seen: 1 s)
const PROCESSED_POLLS = 5;               // after the signed approve: read the payment again while it still waits
const SIGN_FRAME_ID = 'pd-signing-frame'; // our iframe for the IdP (the netbank's modal has its own)
const SIGN_CODE_WORD_SELECTOR = '#challenge-value'; // BankID's authorization-iframe page (§6.3)

const notLoggedIn = (): SessionInfo => ({ loggedIn: false, expiresAt: null, bankSessionId: null });

export function sessionLivedLine(ms: number, cause: string): string {
  return `flekkefjord: session lived ${(ms / 60_000).toFixed(1)} min (${cause})`;
}

function where(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return 'no page';
  }
}

const onBank = (url: string): boolean => {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === HOST && u.pathname.startsWith(REST);
  } catch {
    return false;
  }
};
const isEraLogin = (url: string, method: string): boolean => {
  try {
    const u = new URL(url);
    return method.toUpperCase() === 'POST' && u.hostname === HOST && u.pathname === `${REST}era/login`;
  } catch {
    return false;
  }
};

export const flekkefjordFactory: BankFactory = ({ page, connection, fnr, dataDir }) => {
  let token: string | null = null;     // the latest session token (memory only, never logged)
  let eraLoginAt = 0;                  // when POST era/login last answered 200
  let eraOkAt = 0;                     // when an era call last answered 2xx (any, the SPA's too)
  let lastActivity = Date.now();
  let loginAt: number | null = null;
  let search: Map<string, string> | null = null; // accountKeyOf(bban) -> transactions search path (this session)
  let lastCall = 0;
  let lastKeepalive = 0;
  let listening = false;
  let sessionNo = 0;                   // bumped at every login and lost session: enc ids are per session

  // Tokens from every bank answer (ours and the SPA's); from the SPA's
  // requests only while none is known yet.
  const listen = (): void => {
    if (listening || typeof (page as Partial<Page>).on !== 'function') return;
    listening = true;
    page.on('response', (r: Response) => {
      const url = r.url();
      if (!onBank(url)) return;
      const t = cleanToken(r.headers()['x-evry-esb-accesstoken']);
      if (t !== null) token = t;
      const ok = r.status() >= 200 && r.status() < 300;
      if (ok && isEraLogin(url, r.request().method())) eraLoginAt = Date.now();
      if (ok && new URL(url).pathname.startsWith(`${REST}era/`)) eraOkAt = Date.now();
    });
    page.on('request', (q: Request) => {
      if (token !== null || !onBank(q.url())) return;
      const t = cleanToken(q.headers()['x-evry-client-accesstoken']);
      if (t !== null) token = t;
    });
  };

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
  const inLoginFlow = () => stage() === 'bankid' || stage() === 'idp';
  const info = (): SessionInfo => ({ loggedIn: true, expiresAt: expiresAt(lastActivity, loginAt), bankSessionId: null });
  const sessionGone = (cause: string) => {
    search = null;
    sessionNo++;
    token = null;
    if (loginAt !== null) console.log(sessionLivedLine(Date.now() - loginAt, cause));
    loginAt = null;
  };
  const isNotLoggedIn = (e: unknown): boolean => e instanceof Error && e.message === 'Not logged in.';

  // One in-page call on the bank's origin with the latest token; the
  // answer's new token replaces it (here and in the SPA's storage). Never
  // logs the body, the answer or the token.
  const call = async (method: 'GET' | 'POST' | 'PUT', path: string, body: unknown, what: string, extra: Record<string, string> = {}): Promise<Answer> => {
    if (stage() !== 'netbank') throw new BankError(`The bank page went away during the ${what}.`);
    if (token === null) throw new Error('Not logged in.');
    const headers = { ...apiHeaders(token, body !== undefined), ...extra };
    let a: Answer;
    try {
      a = await page.evaluate(async (q) => {
        const res = await fetch(q.url, { method: q.method, headers: q.headers, ...(q.body !== null ? { body: q.body } : {}), credentials: 'same-origin', redirect: 'manual' });
        const contentType = res.headers.get('content-type') ?? '';
        const fresh = res.headers.get('x-evry-esb-accesstoken');
        if (fresh) {
          // The SPA's own copy (angular-local-storage key ...esb-token), best effort.
          for (const s of [window.localStorage, window.sessionStorage]) {
            try {
              for (const k of Object.keys(s)) {
                if (k.endsWith('esb-token')) s.setItem(k, (s.getItem(k) ?? '').startsWith('"') ? JSON.stringify(fresh) : fresh);
              }
            } catch { /* storage unavailable */ }
          }
        }
        let answer: unknown = null;
        if (/json/i.test(contentType)) {
          try { answer = await res.json(); } catch { /* not JSON */ }
        }
        return { status: res.status, type: res.type, contentType, body: answer, token: fresh, restSignature: res.headers.get('x-evry-rest-signature') };
      }, { url: `${REST}${path}`, method, headers, body: body === undefined ? null : JSON.stringify(body) });
    } catch {
      throw new BankError(`Could not reach the bank's API (${what}).`);
    }
    const t = cleanToken(a.token);
    if (t !== null) token = t;
    if (a.status >= 200 && a.status < 300) lastActivity = Date.now();
    return a;
  };
  // An answer that must be a JSON 200 (or 206, an incomplete list); a
  // logged-out answer -> "Not logged in.".
  const callJson = async (method: 'GET' | 'POST' | 'PUT', path: string, body: unknown, what: string): Promise<Answer> => {
    const a = await call(method, path, body, what);
    if (sessionVerdict(a) === 'out') {
      sessionGone(`${what} found the session gone`);
      throw new Error('Not logged in.');
    }
    if ((a.status !== 200 && a.status !== 206) || a.body === null) throw new BankError(`The bank answered ${a.status} for the ${what}.`);
    return a;
  };

  // A probe from the netbank page (no navigation): 'in', 'out' or 'unknown'.
  const probe = async (): Promise<'in' | 'out' | 'unknown'> => {
    if (stage() !== 'netbank' || token === null) return 'unknown';
    try {
      return sessionVerdict(await call('GET', PROBE_PATH, undefined, 'session check'));
    } catch {
      return 'unknown';
    }
  };
  // A load of the netbank: logged in when an era call answers 2xx (the SPA
  // restores its session from its storage), out when the SPA goes to the
  // IdP (it starts a new login there: nothing is sent to it).
  const loadNetbank = async (cause: string): Promise<SessionInfo> => {
    listen();
    const start = Date.now();
    await step('Opening the netbank', () => page.goto(NETBANK_URL, { timeout: STEP_MS }));
    const by = Date.now() + SESSION_CHECK_MS;
    while (Date.now() < by) {
      if (stage() === 'netbank' && eraOkAt >= start && token !== null) {
        lastActivity = Date.now();
        return info();
      }
      if (stage() !== 'netbank') break;
      await page.waitForTimeout(500);
    }
    sessionGone(cause);
    return notLoggedIn();
  };
  const requireSession = async (what: string): Promise<void> => {
    if (inLoginFlow()) throw new BankError(`The bank tab is in a login (on ${where(page.url())}).`);
    const v = await probe();
    if (v === 'in') return;
    if (v === 'out') {
      sessionGone(`${what.toLowerCase()} found the session gone`);
      throw new Error('Not logged in.');
    }
    if (!(await loadNetbank(`${what.toLowerCase()} found no session`)).loggedIn) throw new Error('Not logged in.');
  };

  // One call of a transactions fetch: paced, and the session kept alive
  // once the last keepalive is a keepalive interval old.
  const keepaliveMs = (connection.keepaliveSeconds ?? KEEPALIVE_SECONDS) * 1000;
  const paced = async (method: 'GET' | 'POST', path: string, body: unknown, what: string): Promise<Answer> => {
    if (Date.now() - lastKeepalive >= keepaliveMs) {
      const s = await solution.keepalive();
      if (!s.loggedIn) throw new Error('Not logged in.');
    }
    const wait = lastCall + DETAIL_PACE_MS - Date.now();
    if (wait > 0) await page.waitForTimeout(wait);
    lastCall = Date.now();
    return await callJson(method, path, body, what);
  };

  const fetchTransactions = async (account: string, bban: string, path: string, from: string, to: string): Promise<Transaction[]> => {
    // Every page of the period.
    const all: Record<string, unknown>[] = [];
    const tokens = new Set<string>();
    let next: string | null = null;
    let incomplete = 0;
    for (let n = 0; ; n++) {
      if (n >= MAX_PAGES) throw new BankError('The transaction list did not end.');
      const a = await paced('POST', path, searchBody(from, to, next), 'transaction list');
      if (a.status === 206) incomplete++;
      const p = searchPage(a.body);
      all.push(...p.rows);
      if (p.next === null) break;
      if (tokens.has(p.next)) throw new BankError('The transaction list repeated a page.');
      tokens.add(p.next);
      next = p.next;
    }
    if (incomplete > 0) console.log(`flekkefjord: the bank marked ${incomplete} transaction pages incomplete (206)`);
    const rows: Row[] = inPeriod(toRows(all, account, bban), from, to);

    let saved = new Map<string, Record<string, unknown>>();
    try {
      if (dataDir !== undefined) saved = savedDetails(savedTransactions(dataDir, connection.id, account, from, to));
    } catch {
      console.log('flekkefjord: saved transactions could not be read, fetching every detail');
    }
    let reused = 0, fetched = 0, missing = 0, failuresInRow = 0;
    const out: Transaction[] = [];
    for (const r of rows) {
      const have = saved.get(r.t.listKey ?? r.t.id);
      if (have) {
        out.push(withDetails(r.t, have));
        reused++;
        continue;
      }
      if (r.detailsPath === null || failuresInRow >= DETAIL_FAILURES_STOP) {
        out.push({ ...r.t, detailsMissing: true });
        missing++;
        continue;
      }
      try {
        const extras = detailExtras(r, (await paced('GET', r.detailsPath, undefined, 'transaction details')).body);
        if (extras === null) throw new Error('Not this row\'s details.');
        out.push(withDetails(r.t, extras));
        fetched++;
        failuresInRow = 0;
      } catch (e) {
        if (isNotLoggedIn(e)) throw e;
        out.push({ ...r.t, detailsMissing: true });
        missing++;
        failuresInRow++;
      }
    }
    const archived = out.filter((t) => isArchived(t)).length;
    console.log(`flekkefjord: ${rows.length} transactions, details fetched ${fetched}, reused ${reused}, missing ${missing}; ${archived} with an archive reference`);
    return uniqueIds(out);
  };
  const isArchived = (t: Transaction): boolean => {
    const raw = t.raw as { details?: Record<string, unknown> } | null;
    return !!raw?.details && archiveId(raw.details) !== null;
  };

  // --- payments (§6) ---------------------------------------------------------------------
  // Manual payments registered in this job (eInvoiceId -> the bank's
  // payment; its enc self link is valid in this session only), the ones
  // whose signed approve the bank answered ok here, and the eBills last read.
  type Reg = { payment: BankPayment; session: number };
  const registered = new Map<string, Reg>();
  const approvedHere = new Set<string>();
  const billsSeen = new Map<string, BankBill>();
  let signingNow = false;
  const isManual = (it: PaymentItem): boolean => registered.has(it.eInvoiceId) || /^m-/.test(it.eInvoiceId) || it.message !== undefined;
  const notInSigning = (): void => {
    if (signingNow) throw new BankError('The bank tab is in a signing: the outcome is read later.');
  };
  const accountsAnswer = async (): Promise<unknown> => (await callJson('GET', ACCOUNTS_PATH, undefined, 'account list')).body;

  // The payments search for this item's to account and days (§6.5: not
  // seen to list a just-signed payment, so not found means unknown).
  const searchFor = async (it: PaymentItem): Promise<BankPayment[]> => {
    const body = searchPaymentsBody(digits(it.toAccount), it.paymentDate);
    return body === null ? [] : searchedPayments((await callJson('POST', PAYMENTS_SEARCH_PATH, body, 'payment list')).body);
  };
  // One registered payment as the bank holds it now, by its stable id: its
  // self link (this session), else the search by that id (the id from this
  // job, or from the payment marker after a restart). No id: null.
  const readPayment = async (it: PaymentItem): Promise<BankPayment | null> => {
    const reg = registered.get(it.eInvoiceId);
    if (reg && reg.session === sessionNo) {
      const p = toBankPayment((await callJson('GET', reg.payment.selfPath, undefined, 'payment')).body);
      if (p === null || p.id !== reg.payment.id) throw new BankError('The bank\'s answer for the payment was not that payment.');
      reg.payment = p;
      return p;
    }
    const id = reg?.payment.id ?? (typeof it.bankPaymentId === 'string' && /^\d{11}$/.test(it.bankPaymentId) ? it.bankPaymentId : null);
    if (id === null) return null;
    const hits = (await searchFor(it)).filter((p) => p.id === id);
    return hits.length === 1 ? hits[0] : null;
  };
  // No id (a marker from before ids were kept): a payment found only by its
  // values may be another identical one, so it never gives "failed": paid
  // only when exactly one row matches and it is taken and signed; else
  // nothing (unknown).
  const paymentByValues = async (it: PaymentItem): Promise<ReceiptItem | null> => {
    const hits = (await searchFor(it)).filter((p) => paymentMatches(p, it));
    if (hits.length !== 1) return null;
    const r = paymentReceiptItem(it.eInvoiceId, hits[0], false);
    return r.isSuccess ? r : null;
  };

  // The signing after the bank answered "needs signing" (§6.1 rows 5-10):
  // transsign -> the IdP in an iframe of the netbank page (as the netbank's
  // modal) -> its initialization answer's dynlink checked against the
  // payment (checkDynlink) while the IdP's BankID start is held: a
  // mismatch aborts that request, so BankID is never asked -> BankID's code
  // word as bankid-waiting -> sign.html?code. Returns the replay headers;
  // never sends the replay. Every throw from here is before the replay, so
  // nothing was approved by it (the caller reads the payment back).
  // false after ms (a timer that never keeps the worker alive).
  const notBy = (ms: number): Promise<boolean> => new Promise<boolean>((r) => { setTimeout(() => r(false), ms).unref?.(); });
  const signFor = async (restSignature: string, expected: Expected, reference: string | null, emit: Emit): Promise<Record<string, string>> => {
    const s = toSigning((await callJson('POST', TRANSSIGN_PATH, transsignBody(restSignature), 'signing')).body);
    if (s === null) throw new BankError('The bank\'s signing answer has an unexpected form: stopped before BankID.');
    let decide: (ok: boolean) => void = () => {};
    const verdict = new Promise<boolean>((r) => { decide = r; });
    let problems: string[] = ['the signing text was not seen'];
    let word: string | null = null;
    const onResponse = (r: Response): void => {
      const method = r.request().method();
      if (isInitialization(r.url(), method)) {
        r.json().then((a: unknown) => {
          const c = checkDynlink(a, expected, reference);
          problems = c.problems;
          decide(c.ok);
        }, () => decide(false));
      } else if (isNotification(r.url(), method)) {
        r.json().then((a: unknown) => { word = notificationWord(a) ?? word; }, () => {});
      }
    };
    // Every IdP auth-client call but initialization and everything to BankID's hosts waits for the check.
    const held = (u: URL): boolean => heldUntilChecked(u.href);
    const gate = async (route: Route): Promise<void> => {
      const ok = await Promise.race([verdict, notBy(DYNLINK_WAIT_MS)]);
      if (ok) await route.fallback();
      else await route.abort('blockedbyclient');
    };
    signingNow = true;
    page.on('response', onResponse);
    try {
      await page.route(held, gate);
      await page.evaluate((q) => {
        document.getElementById(q.id)?.remove();
        const f = document.createElement('iframe');
        f.id = q.id;
        f.src = q.url;
        f.setAttribute('style', 'position:fixed;top:5%;left:10%;width:80%;height:90%;z-index:2147483647;background:#fff;border:2px solid #333');
        document.body.appendChild(f);
      }, { id: SIGN_FRAME_ID, url: s.signUrl });
      const ok = await Promise.race([verdict, notBy(DYNLINK_WAIT_MS)]);
      if (!ok) {
        decide(false);
        throw new BankError(`What BankID would be asked to sign does not match the payment (${problems.join('; ')}): stopped before BankID.`);
      }
      // The code word: notification-iframe's answer, else BankID's page in the iframe.
      const wordBy = Date.now() + CODE_WORD_WAIT_MS;
      while (word === null && Date.now() < wordBy) {
        for (const f of page.frames()) {
          if (stageOf(f.url()) !== 'bankid') continue;
          const t = await f.locator(SIGN_CODE_WORD_SELECTOR).first().textContent({ timeout: 500 }).catch(() => null);
          const w = cleanCodeWord(t);
          if (w !== null) word = w;
        }
        if (word === null) await page.waitForTimeout(250);
      }
      if (word === null) console.log('flekkefjord: no BankID code word seen for the signing, waiting for the app anyway');
      emit({ type: 'bankid-waiting', ...(word !== null ? { referenceWord: word } : {}), message: WAITING_MESSAGE });
      // The owner approves in the BankID app; the IdP then ends on sign.html.
      const by = Date.now() + BANKID_WAIT_MS;
      let params: URLSearchParams | null = null;
      while (params === null) {
        for (const f of page.frames()) params ??= signReturn(f.url());
        if (params !== null) break;
        if (stage() !== 'netbank') throw new BankError(`The bank page went away during the signing (on ${where(page.url())}).`);
        if (Date.now() > by) throw new BankError('Timed out waiting for the BankID app approval.');
        await page.waitForTimeout(500);
      }
      if (params.has('error')) throw new BankError('The signing was cancelled or failed in BankID.');
      const headers = replayHeaders(s, params);
      if (headers === null) throw new BankError('The signing ended without the bank\'s code.');
      return headers;
    } finally {
      // The iframe first (the IdP and BankID in it are gone with it, as when
      // the netbank's modal closes), then the gate: nothing from that
      // signing can start BankID after a stop.
      decide(false);
      await page.evaluate((id) => { document.getElementById(id)?.remove(); }, SIGN_FRAME_ID).catch(() => {});
      page.off('response', onResponse);
      await page.unroute(held, gate).catch(() => {});
      signingNow = false;
    }
  };

  const solution: BankingSolution = {
    id: 'flekkefjord',
    // manualPayments (+ Message): seen (§6.1). payments (eFaktura approval:
    // approveEFaktura below, from the JS only) is NOT reported until one real
    // approval is recorded: then add 'payments' here (one line) and update
    // app/CLAUDE.md and the reference §6.4. bankIdPerPayment: approveManual
    // signs each payment with its own BankID and checks the dynlink (amount,
    // to account) against the payment before BankID is asked (checkDynlink).
    features: () => new Set<Feature>(['keepalive', 'transactions', 'eFaktura', 'manualPayments', 'manualPaymentsMessage', 'bankIdPerPayment']),
    keepaliveSeconds: KEEPALIVE_SECONDS,
    maxSessionMinutes: 60,
    // BankID's hosts (with TietoEvry's bankidp.evry.com) come from
    // allowlist/bankid.txt, the hotels from efaktura.txt. The public site
    // (flekkefjordsparebank.no) is where the logout lands: allowed so the
    // sign-out ends on a real page, not a refused one (its trackers stay blocked).
    allowlist: () => [HOST, IDP_HOST, 'flekkefjordsparebank.no'],

    async isLoggedIn() {
      listen();
      // Never navigate away from the IdP or BankID (a login in progress, or one by hand in noVNC).
      if (inLoginFlow()) {
        console.log(`flekkefjord: status check without reload, page on ${where(page.url())}`);
        return notLoggedIn();
      }
      const v = await probe();
      if (v === 'in') return info();
      if (v === 'out') {
        sessionGone('status found the session gone');
        return notLoggedIn();
      }
      return await loadNetbank('status found no session');
    },

    async login(emit) {
      listen();
      if (!inLoginFlow()) {
        const now = await solution.isLoggedIn();
        if (now.loggedIn) {
          emit({ type: 'progress', message: 'Already logged in.' });
          return now;
        }
      }
      const id = fnr(); // its own error ("No fødselsnummer file ...")
      if (!/^\d{11}$/.test(id)) throw new BankError('The fødselsnummer file does not hold 11 digits. Set it again (dev-up.sh asks for it).');
      const started = Date.now();
      const ready = () => eraLoginAt >= started && token !== null;
      const heard = watchCodeWord(page, 2 * LOGIN_STEP_MS + CODE_WORD_WAIT_MS);

      await step('Opening the netbank', () => page.goto(NETBANK_URL, { timeout: LOGIN_STEP_MS }));

      // The IdP's national id page (a method chooser first: its BankID option).
      const idBy = Date.now() + LOGIN_STEP_MS;
      let chose = 0; // when the chooser's BankID option was last clicked
      for (;;) {
        const st = stage();
        if (st === 'bankid' || (st === 'netbank' && ready())) break;
        if (st === 'idp') {
          const field = page.locator(SSN_SELECTOR).first();
          if (await field.isVisible().catch(() => false)) {
            const before = (await field.inputValue({ timeout: 5_000 }).catch(() => '')).replace(/\D/g, '');
            if (before === '') await step('Filling in the national id', () => field.fill(id, { timeout: STEP_MS }));
            else if (before !== id) throw new BankError('The national id field already holds another number: not changed.');
            const typed = (await field.inputValue({ timeout: 5_000 }).catch(() => '')).replace(/\D/g, '');
            if (typed !== id) throw new BankError('The national id field did not take the number.');
            const next = page.locator(NEXT_SELECTOR).first();
            const target = (await next.count().catch(() => 0)) > 0 ? next : page.locator(NEXT_HOST_SELECTOR).first();
            await step('Sending the national id', () => target.click({ timeout: STEP_MS }));
            break;
          }
          // The method chooser ("BankID" + its description, next to
          // "Uten BankID"): the option whose name STARTS with BankID, else the exact
          // text "BankID". Retried until the national id field shows.
          if (!chose || Date.now() - chose > 5_000) {
            const name = /^\s*BankID\b/i;
            const option = page.getByRole('button', { name }).or(page.getByRole('link', { name }))
              .or(page.getByText('BankID', { exact: true })).first();
            if (await option.isVisible().catch(() => false)) {
              await option.click({ timeout: STEP_MS }).catch(() => {});
              chose = Date.now();
            }
          }
        }
        if (Date.now() > idBy) throw new BankError(`Timed out waiting for the bank's login page (on ${where(page.url())}).`);
        await page.waitForTimeout(500);
      }

      // On to BankID (or straight back when the IdP needed no BankID).
      const bankIdBy = Date.now() + LOGIN_STEP_MS;
      while (stage() !== 'bankid' && !(stage() === 'netbank' && ready())) {
        if (Date.now() > bankIdBy) throw new BankError(`Timed out waiting for BankID (on ${where(page.url())}).`);
        await page.waitForTimeout(500);
      }
      if (stage() === 'bankid') {
        // Wait for the code word section (or the fallback answer) a moment.
        const word = await readCodeWord(page, heard, () => stage() === 'bankid', CODE_WORD_WAIT_MS);
        if (word === null) console.log('flekkefjord: no BankID code word seen, waiting for the app anyway');
        emit({ type: 'bankid-waiting', ...(word !== null ? { referenceWord: word } : {}), message: WAITING_MESSAGE });
      }

      // The app approval, then the IdP callback, then the netbank's session.
      const waitEnd = Date.now() + BANKID_WAIT_MS;
      let sawBankId = stage() === 'bankid';
      let leftBankId: number | null = null;
      for (;;) {
        const st = stage();
        if (st === 'bankid') {
          sawBankId = true;
          leftBankId = null;
        } else if (sawBankId) leftBankId ??= Date.now();
        const visible = async (sel: string) => st === 'bankid' && await page.locator(sel).isVisible().catch(() => false);
        const r = loginStep({
          stage: st, sessionReady: ready(), sawBankId,
          cancelled: await visible('#authenticationdevicechallengecancelledpage'),
          error: await visible('#errorpage'),
          idpSinceBankIdMs: st === 'idp' && leftBankId !== null ? Date.now() - leftBankId : null,
        });
        if (r === 'ok') break;
        if (r === 'declined') throw new BankError('The login was declined in the BankID app.');
        if (r === 'bankid-error') throw new BankError('BankID showed an error page.');
        if (r === 'cancelled') throw new BankError('The BankID login was cancelled (back on the bank\'s public site).');
        if (r === 'idp-stuck') throw new BankError('The bank\'s login page did not continue after BankID.');
        if (Date.now() > waitEnd) {
          throw new BankError(st === 'bankid' ? 'Timed out waiting for the BankID app approval.' : `Timed out waiting for the netbank (on ${where(page.url())}).`);
        }
        await page.waitForTimeout(500);
      }
      lastActivity = Date.now();
      loginAt = Date.now();
      lastKeepalive = Date.now();
      search = null;
      sessionNo++;
      console.log('flekkefjord: logged in');
      return info();
    },

    // The SPA's keepalive pair, never while the tab is on the IdP or BankID.
    async keepalive() {
      listen();
      if (inLoginFlow()) {
        console.log(`flekkefjord: keepalive skipped, page on ${where(page.url())}`);
        return loginAt !== null ? info() : notLoggedIn();
      }
      if (stage() !== 'netbank' || token === null) {
        const s = await loadNetbank('keepalive found no session');
        if (s.loggedIn) lastKeepalive = Date.now();
        return s;
      }
      lastKeepalive = Date.now();
      const verdicts: ('in' | 'out' | 'unknown')[] = [];
      for (const [path, what] of [[ESB_KEEPALIVE_PATH, 'keepalive'], [ERA_KEEPALIVE_PATH, 'keepalive']] as const) {
        try {
          verdicts.push(sessionVerdict(await call('POST', path, undefined, what)));
        } catch (e) {
          if (isNotLoggedIn(e)) verdicts.push('out');
          else verdicts.push('unknown');
        }
      }
      if (verdicts.includes('out')) {
        sessionGone('keepalive found the session gone');
        return notLoggedIn();
      }
      if (verdicts.some((v) => v !== 'in')) {
        const v = await probe();
        if (v === 'out') {
          sessionGone('keepalive found the session gone');
          return notLoggedIn();
        }
        if (v !== 'in') return await loadNetbank('keepalive found no session');
      }
      // The SPA's own idle timer counts user activity (guessed, §8.2).
      await page.evaluate(() => { document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true })); }).catch(() => {});
      return info();
    },

    // POST esb/v1/logout (the netbank's own), then the IdP logout (§2). The
    // bank must not answer as logged in after the first.
    async logout() {
      listen();
      if (stage() === 'netbank' && token !== null) {
        const a = await call('POST', LOGOUT_PATH, undefined, 'logout').catch(() => null);
        if (a && (a.status < 200 || a.status >= 300)) console.log(`flekkefjord: the logout answered ${a.status}`);
        if ((await probe()) === 'in') throw new BankError('The bank still answers as logged in after the logout.');
      }
      sessionGone('signed out');
      // Lands on flekkefjordsparebank.no/logget-ut/ (the bank's public site).
      await page.goto(IDP_LOGOUT_URL, { timeout: 20_000, waitUntil: 'commit' }).catch(() => {});
      await page.waitForLoadState('load', { timeout: 10_000 }).catch(() => {});
      if (stage() === 'netbank') throw new BankError('Still on the netbank after logging out.');
    },

    // Every account the bank reports, merged with the config (accounts.ts
    // mergeAccounts: ignored ones left out, config names over the bank's).
    async accounts() {
      await requireSession('Opening the netbank');
      const r = toAccounts((await callJson('GET', ACCOUNTS_PATH, undefined, 'account list')).body);
      // Ignored accounts get no search path: transactions() cannot reach them.
      for (const c of connection.accounts) if (c.ignore === true) r.search.delete(accountKeyOf(c.number));
      search = r.search;
      return mergeAccounts(r.accounts, connection.accounts);
    },

    async transactions(account, from, to) {
      if (!DAY_RE.test(from) || !DAY_RE.test(to) || from > to) throw new BankError('Bad period.');
      if (!isAccountNumber(account)) throw new BankError(`Account ${account} is not an account number.`);
      if (isIgnored(connection.accounts, account)) throw new BankError(`Account ${account} is ignored in the config.`);
      const bban = accountKeyOf(account);
      await requireSession('Opening the netbank');
      if (!search?.has(bban)) await solution.accounts();
      const path = search?.get(bban);
      if (path === undefined) throw new BankError(`Account ${account} was not found at the bank.`);
      return await fetchTransactions(account, bban, path, from, to);
    },

    async eFakturas() {
      await requireSession('Opening the netbank');
      return toEFakturas((await callJson('POST', EBILLS_SEARCH_PATH, EBILLS_SEARCH_BODY, 'eFaktura list')).body);
    },

    // The eBill's invoice path from a fresh search (ebillId is per session),
    // a one-time URL for it (esb/v1/uritoken, as the netbank's viewer does),
    // that URL in a new tab: its 303 goes to the hotel; the Location pins
    // the hotel tab. Neither URL is logged.
    async openEFaktura(id) {
      if (!EINVOICE_ID_RE.test(id)) throw new Error('Bad eInvoice id from the bank.');
      await requireSession('Opening the netbank');
      const path = invoicePathOf((await callJson('POST', EBILLS_SEARCH_PATH, EBILLS_SEARCH_BODY, 'eFaktura list')).body, id);
      if (path === null) throw new BankError('The bank no longer lists this eFaktura.');
      const url = oneTimeUrl((await callJson('POST', URITOKEN_PATH, uriTokenBody(path), 'eFaktura')).body);
      return await openHotelTab(page, async () => {
        const tab = await page.context().newPage();
        const location = new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => {
            tab.off('response', on);
            reject(new BankError('The bank did not hand over the invoice.'));
          }, OPEN_INVOICE_MS);
          const done = () => {
            clearTimeout(timer);
            tab.off('response', on);
            tab.off('request', onRequest);
          };
          const on = (r: Response) => {
            if (!isOneTimeAnswer(r.url(), url)) return;
            const s = r.status();
            done();
            if (s >= 300 && s < 400) resolve(r.headers()['location'] ?? '');
            else reject(new BankError(`The bank answered ${s} for the invoice.`));
          };
          // The redirect's next hop, should the 303 itself not be reported.
          const onRequest = (q: Request) => {
            const from = q.redirectedFrom();
            if (!from || !isOneTimeAnswer(from.url(), url)) return;
            done();
            resolve(q.url());
          };
          tab.on('response', on);
          tab.on('request', onRequest);
        });
        tab.goto(url, { timeout: OPEN_INVOICE_MS }).catch(() => {});
        return hotelLocation(await location);
      }, OPEN_INVOICE_MS + 5_000);
    },

    // Manual payments (§6.1): each item registered as the netbank does (POST
    // era/payments; the bank's duplicate warning PAY-0021 asks the owner, a
    // yes resends with allow_identical_payment), from an account the bank
    // offers to pay from. Registering never pays: the payment waits for a
    // signed approval (pending_approval).
    async registerManualPayments(items, hooks) {
      notInSigning();
      await requireSession('Opening the netbank');
      const accts = await accountsAnswer();
      for (const it of items) {
        if (!canPayFrom(accts, it.fromAccount)) throw new BankError(`The bank does not offer account ${it.fromAccount} to pay from.`);
      }
      for (const it of items) {
        const body = manualPaymentBody(it);
        let a = await call('POST', PAYMENTS_PATH, body, 'payment registration');
        if (isDuplicateAnswer(a)) {
          if (!(await hooks.confirmDuplicate(it))) throw new BankError('The bank warned of a duplicate payment and it was not confirmed: not registered.');
          a = await call('POST', `${PAYMENTS_PATH}${ALLOW_DUPLICATE_QUERY}`, body, 'payment registration');
        }
        if (sessionVerdict(a) === 'out') {
          sessionGone('payment registration found the session gone');
          throw new Error('Not logged in.');
        }
        if (a.status !== 200 && a.status !== 201) throw new BankError(`The bank answered ${a.status}${errorCode(a) ? ` (${errorCode(a)})` : ''} when registering the payment.`);
        const p = toBankPayment(a.body);
        if (p === null) throw new BankError('The bank\'s answer to the registration is not a payment.');
        registered.set(it.eInvoiceId, { payment: p, session: sessionNo });
        approvedHere.delete(it.eInvoiceId);
        hooks.registered(it);
      }
      return { bundleId: `flekkefjord-${Date.now()}`, items };
    },

    // What the bank holds for approving this item, as one signing line:
    // a manual payment registered in this job (GET its self link), else the
    // eBill (a fresh search). Touches nothing.
    async readApproval(item) {
      if (!EINVOICE_ID_RE.test(item.eInvoiceId)) throw new BankError('Bad eInvoice id.');
      notInSigning();
      await requireSession('Opening the netbank');
      const accts = await accountsAnswer();
      let line: SigningLine;
      let bankPaymentId: string | null = null;
      if (isManual(item)) {
        const reg = registered.get(item.eInvoiceId);
        if (!reg || reg.session !== sessionNo) throw new BankError('This payment was not registered with the bank in this session.');
        const p = await readPayment(item);
        if (p === null) throw new BankError('The registered payment was not found at the bank.');
        line = registeredLine(p, p.from !== null && canPayFrom(accts, p.from));
        bankPaymentId = p.id;
      } else {
        const bill = billOf((await callJson('POST', EBILLS_SEARCH_PATH, EBILLS_SEARCH_BODY, 'eFaktura list')).body, item.eInvoiceId);
        if (bill === null) throw new BankError('The bank no longer lists this eFaktura.');
        billsSeen.set(item.eInvoiceId, bill);
        line = billLine(item, bill, canPayFrom(accts, item.fromAccount), bill.dueDate === null ? null : paymentDate(bill.dueDate, osloToday(new Date())));
      }
      const text = lineText(line);
      const parsed = parseSigningText(text);
      return { text, lines: parsed.lines, unknown: parsed.unknown, ...(bankPaymentId !== null ? { data: { bankPaymentId } } : {}) } satisfies SigningPage;
    },

    // Signs one registered manual payment (§6.1 rows 4-11): the bank's data
    // read again (exactly the text the job compared, else nothing is sent),
    // PUT v3/payments/approve -> "needs signing" -> signFor (dynlink checked
    // before BankID, the code word) -> the same PUT with the signature and
    // the IdP's code. Before that replay nothing can approve the payment:
    // a stop there is SigningNotStartedError once the payment reads back
    // unsigned (pending_approval, no approver). From the replay on: plain errors.
    async approveManual(item, checked, emit) {
      const id = item.eInvoiceId;
      approvedHere.delete(id);
      let p: BankPayment;
      try {
        notInSigning();
        const again = await solution.readApproval!(item);
        if (again.text !== checked.text) throw new BankError('The bank\'s data for this payment changed since it was checked.');
        p = registered.get(id)!.payment;
      } catch (e) {
        throw new SigningNotStartedError(`${e instanceof Error ? e.message : String(e)} Nothing was signed.`);
      }
      const unsigned = async (why: string): Promise<never> => {
        const now = await readPayment(item).catch(() => null);
        if (now !== null && now.status === REGISTERED_STATUS && now.approvers === 0) throw new SigningNotStartedError(`${why} Nothing was signed.`);
        throw new BankError(`${why} The payment no longer reads as unsigned: its outcome is unknown.`);
      };
      let headers: Record<string, string>;
      try {
        const a = await call('PUT', APPROVE_PATH, approveBody(p), 'approval');
        if (a.status === 200 && approveOutcome(a.body, p.id) === 'ok') {
          // Approved without signing (not seen; the bank asked for none).
          approvedHere.add(id);
          console.log('flekkefjord: approved without signing (the bank asked for none)');
          return;
        }
        if (!needsSigning(a) || cleanToken(a.restSignature) === null) throw new BankError(`The bank answered ${a.status} for the approval.`);
        headers = await signFor(a.restSignature!, item, p.reference, emit);
      } catch (e) {
        if (isNotLoggedIn(e)) throw e;
        return await unsigned(e instanceof Error ? e.message : String(e));
      }
      // The replay: this approves the payment.
      const r = await call('PUT', APPROVE_PATH, approveBody(p), 'signed approval', headers);
      if (r.status !== 200 || approveOutcome(r.body, p.id) !== 'ok') throw new BankError(`The bank answered ${r.status} for the signed approval.`);
      approvedHere.add(id);
      for (let i = 0; i < PROCESSED_POLLS; i++) {
        const now = await readPayment(item).catch(() => null);
        if (now === null || now.status !== REGISTERED_STATUS) break;
        await page.waitForTimeout(1_000);
      }
    },

    // eFaktura approval (§6.4, the netbank's JS; NOT seen, so feature
    // payments is not reported yet): PUT the eBill's self link {status:
    // approved, ...}; a "needs signing" answer -> signFor (as a manual
    // payment) -> the same PUT with the signature and the code. Same rules
    // as approveManual; unsigned = the eBill still reads new.
    async approveEFaktura(item, checked, emit) {
      const id = item.eInvoiceId;
      approvedHere.delete(id);
      let path: string;
      let body: Record<string, unknown>;
      let bill: BankBill;
      try {
        notInSigning();
        const again = await solution.readApproval!(item);
        if (again.text !== checked.text) throw new BankError('The bank\'s data for this invoice changed since it was checked.');
        bill = billsSeen.get(id)!;
        if (bill.selfPath === null || bill.toAccount === null) throw new BankError('The bank does not offer this eFaktura for approval.');
        const accountId = accountIdOf(await accountsAnswer(), item.fromAccount);
        if (accountId === null) throw new BankError(`The bank does not list account ${item.fromAccount}.`);
        path = bill.selfPath;
        body = billApprovalBody(item, accountId);
      } catch (e) {
        throw new SigningNotStartedError(`${e instanceof Error ? e.message : String(e)} Nothing was sent to the bank.`);
      }
      const unsigned = async (why: string): Promise<never> => {
        const now = await callJson('POST', EBILLS_SEARCH_PATH, EBILLS_SEARCH_BODY, 'eFaktura list').then((a) => billOf(a.body, id), () => null);
        if (now !== null && now.status === 'new') throw new SigningNotStartedError(`${why} Not approved.`);
        throw new BankError(`${why} The eFaktura no longer reads as new: its outcome is unknown.`);
      };
      let headers: Record<string, string>;
      const a = await call('PUT', path, body, 'approval');
      if (a.status >= 200 && a.status < 300) {
        // Approved without signing only in the bank's own shape (this eBill, approved); any other 2xx: unknown.
        if (!billApproved(a.body, id)) throw new BankError(`The bank answered ${a.status} for the approval, not in the expected form: its outcome is unknown.`);
        approvedHere.add(id);
        console.log('flekkefjord: eFaktura approved without signing (the bank asked for none)');
        return;
      }
      try {
        if (!needsSigning(a) || cleanToken(a.restSignature) === null) throw new BankError(`The bank answered ${a.status}${errorCode(a) ? ` (${errorCode(a)})` : ''} for the approval.`);
        // What BankID will sign must name the payment the eBill now has (its paymentReference), as for a manual payment.
        const now = billOf((await callJson('POST', EBILLS_SEARCH_PATH, EBILLS_RECEIPT_BODY, 'eFaktura list')).body, id);
        const pay = now?.paymentPath ? toBankPayment((await callJson('GET', now.paymentPath, undefined, 'payment')).body) : null;
        if (pay === null || pay.reference === null) throw new BankError('The eFaktura has no payment with a reference to check the signing against: stopped before BankID.');
        headers = await signFor(a.restSignature!, { ...item, toAccount: bill.toAccount! }, pay.reference, emit);
      } catch (e) {
        if (isNotLoggedIn(e)) throw e;
        return await unsigned(e instanceof Error ? e.message : String(e));
      }
      const r = await call('PUT', path, body, 'signed approval', headers);
      if (r.status < 200 || r.status >= 300) throw new BankError(`The bank answered ${r.status} for the signed approval.`);
      approvedHere.add(id);
    },

    // Each item's outcome, read-only: a manual payment from the payment
    // itself (paymentReceiptItem), an eBill from its listing (and its
    // payment once approved; billReceiptItem). Not found: left out (unknown).
    async paymentReceipt(r) {
      notInSigning();
      await requireSession('Opening the netbank');
      const out: ReceiptItem[] = [];
      for (const it of r.items) {
        if (isManual(it)) {
          const known = registered.has(it.eInvoiceId) || it.bankPaymentId !== undefined;
          if (known) {
            const p = await readPayment(it);
            if (p !== null) out.push(paymentReceiptItem(it.eInvoiceId, p, approvedHere.has(it.eInvoiceId)));
          } else {
            const r = await paymentByValues(it);
            if (r !== null) out.push(r);
          }
          continue;
        }
        const bill = billOf((await callJson('POST', EBILLS_SEARCH_PATH, EBILLS_RECEIPT_BODY, 'eFaktura list')).body, it.eInvoiceId);
        if (bill === null) continue;
        let payment: BankPayment | null = null;
        if (bill.paymentPath !== null && (bill.status === 'approved' || bill.status === 'paid')) {
          payment = toBankPayment((await callJson('GET', bill.paymentPath, undefined, 'payment')).body);
        }
        out.push(billReceiptItem(it, bill, approvedHere.has(it.eInvoiceId), payment));
      }
      return out;
    },
  };
  listen();
  return solution;
};
