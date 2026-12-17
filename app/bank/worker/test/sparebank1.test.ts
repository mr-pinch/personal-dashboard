// The sparebank1 implementation, the parts that run without the bank:
// pages, the BankID code word, API headers, the session verdict, the
// account and eFaktura mapping, the hotel URL check, the login wait's
// decisions. Fake data only. The page driving is verified by hand
// (bank/dev-up.sh --bank sparebank1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { implementations } from '../src/registry.ts';
import { expiresAt, IDLE_LOGOUT_MS, loginStep, MAX_SESSION_MS, sessionLivedLine } from '../src/banks/sparebank1.ts';
import type { LoginState } from '../src/banks/sparebank1.ts';
import {
  apiHeaders, cleanCodeWord, cleanCsrf, codeWordFrom, creditAmount, EFAKTURA_LIST_PATH, hotelUrlFrom, invoiceUrlPath, isFallbackResponse,
  loginUrl, logoutUrl, overviewUrl, segmentOf, sessionVerdict, stageOf, toAccounts, toCreditAccounts, toEFakturas,
} from '../src/banks/sparebank1-api.ts';
import type { ConfigAccount } from '../src/config.ts';

const B = 'https://www.sparebank1.no';
const CONFIG: ConfigAccount[] = [
  { number: '1234.56.78901', name: 'Brukskonto', subject: 'privat' },
  { number: '1234.56.78902', name: 'Regninger', subject: 'firma' },
  { number: '1234567890', name: 'Kredittkort', subject: 'privat' },
];

test('registry: sparebank1 with its features (transactions, keepalive, eFaktura, payments), its hosts, keepalive 300 s, max session 60 min', () => {
  const factory = implementations.sparebank1;
  assert.equal(typeof factory, 'function');
  const s = factory({ page: {} as never, connection: { id: 'sb1', implementation: 'sparebank1', accounts: [] } as never, fnr: () => '' });
  assert.equal(s.id, 'sparebank1');
  assert.deepEqual(s.allowlist(), ['www.sparebank1.no', 'cdn.sparebank1.no', 'sign.sparebank1.no']);
  assert.deepEqual([...s.features()].sort(), ['eFaktura', 'keepalive', 'payments', 'transactions']);
  assert.equal(s.keepaliveSeconds, 300);
  assert.equal(s.maxSessionMinutes, 60);
  assert.equal(typeof s.eFakturas, 'function');
  assert.equal(typeof s.openEFaktura, 'function');
  // Payments one eFaktura at a time (the pay job's #payEach), never a bundle.
  assert.equal(s.registerPayments, undefined);
  assert.equal(s.openSigning, undefined);
  assert.equal(s.sign, undefined);
  assert.equal(typeof s.readApproval, 'function');
  assert.equal(typeof s.approveEFaktura, 'function');
  assert.equal(typeof s.paymentReceipt, 'function');
});

test('pages: login URL, overview, logout', () => {
  const u = new URL(loginUrl());
  assert.equal(u.origin + u.pathname, `${B}/login/api/oidc/bankid-sparebank1/login`);
  assert.equal(u.searchParams.get('app'), 'nettbank-pm');
  assert.equal(u.searchParams.get('goto'), `${B}/bank/nettbank-privat/avtale/velg-avtale`);
  assert.equal(u.searchParams.get('onCancel'), `${B}/nb/sor-norge/privat.html`);
  assert.equal(u.searchParams.get('preselect'), 'bankid_substantial');
  assert.equal(u.searchParams.get('lang'), 'nb');
  assert.equal(overviewUrl('sor-norge'), `${B}/sor-norge/nettbank-privat/oversikt`);
  assert.equal(logoutUrl('sor-norge'), `${B}/sor-norge/nettbank-privat/sesjon/loggut`);
});

