// Pure rules of the pay job (payments.ts): amounts, accounts, dates, the
// payment date, the batch rules, the signing text and its comparison, the
// receipt. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  accountDigits, accountCheckOk, buildBatch, buildManualBatch, compareSigning, kidCheckOk, isCompleted, kidDigits, matchReceipt, receiptOutcome, unresolvedMarker, osloToday, parseDateText, parseNokText,
  parseSigningText, allPayAccounts, listingMismatch, payFromAccount, paymentDate, toOre,
} from '../src/payments.ts';
import type { PayAccount, PayCandidate } from '../src/payments.ts';
import type { Connection } from '../src/config.ts';
import type { PaymentItem, ReceiptItem, SigningLine } from '../src/types.ts';

test('toOre: NOK numbers to whole øre; anything else null', () => {
  assert.equal(toOre(1234.5), 123450);
  assert.equal(toOre(0.1 + 0.2), 30);
  assert.equal(toOre(1234.56), 123456);
  assert.equal(toOre(19.99), 1999);
  assert.equal(toOre(100), 10000);
  assert.equal(toOre(1.005), null); // not a whole øre
  for (const bad of [NaN, Infinity, '12' as unknown as number, null as unknown as number]) assert.equal(toOre(bad), null);
});

test('parseNokText: Norwegian amount texts to øre', () => {
  const ok: [string, number][] = [
    ['1 234,56', 123456], ['1.234,56', 123456], ['1234,56 kr', 123456], ['1234,56 NOK', 123456], ['kr 1 234,56', 123456],
    ['1 234,56', 123456], ['1 234,56', 123456], ['1 234,56', 123456], ['  12,5 NOK ', 1250], ['899', 89900],
    ['1 234', 123400], ['1.234.567,00', 123456700], ['0,01', 1], ['NOK 99,00', 9900], ['2 400,00 nok', 240000], ['1234,50kr', 123450],
  ];
  for (const [t, want] of ok) assert.equal(parseNokText(t), want, t);
  const bad = ['', 'abc', '12.50', '1234.56', '1,234.56', '1 23,00', '12,345', '-100,00', '1 234,56 EUR', 'EUR 5', '1 234.567,00',
    '1.234 567,00', '1234,56 kr kr', '12,3,4', '∞', '1e3', '0x10', '١٢٣'];
  for (const t of bad) assert.equal(parseNokText(t), null, t);
});

test('accountDigits: 11 digits with spaces or dots; anything else null', () => {
  assert.equal(accountDigits('1234.56.78901'), '12345678901');
  assert.equal(accountDigits('1234 56 78901'), '12345678901');
  assert.equal(accountDigits('12345678901'), '12345678901');
  assert.equal(accountDigits(' 1234.56.78901 '), '12345678901');
  for (const bad of ['', '1234.56.7890', '1234.56.789012', '1234-56-78901', '1234.56.7890x', 'NO12 3456 7890 1', null, 12345678901]) {
    assert.equal(accountDigits(bad as string), null, String(bad));
  }
});

test('parseDateText: DD.MM.YYYY or YYYY-MM-DD to ISO, real dates only', () => {
  assert.equal(parseDateText('20.12.2026'), '2026-12-20');
  assert.equal(parseDateText('2026-12-20'), '2026-12-20');
  assert.equal(parseDateText(' 01.02.2027 '), '2027-02-01');
  for (const bad of ['', '2026-02-30', '31.04.2026', '1.2.2027', '2026/12/20', '20.12.26', '20-12-2026', 'i dag']) assert.equal(parseDateText(bad), null, bad);
});

test('kidDigits: digits (spaces dropped); anything else null', () => {
  assert.equal(kidDigits('0000000012345'), '0000000012345');
  assert.equal(kidDigits('0000 0000 12345'), '0000000012345');
  for (const bad of ['', 'abc', '12345-', '12 34x', null]) assert.equal(kidDigits(bad as string), null, String(bad));
});

test('osloToday: the date in Oslo, not UTC', () => {
  assert.equal(osloToday(new Date('2026-12-07T12:00:00Z')), '2026-12-07');
  assert.equal(osloToday(new Date('2026-12-07T23:30:00Z')), '2026-12-08'); // 00:30 in Oslo (CET)
  assert.equal(osloToday(new Date('2026-06-30T22:30:00Z')), '2026-07-01'); // 00:30 in Oslo (CEST)
  assert.equal(osloToday(new Date('2026-06-30T21:30:00Z')), '2026-06-30');
});

test('paymentDate: the due date; today when due today or overdue (no weekend logic)', () => {
  assert.equal(paymentDate('2026-12-20', '2026-12-07'), '2026-12-20');
  assert.equal(paymentDate('2026-12-07', '2026-12-07'), '2026-12-07');
  assert.equal(paymentDate('2026-12-01', '2026-12-07'), '2026-12-07');
  assert.equal(paymentDate('2026-12-12', '2026-12-07'), '2026-12-12'); // a Saturday: the bank handles it
});

// --- batch ----------------------------------------------------------------

const ACCOUNTS: PayAccount[] = [
  { connection: 'fakebank', number: '1234.56.78901', name: 'Fake brukskonto', subject: 'privat' },
  { connection: 'fakebank', number: '1234.56.78903', name: 'Fake regninger', subject: 'privat', paysEfaktura: true },
  { connection: 'fakebank', number: '1234.56.78902', name: 'Fake drift', subject: 'firma' },
];
const CONN = 'fakebank';
const LIMITS = { maxPaymentNok: 50_000, maxBatchNok: 100_000 };
const TODAY = '2026-12-07';
function meta(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    connection: 'fakebank', eInvoiceId: id, sender: { name: `Fake ${id} AS`, orgNo: '999999991' }, amount: 1234.5, currency: 'NOK',
    dueDate: '2026-12-20', kid: '0000000012345', creditAccount: '1234.56.78990', status: 'UNPAID', documentType: 'INVOICE',
    source: { host: 'fakebank.test', kind: 'pdf' }, savedAt: '2026-12-01T10:00:00Z', subject: 'privat', subjectBy: 'picked', ...over,
  };
}
const cand = (id: string, over: Record<string, unknown> = {}, extra: Partial<PayCandidate> = {}): PayCandidate =>
  ({ eInvoiceId: id, meta: meta(id, over), hasDocument: true, ...extra });

