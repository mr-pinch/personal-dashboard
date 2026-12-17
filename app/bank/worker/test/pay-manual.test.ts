// The payManual job (jobs.ts #pay with kind manual) against a stub bank:
// the same order and safety as pay (exact signing compare, the owner's
// approval with a token, markers before signing, unknown stays locked,
// receipt match), through registerManualPayments. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobRunner } from '../src/jobs.ts';
import type { Job } from '../src/jobs.ts';
import { setAuditDir } from '../src/audit.ts';
import { filedForPayment } from '../src/invoices.ts';
import { parseSigningText } from '../src/payments.ts';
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
const KID = '0000000012344'; // mod 10
const TO = '12345678997'; // mod 11

function manual(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'manual', eInvoiceId: id, sender: { name: `Fake ${id} AS`, orgNo: null }, amount: 500, currency: 'NOK', dueDate: '2026-12-20',
    kid: KID, message: null, creditAccount: TO, subject: 'privat', subjectBy: 'picked', createdAt: '2026-12-01T10:00:00Z', createdByDevice: 'fake device', ...over,
  };
}
function filed(root: string, id: string, over: Record<string, unknown> = {}, doc = 'faktura.jpg'): string {
  const m = manual(id, over);
  const d = path.join(root, 'invoices', String(m.subject ?? 'privat'), '2026', `NOT-PAID - ${m.dueDate} - ${id}`);
  fs.mkdirSync(d, { recursive: true });
  if (doc !== '') fs.writeFileSync(path.join(d, doc), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]));
  fs.writeFileSync(path.join(d, 'metadata.json'), JSON.stringify(m));
  return path.join(d, 'metadata.json');
}
function filedEfaktura(root: string, id: string): string {
  const d = path.join(root, 'invoices', 'privat', '2026', `NOT-PAID - 2026-12-20 - ${id}`);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'faktura.pdf'), '%PDF-1.4 fake\n%%EOF\n');
  fs.writeFileSync(path.join(d, 'metadata.json'), JSON.stringify({
    connection: 'fakebank', eInvoiceId: id, sender: { name: 'Fake e AS', orgNo: null }, amount: 10, currency: 'NOK', dueDate: '2026-12-20',
    kid: '0000000012345', creditAccount: '1234.56.78990', source: { host: 'fakebank.test', kind: 'pdf' }, subject: 'privat', subjectBy: 'picked',
  }));
  return path.join(d, 'metadata.json');
}
const readMeta = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

function textFor(p: PaymentItem, over: Partial<Record<string, string>> = {}): string {
  const [y, m, d] = p.paymentDate.split('-');
  return ['Godkjenne betaling', '------------------', `Fra konto: ${p.fromAccount}`, `Dato: ${d}.${m}.${y}`,
    `Beløp: ${p.amount.toFixed(2).replace('.', ',')} NOK`, `Til konto: ${p.toAccount}`, `KID: ${over.kid ?? p.kid ?? ''}`,
    ...(p.message !== undefined || over.message !== undefined ? [`Melding: ${over.message ?? p.message}`] : []),
    'Betalingstype: Standard betaling'].join('\n');
}

type Log = { calls: string[]; registered: PaymentItem[] };
type Over = { text?: (items: PaymentItem[]) => string; receipt?: (items: PaymentItem[]) => ReceiptItem[]; receiptThrows?: Error; whileOpening?: () => void };
const completed = (its: PaymentItem[]): ReceiptItem[] => its.map((p) => ({ isSuccess: true, status: 'COMPLETED', toAccount: p.toAccount, kid: p.kid,
  amount: p.amount, paymentDate: p.paymentDate, fromAccount: p.fromAccount, message: p.message ?? null }));
