// The flekkefjord implementation, the parts that run without the bank:
// pages, the login wait's decisions, the token, the session verdict, the
// account / transaction / eFaktura mapping, ids (archive reference, list
// keys, pending rows, duplicates), and transactions + eFaktura against a
// fake page (paging, details fetched / reused / missing, token renewal).
// Fake data only. The page driving (login, opening an invoice) is verified
// by hand (bank/dev-up.sh --bank flekkefjord).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { implementations } from '../src/registry.ts';
import { isBankHost } from '../src/efaktura-sites.ts';
import { saveTransactions, transactionsPath } from '../src/store.ts';
import { codeWordFrom, isFallbackResponse } from '../src/banks/bankid.ts';
import { codeWordFrom as sb1CodeWordFrom } from '../src/banks/sparebank1-api.ts';
import { DETAIL_PACE_MS, flekkefjordFactory, sessionLivedLine } from '../src/banks/flekkefjord.ts';
import {
  apiHeaders, archiveId, cleanToken, detailExtras, EBILLS_SEARCH_BODY, expiresAt, formatBban, hotelLocation, IDLE_LOGOUT_MS, IDP_LOGOUT_URL,
  invoicePathOf, isOneTimeAnswer, listKeyBase, loginStep, MAX_SESSION_MS, NETBANK_URL, numbered, oneTimeUrl, requestId, savedDetails,
  searchBody, searchPage, sessionVerdict, stageOf, toAccounts, toEFakturas, toRows, uniqueIds, uriTokenBody, withDetails,
} from '../src/banks/flekkefjord-api.ts';
import type { LoginState } from '../src/banks/flekkefjord-api.ts';

const B = 'https://bank.flekkefjordsparebank.no';
const ENC = (s: string) => `enc!!FAKE${s}`;

test('registry: flekkefjord with keepalive, transactions, eFaktura, manual payments (not eFaktura payments yet); its hosts; keepalive 90 s, max session 60 min', () => {
  const s = implementations.flekkefjord({ page: {} as never, connection: { id: 'flk', implementation: 'flekkefjord', accounts: [] } as never, fnr: () => '' });
  assert.equal(s.id, 'flekkefjord');
  assert.deepEqual(s.allowlist(), ['bank.flekkefjordsparebank.no', 'flekkefjordsparebank.idp.edb.com', 'flekkefjordsparebank.no']);
  // payments (eFaktura approval) waits for one recorded approval (flekkefjord.ts features).
  assert.deepEqual([...s.features()].sort(), ['bankIdPerPayment', 'eFaktura', 'keepalive', 'manualPayments', 'manualPaymentsMessage', 'transactions']);
  assert.equal(s.keepaliveSeconds, 90);
  assert.equal(s.maxSessionMinutes, 60);
  assert.equal(typeof s.eFakturas, 'function');
  assert.equal(typeof s.openEFaktura, 'function');
  assert.equal(s.registerPayments, undefined);
  assert.equal(typeof s.registerManualPayments, 'function');
  assert.equal(typeof s.readApproval, 'function');
  assert.equal(typeof s.approveManual, 'function');
  assert.equal(typeof s.approveEFaktura, 'function');
  assert.equal(typeof s.paymentReceipt, 'function');
});

test('pages: stageOf, the netbank and IdP logout URLs', () => {
  assert.equal(NETBANK_URL, `${B}/ebank/web/3030/`);
  assert.equal(stageOf(`${B}/ebank/web/3030/`), 'netbank');
  assert.equal(stageOf(`${B}/ebank/web/3030/?state=s&code=c`), 'netbank');
  assert.equal(stageOf(`${B}/ebank/web/3030/forward.html#/era`), 'netbank');
  assert.equal(stageOf(`${B}/other`), 'other');
  assert.equal(stageOf('https://flekkefjordsparebank.idp.edb.com/sec/identification-client/NO-BANKID-SUBSTANTIAL/step1'), 'idp');
  assert.equal(stageOf('https://app.bankid.no/authorization?x=1'), 'bankid');
  assert.equal(stageOf('https://bankidp.evry.com/secesb/rest/scs-sos-internet/v1/oidc/auth-response'), 'bankid');
  assert.equal(stageOf('https://flekkefjordsparebank.no/logget-ut/?state=s'), 'logged-out');
  assert.equal(stageOf('https://flekkefjordsparebank.no/'), 'public');
  assert.equal(stageOf('http://bank.flekkefjordsparebank.no/ebank/web/3030/'), 'other');
  assert.equal(stageOf('about:blank'), 'other');
  const u = new URL(IDP_LOGOUT_URL);
  assert.equal(u.hostname, 'flekkefjordsparebank.idp.edb.com');
  assert.equal(u.pathname, '/secesb/rest/idp-sos-p1/realms/users-3030/protocol/openid-connect/logout');
  assert.equal(u.searchParams.get('client_id'), 'RetailOnline');
  assert.equal(u.searchParams.get('post_logout_redirect_uri'), 'https://flekkefjordsparebank.no/logget-ut/');
});

