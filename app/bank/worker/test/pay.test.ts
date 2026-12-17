// The pay job (jobs.ts #pay) against a stub bank: nothing is signed without
// the owner's approval of exactly this batch AND an exact match of the
// bank's signing text. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobRunner } from '../src/jobs.ts';
import type { Job } from '../src/jobs.ts';
import { setAuditDir } from '../src/audit.ts';
import { parseSigningText, SigningNotStartedError } from '../src/payments.ts';
import type { AuditEntry } from '../src/audit.ts';
import type { Connection } from '../src/config.ts';
import type { BankingSolution, Feature, PaymentItem, ReceiptItem, Registered, SessionInfo, SigningLine, SigningPage } from '../src/types.ts';

const LOGGED_IN: SessionInfo = { loggedIn: true, expiresAt: null, bankSessionId: 'fake-session-1' };
const CONN: Connection = {
  id: 'fakebank', implementation: 'fakebank', accounts: [
    { number: '1234.56.78901', name: 'Fake brukskonto', subject: 'privat' },
    { number: '1234.56.78902', name: 'Fake drift', subject: 'firma' },
  ],
};
const pdf = Buffer.from('%PDF-1.4 fake\n%%EOF\n');

function meta(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    connection: 'fakebank', eInvoiceId: id, sender: { name: `Fake ${id} AS`, orgNo: '999999991' }, amount: 1234.5, currency: 'NOK',
    dueDate: '2026-12-20', kid: '0000000012345', creditAccount: '1234.56.78990', status: 'UNPAID', documentType: 'INVOICE',
    source: { host: 'fakebank.test', kind: 'pdf' }, savedAt: '2026-12-01T10:00:00Z', subject: 'privat', subjectBy: 'picked', ...over,
  };
}
// A filed invoice folder as PHP makes it; returns its metadata.json path.
function filed(root: string, id: string, over: Record<string, unknown> = {}): string {
  const m = meta(id, over);
  const d = path.join(root, 'invoices', String(m.subject ?? 'privat'), '2026', `NOT-PAID - ${m.dueDate} - ${id}`);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'faktura.pdf'), pdf);
  fs.writeFileSync(path.join(d, 'metadata.json'), JSON.stringify(m));
  return path.join(d, 'metadata.json');
}
const readMeta = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

// The signing line the bank shows for a payment (as the fake bank writes it).
function lineFor(p: PaymentItem, over: Partial<SigningLine> = {}): SigningLine {
  const [y, m, d] = p.paymentDate.split('-');
  return {
    fromAccount: p.fromAccount, date: `${d}.${m}.${y}`, amount: `${p.amount.toFixed(2).replace('.', ',')} NOK`, toAccount: p.toAccount,
    kid: p.kid ?? '', ownText: p.sender, paymentType: 'Standard betaling', extra: [], ...over,
  };
}

// The bank's signing text with these blocks (as the fake bank writes it).
const textOf = (l: SigningLine): string => ['Godkjenne betaling', '------------------', `Fra konto: ${l.fromAccount}`, `Dato: ${l.date}`,
  `Beløp: ${l.amount}`, `Til konto: ${l.toAccount}`, `KID: ${l.kid}`, `Egen tekst: ${l.ownText}`, `Betalingstype: ${l.paymentType}`, ...l.extra].join('\n');

type Log = { calls: string[]; registered: PaymentItem[]; duplicateAnswers: boolean[]; signed: boolean; cancelled: number };
type Over = {
  duplicate?: boolean;                                         // the bank warns about the first item
  lines?: (items: PaymentItem[]) => SigningLine[];             // the signing text the bank shows
  unknown?: string[];
  misread?: (lines: SigningLine[]) => SigningLine[];          // the implementation's own reading differs
  receipt?: (items: PaymentItem[]) => ReceiptItem[];
  signThrows?: Error;                                          // sign() throws (whatever the receipt then says)
  receiptThrows?: Error;                                       // mutable: a test may let the receipt work later
  registerThrowsAfter?: number;                                // throws after registering this many
  whileCreating?: (i: number) => Promise<void>;                // runs during item i's create (before the bank answers)
};
const completed = (its: PaymentItem[]): ReceiptItem[] => its.map((p) => ({ isSuccess: true, status: 'COMPLETED', toAccount: p.toAccount, kid: p.kid,
  amount: p.amount, paymentDate: p.paymentDate, fromAccount: p.fromAccount }));
