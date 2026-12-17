// Flekkefjord payments (manual payments, one BankID signing each; eFaktura
// approval from the JS): the pure parts (the registration body, the
// payment as the bank holds it, the signing text check, the code word, the
// outcome), the implementation against a fake netbank page (register,
// approve -> needs signing -> transsign -> the IdP iframe -> dynlink checked
// while BankID's start is held -> code word -> sign.html -> the replay), and
// the payManual job's loop with it (one approval in the app, one signing per
// payment, a mismatch on the second stops it with the first paid). Made-up
// data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { flekkefjordFactory } from '../src/banks/flekkefjord.ts';
import {
  amountValue, approveBody, approveOutcome, bankOre, billApprovalBody, billLine, billOf, billReceiptItem, canPayFrom, checkDynlink,
  billApproved, endOfOsloDay, heldUntilChecked, isDuplicateAnswer, isInitialization, isNotification, lineText, manualPaymentBody, needsSigning,
  notificationWord, osloDayOf, paymentMatches, paymentReceiptItem, registeredLine, replayHeaders, SIGN_REDIRECT_URL, signReturn,
  toBankPayment, toSigning, transsignBody,
} from '../src/banks/flekkefjord-api.ts';
import { compareSigning, parseSigningText, receiptOutcome, SigningNotStartedError } from '../src/payments.ts';
import { JobRunner } from '../src/jobs.ts';
import type { Job } from '../src/jobs.ts';
import { setAuditDir } from '../src/audit.ts';
import type { AuditEntry } from '../src/audit.ts';
import type { Connection } from '../src/config.ts';
import type { JobEvent, PaymentItem } from '../src/types.ts';

const B = 'https://bank.flekkefjordsparebank.no';
const IDP = 'https://flekkefjordsparebank.idp.edb.com';
const FROM = '12345678901';
const TO = '12345678997'; // mod 11
const KID = '0000000012344'; // mod 10
const SIGN_URL = `${IDP}/secesb/rest/idp-sos-p1/realms/users-3030/protocol/openid-connect/auth?cookies=none&client_id=internal-ebank-rest-api&response_type=code&scope=openid`
  + `&redirect_uri=${encodeURIComponent(SIGN_REDIRECT_URL)}&nonce=n&state=s&prompt=login&ui_locales=nb-NO&dynlinkid=fake-dynlink`;

const item = (over: Partial<PaymentItem> = {}): PaymentItem => ({
  eInvoiceId: 'm-fakeaaaaaaaa1', fromAccount: '1234.56.78901', amount: 500, currency: 'NOK', toAccount: TO, kid: KID, paymentDate: '2026-12-20', sender: 'Fake AS', ...over,
});
const msgItem = (over: Partial<PaymentItem> = {}): PaymentItem => item({ kid: null, message: 'Fake melding 42', ...over });

// A payment as the bank answers it (§6.1 shapes, fake values).
function paymentJson(o: { n?: number; from?: string; to?: string; value?: number; due?: string; kid?: string | null; message?: string | null; status?: string; approvers?: number; ref?: string } = {}): Record<string, unknown> {
  const n = o.n ?? 1;
  const enc = `enc!!FAKEPAY${n}`;
  return {
    id: `5000000000${n}`, createdBy: 'FAKEUSER01', createdDate: 1_800_000_000, domain: 'domestic', status: { major: o.status ?? 'pending_approval' },
    rights: { approvePayment: (o.status ?? 'pending_approval') === 'pending_approval' },
    dueDate: 1_800_000_000, dueDate_iso8601: `${o.due ?? '2026-12-20'}T00:00:00+0100`, paymentType: 'payment', prioritized: false,
    debitor: { accountIdReference: o.from ?? FROM, account: { number: o.from ?? FROM, format: 'BBAN' }, ultimateDebitor: { name: 'Fake Person' } },
    creditor: { ...(o.message ? { message: o.message } : {}), account: { number: o.to ?? TO, format: 'BBAN' } },
    ...(o.kid ? { invoice: { cid: o.kid } } : {}),
    amounts: { instructed: { value: o.value ?? 500, currency: 'NOK' } },
    ...(o.approvers ? { approvers: Array.from({ length: o.approvers }, () => ({ name: 'Fake Person' })) } : {}),
    paymentReference: o.ref ?? `900000000${n}`, endToEndIdentification: 'FAKE-E2E',
    links: { self: { href: `/payments/${enc}`, verbs: ['GET', 'DELETE'], context: 'era' }, approve: { href: `/payments/${enc}/approve`, verbs: ['PUT'], context: 'era' } },
  };
}
// The IdP's initialization answer in a signing (§6.2 shapes, fake values).
function initAnswer(o: { from?: string; to?: string; amount?: string; total?: string; due?: string; ref?: string; count?: number; text?: string; extra?: Record<string, unknown>; flow?: string } = {}): Record<string, unknown> {
  const to = o.to ?? TO;
  return {
    apiAuthToken: 'fake', flow: o.flow ?? 'SIGNING', config: { clientId: 'internal-ebank-rest-api' },
    dynlink: {
      id: 'fake-dynlink', type: 'PAYMENT', authHint: { authMethod: 'NO-BANKID-SUBSTANTIAL', logonId: 'fake' },
      text: o.text ?? `Bekreft betaling til ${to.substring(0, 4)} ${to.substring(4, 6)} ${to.substring(6)} (FAKE-BANK, Fake Mottaker) på 500,00 NOK`,
      structuredText: [{
        type: 'PAYMENT', paymentCount: o.count ?? 1, reference: o.ref ?? '9000000001', bankLanguage: 'nb-NO', requestedLanguage: 'nb-NO', timestamp: 1,
        totalAmounts: [{ amount: o.total ?? o.amount ?? '500.0', currencyCode: 'NOK' }],
        payments: [{ amount: o.amount ?? '500.0', currencyCode: 'NOK', dueDate: o.due ?? '2026-12-20', fromAccount: { number: o.from ?? FROM }, toAccount: { number: to }, product: 'norwegian-domestic', ...o.extra }],
      }],
    },
  };
}

// --- pure ----------------------------------------------------------------------------------

test('registration body: the netbank\'s shape and key order; a message payment has creditor.message, a KID payment invoice.cid; bad items throw', () => {
  assert.equal(JSON.stringify(manualPaymentBody(msgItem())),
    `{"dueDate":"2026-12-20","debitor":{"account":{"number":"${FROM}"}},"creditor":{"message":"Fake melding 42","account":{"number":"${TO}"}},`
    + '"amounts":{"instructed":{"value":"500.00","currency":"NOK"}},"domain":"domestic","paymentType":"payment"}');
  assert.equal(JSON.stringify(manualPaymentBody(item({ amount: 1234.5 }))),
    `{"dueDate":"2026-12-20","debitor":{"account":{"number":"${FROM}"}},"creditor":{"account":{"number":"${TO}"}},`
    + `"amounts":{"instructed":{"value":"1234.50","currency":"NOK"}},"invoice":{"cid":"${KID}"},"domain":"domestic","paymentType":"payment"}`);
  assert.equal(amountValue(5), '0.05');
  assert.equal(amountValue(100000), '1000.00');
  for (const bad of [item({ amount: 0 }), item({ amount: 1.005 }), item({ currency: 'EUR' }), item({ toAccount: '123' }), item({ paymentDate: '20.12.2026' }),
    item({ message: 'both' }), item({ kid: null }), item({ kid: '12a' }), msgItem({ message: '   ' })]) {
    assert.throws(() => manualPaymentBody(bad), /Bad payment/);
  }
});