test('login wait: ok only on the netbank with era/login answered; declined, error, cancelled, stuck on the IdP', () => {
  const base: LoginState = { stage: 'bankid', sessionReady: false, cancelled: false, error: false, sawBankId: true, idpSinceBankIdMs: null };
  assert.equal(loginStep(base), 'wait');
  assert.equal(loginStep({ ...base, stage: 'netbank' }), 'wait'); // back with ?code=, session not open yet
  assert.equal(loginStep({ ...base, stage: 'netbank', sessionReady: true }), 'ok');
  assert.equal(loginStep({ ...base, cancelled: true }), 'declined');
  assert.equal(loginStep({ ...base, error: true }), 'bankid-error');
  assert.equal(loginStep({ ...base, stage: 'public' }), 'cancelled');
  assert.equal(loginStep({ ...base, stage: 'logged-out' }), 'cancelled');
  assert.equal(loginStep({ ...base, stage: 'idp', idpSinceBankIdMs: 5_000 }), 'wait'); // the callback page
  assert.equal(loginStep({ ...base, stage: 'idp', idpSinceBankIdMs: 30_000 }), 'idp-stuck');
  assert.equal(loginStep({ ...base, stage: 'idp', sawBankId: false, idpSinceBankIdMs: null }), 'wait');
});

test('code word: shared with sparebank1 (bankid.ts), from the /oidc/v1/fallback answer', () => {
  const fb = (value: unknown) => ({ backchannel: { userChallenge: { type: 'poetry', value } } });
  assert.equal(codeWordFrom(fb('Fake ord')), 'Fake ord');
  assert.equal(codeWordFrom(fb('<b>x</b>')), null);
  assert.equal(codeWordFrom({}), null);
  assert.equal(sb1CodeWordFrom, codeWordFrom);
  assert.equal(isFallbackResponse('https://app.bankid.no/oidc/v1/fallback', 'POST'), true);
  assert.equal(isFallbackResponse('https://app.bankid.no/oidc/v1/notification-iframe', 'POST'), false);
});

test('token, headers, request id, session verdict, expiry', () => {
  assert.equal(cleanToken('fake-token-abc123'), 'fake-token-abc123');
  for (const bad of [null, '', 'short', 'has space in it', 'x'.repeat(4097), 42]) assert.equal(cleanToken(bad), null, String(bad));
  assert.match(requestId(), /^\d{8}$/);
  assert.equal(requestId(() => 0.99), '99999999');
  assert.deepEqual(apiHeaders('fake-token-1', false, '12345678'), {
    Accept: 'application/json, text/plain, */*', 'X-EVRY-CLIENT-ACCESSTOKEN': 'fake-token-1', 'X-EVRY-CLIENT-CLIENTNAME': 'RetailOnline', 'X-EVRY-CLIENT-REQUESTID': '12345678',
  });
  assert.equal(apiHeaders('fake-token-1', true)['Content-Type'], 'application/json');
  const v = (status: number, contentType = 'application/json', body: unknown = null, type = 'basic') => sessionVerdict({ status, type, contentType, body });
  assert.equal(v(200), 'in');
  assert.equal(v(204, ''), 'in');
  assert.equal(v(206), 'in');
  assert.equal(v(200, 'text/html'), 'out');
  assert.equal(v(401), 'out');
  assert.equal(v(403), 'out');
  assert.equal(v(0, '', null, 'opaqueredirect'), 'out');
  assert.equal(v(302), 'out');
  assert.equal(v(401, 'application/json', { code: 'TSG-0001' }), 'unknown'); // "needs signing", not logged out
  assert.equal(v(500), 'unknown');
  assert.equal(expiresAt(1000, null), 1000 + IDLE_LOGOUT_MS);
  assert.equal(expiresAt(MAX_SESSION_MS, 0), MAX_SESSION_MS);
  assert.equal(sessionLivedLine(90_000, 'signed out'), 'flekkefjord: session lived 1.5 min (signed out)');
});

