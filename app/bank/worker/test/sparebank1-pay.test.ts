// sparebank1 phase 3: paying eFakturas, one approval per invoice. The pure
// parts (paths, the invoice's GET, the approval line and body, the
// approval answer, BankID's text, the receipt), then readApproval /
// approveEFaktura / paymentReceipt against a fake page: in-page API answers
// from a table, BankID's answers as fake responses (no browser). Fake data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sparebank1Factory } from '../src/banks/sparebank1.ts';
import {
  amountOre, approvalBody, approvalFrom, approvalLine, approvalText, bankIdStatement, canPayFrom, confirmApprovalPath, efakturaPageUrl,
  initiateApprovalPath, invoicePath, isAuthorizationResponse, isDuplicateAnswer, isSigningDone, PAY_ACCOUNTS_PATH, receiptItemOf,
  signingDoneUrl, stageOf, statementAmountOre, toBankInvoice,
} from '../src/banks/sparebank1-api.ts';
import { compareSigning, matchReceipt, osloToday, parseSigningText, receiptOutcome, SigningNotStartedError } from '../src/payments.ts';
import type { ConfigAccount } from '../src/config.ts';
import type { JobEvent, PaymentItem } from '../src/types.ts';

const B = 'https://www.sparebank1.no';
const API = '/api/personal/banking';
const ID = '1000000001';
const CONFIG: ConfigAccount[] = [{ number: '1234.56.78901', name: 'Brukskonto', subject: 'privat' }];
// Far in the future, so "today" never moves the date in these tests.
const DUE = '2099-12-20';

const inv = (over: Record<string, unknown> = {}) => ({
  eFakturaId: ID,
  issuer: { id: '999888777', name: 'Fake Strøm AS', type: 'CORPORATE' },
  eFakturaReference: 'ref', documentType: 'INVOICE', status: 'NEW', kid: '1234567890123',
  originalPaymentDetails: { dueDate: DUE, amount: { amount: '1234.50', currency: 'NOK' }, minimumAmount: null },
  notificationDate: '2099-12-01', toAccountNumber: '12345678903', defaultDebitAccountNumber: '12345678901',
  isSigningRequiredOnApproval: false, ...over,
});
const item = (over: Partial<PaymentItem> = {}): PaymentItem => ({
  eInvoiceId: ID, fromAccount: '1234.56.78901', amount: 1234.5, currency: 'NOK', toAccount: '12345678903', kid: '1234567890123',
  paymentDate: DUE, sender: 'Fake Strøm AS', ...over,
});
const account = (number: string, props: Record<string, unknown> = {}) => ({
  key: 'FAKEKEY', accountNumber: number, name: 'Fake', currencyCode: 'NOK',
  accountProperties: { isPaymentFromEnabled: true, isBlocked: false, isDefaultPaymentAccount: false, ...props },
});
const ACCOUNTS = { accounts: [account('12345678901'), account('12345678902', { isPaymentFromEnabled: false })] };
// BankID's permission.statement: base64 of {nonce, text, lang}.
const statementOf = (text: string) => Buffer.from(JSON.stringify({ nonce: 'fake-nonce', text, lang: 'nb-NO' })).toString('base64');
const authorizationAnswer = (text: string) => ({ permission: { id: 'p', type: 'legacyPaymentText.v1', statement: statementOf(text), digest: 'd' }, accessToken: 'fake' });

test('paths, the signing host stage, the way back', () => {
  assert.equal(invoicePath(ID), `${API}/efaktura/invoice/${ID}`);
  assert.equal(initiateApprovalPath(ID, true), `${API}/efaktura/invoice/${ID}/initiateApproval?abortOnDuplicatePayment=true`);
  assert.equal(confirmApprovalPath(ID, false), `${API}/efaktura/invoice/${ID}/confirmApproval?abortOnDuplicatePayment=false`);
  assert.equal(efakturaPageUrl('sor-norge', ID), `${B}/sor-norge/nettbank-privat/betaling/efaktura/endre/${ID}`);
  assert.equal(signingDoneUrl('sor-norge'), `${B}/sor-norge/nettbank-privat/betaling/efaktura/signering-fullfort`);
  assert.throws(() => invoicePath('../x'), /Bad eInvoice id/);
  assert.ok(isSigningDone(`${B}/sor-norge/nettbank-privat/betaling/efaktura/signering-fullfort`));
  assert.ok(!isSigningDone(`${B}/sor-norge/nettbank-privat/betaling/efaktura`));
  assert.ok(!isSigningDone('https://sign.sparebank1.no/sor-norge/nettbank-privat/betaling/efaktura/signering-fullfort'));
  assert.equal(stageOf('https://sign.sparebank1.no/signing/client/iref-fake'), 'signing');
  assert.equal(stageOf('https://sign.sparebank1.no.evil.test/signing'), 'other');
  assert.ok(PAY_ACCOUNTS_PATH.startsWith(`${API}/accounts?includeNokAccounts=true`));
});