test('answers: duplicate warning (PAY-0021) and "needs signing" (401 ERA TSG-0001); the approve body is the enc id of the self link', () => {
  assert.equal(isDuplicateAnswer({ status: 409, body: { code: 'PAY-0021' } }), true);
  assert.equal(isDuplicateAnswer({ status: 400, body: { code: 'PAY-0131' } }), false);
  assert.equal(needsSigning({ status: 401, body: { system: 'ERA', code: 'TSG-0001' } }), true);
  assert.equal(needsSigning({ status: 401, body: { system: 'ERA', code: 'X' } }), false);
  assert.equal(needsSigning({ status: 403, body: { system: 'ERA', code: 'TSG-0001' } }), false);
  const p = toBankPayment(paymentJson())!;
  assert.deepEqual(approveBody(p), { payments: ['enc!!FAKEPAY1'] });
  assert.equal(p.selfPath, 'era/payments/enc!!FAKEPAY1');
  assert.equal(toBankPayment({ ...paymentJson(), links: { self: { href: '/other/x' } } }), null);
  assert.equal(toBankPayment({ ...paymentJson(), id: '12' }), null);
});

test('the registered payment as one signing line: matches the item exactly (KID and message); any difference or a non-waiting status is a mismatch', () => {
  const ok = (it: PaymentItem, json: Record<string, unknown>, fromOk = true) => {
    const t = lineText(registeredLine(toBankPayment(json)!, fromOk));
    const parsed = parseSigningText(t);
    return compareSigning([it], parsed.lines, parsed.unknown);
  };
  assert.equal(ok(item(), paymentJson({ kid: KID })).ok, true);
  assert.equal(ok(msgItem(), paymentJson({ message: 'Fake melding 42' })).ok, true);
  assert.match(lineText(registeredLine(toBankPayment(paymentJson({ message: 'Fake melding 42' }))!, true)), /^Fra konto: 1234\.56\.78901\nDato: 20\.12\.2026\nBeløp: 500 NOK\nTil konto: 1234\.56\.78997\nKID: \nMelding: Fake melding 42\n/);
  assert.equal(ok(item(), paymentJson({ kid: KID, value: 500.01 })).ok, false);
  assert.equal(ok(item(), paymentJson({ kid: '0000000012351' })).ok, false);
  assert.equal(ok(item(), paymentJson({ kid: KID, to: '12345678905' })).ok, false);
  assert.equal(ok(item(), paymentJson({ kid: KID, due: '2026-12-21' })).ok, false);
  assert.equal(ok(item(), paymentJson({ kid: KID, from: '12345678902' })).ok, false);
  assert.equal(ok(item(), paymentJson({ kid: KID }), false).ok, false); // the bank does not offer the account
  assert.equal(ok(msgItem(), paymentJson({ message: 'Fake melding 43' })).ok, false);
  assert.equal(ok(msgItem(), paymentJson({ message: 'Fake melding 42', kid: KID })).ok, false);
  assert.equal(ok(item(), paymentJson({ kid: KID, status: 'processing' })).ok, false);
  assert.equal(ok(item(), { ...paymentJson({ kid: KID }), domain: 'crossborder' }).ok, false);
});

test('dates and amounts: the Oslo day of a bank date; dot-decimal amounts; end of an Oslo day', () => {
  assert.equal(osloDayOf('2026-12-20T00:00:00+0100', 0), '2026-12-20');
  assert.equal(osloDayOf('2026-07-01T00:00:00+02:00', 0), '2026-07-01');
  assert.equal(osloDayOf('2026-12-19T23:00:00Z', Date.parse('2026-12-19T23:00:00Z') / 1000), '2026-12-20');
  assert.equal(osloDayOf('x', null), null);
  assert.equal(bankOre('500.0'), 50000);
  assert.equal(bankOre('12.25'), 1225);
  assert.equal(bankOre(12.25), 1225);
  assert.equal(bankOre('12,25'), null);
  assert.equal(bankOre('1.255'), null);
  assert.equal(new Date(endOfOsloDay('2026-12-20')!).toISOString(), '2026-12-20T22:59:59.999Z');
  assert.equal(new Date(endOfOsloDay('2026-07-01')!).toISOString(), '2026-07-01T21:59:59.999Z');
});

test('signing text check (dynlink): the seen form matches; each field that differs (or is missing or unknown) stops', () => {
  const e = item();
  const ref = '9000000001';
  assert.deepEqual(checkDynlink(initAnswer(), e, ref), { ok: true, problems: [], text: `Bekreft betaling til 1234 56 78997 (FAKE-BANK, Fake Mottaker) på 500,00 NOK` });
  assert.equal(checkDynlink(initAnswer({ amount: '500.00' }), e, ref).ok, true);
  assert.equal(checkDynlink(initAnswer({ text: 'Bekreft betaling til 1234 56 78997 (FAKE-BANK, Fake Mottaker) på 1 500,00 NOK', amount: '1500.0' }), item({ amount: 1500 }), ref).ok, true);
  const bad: [string, unknown, unknown?][] = [
    ['amount', initAnswer({ amount: '500.1', total: '500.0' })],
    ['total amount', initAnswer({ total: '501.0' })],
    ['date', initAnswer({ due: '2026-12-21' })],
    ['from account', initAnswer({ from: '12345678902' })],
    ['to account', initAnswer({ to: '12345678905', text: 'Bekreft betaling til 1234 56 78997 (FAKE-BANK, Fake Mottaker) på 500,00 NOK' })],
    ['to account in the text', initAnswer({ text: 'Bekreft betaling til 1234 56 78905 (FAKE-BANK, Fake Mottaker) på 500,00 NOK' })],
    ['amount in the text', initAnswer({ text: 'Bekreft betaling til 1234 56 78997 (FAKE-BANK, Fake Mottaker) på 5 000,00 NOK' })],
    ['the text BankID shows has an unknown form', initAnswer({ text: 'Bekreft 2 betalinger på 500,00 NOK' })],
    ['payment count', initAnswer({ count: 2 })],
    ['payment reference', initAnswer({ ref: '9000000002' })],
    ['unknown fields (kid)', initAnswer({ extra: { kid: KID } })],
    ['not a signing', initAnswer({ flow: 'AUTHENTICATION' })],
    ['no signing text', { flow: 'SIGNING' }],
  ];
  for (const [problem, answer] of bad) {
    const c = checkDynlink(answer, e, ref);
    assert.equal(c.ok, false, problem);
    assert.ok(c.problems.includes(problem), `${problem}: ${c.problems.join('; ')}`);
  }
  // A payment without a reference (null): a mismatch (an eBill's too: always checked).
  assert.equal(checkDynlink(initAnswer(), e, null).ok, false);
  // A different expected amount.
  assert.equal(checkDynlink(initAnswer(), item({ amount: 500.01 }), ref).ok, false);
});