const account = (bban: string, extra: Record<string, unknown> = {}) => ({
  id: bban, accountId: ENC(`ACC${bban}`), bban, iban: `NO00${bban}`, displayName: `Fake konto ${bban.substring(9)}`,
  accountName: { accountProductName: 'Fake Brukskonto' },
  properties: { currencyCode: 'NOK', status: 'ACTIVE', type: 'spending' },
  accountBalance: { availableBalance: 1200.5, accountingBalance: 1234.56, originalCurrencyCode: 'NOK' },
  links: { transactionsSearch: { href: `/accounts/${ENC(`ACC${bban}`)}/transactions/search`, verbs: ['POST'], context: 'era' } },
  ...extra,
});

test('accounts: every account the bank reports, bban as 1234.56.78901, bank name, booked balance; the search link per bban', () => {
  assert.equal(formatBban('12345678901'), '1234.56.78901');
  assert.equal(formatBban('123'), '123');
  const r = toAccounts({ list: [
    account('12345678901'),
    account('12345678902', { displayName: '', accountBalance: { availableBalance: 5 }, properties: { currencyCode: 'EUR' } }),
    account('12345678903', { links: { transactionsSearch: { href: 'https://evil.test/x' } } }),
    account('12345678901'), // twice: once
    { bban: '123' }, 'x',
  ] });
  assert.deepEqual(r.accounts, [
    { number: '1234.56.78901', name: 'Fake konto 01', balance: 1234.56, currency: 'NOK' },
    { number: '1234.56.78902', name: 'Fake Brukskonto', balance: 5, currency: 'EUR' },
    { number: '1234.56.78903', name: 'Fake konto 03', balance: 1234.56, currency: 'NOK' },
  ]);
  assert.deepEqual([...r.search], [
    ['12345678901', `era/accounts/${ENC('ACC12345678901')}/transactions/search`],
    ['12345678902', `era/accounts/${ENC('ACC12345678902')}/transactions/search`],
  ]);
  assert.throws(() => toAccounts({}), /Unexpected account list/);
});

// A booked row (n: sequence) and a reserved one, as the search lists them.
const booked = (n: number, date: string, value: number, extra: Record<string, unknown> = {}) => ({
  id: ENC(`TX${n}${date}`), sequenceNumber: String(n), status: 'booked', category: 'payment', categoryDetails: 'Fake', displayText: `Fake Butikk ${n}`,
  purpose: `Fake melding ${n}`, transactionDate: date,
  amounts: { executedAmount: { value, currency: 'NOK' }, instructedAmount: { value, currency: 'NOK' } },
  creditor: { name: 'Fake Mottaker', account: { number: '12345678909' } }, debitor: { name: 'Fake Person', account: { number: '12345678901' } },
  transactionCode: { proprietaryCode: 203 },
  links: { self: { href: `/accounts/${ENC('ACC12345678901')}/transactions/${ENC(`TX${n}${date}`)}` }, details: { href: `/accounts/${ENC('ACC12345678901')}/transactions/${ENC(`TX${n}${date}`)}/details` }, payments: { href: '/payments?type=past&debit_reservation_id=RkFLRQ==' } },
  ...extra,
});
const reserved = (n: number, date: string, value: number) => ({
  id: ENC(`RS${n}`), status: 'reserved', category: 'payment', displayText: 'Betaling', transactionDate: date,
  amounts: { executedAmount: { value, currency: 'NOK' } }, transactionCode: { proprietaryCode: 203 },
  links: { self: { href: `/accounts/${ENC('ACC12345678901')}/transactions/${ENC(`RS${n}`)}` }, details: { href: `/accounts/${ENC('ACC12345678901')}/transactions/${ENC(`RS${n}`)}/details` } },
});
const details = (rowId: string, archive: string | null) => ({
  id: rowId, paymentInPwh: false, canBeCopied: 'no', executionTime: '2026-11-02T10:11:12', bookingDate: '2026-11-02', valueDate: '2026-11-02',
  ...(archive !== null ? { reference: { archive, numeric: '99999999999' } } : {}),
  amounts: { exchangeRates: {} }, creditor: { name: 'Fake Mottaker', account: { bban: '12345678909' }, remittanceInformation: { structuredMessage: [] } },
  product: { domain: 'PMNT', family: 'ICDT', subfamily: 'OTHR', channelCode: 'FAKE' },
  links: { pdf: { href: `/accounts/x/transactions/${rowId}/pdf` } },
});

