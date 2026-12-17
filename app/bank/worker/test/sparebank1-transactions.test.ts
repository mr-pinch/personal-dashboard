// sparebank1 phase 2: deposit and credit card transactions. The mappers,
// windows, dedupe and detail merge as pure functions, then the
// implementation's transactions() against a fake page whose in-page API
// answers come from a table (no browser). Fake data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sparebank1Factory } from '../src/banks/sparebank1.ts';
import {
  cardAuthorizationsPath, cardFirstDay, cardTransactionsPath, creditIds, depositTransactionsPath, detailExtras, detailsPath,
  bankIdOf, inPeriod, monthWindows, toDepositRows, osloDay, savedDetails, toCardAuthorizations, toCardTransactions, toDepositTransactions, wantsDetails, withDetails,
} from '../src/banks/sparebank1-api.ts';
import { saveTransactions, savedTransactions, transactionsPath } from '../src/store.ts';
import type { ConfigAccount } from '../src/config.ts';
import type { Transaction } from '../src/types.ts';

const API = '/api/personal/banking';
const CONFIG: ConfigAccount[] = [
  { number: '1234.56.78901', name: 'Brukskonto', subject: 'privat' },
  { number: '1234567890', name: 'Kredittkort', subject: 'privat' },
];
const ID = (n: number) => `FAKEID${String(n).padStart(4, '0')}`.padEnd(130, 'x');
// Oslo midnight of a day (CET/CEST), as the bank sends PENDING rows; and noon.
const midnight = (day: string) => Date.parse(`${day}T00:00:00+01:00`);
const noon = (day: string) => Date.parse(`${day}T12:00:00Z`);

const depRow = (n: number, date: number, over: Record<string, unknown> = {}) => ({
  transaction: {
    id: ID(n), nonUniqueId: `nu${n}`, date, interestDate: date, amount: -100.5 - n, currencyAmount: -100.5 - n, currencyCode: 'NOK',
    accountCurrency: 'NOK', accountKey: 'FAKEKEY', description: `FAKE SHOP ${n}`, cleanedDescription: `Fake Shop ${n}`,
    typeText: 'Varekjøp', bookingStatus: 'BOOKED', canShowDetails: true, source: 'RECENT',
    merchant: { name: 'Fake Shop', id: 'm1', address: 'Fakeveien 1' }, detailsUrl: `bevegelser/detaljer/${ID(n)}`, ...over,
  },
  categories: [{ main: 'shopping' }], recurring: false, subscription: null,
});
const detailOf = (n: number) => ({
  transaction: {
    id: ID(n), date: '2026-11-02', amount: -100.5 - n, description: `FAKE SHOP ${n}`, cleanedDescription: `Fake Shop ${n}`,
    bookedDate: '2026-11-02', postingDate: '2026-11-03', valueDate: '2026-11-02', archiveReference: `ARK${n}`, exchangeRate: 1,
    merchant: { address: 'Fakeveien 1', logoImg: 'x.png' },
  },
  categories: [], recurring: false,
});
const amt = (integer: string, fraction = '00', currency = 'NOK') => ({ integer, fraction, currency });
const cardRow = (id: string, day: string, type: string, posted: { integer: string; fraction: string; currency: string }) => ({
  id, type, transactionDate: day, postDate: day, valueDate: day, sortingDate: day,
  transactionAmount: { ...posted, integer: posted.integer.replace('-', '') }, billingAmount: { ...posted, integer: posted.integer.replace('-', '') },
  postedAmount: posted, cashbackAmount: amt('0'), exchangeRate: amt('1'), description: `FAKE ${type}`,
  merchant: { merchantName: 'Fake Merchant', merchantCity: 'Oslo' }, invoiced: true, reversal: false,
});

test('osloDay: epoch ms -> the Oslo day (midnight and late evening UTC)', () => {
  assert.equal(osloDay(Date.parse('2026-06-30T22:00:00Z')), '2026-07-01'); // CEST midnight
  assert.equal(osloDay(Date.parse('2026-12-08T23:00:00Z')), '2026-12-09'); // CET midnight
  assert.equal(osloDay(Date.parse('2026-12-08T22:59:59Z')), '2026-12-08');
  assert.equal(osloDay(noon('2026-01-15')), '2026-01-15');
});