test('signing plumbing: transsign body and answer, replay headers from sign.html, the code word, the calls watched', () => {
  assert.deepEqual(transsignBody('fake-rest'), { signMethod: 'sca', redirectUrl: `${B}/ebank/web/3030/sign.html`, signature: 'fake-rest' });
  const answer = { signMethod: 'sca', signClient: 'web', signUrl: SIGN_URL, redirectUrl: SIGN_REDIRECT_URL, signature: 'fake-client-signature', headerParams: { 'X-EVRY-IDP-CODE': 'code' } };
  const s = toSigning(answer)!;
  assert.deepEqual(s.headerParams, [['X-EVRY-IDP-CODE', 'code']]);
  assert.equal(toSigning({ ...answer, signClient: 'redirect' }), null);
  assert.equal(toSigning({ ...answer, signUrl: SIGN_URL.replace('flekkefjordsparebank.idp.edb.com', 'evil.example') }), null);
  assert.equal(toSigning({ ...answer, signUrl: SIGN_URL.replace(encodeURIComponent(SIGN_REDIRECT_URL), encodeURIComponent('https://evil.example/sign.html')) }), null);
  assert.equal(toSigning({ ...answer, headerParams: { 'Cookie': 'code' } }), null);
  assert.equal(toSigning({ ...answer, headerParams: {} }), null);
  assert.equal(toSigning({ ...answer, signature: '' }), null);
  const back = signReturn(`${SIGN_REDIRECT_URL}?state=s&session_state=x&iss=i&code=fake-idp-code`)!;
  assert.deepEqual(replayHeaders(s, back), { 'X-EVRY-CLIENT-SIGNATURE': 'fake-client-signature', 'X-EVRY-IDP-CODE': 'fake-idp-code' });
  assert.equal(replayHeaders(s, new URLSearchParams('state=s')), null);
  assert.equal(signReturn(`${SIGN_REDIRECT_URL}?state=s`), null);
  assert.equal(signReturn('https://evil.example/ebank/web/3030/sign.html?code=x'), null);
  assert.equal(signReturn(`${SIGN_REDIRECT_URL}?error=access_denied`)!.get('error'), 'access_denied');
  assert.equal(notificationWord({ accessToken: 'x', userChallenge: { type: 'poetry', value: 'Fake ord' } }), 'Fake ord');
  assert.equal(notificationWord({ userChallenge: { value: '<b>' } }), null);
  assert.equal(notificationWord({}), null);
  assert.equal(isInitialization(`${IDP}/secesb/rest/scs-sos-frontend/v1/public/auth-client/initialization`, 'POST'), true);
  // Held until the check: every IdP auth-client call but initialization, and anything to BankID's hosts.
  assert.equal(heldUntilChecked(`${IDP}/secesb/rest/scs-sos-frontend/v1/public/auth-client/no-bankid-substantial?locale=nb-NO`), true);
  assert.equal(heldUntilChecked(`${IDP}/secesb/rest/scs-sos-frontend/v1/public/auth-client/no-bankid?locale=nb-NO`), true);
  assert.equal(heldUntilChecked(`${IDP}/secesb/rest/scs-sos-frontend/v1/public/auth-client/otp-device-password`), true);
  assert.equal(heldUntilChecked('https://app.bankid.no/authorization-iframe?x=1'), true);
  assert.equal(heldUntilChecked('https://auth.bankid.no/auth/realms/prod/precheck/auth'), true);
  assert.equal(heldUntilChecked('https://login.bankid.no/'), true);
  assert.equal(heldUntilChecked('https://bankidp.evry.com/secesb/rest/scs-sos-internet/v1/oidc/auth-response'), true);
  assert.equal(heldUntilChecked(`${IDP}/secesb/rest/scs-sos-frontend/v1/public/auth-client/initialization`), false);
  assert.equal(heldUntilChecked(`${IDP}/sec/identification-client/?idpAuthToken=x`), false);
  assert.equal(heldUntilChecked(SIGN_URL), false);
  assert.equal(heldUntilChecked(`${B}/ebank/web/3030/sign.html?code=x`), false);
  assert.equal(isNotification('https://app.bankid.no/oidc/v1/notification-iframe', 'POST'), true);
  assert.equal(isNotification('https://app.bankid.no/oidc/v1/fallback', 'POST'), false);
});

test('outcome: approved ok by statusResult; paid only when taken and signed; rejected -> failed; waiting/unknown -> unknown', () => {
  const ok = { summary: { payments: [{ status: 'processing', numberOfPayments: 1 }] }, statusResult: { payments: [{ status: 'processing', errorCode: '0', resourceId: '50000000001' }] } };
  assert.equal(approveOutcome(ok, '50000000001'), 'ok');
  assert.equal(approveOutcome(ok, '50000000002'), 'error');
  assert.equal(approveOutcome({ statusResult: { payments: [{ status: 'processing', errorCode: '6592', resourceId: '50000000001' }] } }, '50000000001'), 'ok');
  assert.equal(approveOutcome({ statusResult: { payments: [{ status: 'rejected', errorCode: '0', resourceId: '50000000001' }] } }, '50000000001'), 'error');
  assert.equal(approveOutcome({ statusResult: { payments: [{ status: 'processing', errorCode: '1234', resourceId: '50000000001' }] } }, '50000000001'), 'error');
  const r = (json: Record<string, unknown>, here: boolean) => paymentReceiptItem('m-fakeaaaaaaaa1', toBankPayment(json)!, here);
  const done = r(paymentJson({ kid: KID, status: 'processing' }), true);
  assert.deepEqual(done, { isSuccess: true, status: 'COMPLETED', toAccount: TO, kid: KID, amount: 500, paymentDate: '2026-12-20', fromAccount: FROM, eInvoiceId: 'm-fakeaaaaaaaa1', message: null });
  assert.equal(receiptOutcome(done), 'completed');
  assert.equal(r(paymentJson({ kid: KID, status: 'pending_payment', approvers: 1 }), false).status, 'COMPLETED');
  assert.equal(receiptOutcome(r(paymentJson({ kid: KID, status: 'processing' }), false)), 'unknown'); // no approver, not ours
  assert.equal(receiptOutcome(r(paymentJson({ kid: KID, status: 'pending_approval' }), false)), 'unknown');
  assert.equal(receiptOutcome(r(paymentJson({ kid: KID, status: 'rejected' }), false)), 'failed');
  assert.equal(receiptOutcome(r(paymentJson({ kid: KID, status: 'suspended' }), false)), 'unknown');
  // Found again in another session (the search) only by exactly its values.
  const p = toBankPayment(paymentJson({ kid: KID, status: 'processing', approvers: 1 }))!;
  assert.equal(paymentMatches(p, item()), true);
  assert.equal(paymentMatches(p, item({ amount: 501 })), false);
  assert.equal(paymentMatches(p, item({ paymentDate: '2026-12-21' })), false);
  assert.equal(paymentMatches(toBankPayment(paymentJson({ message: 'Fake melding 42' }))!, msgItem()), true);
  const row = { ...paymentJson({ kid: KID }), links: undefined, paymentId: 'enc!!FAKEPAY9', debitor: undefined, debtor: { account: { number: FROM } } };
  assert.equal(toBankPayment(row)!.selfPath, 'era/payments/enc!!FAKEPAY9');
  assert.equal(toBankPayment(row)!.from, FROM);
});

test('eFaktura (JS only): the eBill as a signing line, the approval body, the outcome', () => {
  const list = { eBills: [{ id: 1234567890, ebillId: 'enc!!FAKEBILL1', issuerName: 'Fake Kraft AS', amount: 750.5, dueDate: '2026-12-20', remittanceInformationStructured: KID,
    creditAccount: { bban: TO }, eBillStatus: 'new', documentType: 'invoice', links: { self: { href: '/ebills/enc!!FAKEBILL1', verbs: ['GET', 'PUT'] }, invoice: { href: '/ebills/enc!!FAKEBILL1/invoice' } } }] };
  const b = billOf(list, '1234567890')!;
  assert.equal(b.selfPath, 'era/ebills/enc!!FAKEBILL1');
  assert.equal(billOf(list, '999'), null);
  const it = item({ eInvoiceId: '1234567890', amount: 750.5 });
  const parsed = parseSigningText(lineText(billLine(it, b, true, '2026-12-20')));
  assert.equal(compareSigning([it], parsed.lines, parsed.unknown).ok, true);
  const notNew = parseSigningText(lineText(billLine(it, { ...b, status: 'approved' }, true, '2026-12-20')));
  assert.equal(compareSigning([it], notNew.lines, notNew.unknown).ok, false);
  assert.deepEqual(billApprovalBody(it, FROM), { status: 'approved', amount: 750.5, dueDate: Date.parse('2026-12-20T22:59:59.999Z'), fromAccount: FROM, receipt: 'NONE' });
  assert.equal(canPayFrom({ list: [{ id: FROM, bban: FROM, rights: { paymentFrom: true } }] }, '1234.56.78901'), true);
  assert.equal(canPayFrom({ list: [{ id: FROM, bban: FROM, rights: { paymentFrom: false } }] }, FROM), false);
  // Approved: paid only with our own approval, or its payment taken with exact values.
  const approved = { ...b, status: 'approved' };
  assert.equal(billReceiptItem(it, approved, true, null).status, 'COMPLETED');
  assert.equal(billReceiptItem(it, approved, false, null).status, 'APPROVED');
  assert.equal(receiptOutcome(billReceiptItem(it, approved, false, null)), 'unknown');
  const pay = toBankPayment(paymentJson({ kid: KID, value: 750.5, status: 'processing', approvers: 1 }))!;
  assert.equal(billReceiptItem(it, approved, false, pay).status, 'COMPLETED');
  assert.equal(billReceiptItem(it, b, false, pay).status, 'NEW');
});

