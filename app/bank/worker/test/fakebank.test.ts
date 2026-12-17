import { test } from 'node:test';
import assert from 'node:assert/strict';
import { afterSubmit, bankIdEachConnections, bankIdTextProblem, isDuplicateWarning, signingUrl, toAccounts, toEFakturas, toReceiptItems, toTransactions } from '../src/banks/fakebank.ts';
import { implementations } from '../src/registry.ts';
import { SigningNotStartedError } from '../src/payments.ts';

test('fakebank is registered', () => {
  assert.equal(typeof implementations.fakebank, 'function');
});

test('toTransactions maps the bank JSON and keeps it as raw', () => {
  const raw = { transactionId: 'fb-1001', bookingDate: '2026-11-03', amount: { value: -249, currency: 'NOK' }, description: 'Fake Dagligvare AS' };
  const [t] = toTransactions({ account: '1234.56.78901', transactions: [raw] }, '1234.56.78901');
  assert.deepEqual(t, { id: 'fb-1001', account: '1234.56.78901', date: '2026-11-03', amount: -249, currency: 'NOK', text: 'Fake Dagligvare AS', raw, sourceFile: '' });
  assert.throws(() => toTransactions({ error: 'x' }, '1234.56.78901'), /Unexpected transactions answer/);
  assert.throws(() => toTransactions({ transactions: [{ transactionId: 1 }] }, '1234.56.78901'), /Unexpected transaction/);
});

test('toAccounts: every listed account; configured ones first with config name and subject, ignored ones left out', () => {
  const rows = [
    { number: '1234.56.78901', name: 'Brukskonto', amount: '12345.67', currency: 'NOK' },
    { number: '1234.56.78902', name: 'Driftskonto', amount: 'x', currency: ' NOK ' },
    { number: '1234.56.78909', name: 'Ukjent', amount: '1.00', currency: 'NOK' },
  ];
  const got = toAccounts(rows, [
    { number: '1234.56.78901', name: 'Fake brukskonto', subject: 'privat' },
    { number: '1234.56.78902', name: 'Fake drift', subject: 'firma' },
  ]);
  assert.deepEqual(got, [
    { number: '1234.56.78901', name: 'Fake brukskonto', subject: 'privat', balance: 12345.67, currency: 'NOK' },
    { number: '1234.56.78902', name: 'Fake drift', subject: 'firma', currency: 'NOK' },
    { number: '1234.56.78909', name: 'Ukjent', balance: 1, currency: 'NOK' },
  ]);
  assert.deepEqual(toAccounts(rows, [{ number: '1234.56.78909', ignore: true }, { number: '1234.56.78902', subject: 'firma' }]).map((a) => [a.number, a.name, a.subject]), [
    ['1234.56.78902', 'Driftskonto', 'firma'],
    ['1234.56.78901', 'Brukskonto', undefined],
  ]);
});

test('afterSubmit reads the bank answer, not the page it started on', () => {
  assert.doesNotThrow(() => afterSubmit('http://fakebank.test/code', '/code', 'password'));
  assert.throws(() => afterSubmit('http://fakebank.test/password?feil=1', '/code', 'password'), /did not accept the password/);
  assert.throws(() => afterSubmit('http://fakebank.test/login', '/code', 'password'), /session ended before the password/);
  assert.doesNotThrow(() => afterSubmit('http://fakebank.test/accounts', '/accounts', 'one-time code'));
  assert.throws(() => afterSubmit('http://fakebank.test/code?feil=1', '/accounts', 'one-time code'), /did not accept the one-time code/);
});

test('toEFakturas maps the SDC-like list, keeping it as raw', () => {
  const raw = {
    eInvoiceId: 'fake-ef-1', issuer: { name: 'Fake Strøm AS', partyType: { partyId: '999999991' } }, amount: { amount: 1234.5, currencyCode: 'NOK' },
    dueDate: '2026-12-20', kid: '0000000012345', creditAccountNumber: '1234.56.78999', status: 'UNPAID', documentType: 'INVOICE', permissions: ['VIEW'],
  };
  assert.deepEqual(toEFakturas({ eInvoices: [raw] }), [{
    eInvoiceId: 'fake-ef-1', sender: { name: 'Fake Strøm AS', orgNo: '999999991' }, amount: 1234.5, currency: 'NOK', dueDate: '2026-12-20',
    kid: '0000000012345', creditAccount: '1234.56.78999', status: 'UNPAID', documentType: 'INVOICE', raw,
  }]);
  const bare = toEFakturas({ eInvoices: [{ eInvoiceId: 'x', issuer: { name: 'Fake' } }] })[0];
  assert.deepEqual({ ...bare, raw: null }, { eInvoiceId: 'x', sender: { name: 'Fake', orgNo: null }, amount: null, currency: 'NOK', dueDate: null, kid: null, creditAccount: null, status: null, documentType: null, raw: null });
  assert.throws(() => toEFakturas({}), /Unexpected eFaktura answer/);
  assert.throws(() => toEFakturas({ eInvoices: [{ issuer: {} }] }), /Unexpected eFaktura/);
});