test('monthWindows: at most N calendar months, back to back, newest first', () => {
  assert.deepEqual(monthWindows('2026-06-15', '2026-12-09', 3), [
    { from: '2026-12-01', to: '2026-12-09' },
    { from: '2026-09-01', to: '2026-11-30' },
    { from: '2026-06-15', to: '2026-08-31' },
  ]);
  assert.deepEqual(monthWindows('2026-01-01', '2026-12-31', 2).map((w) => `${w.from}_${w.to}`).reverse(), [
    '2026-01-01_2026-02-28', '2026-03-01_2026-04-30', '2026-05-01_2026-06-30', '2026-07-01_2026-08-31', '2026-09-01_2026-10-31', '2026-11-01_2026-12-31',
  ]);
  assert.deepEqual(monthWindows('2024-11-20', '2025-01-05', 3), [{ from: '2024-11-20', to: '2025-01-05' }]);
  assert.deepEqual(monthWindows('2026-03-05', '2026-03-05', 3), [{ from: '2026-03-05', to: '2026-03-05' }]);
  assert.throws(() => monthWindows('2026-1-1', '2026-02-01', 3), /Bad period/);
});

test('paths: transactions/classified, details, card list and authorizations', () => {
  const u = new URL(`https://x${depositTransactionsPath('FAKEKEY_1', '2026-09-01', '2026-11-30')}`);
  assert.equal(u.pathname, `${API}/transactions/classified`);
  assert.deepEqual(Object.fromEntries(u.searchParams), { fromDate: '2026-09-01', toDate: '2026-11-30', accountKey: 'FAKEKEY_1', enrichWithMerchantLogo: 'true' });
  assert.throws(() => depositTransactionsPath('a/b', '2026-09-01', '2026-11-30'), /Bad account key/);
  assert.equal(detailsPath(ID(1)), `${API}/transactions/${ID(1)}/details/classified?enrichWithMerchantData=true`);
  assert.throws(() => detailsPath('../x'), /Bad transaction id/);
  assert.equal(cardTransactionsPath('123456', '2026-08-01', '2026-09-30'), `${API}/credit/accounts/123456/transactions?fromDate=2026-08-01&toDate=2026-09-30&orderBy=TRANSACTION_DATE`);
  assert.equal(cardAuthorizationsPath('123456'), `${API}/credit/accounts/123456/transactions/authorizations`);
  assert.throws(() => cardTransactionsPath('12a', '2026-08-01', '2026-09-30'), /Bad credit card id/);
});

test('toDepositTransactions: our id, Oslo day, amount, account currency, text; PENDING -> reservation', () => {
  const rows = toDepositTransactions({ transactions: [
    depRow(1, noon('2026-11-02')),
    depRow(2, midnight('2026-12-09'), { bookingStatus: 'PENDING', canShowDetails: false }),
    depRow(3, noon('2026-11-03'), { cleanedDescription: '', currencyCode: 'EUR', accountCurrency: 'NOK' }),
  ], errors: [] }, '1234.56.78901');
  assert.deepEqual(rows.map((t) => [t.date, t.amount, t.currency, t.text, t.reservation]), [
    ['2026-11-02', -101.5, 'NOK', 'Fake Shop 1', undefined],
    ['2026-12-09', -102.5, 'NOK', 'Fake Shop 2', true],
    ['2026-11-03', -103.5, 'NOK', 'FAKE SHOP 3', undefined],
  ]);
  assert.match(rows[0].id, /^sb1-[0-9a-f]{20}$/);
  assert.match(rows[1].id, /^pending-[0-9a-f]{20}$/);
  assert.equal(rows[0].account, '1234.56.78901');
  assert.deepEqual(rows[0].raw, depRow(1, noon('2026-11-02')));
  assert.equal(bankIdOf(rows[0]), ID(1));
  assert.equal(wantsDetails(rows[0]), true);
  assert.equal(wantsDetails(rows[1]), false);
  // canShowDetails false, or the bank's id '0': a recent row without full data = a reservation, no detail call.
  // A BOOKED row stays booked whatever canShowDetails says (no detail call when false).
  const [noDetails] = toDepositTransactions({ transactions: [depRow(4, noon('2026-11-02'), { canShowDetails: false })] }, 'a');
  assert.equal(noDetails.reservation, undefined);
  assert.match(noDetails.id, /^sb1-/);
  assert.equal(wantsDetails(noDetails), false);
  for (const over of [{ id: '0' }, { id: '0', canShowDetails: undefined }, { bookingStatus: 'PENDING', canShowDetails: false }]) {
    const [r] = toDepositTransactions({ transactions: [depRow(4, noon('2026-11-02'), over)] }, 'a');
    assert.equal(r.reservation, true);
    assert.match(r.id, /^pending-/);
    assert.equal(wantsDetails(r), false);
  }
  // Details for every transaction: a reservation the bank shows details for gets the call; a booked row without the flag too.
  const [pendingWithDetails] = toDepositTransactions({ transactions: [depRow(5, noon('2026-11-02'), { bookingStatus: 'PENDING', canShowDetails: true })] }, 'a');
  assert.equal(pendingWithDetails.reservation, true);
  assert.equal(wantsDetails(pendingWithDetails), true);
  assert.equal(wantsDetails(toDepositTransactions({ transactions: [depRow(6, noon('2026-11-02'), { canShowDetails: undefined })] }, 'a')[0]), true);
  // A booked row with a bank id unfit for a path: kept, no detail call.
  const [odd] = toDepositTransactions({ transactions: [depRow(1, noon('2026-11-02'), { id: 'a/b' })] }, 'a');
  assert.equal(bankIdOf(odd), null);
  assert.equal(wantsDetails(odd), false);
  for (const bad of [{}, null, { transactions: [{}] }, { transactions: [depRow(1, Number.NaN)] }, { transactions: [depRow(1, 1, { amount: '1' })] }]) {
    assert.throws(() => toDepositTransactions(bad, 'a'), /Unexpected transaction list/);
  }
});

