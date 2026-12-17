// The pay job for a bank that approves eFakturas one at a time (jobs.ts
// #payEach; SpareBank 1): the owner approves the whole batch once, then each
// invoice is checked against the bank again, marked, approved (its own
// BankID) and its outcome read, in order; anything but "paid" stops the
// rest. Against a stub bank; made-up data only.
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
import type { BankingSolution, PaymentItem, ReceiptItem, SessionInfo, SigningLine, SigningPage } from '../src/types.ts';

const LOGGED_IN: SessionInfo = { loggedIn: true, expiresAt: null, bankSessionId: 'fake-session-1' };
const CONN: Connection = { id: 'fakebank', implementation: 'fakebank', accounts: [{ number: '1234.56.78901', name: 'Fake brukskonto', subject: 'privat' }] };
const pdf = Buffer.from('%PDF-1.4 fake\n%%EOF\n');

function filed(root: string, id: string, over: Record<string, unknown> = {}): string {
  const m = {
    connection: 'fakebank', eInvoiceId: id, sender: { name: `Fake ${id} AS`, orgNo: '999999991' }, amount: 100, currency: 'NOK',
    dueDate: '2026-12-20', kid: '0000000012345', creditAccount: '1234.56.78990', status: 'NEW', documentType: 'INVOICE',
    source: { host: 'fakebank.test', kind: 'pdf' }, savedAt: '2026-12-01T10:00:00Z', subject: 'privat', subjectBy: 'picked', ...over,
  };
  const d = path.join(root, 'invoices', 'privat', '2026', `NOT-PAID - ${m.dueDate} - ${id}`);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'faktura.pdf'), pdf);
  fs.writeFileSync(path.join(d, 'metadata.json'), JSON.stringify(m));
  return path.join(d, 'metadata.json');
}
const readMeta = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

// The bank's view of one invoice, as an implementation's readApproval gives it.
function pageFor(p: PaymentItem, over: Partial<SigningLine> = {}): SigningPage {
  const [y, m, d] = p.paymentDate.split('-');
  const l: SigningLine = { fromAccount: p.fromAccount, date: `${d}.${m}.${y}`, amount: `${p.amount.toFixed(2).replace('.', ',')} NOK`, toAccount: p.toAccount,
    kid: p.kid ?? '', ownText: p.sender, paymentType: 'INVOICE', extra: [], ...over };
  const text = [`Fra konto: ${l.fromAccount}`, `Dato: ${l.date}`, `Beløp: ${l.amount}`, `Til konto: ${l.toAccount}`, `KID: ${l.kid}`,
    `Egen tekst: ${l.ownText}`, `Betalingstype: ${l.paymentType}`, ...l.extra].join('\n');
  const parsed = parseSigningText(text);
  return { text, lines: parsed.lines, unknown: parsed.unknown };
}
const processed = (p: PaymentItem): ReceiptItem => ({ isSuccess: true, status: 'COMPLETED', toAccount: p.toAccount, kid: p.kid, amount: p.amount,
  paymentDate: p.paymentDate, fromAccount: p.fromAccount, eInvoiceId: p.eInvoiceId });

type Log = { calls: string[]; reads: Record<string, number> };
type Over = {
  view?: (p: PaymentItem, read: number) => SigningPage;        // read: 1 = before the approval, 2 = right before its own approval
  approve?: (p: PaymentItem) => Promise<void>;                 // throws to fail
  receipt?: (p: PaymentItem) => ReceiptItem;
  duplicate?: string;                                          // this invoice gets the bank's duplicate warning
};
function bank(log: Log, o: Over = {}): BankingSolution {
  return {
    id: 'stub-each',
    features: () => new Set(['payments', 'keepalive']),
    allowlist: () => [],
    login: async () => LOGGED_IN,
    isLoggedIn: async () => LOGGED_IN,
    keepalive: async () => { log.calls.push('keepalive'); return LOGGED_IN; },
    logout: async () => {},
    accounts: async () => [],
    transactions: async () => [],
    async readApproval(p) {
      log.reads[p.eInvoiceId] = (log.reads[p.eInvoiceId] ?? 0) + 1;
      log.calls.push(`read ${p.eInvoiceId}`);
      return (o.view ?? ((x) => pageFor(x)))(p, log.reads[p.eInvoiceId]);
    },
    async approveEFaktura(p, page, emit, ask, hooks) {
      log.calls.push(`approve ${p.eInvoiceId}`);
      // An implementation may only ask for what the bank needs typed.
      await assert.rejects(ask('approve-payment', 'x'), /Unknown input kind/);
      assert.equal(page.text, pageFor(p).text);
      if (o.duplicate === p.eInvoiceId && !(await hooks.confirmDuplicate(p))) throw new SigningNotStartedError('duplicate not confirmed');
      emit({ type: 'bankid-waiting', referenceWord: `Fake ord ${p.eInvoiceId}`, message: 'Approve in the BankID app.' });
      await o.approve?.(p);
    },
    async paymentReceipt(r) {
      log.calls.push(`receipt ${r.items.map((i) => i.eInvoiceId).join(',')}`);
      return r.items.map((p) => (o.receipt ?? processed)(p));
    },
    eFakturas: async () => [],
    openEFaktura: async () => { throw new Error('not used'); },
  };
}

