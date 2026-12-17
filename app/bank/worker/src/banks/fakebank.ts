// Implementation for the fake bank (app/bank/test/fakebank/server.ts), used
// by the e2e tests and `dev-up.sh --fake`. Also the worked example for the
// real banks: drive the pages for login, read data with fetch() inside the
// page (the worker itself has no route out), block first-party analytics.
import type { Page } from 'playwright-core';
import { isIgnored, mergeAccounts } from '../accounts.ts';
import type { BankAccount } from '../accounts.ts';
import type { ConfigAccount } from '../config.ts';
import type { Account, BankFactory, BankingSolution, EFaktura, Feature, PaymentHooks, PaymentItem, ReceiptItem, Registered, SessionInfo, SigningPage, Transaction } from '../types.ts';
import { openHotelTab } from '../efaktura-sites.ts';
import { EINVOICE_ID_RE, isUnpaidStatus } from '../invoices.ts';
import { accountDigits, parseSigningText, SigningNotStartedError, toOre } from '../payments.ts';

export const FAKEBANK_HOST = 'fakebank.test';
const BASE = `http://${FAKEBANK_HOST}`;
const BANKID_WAIT_MS = 3 * 60_000;
const STEP_MS = 30_000;

// --- pure mapping (unit-tested) ------------------------------------------

type BankTx = { transactionId?: unknown; bookingDate?: unknown; amount?: { value?: unknown; currency?: unknown }; description?: unknown };

// The bank's /api/transactions answer -> Transaction[] (sourceFile is set
// by the worker when it stores them).
export function toTransactions(data: unknown, account: string): Transaction[] {
  const list = (data as { transactions?: unknown })?.transactions;
  if (!Array.isArray(list)) throw new Error('Unexpected transactions answer from the bank.');
  return list.map((raw: BankTx) => {
    if (typeof raw?.transactionId !== 'string' || typeof raw.bookingDate !== 'string' || typeof raw.amount?.value !== 'number') {
      throw new Error('Unexpected transaction from the bank.');
    }
    return {
      id: raw.transactionId,
      account,
      date: raw.bookingDate,
      amount: raw.amount.value,
      currency: typeof raw.amount.currency === 'string' ? raw.amount.currency : 'NOK',
      text: typeof raw.description === 'string' ? raw.description : '',
      raw,
      sourceFile: '',
    };
  });
}

type BankEInvoice = {
  eInvoiceId?: unknown; issuer?: { name?: unknown; partyType?: { partyId?: unknown } }; amount?: { amount?: unknown; currencyCode?: unknown };
  dueDate?: unknown; kid?: unknown; creditAccountNumber?: unknown; status?: unknown; documentType?: unknown;
};
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

// The bank's /api/einvoices answer (field names like SDC's list-v2) -> EFaktura[]:
// the unpaid ones only (isUnpaidStatus), like the real banks.
export function toEFakturas(data: unknown): EFaktura[] {
  const list = (data as { eInvoices?: unknown })?.eInvoices;
  if (!Array.isArray(list)) throw new Error('Unexpected eFaktura answer from the bank.');
  return list.map((raw: BankEInvoice) => {
    if (typeof raw?.eInvoiceId !== 'string') throw new Error('Unexpected eFaktura from the bank.');
    return {
      eInvoiceId: raw.eInvoiceId,
      sender: { name: str(raw.issuer?.name) ?? '', orgNo: str(raw.issuer?.partyType?.partyId) },
      amount: typeof raw.amount?.amount === 'number' ? raw.amount.amount : null,
      currency: str(raw.amount?.currencyCode) ?? 'NOK',
      dueDate: str(raw.dueDate),
      kid: str(raw.kid),
      creditAccount: str(raw.creditAccountNumber),
      status: str(raw.status),
      documentType: str(raw.documentType),
      raw,
    };
  }).filter((e) => isUnpaidStatus(e.status));
}

export type AccountRow = { number: string; name: string; amount: string; currency: string };