test('toDepositTransactions: ids stable across fetches (the bank id changes), duplicates numbered, pending hashed without nonUniqueId', () => {
  const answer = (base: number) => ({ transactions: [
    depRow(1, noon('2026-11-02'), { id: ID(base + 1) }),
    depRow(2, midnight('2026-12-09'), { id: ID(base + 2), bookingStatus: 'PENDING', canShowDetails: false, nonUniqueId: '0' }),
    // Two rows alike in everything the id is made of (no nonUniqueId: older history).
    depRow(5, noon('2026-10-01'), { id: ID(base + 5), nonUniqueId: null }),
    depRow(5, noon('2026-10-01'), { id: ID(base + 6), nonUniqueId: null }),
    depRow(2, midnight('2026-12-09'), { id: ID(base + 7), bookingStatus: 'PENDING', canShowDetails: false, nonUniqueId: '0' }),
  ] });
  const first = toDepositTransactions(answer(0), '1234.56.78901');
  const again = toDepositTransactions(answer(100), '12345678901'); // another fetch, the account written as digits
  assert.deepEqual(again.map((t) => t.id), first.map((t) => t.id));
  assert.notDeepEqual(again.map((t) => bankIdOf(t)), first.map((t) => bankIdOf(t)));
  const [a, p, d1, d2, p2] = first;
  assert.equal(d2.id, `${d1.id}-2`);
  assert.equal(p2.id, `${p.id}-2`);
  assert.equal(new Set(first.map((t) => t.id)).size, 5);
  // nonUniqueId tells otherwise equal booked rows apart; a reservation's id ignores it.
  const other = toDepositTransactions({ transactions: [depRow(1, noon('2026-11-02'), { nonUniqueId: 'nu999' })] }, '1234.56.78901');
  assert.notEqual(other[0].id, a.id);
  const pendingOther = toDepositTransactions({ transactions: [depRow(2, midnight('2026-12-09'), { bookingStatus: 'PENDING', canShowDetails: false, nonUniqueId: '7' })] }, '1234.56.78901');
  assert.equal(pendingOther[0].id, p.id);
  // Another account, day, amount or text: another id.
  const base = depRow(1, noon('2026-11-02')).transaction;
  for (const [acct, over] of [['1234.56.78902', {}], ['1234.56.78901', { date: noon('2026-11-03') }], ['1234.56.78901', { amount: -1 }], ['1234.56.78901', { description: 'OTHER' }]] as const) {
    assert.notEqual(toDepositTransactions({ transactions: [{ transaction: { ...base, ...over } }] }, acct)[0].id, a.id);
  }
  // The plain transactions list (items not wrapped in {transaction}) maps to the same rows.
  const flat = toDepositTransactions({ transactions: [depRow(1, noon('2026-11-02'), { id: ID(55) }).transaction] }, '1234.56.78901');
  assert.equal(flat[0].id, a.id);
  assert.equal(bankIdOf(flat[0]), ID(55));
  assert.equal(wantsDetails(flat[0]), true);
});

test('toDepositRows: twins numbered over the whole fetch by their steady fields (not answer order or window), a row in two windows once', () => {
  const ACC = '1234.56.78901';
  // Twins: alike in everything the id hashes (no nonUniqueId), told apart only by kidOrMessage.
  const twin = (id: number, kid: string) => depRow(5, noon('2026-10-01'), { id: ID(id), nonUniqueId: null, kidOrMessage: kid });
  const other = depRow(6, noon('2026-10-20'));
  // The newer window holds one twin (it reaches a few days before its start); the older holds both.
  const fetch1 = toDepositRows([{ transactions: [twin(1, 'B')] }, { transactions: [twin(2, 'A'), twin(3, 'B'), other] }], ACC);
  const fetch2 = toDepositRows([{ transactions: [twin(14, 'B'), twin(13, 'A'), other] }], ACC);
  const byKid = (rows: Transaction[]) => Object.fromEntries(rows.filter((t) => num5(t)).map((t) => [((t.raw as { transaction: { kidOrMessage: string } }).transaction.kidOrMessage), t.id]));
  const num5 = (t: Transaction) => t.text === 'Fake Shop 5';
  assert.equal(fetch1.length, 3); // each twin once, plus the other row
  assert.equal(new Set(fetch1.map((t) => t.id)).size, 3);
  assert.deepEqual(byKid(fetch1), byKid(fetch2)); // the same twin keeps its id
  assert.equal(byKid(fetch1).B, `${byKid(fetch1).A}-2`);
});