function setup(sol: BankingSolution, root?: string): { root: string; r: JobRunner; audits: AuditEntry[] } {
  const dir = root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pay-each-'));
  setAuditDir(path.join(dir, 'audit'));
  const audits: AuditEntry[] = [];
  const r = new JobRunner(path.join(dir, 'jobs'), {
    connections: ['fakebank'], solution: async () => sol, dataDir: dir, audit: (e) => audits.push(e),
    connection: () => CONN, now: () => new Date('2026-12-07T12:00:00Z'),
  });
  return { root: dir, r, audits };
}
const newLog = (): Log => ({ calls: [], reads: {} });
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
const asked = (j: Job, kind: string) => j.events.filter((e) => e.type === 'input-needed' && e.kind === kind);
const waitingFor = (r: JobRunner, id: string, kind: string, n = 1) => until(r, id, (j) => asked(j, kind).length >= n || ['done', 'failed'].includes(j.state));
const lastNeed = (j: Job) => [...j.events].reverse().find((e) => e.type === 'input-needed')!;
const failure = (j: Job) => j.events.find((e) => e.type === 'failed')?.message ?? '';
const approveBatch = async (r: JobRunner, id: string): Promise<Job> => {
  const j0 = await waitingFor(r, id, 'approve-payment');
  assert.equal(j0.state, 'running', failure(j0));
  r.provideInput(id, `approve:${(lastNeed(j0).data as { token: string }).token}`, 'approve-payment');
  return await finished(r, id);
};
const IDS = ['fake-each-1', 'fake-each-2', 'fake-each-3'];
const fileAll = (root: string) => IDS.map((id, i) => filed(root, id, { amount: 100 + i, kid: `000000001234${i}` }));

test('pay one by one: the owner approves once; each invoice re-checked, marked, approved with its own BankID, its outcome read; all paid', async () => {
  const log = newLog();
  const { root, r, audits } = setup(bank(log));
  const files = fileAll(root);
  const job = r.submit('fakebank', 'pay', { invoices: IDS });
  const j0 = await waitingFor(r, job.id, 'approve-payment');
  // Before the approval: every invoice read from the bank, nothing sent.
  assert.deepEqual(log.calls, IDS.map((id) => `read ${id}`));
  const data = lastNeed(j0).data as { token: string; expected: PaymentItem[]; signing: SigningLine[]; matches: boolean[]; sumNok: number; text: string; secondsLeft: number; oneByOne: boolean };
  assert.deepEqual(data.matches, [true, true, true]);
  assert.equal(data.signing.length, 3);
  assert.equal(data.sumNok, 303);
  assert.equal(data.oneByOne, true);
  assert.equal(data.secondsLeft, 120);
  assert.match(data.text, /Fra konto:[\s\S]*Fra konto:[\s\S]*Fra konto:/);
  assert.match(lastNeed(j0).prompt ?? '', /3 payments, 303 kr in all.*one at a time/);
  r.provideInput(job.id, `approve:${data.token}`, 'approve-payment');
  const j = await finished(r, job.id);
  assert.equal(j.state, 'done', failure(j));
  assert.deepEqual(log.calls.slice(3), IDS.flatMap((id) => [`read ${id}`, `approve ${id}`, `receipt ${id}`]));
  // One approval question, a code word per invoice.
  assert.equal(asked(j, 'approve-payment').length, 1);
  assert.deepEqual(j.events.filter((e) => e.type === 'bankid-waiting').map((e) => e.referenceWord), IDS.map((id) => `Fake ord ${id}`));
  const res = j.result as { paid: number; notPaid: number; bundleIds: string[]; items: { eInvoiceId: string; outcome: string }[] };
  assert.deepEqual([res.paid, res.notPaid], [3, 0]);
  assert.deepEqual(res.bundleIds, [1, 2, 3].map((n) => `${job.id}-${n}`));
  for (const [i, f] of files.entries()) {
    const m = readMeta(f);
    assert.equal(m.paidBy, 'personal-dashboard');
    assert.deepEqual([m.payment.state, m.payment.bundleId, m.payment.connection, m.payment.status], ['completed', `${job.id}-${i + 1}`, 'fakebank', 'COMPLETED']);
  }
  const pay = audits.filter((a) => a.action === 'pay').map((a) => a.outcome);
  assert.deepEqual(pay, ['started', 'batch', 'signing-verified', 'approved', ...IDS.flatMap(() => ['signing-started', 'signed', 'receipt']), 'done']);
  assert.ok(!log.calls.includes('keepalive'));
});