test('payFromAccount: the subject\'s account; several -> paysEfaktura, else the first (same as PHP)', () => {
  assert.equal(payFromAccount(ACCOUNTS, 'privat').account?.number, '1234.56.78903');
  assert.equal(payFromAccount(ACCOUNTS, 'firma').account?.number, '1234.56.78902');
  assert.equal(payFromAccount(ACCOUNTS.slice(0, 1).concat(ACCOUNTS[2]), 'privat').account?.number, '1234.56.78901');
  assert.equal(payFromAccount(ACCOUNTS, 'firma2').account, null);
  assert.equal(payFromAccount(ACCOUNTS, null).account, null);
  assert.equal(payFromAccount(ACCOUNTS, 'other').account, null);
});

// Two banks: a (privat only), b (two firma accounts, one flagged).
const CONNS: Connection[] = [
  { id: 'a', implementation: 'fakebank', accounts: [{ number: '1111.11.11111', name: 'Fake a privat', subject: 'privat' }] },
  { id: 'b', implementation: 'fakebank', accounts: [
    { number: '2222.22.22222', name: 'Fake b drift', subject: 'firma', paysEfaktura: true },
    { number: '3333.33.33333', name: 'Fake b sparing', subject: 'firma' },
  ] },
];

test('allPayAccounts: every connection\'s accounts with their connection, config order', () => {
  assert.deepEqual(allPayAccounts(CONNS).map((a) => [a.connection, a.number]), [['a', '1111.11.11111'], ['b', '2222.22.22222'], ['b', '3333.33.33333']]);
  assert.deepEqual(allPayAccounts([]), []);
});

test('payFromAccount: across connections, the one paysEfaktura wins', () => {
  const r = payFromAccount(allPayAccounts(CONNS), 'firma');
  assert.equal(r.problem, null);
  assert.deepEqual([r.account?.connection, r.account?.number], ['b', '2222.22.22222']);
  // The flagged one in a later bank still wins over the first unflagged one.
  const swapped = payFromAccount(allPayAccounts([{ ...CONNS[1], id: 'a', accounts: [CONNS[1].accounts[1]] }, { ...CONNS[1], id: 'b', accounts: [CONNS[1].accounts[0]] }]), 'firma');
  assert.deepEqual([swapped.account?.connection, swapped.account?.number, swapped.problem], ['b', '2222.22.22222', null]);
});

test('payFromAccount: two flagged for one subject -> problem, chosen still works', () => {
  const two: Connection[] = [
    { id: 'a', implementation: 'fakebank', accounts: [{ number: '1111.11.11112', name: 'Fake a drift', subject: 'firma', paysEfaktura: true }] },
    CONNS[1],
  ];
  const accounts = allPayAccounts(two);
  assert.deepEqual(payFromAccount(accounts, 'firma'), { account: null, problem: '2 accounts pay firma eFakturas (paysEfaktura): fix the bank config' });
  const chosen = payFromAccount(accounts, 'firma', { connection: 'a', number: '1111.11.11112' });
  assert.equal(chosen.problem, null);
  assert.deepEqual([chosen.account?.connection, chosen.account?.number], ['a', '1111.11.11112']);
  // Chosen also overrides a single flagged one (and an unflagged account can be chosen).
  const c2 = payFromAccount(allPayAccounts(CONNS), 'firma', { connection: 'b', number: '3333.33.33333' });
  assert.deepEqual([c2.account?.connection, c2.account?.number, c2.problem], ['b', '3333.33.33333', null]);
  // null = no choice (back to the default).
  assert.equal(payFromAccount(allPayAccounts(CONNS), 'firma', null).account?.number, '2222.22.22222');
});

test('payFromAccount: chosen account gone or of another subject -> problem, no fallback', () => {
  const accounts = allPayAccounts(CONNS);
  for (const chosen of [
    { connection: 'b', number: '9999.99.99999' },      // removed from the config
    { connection: 'a', number: '1111.11.11111' },      // privat, not firma
    { connection: 'a', number: '2222.22.22222' },      // the number, but in another bank
    { connection: 'c', number: '2222.22.22222' },      // a bank that is gone
    'b', 7, { connection: 'b' },                       // not a choice at all
  ]) {
    const r = payFromAccount(accounts, 'firma', chosen);
    assert.equal(r.account, null, JSON.stringify(chosen));
    assert.equal(r.problem, 'The chosen account is no longer set up for firma: choose again', JSON.stringify(chosen));
    assert.ok(r.problem!.startsWith('The chosen account is no longer set up for firma'));
  }
});

test('payFromAccount: none flagged -> first in config order; none -> No account for firma2 in any bank', () => {
  const plain: Connection[] = [
    { id: 'a', implementation: 'fakebank', accounts: [{ number: '1111.11.11111', name: 'Fake a privat', subject: 'privat' }] },
    { id: 'b', implementation: 'fakebank', accounts: [{ number: '2222.22.22223', name: 'Fake b privat', subject: 'privat' }] },
  ];
  const r = payFromAccount(allPayAccounts(plain), 'privat');
  assert.deepEqual([r.account?.connection, r.account?.number, r.problem], ['a', '1111.11.11111', null]);
  assert.deepEqual(payFromAccount(allPayAccounts(plain), 'firma2'), { account: null, problem: 'No account for firma2 in any bank' });
  assert.deepEqual(payFromAccount([], 'privat'), { account: null, problem: 'No account for privat in any bank' });
});