test('rows: list keys (pending-/row- + hash, running number for duplicates), raw without id/links, reservation', () => {
  const rows = [reserved(1, '2026-11-03', -100), booked(1, '2026-11-02', -50), booked(1, '2026-11-02', -50), booked(2, '2026-11-02', 75.5)];
  const r = toRows(rows, '1234.56.78901', '12345678901');
  assert.match(r[0].t.id, /^pending-[0-9a-f]{20}$/);
  assert.match(r[1].t.id, /^row-[0-9a-f]{20}$/);
  assert.equal(r[2].t.id, `${r[1].t.id}-2`); // the same fields twice: numbered
  assert.notEqual(r[3].t.id.substring(0, 24), r[1].t.id.substring(0, 24));
  assert.equal(r[0].t.reservation, true);
  assert.equal(r[1].t.reservation, undefined);
  for (const x of r) assert.equal(x.t.listKey, x.t.id);
  assert.deepEqual([r[3].t.account, r[3].t.date, r[3].t.amount, r[3].t.currency, r[3].t.text], ['1234.56.78901', '2026-11-02', 75.5, 'NOK', 'Fake Butikk 2']);
  const raw = r[1].t.raw as Record<string, unknown>;
  assert.equal('id' in raw, false);
  assert.equal('links' in raw, false);
  assert.equal(raw.purpose, 'Fake melding 1');
  assert.equal(r[1].rowId, ENC('TX12026-11-02'));
  assert.equal(r[1].detailsPath, `era/accounts/${ENC('ACC12345678901')}/transactions/${ENC('TX12026-11-02')}/details`);
  // The key does not depend on the per-session ids, and does on the account.
  assert.equal(listKeyBase('12345678901', { ...booked(1, '2026-11-02', -50), id: ENC('OTHER') }), r[1].t.id);
  assert.notEqual(listKeyBase('12345678902', booked(1, '2026-11-02', -50)), r[1].t.id);
  // A bad details link: no details call.
  assert.equal(toRows([booked(3, '2026-11-02', 1, { links: { details: { href: 'https://evil.test/x' } } })], 'a', '12345678901')[0].detailsPath, null);
  assert.throws(() => toRows([{ ...booked(1, '2026-11-02', 1), transactionDate: '02.11.2026' }], 'a', '12345678901'), /Unexpected transaction list/);
  assert.deepEqual(numbered(['a', 'b', 'a', 'a']), ['a', 'b', 'a-2', 'a-3']);
});

test('details: only this row\'s, the fields the list lacks (no id/links), archive id, saved details by list key', () => {
  const [row] = toRows([booked(1, '2026-11-02', -50)], 'a', '12345678901');
  assert.equal(detailExtras(row, details(ENC('OTHER'), '12345678901')), null);
  assert.equal(detailExtras(row, null), null);
  const extras = detailExtras(row, details(ENC('TX12026-11-02'), '11111111111'))!;
  assert.deepEqual(Object.keys(extras).sort(), ['amounts', 'bookingDate', 'canBeCopied', 'creditor', 'executionTime', 'paymentInPwh', 'product', 'reference', 'valueDate']);
  assert.deepEqual(extras.creditor, { account: { bban: '12345678909' }, remittanceInformation: { structuredMessage: [] } });
  assert.equal(archiveId(extras), 'arch-11111111111');
  assert.equal(archiveId({ reference: { archive: 'x y' } }), null);
  assert.equal(archiveId({}), null);
  const t = withDetails({ ...row.t, detailsMissing: true }, extras);
  assert.equal(t.id, 'arch-11111111111');
  assert.equal(t.archiveReference, '11111111111');
  assert.equal(t.listKey, row.t.id);
  assert.equal(t.detailsMissing, undefined);
  assert.deepEqual((t.raw as { details: unknown }).details, extras);
  assert.equal(withDetails(row.t, { bookingDate: '2026-11-02' }).id, row.t.id); // no archive: the list key stays
  const saved = savedDetails([
    { id: 'arch-1', listKey: 'row-aaa', raw: { details: { reference: { archive: '1' } } } },
    { id: 'arch-1', listKey: 'row-aaa', raw: { details: { older: true } } },
    { id: 'row-bbb', raw: { details: { x: 1 } } },
    { id: 'row-ccc', listKey: 'row-ccc', raw: {}, detailsMissing: true },
    { id: 'pending-ddd', listKey: 'pending-ddd', raw: { details: { y: 1 } }, detailsMissing: true },
  ]);
  assert.deepEqual([...saved.keys()], ['row-aaa', 'row-bbb']);
  assert.deepEqual(saved.get('row-aaa'), { reference: { archive: '1' } });
  assert.deepEqual(uniqueIds([{ id: 'arch-1' }, { id: 'arch-1' }, { id: 'row-x' }] as never).map((x) => x.id), ['arch-1', 'arch-1-2', 'row-x']);
});