// Rows of the accounts page -> every account listed there, merged with
// config.json (accounts.ts mergeAccounts: ignored ones left out, config
// names over the page's, subject from the config).
export function toAccounts(rows: AccountRow[], configured: ConfigAccount[]): Account[] {
  const bank: BankAccount[] = rows.filter((r) => r.number.trim() !== '').map((r) => {
    const balance = r.amount.trim() === '' ? NaN : Number(r.amount);
    return { number: r.number.trim(), name: r.name.trim() || null, ...(Number.isFinite(balance) ? { balance } : {}), currency: r.currency.trim() || 'NOK' };
  });
  return mergeAccounts(bank, configured);
}

// The bank's duplicate warning on a payment registration (SDC's
// create-v4): 400 EB00999 with subCode KSOP665E.
export function isDuplicateWarning(status: number, body: unknown): boolean {
  const b = body as { code?: unknown; subCode?: unknown; extensions?: { subCode?: unknown } } | null;
  return status === 400 && b?.code === 'EB00999' && (b.subCode === 'KSOP665E' || b.extensions?.subCode === 'KSOP665E');
}

// initsign's answer -> the signing page URL: only the bank's own /sign page.
export function signingUrl(body: unknown): string {
  const v = (body as { signingUrl?: unknown } | null)?.signingUrl;
  let u: URL | null = null;
  try {
    u = typeof v === 'string' ? new URL(v) : null;
  } catch {
    u = null;
  }
  if (!u || u.protocol !== 'http:' || u.host !== FAKEBANK_HOST || u.pathname !== '/sign') throw new Error('The bank did not give a signing page.');
  return u.toString();
}

type BankReceipt = { isSuccess?: unknown; executionResult?: { status?: unknown; paymentDate?: unknown; originalAmount?: { amount?: { decimalValue?: unknown } }; giroNumber?: unknown; kid?: unknown; advisText?: unknown;
  from?: { bankAccountNumber?: { clearingNumber?: unknown; accountNumber?: unknown } } } };
// receipt-v2 (SDC shape) -> ReceiptItem[].
export function toReceiptItems(data: unknown): ReceiptItem[] {
  const list = (data as { items?: unknown })?.items;
  if (!Array.isArray(list)) throw new Error('Unexpected receipt from the bank.');
  return list.map((raw: BankReceipt) => {
    const r = raw?.executionResult;
    const amount = r?.originalAmount?.amount?.decimalValue;
    const acc = r?.from?.bankAccountNumber;
    const from = typeof acc?.clearingNumber === 'string' && typeof acc.accountNumber === 'string' ? `${acc.clearingNumber}${acc.accountNumber}` : null;
    return {
      isSuccess: raw?.isSuccess === true,
      status: str(r?.status),
      toAccount: str(r?.giroNumber),
      kid: str(r?.kid),
      message: str(r?.advisText),
      amount: typeof amount === 'number' ? amount : null,
      paymentDate: str(r?.paymentDate),
      fromAccount: from,
    };
  });
}

// TEST ONLY: the connections (ids, comma-separated, from PD_BANK_FAKEBANK_BANKID_EACH;
// set only by test/docker-compose.test.yml) that sign each manual payment with its own
// fake BankID (readApproval + approveManual, feature bankIdPerPayment), like Flekkefjord,
// so the e2e test covers a payManual job started over MCP.
export function bankIdEachConnections(env: string | undefined): Set<string> {
  return new Set((env ?? '').split(',').map((x) => x.trim()).filter((x) => x !== ''));
}

// What the fake BankID will show for one payment ("Bekreft betaling til NNNN NN NNNNN
// (<bank>) på N NNN,NN NOK") checked against the payment: null when it is exactly
// that payment's account to pay to and amount, else the problem.
export function bankIdTextProblem(text: unknown, item: PaymentItem): string | null {
  const m = typeof text === 'string' ? /^Bekreft betaling til (\d{4} \d{2} \d{5}) \([^()\n]{1,80}\) på ([\d ]{1,20},\d{2}) NOK$/.exec(text) : null;
  if (!m) return 'BankID would show an unknown text';
  const to = accountDigits(item.toAccount);
  const ore = toOre(item.amount);
  if (to === null || m[1].replace(/ /g, '') !== to) return 'BankID would show another account to pay to';
  const want = ore === null ? null : `${Math.floor(ore / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${String(ore % 100).padStart(2, '0')}`;
  if (want === null || m[2] !== want) return 'BankID would show another amount';
  return null;
}

// --- the implementation ----------------------------------------------------

