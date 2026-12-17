import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digits, isAuthFailure, replayHeaders, sdcAmount, templateFrom, toAccounts, toEFakturas, toTransactions, viewV2Url, withTransactionQuery } from '../src/banks/storebrand-sdc.ts';
import { bundleBody, createManualV4Body, createV4Body, initsignBody, isDuplicateWarning, neosUrl, parseBundle, parseCreateV4, receiptDate, signingState, signUrlFrom, toReceiptItems } from '../src/banks/storebrand-sdc.ts';
import type { PaymentItem } from '../src/types.ts';

const KEY1 = '00000000-0000-4000-8000-000000000001';
const KEY2 = '00000000-0000-4000-8000-000000000002';
const amt = (v: number) => ({ integerValue: Math.round(v * 100), decimalValue: v, noOfDecimals: 2 });

test('sdcAmount: number, AmountType, wrapped, negatives', () => {
  assert.equal(sdcAmount(12.5), 12.5);
  assert.equal(sdcAmount({ integerValue: 12345, decimalValue: 123.45, noOfDecimals: 2 }), 123.45);
  assert.equal(sdcAmount({ integerValue: -500, noOfDecimals: 2 }), -5);
  assert.equal(sdcAmount({ integerValue: -12345, decimalValue: -123.45, noOfDecimals: 2 }), -123.45);
  assert.equal(sdcAmount({ amount: -249, currencyCode: 'NOK' }), -249);
  assert.equal(sdcAmount({ amount: amt(-10.5), currencyCode: 'NOK' }), -10.5);
});

test('sdcAmount rejects anything else', () => {
  for (const v of [null, undefined, 'x', {}, { amount: 'x' }, { integerValue: 'a', noOfDecimals: 2 }, { integerValue: 5 }, NaN, { amount: NaN }]) {
    assert.throws(() => sdcAmount(v), /^Error: Unexpected amount from the bank\.$/);
  }
});

test('digits', () => {
  assert.equal(digits('1234.56.78901'), '12345678901');
  assert.equal(digits('12345678901'), '12345678901');
});

const list = {
  accountList: [
    { accountCombinedKey: KEY1, accountNumber: '12345678901', accountName: 'x', accountBalance: { currencyCode: 'NOK', balance: amt(1234.56) } },
    { accountCombinedKey: KEY2, accountNumber: '1234.56.00000', accountName: 'y', accountBalance: { currencyCode: 'NOK', balance: amt(1) } },
  ],
};

test('toAccounts: every listed account, config merged on digits (name, subject), keys map by digits', () => {
  const cfg = [{ number: '1234.56.78901', name: 'Brukskonto', subject: 'privat' as const }];
  const r = toAccounts(list, cfg);
  assert.deepEqual(r.accounts, [
    { number: '1234.56.78901', name: 'Brukskonto', subject: 'privat', balance: 1234.56, currency: 'NOK' },
    { number: '1234.56.00000', name: 'y', balance: 1, currency: 'NOK' },
  ]);
  assert.deepEqual([...r.keys], [['12345678901', KEY1], ['12345600000', KEY2]]);
  // ignore: left out (no key either); no config name: the bank's.
  const ig = toAccounts(list, [{ number: '1234.56.00000', ignore: true }, { number: '12345678901', subject: 'firma' }]);
  assert.deepEqual(ig.accounts, [{ number: '1234.56.78901', name: 'x', subject: 'firma', balance: 1234.56, currency: 'NOK' }]); // one spelling: NNNN.NN.NNNNN
  assert.deepEqual([...ig.keys], [['12345678901', KEY1]]);
  const dotted = toAccounts({ accountList: [{ ...list.accountList[0], accountNumber: '1234.56.78901' }] }, cfg);
  assert.equal(dotted.accounts.length, 1);
  assert.deepEqual(toAccounts({ accountList: [] }, cfg), { accounts: [], keys: new Map() });
});

test('toAccounts rejects an unexpected list', () => {
  for (const v of [null, {}, { accountList: 'x' }]) {
    assert.throws(() => toAccounts(v, []), /^Error: Unexpected account list from the bank\.$/);
  }
});