test('listingMismatch: kid and accounts compared as digits, amount in øre, status ignored', () => {
  const entry = (over: Record<string, unknown> = {}) => ({ seenAt: '2026-12-01T10:00:00Z', status: 'Unpaid', sender: { name: 'Fake AS', orgNo: '999999991' },
    amount: 100, currency: 'NOK', dueDate: '2026-12-20', kid: '0000000012345', creditAccount: '1234.56.78990', documentType: 'INVOICE', ...over });
  // No banks, one bank, or a non-object: nothing to compare.
  assert.deepEqual(listingMismatch({}), []);
  assert.deepEqual(listingMismatch({ banks: null }), []);
  assert.deepEqual(listingMismatch({ banks: [] }), []);
  assert.deepEqual(listingMismatch({ banks: { a: entry() } }), []);
  // Same values in other spellings; status, sender and documentType differ: not a mismatch.
  assert.deepEqual(listingMismatch({ banks: { a: entry(), b: entry({ amount: 100.0, kid: '0000 0000 12345', creditAccount: '12345678990', status: 'Processed',
    sender: { name: 'FAKE AS', orgNo: null }, documentType: 'CREDIT', seenAt: 'x', changedAt: 'y' }) } }), []);
  // Each compared field, in this order.
  assert.deepEqual(listingMismatch({ banks: { a: entry(), b: entry({ amount: 100.01 }) } }), ['amount']);
  assert.deepEqual(listingMismatch({ banks: { a: entry(), b: entry({ currency: 'SEK' }) } }), ['currency']);
  assert.deepEqual(listingMismatch({ banks: { a: entry(), b: entry({ dueDate: '2026-12-21' }) } }), ['dueDate']);
  assert.deepEqual(listingMismatch({ banks: { a: entry(), b: entry({ kid: '0000000012346' }) } }), ['kid']);
  assert.deepEqual(listingMismatch({ banks: { a: entry(), b: entry({ creditAccount: '1234.56.78991' }) } }), ['creditAccount']);
  assert.deepEqual(listingMismatch({ banks: { a: entry(), b: entry(), c: entry({ amount: 120, kid: null }) } }), ['amount', 'kid']);
  // Missing or unreadable values differ from real ones (and a broken entry from a good one).
  assert.deepEqual(listingMismatch({ banks: { a: entry(), b: entry({ kid: null }) } }), ['kid']);
  assert.deepEqual(listingMismatch({ banks: { a: entry(), b: entry({ amount: '100' }) } }), ['amount']);
  assert.deepEqual(listingMismatch({ banks: { a: entry({ kid: 'abc' }), b: entry({ kid: 'xyz' }) } }), ['kid']);
  assert.deepEqual(listingMismatch({ banks: { a: entry(), b: 'x' } }), ['amount', 'currency', 'dueDate', 'kid', 'creditAccount']);
});

test('buildBatch: payment items from the metadata; payment date rule; in the order asked', () => {
  const b = buildBatch(['a1', 'b2'], [cand('b2', { dueDate: '2026-12-01', subject: 'firma', amount: 99 }), cand('a1')], ACCOUNTS, CONN, LIMITS, TODAY);
  assert.deepEqual(b.errors, []);
  assert.deepEqual(b.items, [
    { eInvoiceId: 'a1', fromAccount: '1234.56.78903', amount: 1234.5, currency: 'NOK', toAccount: '12345678990', kid: '0000000012345', paymentDate: '2026-12-20', sender: 'Fake a1 AS' },
    { eInvoiceId: 'b2', fromAccount: '1234.56.78902', amount: 99, currency: 'NOK', toAccount: '12345678990', kid: '0000000012345', paymentDate: '2026-12-07', sender: 'Fake b2 AS' },
  ]);
  assert.deepEqual(b.dueDates, ['2026-12-20', '2026-12-01']);
  assert.equal(b.sumOre, 123450 + 9900);
});

test('buildBatch: each rule refuses the whole batch, naming the invoice', () => {
  const one = (c: PayCandidate, accounts = ACCOUNTS, limits = LIMITS) => buildBatch([c.eInvoiceId], [c], accounts, CONN, limits, TODAY);
  const cases: [PayCandidate, RegExp][] = [
    [cand('x', { subject: null }), /x: not filed/],
    [cand('x', { subject: 'firma2' }), /x: No account for firma2 in any bank/],
    [cand('x', { paidBy: 'personal-dashboard' }), /x: already paid/],
    [cand('x', {}, { hasDocument: false }), /x: no saved document/],
    // An earlier signing whose outcome is unknown: never paid again until resolved.
    [cand('x', { payment: { state: 'signing', bundleId: 'b', startedAt: '2026-12-06T10:00:00.000Z' } }),
      /x: A payment of this invoice was started 2026-12-06T10:00:00.000Z and its result is unknown: check the bank \(outgoing payments\) before paying again/],
    [cand('x', { payment: { bundleId: 'b' } }), /x: A payment of this invoice was started \(time unknown\) and its result is unknown/],
    [cand('x', { payment: { state: 'weird', bundleId: 'b' } }), /result is unknown/],
    [cand('x', { payment: 'x' }), /result is unknown/],
    [cand('x', { amount: 0 }), /x: bad amount/],
    [cand('x', { amount: -5 }), /x: bad amount/],
    [cand('x', { amount: null }), /x: bad amount/],
    [cand('x', { amount: 10.005 }), /x: bad amount/],
    [cand('x', { currency: 'EUR' }), /x: not in NOK/],
    [cand('x', { dueDate: null }), /x: no due date/],
    [cand('x', { dueDate: '2026-13-01' }), /x: no due date/],
    [cand('x', { kid: null }), /x: no KID/],
    [cand('x', { kid: '12a' }), /x: bad KID/],
    [cand('x', { creditAccount: null }), /x: bad account to pay to/],
    [cand('x', { creditAccount: '1234.56.7899' }), /x: bad account to pay to/],
    [cand('x', { amount: 50_000.01 }), /x: 50 000,01 kr is over the limit of 50 000 kr per payment/],
    [cand('x', { eInvoiceId: 'y' }), /x: no filed invoice/],
    [{ eInvoiceId: 'x', meta: null, hasDocument: false }, /x: no filed invoice/],
    [{ eInvoiceId: 'x', meta: null, hasDocument: false, problem: 'also in the inbox' }, /x: also in the inbox/],
  ];
  for (const [c, re] of cases) {
    const b = one(c);
    assert.equal(b.items.length, 0, String(re));
    assert.match(b.errors.join('; '), re);
  }
  assert.match(one(cand('x'), [ACCOUNTS[2]]).errors.join(), /x: No account for privat in any bank/);
  assert.match(one(cand('x'), [{ connection: 'fakebank', number: '1234.56.7890', name: 'Fake kort', subject: 'privat' }]).errors.join(), /x: bad account to pay from \(Fake kort in the config\)/);
  // A failed or cleared earlier attempt: payable again.
  for (const state of ['failed', 'cleared']) assert.deepEqual(one(cand('x', { payment: { state, bundleId: 'b' } })).errors, [], state);
  assert.deepEqual(one(cand('x', { amount: 50_000 })).errors, []);
  assert.deepEqual(buildBatch(['x'], [cand('x', { amount: 700 })], ACCOUNTS, CONN, { maxPaymentNok: 500, maxBatchNok: 1000 }, TODAY).errors,
    ['x: 700 kr is over the limit of 500 kr per payment']);
});

