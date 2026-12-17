// Pure helpers for the banking views (tests: tests/bank-model-test.js).
// Times are unix seconds (expiresAt in milliseconds is accepted too).

// What to show for a worker job: the latest event decides the text.
// -> {text, referenceWord, input: {kind, prompt}|null, done, failed}
function jobSummary(job) {
    const events = (job && job.events) || [];
    const last = events.length > 0 ? events[events.length - 1] : null;
    const state = job ? job.state : null;
    const failed = state === 'failed' || state === 'interrupted' || (last !== null && (last.type === 'failed' || last.type === 'interrupted'));
    const done = failed || state === 'done' || (last !== null && last.type === 'done');
    const out = { text: '', referenceWord: null, input: null, done: done, failed: failed };
    if (last === null) {
        out.text = done ? (failed ? 'Failed' : 'Done') : 'Queued';
        return out;
    }
    if (failed) {
        out.text = last.message || (last.type === 'interrupted' ? 'Interrupted' : 'Failed');
    } else if (done) {
        out.text = 'Done';
    } else if (last.type === 'bankid-waiting') {
        out.text = 'Approve in BankID';
        out.referenceWord = last.referenceWord || null;
    } else if (last.type === 'input-needed') {
        out.text = last.prompt || 'Input needed';
        out.input = { kind: last.kind || 'text', prompt: last.prompt || '' };
    } else if (last.type === 'input-given') {
        out.text = 'Input sent';
    } else if (last.type === 'started') {
        out.text = last.message || 'Started';
    } else {
        out.text = last.message || (state === 'queued' ? 'Queued' : 'Working…');
    }
    return out;
}

function stateText(state) {
    if (state === 'logged-in') {
        return 'Logged in';
    }
    return state === 'logged-out' ? 'Logged out' : 'Unknown (checking…)';
}

// conn: a connection from GET /api/bank/status. info (optional):
// {workerUp, lastKnown} for the saved copy shown while the worker is down;
// lastKnown is a state ('logged-in', ...: conn.lastKnownState) or a text.
function sessionText(conn, now, info) {
    if (info && info.workerUp === false) {
        const lk = info.lastKnown;
        const known = ['logged-in', 'logged-out', 'unknown'].includes(lk) ? stateText(lk) : (lk || stateText(conn.state));
        return 'Worker down, last known: ' + known.replace(/^Unknown \(checking…\)$/, 'unknown');
    }
    if (conn.state !== 'logged-in') {
        return stateText(conn.state);
    }
    // Tracked by the worker (keepalive running): the bank's short idle timer
    // is reset by every keepalive, so the real end is the worker's session limit
    // (the bank's maximum: 4 h by default, 60 min for sparebank1).
    const deadline = typeof conn.deadline === 'string' ? Date.parse(conn.deadline) / 1000 : NaN;
    if (deadline > now) {
        return 'Logged in, kept alive until ' + new Date(deadline * 1000).toTimeString().substring(0, 5) + ' (session limit)';
    }
    let expires = conn.session ? conn.session.expiresAt : null;
    if (typeof expires === 'number' && expires > 1e12) {
        expires = expires / 1000;
    }
    if (typeof expires !== 'number') {
        return 'Logged in';
    }
    const left = expires - now;
    if (!(left > 0)) {
        return 'Logged in, expired';
    }
    const minutes = Math.floor(left / 60);
    return minutes < 1 ? 'Logged in, expires in under 1 min' : 'Logged in, expires in ' + minutes + ' min';
}

function formatAmount(amount) {
    return typeof amount === 'number' && isFinite(amount) ? amount.toFixed(2) : String(amount);
}