test('toBankInvoice: the GET mapped; another id refused; amounts in øre exactly', () => {
  const b = toBankInvoice(inv(), ID);
  assert.deepEqual(b, {
    eInvoiceId: ID, status: 'NEW', documentType: 'INVOICE', issuer: 'Fake Strøm AS', amountOre: 123450, currency: 'NOK', dueDate: DUE,
    kid: '1234567890123', toAccount: '12345678903', signingRequired: false, useToday: false, processedInBank: null, updated: false,
  });
  assert.throws(() => toBankInvoice(inv({ eFakturaId: '1000000002' }), ID), /another eFaktura/);
  assert.throws(() => toBankInvoice([], ID), /Unexpected/);
  const upd = toBankInvoice(inv({ status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA', updatedPaymentDetails: { dueDate: '2099-12-21', amount: { amount: '99.9', currency: 'NOK' } } }), ID);
  assert.deepEqual([upd.amountOre, upd.dueDate, upd.updated, upd.processedInBank], [9990, '2099-12-21', true, 'SPAREBANK 1 SØR-NORGE ASA']);
  assert.deepEqual(['1234.50', '1234.5', '0.07', '1234', 12.3, '12,30', '1.234', '-5.00', 'x'].map(amountOre), [123450, 123450, 7, 123400, 1230, null, null, null, null]);
});

test('canPayFrom: listed, payments enabled, not blocked', () => {
  assert.equal(canPayFrom(ACCOUNTS, '1234.56.78901'), true);
  assert.equal(canPayFrom(ACCOUNTS, '1234.56.78902'), false); // isPaymentFromEnabled false
  assert.equal(canPayFrom({ accounts: [account('12345678901', { isBlocked: true })] }, '12345678901'), false);
  assert.equal(canPayFrom(ACCOUNTS, '1234.56.78999'), false);
  assert.throws(() => canPayFrom({}, '12345678901'), /Unexpected account list/);
});

test('approvalLine / approvalText: read back to the same line; matches the payment exactly; anything odd is a mismatch', () => {
  const line = approvalLine(item(), toBankInvoice(inv(), ID), true, '2099-12-01');
  assert.deepEqual(line, { fromAccount: '1234.56.78901', date: '20.12.2099', amount: '1 234,50 NOK', toAccount: '12345678903', kid: '1234567890123',
    ownText: 'Fake Strøm AS', paymentType: 'INVOICE', extra: [] });
  const text = approvalText(line);
  assert.deepEqual(parseSigningText(text), { lines: [line], unknown: [] });
  assert.equal(compareSigning([item()], [line]).ok, true);
  // Overdue: the bank pays today, so does the payment.
  assert.equal(approvalLine(item(), toBankInvoice(inv({ originalPaymentDetails: { dueDate: '2099-11-01', amount: { amount: '1234.50', currency: 'NOK' } } }), ID), true, '2099-12-01').date, '01.12.2099');
  const cases: [string, ReturnType<typeof approvalLine>, string][] = [
    ['amount', approvalLine(item(), toBankInvoice(inv({ originalPaymentDetails: { dueDate: DUE, amount: { amount: '1234.51', currency: 'NOK' } } }), ID), true, '2099-12-01'), 'amount'],
    ['to account', approvalLine(item(), toBankInvoice(inv({ toAccountNumber: '12345678904' }), ID), true, '2099-12-01'), 'to account'],
    ['KID', approvalLine(item(), toBankInvoice(inv({ kid: '1234567890124' }), ID), true, '2099-12-01'), 'KID'],
    ['date', approvalLine(item(), toBankInvoice(inv({ originalPaymentDetails: { dueDate: '2099-12-21', amount: { amount: '1234.50', currency: 'NOK' } } }), ID), true, '2099-12-01'), 'date'],
    ['from account not offered', approvalLine(item(), toBankInvoice(inv(), ID), false, '2099-12-01'), 'from account'],
    ['currency', approvalLine(item(), toBankInvoice(inv({ originalPaymentDetails: { dueDate: DUE, amount: { amount: '1234.50', currency: 'SEK' } } }), ID), true, '2099-12-01'), 'amount'],
    ['already processed', approvalLine(item(), toBankInvoice(inv({ status: 'PROCESSED' }), ID), true, '2099-12-01'), 'Status: PROCESSED'],
    ['a credit note', approvalLine(item(), toBankInvoice(inv({ documentType: 'CREDIT_NOTE' }), ID), true, '2099-12-01'), 'Dokumenttype: CREDIT_NOTE'],
    ['changed amount', approvalLine(item(), toBankInvoice(inv({ updatedPaymentDetails: { dueDate: DUE, amount: { amount: '1234.50', currency: 'NOK' } } }), ID), true, '2099-12-01'), 'updatedPaymentDetails'],
  ];
  for (const [name, l, problem] of cases) {
    const p = parseSigningText(approvalText(l));
    assert.deepEqual(p.lines, [l], name);
    const c = compareSigning([item()], p.lines, p.unknown);
    assert.equal(c.ok, false, name);
    assert.ok(c.problems.join(' ').includes(problem), `${name}: ${c.problems.join(' ')}`);
  }
  // A name with line breaks stays on one line.
  const odd = approvalLine(item(), toBankInvoice(inv({ issuer: { name: 'Fake\nKID: 999' } }), ID), true, '2099-12-01');
  assert.deepEqual(parseSigningText(approvalText(odd)).lines, [odd]);
});

test('approvalBody: as the page builds it; the date only after today, the redirect only when signing is needed', () => {
  assert.deepEqual(approvalBody(item(), '2099-12-01', false, 'https://x/done'), {
    paymentSource: { type: 'DEBIT_ACCOUNT', accountNumber: '12345678901' }, amount: '1234.50', dueDate: DUE,
  });
  assert.deepEqual(approvalBody(item({ paymentDate: '2099-12-01', amount: 7 }), '2099-12-01', true, 'https://x/done'), {
    paymentSource: { type: 'DEBIT_ACCOUNT', accountNumber: '12345678901' }, amount: '7.00', webClientSigningOptions: { redirectUrl: 'https://x/done' },
  });
  assert.equal(approvalBody(item({ amount: 0.1 }), '2099-12-01', false, '').amount, '0.10');
  assert.throws(() => approvalBody(item({ fromAccount: '1234567890' }), '2099-12-01', false, ''), /11 digits/);
  assert.throws(() => approvalBody(item({ amount: 1.005 }), '2099-12-01', false, ''), /whole øre/);
  assert.throws(() => approvalBody(item({ currency: 'SEK' }), '2099-12-01', false, ''), /whole øre/);
});

test('approvalFrom / isDuplicateAnswer: no signing, web signing on sign.sparebank1.no only; the jwt never in an error', () => {
  assert.deepEqual(approvalFrom({ signingRequirement: 'NO_SIGNING_REQUIRED' }), { signing: 'none' });
  assert.deepEqual(approvalFrom({ signingRequirement: 'SIGNING_REQUIRED', webClientSigningData: { jwt: 'fake.jwt.secret', signingUrl: 'https://sign.sparebank1.no/signing/client/iref-fake' } }),
    { signing: 'web', jwt: 'fake.jwt.secret', signingUrl: 'https://sign.sparebank1.no/signing/client/iref-fake' });
  for (const bad of [
    { signingRequirement: 'SIGNING_REQUIRED', webClientSigningData: { jwt: 'fake.jwt.secret', signingUrl: 'https://evil.test/signing' } },
    { signingRequirement: 'SIGNING_REQUIRED', webClientSigningData: { jwt: 'fake.jwt.secret', signingUrl: 'http://sign.sparebank1.no/x' } },
    { signingRequirement: 'SIGNING_REQUIRED', nativeAppSigningData: { x: 1 } },
    { signingRequirement: 'MAYBE' }, null, [],
  ]) {
    assert.throws(() => approvalFrom(bad), (e: Error) => !e.message.includes('fake.jwt.secret') && !e.message.includes('evil'));
  }
  assert.equal(isDuplicateAnswer({ errors: [{ code: 'duplicate.payment', httpCode: 400 }] }), true);
  assert.equal(isDuplicateAnswer({ errors: [{ code: 'other' }] }), false);
  assert.equal(isDuplicateAnswer(null), false);
});

test('BankID\'s text: the statement decoded, its amount; the authorization call', () => {
  assert.ok(isAuthorizationResponse('https://app.bankid.no/oidc/v1/authorization', 'POST'));
  assert.ok(!isAuthorizationResponse('https://app.bankid.no/oidc/v1/authorization', 'GET'));
  assert.ok(!isAuthorizationResponse('https://app.bankid.no.evil.test/oidc/v1/authorization', 'POST'));
  const text = bankIdStatement(authorizationAnswer('\nGodkjenn eFaktura\nmed beløp 1 234,50 \n'));
  assert.equal(text, '\nGodkjenn eFaktura\nmed beløp 1 234,50 \n');
  assert.equal(statementAmountOre(text), 123450);
  assert.equal(statementAmountOre('Godkjenn eFaktura med beløp 1234,50'), 123450);
  assert.equal(statementAmountOre('Godkjenn eFaktura med beløp 999,99'), 99999);
  assert.equal(statementAmountOre('Godkjenn betaling med beløp 999,99'), null);
  assert.equal(statementAmountOre('Godkjenn eFaktura med beløp 999,99 til konto 1234'), null);
  assert.equal(statementAmountOre(null), null);
  assert.equal(bankIdStatement({ permission: { statement: 'not base64 json!' } }), null);
  assert.equal(bankIdStatement({}), null);
});

const TODAY = '2099-12-01';
test('receiptItemOf: PROCESSED = COMPLETED (matches the payment); NEW unknown; DELETED a rejection', () => {
  const processed = toBankInvoice(inv({ status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA', updatedPaymentDetails: { dueDate: DUE, amount: { amount: '1234.50', currency: 'NOK' } } }), ID);
  const r = receiptItemOf(item(), processed, true, TODAY);
  assert.deepEqual(r, { isSuccess: true, status: 'COMPLETED', toAccount: '12345678903', kid: '1234567890123', amount: 1234.5, paymentDate: DUE, fromAccount: '1234.56.78901', eInvoiceId: ID });
  assert.deepEqual(matchReceipt([item()], [r]), [r]);
  assert.equal(receiptOutcome(r, true), 'completed');
  // Approved with another amount (by hand in the netbank): not this payment.
  const other = receiptItemOf(item(), toBankInvoice(inv({ status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA', updatedPaymentDetails: { dueDate: DUE, amount: { amount: '100.00', currency: 'NOK' } } }), ID), true, TODAY);
  assert.deepEqual(matchReceipt([item()], [other]), [null]);
  // PROCESSED without the bank's name: not taken as approved.
  assert.equal(receiptItemOf(item(), toBankInvoice(inv({ status: 'PROCESSED' }), ID), true, TODAY).status, 'PROCESSED');
  const fresh = receiptItemOf(item(), toBankInvoice(inv(), ID), true, TODAY);
  assert.equal(receiptOutcome(matchReceipt([item()], [fresh])[0], false), 'unknown');
  const deleted = receiptItemOf(item(), toBankInvoice(inv({ status: 'DELETED' }), ID), false, TODAY);
  assert.equal(receiptOutcome(matchReceipt([item()], [deleted])[0], false), 'failed');
});

test('receiptItemOf: PROCESSED at SpareBank 1 but not approved in this session -> paid, the paying account not confirmed', () => {
  const processed = toBankInvoice(inv({ status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA', updatedPaymentDetails: { dueDate: DUE, amount: { amount: '1234.50', currency: 'NOK' } } }), ID);
  const r = receiptItemOf(item(), processed, false, TODAY);
  assert.deepEqual([r.isSuccess, r.status, r.fromAccount, r.payerConfirmed, r.note], [true, 'COMPLETED', null, false, 'paid at SpareBank 1; the paying account was not confirmed']);
  assert.deepEqual(matchReceipt([item()], [r]), [r]);
  assert.equal(receiptOutcome(matchReceipt([item()], [r])[0], false), 'completed');
  // Approved here: our account, confirmed.
  const ours = receiptItemOf(item(), processed, true, TODAY);
  assert.deepEqual([ours.fromAccount, ours.payerConfirmed, ours.note], ['1234.56.78901', undefined, undefined]);
  // Another amount, to account or KID: not this payment (unknown).
  for (const over of [{ updatedPaymentDetails: { dueDate: DUE, amount: { amount: '1234.00', currency: 'NOK' } } }, { toAccountNumber: '12345678904' }, { kid: '1234567890124' }]) {
    const o = receiptItemOf(item(), toBankInvoice(inv({ status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA', updatedPaymentDetails: { dueDate: DUE, amount: { amount: '1234.50', currency: 'NOK' } }, ...over }), ID), false, TODAY);
    assert.equal(receiptOutcome(matchReceipt([item()], [o])[0], true), 'unknown', JSON.stringify(over));
  }
  // Processed in another bank (the field names it): not taken as paid here.
  const elsewhere = receiptItemOf(item(), toBankInvoice(inv({ status: 'PROCESSED', processedInBank: 'STOREBRAND BANK ASA', updatedPaymentDetails: { dueDate: DUE, amount: { amount: '1234.50', currency: 'NOK' } } }), ID), false, TODAY);
  assert.equal(receiptOutcome(matchReceipt([item()], [elsewhere])[0], true), 'unknown');
  // The from account is only ever left out with payerConfirmed false: a receipt without one otherwise never matches.
  assert.deepEqual(matchReceipt([item()], [{ ...r, payerConfirmed: undefined }]), [null]);
});

test('receiptItemOf: an overdue invoice (due yesterday) and one due today, paid today -> the date the bank paid (today), matched', () => {
  const paidToday = item({ paymentDate: TODAY }); // the job: overdue or due today -> today
  for (const due of ['2099-11-30', TODAY]) {
    // The bank's approved details keep the invoice's own due date, or there are none.
    for (const upd of [{ updatedPaymentDetails: { dueDate: due, amount: { amount: '1234.50', currency: 'NOK' } } }, {}]) {
      const b = toBankInvoice(inv({ status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA', originalPaymentDetails: { dueDate: due, amount: { amount: '1234.50', currency: 'NOK' } }, ...upd }), ID);
      const r = receiptItemOf(paidToday, b, true, TODAY);
      assert.equal(r.paymentDate, TODAY, `${due} ${JSON.stringify(upd)}`);
      assert.equal(receiptOutcome(matchReceipt([paidToday], [r])[0], true), 'completed', due);
    }
  }
  // Read days later (a marker resolved later): still the day it was paid.
  const later = toBankInvoice(inv({ status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA', originalPaymentDetails: { dueDate: '2099-11-30', amount: { amount: '1234.50', currency: 'NOK' } } }), ID);
  assert.equal(receiptItemOf(paidToday, later, true, '2099-12-05').paymentDate, TODAY);
  // A future payment the bank approved for an earlier day than ours: not this payment.
  const earlier = toBankInvoice(inv({ status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA', updatedPaymentDetails: { dueDate: '2099-12-10', amount: { amount: '1234.50', currency: 'NOK' } } }), ID);
  const r = receiptItemOf(item(), earlier, true, TODAY);
  assert.equal(r.paymentDate, '2099-12-10');
  assert.deepEqual(matchReceipt([item()], [r]), [null]);
  // The bank's later date (moved off a holiday) is kept: within the receipt's slack.
  const moved = toBankInvoice(inv({ status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA', updatedPaymentDetails: { dueDate: '2099-12-22', amount: { amount: '1234.50', currency: 'NOK' } } }), ID);
  assert.equal(receiptItemOf(item(), moved, true, TODAY).paymentDate, '2099-12-22');
});

// --- the implementation against a fake page ---------------------------------------------

type Answer = { status: number; body?: unknown };
type Fake = {
  invoice: () => Answer;                       // GET efaktura/invoice/{id}
  accounts?: () => Answer;
  initiate?: (abort: boolean, body: unknown) => Answer;
  confirm?: (abort: boolean, body: unknown) => Answer;
  statement?: string | null;                   // BankID's text (null: no authorization answer)
  word?: string;                               // the code word in the fallback answer
  onWaiting?: (setUrl: (u: string) => void) => void; // the owner in the app: where the tab goes
  visible?: string[];                          // selectors shown on BankID / the sign page
  clearFails?: boolean;                        // clearing the page's sessionStorage throws
};
const DONE = `${B}/sor-norge/nettbank-privat/betaling/efaktura/signering-fullfort`;
const SIGN_URL = 'https://sign.sparebank1.no/signing/client/iref-fake';
function fakeBank(f: Fake) {
  const calls: string[] = [];
  const posts: { path: string; body: unknown }[] = [];
  const gotos: string[] = [];
  const order: string[] = []; // navigations and the session storage clear, in order
  const events: Omit<JobEvent, 'time'>[] = [];
  let url = `${B}/sor-norge/nettbank-privat/oversikt`;
  const waiters: { pred: (r: unknown) => boolean; resolve: (r: unknown) => void; reject: (e: Error) => void }[] = [];
  const resp = (u: string, body: unknown) => ({ url: () => u, request: () => ({ method: () => 'POST' }), json: async () => body });
  const page = {
    url: () => url,
    goto: async (u: string) => {
      gotos.push(u);
      order.push(`goto ${u}`);
      url = u;
      if (u === SIGN_URL) {
        // The sign service redirects to BankID; BankID's page answers its calls.
        url = 'https://app.bankid.no/authorization';
        const answers = [
          ...(f.statement === null ? [] : [resp('https://app.bankid.no/oidc/v1/authorization', authorizationAnswer(f.statement ?? '\nGodkjenn eFaktura\nmed beløp 1 234,50 \n'))]),
          resp('https://app.bankid.no/oidc/v1/fallback', { backchannel: { userChallenge: { type: 'poetry', value: f.word ?? 'Fake ord' } } }),
        ];
        for (const w of waiters.splice(0)) {
          const r = answers.find((a) => w.pred(a));
          if (r) w.resolve(r);
          else w.reject(new Error('timeout'));
        }
      }
    },
    waitForResponse: (pred: (r: unknown) => boolean) => new Promise((resolve, reject) => { waiters.push({ pred, resolve, reject }); }),
    waitForTimeout: async () => { await new Promise((r) => setImmediate(r)); },
    waitForLoadState: async () => {},
    frames: () => [],
    locator: (sel: string) => ({
      isVisible: async () => (f.visible ?? ['#consumption_device_challenge_value']).includes(sel),
      textContent: async () => null,
    }),
    evaluate: async (fn: unknown, arg?: { path?: string; method?: string; body?: string }) => {
      if (arg && typeof arg.path === 'string') {
        const method = arg.method ?? 'GET';
        calls.push(`${method} ${arg.path}`);
        const u = new URL(`${B}${arg.path}`);
        const json = (a: Answer) => ({ status: a.status, type: 'basic', contentType: 'application/json', body: a.body ?? null });
        if (u.pathname === `${API}/efaktura/agreement`) return json({ status: 200, body: { isActive: true } });
        if (u.pathname === `${API}/accounts`) return json(f.accounts?.() ?? { status: 200, body: ACCOUNTS });
        if (u.pathname === `${API}/efaktura/invoice/${ID}`) return json(f.invoice());
        const body = arg.body === undefined ? null : JSON.parse(arg.body);
        const abort = u.searchParams.get('abortOnDuplicatePayment') === 'true';
        if (method === 'POST') posts.push({ path: arg.path, body });
        if (method === 'POST' && u.pathname === `${API}/efaktura/invoice/${ID}/initiateApproval`) return json(f.initiate?.(abort, body) ?? { status: 500 });
        if (method === 'POST' && u.pathname === `${API}/efaktura/invoice/${ID}/confirmApproval`) return json(f.confirm?.(abort, body) ?? { status: 500 });
        return json({ status: 404 });
      }
      if (String(fn).includes('sessionStorage')) {
        if (f.clearFails) throw new Error('Execution context was destroyed');
        order.push(`clear ${String(fn).includes('@pm-betaling/SIGN_EFAKTURA') ? 'SIGN_EFAKTURA' : '?'}`);
        return true;
      }
      return String(fn).includes('xcsrftoken') ? 'fake-csrf' : true;
    },
  };
  const s = sparebank1Factory({ page: page as never, connection: { id: 'sb1', implementation: 'sparebank1', accounts: CONFIG } as never, fnr: () => '01010112345' });
  const emit = (e: Omit<JobEvent, 'time'>) => {
    events.push(e);
    if (e.type === 'bankid-waiting') f.onWaiting?.((u) => { url = u; });
  };
  return { s, calls, posts, gotos, order, events, emit, setUrl: (u: string) => { url = u; } };
}
const noDuplicate = { confirmDuplicate: async () => { throw new Error('not asked'); } };
const ask = async () => { throw new Error('nothing to type'); };
const ok = (b: unknown = {}) => ({ status: 200, body: b });

test('readApproval: the bank\'s data as one signing line; nothing sent', async () => {
  const { s, posts } = fakeBank({ invoice: () => ok(inv()) });
  const p = await s.readApproval!(item());
  assert.deepEqual(p.lines.length, 1);
  assert.equal(compareSigning([item()], p.lines, p.unknown).ok, true);
  assert.deepEqual(parseSigningText(p.text), { lines: p.lines, unknown: p.unknown });
  assert.deepEqual(p.data, { signingRequired: false });
  assert.deepEqual(posts, []);
});

test('approveEFaktura: no signing needed -> initiateApproval alone (as the page sends it), no BankID', async () => {
  const fb = fakeBank({ invoice: () => ok(inv()), initiate: () => ok({ signingRequirement: 'NO_SIGNING_REQUIRED' }) });
  const page = await fb.s.readApproval!(item());
  await fb.s.approveEFaktura!(item(), page, fb.emit, ask, noDuplicate);
  assert.deepEqual(fb.posts, [{ path: `${API}/efaktura/invoice/${ID}/initiateApproval?abortOnDuplicatePayment=true`,
    body: { paymentSource: { type: 'DEBIT_ACCOUNT', accountNumber: '12345678901' }, amount: '1234.50', dueDate: DUE } }]);
  assert.ok(fb.gotos.includes(`${B}/sor-norge/nettbank-privat/betaling/efaktura/endre/${ID}`));
  assert.ok(!fb.events.some((e) => e.type === 'bankid-waiting'));
});

test('approveEFaktura: the bank\'s data changed since the check -> SigningNotStartedError, nothing sent', async () => {
  let amount = '1234.50';
  const fb = fakeBank({ invoice: () => ok(inv({ originalPaymentDetails: { dueDate: DUE, amount: { amount, currency: 'NOK' } } })), initiate: () => ok({ signingRequirement: 'NO_SIGNING_REQUIRED' }) });
  const page = await fb.s.readApproval!(item());
  amount = '1234.60';
  await assert.rejects(fb.s.approveEFaktura!(item(), page, fb.emit, ask, noDuplicate), (e: Error) => e instanceof SigningNotStartedError && /changed/.test(e.message));
  assert.deepEqual(fb.posts, []);
  // Not logged in any more: also nothing sent.
  const out = fakeBank({ invoice: () => ({ status: 401 }) });
  await assert.rejects(out.s.approveEFaktura!(item(), page, out.emit, ask, noDuplicate), SigningNotStartedError);
  assert.deepEqual(out.posts, []);
});

test('approveEFaktura: the duplicate warning asks the owner; no -> not approved; yes -> sent again with abortOnDuplicatePayment=false', async () => {
  const dup = { status: 400, body: { errors: [{ code: 'duplicate.payment', httpCode: 400 }] } };
  const no = fakeBank({ invoice: () => ok(inv()), initiate: () => dup });
  const page = await no.s.readApproval!(item());
  let asked = 0;
  await assert.rejects(no.s.approveEFaktura!(item(), page, no.emit, ask, { confirmDuplicate: async () => { asked++; return false; } }),
    (e: Error) => e instanceof SigningNotStartedError && /duplicate/.test(e.message));
  assert.equal(asked, 1);
  assert.equal(no.posts.length, 1);
  const yes = fakeBank({ invoice: () => ok(inv()), initiate: (abort) => (abort ? dup : ok({ signingRequirement: 'NO_SIGNING_REQUIRED' })) });
  await yes.s.approveEFaktura!(item(), page, yes.emit, ask, { confirmDuplicate: async () => true });
  assert.deepEqual(yes.posts.map((p) => p.path.split('?')[1]), ['abortOnDuplicatePayment=true', 'abortOnDuplicatePayment=false']);
});

test('approveEFaktura: a 4xx -> the invoice read back: still NEW and unchanged = refused (SigningNotStartedError); a 500 or an odd answer is a plain Error (outcome unknown)', async () => {
  for (const [answer, notStarted] of [[{ status: 422, body: { errors: [{ code: 'x' }] } }, true], [{ status: 500 }, false], [ok({ signingRequirement: 'MAYBE' }), false]] as [Answer, boolean][]) {
    const fb = fakeBank({ invoice: () => ok(inv()), initiate: () => answer });
    const page = await fb.s.readApproval!(item());
    await assert.rejects(fb.s.approveEFaktura!(item(), page, fb.emit, ask, noDuplicate), (e: Error) => (e instanceof SigningNotStartedError) === notStarted);
    assert.equal(fb.posts.length, 1);
  }
});

test('approveEFaktura: a 4xx but the invoice read back is not untouched (processed, changed, or unreadable) -> a plain Error: unknown, locked', async () => {
  const after: [string, () => Answer][] = [
    ['processed', () => ok(inv({ status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA', updatedPaymentDetails: { dueDate: DUE, amount: { amount: '1234.50', currency: 'NOK' } } }))],
    ['NEW with updatedPaymentDetails', () => ok(inv({ updatedPaymentDetails: { dueDate: DUE, amount: { amount: '1234.50', currency: 'NOK' } } }))],
    ['unreadable', () => ({ status: 500 })],
  ];
  for (const [name, back] of after) {
    let sent = false;
    const fb = fakeBank({ invoice: () => (sent ? back() : ok(inv())), initiate: () => { sent = true; return { status: 400, body: { errors: [{ code: 'x' }] } }; } });
    const page = await fb.s.readApproval!(item());
    await assert.rejects(fb.s.approveEFaktura!(item(), page, fb.emit, ask, noDuplicate), (e: Error) => !(e instanceof SigningNotStartedError), name);
    // Its receipt: processed at the bank -> paid (payer not confirmed); else unknown.
    const r = await fb.s.paymentReceipt!({ bundleId: 'b', items: [item()] }).catch(() => null);
    const outcome = r === null ? 'unknown' : receiptOutcome(matchReceipt([item()], r)[0], false);
    assert.equal(outcome, name === 'processed' ? 'completed' : 'unknown', name);
    if (name === 'processed') assert.equal(r![0].payerConfirmed, false);
  }
  // A read-back that changes within the polls (NEW first, then processed): not refused.
  let reads = 0;
  let posted = false;
  const late = fakeBank({ invoice: () => (posted && ++reads > 2 ? ok(inv({ status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA', updatedPaymentDetails: { dueDate: DUE, amount: { amount: '1234.50', currency: 'NOK' } } })) : ok(inv())),
    initiate: () => { posted = true; return { status: 400, body: { errors: [{ code: 'x' }] } }; } });
  const p2 = await late.s.readApproval!(item());
  await assert.rejects(late.s.approveEFaktura!(item(), p2, late.emit, ask, noDuplicate), (e: Error) => !(e instanceof SigningNotStartedError));
  assert.ok(reads >= 3, String(reads));
  // The duplicate warning is only asked about when the invoice is untouched.
  let sent = false;
  const dup = fakeBank({ invoice: () => (sent ? ok(inv({ status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA' })) : ok(inv())),
    initiate: () => { sent = true; return { status: 400, body: { errors: [{ code: 'duplicate.payment' }] } }; } });
  const page = await dup.s.readApproval!(item());
  await assert.rejects(dup.s.approveEFaktura!(item(), page, dup.emit, ask, noDuplicate), (e: Error) => !(e instanceof SigningNotStartedError) && !/not asked/.test(e.message));
});

test('approveEFaktura: the approval answered 500 but the bank shows it PROCESSED -> the receipt says paid (payer confirmed only when approved here)', async () => {
  let sent = false;
  const fb = fakeBank({ invoice: () => (sent ? ok(inv({ status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA', updatedPaymentDetails: { dueDate: DUE, amount: { amount: '1234.50', currency: 'NOK' } } })) : ok(inv())), initiate: () => { sent = true; return { status: 500 }; } });
  const page = await fb.s.readApproval!(item());
  await assert.rejects(fb.s.approveEFaktura!(item(), page, fb.emit, ask, noDuplicate), (e: Error) => !(e instanceof SigningNotStartedError) && /500/.test(e.message));
  const r = await fb.s.paymentReceipt!({ bundleId: 'b', items: [item()] });
  assert.equal(receiptOutcome(matchReceipt([item()], r)[0], false), 'completed');
  assert.deepEqual([r[0].payerConfirmed, r[0].fromAccount], [false, null]);
});

test('approveEFaktura with BankID: the netbank page\'s signing keys cannot be cleared -> stopped before the signing (SigningNotStartedError: nothing confirmed)', async () => {
  const fb = fakeBank(signing({ clearFails: true }));
  const page = await fb.s.readApproval!(item());
  await assert.rejects(fb.s.approveEFaktura!(item(), page, fb.emit, ask, noDuplicate), (e: Error) => e instanceof SigningNotStartedError && /signing keys/.test(e.message));
  assert.ok(!fb.gotos.includes(SIGN_URL));
  assert.deepEqual(fb.posts.map((p) => p.path.split('?')[0].split('/').pop()), ['initiateApproval']);
});

test('approveEFaktura -> paymentReceipt: approved here (no signing) -> paid; an overdue invoice (due yesterday) paid today matches', async () => {
  const today = osloToday(new Date());
  const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const it = item({ paymentDate: today });
  let approved = false;
  const original = { dueDate: yesterday, amount: { amount: '1234.50', currency: 'NOK' } };
  const fb = fakeBank({
    invoice: () => ok(approved ? inv({ originalPaymentDetails: original, status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA', updatedPaymentDetails: original }) : inv({ originalPaymentDetails: original })),
    initiate: () => { approved = true; return ok({ signingRequirement: 'NO_SIGNING_REQUIRED' }); },
  });
  const page = await fb.s.readApproval!(it);
  assert.equal(compareSigning([it], page.lines, page.unknown).ok, true);
  await fb.s.approveEFaktura!(it, page, fb.emit, ask, noDuplicate);
  assert.equal((fb.posts[0].body as { dueDate?: string }).dueDate, undefined); // the bank pays today
  const r = await fb.s.paymentReceipt!({ bundleId: 'b', items: [it] });
  assert.equal(receiptOutcome(matchReceipt([it], r)[0], true), 'completed');
});

const signing = (over: Partial<Fake> = {}): Fake => ({
  invoice: () => ok(inv({ isSigningRequiredOnApproval: true })),
  initiate: () => ok({ signingRequirement: 'SIGNING_REQUIRED', webClientSigningData: { jwt: 'fake.jwt.value', signingUrl: SIGN_URL } }),
  confirm: () => ok({}),
  onWaiting: (setUrl) => setUrl(DONE),
  ...over,
});

test('approveEFaktura with BankID: BankID\'s text checked, the code word shown, back on signering-fullfort, confirmApproval with the jwt', async () => {
  const fb = fakeBank(signing({ word: 'Fake kodeord' }));
  const page = await fb.s.readApproval!(item());
  await fb.s.approveEFaktura!(item(), page, fb.emit, ask, noDuplicate);
  assert.deepEqual(fb.posts, [
    { path: `${API}/efaktura/invoice/${ID}/initiateApproval?abortOnDuplicatePayment=true`,
      body: { paymentSource: { type: 'DEBIT_ACCOUNT', accountNumber: '12345678901' }, amount: '1234.50', dueDate: DUE, webClientSigningOptions: { redirectUrl: DONE } } },
    { path: `${API}/efaktura/invoice/${ID}/confirmApproval?abortOnDuplicatePayment=true`, body: { signingProvider: 'WEB_CLIENT', jwt: 'fake.jwt.value' } },
  ]);
  assert.ok(fb.gotos.includes(SIGN_URL));
  // The netbank page's own signing keys are cleared before the tab goes to sign (it cannot confirm a stale approval).
  const signAt = fb.order.indexOf(`goto ${SIGN_URL}`);
  assert.ok(signAt > 0 && fb.order.slice(0, signAt).includes('clear SIGN_EFAKTURA'), fb.order.join(' | '));
  const waiting = fb.events.filter((e) => e.type === 'bankid-waiting');
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].referenceWord, 'Fake kodeord');
  // The jwt never in an event.
  assert.ok(!JSON.stringify(fb.events).includes('fake.jwt.value'));
});

test('approveEFaktura with BankID -> paymentReceipt: confirmed here and PROCESSED -> paid', async () => {
  let confirmed = false;
  const fb = fakeBank(signing({
    invoice: () => ok(confirmed
      ? inv({ status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA', updatedPaymentDetails: { dueDate: DUE, amount: { amount: '1234.50', currency: 'NOK' } } })
      : inv({ isSigningRequiredOnApproval: true })),
    confirm: () => { confirmed = true; return ok({}); },
  }));
  const page = await fb.s.readApproval!(item());
  await fb.s.approveEFaktura!(item(), page, fb.emit, ask, noDuplicate);
  const r = await fb.s.paymentReceipt!({ bundleId: 'b', items: [item()] });
  assert.equal(receiptOutcome(matchReceipt([item()], r)[0], true), 'completed');
  assert.deepEqual([r[0].fromAccount, r[0].payerConfirmed], ['1234.56.78901', undefined]);
});

test('approveEFaktura with BankID: BankID shows another amount, or no text -> stopped before the national id, back to the invoice, nothing confirmed', async () => {
  for (const statement of ['\nGodkjenn eFaktura\nmed beløp 9 234,50 \n', null]) {
    const fb = fakeBank(signing({ statement }));
    const page = await fb.s.readApproval!(item());
    await assert.rejects(fb.s.approveEFaktura!(item(), page, fb.emit, ask, noDuplicate),
      (e: Error) => !(e instanceof SigningNotStartedError) && /stopped before BankID/.test(e.message));
    assert.ok(!fb.events.some((e) => e.type === 'bankid-waiting'));
    assert.deepEqual(fb.posts.map((p) => p.path.split('?')[0].split('/').pop()), ['initiateApproval']);
    assert.equal(fb.gotos.at(-1), `${B}/sor-norge/nettbank-privat/betaling/efaktura/endre/${ID}`);
  }
});

test('approveEFaktura with BankID: declined in the app, or the confirmation refused -> a plain Error (the receipt decides)', async () => {
  const declined = fakeBank(signing({ onWaiting: () => {}, visible: ['#consumption_device_challenge_value', '#authenticationdevicechallengecancelledpage'] }));
  const page = await declined.s.readApproval!(item());
  await assert.rejects(declined.s.approveEFaktura!(item(), page, declined.emit, ask, noDuplicate),
    (e: Error) => !(e instanceof SigningNotStartedError) && /declined/.test(e.message));
  assert.ok(!declined.posts.some((p) => p.path.includes('confirmApproval')));
  assert.equal(declined.gotos.at(-1), `${B}/sor-norge/nettbank-privat/betaling/efaktura/endre/${ID}`);
  const refused = fakeBank(signing({ confirm: () => ({ status: 400 }) }));
  await assert.rejects(refused.s.approveEFaktura!(item(), page, refused.emit, ask, noDuplicate),
    (e: Error) => !(e instanceof SigningNotStartedError) && /400/.test(e.message));
});

test('paymentReceipt: each invoice\'s GET; PROCESSED read in a later session (a fresh implementation) -> paid, payer not confirmed; refused while the tab is in a signing flow', async () => {
  const fb = fakeBank({ invoice: () => ok(inv({ status: 'PROCESSED', processedInBank: 'SPAREBANK 1 SØR-NORGE ASA', updatedPaymentDetails: { dueDate: DUE, amount: { amount: '1234.50', currency: 'NOK' } } })) });
  const r = await fb.s.paymentReceipt!({ bundleId: 'job-1', items: [item()] });
  assert.equal(receiptOutcome(matchReceipt([item()], r)[0], false), 'completed');
  assert.equal(r[0].payerConfirmed, false);
  fb.setUrl('https://sign.sparebank1.no/signing/client/iref-fake');
  await assert.rejects(fb.s.paymentReceipt!({ bundleId: 'job-1', items: [item()] }), /signing flow/);
  await assert.rejects(fb.s.readApproval!(item()), /signing flow/);
  // Status checks and keepalive never move the tab off a signing flow.
  const before = fb.gotos.length;
  assert.equal((await fb.s.isLoggedIn()).loggedIn, false);
  await fb.s.keepalive();
  assert.equal(fb.gotos.length, before);
});