// --- the implementation against a fake netbank page ------------------------------------------

type Call = { path: string; method: string; headers: Record<string, string>; body: unknown };
type Fake = {
  calls: Call[]; starts: string[]; events: string[]; payments: Map<string, Record<string, unknown>>;
  dynlink?: (p: Record<string, unknown>, n: number) => unknown;   // the IdP's initialization answer for the n-th signing
  signEnd?: 'code' | 'error';
  replay?: (p: Record<string, unknown>) => { status: number; body?: unknown } | undefined;
  stored?: (body: Record<string, unknown>) => Record<string, unknown>; // what the bank stores for a registration
  duplicateOnce?: boolean;
  frames: string[];
  routes: { pred: (u: URL) => boolean; fn: (r: unknown) => Promise<void> }[];
  iframe: string | null;
  signings: number;
  bill: unknown;
  billPuts: { headers: Record<string, string>; body: unknown }[];
  billFirst?: (bill: Record<string, unknown>) => { status: number; body?: unknown };  // the first PUT's answer instead of "needs signing"
  billLinksPayment?: boolean;  // false: the eBill gets no payment link (no reference to check)
  startPath?: string;          // the IdP's BankID start call (default no-bankid-substantial)
  bankIdHits: string[];
};
const fakeBill = () => ({ id: 1234567890, ebillId: 'enc!!FAKEBILL1', issuerName: 'Fake Kraft AS', amount: 750.5, dueDate: '2026-12-20', remittanceInformationStructured: KID,
  creditAccount: { bban: TO }, eBillStatus: 'new', documentType: 'invoice', links: { self: { href: '/ebills/enc!!FAKEBILL1', verbs: ['GET', 'PUT'] } } });