test('buildBatch: 1-20 invoices, no repeats, the batch sum limit', () => {
  assert.match(buildBatch([], [], ACCOUNTS, CONN, LIMITS, TODAY).errors.join(), /1 to 20 invoices/);
  const ids = Array.from({ length: 21 }, (_, i) => `i${i}`);
  assert.match(buildBatch(ids, ids.map((id) => cand(id, { amount: 1 })), ACCOUNTS, CONN, LIMITS, TODAY).errors.join(), /1 to 20 invoices/);
  const twenty = ids.slice(0, 20);
  assert.deepEqual(buildBatch(twenty, twenty.map((id) => cand(id, { amount: 1 })), ACCOUNTS, CONN, LIMITS, TODAY).errors, []);
  assert.match(buildBatch(['a', 'a'], [cand('a')], ACCOUNTS, CONN, LIMITS, TODAY).errors.join(), /a: asked for twice/);
  const big = ['a', 'b', 'c'].map((id) => cand(id, { amount: 40_000 }));
  const b = buildBatch(['a', 'b', 'c'], big, ACCOUNTS, CONN, LIMITS, TODAY);
  assert.deepEqual(b.items, []);
  assert.deepEqual(b.errors, ['The sum 120 000 kr is over the limit of 100 000 kr per batch']);
  assert.deepEqual(buildBatch(['a', 'b'], big, ACCOUNTS, CONN, LIMITS, TODAY).errors, []);
});

test('buildBatch: invoice paying from another connection is refused', () => {
  const accounts = allPayAccounts(CONNS);
  const x = cand('x', { connection: 'a', subject: 'firma' });
  assert.deepEqual(buildBatch(['x'], [x], accounts, 'a', LIMITS, TODAY).errors, ['x: pays from b, not a']);
  // On its own bank it pays, from that bank's account.
  const b = buildBatch(['x'], [x], accounts, 'b', LIMITS, TODAY);
  assert.deepEqual(b.errors, []);
  assert.equal(b.items[0].fromAccount, '2222.22.22222');
  // The owner's choice decides the bank.
  const chosen = cand('x', { connection: 'a', subject: 'firma', payFromAccount: { connection: 'b', number: '3333.33.33333' } });
  assert.equal(buildBatch(['x'], [chosen], accounts, 'b', LIMITS, TODAY).items[0].fromAccount, '3333.33.33333');
  // A choice that is gone, or two flagged accounts: refused, never another account.
  const gone = cand('x', { subject: 'firma', payFromAccount: { connection: 'b', number: '9999.99.99999' } });
  assert.deepEqual(buildBatch(['x'], [gone], accounts, 'b', LIMITS, TODAY).errors, ['x: The chosen account is no longer set up for firma: choose again']);
  const twoFlagged = allPayAccounts([CONNS[0], { ...CONNS[1], accounts: CONNS[1].accounts.map((a) => ({ ...a, paysEfaktura: true })) }]);
  assert.deepEqual(buildBatch(['x'], [cand('x', { subject: 'firma' })], twoFlagged, 'b', LIMITS, TODAY).errors,
    ['x: 2 accounts pay firma eFakturas (paysEfaktura): fix the bank config']);
});

test('listingMismatch: a legacy invoice (banks lacks the saving bank) compares the top level as that bank', () => {
  const top = { connection: 'a', amount: 100, currency: 'NOK', dueDate: '2026-12-20', kid: '0000000012345', creditAccount: '1234.56.78990' };
  const b = { status: 'Unpaid', amount: 100, currency: 'NOK', dueDate: '2026-12-20', kid: '0000 0000 12345', creditAccount: '12345678990' };
  assert.deepEqual(listingMismatch({ ...top, banks: { b } }), []);
  assert.deepEqual(listingMismatch({ ...top, banks: { b: { ...b, amount: 120 } } }), ['amount']);
  assert.deepEqual(listingMismatch({ ...top, banks: { b: { ...b, kid: '0000000012346', creditAccount: '1234.56.78991' } } }), ['kid', 'creditAccount']);
  // Only the saving bank listed it: one bank, nothing to compare.
  assert.deepEqual(listingMismatch({ ...top, banks: {} }), []);
  // The saving bank's own entry wins over the top level when present.
  assert.deepEqual(listingMismatch({ ...top, amount: 999, banks: { a: { ...b }, b } }), []);
});