test('pay one by one: the bank\'s data for invoice 2 changes after the approval -> stopped before invoice 2 is sent; invoice 1 stays paid, 3 not started', async () => {
  const log = newLog();
  const { root, r, audits } = setup(bank(log, { view: (p, read) => pageFor(p, p.eInvoiceId === 'fake-each-2' && read === 2 ? { amount: '999,00 NOK' } : {}) }));
  const files = fileAll(root);
  const job = r.submit('fakebank', 'pay', { invoices: IDS });
  const j = await approveBatch(r, job.id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /What the bank shows for Fake fake-each-2 AS does not match the payment \(fake-each-2: amount differs\): stopped before it was sent to the bank\. 1 of 3 paid\. 2 not started\./);
  assert.ok(!log.calls.includes('approve fake-each-2') && !log.calls.includes('approve fake-each-3'));
  assert.deepEqual(log.calls.filter((c) => c.startsWith('approve')), ['approve fake-each-1']);
  assert.equal(readMeta(files[0]).paidBy, 'personal-dashboard');
  assert.equal(readMeta(files[1]).payment, undefined);
  assert.equal(readMeta(files[2]).payment, undefined);
  assert.ok(audits.some((a) => a.outcome === 'signing-mismatch' && (a.details as { eInvoiceId?: string }).eInvoiceId === 'fake-each-2'));
  assert.ok(audits.some((a) => a.outcome === 'stopped' && (a.details as { paid: number; notStarted: number }).paid === 1 && (a.details as { notStarted: number }).notStarted === 2));
});

test('pay one by one: any mismatch before the approval -> never asked, nothing sent', async () => {
  for (const over of [{ kid: '0000000099999' }, { extra: ['Status: PROCESSED'] }, { fromAccount: '' }] as Partial<SigningLine>[]) {
    const log = newLog();
    const { root, r } = setup(bank(log, { view: (p) => pageFor(p, p.eInvoiceId === 'fake-each-3' ? over : {}) }));
    fileAll(root);
    const j = await finished(r, r.submit('fakebank', 'pay', { invoices: IDS }).id);
    assert.equal(j.state, 'failed');
    assert.match(failure(j), /fake-each-3.*does not match.*stopped, nothing was sent to the bank\./);
    assert.equal(asked(j, 'approve-payment').length, 0);
    assert.ok(!log.calls.some((c) => c.startsWith('approve')));
  }
});

test('pay one by one: not approved -> nothing sent', async () => {
  const log = newLog();
  const { root, r } = setup(bank(log));
  const files = fileAll(root);
  const job = r.submit('fakebank', 'pay', { invoices: IDS });
  await waitingFor(r, job.id, 'approve-payment');
  r.provideInput(job.id, 'cancel', 'approve-payment');
  const j = await finished(r, job.id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /Not approved: nothing was sent to the bank/);
  assert.ok(!log.calls.some((c) => c.startsWith('approve')));
  assert.ok(files.every((f) => readMeta(f).payment === undefined));
});