test('stageOf / segmentOf', () => {
  const cases: [string, string][] = [
    [`${B}/sor-norge/nettbank-privat/oversikt`, 'overview'],
    [`${B}/sor-norge/nettbank-privat/oversikt/`, 'overview'],
    [`${B}/sor-norge/nettbank-privat/betaling/efaktura`, 'netbank'],
    [`${B}/bank/nettbank-privat/avtale/velg-avtale`, 'agreement'],
    [`${B}/sor-norge/nettbank-privat/feil/tidsavbrudd`, 'timed-out'],
    [`${B}/login/api/oidc/callback?code=x`, 'login'],
    [`${B}/nb/sor-norge/privat.html`, 'public'],
    ['https://app.bankid.no/authorization?x=1', 'bankid'],
    ['https://login.bankid.no/api/bis/callback', 'bankid'],
    ['http://www.sparebank1.no/sor-norge/nettbank-privat/oversikt', 'other'],
    ['https://www.sparebank1.no.evil.test/sor-norge/nettbank-privat/oversikt', 'other'],
    ['https://notbankid.no/', 'other'],
    ['about:blank', 'other'],
    ['nope', 'other'],
  ];
  for (const [u, st] of cases) assert.equal(stageOf(u), st, u);
  assert.equal(segmentOf(`${B}/sor-norge/nettbank-privat/oversikt`), 'sor-norge');
  assert.equal(segmentOf(`${B}/ostlandet/nettbank-privat/oversikt`), 'ostlandet');
  assert.equal(segmentOf(`${B}/bank/nettbank-privat/avtale/velg-avtale`), null);
  assert.equal(segmentOf('https://app.bankid.no/sor-norge/nettbank-privat/oversikt'), null);
});

test('code word: from the fallback answer, else null; only a plain short phrase', () => {
  const fb = (value: unknown) => ({ accessToken: 'fake', backchannel: { stepupRequired: false, userChallenge: { type: 'poetry', value } }, fallbackTypes: ['backchannel'] });
  assert.equal(codeWordFrom(fb('Blå hest')), 'Blå hest');
  assert.equal(codeWordFrom(fb('  Rask   ugle ')), 'Rask ugle');
  for (const bad of [null, '', '   ', 42, '<b>x</b>', 'a'.repeat(61), 'x\u0000y']) assert.equal(codeWordFrom(fb(bad)), null, String(bad));
  assert.equal(codeWordFrom({}), null);
  assert.equal(codeWordFrom(null), null);
  assert.equal(codeWordFrom({ backchannel: {} }), null);
  assert.equal(cleanCodeWord('Grønn bjørn'), 'Grønn bjørn');
  assert.equal(isFallbackResponse('https://app.bankid.no/oidc/v1/fallback', 'POST'), true);
  assert.equal(isFallbackResponse('https://app.bankid.no/oidc/v1/fallback', 'GET'), false);
  assert.equal(isFallbackResponse('https://app.bankid.no/oidc/v1/identifier', 'POST'), false);
  assert.equal(isFallbackResponse('https://evil.test/oidc/v1/fallback', 'POST'), false);
});

test('apiHeaders: the version\'s media type both ways, CSRF only when known; cleanCsrf', () => {
  assert.deepEqual(apiHeaders(2, 'fake-csrf'), {
    Accept: 'application/vnd.sparebank1.v2+json; charset=utf-8',
    'Content-Type': 'application/vnd.sparebank1.v2+json; charset=utf-8',
    'X-CSRFToken': 'fake-csrf',
  });
  assert.deepEqual(Object.keys(apiHeaders(5, null)), ['Accept', 'Content-Type']);
  assert.equal(cleanCsrf('abc-123_DEF'), 'abc-123_DEF');
  for (const bad of [null, undefined, 1, '', 'a b', 'x\ny', 'a'.repeat(513)]) assert.equal(cleanCsrf(bad), null, String(bad));
});

test('sessionVerdict', () => {
  const json = 'application/vnd.sparebank1.v1+json;charset=utf-8';
  assert.equal(sessionVerdict({ status: 200, type: 'basic', contentType: json }), 'in');
  assert.equal(sessionVerdict({ status: 200, type: 'basic', contentType: 'text/html' }), 'out');
  assert.equal(sessionVerdict({ status: 0, type: 'opaqueredirect', contentType: '' }), 'out');
  assert.equal(sessionVerdict({ status: 302, type: 'basic', contentType: '' }), 'out');
  assert.equal(sessionVerdict({ status: 401, type: 'basic', contentType: json }), 'out');
  assert.equal(sessionVerdict({ status: 403, type: 'basic', contentType: json }), 'out');
  assert.equal(sessionVerdict({ status: 500, type: 'basic', contentType: json }), 'unknown');
});

const acct = (n: string, over: Record<string, unknown> = {}) => ({
  key: `KEY${n}`.slice(0, 20), accountNumber: n, iban: 'NO0000000000000', name: 'Konto', description: '', balance: 1234.56,
  availableBalance: 1200, currencyCode: 'NOK', type: 'USER', productType: 'LOCDEPOSIT', accountProperties: { isOwned: true }, ...over,
});