test('toAccounts skips malformed entries, lists an unconfigured one without key or balance, throws on a malformed configured one', () => {
  const cfg = [{ number: '1234.56.78901', name: 'Brukskonto', subject: 'privat' as const }];
  const ok = list.accountList[0];
  const r = toAccounts({ accountList: [null, { accountNumber: 1 }, { accountNumber: '99999999999', accountBalance: { balance: 'x' } }, {}, ok] }, cfg);
  assert.deepEqual(r.accounts.map((a) => [a.number, a.name, a.balance]), [['1234.56.78901', 'Brukskonto', 1234.56], ['9999.99.99999', '9999.99.99999', undefined]]);
  assert.deepEqual([...r.keys.keys()], ['12345678901']);
  assert.throws(() => toAccounts({ accountList: [{ accountNumber: '12345678901' }] }, cfg), /^Error: Unexpected account list from the bank\.$/);
  assert.throws(() => toAccounts({ accountList: [{ ...ok, accountBalance: { balance: 'x' } }] }, cfg), /^Error: Unexpected amount from the bank\.$/);
});

test('toTransactions maps and keeps raw', () => {
  const raw = { transactionCombinedKey: KEY1, bookingDate: '2026-11-03', transactionText: '', statementText: 'Fake Butikk', transactionAmount: { amount: -249.5, currencyCode: 'NOK' } };
  const raw2 = { transactionCombinedKey: KEY2, bookingDate: '2026-11-04', individualText: 'Fake Lønn', transactionAmount: { amount: amt(100), currencyCode: 'EUR' } };
  const raw3 = { transactionCombinedKey: 'k3', bookingDate: '2026-11-05', transactionAmount: { amount: 1 } };
  const [a, b, c] = toTransactions({ transactionList: [raw, raw2, raw3] }, '1234.56.78901');
  assert.deepEqual(a, { id: KEY1, account: '1234.56.78901', date: '2026-11-03', amount: -249.5, currency: 'NOK', text: 'Fake Butikk', raw, sourceFile: '' });
  assert.equal(b.amount, 100);
  assert.equal(b.currency, 'EUR');
  assert.equal(b.text, 'Fake Lønn');
  assert.equal(c.currency, 'NOK');
  assert.equal(c.text, '');
  assert.deepEqual(toTransactions({ transactionList: [] }, 'a'), []);
});

test('toTransactions rejects an unexpected list', () => {
  for (const v of [null, {}, { transactionList: {} }, { transactionList: [{ bookingDate: '2026-01-01' }] }, { transactionList: [{ transactionCombinedKey: 'k', transactionAmount: { amount: 1 } }] }]) {
    assert.throws(() => toTransactions(v, 'a'), /^Error: Unexpected transaction list from the bank\.$/);
  }
});

const req = (headers: Record<string, string>) => ({ url: () => 'https://api.example.test/x', method: () => 'POST', headers: () => headers, postData: () => '{"a":1}' });

test('templateFrom keeps replay headers only, lower-cased', () => {
  const t = templateFrom(req({ Authorization: 'Bearer fake', 'Ocp-Apim-Subscription-Key': 'fake-apim-key', 'EU-Device-ID': 'd', SDCGuid: 'g', Cookie: 'c=1', 'Content-Type': 'application/json', Accept: '*/*', 'X-SDC-Session-ID': 's', 'x-sdc-journey-id': 'j', 'Accept-Language': 'nb' }));
  assert.deepEqual(t, { url: 'https://api.example.test/x', method: 'POST', body: '{"a":1}', headers: { authorization: 'Bearer fake', 'ocp-apim-subscription-key': 'fake-apim-key', 'eu-device-id': 'd', 'content-type': 'application/json', accept: '*/*', 'x-sdc-session-id': 's', 'x-sdc-journey-id': 'j', 'accept-language': 'nb' } });
  assert.equal(templateFrom({ ...req({}), postData: () => null }).body, null);
});

const q = { accountCombinedKey: KEY1, from: '2026-10-01', to: '2026-10-31', scrollKey: '', perPage: 50 };

test('withTransactionQuery sets keys at any depth and keeps unknown keys', () => {
  const body = JSON.stringify({ accountCombinedKey: 'old', scrollKey: 'x', numTransPerPage: 20, includeCardDetails: true, searchArguments: { fromDate: '2000-01-01', toDate: '2000-01-02', other: 1 } });
  assert.deepEqual(JSON.parse(withTransactionQuery(body, q)), { accountCombinedKey: KEY1, scrollKey: '', numTransPerPage: 50, includeCardDetails: true, searchArguments: { fromDate: '2026-10-01', toDate: '2026-10-31', other: 1 } });
  const deep = JSON.stringify({ searchArguments: { range: { fromDate: 'a', toDate: 'b' } } });
  assert.deepEqual(JSON.parse(withTransactionQuery(deep, q)).searchArguments, { range: { fromDate: '2026-10-01', toDate: '2026-10-31' } });
});