test('toEFakturas: the unpaid list only (Unpaid/New any case, or no status); paid or processed ones are left out', () => {
  const list = ['UNPAID', 'new', 'Processed', 'Paid', undefined].map((status, i) => ({ eInvoiceId: `x${i}`, issuer: { name: 'Fake' }, status }));
  assert.deepEqual(toEFakturas({ eInvoices: list }).map((e) => e.eInvoiceId), ['x0', 'x1', 'x4']);
});

test('fakebank has the eFaktura and payments features and methods', () => {
  const sol = implementations.fakebank({ page: { route: async () => {} } as never, connection: { id: 'f', implementation: 'fakebank', accounts: [] }, fnr: () => '' });
  assert.ok(sol.features().has('eFaktura'));
  assert.equal(typeof sol.eFakturas, 'function');
  assert.equal(typeof sol.openEFaktura, 'function');
  assert.ok(sol.features().has('payments'));
  for (const m of ['registerPayments', 'openSigning', 'sign', 'cancelSigning', 'paymentReceipt'] as const) assert.equal(typeof sol[m], 'function', m);
  // Manual payments, with a KID or a message (the e2e runs the whole payManual job on it).
  assert.ok(sol.features().has('manualPayments'));
  assert.ok(sol.features().has('manualPaymentsMessage'));
  assert.equal(typeof sol.registerManualPayments, 'function');
});

test('isDuplicateWarning: only the 400 EB00999 / KSOP665E answer', () => {
  assert.equal(isDuplicateWarning(400, { code: 'EB00999', subCode: 'KSOP665E' }), true);
  assert.equal(isDuplicateWarning(400, { code: 'EB00999', extensions: { subCode: 'KSOP665E' } }), true);
  assert.equal(isDuplicateWarning(400, { code: 'EB00999', subCode: 'KSOP000X' }), false);
  assert.equal(isDuplicateWarning(500, { code: 'EB00999', subCode: 'KSOP665E' }), false);
  assert.equal(isDuplicateWarning(400, null), false);
});

test('signingUrl: only the bank\'s own /sign page', () => {
  assert.equal(signingUrl({ signingUrl: 'http://fakebank.test/sign?signingid=a&logid=b' }), 'http://fakebank.test/sign?signingid=a&logid=b');
  for (const bad of [{ signingUrl: 'http://evil.test/sign?x' }, { signingUrl: 'http://fakebank.test/other' }, { signingUrl: 'javascript:alert(1)' }, {}, null]) {
    assert.throws(() => signingUrl(bad), /signing page/);
  }
});

test('toReceiptItems: SDC-shaped receipt-v2 items', () => {
  const body = { items: [
    { isSuccess: true, type: 'giro', executionResult: { status: 'COMPLETED', paymentDate: '2026-12-20', originalAmount: { amount: { decimalValue: 1234.5 }, currencyCode: 'NOK' }, giroNumber: '1234.56.78990', kid: '0000000012345',
      from: { bankAccountNumber: { clearingNumber: '1234', accountNumber: '5678901' }, accountName: 'Fake' } } },
    { isSuccess: false, type: 'giro', executionResult: { status: 'FAILED' } },
    { isSuccess: true, type: 'giro', executionResult: { status: 'COMPLETED', giroNumber: '1234.56.78997', kid: null, advisText: 'Faktura 4711' } },
  ] };
  assert.deepEqual(toReceiptItems(body), [
    { isSuccess: true, status: 'COMPLETED', toAccount: '1234.56.78990', kid: '0000000012345', message: null, amount: 1234.5, paymentDate: '2026-12-20', fromAccount: '12345678901' },
    { isSuccess: false, status: 'FAILED', toAccount: null, kid: null, message: null, amount: null, paymentDate: null, fromAccount: null },
    { isSuccess: true, status: 'COMPLETED', toAccount: '1234.56.78997', kid: null, message: 'Faktura 4711', amount: null, paymentDate: null, fromAccount: null },
  ]);
  assert.throws(() => toReceiptItems({}), /Unexpected receipt/);
});

// A stand-in page on the signing page whose #signingText says `text`; records
// every action (check/click/fill) done on it.
function signingPageMock(text: string, url = 'http://fakebank.test/sign?signingid=a&logid=b') {
  const actions: string[] = [];
  const loc = (sel: string) => ({
    innerText: async () => (sel === '#signingText' ? text : ''),
    check: async () => { actions.push(`check ${sel}`); },
    click: async () => { actions.push(`click ${sel}`); },
    fill: async () => { actions.push(`fill ${sel}`); },
    waitFor: async () => {},
  });
  const page = { route: async () => {}, url: () => url, locator: loc, waitForURL: async () => {}, getByRole: () => loc('role') };
  return { page, actions };
}

