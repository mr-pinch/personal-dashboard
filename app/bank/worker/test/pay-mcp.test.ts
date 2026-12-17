// Pay jobs started over MCP (params origin 'mcp', set only by PHP's MCP pay
// tools): the app's approve-payment question is
// not asked (audit approved, approvedBy 'bankid (mcp)'); a manual one only on
// a connection with feature bankIdPerPayment that signs each payment with its
// own BankID (#payEach kind manual); every payment and the batch at most
// maxMcpPaymentNok; every other rule as before (exact compare, markers,
// receipt). Without origin the question is asked as before. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobRunner } from '../src/jobs.ts';
import type { Job } from '../src/jobs.ts';
import { setAuditDir } from '../src/audit.ts';
import { parseSigningText } from '../src/payments.ts';
import type { AuditEntry } from '../src/audit.ts';
import type { Connection } from '../src/config.ts';
import type { BankingSolution, Feature, PaymentItem, ReceiptItem, Registered, SessionInfo, SigningPage } from '../src/types.ts';

const LOGGED_IN: SessionInfo = { loggedIn: true, expiresAt: null, bankSessionId: 'fake-session-1' };
const CONN: Connection = {
  id: 'fakebank', implementation: 'fakebank', accounts: [{ number: '1234.56.78901', name: 'Fake brukskonto', subject: 'privat' }],
};
const KID = '0000000012344'; // mod 10
const TO = '12345678997'; // mod 11

function filedManual(root: string, id: string, over: Record<string, unknown> = {}): string {
  const d = path.join(root, 'invoices', 'privat', '2026', `NOT-PAID - 2026-12-20 - ${id}`);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'faktura.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]));
  fs.writeFileSync(path.join(d, 'metadata.json'), JSON.stringify({
    kind: 'manual', eInvoiceId: id, sender: { name: `Fake ${id} AS`, orgNo: null }, amount: 500, currency: 'NOK', dueDate: '2026-12-20',
    kid: KID, message: null, creditAccount: TO, subject: 'privat', subjectBy: 'picked', createdAt: '2026-12-01T10:00:00Z', createdByDevice: 'fake device', ...over,
  }));
  return path.join(d, 'metadata.json');
}
function filedEfaktura(root: string, id: string, over: Record<string, unknown> = {}): string {
  const d = path.join(root, 'invoices', 'privat', '2026', `NOT-PAID - 2026-12-20 - ${id}`);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'faktura.pdf'), '%PDF-1.4 fake\n%%EOF\n');
  fs.writeFileSync(path.join(d, 'metadata.json'), JSON.stringify({
    connection: 'fakebank', eInvoiceId: id, sender: { name: 'Fake e AS', orgNo: null }, amount: 300, currency: 'NOK', dueDate: '2026-12-20',
    kid: '0000000012345', creditAccount: '1234.56.78990', source: { host: 'fakebank.test', kind: 'pdf' }, subject: 'privat', subjectBy: 'picked', ...over,
  }));
  return path.join(d, 'metadata.json');
}
const readMeta = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
function textFor(p: PaymentItem, over: Partial<Record<string, string>> = {}): string {
  const [y, m, d] = p.paymentDate.split('-');
  return ['Godkjenne betaling', '------------------', `Fra konto: ${p.fromAccount}`, `Dato: ${d}.${m}.${y}`,
    `Beløp: ${(over.amount ?? p.amount.toFixed(2).replace('.', ','))} NOK`, `Til konto: ${p.toAccount}`, `KID: ${p.kid ?? ''}`,
    ...(p.message !== undefined ? [`Melding: ${p.message}`] : []), 'Betalingstype: Standard betaling'].join('\n');
}
const completed = (its: PaymentItem[]): ReceiptItem[] => its.map((p) => ({ isSuccess: true, status: 'COMPLETED', toAccount: p.toAccount, kid: p.kid,
  amount: p.amount, paymentDate: p.paymentDate, fromAccount: p.fromAccount, message: p.message ?? null }));