test('buildBatch: legacy invoice listed by another bank with a different amount -> refused', () => {
  const b = { amount: 120, currency: 'NOK', dueDate: '2026-12-20', kid: '0000000012345', creditAccount: '1234.56.78990' };
  const x = cand('x', { amount: 100, banks: { otherbank: b } });
  const r = buildBatch(['x'], [x], ACCOUNTS, CONN, LIMITS, TODAY);
  assert.deepEqual(r.items, []);
  assert.deepEqual(r.errors, ['x: The banks disagree on amount: check the invoice in each bank']);
  // Same values: pays.
  assert.deepEqual(buildBatch(['x'], [cand('x', { amount: 100, banks: { otherbank: { ...b, amount: 100 } } })], ACCOUNTS, CONN, LIMITS, TODAY).errors, []);
});

test('buildBatch: banks disagree on amount -> refused, field named', () => {
  const banks = { a: { amount: 100, currency: 'NOK', dueDate: '2026-12-20', kid: '0000000012345', creditAccount: '1234.56.78990' },
    b: { amount: 120, currency: 'NOK', dueDate: '2026-12-20', kid: '0000000012345', creditAccount: '1234.56.78990' } };
  const b = buildBatch(['x'], [cand('x', { amount: 100, banks })], ACCOUNTS, CONN, LIMITS, TODAY);
  assert.deepEqual(b.items, []);
  assert.match(b.errors.join(), /banks disagree on amount/);
  assert.deepEqual(b.errors, ['x: The banks disagree on amount: check the invoice in each bank']);
  // Agreeing banks pay.
  assert.deepEqual(buildBatch(['x'], [cand('x', { amount: 100, banks: { a: banks.a, b: { ...banks.a, amount: 100.0 } } })], ACCOUNTS, CONN, LIMITS, TODAY).errors, []);
});

// --- signing text -----------------------------------------------------------

const block = (o: Partial<Record<string, string>> = {}) => [
  'Godkjenne betaling', '------------------',
  `Fra konto: ${o.from ?? '1234.56.78903'}`, `Dato: ${o.date ?? '20.12.2026'}`, `Beløp: ${o.amount ?? '1 234,50 NOK'}`,
  `Til konto: ${o.to ?? '1234.56.78990'}`, `KID: ${o.kid ?? '0000000012345'}`, `Egen tekst: ${o.own ?? 'Fake a1 AS'}`, `Betalingstype: ${o.type ?? 'Standard betaling'}`,
].join('\n');
const item = (over: Partial<PaymentItem> = {}): PaymentItem => ({
  eInvoiceId: 'a1', fromAccount: '1234.56.78903', amount: 1234.5, currency: 'NOK', toAccount: '1234.56.78990', kid: '0000000012345',
  paymentDate: '2026-12-20', sender: 'Fake a1 AS', ...over,
});

test('parseSigningText: one block per payment, values as written', () => {
  const p = parseSigningText(block());
  assert.deepEqual(p.unknown, []);
  assert.deepEqual(p.lines, [{ fromAccount: '1234.56.78903', date: '20.12.2026', amount: '1 234,50 NOK', toAccount: '1234.56.78990', kid: '0000000012345', ownText: 'Fake a1 AS', paymentType: 'Standard betaling', extra: [] }]);
  const two = parseSigningText(`${block()}\n\n${block({ amount: '99,00 NOK', to: '1234.56.78991' })}\r\n`);
  assert.equal(two.lines.length, 2);
  assert.equal(two.lines[1].amount, '99,00 NOK');
  assert.deepEqual(two.unknown, []);
  // Without headings between blocks, a new "Fra konto:" starts the next block.
  const bare = parseSigningText(block().split('\n').slice(2).join('\n') + '\n' + block().split('\n').slice(2).join('\n'));
  assert.equal(bare.lines.length, 2);
});

test('parseSigningText: fees, repeated labels and text outside the blocks are kept as extra/unknown', () => {
  const fee = parseSigningText(`${block()}\nGebyr: 5,00 NOK`);
  assert.deepEqual(fee.lines[0].extra, ['Gebyr: 5,00 NOK']);
  const twice = parseSigningText(`${block()}\nBeløp: 1,00 NOK`);
  assert.deepEqual(twice.lines[0].extra, ['Beløp: 1,00 NOK']);
  const before = parseSigningText(`Noe annet\n${block()}`);
  assert.deepEqual(before.unknown, ['Noe annet']);
  const missing = parseSigningText(block().replace(/KID: .*\n/, ''));
  assert.equal(missing.lines[0].kid, '');
  assert.deepEqual(parseSigningText('').lines, []);
});

const lines = (text: string): SigningLine[] => parseSigningText(text).lines;

test('compareSigning: an exact match; formats of the bank normalised', () => {
  const c = compareSigning([item()], lines(block()));
  assert.equal(c.ok, true);
  assert.deepEqual(c.matches, [true]);
  assert.deepEqual(c.problems, []);
  const fmt = compareSigning([item()], lines(block({ from: '12345678903', date: '2026-12-20', amount: '1.234,50 kr', to: '1234 56 78990', kid: '0000 0000 12345' })));
  assert.equal(fmt.ok, true);
  // Two payments, the bank's order differs from ours.
  const b = item({ eInvoiceId: 'b2', amount: 99, toAccount: '1234.56.78991', kid: '0000000067890', paymentDate: '2026-12-07' });
  const two = compareSigning([item(), b], lines(`${block({ amount: '99,00 NOK', to: '1234.56.78991', kid: '0000000067890', date: '07.12.2026' })}\n${block()}`));
  assert.equal(two.ok, true);
  assert.deepEqual(two.matches, [true, true]);
});