function fakeNetbank(over: Partial<Fake> = {}) {
  const f: Fake = { calls: [], starts: [], events: [], payments: new Map(), frames: [], routes: [], iframe: null, signings: 0, bill: fakeBill(), billPuts: [], bankIdHits: [], ...over };
  const handlers: Record<string, ((x: unknown) => void)[]> = {};
  let n = 0;
  let paymentNo = 0;
  let current: Record<string, unknown> | null = null;
  const fire = (ev: string, x: unknown) => { for (const fn of [...(handlers[ev] ?? [])]) fn(x); };
  const response = (url: string, method: string, json: unknown) => ({ url: () => url, status: () => 200, headers: () => ({}), request: () => ({ method: () => method }), json: async () => json });
  const tick = () => new Promise((r) => setImmediate(r));
  // The IdP in our iframe: its initialization answer, then its BankID start (through the route), BankID's code word, sign.html.
  const runIdp = async () => {
    await tick();
    f.signings++;
    const p = current!;
    const answer = f.dynlink ? f.dynlink(p, f.signings) : initAnswer({
      from: (p.debitor as { account: { number: string } }).account.number, to: (p.creditor as { account: { number: string } }).account.number,
      amount: String((p.amounts as { instructed: { value: number } }).instructed.value) + '.0', due: String(p.dueDate_iso8601).substring(0, 10), ref: String(p.paymentReference),
      text: `Bekreft betaling til ${TO.substring(0, 4)} ${TO.substring(4, 6)} ${TO.substring(6)} (FAKE-BANK, Fake Mottaker) på ${String((p.amounts as { instructed: { value: number } }).instructed.value)},00 NOK`,
    });
    fire('response', response(`${IDP}/secesb/rest/scs-sos-frontend/v1/public/auth-client/initialization`, 'POST', answer));
    // The IdP sends its BankID start in the same moment (§6.1 row 8): through the page's routes.
    const startUrl = `${IDP}/secesb/rest/scs-sos-frontend/v1/public/auth-client/${f.startPath ?? 'no-bankid-substantial'}?locale=nb-NO`;
    let allowed = false;
    const r = f.routes.find((x) => x.pred(new URL(startUrl)));
    if (!r) { f.starts.push('no route'); allowed = true; } else {
      await r.fn({ request: () => ({ url: () => startUrl, method: () => 'POST' }), fallback: async () => { allowed = true; f.starts.push('allowed'); }, abort: async () => { f.starts.push('aborted'); } });
    }
    if (!allowed || f.iframe === null) return;
    // BankID's own page in the IdP's iframe: through the routes too.
    const bankIdUrl = 'https://app.bankid.no/authorization-iframe?x=1';
    const rb = f.routes.find((x) => x.pred(new URL(bankIdUrl)));
    if (rb) await rb.fn({ request: () => ({ url: () => bankIdUrl, method: () => 'GET' }), fallback: async () => { f.bankIdHits.push('allowed'); }, abort: async () => { f.bankIdHits.push('aborted'); } });
    else f.bankIdHits.push('no route');
    fire('response', response('https://app.bankid.no/oidc/v1/notification-iframe', 'POST', { accessToken: 'x', accessTokenExpiresIn: 900, userChallenge: { type: 'poetry', value: `Fake ord ${f.signings}` } }));
    await tick();
    f.frames = [`${SIGN_REDIRECT_URL}?state=s&session_state=x&code=${f.signEnd === 'error' ? '' : 'fake-idp-code'}${f.signEnd === 'error' ? '&error=access_denied' : ''}`];
  };
  const api = (p: string, method: string, headers: Record<string, string>, body: unknown): { status: number; body?: unknown; restSignature?: string } => {
    if (p === 'era/v3/signorders/status') return { status: 200, body: { numberOfPendingTasks: 0 } };
    if (p === 'era/v3/accounts') return { status: 200, body: { list: [{ id: FROM, bban: FROM, accountId: 'enc!!FAKEACC1', rights: { paymentFrom: true }, properties: { accountClosed: false } }] } };
    if (method === 'POST' && (p === 'era/payments' || p === 'era/payments?allow_identical_payment=true')) {
      if (f.duplicateOnce && p === 'era/payments') { f.duplicateOnce = false; return { status: 409, body: { system: 'ERA', code: 'PAY-0021' } }; }
      paymentNo++;
      const b = body as Record<string, unknown>;
      const amounts = b.amounts as { instructed: { value: string } };
      const stored = paymentJson({ n: paymentNo, from: (b.debitor as { account: { number: string } }).account.number, to: (b.creditor as { account: { number: string } }).account.number,
        value: Number(amounts.instructed.value), due: String(b.dueDate), kid: (b.invoice as { cid?: string } | undefined)?.cid ?? null,
        message: (b.creditor as { message?: string }).message ?? null });
      const s = f.stored ? f.stored(stored) : stored;
      f.payments.set(`enc!!FAKEPAY${paymentNo}`, s);
      return { status: 200, body: s };
    }
    const m = /^era\/payments\/(enc!![A-Za-z0-9]+)$/.exec(p);
    if (m && method === 'GET') return f.payments.has(m[1]) ? { status: 200, body: f.payments.get(m[1]) } : { status: 404, body: {} };
    if (p === 'era/v3/payments/approve' && method === 'PUT') {
      const enc = ((body as { payments: string[] }).payments ?? [])[0];
      const pay = f.payments.get(enc);
      if (!pay) return { status: 404, body: {} };
      if (headers['X-EVRY-CLIENT-SIGNATURE'] === undefined) {
        current = pay;
        return { status: 401, body: { status: 401, system: 'ERA', subSystem: 'MAIN', code: 'TSG-0001', message: 'Required signature', signdata: { defaultSigningMethod: 'sca' } }, restSignature: 'fake-rest-signature' };
      }
      const custom = f.replay?.(pay);
      if (custom) return custom;
      if (headers['X-EVRY-CLIENT-SIGNATURE'] !== 'fake-client-signature' || headers['X-EVRY-IDP-CODE'] !== 'fake-idp-code') return { status: 401, body: { system: 'ERA', code: 'TSG-0002' } };
      pay.status = { major: 'processing' };
      pay.approvers = [{ name: 'Fake Person' }];
      return { status: 200, body: { summary: { payments: [{ status: 'processing', numberOfPayments: 1 }] }, statusResult: { payments: [{ status: 'processing', errorCode: '0', message: '', severity: 0, resourceId: pay.id }] } } };
    }
    if (p === 'era/transsign' && method === 'POST') {
      return { status: 200, body: { signMethod: 'sca', signClient: 'web', signUrl: SIGN_URL, redirectUrl: SIGN_REDIRECT_URL, signature: 'fake-client-signature', headerParams: { 'X-EVRY-IDP-CODE': 'code' } } };
    }
    if (p === 'era/v3/payments/search') return { status: 200, body: { payments: [...f.payments.values()] } };
    // eFaktura (JS shapes): one eBill; its PUT needs signing like a payment.
    if (p === 'era/ebills/search' && method === 'POST') return { status: 200, body: { eBills: [f.bill] } };
    if (p === 'era/ebills/enc!!FAKEBILL1' && method === 'PUT') {
      f.billPuts.push({ headers, body });
      const bill = f.bill as Record<string, unknown>;
      if (headers['X-EVRY-CLIENT-SIGNATURE'] === undefined) {
        if (f.billFirst) return f.billFirst(bill);
        // Needs signing; the eBill now links the payment it made (pending approval), whose reference the signing names.
        const pay = paymentJson({ n: 7, kid: KID, value: 750.5, ref: '9000000077' });
        f.payments.set('enc!!FAKEPAY7', pay);
        if (f.billLinksPayment !== false) bill.links = { ...(bill.links as object), payment: { href: '/payments/enc!!FAKEPAY7', verbs: ['GET'] } };
        current = pay;
        return { status: 401, body: { system: 'ERA', code: 'TSG-0001' }, restSignature: 'fake-rest-signature' };
      }
      if (headers['X-EVRY-IDP-CODE'] !== 'fake-idp-code') return { status: 401, body: { system: 'ERA', code: 'TSG-0002' } };
      bill.eBillStatus = 'approved';
      return { status: 200, body: { ...bill } };
    }
    return { status: 404, body: {} };
  };
  const page = {
    url: () => `${B}/ebank/web/3030/`,
    on: (ev: string, fn: (x: unknown) => void) => { (handlers[ev] ??= []).push(fn); },
    off: (ev: string, fn: (x: unknown) => void) => { handlers[ev] = (handlers[ev] ?? []).filter((x) => x !== fn); },
    goto: async () => {},
    waitForTimeout: async () => { await tick(); },
    route: async (pred: (u: URL) => boolean, fn: (r: unknown) => Promise<void>) => { f.routes.push({ pred, fn }); },
    unroute: async (pred: unknown, fn: unknown) => { f.routes = f.routes.filter((r) => r.pred !== pred || r.fn !== fn); },
    frames: () => f.frames.map((u) => ({ url: () => u, locator: () => ({ first: () => ({ textContent: async () => null }) }) })),
    evaluate: async (_fn: unknown, q?: unknown) => {
      if (typeof q === 'string') { f.iframe = null; f.frames = []; f.events.push('iframe removed'); return undefined; }
      const o = q as { url?: string; method?: string; headers?: Record<string, string>; body?: string | null; id?: string } | undefined;
      if (o && typeof o.id === 'string' && typeof o.url === 'string') { f.iframe = o.url; f.events.push('iframe'); void runIdp(); return undefined; }
      if (!o || typeof o.url !== 'string' || typeof o.method !== 'string') return undefined;
      const p = o.url.replace(/^\/secesb\/rest\//, '');
      const body = o.body ? JSON.parse(o.body) : null;
      f.calls.push({ path: p, method: o.method, headers: o.headers!, body });
      n++;
      const r = api(p, o.method, o.headers!, body);
      return { status: r.status, type: 'basic', contentType: 'application/json', body: r.body ?? null, token: `fake-token-${n}`, restSignature: r.restSignature ?? null };
    },
  };
  const s = flekkefjordFactory({ page: page as never, connection: { id: 'flk', implementation: 'flekkefjord', accounts: [] } as never, fnr: () => '' });
  for (const fn of handlers.response ?? []) {
    fn({ url: () => `${B}/secesb/rest/era/login`, status: () => 200, headers: () => ({ 'x-evry-esb-accesstoken': 'fake-token-spa' }), request: () => ({ method: () => 'POST' }) });
  }
  return { s, f };
}
const hooks = (log: string[], dup = true) => ({ confirmDuplicate: async () => { log.push('duplicate asked'); return dup; }, registered: (it: PaymentItem) => { log.push(`registered ${it.eInvoiceId}`); } });
const noAsk = async () => { throw new Error('nothing to type'); };

test('register: POST era/payments with the netbank\'s body and headers; the duplicate warning asks, a yes resends with allow_identical_payment', async () => {
  const { s, f } = fakeNetbank({ duplicateOnce: true });
  const log: string[] = [];
  const it = msgItem();
  const reg = await s.registerManualPayments!([it], hooks(log));
  assert.match(reg.bundleId, /^flekkefjord-\d+$/);
  assert.deepEqual(log, ['duplicate asked', `registered ${it.eInvoiceId}`]);
  const posts = f.calls.filter((c) => c.method === 'POST' && c.path.startsWith('era/payments'));
  assert.deepEqual(posts.map((c) => c.path), ['era/payments', 'era/payments?allow_identical_payment=true']);
  assert.deepEqual(posts[0].body, manualPaymentBody(it));
  assert.equal(posts[0].headers['Content-Type'], 'application/json');
  assert.equal(posts[0].headers['X-EVRY-CLIENT-CLIENTNAME'], 'RetailOnline');
  assert.match(posts[0].headers['X-EVRY-CLIENT-REQUESTID'], /^\d{8}$/);
  assert.match(posts[0].headers['X-EVRY-CLIENT-ACCESSTOKEN'], /^fake-token-/);
  // Declined: nothing more registered.
  const g = fakeNetbank({ duplicateOnce: true });
  const log2: string[] = [];
  await assert.rejects(g.s.registerManualPayments!([it], hooks(log2, false)), /duplicate payment and it was not confirmed/);
  assert.deepEqual(log2, ['duplicate asked']);
  // An account the bank does not offer to pay from: nothing registered.
  const h = fakeNetbank();
  await assert.rejects(h.s.registerManualPayments!([item({ fromAccount: '1234.56.78902' })], hooks([])), /does not offer account/);
  assert.equal(h.f.calls.some((c) => c.path.startsWith('era/payments')), false);
});

test('approveManual: needs signing -> transsign -> dynlink checked while BankID\'s start is held -> code word -> sign.html -> the replay with signature and code -> paid', async () => {
  const { s, f } = fakeNetbank();
  const it = item();
  await s.registerManualPayments!([it], hooks([]));
  const page = await s.readApproval!(it);
  assert.equal(compareSigning([it], page.lines, page.unknown).ok, true);
  const events: Omit<JobEvent, 'time'>[] = [];
  await s.approveManual!(it, page, (e) => events.push(e), noAsk);
  // The code word only after the check, as bankid-waiting.
  assert.deepEqual(events.filter((e) => e.type === 'bankid-waiting').map((e) => e.referenceWord), ['Fake ord 1']);
  assert.deepEqual(f.starts, ['allowed']);
  assert.deepEqual(f.bankIdHits, ['allowed']);
  const approves = f.calls.filter((c) => c.path === 'era/v3/payments/approve');
  assert.equal(approves.length, 2);
  assert.deepEqual(approves[0].body, { payments: ['enc!!FAKEPAY1'] });
  assert.equal(approves[0].headers['X-EVRY-CLIENT-SIGNATURE'], undefined);
  assert.deepEqual(approves[1].body, { payments: ['enc!!FAKEPAY1'] });
  assert.equal(approves[1].headers['X-EVRY-CLIENT-SIGNATURE'], 'fake-client-signature');
  assert.equal(approves[1].headers['X-EVRY-IDP-CODE'], 'fake-idp-code');
  assert.deepEqual(f.calls.find((c) => c.path === 'era/transsign')!.body, { signMethod: 'sca', redirectUrl: SIGN_REDIRECT_URL, signature: 'fake-rest-signature' });
  // The iframe on the IdP's signUrl, removed again; the route gone.
  assert.deepEqual(f.events, ['iframe', 'iframe removed']);
  assert.equal(f.routes.length, 0);
  const receipt = await s.paymentReceipt!({ bundleId: 'job-1', items: [it] });
  assert.equal(receipt.length, 1);
  assert.equal(receiptOutcome(receipt[0]), 'completed');
});

test('approveManual: a dynlink that differs (each field) aborts BankID\'s start: no code word, no replay, SigningNotStartedError (reads back unsigned)', async () => {
  for (const [name, over] of [['amount', { amount: '501.0', total: '501.0' }], ['date', { due: '2026-12-21' }], ['to account', { to: '12345678905' }],
    ['from account', { from: '12345678902' }], ['reference', { ref: '9000000009' }], ['text', { text: 'Bekreft betaling til 1234 56 78997 (X, Y) på 5,00 NOK' }]] as const) {
    const { s, f } = fakeNetbank({ dynlink: () => initAnswer(over) });
    const it = item();
    await s.registerManualPayments!([it], hooks([]));
    const page = await s.readApproval!(it);
    const events: Omit<JobEvent, 'time'>[] = [];
    await assert.rejects(s.approveManual!(it, page, (e) => events.push(e), noAsk), (e: unknown) => e instanceof SigningNotStartedError && /does not match the payment/.test((e as Error).message), name);
    assert.deepEqual(f.starts, ['aborted'], name);
    assert.equal(events.filter((e) => e.type === 'bankid-waiting').length, 0, name);
    assert.equal(f.calls.filter((c) => c.path === 'era/v3/payments/approve').length, 1, name);
    assert.deepEqual(f.events, ['iframe', 'iframe removed'], name);
  }
});

test('approveManual: a stop before the replay with the payment no longer unsigned is a plain error; a refused replay is a plain error (unknown)', async () => {
  // The dynlink differs, but the payment reads back with an approver (someone signed it by hand): not "not signed".
  {
    const { s, f } = fakeNetbank({ dynlink: () => initAnswer({ amount: '1.0', total: '1.0' }) });
    const it = item();
    await s.registerManualPayments!([it], hooks([]));
    const page = await s.readApproval!(it);
    f.payments.get('enc!!FAKEPAY1')!.approvers = [{ name: 'Someone' }];
    await assert.rejects(s.approveManual!(it, page, () => {}, noAsk), (e: unknown) => !(e instanceof SigningNotStartedError) && /outcome is unknown/.test((e as Error).message));
  }
  // BankID ends with an error on sign.html: not signed.
  {
    const { s } = fakeNetbank({ signEnd: 'error' });
    const it = item();
    await s.registerManualPayments!([it], hooks([]));
    const page = await s.readApproval!(it);
    await assert.rejects(s.approveManual!(it, page, () => {}, noAsk), (e: unknown) => e instanceof SigningNotStartedError && /cancelled or failed/.test((e as Error).message));
  }
  // The replay is refused: plain error; the payment still waits -> the receipt says unknown.
  {
    const { s } = fakeNetbank({ replay: () => ({ status: 400, body: { code: 'PAY-9999' } }) });
    const it = item();
    await s.registerManualPayments!([it], hooks([]));
    const page = await s.readApproval!(it);
    await assert.rejects(s.approveManual!(it, page, () => {}, noAsk), (e: unknown) => !(e instanceof SigningNotStartedError) && /answered 400 for the signed approval/.test((e as Error).message));
    const r = await s.paymentReceipt!({ bundleId: 'b', items: [it] });
    assert.equal(receiptOutcome(r[0], false), 'unknown');
  }
  // The bank's data changed since the job compared it: nothing sent.
  {
    const { s, f } = fakeNetbank();
    const it = item();
    await s.registerManualPayments!([it], hooks([]));
    const page = await s.readApproval!(it);
    (f.payments.get('enc!!FAKEPAY1')!.amounts as { instructed: { value: number } }).instructed.value = 499;
    await assert.rejects(s.approveManual!(it, page, () => {}, noAsk), (e: unknown) => e instanceof SigningNotStartedError && /changed since it was checked/.test((e as Error).message));
    assert.equal(f.calls.filter((c) => c.path === 'era/v3/payments/approve').length, 0);
  }
});

test('approveEFaktura (JS only, feature off): PUT the eBill -> needs signing -> the signing checked with its payment\'s reference -> the replay; the outcome from the eBill read back', async () => {
  const eb = (amount: string, ref = '9000000077') => initAnswer({ amount, total: amount, ref, text: 'Bekreft betaling til 1234 56 78997 (FAKE-BANK, Fake Kraft AS) på 750,50 NOK' });
  const { s, f } = fakeNetbank({ dynlink: () => eb('750.5') });
  const it = item({ eInvoiceId: '1234567890', amount: 750.5 });
  const page = await s.readApproval!(it);
  assert.equal(compareSigning([it], page.lines, page.unknown).ok, true);
  const events: Omit<JobEvent, 'time'>[] = [];
  await s.approveEFaktura!(it, page, (e) => events.push(e), noAsk, { confirmDuplicate: async () => false });
  assert.equal(f.billPuts.length, 2);
  assert.deepEqual(f.billPuts[0].body, { status: 'approved', amount: 750.5, dueDate: Date.parse('2026-12-20T22:59:59.999Z'), fromAccount: FROM, receipt: 'NONE' });
  assert.equal(f.billPuts[1].headers['X-EVRY-IDP-CODE'], 'fake-idp-code');
  assert.deepEqual(events.filter((e) => e.type === 'bankid-waiting').map((e) => e.referenceWord), ['Fake ord 1']);
  const r = await s.paymentReceipt!({ bundleId: 'b', items: [it] });
  assert.equal(receiptOutcome(r[0]), 'completed');
  // A signing text that differs, or names another payment: BankID never starts, the eBill still new -> not approved.
  for (const dyn of [eb('75.5'), eb('750.5', '9000000078')]) {
    const g = fakeNetbank({ dynlink: () => dyn });
    const page2 = await g.s.readApproval!(it);
    await assert.rejects(g.s.approveEFaktura!(it, page2, () => {}, noAsk, { confirmDuplicate: async () => false }), (e: unknown) => e instanceof SigningNotStartedError);
    assert.deepEqual(g.f.starts, ['aborted']);
    assert.equal(g.f.billPuts.length, 1);
  }
  // No payment to take the reference from: stopped before BankID (no iframe).
  const h = fakeNetbank({ dynlink: () => eb('750.5'), billLinksPayment: false });
  const page3 = await h.s.readApproval!(it);
  await assert.rejects(h.s.approveEFaktura!(it, page3, () => {}, noAsk, { confirmDuplicate: async () => false }), (e: unknown) => e instanceof SigningNotStartedError && /reference/.test((e as Error).message));
  assert.deepEqual(h.f.events, []);
});

test('approveEFaktura: a 2xx on the first PUT counts as approved without signing only in the bank\'s explicit shape (this eBill, approved); anything else is unknown', async () => {
  const it = item({ eInvoiceId: '1234567890', amount: 750.5 });
  // Explicit: the eBill answered back, approved.
  {
    const { s } = fakeNetbank({ billFirst: (bill) => { bill.eBillStatus = 'approved'; return { status: 200, body: { ...bill } }; } });
    const page = await s.readApproval!(it);
    await s.approveEFaktura!(it, page, () => {}, noAsk, { confirmDuplicate: async () => false });
    assert.equal(receiptOutcome((await s.paymentReceipt!({ bundleId: 'b', items: [it] }))[0]), 'completed');
  }
  // An empty or other 2xx: a plain error (the outcome may be approved), never "approved here".
  for (const body of [{}, null, { eBillStatus: 'approved', id: 999 }, { eBillStatus: 'new', id: 1234567890 }]) {
    const { s } = fakeNetbank({ billFirst: () => ({ status: 200, body }) });
    const page = await s.readApproval!(it);
    await assert.rejects(s.approveEFaktura!(it, page, () => {}, noAsk, { confirmDuplicate: async () => false }),
      (e: unknown) => !(e instanceof SigningNotStartedError) && /unknown/.test((e as Error).message), JSON.stringify(body));
    const r = await s.paymentReceipt!({ bundleId: 'b', items: [it] });
    assert.notEqual(r.length > 0 ? receiptOutcome(r[0]) : 'unknown', 'completed', JSON.stringify(body));
  }
});

test('pay (eFaktura) at Flekkefjord: refused, feature payments is not reported until one approval is recorded', async () => {
  const { s, f } = fakeNetbank();
  const { r } = runner(s);
  const job = r.submit('flk', 'pay', { invoices: ['1234567890'] });
  const j = await until(r, job.id, done);
  assert.equal(j.state, 'failed');
  assert.match(j.events.find((e) => e.type === 'failed')!.message!, /Not supported by flk/);
  assert.equal(f.calls.length, 0);
});

// --- the payManual job with it ----------------------------------------------------------------

const CONN: Connection = { id: 'flk', implementation: 'flekkefjord', accounts: [{ number: '1234.56.78901', name: 'Fake brukskonto', subject: 'firma2' }] };
function filedManual(root: string, id: string, over: Record<string, unknown> = {}): string {
  const m = { kind: 'manual', eInvoiceId: id, sender: { name: `Fake ${id} AS`, orgNo: '999999991' }, amount: 500, currency: 'NOK', dueDate: '2026-12-20',
    kid: KID, message: null, creditAccount: TO, subject: 'firma2', subjectBy: 'picked', createdAt: '2026-12-01T10:00:00Z', createdByDevice: 'fake device', ...over };
  const d = path.join(root, 'invoices', 'firma2', '2026', `NOT-PAID - ${m.dueDate} - ${id}`);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'faktura.pdf'), '%PDF-1.4 fake\n%%EOF\n');
  fs.writeFileSync(path.join(d, 'metadata.json'), JSON.stringify(m));
  return path.join(d, 'metadata.json');
}
const readMeta = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
function runner(sol: unknown, existing?: string) {
  const dir = existing ?? fs.mkdtempSync(path.join(os.tmpdir(), 'flk-pay-'));
  setAuditDir(path.join(dir, 'audit'));
  const audits: AuditEntry[] = [];
  const r = new JobRunner(path.join(dir, 'jobs'), {
    connections: ['flk'], solution: async () => sol as never, dataDir: dir, audit: (e) => audits.push(e), connection: () => CONN, now: () => new Date('2026-12-07T12:00:00Z'),
  });
  return { dir, r, audits };
}
async function until(r: JobRunner, id: string, cond: (j: Job) => boolean): Promise<Job> {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    const j = r.get(id)!;
    if (cond(j)) return j;
    await new Promise((res) => setImmediate(res));
  }
  throw new Error(`job ${id}: condition never met (state ${r.get(id)?.state})`);
}
const done = (j: Job) => ['done', 'failed', 'interrupted'].includes(j.state);
const approvals = (j: Job) => j.events.filter((e) => e.type === 'input-needed' && e.kind === 'approve-payment');
async function approveOnce(r: JobRunner, id: string): Promise<Job> {
  const j0 = await until(r, id, (j) => approvals(j).length >= 1 || done(j));
  assert.equal(j0.state, 'running', j0.events.find((e) => e.type === 'failed')?.message);
  const need = approvals(j0)[0];
  const data = need.data as { token: string; oneByOne: boolean; bankIdEach: boolean; matches: boolean[] };
  assert.equal(data.oneByOne, true);
  assert.equal(data.bankIdEach, true);
  r.provideInput(id, `approve:${data.token}`, 'approve-payment');
  return await until(r, id, done);
}
const IDS = ['m-fakeaaaaaaaa1', 'm-fakeaaaaaaaa2'];