test('inPeriod: dedupe on id (first copy), keep rows inside [from, to]', () => {
  const t = (id: string, date: string, text = ''): Transaction => ({ id, account: 'a', date, amount: 1, currency: 'NOK', text, raw: null, sourceFile: '' });
  assert.deepEqual(inPeriod([t('a', '2026-09-01', 'first'), t('a', '2026-09-01', 'second'), t('b', '2026-08-29'), t('c', '2026-11-30'), t('d', '2026-12-01')], '2026-09-01', '2026-11-30')
    .map((x) => `${x.id}${x.text}`), ['afirst', 'c']);
});

test('detailExtras / withDetails: only the fields the list row lacks, under raw.details; list fields kept; archiveReference on the row', () => {
  const [row] = toDepositTransactions({ transactions: [depRow(1, noon('2026-11-02'))] }, 'a');
  const extras = detailExtras(row, detailOf(1));
  assert.deepEqual(extras, {
    bookedDate: '2026-11-02', postingDate: '2026-11-03', valueDate: '2026-11-02', archiveReference: 'ARK1', exchangeRate: 1,
    merchant: { logoImg: 'x.png' },
  });
  const merged = withDetails({ ...row, detailsMissing: true }, extras!);
  assert.equal(merged.detailsMissing, undefined);
  assert.equal(merged.archiveReference, 'ARK1');
  assert.equal(merged.id, row.id);
  assert.equal(withDetails(row, { archiveReference: 12345 }).archiveReference, '12345');
  assert.equal('archiveReference' in withDetails({ ...row, archiveReference: 'OLD' }, { postingDate: '2026-11-03' }), false);
  const raw = merged.raw as { transaction: Record<string, unknown>; details: unknown; categories: unknown };
  assert.deepEqual(raw.transaction, depRow(1, noon('2026-11-02')).transaction); // the list row as it was (date stays epoch ms)
  assert.deepEqual(raw.categories, [{ main: 'shopping' }]);
  assert.deepEqual(raw.details, extras);
  assert.equal(detailExtras(row, detailOf(2)), null); // another row's detail
  assert.equal(detailExtras(row, {}), null);
});

test('savedDetails: newest file first wins, rows without details or marked missing skipped', () => {
  const r = (id: string, details: unknown, over: Record<string, unknown> = {}) => ({ id, raw: { transaction: {}, ...(details ? { details } : {}) }, ...over });
  const m = savedDetails([r('a', { v: 'new' }), r('a', { v: 'old' }), r('b', null), r('c', { v: 1 }, { detailsMissing: true }), null, { id: 3 }]);
  assert.deepEqual([...m.entries()], [['a', { v: 'new' }]]);
});

test('savedTransactions: overlapping files of the account, newest fetchedAt first', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb1-saved-'));
  const save = (from: string, to: string, at: string, id: string) => saveTransactions(dir, transactionsPath('sb1', '1234.56.78901', from, to),
    { connection: 'sb1', account: '1234.56.78901', from, to }, [{ id, raw: { details: { at } } } as never], new Date(at));
  save('2026-01-01', '2026-03-31', '2026-12-01T10:00:00Z', 'old');
  save('2026-03-01', '2026-06-30', '2026-12-05T10:00:00Z', 'new');
  save('2025-01-01', '2025-12-31', '2026-12-06T10:00:00Z', 'other-year');
  fs.writeFileSync(path.join(dir, 'transactions/sb1/1234.56.78901/2026-04-01_2026-04-02.json'), 'not json');
  assert.deepEqual(savedTransactions(dir, 'sb1', '1234.56.78901', '2026-03-15', '2026-04-30').map((r) => (r as { id: string }).id), ['new', 'old']);
  assert.deepEqual(savedTransactions(dir, 'sb1', '9999', '2026-01-01', '2026-12-31'), []);
});

test('creditIds: every card (by its number\'s digits) -> its credit account id', () => {
  const m = creditIds({ accounts: [{ id: 123456, number: '1234567890' }, { id: '654321', number: '9999 999 999' }, { id: 'x/1', number: '1234567890' }, { id: '1', number: '' }] });
  assert.deepEqual([...m.entries()], [['1234567890', '123456'], ['9999999999', '654321']]);
  assert.throws(() => creditIds(null), /Unexpected credit card list/);
});