function bank(log: Log, o: Over = {}, features: Feature[] = ['payments', 'manualPayments', 'manualPaymentsMessage', 'eFaktura']): BankingSolution {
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
      for (const it of items) hooks.registered(it);
      return { bundleId: 'fake-bundle-e', items } satisfies Registered;
    },
    async registerManualPayments(items, hooks) {
      log.calls.push('registerManual');
      for (const it of items) {
        log.registered.push(it);
        hooks.registered(it);
      }
      return { bundleId: 'fake-bundle-m', items } satisfies Registered;
    },
    async openSigning(r) {
      log.calls.push('openSigning');
      o.whileOpening?.();
      const text = (o.text ?? ((its) => its.map((p) => textFor(p)).join('\n')))(r.items);
      return { text, ...parseSigningText(text) } satisfies SigningPage;
    },
    async sign(_page, emit) {
      log.calls.push('sign');
      emit({ type: 'bankid-waiting', message: 'Approve in the BankID app.' });
    },
    async cancelSigning() { log.calls.push('cancelSigning'); },
    async paymentReceipt(r) {
      log.calls.push('receipt');
      if (o.receiptThrows) throw o.receiptThrows;
      return (o.receipt ?? completed)(r.items);
    },
    eFakturas: async () => [],
    openEFaktura: async () => { throw new Error('not used'); },
  };
}
function setup(sol: BankingSolution, root?: string): { root: string; r: JobRunner; audits: AuditEntry[] } {
  root ??= fs.mkdtempSync(path.join(os.tmpdir(), 'paym-'));
  setAuditDir(path.join(root, 'audit'));
  const audits: AuditEntry[] = [];
  const r = new JobRunner(path.join(root, 'jobs'), {
    connections: ['fakebank'], solution: async () => sol, dataDir: root, audit: (e) => audits.push(e),
    connection: () => CONN, now: () => new Date('2026-12-07T12:00:00Z'),
  });
  return { root, r, audits };
}
const newLog = (): Log => ({ calls: [], registered: [] });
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
const waitingFor = (r: JobRunner, id: string, kind: string) =>
  until(r, id, (j) => j.events.some((e) => e.type === 'input-needed' && e.kind === kind) || ['done', 'failed'].includes(j.state));
const lastNeed = (j: Job) => [...j.events].reverse().find((e) => e.type === 'input-needed')!;
const failure = (j: Job) => j.events.find((e) => e.type === 'failed')?.message ?? '';
const approve = async (r: JobRunner, id: string): Promise<Job> => {
  const j0 = await waitingFor(r, id, 'approve-payment');
  r.provideInput(id, `approve:${(lastNeed(j0).data as { token: string }).token}`);
  return await finished(r, id);
};

test('payManual: a KID and a message invoice -> registered as manual, signing text matches, approved, signed, receipt, paid', async () => {
  const log = newLog();
  const { root, r, audits } = setup(bank(log));
  const f1 = filed(root, 'm-aaaaaaaaaaaa');
  const f2 = filed(root, 'm-bbbbbbbbbbbb', { kid: null, message: 'Faktura 4711', dueDate: '2026-12-01', subject: 'firma' }, 'faktura.pdf');
  const job = r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa', 'm-bbbbbbbbbbbb'] });
  let j = await waitingFor(r, job.id, 'approve-payment');
  assert.equal(j.state, 'running', failure(j));
  assert.deepEqual(log.calls, ['registerManual', 'openSigning']);
  const data = lastNeed(j).data as { token: string; expected: (PaymentItem & { dueDate: string })[]; matches: boolean[]; signing: SigningLine[] };
  assert.deepEqual(data.matches, [true, true]);
  assert.deepEqual(data.expected.map((e) => [e.eInvoiceId, e.fromAccount, e.toAccount, e.kid, e.message, e.paymentDate]), [
    ['m-aaaaaaaaaaaa', '1234.56.78901', TO, KID, undefined, '2026-12-20'],
    ['m-bbbbbbbbbbbb', '1234.56.78902', TO, null, 'Faktura 4711', '2026-12-07'],
  ]);
  assert.equal(data.signing[1].message, 'Faktura 4711');
  r.provideInput(job.id, `approve:${data.token}`);
  j = await finished(r, job.id);
  assert.equal(j.state, 'done', failure(j));
  assert.deepEqual(log.calls, ['registerManual', 'openSigning', 'sign', 'receipt']);
  const m1 = readMeta(f1);
  assert.equal(m1.paidBy, 'personal-dashboard');
  assert.deepEqual(m1.payment, { state: 'completed', connection: 'fakebank', bundleId: 'fake-bundle-m', startedAt: '2026-12-07T12:00:00.000Z', jobId: job.id,
    fromAccount: '1234.56.78901', toAccount: TO, amount: 500, kid: KID, paymentDate: '2026-12-20', status: 'COMPLETED', resolvedAt: '2026-12-07T12:00:00.000Z' });
  const m2 = readMeta(f2);
  assert.equal(m2.paidBy, 'personal-dashboard');
  assert.equal(m2.payment.message, 'Faktura 4711');
  assert.equal(m2.payment.kid, null);
  const pay = audits.filter((a) => a.action === 'pay');
  assert.deepEqual(pay.map((a) => a.outcome), ['batch', 'registered', 'registered', 'signing-verified', 'approved', 'signing-started', 'signed', 'receipt']);
  assert.deepEqual(pay[0].details, { kind: 'manual', invoices: ['m-aaaaaaaaaaaa', 'm-bbbbbbbbbbbb'], count: 2, sumNok: 1000 });
  assert.equal((pay[2].details as { message?: string }).message, 'Faktura 4711');
  assert.ok(audits.some((a) => a.action === 'payManual' && a.outcome === 'started'));
});