test('payManual at Flekkefjord: registered, read back, ONE approval in the app, then one BankID signing per payment (code word each); both paid', async () => {
  const { s, f } = fakeNetbank();
  const { dir, r } = runner(s);
  const files = [filedManual(dir, IDS[0]), filedManual(dir, IDS[1], { kid: null, message: 'Fake melding 42', amount: 250 })];
  const job = r.submit('flk', 'payManual', { invoices: IDS });
  const j = await approveOnce(r, job.id);
  assert.equal(j.state, 'done', j.events.find((e) => e.type === 'failed')?.message);
  assert.equal(approvals(j).length, 1);
  assert.deepEqual(j.events.filter((e) => e.type === 'bankid-waiting').map((e) => e.referenceWord), ['Fake ord 1', 'Fake ord 2']);
  assert.deepEqual(f.starts, ['allowed', 'allowed']);
  assert.equal(f.calls.filter((c) => c.path === 'era/v3/payments/approve' && c.headers['X-EVRY-IDP-CODE'] === 'fake-idp-code').length, 2);
  for (const file of files) {
    const m = readMeta(file);
    assert.equal(m.paidBy, 'personal-dashboard');
    assert.equal(m.payment.state, 'completed');
  }
  assert.equal(readMeta(files[1]).payment.message, 'Fake melding 42');
});