test('compareSigning: every field must match exactly; the field is named', () => {
  const cases: [Partial<Record<string, string>>, string][] = [
    [{ from: '1234.56.78901' }, 'from account'],
    [{ date: '21.12.2026' }, 'date'],
    [{ amount: '1 234,51 NOK' }, 'amount'],
    [{ amount: '1 234,50 EUR' }, 'amount'],
    [{ amount: '12.345,0 NOK' }, 'amount'],
    [{ to: '1234.56.78991' }, 'to account'],
    [{ kid: '0000000012346' }, 'KID'],
    [{ kid: '' }, 'KID'],
    [{ date: '' }, 'date'],
    [{ amount: 'ca. 1234' }, 'amount'],
  ];
  for (const [o, field] of cases) {
    const c = compareSigning([item()], lines(block(o)));
    assert.equal(c.ok, false, field);
    assert.deepEqual(c.matches, [false], field);
    assert.match(c.problems.join('; '), new RegExp(`a1: ${field}`), `${field}: ${c.problems.join('; ')}`);
  }
});

test('compareSigning: extra, missing or doubled lines, fees and unknown text never match', () => {
  assert.equal(compareSigning([item()], lines(`${block()}\n${block()}`)).ok, false);
  assert.equal(compareSigning([item(), item({ eInvoiceId: 'b2' })], lines(block())).ok, false);
  // Two identical payments need two identical lines (one line cannot serve both).
  const twins = compareSigning([item(), item({ eInvoiceId: 'b2' })], lines(`${block()}\n${block()}`));
  assert.equal(twins.ok, true);
  const extra = compareSigning([item()], lines(`${block()}\n${block({ amount: '1,00 NOK' })}`));
  assert.equal(extra.ok, false);
  assert.match(extra.problems.join(), /extra payment in the signing text/);
  const fee = compareSigning([item()], parseSigningText(`${block()}\nGebyr: 5,00 NOK`).lines);
  assert.equal(fee.ok, false);
  assert.match(fee.problems.join(), /Gebyr/);
  const unknown = parseSigningText(`Overføring til utlandet\n${block()}`);
  const u = compareSigning([item()], unknown.lines, unknown.unknown);
  assert.equal(u.ok, false);
  assert.match(u.problems.join(), /unexpected text/);
  assert.equal(compareSigning([item()], []).ok, false);
  assert.equal(compareSigning([], []).ok, false);
});

test('compareSigning: bad expected values never match (no "close enough")', () => {
  assert.equal(compareSigning([item({ amount: 1234.505 })], lines(block())).ok, false);
  assert.equal(compareSigning([item({ kid: null })], lines(block({ kid: '' }))).ok, false);
  assert.equal(compareSigning([item({ toAccount: 'x' })], lines(block())).ok, false);
  assert.equal(compareSigning([item({ currency: 'EUR' })], lines(block({ amount: '1 234,50 EUR' }))).ok, false);
});

test('compareSigning: a payment with a message instead of a KID', () => {
  const m = item({ kid: null, message: 'Faktura 4711' });
  assert.equal(compareSigning([m], lines(block({ kid: '' }))).ok, false); // the message is not in the text we know
});

// --- receipt ----------------------------------------------------------------

const rc = (over: Partial<ReceiptItem> = {}): ReceiptItem => ({
  isSuccess: true, status: 'COMPLETED', toAccount: '1234.56.78990', kid: '0000000012345', amount: 1234.5, paymentDate: '2026-12-20', fromAccount: '12345678903', ...over,
});

test('matchReceipt: each payment its receipt item, one to one, by account, KID and amount (and eInvoiceId when given)', () => {
  const a = item();
  const b = item({ eInvoiceId: 'b2', amount: 99, toAccount: '1234.56.78991', kid: '0000000067890' });
  const rb = rc({ amount: 99, toAccount: '12345678991', kid: '0000000067890' });
  assert.deepEqual(matchReceipt([a, b], [rb, rc()]), [rc(), rb]);
  assert.deepEqual(matchReceipt([a, b], [rc()]), [rc(), null]);
  assert.deepEqual(matchReceipt([a, item({ eInvoiceId: 'a2' })], [rc()]), [rc(), null]);
  assert.deepEqual(matchReceipt([a], [rc({ amount: 1234.51 })]), [null]);
  assert.deepEqual(matchReceipt([a, b], [rc({ eInvoiceId: 'b2' })]), [null, null]);
  const rb2 = rc({ eInvoiceId: 'b2', amount: 99, toAccount: '1234.56.78991', kid: '0000000067890' });
  assert.deepEqual(matchReceipt([a, b], [rb2]), [null, rb2]);
  assert.deepEqual(matchReceipt([a], [rc({ toAccount: null })]), [null]);
  // The payment date and the from account must match too; missing = unknown.
  // The bank may move the date to its next banking day: up to 7 days later matches, never earlier.
  for (const d of ['2026-12-21', '2026-12-23', '2026-12-27', '21.12.2026']) assert.deepEqual(matchReceipt([a], [rc({ paymentDate: d })]), [rc({ paymentDate: d })], d);
  for (const d of ['2026-12-19', '2026-12-28', '2027-01-20', 'x']) assert.deepEqual(matchReceipt([a], [rc({ paymentDate: d })]), [null], d);
  assert.deepEqual(matchReceipt([a], [rc({ paymentDate: null })]), [null]);
  assert.deepEqual(matchReceipt([a], [rc({ fromAccount: '12345678901' })]), [null]);
  assert.deepEqual(matchReceipt([a], [rc({ fromAccount: null })]), [null]);
  assert.deepEqual(matchReceipt([a], [rc({ fromAccount: '1234.56.78903' })]), [rc({ fromAccount: '1234.56.78903' })]);
});