test('toCardTransactions: postedAmount is the signed amount, date = transactionDate, text', () => {
  const rows = toCardTransactions({ transactions: [
    cardRow('1000001-000000001', '2026-11-05', 'PURCHASE', amt('-249', '90')),
    cardRow('1000001-000000002', '2026-11-06', 'PAYMENT', amt('5000', '00')),
    cardRow('1000001-000000003', '2026-11-07', 'PURCHASE', amt('-0', '50')),
    { ...cardRow('1000001-000000004', '2026-11-08', 'INTEREST', amt('-12', '3')), description: null },
  ], links: {} }, '1234567890');
  assert.deepEqual(rows.map((t) => [t.id, t.date, t.amount, t.currency, t.text, t.reservation]), [
    ['1000001-000000001', '2026-11-05', -249.9, 'NOK', 'FAKE PURCHASE', undefined],
    ['1000001-000000002', '2026-11-06', 5000, 'NOK', 'FAKE PAYMENT', undefined],
    ['1000001-000000003', '2026-11-07', -0.5, 'NOK', 'FAKE PURCHASE', undefined],
    ['1000001-000000004', '2026-11-08', -12.3, 'NOK', 'Fake Merchant', undefined],
  ]);
  for (const bad of [{}, { transactions: [{ id: 'a' }] }, { transactions: [{ ...cardRow('1-2', '2026-11-05', 'PURCHASE', amt('1')), postedAmount: { integer: 'x' } }] }]) {
    assert.throws(() => toCardTransactions(bad, 'a'), /Unexpected credit card transaction list/);
  }
});

test('cardFirstDay: links.first startDate', () => {
  const links = (first: unknown) => ({ transactions: [], links: { first, prev: '/x?startDate=2026-06-01&endDate=2026-07-31' } });
  assert.equal(cardFirstDay(links('/personal/banking/credit/accounts/123456/transactions?startDate=2022-12-02&endDate=2023-02-02')), '2022-12-02');
  assert.equal(cardFirstDay(links('/x?startDate=2022-02-30&endDate=2023-02-02')), null);
  assert.equal(cardFirstDay(links(undefined)), null);
  assert.equal(cardFirstDay({ transactions: [] }), null);
});

test('toCardAuthorizations: a recognisable item is a reservation (money out); unknown shapes counted', () => {
  const r = toCardAuthorizations({ authorizations: [
    { authorizationId: 'A1', transactionDate: '2026-12-08', billingAmount: amt('149', '00'), description: 'FAKE CAFE' },
    { id: 77, date: '2026-12-08T10:15:00Z', postedAmount: amt('20', '00'), merchant: { merchantName: 'Fake Refund' } },
    { foo: 'bar' },
    { id: 'A3', transactionDate: '2026-12-08' },
  ] }, '1234567890');
  assert.deepEqual(r.rows.map((t) => [t.id, t.date, t.amount, t.text, t.reservation]), [
    ['authorization-A1', '2026-12-08', -149, 'FAKE CAFE', true],
    ['authorization-77', '2026-12-08', 20, 'Fake Refund', true],
  ]);
  assert.equal(r.unrecognised, 2);
  assert.deepEqual(toCardAuthorizations({ authorizations: [] }, 'a'), { rows: [], unrecognised: 0 });
  assert.deepEqual(toCardAuthorizations({ something: [] }, 'a'), { rows: [], unrecognised: 1 });
});

// --- the implementation against a fake page ---------------------------------------------

type Route = (p: URL) => { status: number; body?: unknown; type?: string } | undefined;
function fakeBank(route: Route, dataDir?: string, config: ConfigAccount[] = CONFIG) {
  const calls: string[] = [];
  const gotos: string[] = [];
  const waits: number[] = [];
  let url = 'https://www.sparebank1.no/sor-norge/nettbank-privat/oversikt';
  const page = {
    url: () => url,
    goto: async (u: string) => { gotos.push(u); url = u; },
    waitForTimeout: async (ms: number) => { waits.push(ms); },
    evaluate: async (fn: unknown, arg?: { path?: string }) => {
      if (arg && typeof arg.path === 'string') {
        calls.push(arg.path);
        const u = new URL(`https://www.sparebank1.no${arg.path}`);
        if (u.pathname === `${API}/efaktura/agreement`) return { status: 200, type: 'basic', contentType: 'application/json', body: { isActive: true } };
        const own = u.pathname === `${API}/accounts` || u.pathname === `${API}/credit/accounts` ? route(u) : undefined;
        if (own) return { status: own.status, type: 'basic', contentType: own.status === 200 ? 'application/json' : 'text/html', body: own.body ?? null };
        if (u.pathname === `${API}/accounts`) return { status: 200, type: 'basic', contentType: 'application/json', body: { accounts: [{ accountNumber: '12345678901', key: 'FAKEKEY', balance: 1, currencyCode: 'NOK' }] } };
        if (u.pathname === `${API}/credit/accounts`) return { status: 200, type: 'basic', contentType: 'application/json', body: { accounts: [{ id: '123456', number: '1234567890', balanceDetails: { balance: amt('-1') } }] } };
        const r = route(u) ?? { status: 404 };
        return { status: r.status, type: r.type ?? 'basic', contentType: r.status === 200 ? 'application/json' : 'text/html', body: r.body ?? null };
      }
      return String(fn).includes('xcsrftoken') ? 'fake-csrf' : true;
    },
  };
  const s = sparebank1Factory({ page: page as never, connection: { id: 'sb1', implementation: 'sparebank1', accounts: config } as never, fnr: () => '', dataDir });
  return { s, calls, gotos, waits };
}
const listCalls = (calls: string[], part: string) => calls.filter((c) => c.includes(part));