test('toAccounts: every deposit account the bank lists (its name, NNNN.NN.NNNNN), balance, currency, keys by digits', () => {
  const r = toAccounts({ accounts: [acct('12345678901'), acct('99999999999', { name: '', description: 'Felles' }), acct('12345678902', { balance: -10.5, currencyCode: 'EUR', type: 'SAVING' }), acct('12345678901'), { accountNumber: 7 }] , errors: [] });
  assert.deepEqual(r.accounts, [
    { number: '1234.56.78901', name: 'Konto', balance: 1234.56, currency: 'NOK' },
    { number: '9999.99.99999', name: 'Felles', balance: 1234.56, currency: 'NOK' },
    { number: '1234.56.78902', name: 'Konto', balance: -10.5, currency: 'EUR' },
  ]);
  assert.equal(r.keys.get('12345678901'), 'KEY12345678901');
  assert.equal(r.keys.size, 3);
  const noBal = toAccounts({ accounts: [acct('12345678901', { balance: null, currencyCode: null, name: null })] });
  assert.deepEqual(noBal.accounts, [{ number: '1234.56.78901', name: null, currency: 'NOK' }]);
  assert.throws(() => toAccounts({}), /Unexpected account list/);
  assert.throws(() => toAccounts([]), /Unexpected account list/);
});

test('creditAmount / toCreditAccounts', () => {
  assert.equal(creditAmount({ integer: '-1234', fraction: '56', currency: 'NOK' }), -1234.56);
  assert.equal(creditAmount({ integer: '-0', fraction: '50', currency: 'NOK' }), -0.5);
  assert.equal(creditAmount({ integer: '20000', fraction: '00', currency: 'NOK' }), 20000);
  assert.equal(creditAmount({ integer: '7', fraction: '5' }), 7.5);
  for (const bad of [{ integer: 'x', fraction: '00' }, { integer: '1', fraction: '-1' }, {}, null, '12']) assert.throws(() => creditAmount(bad), /Unexpected amount/);
  const card = { id: '123456', number: '1234567890', type: 'CREDIT_CARD', balanceDetails: { balance: { integer: '-1234', fraction: '56', currency: 'NOK' }, availableCredit: { integer: '1', fraction: '00', currency: 'NOK' } } };
  assert.deepEqual(toCreditAccounts({ accounts: [card, { ...card, number: '9999999999', product: { name: 'Fake Gold' } }, card] }), [
    { number: '1234567890', name: 'Credit card', balance: -1234.56, currency: 'NOK' },
    { number: '9999999999', name: 'Fake Gold', balance: -1234.56, currency: 'NOK' },
  ]);
  assert.deepEqual(toCreditAccounts({ accounts: [{ ...card, balanceDetails: {} }] }), [{ number: '1234567890', name: 'Credit card', currency: 'NOK' }]);
  assert.throws(() => toCreditAccounts(null), /Unexpected credit card list/);
});

const ef = (id: string, status: string, over: Record<string, unknown> = {}) => ({
  eFakturaId: id,
  issuer: { id: '999888777', name: 'Fake Strøm AS', type: 'CORPORATE', logoUrl: null },
  originalPaymentDetails: { amount: { amount: '1234.50', currency: 'NOK' }, minimumAmount: null, dueDate: '2026-12-20' },
  updatedPaymentDetails: null,
  kid: '1234567890123', toAccountNumber: '12345678903', defaultDebitAccountNumber: '12345678901',
  status, documentType: 'INVOICE', eFakturaReference: 'ref', notificationDate: '2026-12-01', processedInBank: null,
  isSigningRequiredOnApproval: false, shouldUseTodayAsDueDate: false, ...over,
});