test('search: body with the period and page size, next page token', () => {
  assert.deepEqual(searchBody('2026-01-01', '2026-12-31', null), { fromDate: '2026-01-01', toDate: '2026-12-31', pageSize: 75 });
  assert.deepEqual(searchBody('2026-01-01', '2026-12-31', 'FAKEPAGE'), { fromDate: '2026-01-01', toDate: '2026-12-31', pageSize: 75, pageToken: 'FAKEPAGE' });
  assert.deepEqual(searchPage({ list: [{ a: 1 }, 'x'], next: { nextPageToken: 'P2' } }), { rows: [{ a: 1 }], next: 'P2' });
  assert.deepEqual(searchPage({ list: [] }), { rows: [], next: null });
  assert.throws(() => searchPage({}), /Unexpected transaction list/);
});

const ebill = (id: string, extra: Record<string, unknown> = {}) => ({
  id, ebillId: ENC(`EB${id}`), customerType: 'private', ebillType: 'einvoice', issuerName: 'Fake Strøm AS', issuerType: 'corporate',
  creditAccount: { bban: '12345678909' }, remittanceInformationStructured: '1234567890128', dueDate: '2026-12-20', amount: 1234.5,
  eBillStatus: 'new', documentType: 'invoice', notificationDate: '2026-12-01',
  links: { self: { href: `/ebills/${ENC(`EB${id}`)}` }, invoice: { href: `/ebills/${ENC(`EB${id}`)}/invoice` } },
  ...extra,
});

test('eFaktura: mapping (stable id, sender without org no, KID, credit account), unpaid only, invoice path by stable id', () => {
  assert.deepEqual(EBILLS_SEARCH_BODY.eBillStatus, ['new']);
  const answer = { eBills: [ebill('1000000001'), ebill('1000000002', { eBillStatus: 'approved' }), ebill('1000000003', { dueDate: null, amount: 'x' })] };
  const list = toEFakturas(answer);
  assert.deepEqual(list.map((e) => e.eInvoiceId), ['1000000001', '1000000003']);
  const e = list[0];
  assert.deepEqual({ ...e, raw: undefined }, {
    eInvoiceId: '1000000001', sender: { name: 'Fake Strøm AS', orgNo: null }, amount: 1234.5, currency: 'NOK', dueDate: '2026-12-20',
    kid: '1234567890128', creditAccount: '12345678909', status: 'new', documentType: 'invoice', raw: undefined,
  });
  assert.equal('ebillId' in (e.raw as object), false);
  assert.equal('links' in (e.raw as object), false);
  assert.equal(list[1].dueDate, null);
  assert.equal(list[1].amount, null);
  assert.equal(invoicePathOf(answer, '1000000002'), `era/ebills/${ENC('EB1000000002')}/invoice`);
  assert.equal(invoicePathOf(answer, '9999999999'), null);
  assert.equal(invoicePathOf({ eBills: [ebill('1', { links: { invoice: { href: '/../x' } } })] }, '1'), null);
  assert.throws(() => toEFakturas({}), /Unexpected eFaktura list/);
  assert.deepEqual(uriTokenBody('era/ebills/X/invoice'), { operation: 'GET', uris: ['era/ebills/X/invoice'] });
});