test('withTransactionQuery adds searchArguments when none exist', () => {
  assert.deepEqual(JSON.parse(withTransactionQuery('{"applyRegExp":false}', q)), { applyRegExp: false, accountCombinedKey: KEY1, scrollKey: '', numTransPerPage: 50, searchArguments: { fromDate: '2026-10-01', toDate: '2026-10-31' } });
});

test('replayHeaders', () => {
  const t = { url: 'u', method: 'POST', body: null, headers: { authorization: 'Bearer old', accept: '*/*' } };
  const a = replayHeaders(t, 'tok');
  assert.equal(a.Authorization, 'Bearer tok');
  assert.equal(a.authorization, undefined);
  assert.equal(a.accept, '*/*');
  assert.match(a.SDCGuid, /^[0-9a-f-]{36}$/);
  assert.notEqual(replayHeaders(t, 'tok').SDCGuid, a.SDCGuid);
  assert.equal(replayHeaders(t, null).authorization, 'Bearer old');
});

test('isAuthFailure: 401 only', () => {
  assert.equal(isAuthFailure(401, { statusCode: 401 }), true);
  assert.equal(isAuthFailure(403, { code: 'EB00403' }), false);
  assert.equal(isAuthFailure(200, {}), false);
  assert.equal(isAuthFailure(500, null), false);
});

// --- eFaktura (fake data shaped like list-v2, reference §5) --------------------

const AGR1 = '00000000-0000-4000-8000-0000000000e1';
const einv = (over: Record<string, unknown> = {}) => ({
  eInvoiceId: '100001', eInvoiceCombinedKey: '00000000-0000-4000-8000-0000000000f1', agreementCombinedKey: AGR1,
  status: 'Unpaid', documentType: 'EFAKTURA',
  issuer: { name: 'Fake Strøm AS', partyType: { partyId: '999999991', partyType: 'ORG_NO' } },
  receiver: { partyId: '00000000000', partyType: 'SSN' },
  amount: { amount: 1234.5, currencyCode: 'NOK' }, minimumAmount: { amount: 0, currencyCode: 'NOK' },
  dueDate: '2026-12-20', notificationDate: '2026-12-01', kid: '0000000012345', creditAccountNumber: '12345678903',
  eFakturaReference: 'fake-ref', issuerReference: 'fake-issuer-ref',
  pdfUrl: `/api/e-invoice/view-v2?id=100001&agreementCombinedKey=${AGR1}`, permissions: ['View', 'Pay', 'Reject'],
  ...over,
});

test('toEFakturas: eInvoicesNo[] -> EFaktura, with the agreement key per invoice', () => {
  const raw = einv();
  const r = toEFakturas({ eInvoicesNo: [raw], eInvoicesSe: [{ eInvoiceId: 'se-1' }] });
  assert.deepEqual(r.eFakturas, [{
    eInvoiceId: '100001', sender: { name: 'Fake Strøm AS', orgNo: '999999991' }, amount: 1234.5, currency: 'NOK',
    dueDate: '2026-12-20', kid: '0000000012345', creditAccount: '12345678903', status: 'Unpaid', documentType: 'EFAKTURA', raw,
  }]);
  assert.deepEqual([...r.agreementKeys], [['100001', AGR1]]);
});

test('toEFakturas: the unpaid list only (Unpaid/New, any case, or no status)', () => {
  const r = toEFakturas({ eInvoicesNo: [einv({ eInvoiceId: '1', status: 'Unpaid' }), einv({ eInvoiceId: '2', status: 'Processed' }),
    einv({ eInvoiceId: '3', status: 'NEW' }), einv({ eInvoiceId: '4', status: 'Deleted' }), einv({ eInvoiceId: '5', status: undefined })] });
  assert.deepEqual(r.eFakturas.map((e) => e.eInvoiceId), ['1', '3', '5']);
});