const withStatus = (status: string) => (its: PaymentItem[]): ReceiptItem[] => completed(its).map((r) => ({ ...r, isSuccess: false, status }));
const waiting = withStatus('WAITING_FOR_SIGNING');
// The message for unknown outcomes: what to check, and where to release it (the app).
const UNKNOWN_1 = /The result of 1 payment is unknown: check the bank's outgoing payments before paying it again\. It stays marked "payment started" and is refused here until a later receipt shows the result\. If the bank shows it was not paid, release it in the app's eFaktura view \("Not paid — release so it can be paid again" on the invoice\); if it shows it was paid, choose "It was paid — mark as paid" there\.$/;
function bank(log: Log, o: Over = {}, features: Feature[] = ['payments', 'keepalive']): BankingSolution {
  return {
    id: 'stub',
    features: () => new Set(features),
    allowlist: () => [],
    login: async () => LOGGED_IN,
    isLoggedIn: async () => LOGGED_IN,
    keepalive: async () => { log.calls.push('keepalive'); return LOGGED_IN; },
    logout: async () => {},
    accounts: async () => [],
    transactions: async () => [],
    async registerPayments(items, hooks) {
      log.calls.push('register');
      for (const [i, it] of items.entries()) {
        if (o.registerThrowsAfter === i) throw new Error('The bank answered 500 for create.');
        if (o.duplicate && i === 0) {
          const yes = await hooks.confirmDuplicate(it);
          log.duplicateAnswers.push(yes);
          if (!yes) throw new Error('Duplicate payment not confirmed.');
        }
        await o.whileCreating?.(i);
        log.registered.push(it);
        hooks.registered(it);
      }
      return { bundleId: 'fake-bundle-1', items } satisfies Registered;
    },
    async openSigning(r) {
      log.calls.push('openSigning');
      const lines = (o.lines ?? ((its) => its.map((p) => lineFor(p))))(r.items);
      const text = [...(o.unknown ?? []), ...lines.map(textOf)].join('\n');
      const parsed = parseSigningText(text);
      return { text, lines: o.misread ? o.misread(parsed.lines) : parsed.lines, unknown: parsed.unknown } satisfies SigningPage;
    },
    async sign(page, emit, ask) {
      log.calls.push('sign');
      if (o.signThrows) throw o.signThrows;
      // An implementation may only ask for what the bank needs typed.
      await assert.rejects(ask('approve-payment', 'x'), /Unknown input kind/);
      emit({ type: 'bankid-waiting', message: 'Approve in the BankID app.' });
      log.signed = true;
    },
    async cancelSigning() {
      log.calls.push('cancelSigning');
      log.cancelled++;
    },
    async paymentReceipt(r) {
      log.calls.push('receipt');
      if (o.receiptThrows) throw o.receiptThrows;
      return (o.receipt ?? completed)(r.items);
    },
    eFakturas: async () => [],
    openEFaktura: async () => { throw new Error('not used'); },
  };
}

// root: reuse a data dir (a worker restart: a new runner on the same files).
function setup(sol: BankingSolution, conn: Connection = CONN, extra: { root?: string; signingWindowMs?: number } = {}): { root: string; r: JobRunner; audits: AuditEntry[] } {
  const root = extra.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pay-'));
  setAuditDir(path.join(root, 'audit'));
  const audits: AuditEntry[] = [];
  const r = new JobRunner(path.join(root, 'jobs'), {
    connections: ['fakebank'], solution: async () => sol, dataDir: root, audit: (e) => audits.push(e),
    connection: () => conn, now: () => new Date('2026-12-07T12:00:00Z'),
    ...(extra.signingWindowMs !== undefined ? { signingWindowMs: extra.signingWindowMs } : {}),
  });
  return { root, r, audits };
}
const newLog = (): Log => ({ calls: [], registered: [], duplicateAnswers: [], signed: false, cancelled: 0 });

async function until(r: JobRunner, id: string, cond: (j: Job) => boolean): Promise<Job> {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const j = r.get(id)!;
    if (cond(j)) return j;
    await new Promise((res) => setImmediate(res));
  }
  throw new Error(`job ${id}: condition never met (state ${r.get(id)?.state})`);
}
const finished = (r: JobRunner, id: string) => until(r, id, (j) => ['done', 'failed', 'interrupted'].includes(j.state));
const waitingFor = (r: JobRunner, id: string, kind: string, n = 1) =>
  until(r, id, (j) => j.events.filter((e) => e.type === 'input-needed' && e.kind === kind).length >= n || ['done', 'failed'].includes(j.state));
const lastNeed = (j: Job) => [...j.events].reverse().find((e) => e.type === 'input-needed')!;
const failure = (j: Job) => j.events.find((e) => e.type === 'failed')?.message ?? '';

const approve = async (r: JobRunner, id: string): Promise<Job> => {
  const j0 = await waitingFor(r, id, 'approve-payment');
  r.provideInput(id, `approve:${(lastNeed(j0).data as { token: string }).token}`);
  return await finished(r, id);
};