test('eFaktura: the one-time URL (relative or absolute, only the bank\'s invoice path), the hotel Location (never a bank host)', () => {
  const want = `${B}/secesb/rest/era/ebills/${ENC('EB1')}/invoice?route_secesb_id=2&uritoken=FAKETOKEN`;
  for (const u of [`era/ebills/${ENC('EB1')}/invoice?route_secesb_id=2&uritoken=FAKETOKEN`, `/secesb/rest/era/ebills/${ENC('EB1')}/invoice?route_secesb_id=2&uritoken=FAKETOKEN`, want]) {
    assert.equal(oneTimeUrl({ uris: [u] }), want, u);
  }
  for (const bad of [{}, { uris: [] }, { uris: [''] }, { uris: ['era/v3/accounts'] }, { uris: ['https://evil.test/secesb/rest/era/ebills/X/invoice'] }, { uris: ['era/ebills/X/../../v3/accounts/invoice'] }]) {
    assert.throws(() => oneTimeUrl(bad), (e: Error) => !e.message.includes('FAKE') && /invoice address/.test(e.message), JSON.stringify(bad));
  }
  assert.equal(isOneTimeAnswer(want, want), true);
  assert.equal(isOneTimeAnswer(`${B}/secesb/rest/era/ebills/${ENC('EB1')}/invoice?other=1`, want), true);
  assert.equal(isOneTimeAnswer(`${B}/secesb/rest/era/ebills/${ENC('EB2')}/invoice`, want), false);
  assert.equal(hotelLocation('https://e-faktura1.stralfors.net/invoiceViewer/showInvoice.jsp?id=1&token=FAKE'), 'https://e-faktura1.stralfors.net/invoiceViewer/showInvoice.jsp?id=1&token=FAKE');
  for (const bad of ['', null, 'http://hotel.test/x', 'https://1.2.3.4/x', 'https://u:p@hotel.test/', `${B}/x`, 'https://flekkefjordsparebank.idp.edb.com/x', 'https://bankidp.evry.com/x', 'https://flekkefjordsparebank.no/x']) {
    assert.throws(() => hotelLocation(bad), /invoice address/, String(bad));
  }
});

test('BANK_HOSTS: the Flekkefjord / EDB / TietoEvry BankID hosts are bank hosts; the evry.com invoice hotel is not', () => {
  for (const u of [`${B}/x`, 'https://flekkefjordsparebank.no/', 'https://www.flekkefjordsparebank.no/', 'https://flekkefjordsparebank.idp.edb.com/x', 'https://nettbank.edb.com/x', 'https://bankidp.evry.com/x']) {
    assert.equal(isBankHost(u), true, u);
  }
  assert.equal(isBankHost('https://edok.ec.evry.com/x'), false);
  assert.equal(isBankHost('https://e-faktura1.stralfors.net/x'), false);
});

// --- the implementation against a fake page ---------------------------------------------