// One line per connection of the sign-out-all answer.
function signoutResultText(r) {
    const loggedIn = r.loggedIn === null || r.loggedIn === undefined ? 'could not check' : (r.loggedIn ? 'yes' : 'no');
    return r.connection + ': logout ' + r.logout + ', cleared ' + (r.cleared ? 'yes' : 'no') + ', logged in: ' + loggedIn;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function dayAfter(day) {
    const d = new Date(day + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().substring(0, 10);
}

// Fetched periods ({from, to}, YYYY-MM-DD) -> merged covered periods,
// newest first; overlapping and back-to-back periods join, bad dates are skipped.
function bankCoverage(fetches) {
    const ps = (fetches || [])
        .filter((f) => f && ISO_DAY.test(f.from) && ISO_DAY.test(f.to) && f.from <= f.to)
        .map((f) => ({ from: f.from, to: f.to }))
        .sort((a, b) => a.from.localeCompare(b.from));
    const out = [];
    ps.forEach((p) => {
        const last = out[out.length - 1];
        if (last && p.from <= dayAfter(last.to)) {
            if (p.to > last.to) {
                last.to = p.to;
            }
        } else {
            out.push(p);
        }
    });
    return out.reverse();
}

// The period a "Fetch" choice asks the bank for, ending today (UTC date).
// 'all' starts in 2000: the bank returns what it has.
function bankFetchRange(choice, now) {
    const today = (now || new Date()).toISOString().substring(0, 10);
    if (choice === 'all') {
        return { from: '2000-01-01', to: today };
    }
    const d = new Date(today + 'T00:00:00Z');
    if (choice === '12m') {
        d.setUTCFullYear(d.getUTCFullYear() - 1);
    } else {
        d.setUTCDate(d.getUTCDate() - 30);
    }
    return { from: d.toISOString().substring(0, 10), to: today };
}

function bankTxEmptyText(fetches) {
    return (fetches || []).length === 0
        ? 'No transactions saved. Fetch them on the Banking page first.'
        : 'No transactions in the fetched periods.';
}

// The state badge of a connection card -> {cls, text}.
function bankBadge(state) {
    if (state === 'logged-in') {
        return { cls: 'in', text: 'Logged in' };
    }
    return state === 'logged-out' ? { cls: 'out', text: 'Logged out' } : { cls: 'unknown', text: 'Unknown' };
}

// The line under the badge: what sessionText() says beyond the state
// ('Session expires in 41 min'), or the whole text when the worker is down.
function bankSessionDetail(conn, now, info) {
    const text = sessionText(conn, now, info);
    if (info && info.workerUp === false) {
        return text;
    }
    const m = text.match(/^Logged in, (.+)$/);
    return m ? 'Session ' + m[1] : '';
}

// Amounts for display: thousands grouped with a narrow no-break space, two
// decimals, a real minus sign ("−1 234.50"). Non-numbers as text.
function formatMoney(amount) {
    if (typeof amount !== 'number' || !isFinite(amount)) {
        return String(amount);
    }
    const fixed = Math.abs(amount).toFixed(2);
    const dot = fixed.indexOf('.');
    const whole = fixed.substring(0, dot).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return (amount < 0 && Number(fixed) !== 0 ? '−' : '') + whole + fixed.substring(dot);
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// Money in and out of a list of transactions (summed in øre: no float
// drift) -> {count, in, out, net}; out is negative or 0.
function bankTxTotals(rows) {
    let inO = 0;
    let outO = 0;
    (rows || []).forEach((t) => {
        if (typeof t.amount === 'number' && isFinite(t.amount)) {
            const o = Math.round(t.amount * 100);
            if (o >= 0) {
                inO += o;
            } else {
                outO += o;
            }
        }
    });
    return { count: (rows || []).length, in: inO / 100, out: outO / 100, net: (inO + outO) / 100 };
}

// Transactions (already sorted) -> month groups in the same order:
// [{month: 'YYYY-MM', label: 'November 2026', rows, totals}]. A date that
// is not YYYY-MM-… goes in a group with month '' and label 'Other'.
function bankTxMonths(rows) {
    const out = [];
    (rows || []).forEach((t) => {
        const d = String(t.date);
        const mm = Number(d.substring(5, 7));
        const month = /^\d{4}-\d{2}/.test(d) && mm >= 1 && mm <= 12 ? d.substring(0, 7) : '';
        let g = out[out.length - 1];
        if (!g || g.month !== month) {
            g = { month: month, label: month ? MONTHS[mm - 1] + ' ' + month.substring(0, 4) : 'Other', rows: [] };
            out.push(g);
        }
        g.rows.push(t);
    });
    out.forEach((g) => {
        g.totals = bankTxTotals(g.rows);
    });
    return out;
}

// Audit time '2026-11-29T09:45:30.123Z' -> '2026-11-29 09:45:30'.
function auditTime(time) {
    const m = String(time).match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/);
    return m ? m[1] + ' ' + m[2] : String(time);
}

// Audit details for display: '' for none or {}, else compact JSON.
function auditDetailsText(details) {
    if (details === undefined || details === null) {
        return '';
    }
    if (typeof details === 'object' && !Array.isArray(details) && Object.keys(details).length === 0) {
        return '';
    }
    return JSON.stringify(details);
}

// Outcome -> badge class: ok / bad (failed, refused, denied, error) / other.
function auditOutcomeClass(outcome) {
    if (outcome === 'ok') {
        return 'ok';
    }
    return /fail|refus|denied|error/.test(String(outcome)) ? 'bad' : 'other';
}

// '… ago' for an ISO time, from now (a Date or ms); a date past 30 days.
function bankAgo(iso, now) {
    const t = Date.parse(iso);
    if (isNaN(t)) {
        return String(iso);
    }
    const s = Math.max(0, Math.round(((now instanceof Date ? now.getTime() : now) - t) / 1000));
    if (s < 60) {
        return 'just now';
    }
    if (s < 3600) {
        return Math.floor(s / 60) + ' min ago';
    }
    if (s < 86400) {
        return Math.floor(s / 3600) + ' h ago';
    }
    const days = Math.floor(s / 86400);
    return days <= 30 ? (days === 1 ? '1 day ago' : days + ' days ago') : new Date(t).toISOString().substring(0, 10);
}

// The fetch status line of an account row, from its entry in GET
// /api/bank/fetches (undefined: never fetched) -> {state, text}; state is
// 'never', 'missing' or 'ok'.
function bankFetchStatus(a, now) {
    if (!a || !Array.isArray(a.fetches) || a.fetches.length === 0) {
        return { state: 'never', text: 'Never fetched' };
    }
    const coverage = (a.coverage || []).slice().sort((x, y) => String(x.from).localeCompare(String(y.from)));
    const missing = (a.missing || []).slice();
    const parts = [];
    if (!a.historyComplete && coverage.length > 0) {
        parts.push('History before ' + coverage[0].from + ' missing');
        if (missing.length > 0 && missing[0].to < coverage[0].from) {
            missing.shift();
        }
    }
    if (missing.length > 0) {
        const shown = missing.slice(0, 3).map((p) => p.from + ' – ' + p.to).join(', ');
        parts.push('Gaps: ' + shown + (missing.length > 3 ? ' (+' + (missing.length - 3) + ' more)' : ''));
    }
    const fetched = a.lastFetchedAt ? 'fetched ' + bankAgo(a.lastFetchedAt, now) : '';
    if (parts.length > 0) {
        return { state: 'missing', text: parts.join(' · ') + (fetched ? ' · last ' + fetched : '') };
    }
    const through = coverage.length > 0 ? coverage[coverage.length - 1].to : '';
    return { state: 'ok', text: 'Up to date through ' + through + (fetched ? ', ' + fetched : '') };
}

// The account a running transactions or sync job is fetching now (null when
// none): a transactions job's params.account, or a sync job's last progress
// event's data.account (not after that account failed).
function bankJobAccount(action, params, job) {
    if (action === 'transactions') {
        return job && job.state === 'running' && params && params.account ? params.account : null;
    }
    if (action !== 'sync' || !job) {
        return null;
    }
    const events = job.events || [];
    for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i];
        if (e.type === 'progress' && e.data && e.data.eFaktura) {
            return null; // the sync's eFaktura step, after the accounts
        }
        if (e.type === 'progress' && e.data && e.data.account) {
            return e.data.error ? null : e.data.account;
        }
    }
    return null;
}

// The account rows of a bank card, whatever the session state: GET
// /api/bank/accounts (answer: {accounts, fetchedAt, configuredUnknown} or
// {error}; null = not loaded) and, until that is reloaded, the result of an
// accounts job that just ended (live, liveAt = when it ended): its accounts
// first (fresh balances), then the answer's other accounts.
// -> {rows, asOf: when the balances shown were fetched (null: none shown), note: text | null}
function bankAccountRows(answer, live, liveAt) {
    const ok = answer && !answer.error && Array.isArray(answer.accounts) ? answer : null;
    let rows = ok ? ok.accounts.slice() : [];
    let asOf = ok ? ok.fetchedAt || null : null;
    if (Array.isArray(live)) {
        const fresh = live.filter((a) => a && typeof a.number === 'string')
            .map((a) => Object.assign({}, rows.find((r) => r.number === a.number) || {}, a, { fetched: true }));
        rows = fresh.concat(rows.filter((r) => !fresh.some((a) => a.number === r.number)));
        asOf = liveAt || null;
    }
    if (!rows.some((r) => typeof r.balance === 'number')) {
        asOf = null;
    }
    let note = null;
    if (answer && answer.error) {
        note = 'Accounts: ' + answer.error;
    } else if (ok && ok.configuredUnknown) {
        note = 'Bank worker down: configured accounts not fetched yet are not listed.';
    }
    return { rows: rows, asOf: asOf, note: note };
}

// The note after an account's name on the bank card: "no subject" when the
// config gives it none (the bank lists it; it can be fetched, never pays).
function bankAccountTag(a) {
    return a && !a.subject ? 'no subject' : '';
}

// "Balances as of 2026-12-01 10:00 UTC (3 h ago)" for a card's balances.
function bankBalancesAsOf(iso, now) {
    if (!iso) {
        return '';
    }
    const m = String(iso).match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
    return 'Balances as of ' + (m ? m[1] + ' ' + m[2] + ' UTC' : String(iso)) + ' (' + bankAgo(iso, now) + ')';
}

// The lines under a finished sync job: a total, then one per account with
// failures (some periods, or all of it) -> [text].
function bankSyncResultLines(result) {
    const accounts = result && Array.isArray(result.accounts) ? result.accounts : [];
    const ok = accounts.filter((a) => !a.error);
    const periods = accounts.reduce((n, a) => n + (a.fetched || 0), 0);
    const rows = accounts.reduce((n, a) => n + (a.transactions || 0), 0);
    const lines = [ok.length + ' of ' + accounts.length + (accounts.length === 1 ? ' account' : ' accounts') + ' fully fetched: '
        + periods + (periods === 1 ? ' period, ' : ' periods, ') + rows + (rows === 1 ? ' transaction' : ' transactions')];
    accounts.filter((a) => a.error).forEach((a) => {
        const n = Array.isArray(a.failed) ? a.failed.length : 0;
        lines.push(n > 0 && a.fetched > 0
            ? a.account + ': ' + n + ' of ' + a.periods + ' periods failed: ' + a.error
            : a.account + ' failed: ' + a.error);
    });
    return lines;
}

