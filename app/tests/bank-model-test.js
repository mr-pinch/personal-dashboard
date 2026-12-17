// Unit tests for src/frontend/bank-model.js. Run: node tests/bank-model-test.js
'use strict';

const assert = require('assert');
const m = require('../src/frontend/bank-model.js');

let failures = 0;
function test(name, fn) {
    try {
        fn();
        console.log('ok   ' + name);
    } catch (error) {
        failures++;
        console.log('FAIL ' + name + '\n     ' + error.message.replace(/\n/g, '\n     '));
    }
}

const ev = (type, extra) => Object.assign({ time: '2026-01-01T10:00:00Z', type: type }, extra || {});

test('bankid-waiting shows the reference word', () => {
    const job = { state: 'running', events: [ev('started'), ev('bankid-waiting', { referenceWord: 'blå hest' })] };
    assert.deepStrictEqual(m.jobSummary(job), {
        text: 'Approve in BankID', referenceWord: 'blå hest', input: null, done: false, failed: false,
    });
});
test('failed job carries its message', () => {
    const job = { state: 'failed', events: [ev('started'), ev('failed', { message: 'Login timed out.' })] };
    const s = m.jobSummary(job);
    assert.strictEqual(s.failed, true);
    assert.strictEqual(s.done, true);
    assert.strictEqual(s.text, 'Login timed out.');
    assert.strictEqual(s.referenceWord, null);
});
test('input-needed sets input and uses the prompt', () => {
    const job = { state: 'running', events: [ev('input-needed', { kind: 'password', prompt: 'Personlig BankID-passord' })] };
    const s = m.jobSummary(job);
    assert.deepStrictEqual(s.input, { kind: 'password', prompt: 'Personlig BankID-passord' });
    assert.strictEqual(s.text, 'Personlig BankID-passord');
    assert.strictEqual(s.done, false);
});
test('input is not offered once the job ended', () => {
    const job = { state: 'failed', events: [ev('input-needed', { kind: 'text', prompt: 'X' }), ev('failed', { message: 'No input within 2 minutes.' })] };
    assert.strictEqual(m.jobSummary(job).input, null);
});
test('done job', () => {
    const s = m.jobSummary({ state: 'done', events: [ev('started'), ev('done')] });
    assert.strictEqual(s.done, true);
    assert.strictEqual(s.failed, false);
    assert.strictEqual(s.text, 'Done');
});
test('progress message and no events', () => {
    assert.strictEqual(m.jobSummary({ state: 'running', events: [ev('progress', { message: 'Opening bank' })] }).text, 'Opening bank');
    assert.strictEqual(m.jobSummary({ state: 'queued', events: [] }).text, 'Queued');
});
test('sessionText logged in', () => {
    const conn = { state: 'logged-in', session: { loggedIn: true, expiresAt: 1000 + 720 } };
    assert.strictEqual(m.sessionText(conn, 1000), 'Logged in, expires in 12 min');
});
test('sessionText logged in without expiry, logged out, unknown', () => {
    assert.strictEqual(m.sessionText({ state: 'logged-in', session: null }, 1000), 'Logged in');
    assert.strictEqual(m.sessionText({ state: 'logged-out', session: null }, 1000), 'Logged out');
    assert.strictEqual(m.sessionText({ state: 'unknown', session: null }, 1000), 'Unknown (checking…)');
});
test('sessionText worker down shows last known', () => {
    const conn = { state: 'unknown', session: null };
    assert.strictEqual(m.sessionText(conn, 1000, { workerUp: false, lastKnown: 'Logged out' }), 'Worker down, last known: Logged out');
    assert.strictEqual(m.sessionText({ state: 'logged-in', session: null }, 1000, { workerUp: false }), 'Worker down, last known: Logged in');
    // The status API: state unknown, the saved state in lastKnownState.
    assert.strictEqual(m.sessionText(conn, 1000, { workerUp: false, lastKnown: 'logged-in' }), 'Worker down, last known: Logged in');
    assert.strictEqual(m.sessionText(conn, 1000, { workerUp: false, lastKnown: 'logged-out' }), 'Worker down, last known: Logged out');
    assert.strictEqual(m.sessionText(conn, 1000, { workerUp: false, lastKnown: 'unknown' }), 'Worker down, last known: unknown');
});
test('formatAmount', () => {
    assert.strictEqual(m.formatAmount(-12.5), '-12.50');
    assert.strictEqual(m.formatAmount(1234), '1234.00');
    assert.strictEqual(m.formatAmount('x'), 'x');
});
test('signoutResultText', () => {
    assert.strictEqual(m.signoutResultText({ connection: 'examplebank', logout: 'ok', cleared: true, loggedIn: null }),
        'examplebank: logout ok, cleared yes, logged in: could not check');
    assert.strictEqual(m.signoutResultText({ connection: 'b', logout: 'failed', cleared: false, loggedIn: false }),
        'b: logout failed, cleared no, logged in: no');
});

test('bankCoverage merges overlapping and adjacent fetched periods, newest first', () => {
    const f = (from, to) => ({ from: from, to: to });
    assert.deepStrictEqual(m.bankCoverage([]), []);
    assert.deepStrictEqual(m.bankCoverage([f('2026-01-01', '2026-01-31'), f('2026-01-15', '2026-02-10'), f('2026-02-11', '2026-02-20'), f('2025-06-01', '2025-06-30')]),
        [f('2026-01-01', '2026-02-20'), f('2025-06-01', '2025-06-30')]);
    assert.deepStrictEqual(m.bankCoverage([f('2026-03-01', '2026-03-31'), f('2026-03-05', '2026-03-10')]), [f('2026-03-01', '2026-03-31')]);
    assert.deepStrictEqual(m.bankCoverage([{ from: 'x', to: '2026-01-01' }, f('2026-01-01', '2026-01-02')]), [f('2026-01-01', '2026-01-02')]);
});

test('bankFetchRange: last 30 days, last 12 months, all history', () => {
    const today = new Date('2026-11-29T10:00:00Z');
    assert.deepStrictEqual(m.bankFetchRange('30d', today), { from: '2026-10-30', to: '2026-11-29' });
    assert.deepStrictEqual(m.bankFetchRange('12m', today), { from: '2025-11-29', to: '2026-11-29' });
    assert.deepStrictEqual(m.bankFetchRange('all', today), { from: '2000-01-01', to: '2026-11-29' });
});

test('bankTxEmptyText: nothing fetched vs fetched but empty', () => {
    assert.strictEqual(m.bankTxEmptyText([]), 'No transactions saved. Fetch them on the Banking page first.');
    assert.strictEqual(m.bankTxEmptyText([{ from: '2026-10-30', to: '2026-11-29' }]), 'No transactions in the fetched periods.');
});

test('bankBadge: one per state', () => {
    assert.deepStrictEqual(m.bankBadge('logged-in'), { cls: 'in', text: 'Logged in' });
    assert.deepStrictEqual(m.bankBadge('logged-out'), { cls: 'out', text: 'Logged out' });
    assert.deepStrictEqual(m.bankBadge('unknown'), { cls: 'unknown', text: 'Unknown' });
    assert.deepStrictEqual(m.bankBadge(undefined), { cls: 'unknown', text: 'Unknown' });
});

test('bankSessionDetail: expiry only, worker-down text whole', () => {
    const now = 1000000;
    assert.strictEqual(m.bankSessionDetail({ state: 'logged-in', session: { expiresAt: now + 600 } }, now), 'Session expires in 10 min');
    assert.strictEqual(m.bankSessionDetail({ state: 'logged-in', session: { expiresAt: now - 1 } }, now), 'Session expired');
    assert.strictEqual(m.bankSessionDetail({ state: 'logged-in', session: null }, now), '');
    assert.strictEqual(m.bankSessionDetail({ state: 'logged-out' }, now), '');
    assert.strictEqual(m.bankSessionDetail({ state: 'unknown' }, now, { workerUp: false, lastKnown: 'logged-in' }), 'Worker down, last known: Logged in');
});

test('formatMoney: grouping, decimals, minus sign', () => {
    assert.strictEqual(m.formatMoney(12345.67), '12 345.67');
    assert.strictEqual(m.formatMoney(-4821.3), '−4 821.30');
    assert.strictEqual(m.formatMoney(250000), '250 000.00');
    assert.strictEqual(m.formatMoney(999), '999.00');
    assert.strictEqual(m.formatMoney(-0.001), '0.00');
    assert.strictEqual(m.formatMoney(1234567.5), '1 234 567.50');
    assert.strictEqual(m.formatMoney('n/a'), 'n/a');
});

test('bankTxTotals: in, out and net without float drift', () => {
    assert.deepStrictEqual(m.bankTxTotals([{ amount: 0.1 }, { amount: 0.2 }, { amount: -0.3 }, { amount: 'x' }]), { count: 4, in: 0.3, out: -0.3, net: 0 });
    assert.deepStrictEqual(m.bankTxTotals([]), { count: 0, in: 0, out: 0, net: 0 });
});

test('bankTxMonths: groups consecutive months in order', () => {
    const rows = [{ date: '2026-11-28', amount: -10 }, { date: '2026-11-02', amount: 100 }, { date: '2026-10-31', amount: -5 }, { date: 'bad', amount: 1 }];
    const g = m.bankTxMonths(rows);
    assert.deepStrictEqual(g.map((x) => [x.month, x.label, x.rows.length]), [['2026-11', 'November 2026', 2], ['2026-10', 'October 2026', 1], ['', 'Other', 1]]);
    assert.deepStrictEqual(g[0].totals, { count: 2, in: 100, out: -10, net: 90 });
});