test('deposit transactions: windows, dedupe, period, details fetched / reused by our id / missing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb1-tx-'));
  const ACC = '1234.56.78901';
  const idOf = (row: unknown) => toDepositTransactions({ transactions: [row] }, ACC)[0].id;
  // An earlier fetch (other bank ids: they change every fetch) saved row 3
  // with details and row 4 without (missing), under our stable ids.
  saveTransactions(dir, transactionsPath('sb1', ACC, '2026-09-01', '2026-11-30'), { connection: 'sb1', account: ACC, from: '2026-09-01', to: '2026-11-30' }, [
    { id: idOf(depRow(3, noon('2026-10-02'), { id: ID(903) })), raw: { details: { archiveReference: 'SAVED3' } } } as never,
    { id: idOf(depRow(4, noon('2026-10-03'), { id: ID(904) })), raw: { transaction: {} }, detailsMissing: true } as never,
    // Saved before the stable ids: the bank's id of that fetch, never matched.
    { id: ID(5), raw: { details: { archiveReference: 'OLD5' } } } as never,
  ]);
  const { s, calls, waits } = fakeBank((u) => {
    if (u.pathname === `${API}/transactions/classified`) {
      const from = u.searchParams.get('fromDate');
      if (u.searchParams.get('accountKey') !== 'FAKEKEY') return { status: 400 };
      if (from === '2026-11-01') return { status: 200, body: { transactions: [depRow(1, midnight('2026-12-05'), { bookingStatus: 'PENDING', canShowDetails: false }), depRow(2, noon('2026-11-01'))], errors: [] } };
      // Row 2 again (the bank's windows may overlap a little), with a new bank id; row 8 before the period.
      if (from === '2026-08-15') return { status: 200, body: { transactions: [depRow(2, noon('2026-11-01'), { id: ID(102) }), depRow(3, noon('2026-10-02')), depRow(4, noon('2026-10-03')), depRow(5, noon('2026-08-28')), depRow(6, noon('2026-08-20')), depRow(7, noon('2026-08-21')), depRow(8, noon('2026-08-12'))], errors: [] } };
    }
    const m = /\/transactions\/([^/]+)\/details\/classified$/.exec(u.pathname);
    if (m) {
      const n = Number(m[1].substring(6, 10));
      if (n === 7) return { status: 500 };
      return { status: 200, body: detailOf(n) };
    }
    return undefined;
  }, dir);
  const rows = await s.transactions(ACC, '2026-08-15', '2026-12-09');
  assert.deepEqual(listCalls(calls, 'transactions/classified?').map((c) => new URL(`https://x${c}`).searchParams.get('fromDate')), ['2026-11-01', '2026-08-15']);
  const num = (t: Transaction) => Number(t.text.split(' ')[2]);
  // Row 2 once (the first copy), row 8 (before from) dropped.
  assert.deepEqual(rows.map(num).sort(), [1, 2, 3, 4, 5, 6, 7]);
  assert.ok(rows.every((t) => /^(sb1|pending)-[0-9a-f]{20}$/.test(t.id)));
  const by = (n: number) => rows.find((t) => num(t) === n)!;
  const details = (n: number) => (by(n).raw as { details?: Record<string, unknown> }).details;
  assert.equal(by(1).reservation, true);
  assert.equal(details(1), undefined);
  assert.equal(details(2)?.archiveReference, 'ARK2');
  assert.equal(by(2).archiveReference, 'ARK2');
  assert.equal(bankIdOf(by(2)), ID(2));
  assert.deepEqual(details(3), { archiveReference: 'SAVED3' }); // reused by our id, not fetched
  assert.equal(by(3).archiveReference, 'SAVED3');
  assert.equal(details(4)?.archiveReference, 'ARK4'); // saved without details: fetched again
  assert.equal(details(5)?.archiveReference, 'ARK5'); // saved under the bank's old id: fetched again
  assert.equal(by(7).detailsMissing, true);
  assert.equal(details(7), undefined);
  const detailCalls = listCalls(calls, '/details/classified').map((c) => Number(c.split('/')[5].substring(6, 10))).sort();
  assert.deepEqual(detailCalls, [2, 4, 5, 6, 7]);
  // Paced: the calls never all go at once (the fake waitForTimeout does not sleep, so each later call waits).
  assert.ok(waits.length >= 1 && waits.every((w) => w > 0 && w <= 250));
  // A second fetch (all bank ids new): the same ids, every detail reused from the first.
  saveTransactions(dir, transactionsPath('sb1', ACC, '2026-08-15', '2026-12-09'), { connection: 'sb1', account: ACC, from: '2026-08-15', to: '2026-12-09' }, rows);
  const again = fakeBank((u) => {
    if (u.pathname === `${API}/transactions/classified`) {
      const shift = (r: ReturnType<typeof depRow>) => ({ ...r, transaction: { ...r.transaction, id: ID(Number(r.transaction.id.substring(6, 10)) + 500) } });
      const from = u.searchParams.get('fromDate');
      if (from === '2026-11-01') return { status: 200, body: { transactions: [depRow(1, midnight('2026-12-05'), { bookingStatus: 'PENDING', canShowDetails: false }), depRow(2, noon('2026-11-01'))].map(shift) } };
      const days: Record<number, string> = { 3: '2026-10-02', 4: '2026-10-03', 5: '2026-08-28', 6: '2026-08-20' };
      return { status: 200, body: { transactions: [3, 4, 5, 6].map((n) => shift(depRow(n, noon(days[n])))) } };
    }
    if (u.pathname.endsWith('/details/classified')) return { status: 200, body: {} };
    return undefined;
  }, dir);
  const rows2 = await again.s.transactions(ACC, '2026-08-15', '2026-12-09');
  assert.deepEqual(rows2.map((t) => t.id).sort(), rows.filter((t) => num(t) !== 7).map((t) => t.id).sort());
  assert.equal(listCalls(again.calls, '/details/classified').length, 0);
  assert.equal(rows2.find((t) => num(t) === 2)!.archiveReference, 'ARK2');
});