test('pay: 2 filed invoices -> registered, signing text matches, owner approves this batch, signed, receipt, metadata paid', async () => {
  const log = newLog();
  const { root, r, audits } = setup(bank(log));
  const f1 = filed(root, 'fake-pay-1');
  const f2 = filed(root, 'fake-pay-2', { dueDate: '2026-11-30', amount: 99, kid: '0000000067890', creditAccount: '1234.56.78991', subject: 'firma' });
  const job = r.submit('fakebank', 'pay', { invoices: ['fake-pay-1', 'fake-pay-2'] });
  let j = await waitingFor(r, job.id, 'approve-payment');
  assert.equal(j.state, 'running', failure(j));
  assert.deepEqual(log.calls, ['register', 'openSigning']);
  const need = lastNeed(j);
  const data = need.data as { token: string; expected: (PaymentItem & { dueDate: string })[]; signing: SigningLine[]; matches: boolean[]; sumNok: number };
  assert.match(data.token, /^[0-9a-f]{32}$/);
  assert.deepEqual(data.matches, [true, true]);
  assert.equal(data.sumNok, 1333.5);
  assert.deepEqual(data.expected.map((e) => [e.eInvoiceId, e.fromAccount, e.amount, e.toAccount, e.kid, e.paymentDate, e.dueDate, e.sender]), [
    ['fake-pay-1', '1234.56.78901', 1234.5, '12345678990', '0000000012345', '2026-12-20', '2026-12-20', 'Fake fake-pay-1 AS'],
    ['fake-pay-2', '1234.56.78902', 99, '12345678991', '0000000067890', '2026-12-07', '2026-11-30', 'Fake fake-pay-2 AS'],
  ]);
  assert.equal(data.signing.length, 2);
  // The raw signing text and the seconds an answer still counts (for the app).
  const extra = need.data as { text: string; secondsLeft: number };
  assert.match(extra.text, /Fra konto:[\s\S]*Fra konto:/);
  assert.ok(extra.secondsLeft > 100 && extra.secondsLeft <= 120, String(extra.secondsLeft));
  assert.match(need.prompt ?? '', /2 payments.*1 333,50 kr/);
  assert.equal(r.provideInput(job.id, `approve:${data.token}`), 'ok');
  j = await finished(r, job.id);
  assert.equal(j.state, 'done', failure(j));
  assert.deepEqual(log.calls, ['register', 'openSigning', 'sign', 'receipt']);
  assert.ok(j.events.some((e) => e.type === 'bankid-waiting'));
  // The bank gets the account to pay to as digits.
  assert.deepEqual(log.registered.map((i) => i.toAccount), ['12345678990', '12345678991']);
  const res = j.result as { bundleId: string; paid: number; notPaid: number; items: { eInvoiceId: string; status: string | null; paid: boolean }[] };
  assert.deepEqual(res.items.map((i) => [i.eInvoiceId, i.status, i.paid]), [['fake-pay-1', 'COMPLETED', true], ['fake-pay-2', 'COMPLETED', true]]);
  assert.equal(res.paid, 2);
  assert.equal(res.notPaid, 0);
  const m1 = readMeta(f1);
  assert.equal(m1.paidBy, 'personal-dashboard');
  assert.equal(m1.paidAt, '2026-12-07T12:00:00.000Z');
  assert.deepEqual(m1.payment, { state: 'completed', connection: 'fakebank', bundleId: 'fake-bundle-1', startedAt: '2026-12-07T12:00:00.000Z', jobId: job.id, fromAccount: '1234.56.78901',
    toAccount: '12345678990', amount: 1234.5, kid: '0000000012345', paymentDate: '2026-12-20', status: 'COMPLETED', resolvedAt: '2026-12-07T12:00:00.000Z' });
  assert.deepEqual([readMeta(f2).payment.state, readMeta(f2).payment.paymentDate, readMeta(f2).payment.fromAccount], ['completed', '2026-12-07', '1234.56.78902']);
  // Audit: start, each registration (amounts/accounts/KID allowed), verified, approved, marker, signed, receipt.
  const pay = audits.filter((a) => a.action === 'pay');
  assert.deepEqual(pay.map((a) => a.outcome), ['started', 'batch', 'registered', 'registered', 'signing-verified', 'approved', 'signing-started', 'signed', 'receipt', 'done']);
  assert.deepEqual(pay[1].details, { invoices: ['fake-pay-1', 'fake-pay-2'], count: 2, sumNok: 1333.5 });
  assert.deepEqual(pay[2].details, { eInvoiceId: 'fake-pay-1', amount: 1234.5, currency: 'NOK', toAccount: '12345678990', kid: '0000000012345', fromAccount: '1234.56.78901', paymentDate: '2026-12-20' });
  assert.deepEqual(pay[8].details, { bundleId: 'fake-bundle-1', read: true, items: [{ eInvoiceId: 'fake-pay-1', status: 'COMPLETED', outcome: 'paid' }, { eInvoiceId: 'fake-pay-2', status: 'COMPLETED', outcome: 'paid' }] });
  // The approval is not a secret, but it is never written anywhere beyond "approved".
  assert.ok(!JSON.stringify(audits).includes(data.token));
  assert.ok(!fs.readFileSync(path.join(root, 'jobs', `${job.id}.json`), 'utf8').includes(`approve:${data.token}`));
});

test('pay: the signing text differs in any field -> stops before signing, the field named, nothing signed', async () => {
  for (const [field, over] of [['amount', { amount: '1 235,50 NOK' }], ['to account', { toAccount: '1234.56.78999' }], ['KID', { kid: '0000000012346' }],
    ['date', { date: '21.12.2026' }], ['from account', { fromAccount: '1234.56.78902' }]] as [string, Partial<SigningLine>][]) {
    const log = newLog();
    const { root, r, audits } = setup(bank(log, { lines: (its) => its.map((p, i) => lineFor(p, i === 1 ? over : {})) }));
    filed(root, 'fake-pay-1');
    filed(root, 'fake-pay-2', { kid: '0000000067890' });
    const job = r.submit('fakebank', 'pay', { invoices: ['fake-pay-1', 'fake-pay-2'] });
    const j = await finished(r, job.id);
    assert.equal(j.state, 'failed', field);
    assert.match(failure(j), new RegExp(`does not match.*fake-pay-2: ${field}`), failure(j));
    assert.match(failure(j), /2 registered payments were not signed; the bank never pays unsigned payments/);
    assert.ok(!j.events.some((e) => e.type === 'input-needed'), 'never asked');
    assert.ok(!log.calls.includes('sign'));
    assert.equal(log.cancelled, 1);
    assert.ok(audits.some((a) => a.action === 'pay' && a.outcome === 'signing-mismatch' && String((a.details as { problems: string[] }).problems).includes(field)));
  }
});