/** Reads the page the bank sent us to after a submit: the expected page, a refusal (?feil) or /login (session gone). */
export function afterSubmit(url: string, expectedPath: string, what: string): void {
  const u = new URL(url);
  if (u.pathname === expectedPath) return;
  if (u.pathname === '/login') throw new Error(`The bank session ended before the ${what} was accepted. Log in again.`);
  throw new Error(`The bank did not accept the ${what}.`);
}

export const fakebankFactory: BankFactory = ({ page, connection, fnr }) => {
  // Analytics on the bank's own host: never leaves the page.
  const ready = page.route(
    (url) => url.hostname === FAKEBANK_HOST && url.pathname === '/track.js',
    (route) => route.abort('blockedbyclient'),
  );
  ready.catch(() => {});

  const onBank = (p: Page): boolean => {
    try {
      return new URL(p.url()).host === FAKEBANK_HOST;
    } catch {
      return false;
    }
  };
  // In-page fetch on the bank's origin (cookies come along); a JSON body
  // when given.
  const api = async (path: string, method = 'GET', json?: unknown): Promise<{ status: number; body: unknown }> => {
    await ready;
    if (!onBank(page)) await page.goto(`${BASE}/`, { timeout: STEP_MS });
    return await page.evaluate(async ([p, m, b]) => {
      const r = await fetch(p, { method: m, credentials: 'same-origin',
        ...(b === null ? {} : { headers: { 'Content-Type': 'application/json' }, body: b }) });
      let body: unknown = null;
      try { body = await r.json(); } catch { /* not JSON */ }
      return { status: r.status, body };
    }, [path, method, json === undefined ? null : JSON.stringify(json)] as const);
  };
  const pathIs = (p: string): boolean => {
    try {
      const u = new URL(page.url());
      return u.host === FAKEBANK_HOST && u.pathname === p;
    } catch {
      return false;
    }
  };
  // A page of the signing flow after the signing page (BankID, password,
  // consent, startsign, the way back); an unparsable URL counts as one.
  const inSigningFlowPath = (): boolean => {
    try {
      const u = new URL(page.url());
      if (u.host !== FAKEBANK_HOST) return false;
      return u.pathname.startsWith('/sign/') || u.pathname.startsWith('/signing');
    } catch {
      return true;
    }
  };
  const sessionInfo = (b: unknown): SessionInfo => {
    const s = b as { loggedIn?: unknown; expiresAt?: unknown; sessionId?: unknown } | null;
    return {
      loggedIn: s?.loggedIn === true,
      expiresAt: typeof s?.expiresAt === 'number' ? s.expiresAt : null,
      bankSessionId: typeof s?.sessionId === 'string' ? s.sessionId : null,
    };
  };

  // create-v4 per payment (bodyOf: its body, acceptDuplicate false), then
  // bundles/create-v2 of the operations.
  const register = async (items: PaymentItem[], hooks: PaymentHooks, bodyOf: (item: PaymentItem) => Record<string, unknown>): Promise<Registered> => {
    const operations: unknown[] = [];
    for (const item of items) {
      const body = bodyOf(item);
      let r = await api('/api/payments/giro-payment/create-v4', 'POST', body);
      if (isDuplicateWarning(r.status, r.body)) {
        // Never accepted by itself: only the owner's explicit yes resends.
        if (!(await hooks.confirmDuplicate(item))) throw new Error(`Not paid: the possible duplicate (${item.sender}) was not confirmed.`);
        r = await api('/api/payments/giro-payment/create-v4', 'POST', { ...body, acceptDuplicate: true });
      }
      if (r.status === 401) throw new Error('Not logged in.');
      const ops = (r.body as { bundleOperationsToApprove?: unknown } | null)?.bundleOperationsToApprove;
      if (r.status !== 200 || !Array.isArray(ops) || ops.length === 0) throw new Error(`The bank did not register the payment to ${item.sender} (${r.status}).`);
      operations.push(...ops);
      hooks.registered(item);
    }
    const b = await api('/api/bundles/create-v2', 'POST', { operations });
    if (b.status === 401) throw new Error('Not logged in.');
    const bundle = b.body as { requestId?: unknown; requestIdType?: unknown } | null;
    if (b.status !== 200 || typeof bundle?.requestId !== 'string') throw new Error(`The bank did not make a signing bundle (${b.status}).`);
    return { bundleId: bundle.requestId, items, data: { requestIdType: bundle.requestIdType } };
  };

  // TEST ONLY (PD_BANK_FAKEBANK_BANKID_EACH): one fake BankID per manual payment.
  const each = bankIdEachConnections(process.env.PD_BANK_FAKEBANK_BANKID_EACH).has(connection.id);
  // each: the bank's bundle of every registered manual payment (one per payment), by eInvoiceId. Memory only.
  const eachBundles = new Map<string, { bundleId: string; requestIdType: unknown }>();
  const initsign = async (bundleId: string, requestIdType: unknown, extra: Record<string, unknown> = {}): Promise<string> => {
    const state = Buffer.from(JSON.stringify({ receiptType: 'EINVOICE', bundleVersion: 'v2', dynamicData: [], status: 'WAITING_FOR_SIGNING' })).toString('base64');
    const r = await api('/initsign', 'POST', {
      requestId: bundleId, requestIdType, language: 'nb', mobile: false,
      signingRedirectUrl: `${BASE}/signing-receipt`, urlScheme: '', state, additionalParameters: { isAutoTest: false, ...extra },
    });
    if (r.status === 401) throw new Error('Not logged in.');
    if (r.status !== 200) throw new Error(`The bank did not start the signing (${r.status}).`);
    return signingUrl(r.body);
  };

  const solution: BankingSolution = {
    id: 'fakebank',
    features: () => new Set<Feature>(['transactions', 'keepalive', 'eFaktura', 'payments', 'manualPayments', 'manualPaymentsMessage', ...(each ? ['bankIdPerPayment' as const] : [])]),
    allowlist: () => [FAKEBANK_HOST],

    async isLoggedIn() {
      return sessionInfo((await api('/api/session')).body);
    },

    async login(emit, ask) {
      await ready;
      const now = await solution.isLoggedIn();
      if (now.loggedIn) return now;
      await page.goto(`${BASE}/login`, { timeout: STEP_MS });
      await page.locator('#fnr').fill(fnr());
      await page.getByRole('button', { name: 'Fortsett med BankID' }).click();
      const word = (await page.locator('#reference-word').innerText({ timeout: STEP_MS })).trim();
      emit({ type: 'bankid-waiting', referenceWord: word, message: 'Approve in the BankID app.' });

      await page.waitForURL('**/password', { timeout: BANKID_WAIT_MS });
      const field = page.locator('#password');
      await field.waitFor({ timeout: STEP_MS });
      const label = (await page.locator('label[for="password"]').innerText()).trim();
      const value = await ask('password', label);
      await field.fill(value);
      // Wait for the bank's answer, not the page we are on: waitForURL
      // resolves at once if the current URL already matches, so it must not
      // match the bare /password page (the answer is /code, /password?feil=1
      // or /login when the session is gone).
      await Promise.all([
        page.waitForURL((u) => u.pathname === '/code' || u.pathname === '/login' || u.searchParams.has('feil'), { timeout: STEP_MS }),
        page.getByRole('button', { name: 'Neste' }).click(),
      ]);
      afterSubmit(page.url(), '/code', 'password');

      // One-time code from SMS: a plain text field.
      const codeField = page.locator('#code');
      await codeField.waitFor({ timeout: STEP_MS });
      const codeLabel = (await page.locator('label[for="code"]').innerText()).trim();
      const code = await ask('text', codeLabel);
      await codeField.fill(code);
      await Promise.all([
        page.waitForURL((u) => u.pathname === '/accounts' || u.pathname === '/login' || u.searchParams.has('feil'), { timeout: STEP_MS }),
        page.getByRole('button', { name: 'Logg inn' }).click(),
      ]);
      afterSubmit(page.url(), '/accounts', 'one-time code');
      const info = await solution.isLoggedIn();
      if (!info.loggedIn) throw new Error('Not logged in after the password.');
      return info;
    },

    async keepalive() {
      const r = await api('/api/session/extend', 'POST');
      return r.status === 200 ? sessionInfo(r.body) : { loggedIn: false, expiresAt: null, bankSessionId: null };
    },

    async logout() {
      await ready;
      await page.goto(`${BASE}/logout`, { timeout: STEP_MS });
    },

    async accounts() {
      await ready;
      await page.goto(`${BASE}/accounts`, { timeout: STEP_MS });
      if (new URL(page.url()).pathname !== '/accounts') throw new Error('Not logged in.');
      const rows = await page.$$eval('tr.account', (trs) => trs.map((tr) => ({
        number: (tr as HTMLElement).dataset.number ?? '',
        name: tr.querySelector('.name')?.textContent ?? '',
        amount: (tr.querySelector('.balance') as HTMLElement | null)?.dataset.amount ?? '',
        currency: tr.querySelector('.currency')?.textContent ?? '',
      })));
      return toAccounts(rows, connection.accounts);
    },

    // The fake bank refuses an account it does not list (404); ignored ones never get asked.
    async transactions(account, from, to) {
      if (isIgnored(connection.accounts, account)) throw new Error(`Account ${account} is ignored in the config.`);
      const q = new URLSearchParams({ account, from, to }).toString();
      const r = await api(`/api/transactions?${q}`);
      if (r.status === 401) throw new Error('Not logged in.');
      if (r.status !== 200) throw new Error(`The bank answered ${r.status} for transactions.`);
      return toTransactions(r.body, account);
    },

    async eFakturas() {
      const r = await api('/api/einvoices');
      if (r.status === 401) throw new Error('Not logged in.');
      if (r.status !== 200) throw new Error(`The bank answered ${r.status} for eFaktura.`);
      return toEFakturas(r.body);
    },

    // Like the real bank: the eFaktura page's "Vis" button asks the bank
    // for the hotel URL and opens it in a new tab (window.open).
    async openEFaktura(id) {
      if (!EINVOICE_ID_RE.test(id)) throw new Error('Bad eInvoice id from the bank.');
      await ready;
      await page.goto(`${BASE}/einvoices`, { timeout: STEP_MS });
      if (new URL(page.url()).pathname !== '/einvoices') throw new Error('Not logged in.');
      return await openHotelTab(page, async () => {
        const [resp] = await Promise.all([
          page.waitForResponse((r) => new URL(r.url()).pathname === `/api/einvoices/${id}/view`, { timeout: STEP_MS }),
          page.locator(`button.view[data-id="${id}"]`).click({ timeout: STEP_MS }),
        ]);
        if (resp.status() === 401) throw new Error('Not logged in.');
        const body = await resp.json().catch(() => null) as { url?: unknown } | null;
        return typeof body?.url === 'string' ? body.url : undefined;
      });
    },

    // Payments, shaped like SDC's (Storebrand): create-v4 per payment,
    // bundles/create-v2, initsign -> the signing page, BankID, receipt-v2.
    async registerPayments(items, hooks) {
      return await register(items, hooks, (item) => ({
        action: 'POST', accountCombinedKey: item.fromAccount, amount: item.amount, currencyCode: item.currency,
        externalReferences: { eFaktura: item.eInvoiceId }, giroData: { giroNumber: item.toAccount, kid: item.kid },
        paymentDate: item.paymentDate, acceptDuplicate: false, paymentSpeedOptions: 'NORMAL', updateReceiver: false,
      }));
    },

    // Manual payments (made up, like the eFaktura flow): no
    // externalReferences, giroData with the KID or the message.
    // each (test mode): one bundle per payment, signed one at a time (readApproval/approveManual).
    async registerManualPayments(items, hooks) {
      const bodyOf = (item: PaymentItem): Record<string, unknown> => ({
        action: 'POST', accountCombinedKey: item.fromAccount, amount: item.amount, currencyCode: item.currency,
        giroData: item.kid !== null ? { giroNumber: item.toAccount, kid: item.kid } : { giroNumber: item.toAccount, message: item.message },
        paymentDate: item.paymentDate, acceptDuplicate: false, paymentSpeedOptions: 'NORMAL', updateReceiver: false,
      });
      if (!each) return await register(items, hooks, bodyOf);
      let first: Registered | null = null;
      for (const item of items) {
        const reg = await register([item], hooks, bodyOf);
        eachBundles.set(item.eInvoiceId, { bundleId: reg.bundleId, requestIdType: (reg.data as { requestIdType?: unknown } | undefined)?.requestIdType });
        first ??= reg;
      }
      return { bundleId: first?.bundleId ?? '', items };
    },

    async openSigning(reg) {
      await page.goto(await initsign(reg.bundleId, (reg.data as { requestIdType?: unknown } | undefined)?.requestIdType), { timeout: STEP_MS });
      if (!pathIs('/sign')) throw new Error('The signing page did not open.');
      const text = await page.locator('#signingText').innerText({ timeout: STEP_MS });
      return { text, ...parseSigningText(text) } satisfies SigningPage;
    },

    async sign(sp, emit, ask) {
      // Before the first tick: failures here cannot have signed anything
      // (SigningNotStartedError). The text compared and approved must still
      // be the one on the page. A tab on another page of the signing flow
      // (someone clicked by hand in noVNC) may have signed: a plain Error,
      // the receipt decides.
      if (!pathIs('/sign')) {
        if (inSigningFlowPath()) throw new Error('The bank tab is not on the signing page but in the signing flow: the result is unknown.');
        throw new SigningNotStartedError('Not on the signing page any more: nothing signed.');
      }
      let now: string;
      try {
        now = await page.locator('#signingText').innerText({ timeout: STEP_MS });
      } catch (e) {
        throw new SigningNotStartedError(`The signing text could not be read again: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (now !== sp.text) throw new SigningNotStartedError('The signing text changed before signing: nothing signed.');
      // From here on a failure may come after the bank started signing.
      await page.locator('#acceptCheckbox').check({ timeout: STEP_MS });
      await Promise.all([
        page.waitForURL((u) => u.pathname !== '/sign', { timeout: STEP_MS }),
        page.locator('#startSigningBtn').click({ timeout: STEP_MS }),
      ]);
      if (!pathIs('/sign/bankid')) throw new Error('The bank did not start BankID.');
      emit({ type: 'bankid-waiting', message: 'Approve the payment in the BankID app.' });
      await page.waitForURL((u) => u.pathname === '/sign/password' || u.pathname === '/login', { timeout: BANKID_WAIT_MS });
      afterSubmit(page.url(), '/sign/password', 'BankID confirmation');
      const field = page.locator('#password');
      await field.waitFor({ timeout: STEP_MS });
      const label = (await page.locator('label[for="password"]').innerText()).trim();
      const value = await ask('password', label);
      await field.fill(value);
      await Promise.all([
        page.waitForURL((u) => u.pathname === '/sign/consent' || u.pathname === '/login' || u.searchParams.has('feil'), { timeout: STEP_MS }),
        page.getByRole('button', { name: 'Neste' }).click(),
      ]);
      afterSubmit(page.url(), '/sign/consent', 'password');
      await page.locator('#terms').check({ timeout: STEP_MS });
      await Promise.all([
        page.waitForURL((u) => u.pathname === '/signing-receipt' || u.pathname === '/login', { timeout: STEP_MS }),
        page.locator('#consent-yes').click({ timeout: STEP_MS }),
      ]);
      afterSubmit(page.url(), '/signing-receipt', 'signing');
      const result = new URL(page.url()).searchParams.get('result');
      if (result !== 'ok') throw new Error(`The bank did not complete the signing (result ${result ?? 'missing'}).`);
    },

    // Leaves the signing flow from any of its pages: the signing page's
    // cancel, the consent page's "Avbryt", else (BankID wait, password) the
    // tab goes back to the bank, which stops the BankID page's polling.
    async cancelSigning() {
      if (pathIs('/sign')) {
        await Promise.all([
          page.waitForURL((u) => u.pathname !== '/sign', { timeout: STEP_MS }),
          page.locator('#cancelBtn').click({ timeout: STEP_MS }),
        ]);
      } else if (pathIs('/sign/consent')) {
        await Promise.all([
          page.waitForURL((u) => u.pathname !== '/sign/consent', { timeout: STEP_MS }),
          page.locator('#consent-no').click({ timeout: STEP_MS }),
        ]);
      } else if (pathIs('/sign/bankid') || pathIs('/sign/password')) {
        await page.goto(`${BASE}/accounts`, { timeout: STEP_MS });
      }
    },

    async paymentReceipt(reg) {
      // each: #payEach passes its own bundle id per invoice; the bank's is the one registered
      // for that invoice in this session (memory only: after a restart the bank answers 404,
      // so the outcome stays unknown, never guessed).
      const known = each && reg.items.length === 1 ? eachBundles.get(reg.items[0].eInvoiceId)?.bundleId : undefined;
      const bankBundle = known ?? reg.bundleId;
      const r = await api(`/api/bundles/${encodeURIComponent(bankBundle)}/receipt-v2`);
      if (r.status === 401) throw new Error('Not logged in.');
      if (r.status !== 200) throw new Error(`The bank answered ${r.status} for the receipt.`);
      return toReceiptItems(r.body);
    },
  };
  if (each) {
    // The registered payment's signing page (one block), as the bank shows it. Opens a
    // new app signing each time (the job reads it twice: before and just before signing).
    solution.readApproval = async (item) => {
      const b = eachBundles.get(item.eInvoiceId);
      if (!b) throw new Error('This payment was not registered in this job.');
      await page.goto(await initsign(b.bundleId, b.requestIdType, { bankIdApp: true }), { timeout: STEP_MS });
      if (!pathIs('/sign')) throw new Error('The signing page did not open.');
      const text = await page.locator('#signingText').innerText({ timeout: STEP_MS });
      return { text, ...parseSigningText(text), data: { signingId: new URL(page.url()).searchParams.get('signingid') } } satisfies SigningPage;
    };
    // Signs that one payment: the text unchanged, then what BankID will show checked
    // exactly against the payment (account to pay to, amount) before BankID starts;
    // then BankID (the code word as bankid-waiting) and the consent. Like sign(): a
    // failure before the first tick is a SigningNotStartedError.
    solution.approveManual = async (item, sp, emit) => {
      if (!pathIs('/sign')) throw new SigningNotStartedError('Not on the signing page any more: nothing signed.');
      let now: string;
      try {
        now = await page.locator('#signingText').innerText({ timeout: STEP_MS });
      } catch (e) {
        throw new SigningNotStartedError(`The signing text could not be read again: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (now !== sp.text) throw new SigningNotStartedError('The signing text changed before signing: nothing signed.');
      const sid = (sp.data as { signingId?: unknown } | undefined)?.signingId;
      if (typeof sid !== 'string' || sid === '') throw new SigningNotStartedError('No signing id: nothing signed.');
      const t = await api(`/sign/bankid-text?${new URLSearchParams({ signingid: sid })}`).catch(() => null);
      const problem = t === null || t.status !== 200 ? 'what BankID would show could not be read' : bankIdTextProblem((t.body as { text?: unknown } | null)?.text, item);
      if (problem !== null) {
        if (pathIs('/sign')) await solution.cancelSigning!(sp).catch(() => {});
        throw new SigningNotStartedError(`${problem}: stopped before BankID, nothing signed.`);
      }
      // From here on a failure may come after the bank started signing.
      await page.locator('#acceptCheckbox').check({ timeout: STEP_MS });
      await Promise.all([
        page.waitForURL((u) => u.pathname !== '/sign', { timeout: STEP_MS }),
        page.locator('#startSigningBtn').click({ timeout: STEP_MS }),
      ]);
      if (!pathIs('/sign/bankid')) throw new Error('The bank did not start BankID.');
      const word = (await page.locator('#reference-word').innerText({ timeout: STEP_MS })).trim();
      emit({ type: 'bankid-waiting', referenceWord: word, message: 'Approve the payment in the BankID app: check the amount and the account there.' });
      await page.waitForURL((u) => u.pathname === '/sign/consent' || u.pathname === '/login', { timeout: BANKID_WAIT_MS });
      afterSubmit(page.url(), '/sign/consent', 'BankID confirmation');
      await page.locator('#terms').check({ timeout: STEP_MS });
      await Promise.all([
        page.waitForURL((u) => u.pathname === '/signing-receipt' || u.pathname === '/login', { timeout: STEP_MS }),
        page.locator('#consent-yes').click({ timeout: STEP_MS }),
      ]);
      afterSubmit(page.url(), '/signing-receipt', 'signing');
      const result = new URL(page.url()).searchParams.get('result');
      if (result !== 'ok') throw new Error(`The bank did not complete the signing (result ${result ?? 'missing'}).`);
    };
  }
  return solution;
};