// ---- eFaktura (#/bank/efaktura: every bank in one list) ----
// An invoice is one entry of GET /api/bank/efakturas: {eInvoiceId, connection (the bank
// that saved it), sender{name, orgNo}, amount, dueDate, kid, creditAccount, status,
// source{host, kind, note?}, subject, subjectBy, filed, documents, banks {<c>: listing},
// bankMismatch [{field, values: {<c>: v}}], payFrom{connection, number, name, chosen}|null,
// payFromProblem, payFromOptions [{connection, number, name, default}]}.

const EF_SUBJECTS = [['privat', 'private'], ['firma', 'company'], ['firma2', 'firma2']];

// The local calendar day 'YYYY-MM-DD' of a Date.
function efLocalDay(d) {
    const pad = (n) => (n < 10 ? '0' : '') + n;
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

// Not paid: the list's paid flag (PHP bankEfakturaPaid(): paid by our own payment,
// paidBy "personal-dashboard"; the same rule as the "NOT-PAID - " folder name); without it,
// the bank says Unpaid (or New, or nothing).
function efUnpaid(inv) {
    if (typeof inv.paid === 'boolean') {
        return !inv.paid;
    }
    return ['processed', 'paid', 'deleted'].indexOf(String(inv.status || '').toLowerCase()) === -1;
}

// The status badge: "Paid" / "Not paid" (title: the bank's own word) -> {text, title, paid}.
function efPaidBadge(inv) {
    const status = inv.status ? String(inv.status) : '';
    if (typeof inv.paid !== 'boolean') {
        return { text: status || 'No status', title: '', paid: !efUnpaid(inv) };
    }
    return { text: inv.paid ? 'Paid' : 'Not paid', title: status ? 'Bank status: ' + status : 'No status from the bank', paid: inv.paid };
}

// Due date colour of an unpaid invoice: 'overdue' (before today), 'soon'
// (today .. 7 days on), 'later'; 'none' without a date or when paid.
function efDueState(inv, today) {
    if (!efUnpaid(inv) || !ISO_DAY.test(String(inv.dueDate)) || !ISO_DAY.test(String(today))) {
        return 'none';
    }
    const days = (Date.parse(inv.dueDate + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000;
    if (days < 0) {
        return 'overdue';
    }
    return days <= 7 ? 'soon' : 'later';
}

// filter: 'all', 'subject' (no subject yet) or 'unpaid'.
function efFilter(invoices, filter) {
    const list = invoices || [];
    if (filter === 'subject') {
        return list.filter((i) => !i.subject);
    }
    return filter === 'unpaid' ? list.filter(efUnpaid) : list.slice();
}

function efCounts(invoices) {
    return { all: efFilter(invoices, 'all').length, subject: efFilter(invoices, 'subject').length, unpaid: efFilter(invoices, 'unpaid').length };
}

// An account to pay from as "<connection> · <name> <number>" (mask: the number, demo mode).
function efPayAccountText(a, mask) {
    const number = mask ? mask(String(a.number)) : String(a.number);
    return (a.connection ? a.connection + ' · ' : '') + (a.name ? a.name + ' ' : '') + number;
}

// "Pays from: <connection> · <name> <number>" (+ " (chosen)": the owner's choice), or
// the reason there is no paying account -> {problem, text}.
function efPaysFromText(inv, mask) {
    const p = inv.payFrom;
    if (p && p.number) {
        return { problem: false, text: 'Pays from: ' + efPayAccountText(p, mask) + (p.chosen ? ' (chosen)' : '') };
    }
    return { problem: true, text: inv.payFromProblem || 'No paying account' };
}

// Whether the owner's pay-from choice is no longer a candidate (PHP's payFromProblem "The
// chosen account is no longer set up for <subject>: choose again"): the select then sits
// on a disabled "choose again" option, so Default or any account is a change.
function efPayFromLost(inv) {
    return !(inv.payFrom && inv.payFrom.number) && /^The chosen account is no longer set up\b/.test(String(inv.payFromProblem || ''));
}

// One option of the pay-from select: "<connection> · <name> <number>" (+ " — default").
function efPayFromOptionText(opt, mask) {
    return efPayAccountText(opt, mask) + (opt.default ? ' — default' : '');
}

// The banks that list the invoice: "In: storebrand, sparebank1" (the saving bank first);
// '' when none is known.
function efBanksText(inv) {
    const names = [];
    if (inv.connection) {
        names.push(String(inv.connection));
    }
    Object.keys(inv.banks && typeof inv.banks === 'object' ? inv.banks : {}).forEach((c) => {
        if (names.indexOf(c) === -1) {
            names.push(c);
        }
    });
    return names.length === 0 ? '' : 'In: ' + names.join(', ');
}

// Where the banks disagree (PHP bankMismatch), one sentence, or ''. mask: demo mode
// (amounts, KID and accounts; dates and currencies stay).
//   "Banks disagree: amount 1 234,50 kr (storebrand) / 1 300 kr (sparebank1)"
const EF_MISMATCH_LABELS = { amount: 'amount', currency: 'currency', dueDate: 'due date', kid: 'KID', creditAccount: 'to account' };
function efMismatchText(inv, mask) {
    const list = Array.isArray(inv.bankMismatch) ? inv.bankMismatch : [];
    if (list.length === 0) {
        return '';
    }
    const m = mask || ((t) => String(t));
    const value = (field, v) => {
        if (v === null || v === undefined || v === '') {
            return '—';
        }
        if (field === 'amount') {
            const ore = efOre(v);
            return m(ore === null ? String(v) : efKr(ore));
        }
        if (field === 'kid') {
            return m(String(v));
        }
        if (field === 'creditAccount') {
            return m(efAccountText(String(v).replace(/\D/g, '') || v));
        }
        return String(v);
    };
    return 'Banks disagree: ' + list.map((d) => {
        const values = d.values && typeof d.values === 'object' ? d.values : {};
        return (EF_MISMATCH_LABELS[d.field] || d.field) + ' '
            + Object.keys(values).map((c) => value(d.field, values[c]) + ' (' + c + ')').join(' / ');
    }).join('; ');
}

// bank: 'all', or the pay-from bank (payFrom.connection) to show.
function efBankFilter(invoices, bank) {
    const list = invoices || [];
    return bank === 'all' ? list.slice() : list.filter((i) => !!i.payFrom && i.payFrom.connection === bank);
}

// What was saved -> {cls: ok|info|warn|bad, text, title}.
function efDocState(inv) {
    const src = inv.source || {};
    const docs = Array.isArray(inv.documents) ? inv.documents : [];
    const from = src.host ? ' from ' + src.host : '';
    if (docs.length === 0 && efKind(inv) === 'manual' && inv.noDocument === true) {
        // Saved without a document on purpose (e.g. an account transfer).
        return { cls: 'info', text: 'No document', title: 'Saved without a document (e.g. an account transfer).' };
    }
    if (docs.length === 0) {
        return { cls: 'bad', text: 'Attention', title: 'The saved document is missing.' };
    }
    if (efKind(inv) === 'manual') {
        return { cls: 'ok', text: docs[0] === 'pdf' ? 'PDF' : 'Picture', title: 'The document added in the form' };
    }
    if (src.kind === 'pdf') {
        return { cls: 'ok', text: 'PDF', title: 'Saved as PDF' + from };
    }
    const list = Array.isArray(inv.documentList) ? inv.documentList : [];
    if (list.length > 1) {
        return { cls: 'ok', text: list.length + ' documents', title: 'The page printed to PDF' + from + ' and ' + (list.length - 1) + ' linked document' + (list.length > 2 ? 's' : '') };
    }
    if (src.kind === 'html-print') {
        return { cls: 'ok', text: 'Printed', title: 'Printed to PDF' + from };
    }
    if (src.kind === 'html-snapshot') {
        return { cls: 'info', text: 'Snapshot', title: 'Saved as a picture and page snapshot (printing failed)' + from };
    }
    const note = (src.note || 'No document saved.') + (src.host ? ' (' + src.host + ')' : '');
    if (src.note === 'No handler for this site.') {
        return { cls: 'warn', text: 'No handler', title: note };
    }
    return { cls: 'warn', text: 'Not saved', title: note + ' Tried again on the next fetch.' };
}

// The ways to open the saved files: PDF and PNG as blobs, the saved HTML only
// in a sandboxed iframe (never a blob or same-origin window: it would run with
// the app's origin), MHTML not at all. A multi-document invoice: each of its
// documents (all PDFs), by index (doc), labelled with its title.
function efOpenOptions(inv) {
    const list = Array.isArray(inv.documentList) ? inv.documentList : [];
    if (list.length > 0) {
        return list.filter((d) => d && Number.isInteger(d.index))
            .map((d) => ({ format: 'pdf', doc: d.index, label: String(d.title || 'Document ' + (d.index + 1)), mode: 'blob' }));
    }
    const labels = { pdf: ['PDF', 'blob'], png: ['Picture', 'blob'], jpg: ['Picture', 'blob'], html: ['Page', 'sandbox'] };
    return (Array.isArray(inv.documents) ? inv.documents : [])
        .filter((f) => labels[f])
        .map((f) => ({ format: f, label: labels[f][0], mode: labels[f][1] }));
}

// srcdoc for the sandboxed iframe: the server's CSP for this file (no
// network, no scripts) as a meta tag ahead of the saved page.
function efSrcdoc(html) {
    return '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'">'
        + (html ? String(html) : '');
}

// The lines under a finished efaktura job (or a sync's result.efaktura).
function efResultLines(r) {
    if (!r || typeof r !== 'object') {
        return [];
    }
    if (r.error) {
        return ['eFaktura failed: ' + r.error];
    }
    let head = 'eFaktura: ' + (r.found || 0) + ' found, ' + (r.saved || 0) + ' saved';
    if (r.none) {
        head += ' (' + r.none + ' without a document)';
    }
    head += ', ' + (r.skipped || 0) + ' saved before';
    if (r.failed) {
        head += ', ' + r.failed + ' failed';
    }
    if (r.statusUpdated) {
        head += ', ' + r.statusUpdated + ' updated';
    }
    if (r.attention) {
        head += ', ' + r.attention + (r.attention === 1 ? ' needs' : ' need') + ' attention';
    }
    const lines = [head];
    (Array.isArray(r.invoices) ? r.invoices : []).filter((i) => i && i.error).forEach((i) => {
        const sender = i.sender && typeof i.sender === 'object' ? i.sender.name : i.sender;
        lines.push((sender || i.eInvoiceId) + ': ' + i.error);
    });
    return lines;
}

// An efaktura job (or the eFaktura step of a sync), from data.counts of its
// latest progress event (running) or its result (done) -> {text, detail} or null
// (nothing to say: let jobSummary() speak). detail: the latest per-invoice
// message ("<sender>: saved (pdf) 2 of 9"), shown muted under it.
//   running: "Saving in progress: 9 found, 2 of 7 saved (1 without a document), 2 saved before"
//   done:    "Done: 9 found, 7 saved (3 without a document), 2 saved before, 0 failed"
function efJobProgress(action, job) {
    if (!job || (action !== 'efaktura' && action !== 'sync')) {
        return null;
    }
    const state = job.state;
    if (state === 'failed' || state === 'interrupted') {
        return null;
    }
    const n = (v) => (typeof v === 'number' && v >= 0 ? v : 0);
    // statusUpdated: a known invoice's status or another bank's listing of it changed.
    const extra = (c) => (n(c.statusUpdated) > 0 ? ', ' + n(c.statusUpdated) + ' updated' : '');
    const doc = (k) => (k > 0 ? ' (' + k + ' without a document)' : '');
    if (state === 'done') {
        const r = action === 'sync' ? null : job.result;
        if (!r || typeof r !== 'object' || typeof r.found !== 'number') {
            return null;
        }
        return { text: 'Done: ' + n(r.found) + ' found, ' + n(r.saved) + ' saved' + doc(n(r.none)) + ', ' + n(r.skipped) + ' saved before, '
            + n(r.failed) + ' failed' + extra(r), detail: null };
    }
    const events = Array.isArray(job.events) ? job.events : [];
    for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i];
        if (e && e.type === 'progress' && e.data && e.data.account) {
            return null; // a sync still on the accounts
        }
        if (!e || e.type !== 'progress' || !e.data || !e.data.eFaktura || !e.data.counts || typeof e.data.counts !== 'object') {
            continue;
        }
        const c = e.data.counts;
        let text = 'Saving in progress: ' + n(c.found) + ' found, ' + n(c.saved) + ' of ' + n(c.toSave) + ' saved' + doc(n(c.savedWithoutDocument))
            + ', ' + n(c.savedBefore) + ' saved before';
        if (n(c.failed) > 0) {
            text += ', ' + n(c.failed) + ' failed';
        }
        text += extra(c);
        const msg = typeof e.message === 'string' && !/^eFaktura: /.test(e.message) ? e.message : null;
        return { text: (action === 'sync' ? 'eFaktura: ' : '') + text, detail: msg };
    }
    return null;
}

// ---- demo mode: masks applied at render time (the data is never changed) ----

// Every digit -> ■, the rest kept: account numbers, and amounts after
// formatMoney() ("−12 345.67" -> "−■■ ■■■.■■").
function demoDigits(text) {
    return String(text).replace(/\d/g, '■');
}

// Everything but whitespace -> ■: transaction descriptions.
function demoText(text) {
    return String(text).replace(/\S/gu, '■');
}

// Free text (job messages, errors, audit details) in demo mode: the given
// account numbers, anything shaped like one (1234.56.78901, also with
// spaces), any run of 5+ digits and any decimal number (an amount, with its
// digit groups) -> ■ per digit. Dates, times and short counts stay.
function demoScrub(text, numbers) {
    let out = String(text);
    (numbers || []).filter((n) => typeof n === 'string' && n !== '')
        .sort((a, b) => b.length - a.length)
        .forEach((n) => {
            out = out.split(n).join(demoDigits(n));
        });
    return out
        .replace(/\d{4}[. ]\d{2}[. ]\d{5}/g, demoDigits)
        .replace(/\d{5,}/g, demoDigits)
        .replace(/\d+(?:[   ]\d{3})*[.,]\d+/g, demoDigits)
        // Whole kroner before "kr" ("549 kr", "60 000 kr"): the pay job's texts.
        .replace(/\d+(?:[   ]\d{3})*(?=[   ]?kr\b)/g, demoDigits);
}

// ---- paying eFakturas (the worker's pay job; app only) ----
// The selection and review follow the worker's rules (payments.ts): PHP marks each
// invoice payable (bankEfakturaPayable) and gives payLimits {canPay, maxPaymentNok,
// maxBatchNok, maxBatch}; the worker checks everything again before the bank is touched.

const NORWEGIAN_DAY = /^(\d{2})\.(\d{2})\.(\d{4})$/;

// The day in Oslo (the bank's day) of a Date: 'YYYY-MM-DD'.
function efOsloDay(d) {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
    const get = (t) => (parts.find((p) => p.type === t) || {}).value || '';
    return get('year') + '-' + get('month') + '-' + get('day');
}

// The payment date (payments.ts paymentDate): the due date; today (Oslo) when due
// today or overdue. null without a due date.
function efPaymentDate(due, today) {
    if (!ISO_DAY.test(String(due)) || !ISO_DAY.test(String(today))) {
        return null;
    }
    return due >= today ? due : today;
}

// A NOK amount in whole øre (null: not a number of whole øre).
function efOre(amount) {
    if (typeof amount !== 'number' || !isFinite(amount)) {
        return null;
    }
    const ore = Math.round(amount * 100);
    return Math.abs(amount * 100 - ore) < 1e-6 ? ore : null;
}

// Øre as Norwegian kroner text, like the worker's messages and the folder names:
// "1 234,50 kr", "50 000 kr" (",00" dropped).
function efKr(ore) {
    const abs = Math.abs(ore);
    const whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    const dec = abs % 100;
    return (ore < 0 ? '−' : '') + whole + (dec === 0 ? '' : ',' + (dec < 10 ? '0' : '') + dec) + ' kr';
}

// An account number for display: 11 digits as 1234.56.78901, anything else as given.
function efAccountText(v) {
    const d = String(v === null || v === undefined ? '' : v);
    return /^\d{11}$/.test(d) ? d.substring(0, 4) + '.' + d.substring(4, 6) + '.' + d.substring(6) : d;
}

// The checkbox of an invoice row -> {show, enabled, title}: paid ones have none; the
// others are enabled only when PHP says payable (title: why not, as a tooltip), its
// pay-from bank can pay (limitsByConn: payLimits), and it pays from the bank of what is
// already selected (selectedBank; null = nothing selected): one bank per payment.
// isSelected: the row is in the selection already. It can always be unticked, even when it
// could not be ticked now (its pay-from moved to another bank); the title says why.
function efSelectState(inv, limitsByConn, selectedBank, isSelected, selectedKind) {
    if (!inv || inv.paid === true) {
        return { show: false, enabled: false, title: '' };
    }
    const st = efTickState(inv, limitsByConn, selectedBank, selectedKind);
    return isSelected && !st.enabled ? { show: true, enabled: true, title: st.title } : st;
}
// Whether an unselected row can be ticked now.
// selectedKind: the kind of what is selected ('efaktura' / 'manual'; null = nothing):
// one kind per payment (the banks pay them in different flows).
function efTickState(inv, limitsByConn, selectedBank, selectedKind) {
    if (inv.payable !== true) {
        return { show: true, enabled: false, title: inv.notPayableReason || 'This invoice cannot be paid here.' };
    }
    const bank = inv.payFrom ? inv.payFrom.connection : null;
    const limits = bank && limitsByConn ? limitsByConn[bank] : null;
    if (!limits || !efCanPay(limits, efKind(inv))) {
        return { show: true, enabled: false, title: 'This bank cannot pay from Personal Dashboard.' };
    }
    if (selectedKind && efKind(inv) !== selectedKind) {
        return { show: true, enabled: false, title: 'One kind per payment: pay the ' + EF_KIND_NAMES[selectedKind] + ' selection first.' };
    }
    if (selectedBank && bank !== selectedBank) {
        return { show: true, enabled: false, title: 'One bank per payment: pay the ' + selectedBank + ' selection first.' };
    }
    return { show: true, enabled: true, title: 'Select to pay' };
}

// The selected invoices that can go in one payment -> {items (payable, list order), ids,
// count, sumOre, connection (the pay-from bank; null unless exactly one), kind ('efaktura' /
// 'manual'; null unless exactly one), action (the job: pay / payManual), problems, ok}.
// Ids no longer payable (or gone) are dropped. Problems: two banks (one pay job per
// bank), the bank cannot pay, too many, the sum over that bank's maxBatchNok.
function efSelection(invoices, selected, limitsByConn) {
    const want = selected instanceof Set ? selected : new Set(selected || []);
    const items = (invoices || []).filter((i) => want.has(i.eInvoiceId) && i.payable === true && i.paid !== true);
    const sumOre = items.reduce((s, i) => s + (efOre(i.amount) || 0), 0);
    const banks = [];
    items.forEach((i) => {
        const c = i.payFrom ? i.payFrom.connection : null;
        if (banks.indexOf(c) === -1) {
            banks.push(c);
        }
    });
    const connection = banks.length === 1 && banks[0] ? banks[0] : null;
    const limits = connection && limitsByConn ? limitsByConn[connection] || null : null;
    const kinds = [];
    items.forEach((i) => {
        if (kinds.indexOf(efKind(i)) === -1) {
            kinds.push(efKind(i));
        }
    });
    const kind = kinds.length === 1 ? kinds[0] : null;
    const problems = [];
    if (kinds.length > 1) {
        problems.push('One kind per payment.');
    }
    if (banks.length > 1) {
        problems.push('One bank per payment.');
    } else if (items.length > 0 && (!limits || !efCanPay(limits, kind || 'efaktura'))) {
        problems.push('This bank cannot pay from Personal Dashboard.');
    }
    const max = limits && limits.maxBatch ? limits.maxBatch : 20;
    if (items.length > max) {
        problems.push('At most ' + max + ' invoices in one payment.');
    }
    if (limits && typeof limits.maxBatchNok === 'number' && sumOre > limits.maxBatchNok * 100) {
        problems.push('The total ' + efKr(sumOre) + ' is over the limit of ' + efKr(limits.maxBatchNok * 100) + ' per payment batch.');
    }
    return { items: items, ids: items.map((i) => i.eInvoiceId), count: items.length, sumOre: sumOre, connection: connection,
        kind: kind, action: kind === 'manual' ? 'payManual' : 'pay', problems: problems, ok: items.length > 0 && problems.length === 0 };
}

// The sticky bar's button text: "Pay 2 invoices — total 1 730,50 kr" (mask: demo mode).
function efPayBarText(sel, mask) {
    const total = efKr(sel.sumOre);
    return 'Pay ' + sel.count + (sel.count === 1 ? ' invoice' : ' invoices') + ' — total ' + (mask ? mask(total) : total);
}

// The review panel: one row per selected invoice -> {eInvoiceId, sender, amount, due,
// payDate, payDateNote, from, to, kid}. The payment date rule as the worker's; the
// account to pay from is PHP's payFrom (bank · name number). mask: demo mode (digits).
function efReviewRows(items, today, mask) {
    const m = mask || ((t) => String(t));
    return (items || []).map((i) => {
        const pay = efPaymentDate(i.dueDate, today);
        const ore = efOre(i.amount);
        return Object.assign({
            eInvoiceId: i.eInvoiceId,
            sender: (i.sender && i.sender.name) || 'Unknown sender',
            amount: ore === null ? '—' : m(efKr(ore)),
            due: i.dueDate || '—',
            payDate: pay || '—',
            payDateNote: pay !== null && pay !== i.dueDate ? 'overdue: paid today' : '',
            from: i.payFrom && i.payFrom.number ? efPayAccountText(i.payFrom, m) : '—',
            to: i.creditAccount ? m(efAccountText(i.creditAccount)) : '—',
            kid: i.kid ? m(i.kid) : '—',
        }, efKind(i) === 'manual' ? {
            // A manual payment: its message (when no KID) and the first-payment note.
            message: i.message ? m(String(i.message)) : '',
            note: i.firstToAccount === true ? EF_FIRST_PAYMENT : '',
        } : {});
    });
}

// Normalised values of one payment, for pairing a bank line with an expected payment.
function efPayKey(from, date, ore, to, kid, message) {
    const digits = (v) => String(v === null || v === undefined ? '' : v).replace(/\D/g, '');
    const d = String(date || '').trim();
    const n = d.match(NORWEGIAN_DAY);
    const msg = String(message === null || message === undefined ? '' : message).replace(/\s+/g, ' ').trim();
    return [digits(from), n ? n[3] + '-' + n[2] + '-' + n[1] : d, ore === null ? '' : String(ore), digits(to), digits(kid), msg].join('|');
}

// The bank's amount text ("1 234,50", "kr 99,00") -> øre, else null.
function efOreOfText(text) {
    const t = String(text || '').replace(/[   ]/g, ' ').trim().replace(/^(kr|nok)\s*/i, '').replace(/\s*(kr|nok)$/i, '');
    const m = t.match(/^(\d{1,3}(?:([ .])\d{3})(?:\2\d{3})*|\d+)(?:,(\d{1,2}))?$/);
    if (!m) {
        return null;
    }
    return Number(m[1].replace(/[ .]/g, '')) * 100 + (m[3] === undefined ? 0 : Number(m[3].padEnd(2, '0')));
}

// The approve-payment question's data {token, expected, signing, matches, sumNok, text,
// secondsLeft} -> what the approval panel shows: rows {expected, line, match} (each
// expected payment next to the bank's line for the same payment; match = the worker's
// matches[i] and such a line found), the bank's lines left over (extra), allMatch, and
// canApprove: only when every expected payment matched, the counts agree and nothing is
// left over. oneByOneNote: when the bank approves the invoices one at a time
// (data.oneByOne, SpareBank 1; with data.bankIdEach, Flekkefjord), what that means for BankID; else ''. The token itself is
// not in the model (the panel keeps it).
const EF_ONE_BY_ONE_NOTE = 'SpareBank 1 approves these one at a time: you may get a BankID request (with a code word) for each invoice. '
    + 'For invoices the bank does not ask BankID for, this approval is the only confirmation.';
// data.bankIdEach (a bank that signs each payment with its own BankID: Flekkefjord's manual payments).
const EF_BANKID_EACH_NOTE = 'The bank signs these one at a time: you get a BankID request (with a code word) for each payment. '
    + 'Personal Dashboard checks each against the bank before showing its code word.';
function efApproval(data) {
    const d = data && typeof data === 'object' ? data : {};
    const expected = Array.isArray(d.expected) ? d.expected : [];
    const signing = Array.isArray(d.signing) ? d.signing : [];
    const matches = Array.isArray(d.matches) ? d.matches : [];
    const used = signing.map(() => false);
    const clean = (l) => !!l && (!Array.isArray(l.extra) || l.extra.length === 0);
    const lineKey = (l) => (l ? efPayKey(l.fromAccount, l.date, efOreOfText(l.amount), l.toAccount, l.kid, l.message) : '');
    const rows = expected.map((e, i) => {
        const key = efPayKey(e.fromAccount, e.paymentDate, efOre(e.amount), e.toAccount, e.kid, e.message);
        let j = signing.findIndex((l, k) => !used[k] && clean(l) && lineKey(l) === key);
        if (j < 0 && i < signing.length && !used[i]) {
            j = i; // shown side by side, not a match
        }
        const found = j >= 0 && clean(signing[j]) && lineKey(signing[j]) === key;
        if (j >= 0) {
            used[j] = true;
        }
        return { expected: e, line: j >= 0 ? signing[j] : null, match: matches[i] === true && found };
    });
    const extra = signing.filter((l, k) => !used[k]);
    const allMatch = rows.length > 0 && rows.every((r) => r.match) && extra.length === 0 && matches.length === expected.length && signing.length === expected.length;
    return {
        rows: rows, extra: extra, allMatch: allMatch, canApprove: allMatch && typeof d.token === 'string' && d.token !== '',
        count: expected.length, sumOre: expected.reduce((s, e) => s + (efOre(e.amount) || 0), 0), text: typeof d.text === 'string' ? d.text : '',
        oneByOneNote: d.oneByOne === true ? (d.bankIdEach === true ? EF_BANKID_EACH_NOTE : EF_ONE_BY_ONE_NOTE) : '',
    };
}

// Seconds left to answer the approval: the worker's secondsLeft counted from the
// question's time (server clock) and from when this page first saw it (local clock),
// whichever ends first, so a clock difference can only shorten it. -> {seconds, text, expired}.
function efCountdown(eventTimeMs, secondsLeft, firstSeenMs, nowMs) {
    const left = typeof secondsLeft === 'number' && secondsLeft >= 0 ? secondsLeft : 120;
    const ends = [firstSeenMs + left * 1000];
    if (typeof eventTimeMs === 'number' && isFinite(eventTimeMs)) {
        ends.push(eventTimeMs + left * 1000);
    }
    const seconds = Math.max(0, Math.floor((Math.min.apply(null, ends) - nowMs) / 1000));
    if (seconds === 0) {
        return { seconds: 0, text: 'Time is up: nothing is signed.', expired: true };
    }
    return { seconds: seconds, text: Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') + ' left to approve', expired: false };
}

// What Personal Dashboard knows of an earlier payment of an invoice (its payment marker,
// the duplicate question's data.earlier), as one sentence.
function efEarlierText(earlier) {
    const mk = earlier && typeof earlier === 'object' ? earlier : null;
    const at = (t) => (typeof t === 'string' && t ? auditTime(t) + ' UTC' : 'an unknown time');
    if (!mk) {
        return 'Personal Dashboard has no record of paying this invoice before.';
    }
    if (mk.state === 'failed' && mk.status === 'NOT_SIGNED') {
        return 'An earlier try (' + at(mk.startedAt) + ') stopped before anything was signed.';
    }
    if (mk.state === 'failed') {
        return 'An earlier payment (' + at(mk.startedAt) + ') was not completed: the bank\'s receipt said ' + (mk.status || 'not completed') + '.';
    }
    if (mk.state === 'cleared') {
        return 'An earlier payment (' + at(mk.startedAt) + ') had an unknown result; it was released by hand ' + at(mk.clearedAt)
            + (mk.clearedBy ? ' by ' + mk.clearedBy : '') + ' after checking the bank.';
    }
    if (mk.state === 'completed') {
        return 'Personal Dashboard paid this invoice (' + at(mk.startedAt) + ').';
    }
    return 'A payment started ' + at(mk.startedAt) + ' has an unknown result: check the bank\'s outgoing payments before answering.';
}

// The confirm-duplicate question's data {token, item, earlier} -> what its panel shows.
function efDuplicate(data, mask) {
    const m = mask || ((t) => String(t));
    const it = data && data.item && typeof data.item === 'object' ? data.item : {};
    const ore = efOre(it.amount);
    return {
        sender: it.sender || 'Unknown sender',
        amount: ore === null ? '—' : m(efKr(ore)),
        payDate: it.paymentDate || '—',
        to: it.toAccount ? m(efAccountText(it.toAccount)) : '—',
        kid: it.kid ? m(it.kid) : '—',
        earlier: efEarlierText(data ? data.earlier : null),
    };
}

// The payment state of an invoice row (paid, or its marker) -> null (nothing to show) or
// {cls: unknown|failed|cleared|paid, text, canRelease}. Unknown (signing, or any state
// the worker does not count as resolved) can be released by hand after checking the bank.
function efPaymentState(inv) {
    if (!inv) {
        return null;
    }
    if (inv.paid === true) {
        return { cls: 'paid', text: 'Paid by Personal Dashboard' + (inv.paidAt ? ' ' + String(inv.paidAt).substring(0, 10) : ''), canRelease: false };
    }
    if (inv.payment === null || inv.payment === undefined) {
        return null;
    }
    const mk = typeof inv.payment === 'object' ? inv.payment : {};
    if (mk.state === 'failed') {
        return { cls: 'failed', text: mk.status === 'NOT_SIGNED' ? 'An earlier payment stopped before signing' : 'An earlier payment was not completed (' + (mk.status || 'rejected') + ')', canRelease: false };
    }
    if (mk.state === 'cleared') {
        return { cls: 'cleared', text: 'An unknown payment result was released by hand' + (mk.clearedAt ? ' ' + String(mk.clearedAt).substring(0, 10) : ''), canRelease: false };
    }
    if (mk.state === 'completed') {
        return { cls: 'paid', text: 'Paid by Personal Dashboard', canRelease: false };
    }
    return { cls: 'unknown', text: 'Payment result unknown — check the bank', canRelease: true };
}

// The release asks to type the last 4 characters of the invoice's id (or the whole id).
function efReleaseCode(id) {
    const s = String(id || '');
    return s.length <= 4 ? s : s.substring(s.length - 4);
}
function efReleaseMatches(id, typed) {
    const t = String(typed || '').trim();
    return t !== '' && (t === efReleaseCode(id) || t === String(id));
}

// The two ways to settle an unknown payment result by hand after checking the bank's
// outgoing payments, both behind the same typed code: 'release' (it was NOT paid:
// payment-clear, payable again) and 'paid' (it WAS paid: payment-paid, paidBy set).
const EF_RESOLVE = {
    release: {
        endpoint: 'payment-clear', button: 'Not paid — release so it can be paid again', submit: 'Release (not paid)',
        prompt: 'Release it only if the bank shows it was NOT paid.', verb: 'release it',
        busy: 'Releasing…', done: 'Released: it can be paid again.', failed: 'Not released: ', demo: 'Turn demo mode off to release it.',
    },
    paid: {
        endpoint: 'payment-paid', button: 'It was paid — mark as paid', submit: 'Mark as paid',
        prompt: 'Mark it paid only if the bank shows the payment WAS made (in its outgoing payments).', verb: 'mark it as paid',
        busy: 'Marking as paid…', done: 'Marked as paid.', failed: 'Not marked as paid: ', demo: 'Turn demo mode off to mark it as paid.',
    },
};
const EF_RESOLVE_KINDS = ['release', 'paid'];
function efResolveAction(kind) {
    return Object.prototype.hasOwnProperty.call(EF_RESOLVE, kind) ? EF_RESOLVE[kind] : null;
}
// The confirmation form's label: what to check first and the code to type.
function efResolvePrompt(kind, id) {
    const a = efResolveAction(kind);
    if (!a) {
        return '';
    }
    return a.prompt + ' Type ' + efReleaseCode(id) + ' (the end of its id ' + String(id) + ') to ' + a.verb + ':';
}

// The job line of a pay job -> {text, detail} or null (jobSummary() speaks: BankID, the
// password, failures). Steps: register, registered (n of m), open-signing, the owner's
// questions, sign, receipt, resolve (earlier unknown payments).
function efPayProgress(job) {
    if (!job || job.state === 'failed' || job.state === 'interrupted') {
        return null;
    }
    if (job.state === 'done') {
        const r = job.result;
        if (!r || typeof r !== 'object' || typeof r.count !== 'number') {
            return null;
        }
        return { text: 'Done: ' + (r.paid || 0) + ' of ' + r.count + ' paid', detail: null };
    }
    const events = Array.isArray(job.events) ? job.events : [];
    const last = events.length > 0 ? events[events.length - 1] : null;
    if (!last) {
        return null;
    }
    if (last.type === 'input-needed' && last.kind === 'approve-payment') {
        return { text: 'Waiting for your approval', detail: null };
    }
    if (last.type === 'input-needed' && last.kind === 'confirm-duplicate') {
        return { text: 'The bank asks about a possible duplicate', detail: null };
    }
    if (last.type !== 'progress' || !last.data || !last.data.pay) {
        return null;
    }
    const d = last.data;
    const texts = {
        register: () => 'Registering ' + (d.count || 0) + (d.count === 1 ? ' payment…' : ' payments…'),
        registered: () => 'Registering: ' + d.n + ' of ' + d.of + ' registered',
        'open-signing': () => 'Opening the bank\'s signing page…',
        sign: () => 'Signing with BankID…',
        receipt: () => 'Reading the receipt…',
        resolve: () => 'Checking earlier payments with an unknown result…',
    };
    return { text: texts[d.step] ? texts[d.step]() : 'Working…', detail: typeof last.message === 'string' && d.step !== 'register' ? last.message : null };
}

// The lines under a finished pay job (its result): a total, then one per invoice.
function efPayResultLines(r) {
    if (!r || typeof r !== 'object' || !Array.isArray(r.items)) {
        return [];
    }
    const lines = [(r.paid || 0) + ' of ' + r.count + ' paid, ' + efKr(efOre(r.sumNok) || 0) + ' in all'];
    r.items.forEach((i) => {
        const what = i.paid || i.outcome === 'paid' ? 'paid'
            : (i.outcome === 'failed' ? 'not paid' + (i.status ? ' (' + i.status + ')' : '') : 'result unknown — check the bank');
        lines.push((i.sender || i.eInvoiceId) + ', ' + efKr(efOre(i.amount) || 0) + ', ' + (i.paymentDate || '—') + ': ' + what);
    });
    return lines;
}

// ---- manual invoices (paper, email, EHF; the app's form) ----
// The form's checks are PHP's bankManualValidate() (authoritative; same rules, same texts),
// so a typo is caught before saving. Paid by the job payManual (one kind per payment).

const EF_KIND_NAMES = { efaktura: 'eFaktura', manual: 'manual' };
const EF_FIRST_PAYMENT = 'First payment to this account from Personal Dashboard';

// 'manual' or 'efaktura' (the list's kind; an item without one is an eFaktura).
function efKind(inv) {
    return inv && inv.kind === 'manual' ? 'manual' : 'efaktura';
}

// kind: 'all', 'efaktura' or 'manual'.
function efKindFilter(invoices, kind) {
    const list = invoices || [];
    return kind === 'efaktura' || kind === 'manual' ? list.filter((i) => efKind(i) === kind) : list.slice();
}

// Whether a bank's payLimits can pay this kind (manual: canPayManual).
function efCanPay(limits, kind) {
    return !!limits && (kind === 'manual' ? limits.canPayManual === true : limits.canPay === true);
}

// A Norwegian account number with a right mod 11 check digit (PHP bankAccountCheckOk).
function efAccountCheckOk(text) {
    const t = String(text === null || text === undefined ? '' : text).trim();
    if (!/^[0-9. ]+$/.test(t)) {
        return false;
    }
    const d = t.replace(/[. ]/g, '');
    if (!/^\d{11}$/.test(d)) {
        return false;
    }
    const sum = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2].reduce((s, w, i) => s + w * Number(d[i]), 0);
    const r = sum % 11;
    const check = r === 0 ? 0 : 11 - r;
    return check !== 10 && check === Number(d[10]);
}

// A KID of 2-25 digits with a mod 10 or mod 11 check digit (PHP bankKidCheckOk).
function efKidCheckOk(text) {
    if (typeof text !== 'string' || !/^\d{2,25}$/.test(text)) {
        return false;
    }
    const body = text.slice(0, -1);
    const last = Number(text.slice(-1));
    let luhn = 0;
    let m11 = 0;
    for (let i = body.length - 1, k = 0; i >= 0; i--, k++) {
        let x = Number(body[i]);
        m11 += x * (2 + (k % 6));
        if (k % 2 === 0) {
            x *= 2;
            if (x > 9) {
                x -= 9;
            }
        }
        luhn += x;
    }
    const c10 = (10 - (luhn % 10)) % 10;
    const r = m11 % 11;
    const c11 = r === 0 ? 0 : 11 - r;
    return last === c10 || (c11 !== 10 && last === c11);
}

// An amount typed in the form ("1 234,50", "1234.5", 99) -> øre, else null.
function efManualOre(v) {
    if (typeof v === 'number') {
        return efOre(v);
    }
    const t = String(v === null || v === undefined ? '' : v).replace(/[  ]/g, '').trim();
    if (!/^\d+(?:[.,]\d{1,2})?$/.test(t)) {
        return null;
    }
    return efOre(Number(t.replace(',', '.')));
}

// The form's fields -> {field: text} of what is wrong ({} = fine), the texts of PHP's
// bankManualValidate(). The document is optional (none: "No document")
//; a picked file and "Remove the document" together are an error.
function efManualErrors(f) {
    const v = f || {};
    const errors = {};
    const name = String(v.senderName || '').replace(/\s+/g, ' ').trim();
    if (name === '' || /[\u0000-\u001f\u007f]/.test(name)) {
        errors.senderName = 'Sender name is required.';
    } else if ([...name].length > 120) {
        errors.senderName = 'Sender name is at most 120 characters.';
    }
    const org = String(v.senderOrgNo || '').replace(/ /g, '').trim();
    if (org !== '' && !/^\d{9}$/.test(org)) {
        errors.senderOrgNo = 'Org no is 9 digits.';
    }
    const acc = String(v.creditAccount || '').trim();
    if (!/^[0-9. ]+$/.test(acc) || !/^\d{11}$/.test(acc.replace(/[. ]/g, ''))) {
        errors.creditAccount = 'Account to pay to is 11 digits.';
    } else if (!efAccountCheckOk(acc)) {
        errors.creditAccount = 'Account to pay to: the check digit is wrong (a typo?).';
    }
    const kid = String(v.kid || '').replace(/ /g, '').trim();
    const msg = String(v.message || '').replace(/\s+/g, ' ').trim();
    if (kid !== '' && msg !== '') {
        errors.kid = 'Give a KID or a message, not both.';
    } else if (kid === '' && msg === '') {
        errors.kid = 'Give a KID or a message.';
    } else if (kid !== '' && !/^\d{2,25}$/.test(kid)) {
        errors.kid = 'KID is 2 to 25 digits.';
    } else if (kid !== '' && !efKidCheckOk(kid)) {
        errors.kid = 'KID: the check digit is wrong (a typo?).';
    } else if (msg !== '' && ([...msg].length > 140 || /[\u0000-\u001f\u007f]/.test(String(v.message)))) {
        errors.message = 'Message is at most 140 characters, one line.';
    }
    const ore = efManualOre(v.amount);
    if (ore === null || ore <= 0) {
        errors.amount = 'Amount is a number of kroner above 0 (at most two decimals).';
    } else if (ore > 1000000000) {
        errors.amount = 'Amount is too large.';
    }
    if (!ISO_DAY.test(String(v.dueDate || '')) || isNaN(Date.parse(v.dueDate + 'T00:00:00Z'))
        || new Date(Date.parse(v.dueDate + 'T00:00:00Z')).toISOString().substring(0, 10) !== v.dueDate) {
        errors.dueDate = 'Due date is required (YYYY-MM-DD).';
    }
    if (!EF_SUBJECTS.some((s) => s[0] === v.subject)) {
        errors.subject = 'Pick a subject.';
    }
    if (v.document && v.removeDocument === true) {
        errors.document = 'Pick a new document or remove it, not both.';
    }
    return errors;
}

// The JSON "fields" part of the form's request (no document; allowDuplicate after the warning).
function efManualPayload(f, allowDuplicate) {
    const v = f || {};
    return {
        senderName: String(v.senderName || ''), senderOrgNo: String(v.senderOrgNo || ''), creditAccount: String(v.creditAccount || ''),
        kid: String(v.kid || ''), message: String(v.message || ''), amount: String(v.amount === undefined || v.amount === null ? '' : v.amount),
        dueDate: String(v.dueDate || ''), subject: String(v.subject || ''), allowDuplicate: allowDuplicate === true,
        removeDocument: v.removeDocument === true,
    };
}

// A manual invoice of the list -> the edit form's fields (the amount as Norwegian text).
function efManualFormOf(inv) {
    const i = inv || {};
    const ore = efOre(i.amount);
    return {
        senderName: (i.sender && i.sender.name) || '', senderOrgNo: (i.sender && i.sender.orgNo) || '',
        creditAccount: i.creditAccount ? efAccountText(i.creditAccount) : '', kid: i.kid || '', message: i.message || '',
        amount: ore === null ? '' : (ore % 100 === 0 ? String(ore / 100) : (ore / 100).toFixed(2).replace('.', ',')),
        dueDate: i.dueDate || '', subject: i.subject || '',
    };
}

// The duplicate warning (409 details.duplicates) as lines.
function efDuplicateLines(dups) {
    return (Array.isArray(dups) ? dups : []).map((d) => (d.sender || 'Unknown sender') + ', due ' + (d.dueDate || '—')
        + (d.kind === 'manual' ? ' (manual)' : ' (eFaktura)') + (d.paid ? ', paid' : ', not paid'));
}

// The row's kind label.
function efKindText(inv) {
    return efKind(inv) === 'manual' ? 'Manual' : 'eFaktura';
}

// The reference of a payment for display: the KID, else "Message: …" (mask: demo mode).
function efRefText(kid, message, mask) {
    const m = mask || ((t) => String(t));
    if (kid) {
        return 'KID ' + m(String(kid));
    }
    return message ? 'Message: ' + m(String(message)) : '—';
}

if (typeof module !== 'undefined') {
    module.exports = {
        jobSummary, sessionText, formatAmount, signoutResultText, bankCoverage, bankFetchRange, bankTxEmptyText,
        bankBadge, bankSessionDetail, formatMoney, bankTxTotals, bankTxMonths, auditTime, auditDetailsText, auditOutcomeClass,
        bankAgo, bankFetchStatus, bankJobAccount, bankAccountRows, bankAccountTag, bankBalancesAsOf, bankSyncResultLines, demoDigits, demoText, demoScrub,
        EF_SUBJECTS, efLocalDay, efUnpaid, efPaidBadge, efJobProgress, efDueState, efFilter, efCounts, efPaysFromText, efPayFromOptionText, efPayFromLost, efBanksText, efMismatchText, efBankFilter, efDocState, efOpenOptions, efSrcdoc, efResultLines,
        efOsloDay, efAccountText, efPaymentDate, efOre, efKr, efSelectState, efSelection, efPayBarText, efReviewRows, efApproval, efOreOfText, efCountdown,
        efEarlierText, efDuplicate, efPaymentState, efReleaseCode, efReleaseMatches, EF_RESOLVE_KINDS, efResolveAction, efResolvePrompt, efPayProgress, efPayResultLines,
        EF_FIRST_PAYMENT, efKind, efKindFilter, efCanPay, efAccountCheckOk, efKidCheckOk, efManualOre, efManualErrors, efManualPayload, efManualFormOf,
        efDuplicateLines, efKindText, efRefText,
    };
}