test('accounts(): every deposit account and card the bank lists, config merged (name, subject, ignore); transactions only for listed, not ignored accounts', async () => {
  const config: ConfigAccount[] = [
    { number: '1234.56.78901', name: 'Brukskonto', subject: 'privat' },
    { number: '1234.56.78909', ignore: true },
  ];
  const deposits = { accounts: [
    { accountNumber: '12345678909', key: 'KEYIGNORED', name: 'Gammel', balance: 1, currencyCode: 'NOK' },
    { accountNumber: '12345678902', key: 'KEYOTHER', name: 'Felleskonto', balance: 2, currencyCode: 'NOK' },
    { accountNumber: '12345678901', key: 'FAKEKEY', name: 'Bankens navn', balance: 3, currencyCode: 'NOK' },
  ] };
  const cards = { accounts: [{ id: '123456', number: '1234567890', product: { name: 'Fake Kort' }, balanceDetails: { balance: amt('-5') } }] };
  const { s, calls } = fakeBank((u) => {
    if (u.pathname === `${API}/accounts`) return { status: 200, body: deposits };
    if (u.pathname === `${API}/credit/accounts`) return { status: 200, body: cards };
    if (u.pathname === `${API}/transactions/classified`) return { status: 200, body: { transactions: [depRow(1, noon('2026-11-02'), { canShowDetails: false })] } };
    return undefined;
  }, undefined, config);
  assert.deepEqual(await s.accounts(), [
    { number: '1234.56.78901', name: 'Brukskonto', subject: 'privat', balance: 3, currency: 'NOK' },
    { number: '1234.56.78902', name: 'Felleskonto', balance: 2, currency: 'NOK' },
    { number: '1234567890', name: 'Fake Kort', balance: -5, currency: 'NOK' },
  ]);
  // Not configured but listed: fetchable (written either way).
  assert.equal((await s.transactions('12345678902', '2026-11-01', '2026-11-30')).length, 1);
  assert.equal(new URL(`https://x${listCalls(calls, 'transactions/classified?').at(-1)}`).searchParams.get('accountKey'), 'KEYOTHER');
  await assert.rejects(s.transactions('1234.56.78909', '2026-11-01', '2026-11-30'), /Account 1234\.56\.78909 is ignored in the config\./);
  // No other spelling reaches the ignored account: not an account number, or the same digits.
  for (const odd of ['1234.56.78909a', 'x12345678909', '1234..5678909', '12345678909 ']) {
    await assert.rejects(s.transactions(odd, '2026-11-01', '2026-11-30'), /is not an account number|is ignored in the config/);
  }
  await assert.rejects(s.transactions('1234 56 78909', '2026-11-01', '2026-11-30'), /is ignored in the config/);
  assert.equal(listCalls(calls, 'KEYIGNORED').length, 0); // the ignored account's key was never used
  const before = listCalls(calls, 'transactions/classified?').length;
  await assert.rejects(s.transactions('5555.55.55555', '2026-11-01', '2026-11-30'), /Account 5555\.55\.55555 was not found at the bank\./);
  assert.equal(listCalls(calls, 'transactions/classified?').length, before);
});