type Reply = { status: number; body?: unknown; token?: string | null; contentType?: string };
type Call = { path: string; method: string; token: string; body: unknown };
function fakeBank(route: (path: string, method: string, body: unknown) => Reply | undefined, dataDir?: string, configured: unknown[] = []) {
  const calls: Call[] = [];
  const waits: number[] = [];
  const handlers: Record<string, ((x: unknown) => void)[]> = {};
  let n = 0;
  const page = {
    url: () => `${B}/ebank/web/3030/`,
    on: (ev: string, fn: (x: unknown) => void) => { (handlers[ev] ??= []).push(fn); },
    goto: async () => {},
    waitForTimeout: async (ms: number) => { waits.push(ms); },
    evaluate: async (_fn: unknown, q?: { url?: string; method?: string; headers?: Record<string, string>; body?: string | null }) => {
      if (!q || typeof q.url !== 'string') return undefined;
      const p = q.url.replace(/^\/secesb\/rest\//, '');
      const body = q.body ? JSON.parse(q.body) : null;
      calls.push({ path: p, method: q.method!, token: q.headers!['X-EVRY-CLIENT-ACCESSTOKEN'], body });
      n++;
      const fresh = `fake-token-${String(n).padStart(4, '0')}`;
      let r = route(p, q.method!, body);
      if (r !== undefined) { /* the test's answer */ }
      else if (p === 'era/v3/signorders/status') r = { status: 200, body: { numberOfPendingTasks: 0 } };
      else if (p === 'era/v3/accounts') r = { status: 200, body: { list: [account('12345678901'), account('12345678902')] } };
      else if (p.endsWith('keepalive') || p.includes('keepalive?')) r = { status: 204 };
      r ??= { status: 404 };
      return { status: r.status, type: 'basic', contentType: r.contentType ?? (r.status === 204 ? '' : 'application/json'), body: r.body ?? null, token: r.token === undefined ? fresh : r.token };
    },
  };
  const s = flekkefjordFactory({ page: page as never, connection: { id: 'flk', implementation: 'flekkefjord', accounts: configured } as never, fnr: () => '', dataDir });
  // The SPA's own answer carrying the first token (what the response listener sees after a login).
  const spaAnswer = (token: string) => {
    for (const fn of handlers.response ?? []) {
      fn({ url: () => `${B}/secesb/rest/era/login`, status: () => 200, headers: () => ({ 'x-evry-esb-accesstoken': token }), request: () => ({ method: () => 'POST' }) });
    }
  };
  return { s, calls, waits, spaAnswer, handlers };
}

test('session: the SPA\'s token is taken, then each answer\'s new one', async () => {
  const f = fakeBank(() => undefined);
  f.spaAnswer('fake-token-spa1');
  const info = await f.s.isLoggedIn();
  assert.equal(info.loggedIn, true);
  assert.ok(info.expiresAt !== null);
  await f.s.keepalive();
  // The probe used the SPA's token; every later call the previous answer's new one.
  assert.deepEqual(f.calls.map((c) => [c.path, c.method, c.token]), [
    ['era/v3/signorders/status', 'GET', 'fake-token-spa1'],
    ['esb/v1/keepalive?authenticated=true', 'POST', 'fake-token-0001'],
    ['era/keepalive', 'POST', 'fake-token-0002'],
  ]);
  // An answer without a new token keeps the last one.
  const g = fakeBank(() => undefined);
  g.spaAnswer('fake-token-spa2');
  const before = g.calls.length;
  await g.s.accounts();
  assert.equal(g.calls[before].token, 'fake-token-spa2');
});

test('session: a 401 on the probe or the keepalive = logged out', async () => {
  const s401 = fakeBank((p) => (p === 'era/keepalive' ? { status: 401, body: { code: 'ESB-0001' } } : undefined));
  s401.spaAnswer('fake-token-spa1');
  assert.equal((await s401.s.keepalive()).loggedIn, false);
});

test('accounts via the page: every account the bank lists, merged with the config (name, subject, ignore)', async () => {
  const f = fakeBank(() => undefined);
  f.spaAnswer('fake-token-spa1');
  assert.deepEqual((await f.s.accounts()).map((a) => a.number), ['1234.56.78901', '1234.56.78902']);
  const g = fakeBank(() => undefined, undefined, [
    { number: '12345678902', name: 'Fake Regninger', subject: 'firma' },
    { number: '1234.56.78901', name: 'Fake ignorert', subject: 'privat', ignore: true },
  ]);
  g.spaAnswer('fake-token-spa1');
  assert.deepEqual(await g.s.accounts(), [{ number: '1234.56.78902', name: 'Fake Regninger', subject: 'firma', balance: 1234.56, currency: 'NOK' }]);
  // The ignored account: refused under any spelling, no bank call for it.
  const before = g.calls.length;
  await assert.rejects(g.s.transactions('1234.56.78901', '2026-11-01', '2026-11-30'), /ignored in the config/);
  await assert.rejects(g.s.transactions('12345678901', '2026-11-01', '2026-11-30'), /ignored in the config/);
  await assert.rejects(g.s.transactions('x', '2026-11-01', '2026-11-30'), /not an account number/);
  assert.equal(g.calls.length, before);
});

test('transactions: pages, details for every row (reserved too), saved details reused by list key, missing details, archive ids', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flk-tx-'));
  const searchPath = `era/accounts/${ENC('ACC12345678901')}/transactions/search`;
  const page1 = [reserved(1, '2026-11-20', -100), booked(1, '2026-11-02', -50), booked(2, '2026-11-02', -60)];
  const page2 = [booked(1, '2026-11-01', 10), booked(2, '2026-11-01', 20), booked(1, '2026-10-01', 1)]; // the last before the period
  // An earlier fetch saved booked(2, 11-02) with details (under its archive id and list key).
  const [old] = toRows([booked(2, '2026-11-02', -60)], '1234.56.78901', '12345678901');
  saveTransactions(dir, transactionsPath('flk', '1234.56.78901', '2026-11-01', '2026-11-30'), { connection: 'flk', account: '1234.56.78901', from: '2026-11-01', to: '2026-11-30' }, [
    { ...withDetails(old.t, { reference: { archive: '22222222222' }, saved: true }), sourceFile: 'x' },
  ]);
  const f = fakeBank((p, method, body) => {
    if (p === searchPath && method === 'POST') {
      const b = body as { pageToken?: string };
      if (b.pageToken === undefined) return { status: 200, body: { list: page1, next: { nextPageToken: 'FAKEPAGE2' } } };
      if (b.pageToken === 'FAKEPAGE2') return { status: 200, body: { list: page2 } };
    }
    const m = /^era\/accounts\/[^/]+\/transactions\/([^/]+)\/details$/.exec(p);
    if (m) {
      if (m[1] === ENC('TX12026-11-01')) return { status: 500 };
      if (m[1] === ENC('RS1')) return { status: 200, body: details(m[1], null) }; // a reserved row: no archive reference
      return { status: 200, body: details(m[1], m[1] === ENC('TX12026-11-02') ? '11111111111' : '33333333333') };
    }
    return undefined;
  }, dir);
  f.spaAnswer('fake-token-spa1');
  const rows = await f.s.transactions('1234.56.78901', '2026-11-01', '2026-11-30');
  const searches = f.calls.filter((c) => c.path === searchPath);
  assert.deepEqual(searches.map((c) => c.body), [
    { fromDate: '2026-11-01', toDate: '2026-11-30', pageSize: 75 },
    { fromDate: '2026-11-01', toDate: '2026-11-30', pageSize: 75, pageToken: 'FAKEPAGE2' },
  ]);
  assert.equal(rows.length, 5); // the 2026-10-01 row is outside the period
  const ids = rows.map((t) => t.id);
  assert.match(ids[0], /^pending-/);
  assert.equal(rows[0].reservation, true);
  assert.equal((rows[0].raw as { details?: { bookingDate?: string } }).details?.bookingDate, '2026-11-02'); // reserved row's details
  assert.equal(ids[1], 'arch-11111111111');
  assert.equal(ids[2], 'arch-22222222222'); // reused, no details call
  assert.equal((rows[2].raw as { details: { saved?: boolean } }).details.saved, true);
  assert.match(ids[3], /^row-/);
  assert.equal(rows[3].detailsMissing, true);
  assert.equal(ids[4], 'arch-33333333333');
  for (const t of rows) assert.match(t.listKey ?? '', /^(pending|row)-/);
  const detailCalls = f.calls.filter((c) => c.path.endsWith('/details')).map((c) => c.path.split('/')[4]);
  assert.deepEqual(detailCalls, [ENC('RS1'), ENC('TX12026-11-02'), ENC('TX12026-11-01'), ENC('TX22026-11-01')]);
  // Never an enc!! id in what is saved.
  assert.equal(JSON.stringify(rows).includes('enc!!'), false);
  // Paced.
  assert.ok(f.waits.length >= 1 && f.waits.every((w) => w > 0 && w <= DETAIL_PACE_MS));
  // Every call carried the previous answer's token.
  for (let i = 1; i < f.calls.length; i++) assert.equal(f.calls[i].token, `fake-token-${String(i).padStart(4, '0')}`);
});