test('isCompleted: COMPLETED and a success only', () => {
  assert.equal(isCompleted(rc()), true);
  assert.equal(isCompleted(rc({ status: 'completed' })), false);
  assert.equal(isCompleted(rc({ isSuccess: false })), false);
  assert.equal(isCompleted(rc({ status: 'FAILED' })), false);
  assert.equal(isCompleted(rc({ status: null })), false);
});

test('receiptOutcome: completed; failed only for a final rejection word without success; everything else unknown', () => {
  assert.equal(receiptOutcome(rc()), 'completed');
  for (const st of ['FAILED', 'REJECTED', 'rejected', 'Cancelled', 'CANCELED', 'DECLINED', 'DELETED']) {
    assert.equal(receiptOutcome(rc({ status: st, isSuccess: false })), 'failed', st);
  }
  assert.equal(receiptOutcome(rc({ status: 'REJECTED', isSuccess: true })), 'unknown');
  // A signing may still land: never failed.
  for (const st of ['WAITING_FOR_SIGNING', 'PENDING', 'PROCESSING', 'SCHEDULED', 'SOMETHING_NEW', '', null]) {
    assert.equal(receiptOutcome(rc({ status: st, isSuccess: false })), 'unknown', String(st));
  }
  assert.equal(receiptOutcome(rc({ isSuccess: false })), 'unknown'); // COMPLETED but no success: unclear
  assert.equal(receiptOutcome(null), 'unknown');
  // sign() said the signing completed: no receipt word makes it failed.
  assert.equal(receiptOutcome(rc({ status: 'REJECTED', isSuccess: false }), true), 'unknown');
  assert.equal(receiptOutcome(rc(), true), 'completed');
});

test('unresolvedMarker: only failed or cleared markers are resolved', () => {
  assert.equal(unresolvedMarker({}), null);
  assert.equal(unresolvedMarker({ payment: null }), null);
  assert.equal(unresolvedMarker({ payment: { state: 'failed' } }), null);
  assert.equal(unresolvedMarker({ payment: { state: 'cleared' } }), null);
  assert.deepEqual(unresolvedMarker({ payment: { state: 'signing', startedAt: 't' } }), { startedAt: 't' });
  assert.deepEqual(unresolvedMarker({ payment: { state: 'completed' } }), { startedAt: null }); // completed without paidBy: odd, refused
  assert.deepEqual(unresolvedMarker({ payment: [] }), { startedAt: null });
});

// --- manual invoices -----------------------------------------------------------

// Valid check digits (mod 11 accounts; KIDs mod 10 or mod 11), made up.
const MAN_TO = '1234.56.78997';
const MAN_KID10 = '0000000012344';
const MAN_KID11 = '0000000012343';
function manual(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'manual', eInvoiceId: id, sender: { name: `Fake ${id} AS`, orgNo: null }, amount: 500, currency: 'NOK', dueDate: '2026-12-20',
    kid: MAN_KID10, message: null, creditAccount: '12345678997', subject: 'privat', subjectBy: 'picked', createdAt: '2026-12-01T10:00:00Z', ...over,
  };
}
const mcand = (id: string, over: Record<string, unknown> = {}, extra: Partial<PayCandidate> = {}): PayCandidate =>
  ({ eInvoiceId: id, meta: manual(id, over), hasDocument: true, ...extra });
const MSG = { message: true };

test('accountCheckOk / kidCheckOk: mod 11 accounts; KID mod 10 or mod 11, 2-25 digits', () => {
  for (const ok of [MAN_TO, '12345678997', '1234 56 78903', '12345678989']) assert.equal(accountCheckOk(ok), true, ok);
  for (const bad of ['1234.56.78990', '12345678998', '1234567899', 'abc', '', null]) assert.equal(accountCheckOk(bad), false, String(bad));
  for (const ok of [MAN_KID10, MAN_KID11, '123455', '00']) assert.equal(kidCheckOk(ok), true, ok);
  for (const bad of ['0000000012345', '1', '12345678901234567890123456', '12a4', '', null, ' 123455']) assert.equal(kidCheckOk(bad), false, String(bad));
});

test('buildManualBatch: items from manual metadata (KID or message); the payment date rule', () => {
  const b = buildManualBatch(['m-a', 'm-b'], [mcand('m-a'), mcand('m-b', { kid: null, message: 'Faktura  4711 ', dueDate: '2026-12-01', subject: 'firma' })], ACCOUNTS, CONN, LIMITS, TODAY, MSG);
  assert.deepEqual(b.errors, []);
  assert.deepEqual(b.items, [
    { eInvoiceId: 'm-a', fromAccount: '1234.56.78903', amount: 500, currency: 'NOK', toAccount: '12345678997', kid: MAN_KID10, paymentDate: '2026-12-20', sender: 'Fake m-a AS' },
    { eInvoiceId: 'm-b', fromAccount: '1234.56.78902', amount: 500, currency: 'NOK', toAccount: '12345678997', kid: null, message: 'Faktura 4711', paymentDate: '2026-12-07', sender: 'Fake m-b AS' },
  ]);
  assert.deepEqual(b.dueDates, ['2026-12-20', '2026-12-01']);
});