test('payManual at Flekkefjord: the second payment\'s dynlink differs -> stopped before its BankID; the first stays paid, the second not signed (payable again)', async () => {
  const { s, f } = fakeNetbank({ dynlink: (p, n) => {
    const base = { from: FROM, to: TO, due: '2026-12-20', ref: String(p.paymentReference) };
    return n === 1 ? initAnswer({ ...base, amount: '500.0' }) : initAnswer({ ...base, amount: '2500.0', total: '2500.0', text: 'Bekreft betaling til 1234 56 78997 (FAKE-BANK, Fake Mottaker) på 2 500,00 NOK' });
  } });
  const { dir, r, audits } = runner(s);
  const files = [filedManual(dir, IDS[0]), filedManual(dir, IDS[1], { amount: 250 })];
  const job = r.submit('flk', 'payManual', { invoices: IDS });
  const j = await approveOnce(r, job.id);
  assert.equal(j.state, 'failed');
  const msg = j.events.find((e) => e.type === 'failed')!.message!;
  assert.match(msg, /was not approved: .*does not match the payment.*1 of 2 paid\. 1 registered payment was not signed/);
  assert.deepEqual(f.starts, ['allowed', 'aborted']);
  assert.deepEqual(j.events.filter((e) => e.type === 'bankid-waiting').map((e) => e.referenceWord), ['Fake ord 1']);
  assert.equal(f.calls.filter((c) => c.path === 'era/v3/payments/approve' && c.headers['X-EVRY-IDP-CODE'] !== undefined).length, 1);
  assert.equal(readMeta(files[0]).paidBy, 'personal-dashboard');
  const second = readMeta(files[1]);
  assert.equal(second.paidBy, undefined);
  assert.equal(second.payment.state, 'failed');
  assert.equal(second.payment.status, 'NOT_SIGNED');
  assert.ok(audits.some((a) => a.outcome === 'stopped'));
});