test('pay: an extra payment, a fee line or unknown text in the signing text stops it', async () => {
  const cases: Over[] = [
    { lines: (its) => [...its.map((p) => lineFor(p)), lineFor(its[0], { amount: '1,00 NOK' })] },
    { lines: (its) => its.map((p) => lineFor(p, { extra: ['Gebyr: 5,00 NOK'] })) },
    { unknown: ['Overføring til utlandet'] },
    { lines: () => [] },
    // The text matches, but the implementation read it differently: not trusted either.
    { misread: (ls) => ls.map((l) => ({ ...l, ownText: 'something else' })) },
  ];
  for (const o of cases) {
    const log = newLog();
    const { root, r } = setup(bank(log, o));
    filed(root, 'fake-pay-1');
    const j = await finished(r, r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] }).id);
    assert.equal(j.state, 'failed');
    assert.match(failure(j), /does not match/);
    if (o.misread) assert.match(failure(j), /the signing text was read in two different ways/);
    assert.ok(!log.calls.includes('sign'));
  }
});

test('pay: anything but "approve:<this job\'s token>" is a no: nothing signed', async () => {
  const other = await (async () => {
    // A token from another pay job (a replayed or stale approval).
    const log = newLog();
    const { root, r } = setup(bank(log));
    filed(root, 'fake-pay-1');
    const job = r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] });
    const j = await waitingFor(r, job.id, 'approve-payment');
    const t = (lastNeed(j).data as { token: string }).token;
    r.provideInput(job.id, 'cancel');
    await finished(r, job.id);
    return t;
  })();
  for (const answer of ['cancel', 'approve', `approve:${other}`, 'approve:', 'yes', '', 'APPROVE:TOKEN', ' approve:%T ', 'approve:%T ', 'yes:%T']) {
    const log = newLog();
    const { root, r, audits } = setup(bank(log));
    const f = filed(root, 'fake-pay-1');
    const job = r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] });
    const j0 = await waitingFor(r, job.id, 'approve-payment');
    const token = (lastNeed(j0).data as { token: string }).token;
    assert.notEqual(token, other);
    r.provideInput(job.id, answer.replace('%T', token));
    const j = await finished(r, job.id);
    assert.equal(j.state, 'failed', answer);
    assert.match(failure(j), /Not approved: nothing was signed\. 1 registered payment was not signed/, answer);
    assert.ok(!log.calls.includes('sign'), answer);
    assert.equal(log.cancelled, 1);
    assert.equal(readMeta(f).paidBy, undefined);
    assert.ok(audits.some((a) => a.action === 'pay' && a.outcome === 'cancelled'));
    assert.ok(!audits.some((a) => a.action === 'pay' && a.outcome === 'approved'));
  }
});

test('pay: the bank\'s duplicate warning pauses for the owner; only "yes:<token>" resends', async () => {
  for (const [answer, ok] of [['yes:%T', true], ['yes', false], ['no', false], ['approve:%T', false]] as [string, boolean][]) {
    const log = newLog();
    const { root, r } = setup(bank(log, { duplicate: true }));
    filed(root, 'fake-pay-1');
    const job = r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] });
    const j0 = await waitingFor(r, job.id, 'confirm-duplicate');
    const need = lastNeed(j0);
    const d = need.data as { token: string; item: PaymentItem; earlier: unknown };
    assert.equal(d.item.eInvoiceId, 'fake-pay-1');
    assert.match(need.prompt ?? '', /already registered: Fake fake-pay-1 AS 1 234,50 kr\. Personal Dashboard has no record of signing a payment of this invoice .* Pay anyway\?/);
    assert.equal(d.earlier ?? null, null);
    r.provideInput(job.id, answer.replace('%T', d.token));
    if (ok) {
      const j1 = await waitingFor(r, job.id, 'approve-payment');
      assert.notEqual((lastNeed(j1).data as { token: string }).token, d.token, 'a new token for the approval');
      r.provideInput(job.id, `approve:${(lastNeed(j1).data as { token: string }).token}`);
    }
    const j = await finished(r, job.id);
    assert.deepEqual(log.duplicateAnswers, [ok]);
    assert.equal(j.state, ok ? 'done' : 'failed', `${answer}: ${failure(j)}`);
    assert.equal(log.signed, ok);
    if (!ok) assert.ok(!log.calls.includes('openSigning'));
  }
});

test('pay: refused before anything is registered: over a limit, not filed, paid, no document, bad params, two connections\' accounts', async () => {
  const cases: [Record<string, unknown>, (root: string) => void, RegExp, Connection?][] = [
    [{ invoices: ['fake-pay-1'] }, (root) => filed(root, 'fake-pay-1', { amount: 50_000.01 }), /over the limit of 50 000 kr per payment/],
    [{ invoices: ['fake-pay-1', 'fake-pay-2', 'fake-pay-3'] }, (root) => ['fake-pay-1', 'fake-pay-2', 'fake-pay-3'].forEach((id) => filed(root, id, { amount: 40_000 })), /sum 120 000 kr is over the limit of 100 000 kr/],
    [{ invoices: ['fake-pay-1'] }, (root) => filed(root, 'fake-pay-1', { amount: 600 }), /over the limit of 500 kr per payment/, { ...CONN, maxPaymentNok: 500 }],
    [{ invoices: ['fake-pay-1'] }, (root) => filed(root, 'fake-pay-1', { paidBy: 'personal-dashboard' }), /already paid/],
    [{ invoices: ['fake-pay-1'] }, () => {}, /fake-pay-1: no filed invoice/],
    [{ invoices: ['fake-pay-1'] }, (root) => fs.rmSync(path.join(path.dirname(filed(root, 'fake-pay-1')), 'faktura.pdf')), /no saved document/],
    [{ invoices: ['fake-pay-1'] }, (root) => filed(root, 'fake-pay-1', { subject: 'firma2' }), /No account for firma2 in any bank/],
    [{ invoices: [] }, () => {}, /1 to 20 invoices/],
    [{ invoices: 'fake-pay-1' }, () => {}, /invoices must be a list of eInvoice ids/],
    [{ invoices: ['../x'] }, () => {}, /invoices must be a list of eInvoice ids/],
    [{}, () => {}, /invoices must be a list of eInvoice ids/],
  ];
  for (const [params, prep, re, conn] of cases) {
    const log = newLog();
    const { root, r } = setup(bank(log), conn);
    prep(root);
    const j = await finished(r, r.submit('fakebank', 'pay', params).id);
    assert.equal(j.state, 'failed', String(re));
    assert.match(failure(j), re);
    assert.match(failure(j), /^Payment refused/);
    assert.deepEqual(log.calls, [], `${re}: nothing registered`);
  }
});