test('toEFakturas: AmountType amounts, missing and odd fields', () => {
  const r = toEFakturas({ eInvoicesNo: [
    einv({ eInvoiceId: '2', amount: { amount: { integerValue: 99900, decimalValue: 999, noOfDecimals: 2 }, currencyCode: 'SEK' }, dueDate: '2026-12-31T00:00:00' }),
    einv({ eInvoiceId: '3', amount: undefined, issuer: { name: '  ', partyType: { partyId: '00000000000', partyType: 'SSN' } }, dueDate: '31.12.2026', kid: '', creditAccountNumber: null, status: 7, documentType: undefined }),
    einv({ eInvoiceId: '4', amount: { amount: 'x' }, issuer: undefined }),
    einv({ eInvoiceId: 5 }),
  ] });
  const [a, b, c, d] = r.eFakturas;
  assert.equal(a.amount, 999);
  assert.equal(a.currency, 'SEK');
  assert.equal(a.dueDate, '2026-12-31');
  assert.deepEqual(b.sender, { name: '', orgNo: null });
  assert.equal(b.amount, null);
  assert.equal(b.currency, 'NOK');
  assert.equal(b.dueDate, null);
  assert.equal(b.kid, null);
  assert.equal(b.creditAccount, null);
  assert.equal(b.status, null);
  assert.equal(b.documentType, null);
  assert.equal(c.amount, null);
  assert.deepEqual(c.sender, { name: '', orgNo: null });
  assert.equal(d.eInvoiceId, '5');
});

test('toEFakturas: an id or agreement key that is not plain gets no key (the job reports the id)', () => {
  const r = toEFakturas({ eInvoicesNo: [
    einv({ eInvoiceId: '../x' }), einv({ eInvoiceId: null }), einv({ eInvoiceId: '7', agreementCombinedKey: 'a&b=c' }),
    einv({ eInvoiceId: '8', agreementCombinedKey: undefined }), einv({ eInvoiceId: '9' }),
  ] });
  assert.deepEqual(r.eFakturas.map((e) => e.eInvoiceId), ['../x', '', '7', '8', '9']);
  assert.deepEqual([...r.agreementKeys], [['9', AGR1]]);
});

test('toEFakturas rejects an answer that is not a list-v2', () => {
  for (const v of [null, {}, { eInvoicesNo: {} }, { eInvoicesNo: [null] }, { eInvoicesNo: ['x'] }, []]) {
    assert.throws(() => toEFakturas(v), /^Error: Unexpected eFaktura list from the bank\.$/);
  }
  assert.deepEqual(toEFakturas({ eInvoicesNo: [] }).eFakturas, []);
});

test('viewV2Url: next to list-v2, query agreementCombinedKey + id, encoded', () => {
  const list = 'https://api-proxy-neos.sdc.eu/api/neos/ebanking-einvoice/v1/api/e-invoice/list-v2?x=1#h';
  assert.equal(viewV2Url(list, AGR1, '100001'), `https://api-proxy-neos.sdc.eu/api/neos/ebanking-einvoice/v1/api/e-invoice/view-v2?agreementCombinedKey=${AGR1}&id=100001`);
  assert.equal(new URL(viewV2Url(list, 'a&b', 'c d')).searchParams.get('agreementCombinedKey'), 'a&b');
  assert.throws(() => viewV2Url('https://api-proxy-neos.sdc.eu/api/neos/x/list', AGR1, '1'), /Unexpected eFaktura request/);
});

// --- payments ---------------------------------------------------------------------

const ACC_KEY = '00000000-0000-4000-8000-0000000000aa';
const item = (o: Partial<PaymentItem> = {}): PaymentItem => ({
  eInvoiceId: '100001', fromAccount: '1234.56.78901', amount: 1234.5, currency: 'NOK', toAccount: '98765432109',
  kid: '0000000012345', paymentDate: '2026-12-20', sender: 'Fake Kraft AS', ...o,
});

test('createV4Body: exactly the recorded body, in its order', () => {
  const b = createV4Body(item(), ACC_KEY, false);
  assert.equal(JSON.stringify(b), JSON.stringify({
    action: 'POST', accountCombinedKey: ACC_KEY, amount: 1234.5, currencyCode: 'NOK', externalReferences: { eFaktura: '100001' },
    giroData: { giroNumber: '98765432109', kid: '0000000012345' }, paymentDate: '2026-12-20', acceptDuplicate: false,
    paymentSpeedOptions: 'NORMAL', updateReceiver: false,
  }));
  assert.equal(createV4Body(item(), ACC_KEY, true).acceptDuplicate, true);
  // The account to pay to goes as digits.
  assert.equal(createV4Body(item({ toAccount: '9876.54.32109' }), ACC_KEY, false).giroData.giroNumber, '98765432109');
  assert.equal(createV4Body(item({ amount: 99 }), ACC_KEY, false).amount, 99);
});