test('toEFakturas: NEW only, mapped; updated payment details over the original', () => {
  const list = [
    ef('1000000001', 'NEW'),
    ef('1000000002', 'PROCESSED', { updatedPaymentDetails: { amount: { amount: '100.00', currency: 'NOK' }, dueDate: '2026-12-01' } }),
    ef('1000000003', 'DELETED'),
    ef('1000000004', 'NEW', { updatedPaymentDetails: { amount: { amount: '99.90', currency: 'NOK' }, dueDate: '2026-12-24' }, documentType: 'REMINDER' }),
  ];
  const r = toEFakturas(list);
  assert.deepEqual(r.map((e) => e.eInvoiceId), ['1000000001', '1000000004']);
  const { raw, ...first } = r[0];
  assert.equal(raw, list[0]);
  assert.deepEqual(first, {
    eInvoiceId: '1000000001', sender: { name: 'Fake Strøm AS', orgNo: '999888777' }, amount: 1234.5, currency: 'NOK', dueDate: '2026-12-20',
    kid: '1234567890123', creditAccount: '12345678903', status: 'NEW', documentType: 'INVOICE',
  });
  assert.equal(r[1].amount, 99.9);
  assert.equal(r[1].dueDate, '2026-12-24');
  assert.equal(r[1].documentType, 'REMINDER');
  // Odd values: no amount, no org no, no due date; the entry stays.
  const odd = toEFakturas([ef('1000000005', 'NEW', { issuer: { id: 'x', name: ' ' }, originalPaymentDetails: { amount: { amount: '12,50' }, dueDate: 'soon' }, kid: '' })]);
  assert.equal(odd.length, 1);
  assert.deepEqual([odd[0].amount, odd[0].sender, odd[0].dueDate, odd[0].kid, odd[0].currency], [null, { name: '', orgNo: null }, null, null, 'NOK']);
  assert.throws(() => toEFakturas({}), /Unexpected eFaktura list/);
  assert.throws(() => toEFakturas([1]), /Unexpected eFaktura list/);
  assert.match(EFAKTURA_LIST_PATH, /^\/api\/personal\/banking\/efaktura\/invoice\?documentType=INVOICE,REMINDER,/);
});

test('invoiceUrlPath / hotelUrlFrom: never a bank host; the URL never in an error', () => {
  assert.equal(invoiceUrlPath('1000000001'), '/api/personal/banking/efaktura/invoice-url/1000000001?consentToFetchAcrossBanks=false');
  assert.throws(() => invoiceUrlPath('../x'), /Bad eInvoice id/);
  const ok = 'https://e-faktura1.stralfors.net/invoiceViewer/showInvoice.jsp?id=1&token=fake-secret';
  assert.equal(hotelUrlFrom({ url: ok }), ok);
  for (const bad of [
    'http://e-faktura1.stralfors.net/x?token=fake-secret', 'https://user:pw@hotel.test/x?token=fake-secret',
    'https://www.sparebank1.no/x?token=fake-secret', 'https://cdn.sparebank1.no./x?token=fake-secret',
    'https://app.bankid.no/x?token=fake-secret', 'https://10.0.0.1/x?token=fake-secret', 'not a url token=fake-secret',
  ]) {
    assert.throws(() => hotelUrlFrom({ url: bad }), (e: Error) => /unexpected invoice address/.test(e.message) && !e.message.includes('fake-secret'), bad);
  }
  for (const none of [{}, null, { url: '' }, { url: 1 }]) assert.throws(() => hotelUrlFrom(none), /did not hand over/);
});

test('loginStep: overview ok; declined, error, cancel, timeout page, agreement choice; else wait', () => {
  const s = (over: Partial<LoginState>): LoginState => ({ stage: 'bankid', cancelled: false, error: false, agreementSinceMs: null, sawBankId: true, ...over });
  assert.equal(loginStep(s({ stage: 'overview' })), 'ok');
  assert.equal(loginStep(s({ cancelled: true })), 'declined');
  assert.equal(loginStep(s({ error: true })), 'bankid-error');
  assert.equal(loginStep(s({})), 'wait');
  assert.equal(loginStep(s({ stage: 'public' })), 'cancelled');
  assert.equal(loginStep(s({ stage: 'public', sawBankId: false })), 'wait');
  assert.equal(loginStep(s({ stage: 'timed-out' })), 'timed-out-page');
  assert.equal(loginStep(s({ stage: 'login' })), 'wait');
  assert.equal(loginStep(s({ stage: 'agreement', agreementSinceMs: 5_000 })), 'wait');
  assert.equal(loginStep(s({ stage: 'agreement', agreementSinceMs: 20_000 })), 'agreement-choice');
  // A page outside the BankID host never counts as declined.
  assert.equal(loginStep(s({ stage: 'netbank', cancelled: true, error: true })), 'wait');
});

test('expiresAt: idle 900 s after the last load, never past login + 3600 s; session line', () => {
  assert.equal(expiresAt(1_000, null), 1_000 + IDLE_LOGOUT_MS);
  assert.equal(expiresAt(1_000, 0), 1_000 + IDLE_LOGOUT_MS);
  assert.equal(expiresAt(MAX_SESSION_MS, 0), MAX_SESSION_MS);
  assert.equal(sessionLivedLine(90_000, 'signed out'), 'sparebank1: session lived 1.5 min (signed out)');
});