test('payManual at Flekkefjord: the bank stores a different amount at registration -> stopped before the app\'s approval, nothing signed', async () => {
  const { s, f } = fakeNetbank({ stored: (p) => ({ ...p, amounts: { instructed: { value: 5000, currency: 'NOK' } } }) });
  const { dir, r } = runner(s);
  const file = filedManual(dir, IDS[0]);
  const job = r.submit('flk', 'payManual', { invoices: [IDS[0]] });
  const j = await until(r, job.id, done);
  assert.equal(j.state, 'failed');
  assert.match(j.events.find((e) => e.type === 'failed')!.message!, /does not match the payment \(.*amount.*\): stopped, nothing was signed\. 1 registered payment was not signed/);
  assert.equal(approvals(j).length, 0);
  assert.equal(f.calls.some((c) => c.path === 'era/v3/payments/approve'), false);
  assert.equal(readMeta(file).payment, undefined);
});

test('payManual at Flekkefjord: the owner says no -> nothing signed, no marker', async () => {
  const { s, f } = fakeNetbank();
  const { dir, r } = runner(s);
  const file = filedManual(dir, IDS[0]);
  const job = r.submit('flk', 'payManual', { invoices: [IDS[0]] });
  const j0 = await until(r, job.id, (j) => approvals(j).length >= 1 || done(j));
  r.provideInput(job.id, 'no', 'approve-payment');
  const j = await until(r, job.id, done);
  assert.equal(j.state, 'failed');
  assert.match(j.events.find((e) => e.type === 'failed')!.message!, /Not approved: nothing was signed\. 1 registered payment was not signed/);
  assert.equal(f.calls.some((c) => c.path === 'era/v3/payments/approve'), false);
  assert.equal(readMeta(file).payment, undefined);
  void j0;
});

test('approveManual: the IdP starting BankID through another auth-client call is held too: a mismatch aborts it, BankID never reached', async () => {
  const { s, f } = fakeNetbank({ startPath: 'no-bankid', dynlink: () => initAnswer({ amount: '1.0', total: '1.0' }) });
  const it = item();
  await s.registerManualPayments!([it], hooks([]));
  const page = await s.readApproval!(it);
  await assert.rejects(s.approveManual!(it, page, () => {}, noAsk), (e: unknown) => e instanceof SigningNotStartedError);
  assert.deepEqual(f.starts, ['aborted']);
  assert.deepEqual(f.bankIdHits, []);
});

// --- after a restart: the marker's payment id ----------------------------------------------

test('restart: the marker keeps the bank\'s payment id; a later job resolves it by that id, not by an identical rejected payment', async () => {
  // Job 1: the replay fails (500): signed? unknown -> the marker stays, with the payment id.
  const { s, f } = fakeNetbank({ replay: () => ({ status: 500, body: {} }) });
  const one = runner(s);
  const files = [filedManual(one.dir, IDS[0]), filedManual(one.dir, IDS[1])];
  const job = one.r.submit('flk', 'payManual', { invoices: [IDS[0]] });
  const j = await approveOnce(one.r, job.id);
  assert.equal(j.state, 'failed');
  const marker = readMeta(files[0]).payment;
  assert.equal(marker.state, 'signing');
  assert.equal(marker.bankPaymentId, '50000000001');
  // The bank did take it; an old identical payment was rejected. The worker restarts (a new implementation, memory gone).
  const ours = f.payments.get('enc!!FAKEPAY1')!;
  ours.status = { major: 'processing' };
  ours.approvers = [{ name: 'Fake Person' }];
  const payments = new Map([['enc!!FAKEPAY9', paymentJson({ n: 9, kid: KID, status: 'rejected' })], ['enc!!FAKEPAY1', ours]]);
  const g = fakeNetbank({ payments });
  const two = runner(g.s, one.dir);
  // Any pay job resolves the open markers first; this one is then declined.
  const job2 = two.r.submit('flk', 'payManual', { invoices: [IDS[1]] });
  const j2 = await until(two.r, job2.id, (x) => approvals(x).length >= 1 || done(x));
  two.r.provideInput(job2.id, 'no', 'approve-payment');
  await until(two.r, job2.id, done);
  void j2;
  const m = readMeta(files[0]);
  assert.equal(m.paidBy, 'personal-dashboard');
  assert.equal(m.payment.state, 'completed');
  assert.ok(g.f.calls.some((c) => c.path === 'era/v3/payments/search'));
});

test('restart without a payment id: a payment found only by its values never gives failed; ambiguous -> unknown; exactly one taken -> paid', async () => {
  const it = item(); // no bankPaymentId: a marker from before
  const outcomes = async (rows: Record<string, unknown>[]) => {
    const g = fakeNetbank({ payments: new Map(rows.map((r, i) => [`enc!!FAKEPAY${i + 1}`, r])) });
    const r = await g.s.paymentReceipt!({ bundleId: 'b', items: [it] });
    return r.map((x) => receiptOutcome(x));
  };
  // Only an old identical one, rejected (ours not listed yet): unknown, never failed.
  const rejected = await outcomes([paymentJson({ n: 1, kid: KID, status: 'rejected' })]);
  assert.ok(!rejected.includes('failed'));
  assert.ok(!rejected.includes('completed'));
  // Two identical ones (both taken): ambiguous -> unknown.
  const two = await outcomes([paymentJson({ n: 1, kid: KID, status: 'processing', approvers: 1 }), paymentJson({ n: 2, kid: KID, status: 'processing', approvers: 1 })]);
  assert.deepEqual(two.filter((o) => o !== 'unknown'), []);
  // Exactly one, taken and signed: paid.
  assert.deepEqual(await outcomes([paymentJson({ n: 1, kid: KID, status: 'processing', approvers: 1 })]), ['completed']);
  // With the id: that payment only, a rejection of it is final.
  const g = fakeNetbank({ payments: new Map([['enc!!FAKEPAY1', paymentJson({ n: 1, kid: KID, status: 'processing', approvers: 1 })], ['enc!!FAKEPAY2', paymentJson({ n: 2, kid: KID, status: 'rejected' })]]) });
  assert.deepEqual((await g.s.paymentReceipt!({ bundleId: 'b', items: [{ ...it, bankPaymentId: '50000000002' }] })).map((x) => receiptOutcome(x)), ['failed']);
  assert.deepEqual((await g.s.paymentReceipt!({ bundleId: 'b', items: [{ ...it, bankPaymentId: '50000000001' }] })).map((x) => receiptOutcome(x)), ['completed']);
  assert.deepEqual(await g.s.paymentReceipt!({ bundleId: 'b', items: [{ ...it, bankPaymentId: '50000000003' }] }), []);
});