test('accounts(): a card list that cannot be read leaves the cards out, unless a configured account is then missing', async () => {
  const route: Route = (u) => {
    if (u.pathname === `${API}/accounts`) return { status: 200, body: { accounts: [{ accountNumber: '12345678901', key: 'FAKEKEY', name: 'Konto', balance: 1 }] } };
    if (u.pathname === `${API}/credit/accounts`) return { status: 500 };
    return undefined;
  };
  const a = fakeBank(route, undefined, [{ number: '1234.56.78901', subject: 'privat' }]);
  assert.deepEqual((await a.s.accounts()).map((x) => [x.number, x.name, x.subject]), [['1234.56.78901', 'Konto', 'privat']]);
  const b = fakeBank(route, undefined, CONFIG); // the configured card is then missing
  await assert.rejects(b.s.accounts(), /500/);
});

test('deposit transactions: detail calls stop after 3 failures in a row; a lost session fails the fetch', async () => {
  const list = { status: 200, body: { transactions: [1, 2, 3, 4, 5].map((n) => depRow(n, noon('2026-11-0' + n))) } };
  const a = fakeBank((u) => (u.pathname.endsWith('/details/classified') ? { status: 503 } : u.pathname.endsWith('/transactions/classified') ? list : undefined));
  const rows = await a.s.transactions('1234.56.78901', '2026-11-01', '2026-11-30');
  assert.equal(rows.filter((t) => t.detailsMissing).length, 5);
  assert.equal(listCalls(a.calls, '/details/classified').length, 3);
  const b = fakeBank((u) => (u.pathname.endsWith('/details/classified') ? { status: 0, type: 'opaqueredirect' } : u.pathname.endsWith('/transactions/classified') ? list : undefined));
  await assert.rejects(b.s.transactions('1234.56.78901', '2026-11-01', '2026-11-30'), /^Error: Not logged in\.$/);
});

test('card transactions: 2-month windows, links.first skips older windows, no detail calls', async () => {
  const { s, calls } = fakeBank((u) => {
    if (u.pathname === `${API}/credit/accounts/123456/transactions`) {
      const from = u.searchParams.get('fromDate')!;
      const rows = from === '2026-09-01' ? [cardRow('1-1', '2026-09-05', 'PURCHASE', amt('-10')), cardRow('1-1', '2026-09-05', 'PURCHASE', amt('-10'))]
        : from === '2026-07-01' ? [cardRow('1-2', '2026-08-20', 'PAYMENT', amt('500')), cardRow('1-3', '2026-07-30', 'PURCHASE', amt('-1'))] : [];
      return { status: 200, body: { transactions: rows, links: { first: '/personal/banking/credit/accounts/123456/transactions?startDate=2026-08-15&endDate=2026-10-15' } } };
    }
    return undefined;
  });
  const rows = await s.transactions('1234567890', '2026-01-01', '2026-10-31');
  const froms = listCalls(calls, '/credit/accounts/123456/transactions?').map((c) => new URL(`https://x${c}`).searchParams.get('fromDate'));
  assert.deepEqual(froms, ['2026-09-01', '2026-07-01']);
  assert.deepEqual(rows.map((t) => [t.id, t.amount]), [['1-1', -10], ['1-2', 500], ['1-3', -1]]);
  assert.equal(listCalls(calls, 'authorizations').length, 0); // the period ends before today
  assert.equal(listCalls(calls, '/transactions/1-').length, 0); // no card detail calls
  // A period wholly before the card's first data: no call at all.
  const before = calls.length;
  assert.deepEqual(await s.transactions('1234567890', '2020-01-01', '2020-12-31'), []);
  assert.equal(calls.length - before, 1); // only the session probe
});

test('card transactions: reservations read when the period reaches today', async () => {
  const today = osloDay(Date.now());
  const { s, calls } = fakeBank((u) => {
    if (u.pathname.endsWith('/transactions/authorizations')) return { status: 200, body: { authorizations: [{ authorizationId: 'A9', transactionDate: today, billingAmount: amt('99', '50') }, { odd: true }] } };
    if (u.pathname === `${API}/credit/accounts/123456/transactions`) return { status: 200, body: { transactions: [], links: {} } };
    return undefined;
  });
  const rows = await s.transactions('1234567890', today, today);
  assert.equal(listCalls(calls, 'authorizations').length, 1);
  assert.deepEqual(rows.map((t) => [t.id, t.amount, t.reservation]), [['authorization-A9', -99.5, true]]);
});