test('pay: sign() ok, receipt one COMPLETED and one FAILED -> only the first paid; the other unknown (a word after a reported signing is not trusted)', async () => {
  const log = newLog();
  const { root, r } = setup(bank(log, {
    receipt: (its) => completed(its).map((r, i) => ({ ...r, isSuccess: i === 0, status: i === 0 ? 'COMPLETED' : 'FAILED' })),
  }));
  const f1 = filed(root, 'fake-pay-1');
  const f2 = filed(root, 'fake-pay-2', { kid: '0000000067890' });
  const job = r.submit('fakebank', 'pay', { invoices: ['fake-pay-1', 'fake-pay-2'] });
  const j0 = await waitingFor(r, job.id, 'approve-payment');
  r.provideInput(job.id, `approve:${(lastNeed(j0).data as { token: string }).token}`);
  const j = await finished(r, job.id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /^Signed\. The bank's receipt: 1 paid, 0 not paid, 1 unknown\. The result of 1 payment is unknown/);
  assert.equal(readMeta(f1).paidBy, 'personal-dashboard');
  assert.equal(readMeta(f2).paidBy, undefined);
  assert.equal(readMeta(f2).payment.state, 'signing', 'unknown: locked');
  assert.ok(j.events.some((e) => e.type === 'progress' && /Fake fake-pay-2 AS: result unknown \(FAILED\)/.test(e.message ?? '')));
});

test('pay: sign() ok and the receipt still says WAITING_FOR_SIGNING -> unknown, not failed', async () => {
  const log = newLog();
  const { root, r } = setup(bank(log, { receipt: waiting }));
  const f = filed(root, 'fake-pay-1');
  const j = await approve(r, r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /^Signed\. The bank's receipt: 0 paid, 0 not paid, 1 unknown\. /);
  assert.match(failure(j), UNKNOWN_1);
  assert.equal(readMeta(f).payment.state, 'signing');
});


test('pay: signed but the receipt cannot be read -> failed, the invoice marked "payment started" and refused until a receipt resolves it', async () => {
  const log = newLog();
  const o: Over = { receiptThrows: new Error('The bank answered 500 for the receipt.') };
  const { root, r, audits } = setup(bank(log, o));
  const f = filed(root, 'fake-pay-1');
  const j = await approve(r, r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /^Signed, but the receipt could not be read \(The bank answered 500 for the receipt\.\)\. The result of 1 payment is unknown: check the bank's outgoing payments before paying it again/);
  assert.match(failure(j), UNKNOWN_1);
  assert.equal(readMeta(f).paidBy, undefined);
  assert.equal(readMeta(f).payment.state, 'signing');
  // A failed read is no check: nothing is stamped (the app's release waits for a real one).
  assert.equal(readMeta(f).payment.receiptCheckedAt, undefined);
  // A retry is refused before anything is registered.
  log.calls.length = 0;
  const j2 = await finished(r, r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] }).id);
  assert.match(failure(j2), /^Payment refused: fake-pay-1: A payment of this invoice was started 2026-12-07T12:00:00.000Z and its result is unknown: check the bank \(outgoing payments\) before paying again/);
  assert.deepEqual(log.calls, ['receipt'], 'only the read-only receipt check, nothing registered');
  // The bank answers again: the next job start resolves it (paid).
  o.receiptThrows = undefined;
  const j3 = await finished(r, r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] }).id);
  assert.match(failure(j3), /fake-pay-1: already paid/);
  assert.equal(readMeta(f).paidBy, 'personal-dashboard');
  assert.equal(readMeta(f).payment.state, 'completed');
  assert.ok(audits.some((a) => a.outcome === 'marker-resolved'));
});

test('pay: sign() fails after the bank signed (receipt COMPLETED) -> the receipt is read anyway and the invoice marked paid', async () => {
  const log = newLog();
  const { root, r } = setup(bank(log, { signThrows: new Error('The bank did not complete the signing (result error).') }));
  const f = filed(root, 'fake-pay-1');
  const j = await approve(r, r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /^Signing did not complete: The bank did not complete the signing \(result error\)\. The bank's receipt: 1 paid, 0 not paid, 0 unknown\.$/);
  assert.deepEqual(log.calls, ['register', 'openSigning', 'sign', 'cancelSigning', 'receipt']);
  assert.equal(readMeta(f).paidBy, 'personal-dashboard');
});

test('pay: sign() fails before the first tick (SigningNotStartedError) -> failed NOT_SIGNED at once, no receipt; payable again', async () => {
  const log = newLog();
  const { root, r } = setup(bank(log, { signThrows: new SigningNotStartedError('The signing text changed before signing: nothing signed.') }));
  const f = filed(root, 'fake-pay-1');
  const j = await approve(r, r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /^Signing did not start: The signing text changed before signing: nothing signed\. Nothing was signed\. 1 registered payment was not signed/);
  assert.deepEqual(log.calls, ['register', 'openSigning', 'sign', 'cancelSigning']);
  assert.equal(readMeta(f).paidBy, undefined);
  assert.equal(readMeta(f).payment.state, 'failed');
  assert.equal(readMeta(f).payment.status, 'NOT_SIGNED');
  // Payable again; the duplicate question says the earlier try stopped before signing.
  const log2 = newLog();
  const s2 = setup(bank(log2, { duplicate: true }), CONN, { root });
  const job = s2.r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] });
  const j2 = await waitingFor(s2.r, job.id, 'confirm-duplicate');
  assert.match(lastNeed(j2).prompt ?? '', /Personal Dashboard's earlier try 2026-12-07T12:00:00.000Z stopped before anything was signed\. Pay anyway\?/);
  s2.r.provideInput(job.id, 'no');
  await finished(s2.r, job.id);
});