test('pay one by one: invoice 2\'s outcome unknown (approval failed after it was sent, the bank still says NEW) -> locked; 3 not started; a new batch refuses it', async () => {
  const log = newLog();
  const sol = bank(log, {
    approve: async (p) => { if (p.eInvoiceId === 'fake-each-2') throw new Error('Timed out waiting for the BankID app approval.'); },
    receipt: (p) => (p.eInvoiceId === 'fake-each-2' ? { ...processed(p), isSuccess: false, status: 'NEW' } : processed(p)),
  });
  const { root, r } = setup(sol);
  const files = fileAll(root);
  const job = r.submit('fakebank', 'pay', { invoices: IDS });
  const j = await approveBatch(r, job.id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /Fake fake-each-2 AS: approving it did not complete: Timed out waiting for the BankID app approval\. 1 of 3 paid\. 1 not started\. The result of 1 payment is unknown/);
  assert.equal(readMeta(files[0]).paidBy, 'personal-dashboard');
  const m2 = readMeta(files[1]);
  assert.equal(m2.paidBy, undefined);
  assert.deepEqual([m2.payment.state, m2.payment.bundleId], ['signing', `${job.id}-2`]);
  assert.ok(typeof m2.payment.receiptCheckedAt === 'string');
  assert.equal(readMeta(files[2]).payment, undefined);
  assert.ok(!log.calls.includes('approve fake-each-3'));
  // Locked: a new batch with it is refused before the bank is touched.
  const again = await finished(r, r.submit('fakebank', 'pay', { invoices: ['fake-each-2'] }).id);
  assert.equal(again.state, 'failed');
  assert.match(failure(again), /A payment of this invoice was started .* result is unknown/);
});

test('pay one by one: the approval ends in an error but the bank shows it processed (payer not confirmed) -> paid, marked payerConfirmed false; the batch goes on', async () => {
  const log = newLog();
  const sol = bank(log, {
    approve: async (p) => { if (p.eInvoiceId === 'fake-each-1') throw new Error('The bank answered 502 for the approval.'); },
    receipt: (p) => (p.eInvoiceId === 'fake-each-1' ? { ...processed(p), fromAccount: null, payerConfirmed: false, note: 'paid at SpareBank 1; the paying account was not confirmed' } : processed(p)),
  });
  const { root, r } = setup(sol);
  const files = fileAll(root);
  const j = await approveBatch(r, r.submit('fakebank', 'pay', { invoices: IDS }).id);
  assert.equal(j.state, 'done', failure(j));
  const m1 = readMeta(files[0]);
  assert.deepEqual([m1.paidBy, m1.payment.state, m1.payment.payerConfirmed], ['personal-dashboard', 'completed', false]);
  assert.equal(readMeta(files[1]).payment.payerConfirmed, undefined);
  assert.ok(j.events.some((e) => e.message === 'Fake fake-each-1 AS: paid at SpareBank 1; the paying account was not confirmed'));
  const res = j.result as { items: { eInvoiceId: string; outcome: string; payerConfirmed?: boolean; note?: string }[] };
  assert.deepEqual([res.items[0].outcome, res.items[0].payerConfirmed, res.items[0].note], ['paid', false, 'paid at SpareBank 1; the paying account was not confirmed']);
});

test('pay one by one: an unknown marker resolved in a later session (a new runner and bank object) from PROCESSED -> paid, payerConfirmed false', async () => {
  const log = newLog();
  const first = bank(log, {
    approve: async (p) => { if (p.eInvoiceId === 'fake-each-1') throw new Error('Timed out waiting for the signing to finish.'); },
    receipt: (p) => ({ ...processed(p), isSuccess: false, status: 'NEW' }),
  });
  const { root, r } = setup(first);
  const files = fileAll(root);
  const j = await approveBatch(r, r.submit('fakebank', 'pay', { invoices: ['fake-each-1'] }).id);
  assert.equal(j.state, 'failed');
  assert.equal(readMeta(files[0]).payment.state, 'signing');
  // Later: a new session; the bank now shows it processed (not approved in this session).
  const later = bank(newLog(), { receipt: (p) => ({ ...processed(p), fromAccount: null, payerConfirmed: false, note: 'paid at SpareBank 1; the paying account was not confirmed' }) });
  const s2 = setup(later, root);
  const next = s2.r.submit('fakebank', 'pay', { invoices: ['fake-each-2'] });
  await waitingFor(s2.r, next.id, 'approve-payment');
  const m1 = readMeta(files[0]);
  assert.deepEqual([m1.paidBy, m1.payment.state, m1.payment.payerConfirmed], ['personal-dashboard', 'completed', false]);
});