test('fakebank sign(): the signing text changed since it was compared -> throws before ticking anything', async () => {
  const { page, actions } = signingPageMock('Fra konto: 1234.56.78901\nBeløp: 2,00 NOK');
  const sol = implementations.fakebank({ page: page as never, connection: { id: 'f', implementation: 'fakebank', accounts: [] }, fnr: () => '' });
  const sp = { text: 'Fra konto: 1234.56.78901\nBeløp: 1,00 NOK', lines: [], unknown: [] };
  await assert.rejects(sol.sign!(sp, () => {}, async () => ''), /The signing text changed before signing: nothing signed/);
  assert.deepEqual(actions, []);
  // Not on the signing page any more: nothing ticked either.
  const off = signingPageMock(sp.text, 'http://fakebank.test/accounts');
  const sol2 = implementations.fakebank({ page: off.page as never, connection: { id: 'f', implementation: 'fakebank', accounts: [] }, fnr: () => '' });
  await assert.rejects(sol2.sign!(sp, () => {}, async () => ''), (e: unknown) => e instanceof SigningNotStartedError && /Not on the signing page any more/.test(e.message));
  assert.deepEqual(off.actions, []);
});

test('fakebank sign(): on another page of the signing flow (clicked by hand) it is a plain Error, nothing touched', async () => {
  const sp = { text: 'Fra konto: 1234.56.78901', lines: [], unknown: [] };
  for (const path of ['/sign/bankid', '/sign/password', '/sign/consent', '/signing-receipt?result=ok', '/signing/startsign']) {
    const m = signingPageMock(sp.text, `http://fakebank.test${path}`);
    const sol = implementations.fakebank({ page: m.page as never, connection: { id: 'f', implementation: 'fakebank', accounts: [] }, fnr: () => '' });
    await assert.rejects(sol.sign!(sp, () => {}, async () => ''), (e: unknown) => e instanceof Error && !(e instanceof SigningNotStartedError) && /result is unknown/.test(e.message), path);
    assert.deepEqual(m.actions, [], path);
  }
});

// TEST ONLY mode (PD_BANK_FAKEBANK_BANKID_EACH, set only by test/docker-compose.test.yml):
// one fake BankID per manual payment, feature bankIdPerPayment.
test('bankIdEachConnections: the listed connection ids only', () => {
  assert.deepEqual([...bankIdEachConnections(undefined)], []);
  assert.deepEqual([...bankIdEachConnections('')], []);
  assert.deepEqual([...bankIdEachConnections(' fakebank2 , x ')].sort(), ['fakebank2', 'x']);
});

test('fakebank: bankIdPerPayment, readApproval and approveManual only for a connection in PD_BANK_FAKEBANK_BANKID_EACH', () => {
  const make = (id: string) => implementations.fakebank({ page: { route: async () => {} } as never, connection: { id, implementation: 'fakebank', accounts: [] }, fnr: () => '' });
  const before = process.env.PD_BANK_FAKEBANK_BANKID_EACH;
  try {
    delete process.env.PD_BANK_FAKEBANK_BANKID_EACH;
    let sol = make('fakebank2');
    assert.equal(sol.features().has('bankIdPerPayment'), false);
    assert.equal(sol.readApproval, undefined);
    assert.equal(sol.approveManual, undefined);
    process.env.PD_BANK_FAKEBANK_BANKID_EACH = 'fakebank2';
    sol = make('fakebank2');
    assert.equal(sol.features().has('bankIdPerPayment'), true);
    assert.equal(typeof sol.readApproval, 'function');
    assert.equal(typeof sol.approveManual, 'function');
    // eFaktura payments keep the bundle flow (no approveEFaktura).
    assert.equal(sol.approveEFaktura, undefined);
    assert.equal(make('fakebank').features().has('bankIdPerPayment'), false);
  } finally {
    if (before === undefined) delete process.env.PD_BANK_FAKEBANK_BANKID_EACH;
    else process.env.PD_BANK_FAKEBANK_BANKID_EACH = before;
  }
});

test('bankIdTextProblem: what BankID will show must be exactly the account to pay to and the amount', () => {
  const item = { eInvoiceId: 'm-aaaaaaaaaaaa', fromAccount: '1234.56.78903', amount: 1100, currency: 'NOK', toAccount: '12345678997', kid: '0000000012344', paymentDate: '2027-01-22', sender: 'Fake AS' };
  assert.equal(bankIdTextProblem('Bekreft betaling til 1234 56 78997 (Fake Bank) på 1 100,00 NOK', item), null);
  assert.equal(bankIdTextProblem('Bekreft betaling til 1234 56 78997 (Fake Bank) på 75,50 NOK', { ...item, amount: 75.5 }), null);
  assert.match(bankIdTextProblem('Bekreft betaling til 1234 56 78997 (Fake Bank) på 1 101,00 NOK', item)!, /another amount/);
  assert.match(bankIdTextProblem('Bekreft betaling til 1234 56 78998 (Fake Bank) på 1 100,00 NOK', item)!, /another account/);
  for (const bad of ['', 'Bekreft betaling til 1234 56 78997 på 1 100,00 NOK', 'Bekreft betaling til 1234 56 78997 (Fake Bank) på 1 100,00 NOK og 5 kr', null, 42]) {
    assert.match(bankIdTextProblem(bad, item)!, /unknown text/, String(bad));
  }
});