test('pay: BankID timeout after the tick + receipt WAITING_FOR_SIGNING -> unknown, the retry refused', async () => {
  const log = newLog();
  const { root, r } = setup(bank(log, { signThrows: new Error('Timeout 180000ms exceeded waiting for BankID.'), receipt: waiting }));
  const f = filed(root, 'fake-pay-1');
  const j = await approve(r, r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] }).id);
  assert.match(failure(j), /^Signing did not complete: Timeout 180000ms exceeded waiting for BankID\. The bank's receipt: 0 paid, 0 not paid, 1 unknown\. /);
  assert.match(failure(j), UNKNOWN_1);
  assert.equal(readMeta(f).payment.state, 'signing');
  log.calls.length = 0;
  const j2 = await finished(r, r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] }).id);
  assert.match(failure(j2), /^Payment refused: fake-pay-1: A payment of this invoice was started .* result is unknown/);
  assert.deepEqual(log.calls, ['receipt']);
});

test('pay: sign() fails after the tick + receipt REJECTED -> failed, payable; the duplicate question quotes the rejection', async () => {
  const log = newLog();
  const { root, r } = setup(bank(log, { signThrows: new Error('BankID was cancelled.'), receipt: withStatus('REJECTED') }));
  const f = filed(root, 'fake-pay-1');
  const j = await approve(r, r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] }).id);
  assert.match(failure(j), /^Signing did not complete: BankID was cancelled\. The bank's receipt: 0 paid, 1 not paid, 0 unknown\.$/);
  assert.equal(readMeta(f).payment.state, 'failed');
  const log2 = newLog();
  const s2 = setup(bank(log2, { duplicate: true }), CONN, { root });
  const job = s2.r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] });
  const j2 = await waitingFor(s2.r, job.id, 'confirm-duplicate');
  assert.match(lastNeed(j2).prompt ?? '', /Personal Dashboard tried to pay it 2026-12-07T12:00:00.000Z; the bank's receipt said REJECTED\. Pay anyway\?/);
  assert.equal((lastNeed(j2).data as { earlier: { state: string } }).earlier.state, 'failed');
  s2.r.provideInput(job.id, 'no');
  await finished(s2.r, job.id);
});

test('pay: a marker write that fails on the 2nd invoice rolls the 1st back (NOT_SIGNED); nothing signed', async () => {
  const log = newLog();
  const { root, r } = setup(bank(log));
  const f1 = filed(root, 'fake-pay-1');
  const f2 = filed(root, 'fake-pay-2', { kid: '0000000067890' });
  const job = r.submit('fakebank', 'pay', { invoices: ['fake-pay-1', 'fake-pay-2'] });
  const j0 = await waitingFor(r, job.id, 'approve-payment');
  fs.chmodSync(path.dirname(f2), 0o555); // its metadata.json cannot be replaced (tmp + rename)
  try {
    r.provideInput(job.id, `approve:${(lastNeed(j0).data as { token: string }).token}`);
    const j = await finished(r, job.id);
    assert.equal(j.state, 'failed');
    assert.match(failure(j), /^Could not record the payments before signing: nothing was signed\./);
    assert.ok(!log.calls.includes('sign'));
    assert.equal(log.cancelled, 1);
    assert.deepEqual([readMeta(f1).payment.state, readMeta(f1).payment.status], ['failed', 'NOT_SIGNED']);
    assert.equal(readMeta(f2).payment, undefined);
  } finally {
    fs.chmodSync(path.dirname(f2), 0o755);
  }
});

test('pay: sign() fails and the receipt cannot be read -> unknown, locked, told to check the bank', async () => {
  const log = newLog();
  const { root, r } = setup(bank(log, { signThrows: new Error('Timeout waiting for BankID.'), receiptThrows: new Error('The bank answered 500 for the receipt.') }));
  const f = filed(root, 'fake-pay-1');
  const j = await approve(r, r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] }).id);
  assert.match(failure(j), /^Signing did not complete: Timeout waiting for BankID\. The receipt could not be read \(The bank answered 500 for the receipt\.\)\. The result of 1 payment is unknown/);
  assert.match(failure(j), UNKNOWN_1);
  assert.equal(readMeta(f).payment.state, 'signing');
});