test('createV4Body refuses anything off the rules (nothing is sent then)', () => {
  const bad: [Partial<PaymentItem>, RegExp][] = [
    [{ toAccount: '1234' }, /account to pay to/], [{ toAccount: '1234567890X' }, /account to pay to/],
    [{ kid: null }, /KID/], [{ kid: '12 34' }, /KID/], [{ kid: '' }, /KID/],
    [{ amount: 0 }, /amount/], [{ amount: -5 }, /amount/], [{ amount: 1.005 }, /amount/], [{ amount: NaN }, /amount/],
    [{ currency: 'SEK' }, /currency/], [{ paymentDate: '20.12.2026' }, /date/], [{ paymentDate: '2026-02-30' }, /date/],
    [{ eInvoiceId: '../x' }, /eFaktura id/],
  ];
  for (const [o, re] of bad) assert.throws(() => createV4Body(item(o), ACC_KEY, false), re, JSON.stringify(o));
  assert.throws(() => createV4Body(item(), 'a&b', false), /account key/);
  assert.throws(() => createV4Body(item(), '', false), /account key/);
});

test('createManualV4Body: the eFaktura body without externalReferences (KID only until a recording confirms a message field)', () => {
  const b = createManualV4Body(item({ eInvoiceId: 'm-aaaaaaaaaaaa', kid: '0000000012344' }), ACC_KEY, false);
  assert.equal(JSON.stringify(b), JSON.stringify({
    action: 'POST', accountCombinedKey: ACC_KEY, amount: 1234.5, currencyCode: 'NOK',
    giroData: { giroNumber: '98765432109', kid: '0000000012344' }, paymentDate: '2026-12-20', acceptDuplicate: false,
    paymentSpeedOptions: 'NORMAL', updateReceiver: false,
  }));
  assert.equal(createManualV4Body(item(), ACC_KEY, true).acceptDuplicate, true);
  assert.throws(() => createManualV4Body(item({ kid: null, message: 'Faktura 4711' }), ACC_KEY, false), /message.*not supported/);
  for (const o of [{ toAccount: '1234' }, { kid: '12 34' }, { amount: 0 }, { currency: 'SEK' }, { paymentDate: '2026-02-30' }] as Partial<PaymentItem>[]) {
    assert.throws(() => createManualV4Body(item(o), ACC_KEY, false), Error, JSON.stringify(o));
  }
});

test('parseCreateV4: bundleOperationsToApprove verbatim; anything else fails', () => {
  const op = { uri: 'neos:giro:00000000-0000-4000-8000-0000000000f1', agreement: '00000000-0000-4000-8000-0000000000f2', status: 'WAITING_FOR_SIGNING', permissions: ['Delete', 'Approve'], odd: { x: 1 } };
  const ops = parseCreateV4({ bundleOperationsToApprove: [op], outboxCombinedKey: 'k' });
  assert.deepEqual(ops, [op]);
  for (const v of [null, {}, { bundleOperationsToApprove: [] }, { bundleOperationsToApprove: [null] }, { bundleOperationsToApprove: ['x'] }, { bundleOperationsToApprove: {} }]) {
    assert.throws(() => parseCreateV4(v), /Unexpected answer to the payment registration/);
  }
});

test('bundleBody / parseBundle', () => {
  const ops = [{ uri: 'a' }, { uri: 'b' }];
  assert.equal(JSON.stringify(bundleBody(ops)), JSON.stringify({ operations: ops }));
  assert.deepEqual(parseBundle({ requestId: '00000000-0000-4000-8000-0000000000b1', requestIdType: 'ebankBundleV2', requiredAuthorizations: ['Sign'] }),
    { requestId: '00000000-0000-4000-8000-0000000000b1', requestIdType: 'ebankBundleV2' });
  for (const v of [null, {}, { requestId: 'x/y', requestIdType: 'ebankBundleV2' }, { requestId: 'abc', requestIdType: 'other' }, { requestId: 5, requestIdType: 'ebankBundleV2' }]) {
    assert.throws(() => parseBundle(v), /Unexpected answer to the signing bundle/);
  }
});