test('auditTime, auditDetailsText, auditOutcomeClass', () => {
    assert.strictEqual(m.auditTime('2026-11-29T09:45:30.123Z'), '2026-11-29 09:45:30');
    assert.strictEqual(m.auditTime('weird'), 'weird');
    assert.strictEqual(m.auditDetailsText({}), '');
    assert.strictEqual(m.auditDetailsText(null), '');
    assert.strictEqual(m.auditDetailsText({ files: 3 }), '{"files":3}');
    assert.strictEqual(m.auditDetailsText([]), '[]');
    assert.strictEqual(m.auditOutcomeClass('ok'), 'ok');
    assert.strictEqual(m.auditOutcomeClass('failed'), 'bad');
    assert.strictEqual(m.auditOutcomeClass('refused'), 'bad');
    assert.strictEqual(m.auditOutcomeClass('started'), 'other');
});

const NOW = Date.parse('2026-11-29T12:00:00Z');
const fetchEntry = (over) => Object.assign({
    fetches: [{ from: '2000-01-01', to: '2026-11-29', fetchedAt: '2026-11-29T11:40:00.000Z', count: 3 }],
    coverage: [{ from: '2000-01-01', to: '2026-11-29' }],
    historyComplete: true, lastFetchedAt: '2026-11-29T11:40:00.000Z', missing: [],
}, over || {});
test('bankAgo', () => {
    assert.strictEqual(m.bankAgo('2026-11-29T11:59:30Z', NOW), 'just now');
    assert.strictEqual(m.bankAgo('2026-11-29T11:40:00Z', new Date(NOW)), '20 min ago');
    assert.strictEqual(m.bankAgo('2026-11-29T07:00:00Z', NOW), '5 h ago');
    assert.strictEqual(m.bankAgo('2026-11-28T11:00:00Z', NOW), '1 day ago');
    assert.strictEqual(m.bankAgo('2026-09-01T11:00:00Z', NOW), '2026-09-01');
    assert.strictEqual(m.bankAgo('nope', NOW), 'nope');
});
test('bankFetchStatus: never fetched', () => {
    assert.deepStrictEqual(m.bankFetchStatus(undefined, NOW), { state: 'never', text: 'Never fetched' });
    assert.deepStrictEqual(m.bankFetchStatus(fetchEntry({ fetches: [] }), NOW), { state: 'never', text: 'Never fetched' });
});
test('bankFetchStatus: up to date', () => {
    assert.deepStrictEqual(m.bankFetchStatus(fetchEntry(), NOW), { state: 'ok', text: 'Up to date through 2026-11-29, fetched 20 min ago' });
});
test('bankFetchStatus: history missing (its gap not repeated), other gaps listed', () => {
    const s = m.bankFetchStatus(fetchEntry({
        historyComplete: false,
        coverage: [{ from: '2026-08-01', to: '2026-11-29' }, { from: '2025-01-01', to: '2026-06-30' }],
        missing: [{ from: '2000-01-01', to: '2024-12-31' }, { from: '2026-07-01', to: '2026-07-31' }],
    }), NOW);
    assert.deepStrictEqual(s, { state: 'missing', text: 'History before 2025-01-01 missing · Gaps: 2026-07-01 – 2026-07-31 · last fetched 20 min ago' });
});
test('bankFetchStatus: many gaps are cut at three', () => {
    const gap = (d) => ({ from: '2020-0' + d + '-01', to: '2020-0' + d + '-02' });
    const s = m.bankFetchStatus(fetchEntry({ missing: [gap(1), gap(3), gap(5), gap(7)], lastFetchedAt: null }), NOW);
    assert.strictEqual(s.text, 'Gaps: 2020-01-01 – 2020-01-02, 2020-03-01 – 2020-03-02, 2020-05-01 – 2020-05-02 (+1 more)');
});
test('bankJobAccount: transactions params, sync progress, failed account', () => {
    assert.strictEqual(m.bankJobAccount('transactions', { account: '1234.56.7890x' }, { state: 'running', events: [] }), '1234.56.7890x');
    assert.strictEqual(m.bankJobAccount('transactions', { account: '1234.56.7890x' }, { state: 'queued', events: [] }), null);
    assert.strictEqual(m.bankJobAccount('login', {}, { events: [] }), null);
    const job = { events: [ev('started'), ev('progress', { message: 'a', data: { account: '1234.56.7890x', from: '2000-01-01', to: '2026-11-29', n: 1, of: 2 } })] };
    assert.strictEqual(m.bankJobAccount('sync', {}, job), '1234.56.7890x');
    job.events.push(ev('progress', { message: 'b', data: { account: '1234.56.7890x', error: 'Nope.' } }));
    assert.strictEqual(m.bankJobAccount('sync', {}, job), null);
    assert.strictEqual(m.bankJobAccount('sync', {}, { events: [ev('started')] }), null);
});
test('bankSyncResultLines', () => {
    assert.deepStrictEqual(m.bankSyncResultLines({ accounts: [
        { account: '1234.56.7890x', periods: 2, fetched: 2, transactions: 14, failed: [] },
        { account: '1234.56.7890y', periods: 1, fetched: 0, transactions: 0, failed: [{ from: '2026-11-01', to: '2026-11-29', error: 'The bank answered 500.' }], error: 'The bank answered 500.' },
        { account: '1234.56.7890z', periods: 3, fetched: 2, transactions: 5, failed: [{ from: '2025-01-01', to: '2025-12-31', error: 'Too many pages.' }], error: 'Too many pages.' },
    ] }), ['1 of 3 accounts fully fetched: 4 periods, 19 transactions', '1234.56.7890y failed: The bank answered 500.',
        '1234.56.7890z: 1 of 3 periods failed: Too many pages.']);
    assert.deepStrictEqual(m.bankSyncResultLines(null), ['0 of 0 accounts fully fetched: 0 periods, 0 transactions']);
});
test('demoDigits masks digits only', () => {
    assert.strictEqual(m.demoDigits('1234.56.78901'), '■■■■.■■.■■■■■');
    assert.strictEqual(m.demoDigits(m.formatMoney(-12345.67)), '−■■\u202f■■■.■■');
    assert.strictEqual(m.demoDigits('+' + m.formatMoney(42150)), '+■■\u202f■■■.■■');
    assert.strictEqual(m.demoDigits('NOK'), 'NOK');
    assert.strictEqual(m.demoDigits(5), '■');
});
test('demoText masks all but whitespace', () => {
    assert.strictEqual(m.demoText('REMA 1000 Storgata'), '■■■■ ■■■■ ■■■■■■■■');
    assert.strictEqual(m.demoText('Vipps *Kari N.'), '■■■■■ ■■■■■ ■■');
    assert.strictEqual(m.demoText('Lønn  ÆØÅ'), '■■■■  ■■■');
    assert.strictEqual(m.demoText(''), '');
});
test('demoScrub hides account numbers and amounts, keeps dates and counts', () => {
    assert.strictEqual(m.demoScrub('Brukskonto 1234.56.78901: 2026-01-01 – 2026-11-29 (1 of 3)', ['1234.56.78901']),
        'Brukskonto ■■■■.■■.■■■■■: 2026-01-01 – 2026-11-29 (1 of 3)');
    assert.strictEqual(m.demoScrub('Konto 12-34 failed', ['12-34']), 'Konto ■■-■■ failed');
    assert.strictEqual(m.demoScrub('{"account":"1234 56 78901","n":3}'), '{"account":"■■■■ ■■ ■■■■■","n":3}');
    assert.strictEqual(m.demoScrub('{"account":"12345678901"}'), '{"account":"■■■■■■■■■■■"}');
    assert.strictEqual(m.demoScrub('{"amount":-1234.5,"b":"12 345.67"}'), '{"amount":-■■■■.■,"b":"■■ ■■■.■■"}');
    assert.strictEqual(m.demoScrub('2026-11-29 09:45:30 The bank answered 500.'), '2026-11-29 09:45:30 The bank answered 500.');
    assert.strictEqual(m.demoScrub(null), 'null');
});

test('sessionText: a kept-alive session shows the 4 h deadline, not the idle timer', () => {
    const now = Date.parse('2026-11-29T13:00:00Z') / 1000;
    const deadline = '2026-11-29T16:28:00Z';
    const hhmm = new Date(deadline).toTimeString().substring(0, 5);
    const conn = { state: 'logged-in', session: { expiresAt: now + 240 }, deadline: deadline };
    assert.strictEqual(m.sessionText(conn, now), 'Logged in, kept alive until ' + hhmm + ' (session limit)');
    assert.strictEqual(m.bankSessionDetail(conn, now), 'Session kept alive until ' + hhmm + ' (session limit)');
    assert.strictEqual(m.sessionText(Object.assign({}, conn, { deadline: '2026-11-29T12:00:00Z' }), now), 'Logged in, expires in 4 min');
    assert.strictEqual(m.sessionText(Object.assign({}, conn, { deadline: null }), now), 'Logged in, expires in 4 min');
});

test('bankJobAccount: a sync on its eFaktura step is on no account', () => {
    const job = { state: 'running', events: [ev('progress', { data: { account: '1234.56.7890x' } }),
        ev('progress', { message: 'eFaktura: 3 found, 2 to save', data: { eFaktura: true } })] };
    assert.strictEqual(m.bankJobAccount('sync', {}, job), null);
});