test('pay: after a worker restart a "payment started" marker refuses the batch; an efaktura job start resolves it from the receipt', async () => {
  const log = newLog();
  const o: Over = { receiptThrows: new Error('The bank answered 500 for the receipt.') };
  const s1 = setup(bank(log, o, ['payments', 'eFaktura']));
  const f = filed(s1.root, 'fake-pay-1');
  filed(s1.root, 'fake-pay-2', { kid: '0000000067890' });
  await approve(s1.r, s1.r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] }).id);
  // A new runner (worker restart) on the same files.
  const log2 = newLog();
  const s2 = setup(bank(log2, o, ['payments', 'eFaktura']), CONN, { root: s1.root });
  const j = await finished(s2.r, s2.r.submit('fakebank', 'pay', { invoices: ['fake-pay-1', 'fake-pay-2'] }).id);
  assert.match(failure(j), /Payment refused: fake-pay-1: A payment of this invoice was started .* result is unknown/);
  assert.ok(!log2.calls.includes('register'));
  o.receiptThrows = undefined;
  const ej = await finished(s2.r, s2.r.submit('fakebank', 'efaktura', {}).id);
  assert.equal(ej.state, 'done', failure(ej));
  assert.deepEqual(log2.calls.filter((c) => c === 'receipt').length, 2);
  assert.equal(readMeta(f).paidBy, 'personal-dashboard');
  assert.equal(readMeta(f).payment.state, 'completed');
});

test('pay: an approval later than the signing window is not used: nothing signed', async () => {
  const log = newLog();
  const { root, r, audits } = setup(bank(log), CONN, { signingWindowMs: 1 });
  const f = filed(root, 'fake-pay-1');
  const job = r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] });
  const j0 = await waitingFor(r, job.id, 'approve-payment');
  await new Promise((res) => setTimeout(res, 20));
  r.provideInput(job.id, `approve:${(lastNeed(j0).data as { token: string }).token}`);
  const j = await finished(r, job.id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /^Approved too late for the bank's signing page: nothing was signed\. 1 registered payment was not signed/);
  assert.ok(!log.calls.includes('sign'));
  assert.equal(log.cancelled, 1);
  assert.equal(readMeta(f).payment, undefined, 'no marker: nothing was started');
  assert.ok(audits.some((a) => a.action === 'pay' && a.outcome === 'cancelled' && (a.details as { reason?: string }).reason === 'late'));
});

test('pay: a failing registration reports the ones registered (never paid unsigned)', async () => {
  const log = newLog();
  const { root, r } = setup(bank(log, { registerThrowsAfter: 1 }));
  filed(root, 'fake-pay-1');
  filed(root, 'fake-pay-2', { kid: '0000000067890' });
  const j = await finished(r, r.submit('fakebank', 'pay', { invoices: ['fake-pay-1', 'fake-pay-2'] }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /The bank answered 500 for create\. 1 registered payment was not signed; the bank never pays unsigned payments/);
  assert.ok(!log.calls.includes('openSigning'));
});

test('pay: a sign out during registration stops before the next create; what was registered is audited', async () => {
  const log = newLog();
  let r: JobRunner | null = null;
  let jobId = '';
  const fake = (ms: number) => new Promise<void>((res) => setTimeout(res, Math.min(ms, 10)));
  const sol = bank(log, {
    whileCreating: async (i) => {
      if (i !== 1) return;
      await r!.emergency('fakebank', async () => 'ok', 0, fake); // sign out while the 2nd create is under way
      await until(r!, jobId, (j) => j.state === 'interrupted');
    },
  });
  const s = setup(sol);
  r = s.r;
  filed(s.root, 'fake-pay-1');
  filed(s.root, 'fake-pay-2', { kid: '0000000067890' });
  filed(s.root, 'fake-pay-3', { kid: '0000000011112' });
  jobId = r.submit('fakebank', 'pay', { invoices: ['fake-pay-1', 'fake-pay-2', 'fake-pay-3'] }).id;
  const deadline = performance.now() + 5000;
  while (!s.audits.some((a) => a.action === 'pay' && a.outcome === 'stopped') && performance.now() < deadline) await new Promise((res) => setTimeout(res, 5));
  await new Promise((res) => setTimeout(res, 30));
  assert.equal(log.registered.length, 2, 'the 3rd create never happens');
  assert.deepEqual(log.calls, ['register']);
  const stopped = s.audits.find((a) => a.action === 'pay' && a.outcome === 'stopped')!;
  assert.deepEqual(stopped.details, { reason: 'job not running', registered: 2, of: 3 });
  assert.equal(s.audits.filter((a) => a.action === 'pay' && a.outcome === 'registered').length, 2);
});

test('pay: needs the payments feature; never calls keepalive (no reload while signing)', async () => {
  const log = newLog();
  const { root, r } = setup(bank(log, {}, ['keepalive', 'eFaktura']));
  filed(root, 'fake-pay-1');
  const j = await finished(r, r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /Not supported by fakebank/);
  const log2 = newLog();
  const s2 = setup(bank(log2));
  filed(s2.root, 'fake-pay-1');
  const job = s2.r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] });
  const j0 = await waitingFor(s2.r, job.id, 'approve-payment');
  assert.equal(s2.r.runningAction('fakebank'), 'pay');
  s2.r.provideInput(job.id, `approve:${(lastNeed(j0).data as { token: string }).token}`);
  await finished(s2.r, job.id);
  assert.ok(!log2.calls.includes('keepalive'));
});