test('pay one by one: the bank refuses invoice 1 before anything is approved (SigningNotStartedError) -> marker failed, payable again; the rest not started', async () => {
  const log = newLog();
  const { root, r } = setup(bank(log, { approve: async (p) => { if (p.eInvoiceId === 'fake-each-1') throw new SigningNotStartedError('The bank refused the approval (422).'); } }));
  const files = fileAll(root);
  const job = r.submit('fakebank', 'pay', { invoices: IDS });
  const j = await approveBatch(r, job.id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /Fake fake-each-1 AS was not approved: The bank refused the approval \(422\)\. 0 of 3 paid\. 2 not started\./);
  assert.deepEqual([readMeta(files[0]).payment.state, readMeta(files[0]).payment.status], ['failed', 'NOT_SIGNED']);
  assert.ok(!log.calls.some((c) => c.startsWith('receipt')));
  assert.deepEqual(log.calls.filter((c) => c.startsWith('approve')), ['approve fake-each-1']);
  // Payable again: the next batch gets to the approval question.
  const next = r.submit('fakebank', 'pay', { invoices: ['fake-each-1'] });
  const w = await waitingFor(r, next.id, 'approve-payment');
  assert.equal(w.state, 'running', failure(w));
});

test('pay one by one: the bank rejects invoice 2 (DELETED, nothing signed) -> failed, payable; stops the rest', async () => {
  const log = newLog();
  const sol = bank(log, {
    approve: async (p) => { if (p.eInvoiceId === 'fake-each-2') throw new Error('The approval was declined in the BankID app.'); },
    receipt: (p) => (p.eInvoiceId === 'fake-each-2' ? { ...processed(p), isSuccess: false, status: 'DELETED' } : processed(p)),
  });
  const { root, r } = setup(sol);
  const files = fileAll(root);
  const j = await approveBatch(r, r.submit('fakebank', 'pay', { invoices: IDS }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /1 of 3 paid\. 1 not started\.$/);
  assert.deepEqual([readMeta(files[1]).payment.state, readMeta(files[1]).payment.status], ['failed', 'DELETED']);
  assert.equal(readMeta(files[2]).payment, undefined);
});

test('pay one by one: the bank\'s duplicate warning asks the owner per invoice; only "yes:<token>" goes on', async () => {
  const log = newLog();
  const { root, r, audits } = setup(bank(log, { duplicate: 'fake-each-1' }));
  fileAll(root);
  const job = r.submit('fakebank', 'pay', { invoices: ['fake-each-1'] });
  const j0 = await waitingFor(r, job.id, 'approve-payment');
  r.provideInput(job.id, `approve:${(lastNeed(j0).data as { token: string }).token}`, 'approve-payment');
  const j1 = await waitingFor(r, job.id, 'confirm-duplicate');
  const d = lastNeed(j1).data as { token: string; item: PaymentItem };
  assert.equal(d.item.eInvoiceId, 'fake-each-1');
  r.provideInput(job.id, `yes:${d.token}`, 'confirm-duplicate');
  const j = await finished(r, job.id);
  assert.equal(j.state, 'done', failure(j));
  assert.ok(audits.some((a) => a.outcome === 'duplicate-confirmed'));
});

test('pay one by one: a bank with registerPayments too still pays one by one; a bank with only the bundle methods keeps #pay', async () => {
  // Only readApproval/approveEFaktura decide: present -> one by one.
  const log = newLog();
  const sol = { ...bank(log), registerPayments: async () => { throw new Error('bundle flow must not be used'); } } as BankingSolution;
  const { root, r } = setup(sol);
  fileAll(root);
  const j = await approveBatch(r, r.submit('fakebank', 'pay', { invoices: ['fake-each-1'] }).id);
  assert.equal(j.state, 'done', failure(j));
  // Without them and without the bundle methods: not supported.
  const bare = { ...bank(newLog()), readApproval: undefined, approveEFaktura: undefined } as BankingSolution;
  const s2 = setup(bare);
  fileAll(s2.root);
  const j2 = await finished(s2.r, s2.r.submit('fakebank', 'pay', { invoices: ['fake-each-1'] }).id);
  assert.equal(j2.state, 'failed');
  assert.match(failure(j2), /Not supported by fakebank/);
});