test('initsignBody: the recorded body; state = base64 of the recorded JSON', () => {
  const st = signingState();
  assert.equal(Buffer.from(st, 'base64').toString('utf8'), '{"receiptType":"EINVOICE","bundleVersion":"v2","dynamicData":[],"status":"WAITING_FOR_SIGNING"}');
  const b = initsignBody('00000000-0000-4000-8000-0000000000b1');
  assert.equal(JSON.stringify(b), JSON.stringify({
    requestId: '00000000-0000-4000-8000-0000000000b1', requestIdType: 'ebankBundleV2', language: 'nb', mobile: false,
    signingRedirectUrl: 'https://bank.storebrand.no/nb/netbank/signing-receipt', urlScheme: '', state: st, additionalParameters: { isAutoTest: false },
  }));
  assert.throws(() => initsignBody('a/b'), /bundle id/);
});

test('signUrlFrom: one https auth.sdc.dk/sign URL in a string field, else "not understood"', () => {
  const SIGN = 'https://auth.sdc.dk/sign?signingid=eyJmYWtlIjoxfQ%3D%3D&logid=00000000-0000-4000-8000-0000000000c1';
  for (const body of [{ url: SIGN }, { signingUrl: SIGN }, { redirectUrl: SIGN, other: 'x' }, { location: SIGN }, { data: { signUrl: SIGN } }, SIGN,
    { url: SIGN, signingUrl: SIGN }]) {
    assert.equal(signUrlFrom(body), SIGN, JSON.stringify(body));
  }
  for (const body of [null, {}, { url: 'http://auth.sdc.dk/sign?x=1' }, { url: 'https://auth.sdc.dk/other?x' }, { url: 'https://evil.test/sign' },
    { url: 'https://auth.sdc.dk.evil.test/sign' }, { url: 'https://user:pw@auth.sdc.dk/sign' }, { url: 'https://auth.sdc.dk:8443/sign' },
    { url: '/sign?signingid=1' }, { signingId: 'abc', logId: 'def' }, { url: SIGN, other: 'https://auth.sdc.dk/sign?signingid=other' }]) {
    assert.throws(() => signUrlFrom(body), /^Error: The bank's initsign answer was not understood\.$/, JSON.stringify(body));
  }
});

test('isDuplicateWarning: only 400 EB00999 / KSOP665E (top level or extensions)', () => {
  const problem = { type: 'x', title: 'EB00999: External dependency failed.', status: 400, code: 'EB00999', dependencyName: 'POST corebank/x', subCode: 'KSOP665E',
    subErrorMessage: 'KSOP665E [fake text]', extensions: { dependencyName: 'x', subCode: 'KSOP665E' } };
  assert.equal(isDuplicateWarning(400, problem), true);
  assert.equal(isDuplicateWarning(400, { code: 'EB00999', extensions: { subCode: 'KSOP665E' } }), true);
  assert.equal(isDuplicateWarning(400, { code: 'EB00999', subCode: 'KSOP000X' }), false);
  assert.equal(isDuplicateWarning(400, { code: 'EB00998', subCode: 'KSOP665E' }), false);
  assert.equal(isDuplicateWarning(500, problem), false);
  assert.equal(isDuplicateWarning(200, problem), false);
  assert.equal(isDuplicateWarning(400, null), false);
  assert.equal(isDuplicateWarning(400, 'KSOP665E'), false);
});

test('neosUrl: the NEOS path next to a template of the page', () => {
  const t = 'https://api-proxy-neos.sdc.eu/api/neos/ebanking-einvoice/v1/api/e-invoice/list-v2?x=1';
  assert.equal(neosUrl(t, '/ebanking-payments/v1/api/giro-payment/create-v4'), 'https://api-proxy-neos.sdc.eu/api/neos/ebanking-payments/v1/api/giro-payment/create-v4');
  assert.throws(() => neosUrl('https://evil.test/api/neos/ebanking-x/v1', '/ebanking-y'), /Unexpected request/);
  assert.throws(() => neosUrl('https://api-proxy-neos.sdc.eu/other', '/ebanking-y'), /Unexpected request/);
});

test('toReceiptItems: receipt-v2 items -> ReceiptItem (digits, sdcAmount, ISO date)', () => {
  const body = { items: [
    { isSuccess: true, type: 'giro', executionResult: { status: 'COMPLETED', paymentDate: '2026-12-20', from: { bankAccountNumber: { clearingNumber: '1234', accountNumber: '5678901' }, accountName: 'Fake' },
      originalAmount: { amount: { integerValue: 123450, decimalValue: 1234.5, noOfDecimals: 2 }, currencyCode: 'NOK' }, giroNumber: '9876.54.32109', kid: '0000000012345' } },
    { isSuccess: true, type: 'giro', executionResult: { status: 'COMPLETED', paymentDate: '2026-12-21T00:00:00', from: { bankAccountNumber: { clearingNumber: '1234', accountNumber: '12345678901' } },
      originalAmount: { amount: { integerValue: 9900, noOfDecimals: 2 }, currencyCode: 'NOK' }, giroNumber: '98765432109', kid: '55' } },
    { isSuccess: true, executionResult: { status: 'COMPLETED', originalAmount: { amount: { decimalValue: 5 }, currencyCode: 'SEK' }, giroNumber: '123', from: { bankAccountNumber: { accountNumber: '99' } } } },
    { isSuccess: false, type: 'giro', executionResult: { status: 'FAILED' } },
    { isSuccess: 'yes' },
  ] };
  assert.deepEqual(toReceiptItems(body), [
    { isSuccess: true, status: 'COMPLETED', toAccount: '98765432109', kid: '0000000012345', amount: 1234.5, paymentDate: '2026-12-20', fromAccount: '12345678901' },
    { isSuccess: true, status: 'COMPLETED', toAccount: '98765432109', kid: '55', amount: 99, paymentDate: '2026-12-21', fromAccount: '12345678901' },
    { isSuccess: true, status: 'COMPLETED', toAccount: null, kid: null, amount: null, paymentDate: null, fromAccount: null },
    { isSuccess: false, status: 'FAILED', toAccount: null, kid: null, amount: null, paymentDate: null, fromAccount: null },
    { isSuccess: false, status: null, toAccount: null, kid: null, amount: null, paymentDate: null, fromAccount: null },
  ]);
  for (const v of [null, {}, { items: {} }]) assert.throws(() => toReceiptItems(v), /Unexpected receipt from the bank/);
});

test('receiptDate: the Oslo calendar date; no UTC shift of a plain date', () => {
  assert.equal(receiptDate('2026-12-20'), '2026-12-20');
  assert.equal(receiptDate('2026-12-20T00:00:00'), '2026-12-20');
  assert.equal(receiptDate('2026-12-20T00:00:00.000'), '2026-12-20');
  assert.equal(receiptDate('2026-12-19T23:00:00Z'), '2026-12-20'); // Oslo midnight in UTC (winter)
  assert.equal(receiptDate('2026-06-19T22:00:00Z'), '2026-06-20'); // summer time
  assert.equal(receiptDate('2026-12-20T00:00:00+01:00'), '2026-12-20');
  assert.equal(receiptDate('2026-12-20T12:00:00Z'), '2026-12-20');
  assert.equal(receiptDate('18-12-2026'), '2026-12-18'); // receipt-v2
  assert.equal(receiptDate(' 20.12.2026 '), '2026-12-20');
  assert.equal(receiptDate('01-02-2027'), '2027-02-01'); // day first, never month first
  for (const v of ['2026-02-30', '30-02-2026', '31.04.2026', '18-12.2026', '18/12/2026', '8-12-2026', '18-12-26', '12-18-2026', 'x', '', '2026-12-20 00:00', '18-12-2026T00:00']) assert.equal(receiptDate(v), null, v);
  const real = toReceiptItems({ items: [{ isSuccess: true, executionResult: { status: 'COMPLETED', paymentDate: '18-12-2026',
    from: { bankAccountNumber: { clearingNumber: '1234', accountNumber: '12345678901' }, accountName: 'Fake brukskonto' } } }] });
  assert.equal(real[0].paymentDate, '2026-12-18');
  assert.equal(real[0].fromAccount, '12345678901'); // accountNumber's own 11 digits, the clearing number not prepended
  const items = toReceiptItems({ items: [{ isSuccess: true, executionResult: { status: 'COMPLETED', paymentDate: '2026-12-19T23:00:00Z' } }] });
  assert.equal(items[0].paymentDate, '2026-12-20');
});