test('transactions: a lost session fails the fetch; details stop after 3 failures in a row; unknown account', async () => {
  const searchPath = `era/accounts/${ENC('ACC12345678901')}/transactions/search`;
  const list = { status: 200, body: { list: [1, 2, 3, 4, 5].map((n) => booked(n, '2026-11-0' + n, n)) } };
  const a = fakeBank((p) => (p === searchPath ? list : p.endsWith('/details') ? { status: 503 } : undefined));
  a.spaAnswer('fake-token-spa1');
  const rows = await a.s.transactions('1234.56.78901', '2026-11-01', '2026-11-30');
  assert.equal(rows.filter((t) => t.detailsMissing).length, 5);
  assert.equal(a.calls.filter((c) => c.path.endsWith('/details')).length, 3);
  const b = fakeBank((p) => (p === searchPath ? list : p.endsWith('/details') ? { status: 401 } : undefined));
  b.spaAnswer('fake-token-spa1');
  await assert.rejects(b.s.transactions('1234.56.78901', '2026-11-01', '2026-11-30'), /^Error: Not logged in\.$/);
  const c = fakeBank(() => undefined);
  c.spaAnswer('fake-token-spa1');
  await assert.rejects(c.s.transactions('1234.56.78999', '2026-11-01', '2026-11-30'), /was not found at the bank/);
  await assert.rejects(c.s.transactions('1234.56.78901', '2026-11-30', '2026-11-01'), /Bad period/);
});

test('eFakturas via the page: the search body, unpaid ones; opening an id the bank no longer lists fails before any uritoken', async () => {
  const f = fakeBank((p, method) => (p === 'era/ebills/search' && method === 'POST' ? { status: 200, body: { eBills: [ebill('1000000001')] } } : undefined));
  f.spaAnswer('fake-token-spa1');
  assert.deepEqual((await f.s.eFakturas!()).map((e) => e.eInvoiceId), ['1000000001']);
  assert.deepEqual(f.calls.find((c) => c.path === 'era/ebills/search')!.body, EBILLS_SEARCH_BODY);
  await assert.rejects(f.s.openEFaktura!('1000000009'), /no longer lists this eFaktura/);
  await assert.rejects(f.s.openEFaktura!('../x'), /Bad eInvoice id/);
  assert.equal(f.calls.some((c) => c.path.startsWith('esb/v1/uritoken')), false);
});