test('buildManualBatch: each rule refuses the whole batch; eFakturas are refused, and pay refuses manual ones', () => {
  const refused = (over: Record<string, unknown>, extra: Partial<PayCandidate> = {}, opts = MSG) =>
    buildManualBatch(['m-x', 'm-ok'], [mcand('m-x', over, extra), mcand('m-ok')], ACCOUNTS, CONN, LIMITS, TODAY, opts);
  const cases: [Record<string, unknown>, RegExp, Partial<PayCandidate>?, { message: boolean }?][] = [
    [{ kind: undefined }, /m-x: not a manual invoice/],
    [{ subject: null }, /m-x: not filed/],
    [{ paidBy: 'personal-dashboard' }, /m-x: already paid/],
    [{ payment: { state: 'signing', startedAt: '2026-12-01T10:00:00Z' } }, /m-x: A payment of this invoice was started 2026-12-01T10:00:00Z/],
    [{}, /m-x: no saved document/, { hasDocument: false }],
    [{}, /m-x: filed twice/, { problem: 'filed twice: check it by hand' }],
    [{ currency: 'SEK' }, /m-x: not in NOK/],
    [{ amount: 0 }, /m-x: bad amount/],
    [{ amount: 50_000.01 }, /m-x: 50 000,01 kr is over the limit/],
    [{ dueDate: null }, /m-x: no due date/],
    [{ kid: null, message: null }, /m-x: no KID or message/],
    [{ kid: MAN_KID10, message: 'x' }, /m-x: both a KID and a message/],
    [{ kid: '0000000012345' }, /m-x: bad KID/],
    [{ kid: null, message: 'x'.repeat(141) }, /m-x: bad message/],
    [{ kid: null, message: 'a\u0007b' }, /m-x: bad message/],
    [{ kid: null, message: 'Faktura 1' }, /m-x: fakebank cannot pay manual invoices with a message yet/, {}, { message: false }],
    [{ creditAccount: '1234.56.78990' }, /m-x: bad account to pay to/],
    [{ subject: 'firma2' }, /m-x: No account for firma2 in any bank/],
  ];
  for (const [over, re, extra, opts] of cases) {
    const b = refused(over, extra ?? {}, opts ?? MSG);
    assert.deepEqual(b.items, [], re.source);
    assert.match(b.errors.join('; '), re);
  }
  // "No document" (noDocument): a manual invoice needs none; an
  // eFaktura still does, whatever its metadata says.
  const noDoc = buildManualBatch(['m-n'], [mcand('m-n', { noDocument: true }, { hasDocument: false })], ACCOUNTS, CONN, LIMITS, TODAY, MSG);
  assert.deepEqual(noDoc.errors, []);
  assert.equal(noDoc.items.length, 1);
  assert.match(buildManualBatch(['m-n'], [mcand('m-n', { noDocument: 'yes' }, { hasDocument: false })], ACCOUNTS, CONN, LIMITS, TODAY, MSG).errors.join(), /m-n: no saved document/);
  assert.match(buildBatch(['e1'], [cand('e1', { noDocument: true }, { hasDocument: false })], ACCOUNTS, CONN, LIMITS, TODAY).errors.join(), /e1: no saved document/);
  // The banks-disagree rule does not apply (no banks), the pay-from connection does.
  assert.match(buildManualBatch(['m-x'], [mcand('m-x', { subject: 'firma' })], ACCOUNTS, 'other', LIMITS, TODAY, MSG).errors.join(), /pays from fakebank, not other/);
  // An eFaktura is never paid as a manual payment, nor a manual invoice through pay.
  assert.match(buildManualBatch(['a1'], [cand('a1')], ACCOUNTS, CONN, LIMITS, TODAY, MSG).errors.join(), /a1: not a manual invoice/);
  const viaPay = buildBatch(['m-x'], [mcand('m-x')], ACCOUNTS, CONN, LIMITS, TODAY);
  assert.deepEqual(viaPay.items, []);
  assert.match(viaPay.errors.join(), /m-x: a manual invoice: pay it as a manual payment/);
  // The batch sum limit.
  const many = Array.from({ length: 3 }, (_, i) => mcand(`m-${i}`, { amount: 40_000 }));
  assert.match(buildManualBatch(many.map((c) => c.eInvoiceId), many, ACCOUNTS, CONN, LIMITS, TODAY, MSG).errors.join(), /over the limit of 100 000 kr per batch/);
});

test('parseSigningText + compareSigning: a message (Melding) instead of a KID, compared exactly', () => {
  const msgBlock = (msg: string, kid = '') => block({ kid }).replace(/KID: .*/, `KID: ${kid}\nMelding: ${msg}`);
  const m = item({ kid: null, message: 'Faktura 4711' });
  assert.equal(parseSigningText(msgBlock('Faktura 4711')).lines[0].message, 'Faktura 4711');
  assert.equal(parseSigningText(block()).lines[0].message, undefined);
  assert.equal(compareSigning([m], lines(msgBlock('Faktura 4711'))).ok, true);
  assert.equal(compareSigning([m], lines(msgBlock('Faktura  4711 '))).ok, true); // whitespace runs only
  const bad = compareSigning([m], lines(msgBlock('Faktura 4712')));
  assert.equal(bad.ok, false);
  assert.match(bad.problems.join(), /message differs/);
  assert.equal(compareSigning([m], lines(msgBlock('faktura 4711'))).ok, false);
  assert.equal(compareSigning([m], lines(msgBlock('Faktura 4711', '0000000012345'))).ok, false); // a KID too
  // A KID payment with a Melding line in the text: a mismatch.
  assert.equal(compareSigning([item()], lines(msgBlock('x', '0000000012345'))).ok, false);
  assert.equal(compareSigning([item()], lines(block())).ok, true);
});

test('matchReceipt: a message payment matches on its message (and no KID); without one it stays unknown', () => {
  const m = item({ kid: null, message: 'Faktura 4711' });
  assert.deepEqual(matchReceipt([m], [rc({ kid: null, message: 'Faktura 4711' })]), [rc({ kid: null, message: 'Faktura 4711' })]);
  assert.deepEqual(matchReceipt([m], [rc({ kid: null })]), [null]);
  assert.deepEqual(matchReceipt([m], [rc({ kid: null, message: 'Faktura 4712' })]), [null]);
  assert.deepEqual(matchReceipt([m], [rc({ message: 'Faktura 4711' })]), [null]);
  assert.deepEqual(matchReceipt([item()], [rc({ message: 'x' })]), [rc({ message: 'x' })]); // a KID payment: as before
});