test('payManual: the signing text differs (KID, message, a KID on a message payment) -> stopped before signing, nothing marked', async () => {
  const cases: [Record<string, unknown>, (its: PaymentItem[]) => string, RegExp][] = [
    [{}, (its) => textFor(its[0], { kid: '0000000012343' }), /KID differs/],
    [{ kid: null, message: 'Faktura 4711' }, (its) => textFor(its[0], { message: 'Faktura 4712' }), /message differs/],
    [{ kid: null, message: 'Faktura 4711' }, (its) => textFor(its[0], { kid: KID }), /message differs/],
    [{}, (its) => textFor(its[0], { message: 'x' }), /KID differs/],
  ];
  for (const [over, text, re] of cases) {
    const log = newLog();
    const { root, r } = setup(bank(log, { text }));
    const f = filed(root, 'm-aaaaaaaaaaaa', over);
    const j = await finished(r, r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa'] }).id);
    assert.equal(j.state, 'failed');
    assert.match(failure(j), re);
    assert.match(failure(j), /stopped before signing/);
    assert.ok(!log.calls.includes('sign'));
    assert.ok(log.calls.includes('cancelSigning'));
    assert.equal(readMeta(f).payment, undefined);
  }
});

test('payManual and pay never mix: each refuses the other kind before the bank is touched', async () => {
  const log = newLog();
  const { root, r } = setup(bank(log));
  filed(root, 'm-aaaaaaaaaaaa');
  filedEfaktura(root, 'fake-e-1');
  let j = await finished(r, r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa', 'fake-e-1'] }).id);
  assert.match(failure(j), /Payment refused: fake-e-1: not a manual invoice/);
  j = await finished(r, r.submit('fakebank', 'pay', { invoices: ['m-aaaaaaaaaaaa'] }).id);
  assert.match(failure(j), /Payment refused: m-aaaaaaaaaaaa: a manual invoice: pay it as a manual payment/);
  assert.deepEqual(log.calls, []);
});

test('payManual: needs manualPayments; a message needs manualPaymentsMessage; a bad check digit or no document refuses', async () => {
  let log = newLog();
  let s = setup(bank(log, {}, ['payments', 'eFaktura']));
  filed(s.root, 'm-aaaaaaaaaaaa');
  let j = await finished(s.r, s.r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa'] }).id);
  assert.match(failure(j), /Not supported by fakebank/);
  log = newLog();
  s = setup(bank(log, {}, ['manualPayments']));
  filed(s.root, 'm-aaaaaaaaaaaa', { kid: null, message: 'Faktura 1' });
  filed(s.root, 'm-cccccccccccc', { creditAccount: '1234.56.78990' });
  filed(s.root, 'm-dddddddddddd', {}, '');
  filed(s.root, 'm-eeeeeeeeeeee', { noDocument: true }, '');
  j = await finished(s.r, s.r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa', 'm-cccccccccccc', 'm-dddddddddddd', 'm-eeeeeeeeeeee'] }).id);
  assert.match(failure(j), /m-aaaaaaaaaaaa: fakebank cannot pay manual invoices with a message yet/);
  assert.match(failure(j), /m-cccccccccccc: bad account to pay to/);
  assert.match(failure(j), /m-dddddddddddd: no saved document/);
  // Saved with "No document" on purpose (noDocument): no document needed.
  assert.doesNotMatch(failure(j), /m-eeeeeeeeeeee/);
  assert.deepEqual(log.calls, []);
});

test('filedForPayment: a manual invoice needs faktura.pdf, .jpg or .png', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paym-'));
  filed(root, 'm-aaaaaaaaaaaa', {}, 'faktura.png');
  filed(root, 'm-bbbbbbbbbbbb', {}, 'faktura.html');
  assert.equal(filedForPayment(root, 'm-aaaaaaaaaaaa').hasDocument, true);
  assert.equal(filedForPayment(root, 'm-bbbbbbbbbbbb').hasDocument, false);
});

test('payManual: receipt unreadable -> unknown, locked; a later job start resolves it by its message', async () => {
  const log = newLog();
  const o: Over = { receiptThrows: new Error('The bank answered 500 for the receipt.') };
  const { root, r } = setup(bank(log, o));
  const f = filed(root, 'm-aaaaaaaaaaaa', { kid: null, message: 'Faktura 4711' });
  let j = await approve(r, r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa'] }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /result of 1 payment is unknown/);
  assert.equal(readMeta(f).payment.state, 'signing');
  assert.equal(readMeta(f).payment.message, 'Faktura 4711');
  j = await finished(r, r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa'] }).id);
  assert.match(failure(j), /result is unknown/);
  // A receipt without the message stays unknown; with it, paid.
  o.receiptThrows = undefined;
  o.receipt = (its) => completed(its).map((x) => ({ ...x, message: null }));
  await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.equal(readMeta(f).payment.state, 'signing');
  o.receipt = undefined;
  await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.equal(readMeta(f).paidBy, 'personal-dashboard');
});

test('payManual: an invoice edited while the job runs (before the markers) -> no marker, nothing signed', async () => {
  const fields: [string, unknown][] = [['amount', 501], ['creditAccount', '12345678989'], ['kid', '0000000012343'], ['message', 'x'], ['dueDate', '2026-12-21'],
    ['subject', 'firma'], ['payFromAccount', { connection: 'fakebank', number: '1234.56.78901' }]];
  for (const [k, v] of fields) {
    const log = newLog();
    let f2 = '';
    const { root, r } = setup(bank(log, { whileOpening: () => {
      fs.writeFileSync(f2, JSON.stringify({ ...readMeta(f2), [k]: v }));
    } }));
    const f1 = filed(root, 'm-aaaaaaaaaaaa');
    f2 = filed(root, 'm-bbbbbbbbbbbb', { amount: 10 });
    const j = await approve(r, r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa', 'm-bbbbbbbbbbbb'] }).id);
    assert.equal(j.state, 'failed', k);
    assert.match(failure(j), /Could not record the payments before signing: nothing was signed/, k);
    assert.ok(!log.calls.includes('sign'), k);
    assert.equal(readMeta(f2).payment, undefined, k);
    // The one marked before it is rolled back (nothing signed).
    assert.deepEqual([readMeta(f1).payment.state, readMeta(f1).payment.status], ['failed', 'NOT_SIGNED'], k);
  }
});

test('activePayments: a queued or running pay / payManual job with its invoice ids (PHP refuses edits then)', async () => {
  const log = newLog();
  const { root, r } = setup(bank(log));
  filed(root, 'm-aaaaaaaaaaaa');
  const job = r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa'] });
  await waitingFor(r, job.id, 'approve-payment');
  assert.deepEqual(r.activePayments(), [{ id: job.id, connection: 'fakebank', action: 'payManual', invoices: ['m-aaaaaaaaaaaa'] }]);
  r.provideInput(job.id, 'cancel');
  await finished(r, job.id);
  assert.deepEqual(r.activePayments(), []);
});