const inv = (extra) => Object.assign({ eInvoiceId: 'ef-1', sender: { name: 'Fake Strøm AS', orgNo: '999999991' }, amount: 1234.5,
    currency: 'NOK', dueDate: '2026-12-20', kid: '0000000012345', creditAccount: '1234.56.78990', status: 'UNPAID',
    source: { host: 'fakebank.test', kind: 'pdf' }, subject: null, subjectBy: null, filed: false, documents: ['pdf'],
    payFrom: null, payFromProblem: 'No subject yet' }, extra || {});

test('efLocalDay: the local calendar day', () => {
    assert.strictEqual(m.efLocalDay(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
    assert.strictEqual(m.efLocalDay(new Date(2026, 11, 31, 0, 1)), '2026-12-31');
});
test('efUnpaid: only paid/processed/deleted statuses count as done', () => {
    assert.strictEqual(m.efUnpaid(inv()), true);
    assert.strictEqual(m.efUnpaid(inv({ status: 'Unpaid' })), true);
    assert.strictEqual(m.efUnpaid(inv({ status: null })), true);
    assert.strictEqual(m.efUnpaid(inv({ status: 'New' })), true);
    assert.strictEqual(m.efUnpaid(inv({ status: 'Processed' })), false);
    assert.strictEqual(m.efUnpaid(inv({ status: 'PAID' })), false);
    assert.strictEqual(m.efUnpaid(inv({ status: 'Deleted' })), false);
});
test('efDueState: overdue, due within 7 days, later, none', () => {
    const today = '2026-12-07';
    assert.strictEqual(m.efDueState(inv({ dueDate: '2026-12-06' }), today), 'overdue');
    assert.strictEqual(m.efDueState(inv({ dueDate: '2026-11-01' }), today), 'overdue');
    assert.strictEqual(m.efDueState(inv({ dueDate: '2026-12-07' }), today), 'soon');
    assert.strictEqual(m.efDueState(inv({ dueDate: '2026-12-14' }), today), 'soon');
    assert.strictEqual(m.efDueState(inv({ dueDate: '2026-12-15' }), today), 'later');
    assert.strictEqual(m.efDueState(inv({ dueDate: '2027-01-05' }), '2026-12-31'), 'soon');
    assert.strictEqual(m.efDueState(inv({ dueDate: null }), today), 'none');
    assert.strictEqual(m.efDueState(inv({ dueDate: 'soon' }), today), 'none');
    assert.strictEqual(m.efDueState(inv({ dueDate: '2026-12-01', status: 'Processed' }), today), 'none');
});
test('efFilter and efCounts: all, needs subject, unpaid', () => {
    const list = [inv({ eInvoiceId: 'a' }), inv({ eInvoiceId: 'b', subject: 'firma' }), inv({ eInvoiceId: 'c', status: 'Processed' })];
    assert.deepStrictEqual(m.efFilter(list, 'all').map((i) => i.eInvoiceId), ['a', 'b', 'c']);
    assert.deepStrictEqual(m.efFilter(list, 'subject').map((i) => i.eInvoiceId), ['a', 'c']);
    assert.deepStrictEqual(m.efFilter(list, 'unpaid').map((i) => i.eInvoiceId), ['a', 'b']);
    assert.deepStrictEqual(m.efFilter(list, 'bogus').map((i) => i.eInvoiceId), ['a', 'b', 'c']);
    assert.deepStrictEqual(m.efCounts(list), { all: 3, subject: 2, unpaid: 2 });
    assert.deepStrictEqual(m.efCounts(null), { all: 0, subject: 0, unpaid: 0 });
});
test('efPaysFromText: bank, account name and (masked) number, chosen, or the problem', () => {
    const mask = (t) => t.replace(/\d/g, '■');
    const ok = inv({ subject: 'firma', payFrom: { connection: 'b', number: '1234.56.78903', name: 'Fake firma', chosen: false }, payFromProblem: null });
    assert.deepStrictEqual(m.efPaysFromText(ok), { problem: false, text: 'Pays from: b · Fake firma 1234.56.78903' });
    const chosen = inv({ subject: 'firma', payFrom: { connection: 'b', number: '1234.56.78903', name: 'Fake firma', chosen: true }, payFromProblem: null });
    assert.deepStrictEqual(m.efPaysFromText(chosen), { problem: false, text: 'Pays from: b · Fake firma 1234.56.78903 (chosen)' });
    assert.deepStrictEqual(m.efPaysFromText(chosen, mask), { problem: false, text: 'Pays from: b · Fake firma ■■■■.■■.■■■■■ (chosen)' });
    assert.deepStrictEqual(m.efPaysFromText(inv({ payFrom: { connection: 'a', number: '1234.56.78903', name: null } }), mask), { problem: false, text: 'Pays from: a · ■■■■.■■.■■■■■' });
    assert.deepStrictEqual(m.efPaysFromText(inv()), { problem: true, text: 'No subject yet' });
    assert.deepStrictEqual(m.efPaysFromText(inv({ subject: 'firma2', payFromProblem: 'No account for firma2 in any bank' })),
        { problem: true, text: 'No account for firma2 in any bank' });
    assert.deepStrictEqual(m.efPaysFromText(inv({ payFromProblem: null })), { problem: true, text: 'No paying account' });
});
test('efPayFromOptionText: bank · name number, the default marked, masked', () => {
    const opt = { connection: 'b', number: '1234.56.78903', name: 'Fake firma', default: true };
    assert.strictEqual(m.efPayFromOptionText(opt), 'b · Fake firma 1234.56.78903 — default');
    assert.strictEqual(m.efPayFromOptionText(Object.assign({}, opt, { default: false })), 'b · Fake firma 1234.56.78903');
    assert.strictEqual(m.efPayFromOptionText(opt, m.demoDigits), 'b · Fake firma ■■■■.■■.■■■■■ — default');
    assert.strictEqual(m.efPayFromOptionText({ connection: 'a', number: '1234.56.78901', name: null, default: false }), 'a · 1234.56.78901');
});
test('efPayFromLost: the chosen account is no longer set up', () => {
    assert.strictEqual(m.efPayFromLost(inv({ subject: 'firma', payFrom: null, payFromProblem: 'The chosen account is no longer set up for firma: choose again' })), true);
    assert.strictEqual(m.efPayFromLost(inv({ subject: 'firma', payFrom: null, payFromProblem: 'No account for firma in any bank' })), false);
    assert.strictEqual(m.efPayFromLost(inv({ subject: 'firma', payFrom: { connection: 'b', number: '1234.56.78903', name: 'Fake firma', chosen: true }, payFromProblem: null })), false);
    assert.strictEqual(m.efPayFromLost(inv()), false);
});
test('efBanksText: the banks that list it, the saving bank first', () => {
    assert.strictEqual(m.efBanksText(inv({ connection: 'storebrand', banks: { sparebank1: {}, storebrand: {} } })), 'In: storebrand, sparebank1');
    assert.strictEqual(m.efBanksText(inv({ connection: 'storebrand', banks: { storebrand: {} } })), 'In: storebrand');
    assert.strictEqual(m.efBanksText(inv({ connection: 'storebrand' })), 'In: storebrand');
    assert.strictEqual(m.efBanksText(inv({ connection: null })), '');
});
test('efMismatchText: what the banks disagree on, masked in demo mode', () => {
    const two = inv({ connection: 'storebrand', bankMismatch: [{ field: 'amount', values: { storebrand: 1234.5, sparebank1: 1300 } }] });
    assert.strictEqual(m.efMismatchText(two), 'Banks disagree: amount 1 234,50 kr (storebrand) / 1 300 kr (sparebank1)');
    assert.strictEqual(m.efMismatchText(two, m.demoDigits), 'Banks disagree: amount ■ ■■■,■■ kr (storebrand) / ■ ■■■ kr (sparebank1)');
    const more = inv({ bankMismatch: [{ field: 'dueDate', values: { a: '2026-12-20', b: '2026-12-21' } },
        { field: 'kid', values: { a: '0000000012345', b: null } }, { field: 'creditAccount', values: { a: '12345678990', b: '1234.56.78991' } }] });
    assert.strictEqual(m.efMismatchText(more), 'Banks disagree: due date 2026-12-20 (a) / 2026-12-21 (b); KID 0000000012345 (a) / — (b); '
        + 'to account 1234.56.78990 (a) / 1234.56.78991 (b)');
    assert.ok(!/\d/.test(m.efMismatchText(inv({ bankMismatch: more.bankMismatch.slice(1) }), m.demoDigits)), 'no digit in demo mode');
    assert.strictEqual(m.efMismatchText(inv({ bankMismatch: [] })), '');
    assert.strictEqual(m.efMismatchText(inv()), '');
});
test('efBankFilter: by pay-from bank, all', () => {
    const list = [inv({ eInvoiceId: 'a', payFrom: { connection: 'a' } }), inv({ eInvoiceId: 'b', payFrom: { connection: 'b' } }), inv({ eInvoiceId: 'c' })];
    assert.deepStrictEqual(m.efBankFilter(list, 'all').map((i) => i.eInvoiceId), ['a', 'b', 'c']);
    assert.deepStrictEqual(m.efBankFilter(list, 'b').map((i) => i.eInvoiceId), ['b']);
    assert.deepStrictEqual(m.efBankFilter(list, 'x'), []);
    assert.deepStrictEqual(m.efBankFilter(null, 'all'), []);
});
test('efDocState: pdf, printed, snapshot, no handler, not saved, missing', () => {
    assert.deepStrictEqual(m.efDocState(inv()), { cls: 'ok', text: 'PDF', title: 'Saved as PDF from fakebank.test' });
    assert.deepStrictEqual(m.efDocState(inv({ source: { host: 'efaktura.mastercard.no', kind: 'html-print' } })),
        { cls: 'ok', text: 'Printed', title: 'Printed to PDF from efaktura.mastercard.no' });
    assert.deepStrictEqual(m.efDocState(inv({ source: { host: 'x.test', kind: 'html-snapshot' }, documents: ['png', 'mhtml'] })),
        { cls: 'info', text: 'Snapshot', title: 'Saved as a picture and page snapshot (printing failed) from x.test' });
    assert.deepStrictEqual(m.efDocState(inv({ source: { host: 'unknown.test', kind: 'none', note: 'No handler for this site.' }, documents: ['png', 'html'] })),
        { cls: 'warn', text: 'No handler', title: 'No handler for this site. (unknown.test)' });
    assert.deepStrictEqual(m.efDocState(inv({ source: { host: 'fair24.no', kind: 'none', note: 'No PDF download came.' }, documents: ['png'] })),
        { cls: 'warn', text: 'Not saved', title: 'No PDF download came. (fair24.no) Tried again on the next fetch.' });
    assert.deepStrictEqual(m.efDocState(inv({ documents: [] })), { cls: 'bad', text: 'Attention', title: 'The saved document is missing.' });
    assert.deepStrictEqual(m.efDocState(inv({ source: null, documents: [] })), { cls: 'bad', text: 'Attention', title: 'The saved document is missing.' });
});
test('multi-document invoices: one option per document (PDF, by index, titled), state counts them', () => {
    const multi = inv({ source: { host: 'edok.ec.evry.com', kind: 'html-print' }, documents: ['pdf'],
        documentList: [{ index: 0, title: 'Faktura side', kind: 'html-print' }, { index: 1, title: 'Forsikringsdokumenter', kind: 'pdf' }, { index: 2, title: '', kind: 'pdf' }] });
    assert.deepStrictEqual(m.efOpenOptions(multi), [
        { format: 'pdf', doc: 0, label: 'Faktura side', mode: 'blob' },
        { format: 'pdf', doc: 1, label: 'Forsikringsdokumenter', mode: 'blob' },
        { format: 'pdf', doc: 2, label: 'Document 3', mode: 'blob' },
    ]);
    assert.deepStrictEqual(m.efDocState(multi), { cls: 'ok', text: '3 documents', title: 'The page printed to PDF from edok.ec.evry.com and 2 linked documents' });
    assert.deepStrictEqual(m.efOpenOptions(inv({ documentList: [] })), [{ format: 'pdf', label: 'PDF', mode: 'blob' }]);
});

test('efOpenOptions: PDF and PNG as blobs, HTML only sandboxed, never MHTML', () => {
    assert.deepStrictEqual(m.efOpenOptions(inv()), [{ format: 'pdf', label: 'PDF', mode: 'blob' }]);
    assert.deepStrictEqual(m.efOpenOptions(inv({ documents: ['png', 'html'] })),
        [{ format: 'png', label: 'Picture', mode: 'blob' }, { format: 'html', label: 'Page', mode: 'sandbox' }]);
    assert.deepStrictEqual(m.efOpenOptions(inv({ documents: ['png', 'mhtml'] })), [{ format: 'png', label: 'Picture', mode: 'blob' }]);
    assert.deepStrictEqual(m.efOpenOptions(inv({ documents: undefined })), []);
});
test('efSrcdoc: the saved page gets a no-network, no-script CSP first', () => {
    const out = m.efSrcdoc('<html><script>alert(1)</script></html>');
    assert.ok(out.startsWith('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'">'));
    assert.ok(out.endsWith('<html><script>alert(1)</script></html>'));
    assert.strictEqual(m.efSrcdoc(null), m.efSrcdoc(''));
});
test('efResultLines: counts, then each failed or attention invoice', () => {
    assert.deepStrictEqual(m.efResultLines({ found: 3, saved: 1, skipped: 2, failed: 0, none: 1, attention: 0, invoices: [] }),
        ['eFaktura: 3 found, 1 saved (1 without a document), 2 saved before']);
    assert.deepStrictEqual(m.efResultLines({ found: 2, saved: 0, skipped: 1, failed: 1, none: 0, attention: 1, invoices: [
        { eInvoiceId: 'a', sender: 'Fake Strøm AS', outcome: 'failed', error: 'Timed out saving the invoice.' },
        { eInvoiceId: 'b', sender: { name: 'Fake Vann' }, outcome: 'skipped', error: 'The saved metadata cannot be read: check it by hand.' },
        { eInvoiceId: 'c', sender: 'Ok AS', outcome: 'saved', kind: 'pdf' },
    ] }), ['eFaktura: 2 found, 0 saved, 1 saved before, 1 failed, 1 needs attention',
        'Fake Strøm AS: Timed out saving the invoice.', 'Fake Vann: The saved metadata cannot be read: check it by hand.']);
    assert.deepStrictEqual(m.efResultLines({ error: 'Not logged in.' }), ['eFaktura failed: Not logged in.']);
    assert.deepStrictEqual(m.efResultLines(null), []);
});

test('efUnpaid / efPaidBadge: the list\'s paid flag wins over the status word', () => {
    assert.strictEqual(m.efUnpaid(inv({ status: 'Unpaid', paid: false })), true);
    assert.strictEqual(m.efUnpaid(inv({ status: 'Processed', paid: true })), false);
    assert.strictEqual(m.efUnpaid(inv({ status: 'Weird', paid: true })), false);
    assert.deepStrictEqual(m.efPaidBadge(inv({ status: 'UNPAID', paid: false })), { text: 'Not paid', title: 'Bank status: UNPAID', paid: false });
    assert.deepStrictEqual(m.efPaidBadge(inv({ status: 'Processed', paid: true })), { text: 'Paid', title: 'Bank status: Processed', paid: true });
    assert.deepStrictEqual(m.efPaidBadge(inv({ status: null, paid: true })), { text: 'Paid', title: 'No status from the bank', paid: true });
    assert.deepStrictEqual(m.efPaidBadge(inv({ status: 'Processed' })), { text: 'Processed', title: '', paid: true });
    assert.deepStrictEqual(m.efPaidBadge(inv({ status: null })), { text: 'No status', title: '', paid: false });
});
test('efJobProgress: "Saving in progress" while running, "Done" with counts after', () => {
    const counts = (o) => Object.assign({ found: 9, toSave: 7, saved: 2, savedWithoutDocument: 1, failed: 0, savedBefore: 2, statusUpdated: 0 }, o || {});
    const ev = (message, c) => ({ type: 'progress', message, data: { eFaktura: true, counts: c } });
    const running = { state: 'running', events: [{ type: 'started' }, ev('eFaktura: 9 found, 7 to save', counts({ saved: 0, savedWithoutDocument: 0 })),
        ev('Fake Strøm AS: saved (pdf) 1 of 7', counts({ saved: 1, savedWithoutDocument: 0 })), ev('Fake Ukjent AS: saved (none) 2 of 7', counts())] };
    assert.deepStrictEqual(m.efJobProgress('efaktura', running),
        { text: 'Saving in progress: 9 found, 2 of 7 saved (1 without a document), 2 saved before', detail: 'Fake Ukjent AS: saved (none) 2 of 7' });
    assert.deepStrictEqual(m.efJobProgress('efaktura', { state: 'running', events: [ev('eFaktura: 9 found, 7 to save', counts({ saved: 0, savedWithoutDocument: 0 }))] }),
        { text: 'Saving in progress: 9 found, 0 of 7 saved, 2 saved before', detail: null });
    assert.strictEqual(m.efJobProgress('efaktura', { state: 'running', events: [ev('x', counts({ failed: 1, statusUpdated: 2 }))] }).text,
        'Saving in progress: 9 found, 2 of 7 saved (1 without a document), 2 saved before, 1 failed, 2 updated');
    assert.deepStrictEqual(m.efJobProgress('efaktura', { state: 'done', events: running.events, result: { found: 9, saved: 7, none: 3, skipped: 2, failed: 0, attention: 0, statusUpdated: 0, invoices: [] } }),
        { text: 'Done: 9 found, 7 saved (3 without a document), 2 saved before, 0 failed', detail: null });
    assert.strictEqual(m.efJobProgress('efaktura', { state: 'failed', events: running.events }), null);
    assert.strictEqual(m.efJobProgress('efaktura', { state: 'running', events: [{ type: 'started' }] }), null);
    assert.strictEqual(m.efJobProgress('login', running), null);
    // Fetch all: only once it is on the eFaktura step; prefixed.
    const acct = { type: 'progress', message: 'Fake: 2026-11-01 – 2026-11-30 (1 of 2)', data: { account: '1234.56.78901', n: 1, of: 2 } };
    assert.strictEqual(m.efJobProgress('sync', { state: 'running', events: [acct] }), null);
    assert.strictEqual(m.efJobProgress('sync', { state: 'running', events: [acct, ev('Fake Strøm AS: saved (pdf) 1 of 7', counts({ saved: 1, savedWithoutDocument: 0 }))] }).text,
        'eFaktura: Saving in progress: 9 found, 1 of 7 saved, 2 saved before');
    assert.strictEqual(m.efJobProgress('sync', { state: 'done', events: [], result: { accounts: [], efaktura: { found: 1 } } }), null);
    assert.deepStrictEqual(m.efResultLines({ found: 3, saved: 0, skipped: 3, failed: 0, none: 0, attention: 0, statusUpdated: 1, invoices: [] }),
        ['eFaktura: 3 found, 0 saved, 3 saved before, 1 updated']);
});

// ---- paying eFakturas ----
const limits = { canPay: true, maxPaymentNok: 50000, maxBatchNok: 3000, maxBatch: 3 };
const byConn = { a: limits, b: Object.assign({}, limits, { maxBatchNok: 100000 }) };
const payInv = (id, extra) => Object.assign({
    eInvoiceId: id, sender: { name: 'Fake ' + id + ' AS' }, amount: 1234.5, currency: 'NOK', dueDate: '2026-12-20', kid: '0000000012345',
    creditAccount: '1234.56.78990', paid: false, payable: true, notPayableReason: null, payFrom: { connection: 'a', number: '1234.56.78902', name: 'Fake drift', chosen: false }, payment: null,
}, extra || {});

test('demoScrub also hides whole kroner before "kr"', () => {
    assert.strictEqual(m.demoScrub('Fake Bredbånd AS 549 kr. Pay anyway?'), 'Fake Bredbånd AS ■■■ kr. Pay anyway?');
    assert.strictEqual(m.demoScrub('ef-1: 60 000 kr is over the limit of 50 000 kr per payment.'), 'ef-1: ■■ ■■■ kr is over the limit of ■■ ■■■ kr per payment.');
    assert.strictEqual(m.demoScrub('Registering 2 payments (1 of 2)'), 'Registering 2 payments (1 of 2)');
});

test('payment date: due date, today when due today or overdue (Oslo day)', () => {
    assert.strictEqual(m.efPaymentDate('2026-12-20', '2026-12-08'), '2026-12-20');
    assert.strictEqual(m.efPaymentDate('2026-12-08', '2026-12-08'), '2026-12-08');
    assert.strictEqual(m.efPaymentDate('2026-11-30', '2026-12-08'), '2026-12-08');
    assert.strictEqual(m.efPaymentDate(null, '2026-12-08'), null);
    // 23:30 UTC on 7 December is 8 December in Oslo (winter, +1); 21:30 UTC in summer (+2) too.
    assert.strictEqual(m.efOsloDay(new Date('2026-12-07T23:30:00Z')), '2026-12-08');
    assert.strictEqual(m.efOsloDay(new Date('2026-06-07T22:30:00Z')), '2026-06-08');
    assert.strictEqual(m.efOsloDay(new Date('2026-12-07T22:30:00Z')), '2026-12-07');
});

test('money: whole øre, Norwegian kroner text', () => {
    assert.deepStrictEqual([m.efOre(1234.5), m.efOre(0.1 + 0.2), m.efOre(1.005), m.efOre('1')], [123450, 30, null, null]);
    assert.deepStrictEqual([m.efKr(123450), m.efKr(5000000), m.efKr(5), m.efKr(-100)], ['1 234,50 kr', '50 000 kr', '0,05 kr', '−1 kr']);
    assert.deepStrictEqual([m.efOreOfText('1 234,50'), m.efOreOfText('1.234,5'), m.efOreOfText('kr 99,00'), m.efOreOfText('1234.50'), m.efOreOfText('')], [123450, 123450, 9900, null, null]);
});

test('account text: 11 digits dotted, else as given', () => {
    assert.deepStrictEqual([m.efAccountText('12345678990'), m.efAccountText('1234.56.78990'), m.efAccountText('123'), m.efAccountText(null)], ['1234.56.78990', '1234.56.78990', '123', '']);
});

test('selection: checkbox only on unpaid rows, enabled only when payable, the reason as title', () => {
    assert.deepStrictEqual(m.efSelectState(payInv('a'), byConn, null), { show: true, enabled: true, title: 'Select to pay' });
    assert.deepStrictEqual(m.efSelectState(payInv('a', { paid: true }), byConn, null), { show: false, enabled: false, title: '' });
    assert.deepStrictEqual(m.efSelectState(payInv('a', { payable: false, notPayableReason: 'No KID: only payments with a KID can be made here.' }), byConn, null),
        { show: true, enabled: false, title: 'No KID: only payments with a KID can be made here.' });
    assert.deepStrictEqual(m.efSelectState(payInv('a'), { a: Object.assign({}, limits, { canPay: false }) }, null),
        { show: true, enabled: false, title: 'This bank cannot pay from Personal Dashboard.' });
    assert.strictEqual(m.efSelectState(payInv('a'), {}, null).enabled, false);
    assert.strictEqual(m.efSelectState(payInv('a'), null, null).enabled, false);
});

test('selection: one bank per payment', () => {
    const inB = payInv('x', { payFrom: { connection: 'b', number: '1234.56.78903', name: 'Fake firma', chosen: true } });
    assert.deepStrictEqual(m.efSelectState(inB, byConn, 'a'), { show: true, enabled: false, title: 'One bank per payment: pay the a selection first.' });
    assert.deepStrictEqual(m.efSelectState(inB, byConn, 'b'), { show: true, enabled: true, title: 'Select to pay' });
    assert.deepStrictEqual(m.efSelectState(payInv('a'), byConn, 'a'), { show: true, enabled: true, title: 'Select to pay' });
    const list = [payInv('a', { amount: 1000 }), payInv('d', { amount: 2500 }), inB];
    const both = m.efSelection(list, ['a', 'x'], byConn);
    assert.strictEqual(both.ok, false);
    assert.ok(both.problems.includes('One bank per payment.'), both.problems.join(' | '));
    assert.strictEqual(both.connection, null);
    const one = m.efSelection(list, ['a', 'd'], byConn);
    assert.strictEqual(one.connection, 'a');
    assert.deepStrictEqual(one.problems, ['The total 3 500 kr is over the limit of 3 000 kr per payment batch.']); // a's maxBatchNok
    const inBonly = m.efSelection(list.concat([payInv('y', { amount: 5000, payFrom: inB.payFrom })]), ['x', 'y'], byConn);
    assert.deepStrictEqual([inBonly.connection, inBonly.ok], ['b', true]); // b's limit is higher
    assert.strictEqual(m.efSelection(list, [], byConn).connection, null);
});

test('selection: a selected row can always be unticked', () => {
    const inB = payInv('x', { payFrom: { connection: 'b', number: '1234.56.78903', name: 'Fake firma', chosen: true } });
    // Its pay-from moved to b while the a selection holds it: still enabled, to untick it.
    assert.deepStrictEqual(m.efSelectState(inB, byConn, 'a', true), { show: true, enabled: true, title: 'One bank per payment: pay the a selection first.' });
    assert.deepStrictEqual(m.efSelectState(inB, byConn, 'a', false).enabled, false);
    assert.deepStrictEqual(m.efSelectState(payInv('a'), byConn, null, true), { show: true, enabled: true, title: 'Select to pay' });
    assert.deepStrictEqual(m.efSelectState(payInv('a', { paid: true }), byConn, null, true), { show: false, enabled: false, title: '' });
});

test('selection: totals in øre, not payable / gone ids dropped, batch limits', () => {
    const list = [payInv('a', { amount: 0.1 }), payInv('b', { amount: 0.2 }), payInv('c', { payable: false }), payInv('d', { amount: 1000 })];
    let s = m.efSelection(list, new Set(['a', 'b', 'c', 'gone']), byConn);
    assert.deepStrictEqual([s.ids, s.count, s.sumOre, s.problems, s.ok, s.connection], [['a', 'b'], 2, 30, [], true, 'a']);
    assert.strictEqual(m.efPayBarText(s), 'Pay 2 invoices — total 0,30 kr');
    assert.strictEqual(m.efPayBarText(m.efSelection(list, ['d'], byConn), m.demoDigits), 'Pay 1 invoice — total ■ ■■■ kr');
    assert.strictEqual(m.efSelection(list.concat([payInv('e', { amount: 2000.01 })]), ['d', 'e'], byConn).problems[0], 'The total 3 000,01 kr is over the limit of 3 000 kr per payment batch.');
    assert.strictEqual(m.efSelection(list.concat([payInv('e', { amount: 2000 })]), ['d', 'e'], byConn).ok, true); // exactly the limit is fine
    const many = ['p', 'q', 'r', 's'].map((id) => payInv(id, { amount: 1 }));
    assert.deepStrictEqual(m.efSelection(many, ['p', 'q', 'r', 's'], byConn).problems, ['At most 3 invoices in one payment.']);
    assert.deepStrictEqual(m.efSelection(list, ['a'], { a: Object.assign({}, limits, { canPay: false }) }).ok, false);
    assert.deepStrictEqual(m.efSelection(list, ['a'], {}).problems, ['This bank cannot pay from Personal Dashboard.']);
    assert.deepStrictEqual(m.efSelection(list, [], byConn).ok, false);
});

test('review rows: payment date rule, from account name + number, masked in demo mode', () => {
    const rows = m.efReviewRows([payInv('a'), payInv('b', { dueDate: '2026-12-01' })], '2026-12-08');
    assert.deepStrictEqual(rows[0], { eInvoiceId: 'a', sender: 'Fake a AS', amount: '1 234,50 kr', due: '2026-12-20', payDate: '2026-12-20', payDateNote: '',
        from: 'a · Fake drift 1234.56.78902', to: '1234.56.78990', kid: '0000000012345' });
    assert.deepStrictEqual([rows[1].due, rows[1].payDate, rows[1].payDateNote], ['2026-12-01', '2026-12-08', 'overdue: paid today']);
    const demo = m.efReviewRows([payInv('a')], '2026-12-08', m.demoDigits)[0];
    assert.deepStrictEqual([demo.amount, demo.from, demo.to, demo.kid], ['■ ■■■,■■ kr', 'a · Fake drift ■■■■.■■.■■■■■', '■■■■.■■.■■■■■', '■■■■■■■■■■■■■']);
    assert.ok(!JSON.stringify(Object.assign({}, demo, { due: '', payDate: '' })).match(/\d/), 'no digit in demo rows but the dates');
});

const expected = (id, extra) => Object.assign({ eInvoiceId: id, fromAccount: '1234.56.78902', amount: 1234.5, currency: 'NOK', toAccount: '12345678990',
    kid: '0000000012345', paymentDate: '2026-12-20', sender: 'Fake ' + id + ' AS', dueDate: '2026-12-20' }, extra || {});
const line = (extra) => Object.assign({ fromAccount: '1234.56.78902', date: '20.12.2026', amount: '1 234,50', toAccount: '1234.56.78990', kid: '0000000012345',
    ownText: '', paymentType: 'Giro', extra: [] }, extra || {});
const TOKEN = 'ab'.repeat(16);

test('approval: every row matches -> approve enabled; lines paired by value, not by order', () => {
    const data = { token: TOKEN, expected: [expected('a'), expected('b', { amount: 99, kid: '0000000067890' })],
        signing: [line({ amount: '99,00', kid: '0000000067890' }), line()], matches: [true, true], sumNok: 1333.5, text: 'Fra konto: ...', secondsLeft: 110 };
    const a = m.efApproval(data);
    assert.deepStrictEqual([a.allMatch, a.canApprove, a.count, a.sumOre, a.extra.length], [true, true, 2, 133350, 0]);
    assert.deepStrictEqual(a.rows.map((r) => [r.expected.eInvoiceId, r.line.amount, r.match]), [['a', '1 234,50', true], ['b', '99,00', true]]);
    assert.strictEqual(JSON.stringify(a).includes(TOKEN), false, 'the token is not in the model');
});

test('approval: oneByOne (SpareBank 1) -> the one-at-a-time note; otherwise none', () => {
    const data = { token: TOKEN, expected: [expected('a')], signing: [line()], matches: [true] };
    assert.strictEqual(m.efApproval(data).oneByOneNote, '');
    assert.strictEqual(m.efApproval(Object.assign({}, data, { oneByOne: 'yes' })).oneByOneNote, '');
    assert.strictEqual(m.efApproval(Object.assign({}, data, { oneByOne: true })).oneByOneNote,
        'SpareBank 1 approves these one at a time: you may get a BankID request (with a code word) for each invoice. '
        + 'For invoices the bank does not ask BankID for, this approval is the only confirmation.');
});

test('approval: oneByOne with bankIdEach (Flekkefjord manual payments) -> the BankID-for-each note', () => {
    const data = { token: TOKEN, expected: [expected('a')], signing: [line()], matches: [true], oneByOne: true, bankIdEach: true };
    assert.strictEqual(m.efApproval(data).oneByOneNote,
        'The bank signs these one at a time: you get a BankID request (with a code word) for each payment. '
        + 'Personal Dashboard checks each against the bank before showing its code word.');
    assert.strictEqual(m.efApproval(Object.assign({}, data, { oneByOne: false })).oneByOneNote, '');
});

test('approval: approve only when ALL match (a mismatch, a worker false, extra lines, counts, no token)', () => {
    const base = { token: TOKEN, expected: [expected('a'), expected('b', { amount: 99 })], signing: [line(), line({ amount: '99,00' })], matches: [true, true] };
    // The bank's line for b says another amount: b has no matching line.
    let a = m.efApproval(Object.assign({}, base, { signing: [line(), line({ amount: '990,00' })] }));
    assert.deepStrictEqual([a.rows.map((r) => r.match), a.canApprove], [[true, false], false]);
    assert.strictEqual(a.rows[1].line.amount, '990,00'); // shown next to it
    // The worker says false for one (even when the values look the same here).
    a = m.efApproval(Object.assign({}, base, { matches: [true, false] }));
    assert.deepStrictEqual([a.rows[1].match, a.canApprove], [false, false]);
    // A line with extra text (a fee) never matches.
    a = m.efApproval(Object.assign({}, base, { signing: [line(), line({ amount: '99,00', extra: ['Gebyr: 5,00'] })] }));
    assert.strictEqual(a.canApprove, false);
    // One line too many (a third payment) / one missing.
    a = m.efApproval(Object.assign({}, base, { signing: base.signing.concat([line({ toAccount: '9999.99.99999' })]) }));
    assert.deepStrictEqual([a.extra.length, a.canApprove], [1, false]);
    a = m.efApproval(Object.assign({}, base, { signing: [line()], matches: [true, false] }));
    assert.deepStrictEqual([a.rows[1].line, a.canApprove], [null, false]);
    // matches shorter than expected, no token, nothing at all.
    assert.strictEqual(m.efApproval(Object.assign({}, base, { matches: [true] })).canApprove, false);
    assert.strictEqual(m.efApproval(Object.assign({}, base, { token: '' })).canApprove, false);
    assert.strictEqual(m.efApproval(null).canApprove, false);
    assert.strictEqual(m.efApproval({ token: TOKEN, expected: [], signing: [], matches: [] }).canApprove, false);
    // Each field: from, date, to, KID.
    for (const f of [{ fromAccount: '1234.56.78903' }, { date: '21.12.2026' }, { toAccount: '1234.56.78991' }, { kid: '0000000012346' }]) {
        assert.strictEqual(m.efApproval(Object.assign({}, base, { signing: [line(f), line({ amount: '99,00' })] })).rows[0].match, false, JSON.stringify(f));
    }
});

test('countdown: from the question time and first seen, whichever ends first; expired', () => {
    const t0 = Date.parse('2026-12-08T10:00:00Z');
    assert.deepStrictEqual(m.efCountdown(t0, 110, t0 + 2000, t0 + 5000), { seconds: 105, text: '1:45 left to approve', expired: false });
    // The phone's clock is 30 s behind: counted from when the page saw it (never longer).
    assert.strictEqual(m.efCountdown(t0, 110, t0 - 30000 + 1000, t0 - 30000 + 6000).seconds, 105);
    // 30 s ahead: counted from the question's time (shorter, never longer).
    assert.strictEqual(m.efCountdown(t0, 110, t0 + 31000, t0 + 31000).seconds, 79);
    // Seen late (a slow poll): counted from the question.
    assert.strictEqual(m.efCountdown(t0, 110, t0 + 20000, t0 + 20000).seconds, 90);
    assert.deepStrictEqual(m.efCountdown(t0, 110, t0, t0 + 111000), { seconds: 0, text: 'Time is up: nothing is signed.', expired: true });
    assert.strictEqual(m.efCountdown(NaN, undefined, t0, t0).seconds, 120);
    assert.strictEqual(m.efCountdown(t0, 9, t0, t0 + 1000).text, '0:08 left to approve');
});

test('duplicate question: the item and what Personal Dashboard knows of earlier payments', () => {
    const d = m.efDuplicate({ token: TOKEN, item: expected('a', { amount: 549 }), earlier: null });
    assert.deepStrictEqual(d, { sender: 'Fake a AS', amount: '549 kr', payDate: '2026-12-20', to: '1234.56.78990', kid: '0000000012345',
        earlier: 'Personal Dashboard has no record of paying this invoice before.' });
    assert.deepStrictEqual([m.efDuplicate({ item: expected('a') }, m.demoDigits).amount, m.efDuplicate({ item: expected('a') }, m.demoDigits).kid], ['■ ■■■,■■ kr', '■■■■■■■■■■■■■']);
    assert.strictEqual(m.efEarlierText({ state: 'failed', status: 'NOT_SIGNED', startedAt: '2026-12-07T12:00:00.000Z' }), 'An earlier try (2026-12-07 12:00:00 UTC) stopped before anything was signed.');
    assert.strictEqual(m.efEarlierText({ state: 'failed', status: 'REJECTED', startedAt: '2026-12-07T12:00:00.000Z' }),
        'An earlier payment (2026-12-07 12:00:00 UTC) was not completed: the bank\'s receipt said REJECTED.');
    assert.strictEqual(m.efEarlierText({ state: 'cleared', startedAt: '2026-12-07T12:00:00.000Z', clearedAt: '2026-12-08T09:00:00.000Z', clearedBy: 'Phone (aaaaaaaa)' }),
        'An earlier payment (2026-12-07 12:00:00 UTC) had an unknown result; it was released by hand 2026-12-08 09:00:00 UTC by Phone (aaaaaaaa) after checking the bank.');
    assert.strictEqual(m.efEarlierText({ state: 'signing', startedAt: '2026-12-07T12:00:00.000Z' }),
        'A payment started 2026-12-07 12:00:00 UTC has an unknown result: check the bank\'s outgoing payments before answering.');
});

test('marker on a row: unknown -> check the bank + release; failed, cleared, paid', () => {
    assert.strictEqual(m.efPaymentState(payInv('a')), null);
    assert.deepStrictEqual(m.efPaymentState(payInv('a', { payment: { state: 'signing', startedAt: 'x' } })), { cls: 'unknown', text: 'Payment result unknown — check the bank', canRelease: true });
    assert.strictEqual(m.efPaymentState(payInv('a', { payment: {} })).canRelease, true); // no state = unknown, like the worker
    assert.strictEqual(m.efPaymentState(payInv('a', { payment: 'odd' })).canRelease, true);
    assert.deepStrictEqual(m.efPaymentState(payInv('a', { payment: { state: 'failed', status: 'NOT_SIGNED' } })), { cls: 'failed', text: 'An earlier payment stopped before signing', canRelease: false });
    assert.strictEqual(m.efPaymentState(payInv('a', { payment: { state: 'failed', status: 'REJECTED' } })).text, 'An earlier payment was not completed (REJECTED)');
    assert.strictEqual(m.efPaymentState(payInv('a', { payment: { state: 'cleared', clearedAt: '2026-12-08T09:00:00.000Z' } })).text, 'An unknown payment result was released by hand 2026-12-08');
    assert.deepStrictEqual(m.efPaymentState(payInv('a', { paid: true, paidAt: '2026-12-07T12:00:00.000Z', payment: { state: 'completed' } })),
        { cls: 'paid', text: 'Paid by Personal Dashboard 2026-12-07', canRelease: false });
});

test('release: type the last 4 characters of the id (or the whole id)', () => {
    assert.strictEqual(m.efReleaseCode('ef-1001'), '1001');
    assert.strictEqual(m.efReleaseCode('ab'), 'ab');
    assert.deepStrictEqual(['1001', ' 1001 ', 'ef-1001', '001', '', '1002', 'EF-1001'].map((t) => m.efReleaseMatches('ef-1001', t)), [true, true, true, false, false, false, false]);
});

test('settling an unknown result by hand: release (not paid) or mark paid, unambiguous labels, the same typed code', () => {
    assert.deepStrictEqual(m.EF_RESOLVE_KINDS, ['release', 'paid']);
    const r = m.efResolveAction('release');
    const p = m.efResolveAction('paid');
    assert.strictEqual(r.endpoint, 'payment-clear');
    assert.strictEqual(p.endpoint, 'payment-paid');
    assert.strictEqual(r.button, 'Not paid — release so it can be paid again');
    assert.strictEqual(p.button, 'It was paid — mark as paid');
    assert.ok(/NOT paid/.test(r.prompt) && !/NOT paid/.test(p.prompt) && /WAS made/.test(p.prompt));
    assert.strictEqual(m.efResolvePrompt('release', 'ef-1001'), 'Release it only if the bank shows it was NOT paid. Type 1001 (the end of its id ef-1001) to release it:');
    assert.strictEqual(m.efResolvePrompt('paid', 'ef-1001'), 'Mark it paid only if the bank shows the payment WAS made (in its outgoing payments). Type 1001 (the end of its id ef-1001) to mark it as paid:');
    assert.ok(/demo mode off/.test(r.demo) && /demo mode off/.test(p.demo));
    for (const k of ['nope', '', 'toString', '__proto__', undefined]) {
        assert.strictEqual(m.efResolveAction(k), null, String(k));
        assert.strictEqual(m.efResolvePrompt(k, 'ef-1001'), '');
    }
    // After a mark-paid the row is paid: no settle buttons any more.
    assert.strictEqual(m.efPaymentState(payInv('a', { paid: true, paidAt: '2026-12-08T11:00:00.000Z', payment: { state: 'completed', resolvedBy: 'owner' } })).canRelease, false);
});

test('pay job progress: steps, the owner\'s questions, done; else jobSummary', () => {
    const job = (events, extra) => Object.assign({ state: 'running', action: 'pay', events: events }, extra || {});
    const p = (step, extra, message) => ({ type: 'progress', message: message || step, data: Object.assign({ pay: true, step: step }, extra || {}) });
    assert.deepStrictEqual(m.efPayProgress(job([p('register', { count: 2, sumNok: 1333.5 }, 'Registering 2 payments, 1 333,50 kr in all')])), { text: 'Registering 2 payments…', detail: null });
    assert.deepStrictEqual(m.efPayProgress(job([p('registered', { n: 1, of: 2 }, 'Fake a AS: registered (1 of 2)')])), { text: 'Registering: 1 of 2 registered', detail: 'Fake a AS: registered (1 of 2)' });
    assert.strictEqual(m.efPayProgress(job([p('open-signing')])).text, 'Opening the bank\'s signing page…');
    assert.strictEqual(m.efPayProgress(job([{ type: 'input-needed', kind: 'approve-payment', prompt: 'Approve and sign 2 payments, 1 333,50 kr in all, with BankID?' }])).text, 'Waiting for your approval');
    assert.strictEqual(m.efPayProgress(job([{ type: 'input-needed', kind: 'confirm-duplicate', prompt: 'x' }])).text, 'The bank asks about a possible duplicate');
    assert.strictEqual(m.efPayProgress(job([p('sign')])).text, 'Signing with BankID…');
    assert.strictEqual(m.efPayProgress(job([p('receipt', { eInvoiceId: 'a', paid: true })])).text, 'Reading the receipt…');
    assert.strictEqual(m.efPayProgress(job([{ type: 'bankid-waiting' }])), null);
    assert.strictEqual(m.efPayProgress(job([{ type: 'input-needed', kind: 'password', prompt: 'Passord' }])), null);
    assert.strictEqual(m.efPayProgress(job([], { state: 'failed' })), null);
    assert.deepStrictEqual(m.efPayProgress(job([], { state: 'done', result: { count: 2, paid: 2, items: [] } })), { text: 'Done: 2 of 2 paid', detail: null });
});

test('pay result lines: total, then each invoice paid / not paid / unknown', () => {
    assert.deepStrictEqual(m.efPayResultLines({ bundleId: 'b', count: 3, sumNok: 1333.5, paid: 1, notPaid: 2, unknown: 1, items: [
        { eInvoiceId: 'a', sender: 'Fake a AS', amount: 1234.5, paymentDate: '2026-12-20', status: 'COMPLETED', paid: true, outcome: 'paid' },
        { eInvoiceId: 'b', sender: 'Fake b AS', amount: 99, paymentDate: '2026-12-08', status: 'REJECTED', paid: false, outcome: 'failed' },
        { eInvoiceId: 'c', sender: '', amount: 0, paymentDate: '2026-12-08', status: null, paid: false, outcome: 'unknown' },
    ] }), ['1 of 3 paid, 1 333,50 kr in all', 'Fake a AS, 1 234,50 kr, 2026-12-20: paid', 'Fake b AS, 99 kr, 2026-12-08: not paid (REJECTED)',
        'c, 0 kr, 2026-12-08: result unknown — check the bank']);
    assert.deepStrictEqual(m.efPayResultLines(null), []);
});

const ACC_ANSWER = {
    connection: 'examplebank', fetchedAt: '2026-11-29T09:00:00.000Z',
    accounts: [
        { number: '1234.56.78902', name: 'Drift', balance: 2500, currency: 'NOK', subject: 'firma', configured: true, fetched: true },
        { number: '1234.56.78901', name: 'Brukskonto', subject: 'privat', configured: true, fetched: false },
        { number: '5555.55.55555', name: null, configured: false, fetched: false },
    ],
};
test('bankAccountRows: the saved answer as is, balances as of its fetch', () => {
    assert.deepStrictEqual(m.bankAccountRows(ACC_ANSWER, undefined), { rows: ACC_ANSWER.accounts, asOf: '2026-11-29T09:00:00.000Z', note: null });
});
test('bankAccountTag: "no subject" for an account the config gives no subject', () => {
    assert.strictEqual(m.bankAccountTag({ number: '1234.56.78901', name: 'Fake', subject: 'privat' }), '');
    assert.strictEqual(m.bankAccountTag({ number: '1234.56.78903', name: 'Fake sparekonto' }), 'no subject');
    assert.strictEqual(m.bankAccountTag(null), '');
});

test('bankAccountRows: not loaded / error / worker down', () => {
    assert.deepStrictEqual(m.bankAccountRows(null, undefined), { rows: [], asOf: null, note: null });
    assert.deepStrictEqual(m.bankAccountRows({ error: 'Bad gateway' }, undefined), { rows: [], asOf: null, note: 'Accounts: Bad gateway' });
    const down = m.bankAccountRows(Object.assign({}, ACC_ANSWER, { configuredUnknown: true }), undefined);
    assert.strictEqual(down.note, 'Bank worker down: configured accounts not fetched yet are not listed.');
    assert.strictEqual(down.rows.length, 3);
});
test('bankAccountRows: no balance shown, no as-of', () => {
    assert.strictEqual(m.bankAccountRows({ fetchedAt: null, accounts: [ACC_ANSWER.accounts[1]] }).asOf, null);
});
test('bankAccountRows: an accounts job that just ended shows at once, first, the rest kept', () => {
    const live = [{ number: '1234.56.78901', name: 'Brukskonto', subject: 'privat', balance: 10, currency: 'NOK' }];
    const r = m.bankAccountRows(ACC_ANSWER, live, '2026-11-29T11:00:00Z');
    assert.deepStrictEqual(r.rows.map((a) => a.number + ' ' + a.balance + ' ' + a.fetched + ' ' + a.configured),
        ['1234.56.78901 10 true true', '1234.56.78902 2500 true true', '5555.55.55555 undefined false false']);
    assert.strictEqual(r.asOf, '2026-11-29T11:00:00Z');
    assert.deepStrictEqual(m.bankAccountRows(null, live, '2026-11-29T11:00:00Z').rows.map((a) => a.number), ['1234.56.78901']);
});
test('bankBalancesAsOf', () => {
    assert.strictEqual(m.bankBalancesAsOf('2026-11-29T09:00:00.000Z', NOW), 'Balances as of 2026-11-29 09:00 UTC (3 h ago)');
    assert.strictEqual(m.bankBalancesAsOf(null, NOW), '');
});

// ---- manual invoices ----
const manInv = (id, extra) => payInv(id, Object.assign({ kind: 'manual', connection: null, kid: '0000000012344', message: null, creditAccount: '12345678997',
    firstToAccount: true, editable: true, documents: ['jpg'], source: null }, extra || {}));
const mLimits = Object.assign({}, limits, { canPayManual: true, canPayMessage: false });

test('manual: kind, kind filter, doc state and open options (jpg as a picture blob)', () => {
    const list = [payInv('e1'), manInv('m-1'), payInv('e2', { kind: 'efaktura' })];
    assert.deepStrictEqual([m.efKind(list[0]), m.efKind(list[1]), m.efKind(list[2])], ['efaktura', 'manual', 'efaktura']);
    assert.deepStrictEqual(m.efKindFilter(list, 'manual').map((i) => i.eInvoiceId), ['m-1']);
    assert.deepStrictEqual(m.efKindFilter(list, 'efaktura').map((i) => i.eInvoiceId), ['e1', 'e2']);
    assert.strictEqual(m.efKindFilter(list, 'all').length, 3);
    assert.deepStrictEqual([m.efKindText(list[0]), m.efKindText(list[1])], ['eFaktura', 'Manual']);
    assert.deepStrictEqual(m.efDocState(manInv('m-1')), { cls: 'ok', text: 'Picture', title: 'The document added in the form' });
    assert.deepStrictEqual(m.efDocState(manInv('m-1', { documents: ['pdf'] })).text, 'PDF');
    assert.deepStrictEqual(m.efOpenOptions(manInv('m-1')), [{ format: 'jpg', label: 'Picture', mode: 'blob' }]);
    // "No document": its own state, nothing to open; without the flag still Attention.
    const none = manInv('m-2', { documents: [], noDocument: true });
    assert.deepStrictEqual(m.efDocState(none), { cls: 'info', text: 'No document', title: 'Saved without a document (e.g. an account transfer).' });
    assert.deepStrictEqual(m.efOpenOptions(none), []);
    assert.strictEqual(m.efDocState(manInv('m-3', { documents: [] })).text, 'Attention');
    assert.strictEqual(m.efDocState(payInv('e3', { documents: [], noDocument: true })).text, 'Attention');
});

test('manual: one kind per payment; the bank needs canPayManual; the job is payManual', () => {
    const byConnM = { a: mLimits };
    assert.deepStrictEqual(m.efSelectState(manInv('m-1'), byConnM, null, false, null), { show: true, enabled: true, title: 'Select to pay' });
    assert.deepStrictEqual(m.efSelectState(manInv('m-1'), byConnM, 'a', false, 'efaktura'),
        { show: true, enabled: false, title: 'One kind per payment: pay the eFaktura selection first.' });
    assert.deepStrictEqual(m.efSelectState(payInv('e1'), byConnM, 'a', false, 'manual'),
        { show: true, enabled: false, title: 'One kind per payment: pay the manual selection first.' });
    assert.strictEqual(m.efSelectState(manInv('m-1'), { a: limits }, null, false, null).enabled, false); // no canPayManual (Storebrand now)
    const list = [payInv('e1'), manInv('m-1'), manInv('m-2', { amount: 10 })];
    const both = m.efSelection(list, ['e1', 'm-1'], byConnM);
    assert.deepStrictEqual([both.ok, both.kind, both.problems[0]], [false, null, 'One kind per payment.']);
    const man = m.efSelection(list, ['m-1', 'm-2'], { a: Object.assign({}, mLimits, { maxBatchNok: 100000 }) });
    assert.deepStrictEqual([man.ok, man.kind, man.action, man.connection], [true, 'manual', 'payManual', 'a']);
    assert.deepStrictEqual([m.efSelection(list, ['e1'], byConnM).action, m.efSelection(list, ['m-1'], { a: limits }).ok], ['pay', false]);
});

test('manual: review rows carry the message and the first-payment note (eFaktura rows unchanged)', () => {
    const [r] = m.efReviewRows([manInv('m-1', { kid: null, message: 'Faktura 4711' })], '2026-12-08');
    assert.deepStrictEqual([r.to, r.kid, r.message, r.note], ['1234.56.78997', '—', 'Faktura 4711', 'First payment to this account from Personal Dashboard']);
    assert.strictEqual(m.efReviewRows([manInv('m-1', { firstToAccount: false })], '2026-12-08')[0].note, '');
    const demo = m.efReviewRows([manInv('m-1', { kid: null, message: 'Faktura 4711' })], '2026-12-08', m.demoDigits)[0];
    assert.strictEqual(demo.message, 'Faktura ■■■■');
    assert.ok(!('message' in m.efReviewRows([payInv('a')], '2026-12-08')[0]));
    assert.deepStrictEqual([m.efRefText('0000000012344', null), m.efRefText(null, 'Faktura 1'), m.efRefText(null, null)], ['KID 0000000012344', 'Message: Faktura 1', '—']);
});

test('manual: the approval pairs a message payment with the bank\'s Melding line', () => {
    const e = expected('m-1', { kid: null, message: 'Faktura 4711', toAccount: '12345678997' });
    const ok = m.efApproval({ token: TOKEN, expected: [e], signing: [line({ kid: '', message: 'Faktura 4711', toAccount: '1234.56.78997' })], matches: [true] });
    assert.deepStrictEqual([ok.allMatch, ok.canApprove], [true, true]);
    const bad = m.efApproval({ token: TOKEN, expected: [e], signing: [line({ kid: '', message: 'Faktura 4712', toAccount: '1234.56.78997' })], matches: [true] });
    assert.strictEqual(bad.canApprove, false);
});

test('manual form: the checks of PHP (check digits, KID or message, amount, date, subject, document)', () => {
    const good = { senderName: 'Fake Rørlegger AS', senderOrgNo: '999 999 991', creditAccount: '1234.56.78997', kid: '0000 0000 12344', message: '',
        amount: '1 234,50', dueDate: '2026-12-20', subject: 'privat', document: true };
    assert.deepStrictEqual(m.efManualErrors(good), {});
    const keys = (over) => Object.keys(m.efManualErrors(Object.assign({}, good, over)));
    assert.deepStrictEqual([keys({ senderName: ' ' }), keys({ senderOrgNo: '123' }), keys({ creditAccount: '1234.56.7899' }), keys({ creditAccount: '1234.56.78990' }),
        keys({ kid: '0000000012345' }), keys({ kid: '' }), keys({ message: 'x' }), keys({ kid: '', message: 'x'.repeat(141) }),
        keys({ amount: '0' }), keys({ amount: '12,345' }), keys({ dueDate: '2026-02-30' }), keys({ subject: 'shop' }), keys({ removeDocument: true })],
    [['senderName'], ['senderOrgNo'], ['creditAccount'], ['creditAccount'], ['kid'], ['kid'], ['kid'], ['message'], ['amount'], ['amount'], ['dueDate'], ['subject'], ['document']]);
    // The document is optional ("No document"); removing it on an edit is fine.
    assert.deepStrictEqual([keys({ document: null }), keys({ document: false, removeDocument: true })], [[], []]);
    assert.strictEqual(m.efManualErrors(Object.assign({}, good, { kid: '0000000012345' })).kid, 'KID: the check digit is wrong (a typo?).');
    assert.deepStrictEqual([m.efAccountCheckOk('1234.56.78997'), m.efAccountCheckOk('1234.56.78990'), m.efKidCheckOk('0000000012343'), m.efKidCheckOk('1')], [true, false, true, false]);
    assert.deepStrictEqual([m.efManualOre('1 234,50'), m.efManualOre('99'), m.efManualOre(12.5), m.efManualOre('1,234.5')], [123450, 9900, 1250, null]);
    assert.deepStrictEqual(m.efManualPayload(good, true), { senderName: 'Fake Rørlegger AS', senderOrgNo: '999 999 991', creditAccount: '1234.56.78997',
        kid: '0000 0000 12344', message: '', amount: '1 234,50', dueDate: '2026-12-20', subject: 'privat', allowDuplicate: true, removeDocument: false });
    assert.strictEqual(m.efManualPayload(Object.assign({}, good, { removeDocument: true }), false).removeDocument, true);
    assert.deepStrictEqual(m.efManualFormOf(manInv('m-1', { amount: 1234.5, sender: { name: 'Fake X AS', orgNo: null } })), {
        senderName: 'Fake X AS', senderOrgNo: '', creditAccount: '1234.56.78997', kid: '0000000012344', message: '', amount: '1234,50', dueDate: '2026-12-20', subject: '' });
    assert.deepStrictEqual(m.efDuplicateLines([{ eInvoiceId: 'm-1', kind: 'manual', sender: 'Fake X AS', dueDate: '2026-12-20', paid: false }]),
        ['Fake X AS, due 2026-12-20 (manual), not paid']);
});

if (failures > 0) {
    console.log(failures + ' bank-model test(s) failed.');
    process.exit(1);
}
console.log('All bank-model tests OK.');