type Log = { calls: string[] };
// each: a bank that signs one payment per BankID (readApproval + approveManual).
// noBankId: the bank approves / signs without a BankID step (no bankid-waiting).
function bank(log: Log, features: Feature[], o: { each?: boolean; tamperRead?: number; noBankId?: boolean } = {}): BankingSolution {
  let reads = 0;
  const sol: BankingSolution = {
    id: 'stub',
    features: () => new Set(features),
    allowlist: () => [],
    login: async () => LOGGED_IN,
    isLoggedIn: async () => LOGGED_IN,
    keepalive: async () => LOGGED_IN,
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
      for (const it of items) hooks.registered(it);
      return { bundleId: 'fake-bundle-m', items } satisfies Registered;
    },
    async openSigning(r) {
      log.calls.push('openSigning');
      const text = r.items.map((p) => textFor(p)).join('\n');
      return { text, ...parseSigningText(text) } satisfies SigningPage;
    },
    async sign(_page, emit) {
      log.calls.push('sign');
      if (!o.noBankId) emit({ type: 'bankid-waiting', referenceWord: 'fake ord', message: 'Approve in the BankID app.' });
    },
    async cancelSigning() { log.calls.push('cancelSigning'); },
    async paymentReceipt(r) {
      log.calls.push('receipt');
      return completed(r.items);
    },
  };
  if (o.each) {
    sol.readApproval = async (it) => {
      reads++;
      log.calls.push('readApproval');
      const text = textFor(it, reads === o.tamperRead ? { amount: '501,00' } : {});
      return { text, ...parseSigningText(text) } satisfies SigningPage;
    };
    sol.approveManual = async (_it, _page, emit) => {
      log.calls.push('approveManual');
      if (!o.noBankId) emit({ type: 'bankid-waiting', referenceWord: 'fake ord', message: 'Approve in the BankID app.' });
    };
  }
  return sol;
}
function setup(sol: BankingSolution, conn: Connection = CONN): { root: string; r: JobRunner; audits: AuditEntry[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paymcp-'));
  setAuditDir(path.join(root, 'audit'));
  const audits: AuditEntry[] = [];
  const r = new JobRunner(path.join(root, 'jobs'), {
    connections: ['fakebank'], solution: async () => sol, dataDir: root, audit: (e) => audits.push(e),
    connection: () => conn, now: () => new Date('2026-12-07T12:00:00Z'),
  });
  return { root, r, audits };
}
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
const waitingOrDone = (r: JobRunner, id: string) =>
  until(r, id, (j) => j.events.some((e) => e.type === 'input-needed') || ['done', 'failed'].includes(j.state));
const failure = (j: Job) => j.events.find((e) => e.type === 'failed')?.message ?? '';
const asked = (j: Job) => j.events.filter((e) => e.type === 'input-needed').map((e) => e.kind);
const EACH: Feature[] = ['manualPayments', 'manualPaymentsMessage', 'bankIdPerPayment'];

test('payManual origin mcp on a bankIdPerPayment bank: no approve-payment question, BankID per payment, paid, approvedBy bankid (mcp)', async () => {
  const log: Log = { calls: [] };
  const { root, r, audits } = setup(bank(log, EACH, { each: true }));
  const f1 = filedManual(root, 'm-aaaaaaaaaaaa');
  const f2 = filedManual(root, 'm-bbbbbbbbbbbb', { kid: null, message: 'Faktura 4711' });
  const job = r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa', 'm-bbbbbbbbbbbb'], origin: 'mcp' });
  const j = await finished(r, job.id);
  assert.equal(j.state, 'done', failure(j));
  assert.deepEqual(asked(j), []);
  assert.deepEqual(log.calls, ['registerManual', 'readApproval', 'readApproval', 'readApproval', 'approveManual', 'receipt', 'readApproval', 'approveManual', 'receipt']);
  assert.equal(j.events.filter((e) => e.type === 'bankid-waiting' && e.referenceWord === 'fake ord').length, 2);
  assert.ok(j.events.some((e) => e.type === 'progress' && /Started over MCP: no approval in the app/.test(e.message ?? '')));
  assert.equal(readMeta(f1).paidBy, 'personal-dashboard');
  assert.equal(readMeta(f2).paidBy, 'personal-dashboard');
  const pay = audits.filter((a) => a.action === 'pay');
  assert.deepEqual(pay.find((a) => a.outcome === 'approved')?.details, { approvedBy: 'bankid (mcp)' });
  assert.equal((pay[0].details as { origin?: string }).origin, 'mcp');
});

test('payManual without origin on the same bank: the approve-payment question is asked as before', async () => {
  const log: Log = { calls: [] };
  const { root, r, audits } = setup(bank(log, EACH, { each: true }));
  filedManual(root, 'm-aaaaaaaaaaaa');
  const job = r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa'] });
  const j = await waitingOrDone(r, job.id);
  assert.deepEqual(asked(j), ['approve-payment']);
  assert.ok(!log.calls.includes('approveManual'));
  r.provideInput(job.id, 'no');
  const end = await finished(r, job.id);
  assert.equal(end.state, 'failed');
  assert.ok(!log.calls.includes('approveManual'));
  assert.equal(audits.find((a) => a.action === 'pay' && a.outcome === 'approved'), undefined);
});

test('payManual origin mcp without bankIdPerPayment, or with it but no per-payment signing: refused before the bank is touched', async () => {
  for (const [features, each] of [[['manualPayments', 'manualPaymentsMessage'], true], [EACH, false], [['manualPayments'], false]] as [Feature[], boolean][]) {
    const log: Log = { calls: [] };
    const { root, r, audits } = setup(bank(log, features, { each }));
    const f = filedManual(root, 'm-aaaaaaaaaaaa');
    const j = await finished(r, r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa'], origin: 'mcp' }).id);
    assert.equal(j.state, 'failed');
    assert.match(failure(j), /does not sign each payment with its own BankID showing it/);
    assert.deepEqual(log.calls, []);
    assert.deepEqual(asked(j), []);
    assert.equal(readMeta(f).payment, undefined);
    assert.ok(audits.some((a) => a.action === 'pay' && a.outcome === 'refused'));
  }
});

test('payManual origin mcp: an eFaktura in the batch is refused (manual only)', async () => {
  const log: Log = { calls: [] };
  const { root, r } = setup(bank(log, EACH, { each: true }));
  filedManual(root, 'm-aaaaaaaaaaaa');
  filedEfaktura(root, 'fake-ef-1');
  const j = await finished(r, r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa', 'fake-ef-1'], origin: 'mcp' }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /fake-ef-1: not a manual invoice/);
  assert.deepEqual(log.calls, []);
});

test('origin mcp: each payment and the batch at most maxMcpPaymentNok (default 10 000), refused before the bank is touched', async () => {
  // Default cap: 10 000.01 refused, though under maxPaymentNok (50 000).
  let log: Log = { calls: [] };
  let s = setup(bank(log, EACH, { each: true }));
  filedManual(s.root, 'm-aaaaaaaaaaaa', { amount: 10000.01 });
  let j = await finished(s.r, s.r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa'], origin: 'mcp' }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /Payment refused: .*limit/i);
  assert.deepEqual(log.calls, []);
  // The same from the app (no origin): within maxPaymentNok, asked as usual.
  log = { calls: [] };
  s = setup(bank(log, EACH, { each: true }));
  filedManual(s.root, 'm-aaaaaaaaaaaa', { amount: 10000.01 });
  const job = s.r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa'] });
  j = await waitingOrDone(s.r, job.id);
  assert.deepEqual(asked(j), ['approve-payment']);
  s.r.provideInput(job.id, 'no');
  await finished(s.r, job.id);
  // Configured cap 600: one of 500 pays, two (1 000 in all) are refused.
  log = { calls: [] };
  s = setup(bank(log, EACH, { each: true }), { ...CONN, maxMcpPaymentNok: 600 });
  filedManual(s.root, 'm-aaaaaaaaaaaa');
  filedManual(s.root, 'm-bbbbbbbbbbbb');
  j = await finished(s.r, s.r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa', 'm-bbbbbbbbbbbb'], origin: 'mcp' }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /Payment refused: /);
  assert.deepEqual(log.calls, []);
  j = await finished(s.r, s.r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa'], origin: 'mcp' }).id);
  assert.equal(j.state, 'done', failure(j));
});

test('origin mcp: the exact compare still stops a payment whose bank data differs (nothing signed)', async () => {
  const log: Log = { calls: [] };
  // The second read (just before signing) shows another amount.
  const { root, r } = setup(bank(log, EACH, { each: true, tamperRead: 2 }));
  const f = filedManual(root, 'm-aaaaaaaaaaaa');
  const j = await finished(r, r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa'], origin: 'mcp' }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /does not match the payment/);
  assert.ok(!log.calls.includes('approveManual'));
  assert.equal(readMeta(f).paidBy, undefined);
  assert.equal(readMeta(f).payment, undefined);
});

test('pay (eFaktura) origin mcp: no approve-payment question on any bank with payments; signing text compared; paid', async () => {
  const log: Log = { calls: [] };
  const { root, r, audits } = setup(bank(log, ['payments', 'eFaktura']));
  const f = filedEfaktura(root, 'fake-ef-1');
  const j = await finished(r, r.submit('fakebank', 'pay', { invoices: ['fake-ef-1'], origin: 'mcp' }).id);
  assert.equal(j.state, 'done', failure(j));
  assert.deepEqual(asked(j), []);
  assert.deepEqual(log.calls, ['register', 'openSigning', 'sign', 'receipt']);
  assert.equal(readMeta(f).paidBy, 'personal-dashboard');
  assert.deepEqual(audits.find((a) => a.action === 'pay' && a.outcome === 'approved')?.details, { approvedBy: 'bankid (mcp)' });
  // Without origin: asked as before.
  const log2: Log = { calls: [] };
  const s = setup(bank(log2, ['payments', 'eFaktura']));
  filedEfaktura(s.root, 'fake-ef-2');
  const job = s.r.submit('fakebank', 'pay', { invoices: ['fake-ef-2'] });
  assert.deepEqual(asked(await waitingOrDone(s.r, job.id)), ['approve-payment']);
  s.r.provideInput(job.id, 'no');
  assert.equal((await finished(s.r, job.id)).state, 'failed');
  assert.ok(!log2.calls.includes('sign'));
});

test('pay origin mcp: a manual invoice refused; over the MCP cap refused', async () => {
  const log: Log = { calls: [] };
  const { root, r } = setup(bank(log, ['payments', 'eFaktura', ...EACH], { each: true }));
  filedManual(root, 'm-aaaaaaaaaaaa');
  filedEfaktura(root, 'fake-ef-9', { amount: 12000 });
  let j = await finished(r, r.submit('fakebank', 'pay', { invoices: ['m-aaaaaaaaaaaa'], origin: 'mcp' }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /a manual invoice/);
  j = await finished(r, r.submit('fakebank', 'pay', { invoices: ['fake-ef-9'], origin: 'mcp' }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /Payment refused: /);
  assert.deepEqual(log.calls, []);
});

test('origin: only "mcp", only on pay / payManual (submit refuses anything else)', () => {
  const { r } = setup(bank({ calls: [] }, EACH, { each: true }));
  assert.throws(() => r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa'], origin: 'app' }), /origin/);
  assert.throws(() => r.submit('fakebank', 'pay', { invoices: ['m-aaaaaaaaaaaa'], origin: true }), /origin/);
  assert.throws(() => r.submit('fakebank', 'transactions', { account: '1', from: '2026-01-01', to: '2026-01-02', origin: 'mcp' }), /origin/);
});

test('origin mcp: a payment the bank approves with no BankID step -> paid, audited approved-without-bankid, the rest of the batch not sent', async () => {
  const log: Log = { calls: [] };
  const { root, r, audits } = setup(bank(log, EACH, { each: true, noBankId: true }));
  const f1 = filedManual(root, 'm-aaaaaaaaaaaa');
  const f2 = filedManual(root, 'm-bbbbbbbbbbbb', { kid: null, message: 'Faktura 4711' });
  const j = await finished(r, r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa', 'm-bbbbbbbbbbbb'], origin: 'mcp' }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /approved by the bank without BankID: Fake m-aaaaaaaaaaaa AS — check the bank\. 1 of 2 paid\. 1 not started\./);
  assert.equal(log.calls.filter((c) => c === 'approveManual').length, 1);
  assert.equal(readMeta(f1).paidBy, 'personal-dashboard');
  assert.equal(readMeta(f2).paidBy, undefined);
  assert.equal(readMeta(f2).payment, undefined);
  const alarm = audits.filter((a) => a.action === 'pay' && a.outcome === 'approved-without-bankid');
  assert.equal(alarm.length, 1);
  assert.deepEqual(Object.keys(alarm[0].details as object).sort(), ['bundleId', 'eInvoiceId']);
  assert.ok(j.events.some((e) => e.type === 'progress' && /approved by the bank without BankID/.test(e.message ?? '')));
});

test('origin mcp, eFaktura one by one (SpareBank 1 style) approved without BankID: the same alarm and stop', async () => {
  const log: Log = { calls: [] };
  const sol = bank(log, ['payments', 'eFaktura']);
  sol.readApproval = async (it) => {
    const text = textFor(it);
    return { text, ...parseSigningText(text) } satisfies SigningPage;
  };
  sol.approveEFaktura = async () => { log.calls.push('approveEFaktura'); };
  const { root, r, audits } = setup(sol);
  filedEfaktura(root, 'fake-ef-1');
  const j = await finished(r, r.submit('fakebank', 'pay', { invoices: ['fake-ef-1'], origin: 'mcp' }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /approved by the bank without BankID/);
  assert.ok(audits.some((a) => a.action === 'pay' && a.outcome === 'approved-without-bankid'));
});

test('origin mcp, one bundle signed with no BankID step: paid, alarm audited, the job fails with the line', async () => {
  const log: Log = { calls: [] };
  const { root, r, audits } = setup(bank(log, ['payments', 'eFaktura'], { noBankId: true }));
  const f = filedEfaktura(root, 'fake-ef-1');
  const j = await finished(r, r.submit('fakebank', 'pay', { invoices: ['fake-ef-1'], origin: 'mcp' }).id);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /approved by the bank without BankID: Fake e AS — check the bank/);
  assert.equal(readMeta(f).paidBy, 'personal-dashboard');
  assert.deepEqual(audits.find((a) => a.action === 'pay' && a.outcome === 'approved-without-bankid')?.details, { bundleId: 'fake-bundle-e', invoices: ['fake-ef-1'] });
});

test('without origin (the app approved it): no BankID step is no alarm', async () => {
  const log: Log = { calls: [] };
  const { root, r, audits } = setup(bank(log, EACH, { each: true, noBankId: true }));
  filedManual(root, 'm-aaaaaaaaaaaa');
  filedManual(root, 'm-bbbbbbbbbbbb', { kid: null, message: 'Faktura 4711' });
  const job = r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa', 'm-bbbbbbbbbbbb'] });
  const j0 = await waitingOrDone(r, job.id);
  const need = [...j0.events].reverse().find((e) => e.type === 'input-needed')!;
  r.provideInput(job.id, `approve:${(need.data as { token: string }).token}`);
  const j = await finished(r, job.id);
  assert.equal(j.state, 'done', failure(j));
  assert.equal(audits.find((a) => a.outcome === 'approved-without-bankid'), undefined);
});

test('origin mcp: the daily MCP total (maxMcpDailyNok, default 20 000) counts paid and unknown MCP payments of the last 24 h', async () => {
  const marker = (state: string, startedAt: string, amount: number, origin: string | null = 'mcp') => ({
    state, connection: 'fakebank', bundleId: 'b-1', startedAt, jobId: 'j-1', fromAccount: '1234.56.78901', toAccount: TO, amount, kid: KID, paymentDate: '2026-12-07',
    ...(origin !== null ? { origin } : {}),
  });
  const run = async (earlier: Record<string, unknown>[], conn: Connection = CONN) => {
    const log: Log = { calls: [] };
    const s = setup(bank(log, EACH, { each: true }), conn);
    earlier.forEach((e, i) => filedManual(s.root, `m-${'cdefgh'[i].repeat(12)}`, e));
    filedManual(s.root, 'm-aaaaaaaaaaaa');
    const j = await finished(s.r, s.r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa'], origin: 'mcp' }).id);
    return { j, log };
  };
  // 19 600 paid and unknown in the last 24 h + 500 > 20 000: refused before the bank is touched.
  let { j, log } = await run([
    { paidBy: 'personal-dashboard', payment: marker('completed', '2026-12-07T02:00:00.000Z', 9600) },
    { payment: marker('signing', '2026-12-06T13:00:00.000Z', 10000) },
  ]);
  assert.equal(j.state, 'failed');
  assert.match(failure(j), /Payment refused: over the limit of 20 000 kr per 24 hours for payments started over MCP \(19 600 kr already\)/);
  // (The unknown one's receipt is read first, read-only, as at every pay job's start.)
  assert.ok(!log.calls.some((c) => c !== 'receipt'), log.calls.join());
  // Older than 24 h, failed / cleared, from the app (no origin): not counted.
  ({ j } = await run([
    { paidBy: 'personal-dashboard', payment: marker('completed', '2026-12-06T11:00:00.000Z', 19600) },
    { payment: marker('failed', '2026-12-07T11:00:00.000Z', 19600) },
    { payment: marker('cleared', '2026-12-07T11:00:00.000Z', 19600) },
    { paidBy: 'personal-dashboard', payment: marker('completed', '2026-12-07T11:00:00.000Z', 19600, null) },
  ]));
  assert.equal(j.state, 'done', failure(j));
  // The configured total.
  ({ j } = await run([], { ...CONN, maxMcpDailyNok: 400 }));
  assert.match(failure(j), /over the limit of 400 kr per 24 hours/);
});

test('origin mcp: the markers carry origin mcp (the app\'s do not)', async () => {
  const log: Log = { calls: [] };
  const { root, r } = setup(bank(log, EACH, { each: true }));
  const f = filedManual(root, 'm-aaaaaaaaaaaa');
  const j = await finished(r, r.submit('fakebank', 'payManual', { invoices: ['m-aaaaaaaaaaaa'], origin: 'mcp' }).id);
  assert.equal(j.state, 'done', failure(j));
  assert.equal(readMeta(f).payment.origin, 'mcp');
});