test('input: an answer for another question than the pending one is refused (not waiting) and the job keeps waiting', async () => {
  const log = newLog();
  const { root, r } = setup(bank(log));
  filed(root, 'fake-pay-1');
  const job = r.submit('fakebank', 'pay', { invoices: ['fake-pay-1'] });
  const j0 = await waitingFor(r, job.id, 'approve-payment');
  const token = (lastNeed(j0).data as { token: string }).token;
  assert.equal(r.provideInput(job.id, `approve:${token}`, 'password'), 'not-waiting');
  assert.equal(r.provideInput(job.id, 'cancel', 'confirm-duplicate'), 'not-waiting');
  assert.deepEqual(log.calls, ['register', 'openSigning'], 'still waiting, nothing signed');
  assert.equal(r.provideInput(job.id, `approve:${token}`, 'approve-payment'), 'ok');
  const j = await finished(r, job.id);
  assert.equal(j.state, 'done', failure(j));
});

test('ask: implementations get only password / one-time-code / text; approve answers are not treated as typed secrets', async () => {
  const seen: string[] = [];
  const sol: BankingSolution = {
    ...bank(newLog()),
    async login(emit, ask) {
      for (const k of ['approve-payment', 'confirm-duplicate', 'bogus'] as const) {
        await ask(k as never, 'x').catch((e: Error) => seen.push(`${k}: ${e.message}`));
      }
      return LOGGED_IN;
    },
  };
  const { r } = setup(sol);
  const j = await finished(r, r.submit('fakebank', 'login', {}).id);
  assert.equal(j.state, 'done');
  assert.deepEqual(seen, ['approve-payment: Unknown input kind.', 'confirm-duplicate: Unknown input kind.', 'bogus: Unknown input kind.']);
});

// --- two banks: the pay-from account decides the bank --------------------

// a: only privat; b: firma. An invoice saved by a with subject firma pays from b.
const CONN_A: Connection = { id: 'a', implementation: 'fakebank', accounts: [{ number: '1111.11.11111', name: 'Fake a privat', subject: 'privat' }] };
const CONN_B: Connection = { id: 'b', implementation: 'fakebank', accounts: [{ number: '2222.22.22222', name: 'Fake b drift', subject: 'firma' }] };
function setupTwo(sol: BankingSolution): { root: string; r: JobRunner; audits: AuditEntry[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pay-'));
  setAuditDir(path.join(root, 'audit'));
  const audits: AuditEntry[] = [];
  const all = [CONN_A, CONN_B];
  const r = new JobRunner(path.join(root, 'jobs'), {
    connections: ['a', 'b'], solution: async () => sol, dataDir: root, audit: (e) => audits.push(e),
    connection: (id) => all.find((c) => c.id === id), allConnections: () => all, now: () => new Date('2026-12-07T12:00:00Z'),
  });
  return { root, r, audits };
}

test('pay: on connection b, an invoice saved by a with payFromAccount on b -> paid, marker.connection b', async () => {
  const log = newLog();
  const { root, r } = setupTwo(bank(log));
  const f = filed(root, 'fake-pay-x', { connection: 'a', subject: 'firma', payFromAccount: { connection: 'b', number: '2222.22.22222' } });
  const job = r.submit('b', 'pay', { invoices: ['fake-pay-x'] });
  const j = await approve(r, job.id);
  assert.equal(j.state, 'done', failure(j));
  assert.deepEqual(log.registered.map((i) => i.fromAccount), ['2222.22.22222']);
  const m = readMeta(f);
  assert.equal(m.paidBy, 'personal-dashboard');
  assert.equal(m.connection, 'a');
  assert.equal(m.payment.connection, 'b');
  assert.equal(m.payment.fromAccount, '2222.22.22222');
  assert.equal(m.payment.state, 'completed');
});

test('pay: the same invoice submitted on a -> refused before the bank is touched', async () => {
  const log = newLog();
  const { root, r } = setupTwo(bank(log));
  const f = filed(root, 'fake-pay-x', { connection: 'a', subject: 'firma', payFromAccount: { connection: 'b', number: '2222.22.22222' } });
  const j = await finished(r, r.submit('a', 'pay', { invoices: ['fake-pay-x'] }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /^Payment refused: .*pays from b, not a/);
  assert.equal(failure(j), 'Payment refused: fake-pay-x: pays from b, not a.');
  assert.ok(!log.calls.includes('register'), log.calls.join());
  assert.equal(readMeta(f).payment, undefined);
});

test('pay: a marker of b on an invoice saved by a is resolved by b\'s jobs, never read by a\'s', async () => {
  const log = newLog();
  const { root, r } = setupTwo(bank(log));
  const f = filed(root, 'fake-pay-x', { connection: 'a', subject: 'firma', payment: { state: 'signing', connection: 'b', bundleId: 'fake-bundle-9',
    startedAt: '2026-12-06T10:00:00.000Z', jobId: 'job-0', fromAccount: '2222.22.22222', toAccount: '12345678990', amount: 1234.5,
    kid: '0000000012345', paymentDate: '2026-12-20' } });
  // a's job: no receipt read, the marker stays, the invoice is refused.
  let j = await finished(r, r.submit('a', 'pay', { invoices: ['fake-pay-x'] }).id);
  assert.equal(j.state, 'failed');
  assert.ok(!log.calls.includes('receipt'), log.calls.join());
  assert.equal(readMeta(f).payment.state, 'signing');
  // b's job reads its receipt and resolves it (paid), then refuses to pay again.
  j = await finished(r, r.submit('b', 'pay', { invoices: ['fake-pay-x'] }).id);
  assert.deepEqual(log.calls, ['receipt']);
  assert.match(failure(j), /fake-pay-x: already paid/);
  assert.equal(readMeta(f).paidBy, 'personal-dashboard');
  assert.equal(readMeta(f).payment.state, 'completed');
});
