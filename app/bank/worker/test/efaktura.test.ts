// The efaktura job (jobs.ts) and the eFaktura step of Fetch all (sync).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eFakturaPingDue, JobRunner } from '../src/jobs.ts';
import type { EFakturaResult, Job, SyncResult } from '../src/jobs.ts';
import { setAuditDir } from '../src/audit.ts';
import { invoiceMeta, saveToInbox } from '../src/invoices.ts';
import type { Captured, HotelTab } from '../src/efaktura-sites.ts';
import type { BankingSolution, EFaktura, Feature, SessionInfo } from '../src/types.ts';

const LOGGED_IN: SessionInfo = { loggedIn: true, expiresAt: null, bankSessionId: 'fake-session-1' };
const ef = (id: string, name: string): EFaktura => ({
  eInvoiceId: id, sender: { name, orgNo: '999999991' }, amount: 100, currency: 'NOK', dueDate: '2026-12-20',
  kid: '0000000012345', creditAccount: '1234.56.78999', status: 'UNPAID', documentType: 'INVOICE', raw: {},
});
const LIST = [ef('fake-ef-1', 'Fake Strøm AS'), ef('fake-ef-2', 'Fake Hotell AS'), ef('fake-ef-3', 'Fake Ukjent AS')];
const CAPTURES: Record<string, Captured> = {
  'fake-ef-1': { kind: 'pdf', host: 'fakebank.test', files: [{ ext: 'pdf', data: Buffer.from('%PDF-1 one') }] },
  'fake-ef-2': { kind: 'html-print', host: 'fakebank.test', files: [{ ext: 'pdf', data: Buffer.from('%PDF-1 two') }] },
  'fake-ef-3': { kind: 'none', host: 'unknown-hotel.test', note: 'No handler for this site.', files: [{ ext: 'png', data: Buffer.from('png') }, { ext: 'html', data: Buffer.from('<p>') }] },
};

function setup(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'efaktura-'));
  setAuditDir(path.join(root, 'audit'));
  return root;
}

type Log = { opened: string[]; closed: string[] };
function solution(log: Log, over: Partial<BankingSolution> = {}, features: Feature[] = ['eFaktura', 'transactions']): BankingSolution {
  return {
    id: 'stub',
    features: () => new Set(features),
    allowlist: () => [],
    login: async () => LOGGED_IN,
    isLoggedIn: async () => LOGGED_IN,
    keepalive: async () => LOGGED_IN,
    logout: async () => {},
    accounts: async () => [],
    transactions: async () => [],
    eFakturas: async () => LIST,
    openEFaktura: async (id: string) => {
      log.opened.push(id);
      return { url: `http://x/${id}`, page: { id } as never, download: async () => null, close: async () => { log.closed.push(id); } };
    },
    ...over,
  };
}

function runner(root: string, sol: BankingSolution, capture = async (t: HotelTab) => CAPTURES[(t.page as unknown as { id: string }).id], extra: object = {}): JobRunner {
  return new JobRunner(path.join(root, 'jobs'), {
    connections: ['fakebank'], solution: async () => sol, dataDir: root, captureHotel: capture, ...extra,
    accounts: () => [{ number: '1234.56.78901', name: 'Fake brukskonto' }], now: () => new Date('2026-12-07T12:00:00Z'),
  });
}

async function finished(r: JobRunner, id: string): Promise<Job> {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const j = r.get(id);
    if (j && ['done', 'failed', 'interrupted'].includes(j.state)) return j;
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error('job never finished');
}

function auditLines(root: string): Record<string, unknown>[] {
  const dir = path.join(root, 'audit');
  return fs.readdirSync(dir).flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)));
}

const inbox = (root: string) => fs.readdirSync(path.join(root, 'invoices/inbox/fakebank')).sort();
const inboxFiles = (root: string, id: string) => fs.readdirSync(path.join(root, 'invoices/inbox/fakebank', id)).sort();
const META = (id: string) => `invoices/inbox/fakebank/${id}/metadata.json`;

test('efaktura: each invoice opened, captured, saved to the inbox, its tab closed; progress n of m; result counts', async () => {
  const root = setup();
  const log: Log = { opened: [], closed: [] };
  const r = runner(root, solution(log));
  const job = await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.equal(job.state, 'done');
  assert.deepEqual(log.opened, ['fake-ef-1', 'fake-ef-2', 'fake-ef-3']);
  assert.deepEqual(log.closed, log.opened);
  assert.deepEqual(inbox(root), ['fake-ef-1', 'fake-ef-2', 'fake-ef-3']);
  assert.deepEqual(inboxFiles(root, 'fake-ef-1'), ['faktura.pdf', 'metadata.json']);
  assert.deepEqual(inboxFiles(root, 'fake-ef-3'), ['faktura.html', 'faktura.png', 'metadata.json']);
  const meta = JSON.parse(fs.readFileSync(path.join(root, META('fake-ef-3')), 'utf8'));
  assert.deepEqual(meta.source, { host: 'unknown-hotel.test', kind: 'none', note: 'No handler for this site.' });
  assert.equal(meta.connection, 'fakebank');
  const progress = job.events.filter((e) => e.type === 'progress').map((e) => e.message);
  assert.deepEqual(progress, [
    'eFaktura: 3 found, 3 to save',
    'Fake Strøm AS: saved (pdf) 1 of 3',
    'Fake Hotell AS: saved (html-print) 2 of 3',
    'Fake Ukjent AS: saved (none) 3 of 3',
  ]);
  const res = job.result as EFakturaResult;
  assert.deepEqual({ ...res, invoices: undefined }, { found: 3, saved: 3, skipped: 0, failed: 0, none: 1, attention: 0, statusUpdated: 0, invoices: undefined });
  assert.deepEqual(res.invoices[0], { eInvoiceId: 'fake-ef-1', sender: 'Fake Strøm AS', outcome: 'saved', kind: 'pdf' });
  // No KID or amounts in the result or the events.
  assert.doesNotMatch(JSON.stringify(job), /0000000012345|1234\.56\.78999/);
  const summary = auditLines(root).filter((l) => l.action === 'efaktura' && l.outcome === 'summary');
  assert.deepEqual(summary.map((l) => l.details), [{ found: 3, saved: 3, skipped: 0, failed: 0, none: 1, attention: 0, statusUpdated: 0 }]);
});

test('efaktura: every progress event carries data.counts (for the "Saving in progress" line)', async () => {
  const root = setup();
  const log: Log = { opened: [], closed: [] };
  const r = runner(root, solution(log));
  await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  const job = await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  const progress = job.events.filter((e) => e.type === 'progress');
  assert.ok(progress.length > 0);
  for (const e of progress) assert.equal(typeof (e.data as { counts?: unknown }).counts, 'object', e.message);
  assert.deepEqual((progress[0].data as { counts: unknown }).counts,
    { found: 3, toSave: 1, saved: 0, savedWithoutDocument: 0, failed: 0, savedBefore: 2, statusUpdated: 0 });
  assert.deepEqual((progress.at(-1)!.data as { counts: unknown }).counts,
    { found: 3, toSave: 1, saved: 1, savedWithoutDocument: 1, failed: 0, savedBefore: 2, statusUpdated: 0 });
});

test('efaktura: a second run skips saved ones and retries only the "none" one', async () => {
  const root = setup();
  const log: Log = { opened: [], closed: [] };
  const r = runner(root, solution(log));
  await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  log.opened.length = 0;
  const job = await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.deepEqual(log.opened, ['fake-ef-3']);
  const res = job.result as EFakturaResult;
  assert.equal(res.skipped, 2);
  assert.equal(res.saved, 1);
  assert.ok(job.events.some((e) => e.message === 'eFaktura: 3 found, 1 to save'));
});

test('efaktura: a saved invoice whose bank status changed gets the new status (inbox and filed with NOT-PAID - ), documents untouched', async () => {
  const root = setup();
  const filed = path.join(root, 'invoices/firma/2026/NOT-PAID - 2026-12-20 - 899 kr - Fake Hotell AS');
  fs.mkdirSync(filed, { recursive: true });
  fs.writeFileSync(path.join(filed, 'metadata.json'), JSON.stringify({ connection: 'fakebank', eInvoiceId: 'fake-ef-2', status: 'UNPAID', subject: 'firma', subjectBy: 'rule', source: { kind: 'pdf' } }));
  fs.writeFileSync(path.join(filed, 'faktura.pdf'), '%PDF-1 filed');
  const log: Log = { opened: [], closed: [] };
  let list = LIST;
  const r = runner(root, solution(log, { eFakturas: async () => list }));
  await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  log.opened.length = 0;
  // The bank now says fake-ef-1 (inbox) and fake-ef-2 (filed) are processed; fake-ef-3 (none) is saved again anyway.
  list = LIST.map((e) => e.eInvoiceId === 'fake-ef-3' ? e : { ...e, status: 'Processed' });
  const job = await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  const res = job.result as EFakturaResult;
  assert.equal(job.state, 'done');
  assert.deepEqual(log.opened, ['fake-ef-3']);
  assert.deepEqual({ skipped: res.skipped, saved: res.saved, statusUpdated: res.statusUpdated }, { skipped: 2, saved: 1, statusUpdated: 2 });
  const inboxMeta = JSON.parse(fs.readFileSync(path.join(root, META('fake-ef-1')), 'utf8'));
  assert.deepEqual([inboxMeta.status, inboxMeta.statusAt, inboxMeta.source.kind], ['Processed', '2026-12-07T12:00:00.000Z', 'pdf']);
  assert.equal(fs.readFileSync(path.join(root, 'invoices/inbox/fakebank/fake-ef-1/faktura.pdf'), 'utf8'), '%PDF-1 one');
  const filedMeta = JSON.parse(fs.readFileSync(path.join(filed, 'metadata.json'), 'utf8'));
  assert.deepEqual([filedMeta.status, filedMeta.subject, filedMeta.subjectBy], ['Processed', 'firma', 'rule']);
  assert.equal(fs.readFileSync(path.join(filed, 'faktura.pdf'), 'utf8'), '%PDF-1 filed');
  assert.ok(job.events.some((e) => e.message === 'Fake Strøm AS: status updated'));
  const summary = auditLines(root).filter((l) => l.action === 'efaktura' && l.outcome === 'summary');
  assert.equal((summary.at(-1)!.details as { statusUpdated: number }).statusUpdated, 2);
  // Unchanged on the next run.
  const again = await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.equal((again.result as EFakturaResult).statusUpdated, 0);
});

test('efaktura: filed invoices (by PHP) are skipped too; one gone from the list is left as it is', async () => {
  const root = setup();
  const filed = path.join(root, 'invoices/firma/2026/NOT-PAID - 2026-12-20 - 1 234,50 kr - Fake Strøm AS');
  fs.mkdirSync(filed, { recursive: true });
  const before = JSON.stringify({ connection: 'fakebank', eInvoiceId: 'fake-ef-1', status: 'UNPAID', source: { kind: 'pdf' } });
  fs.writeFileSync(path.join(filed, 'metadata.json'), before);
  const log: Log = { opened: [], closed: [] };
  let list = LIST;
  const r = runner(root, solution(log, { eFakturas: async () => list }));
  await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.deepEqual(log.opened, ['fake-ef-2', 'fake-ef-3']);
  // Listed: its listing went into banks.fakebank, the rest kept.
  const listed = fs.readFileSync(path.join(filed, 'metadata.json'), 'utf8');
  assert.deepEqual({ ...JSON.parse(listed), banks: undefined }, { ...JSON.parse(before), banks: undefined });
  assert.equal(JSON.parse(listed).banks.fakebank.status, 'UNPAID');
  // Gone from the bank's unpaid list (paid elsewhere?): nothing written.
  list = LIST.slice(1);
  const job = await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.equal(job.state, 'done');
  assert.equal((job.result as EFakturaResult).statusUpdated, 0);
  assert.equal(fs.readFileSync(path.join(filed, 'metadata.json'), 'utf8'), listed);
});

test('efaktura: bank B lists an id saved by bank A -> skipped, nothing opened, banks.B written', async () => {
  const root = setup();
  saveToInbox(root, 'fakebank', invoiceMeta('fakebank', LIST[0], CAPTURES['fake-ef-1'], new Date('2026-12-06T12:00:00Z')), CAPTURES['fake-ef-1'].files);
  const log: Log = { opened: [], closed: [] };
  const r = runner(root, solution(log, { eFakturas: async () => [{ ...LIST[0], status: 'NEW' }] }), undefined, { connections: ['fakebank', 'b'] });
  const job = await finished(r, r.submit('b', 'efaktura', {}).id);
  assert.equal(job.state, 'done');
  assert.deepEqual(log.opened, []);
  const res = job.result as EFakturaResult;
  assert.equal(res.skipped, 1);
  assert.equal(res.saved, 0);
  assert.equal(res.statusUpdated, 1);
  const progress = job.events.filter((e) => e.type === 'progress');
  assert.equal((progress.at(-1)!.data as { counts: { savedBefore: number } }).counts.savedBefore, 1);
  assert.ok(job.events.some((e) => e.message === 'Fake Strøm AS: bank data updated'));
  const meta = JSON.parse(fs.readFileSync(path.join(root, META('fake-ef-1')), 'utf8'));
  assert.equal(meta.connection, 'fakebank');
  assert.equal(meta.status, 'UNPAID', 'the top level stays the first bank\'s');
  assert.equal(meta.banks.b.status, 'NEW');
  assert.equal(meta.banks.b.seenAt, '2026-12-07T12:00:00.000Z');
  assert.equal(meta.banks.fakebank.seenAt, '2026-12-06T12:00:00.000Z');
  assert.equal(fs.existsSync(path.join(root, 'invoices/inbox/b')), false);
  assert.equal(fs.readFileSync(path.join(root, 'invoices/inbox/fakebank/fake-ef-1/faktura.pdf'), 'utf8'), '%PDF-1 one');
  // Listed again unchanged: nothing written.
  const again = await finished(r, r.submit('b', 'efaktura', {}).id);
  assert.equal((again.result as EFakturaResult).statusUpdated, 0);
});

test('efaktura: one failing invoice does not stop the rest; its tab is still closed; a bad id is never opened', async () => {
  const root = setup();
  const log: Log = { opened: [], closed: [] };
  const sol = solution(log, { eFakturas: async () => [ef('../../etc', 'Fake Bad AS'), ...LIST] });
  const r = runner(root, sol, async (t) => {
    const id = (t.page as unknown as { id: string }).id;
    if (id === 'fake-ef-1') throw new Error('The hotel page did not load.');
    return CAPTURES[id];
  });
  const job = await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.equal(job.state, 'done');
  assert.deepEqual(log.opened, ['fake-ef-1', 'fake-ef-2', 'fake-ef-3']);
  assert.deepEqual(log.closed, log.opened);
  const res = job.result as EFakturaResult;
  assert.equal(res.failed, 2);
  assert.equal(res.saved, 2);
  assert.deepEqual(res.invoices[0], { eInvoiceId: '../../etc', sender: 'Fake Bad AS', outcome: 'failed', error: 'Bad eInvoice id from the bank.' });
  assert.ok(job.events.some((e) => e.message === 'Fake Strøm AS: failed: The hotel page did not load. (2 of 4)'));
  assert.equal(fs.existsSync(path.join(root, META('fake-ef-1'))), false);
});

test('efaktura: "Not logged in." fails the job; needs the eFaktura feature', async () => {
  const root = setup();
  const log: Log = { opened: [], closed: [] };
  const r = runner(root, solution(log, { eFakturas: async () => { throw new Error('Not logged in.'); } }));
  const job = await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.equal(job.state, 'failed');
  assert.equal(r.connectionStatus('fakebank').state, 'logged-out');
  const r2 = runner(root, solution(log, {}, ['transactions']));
  assert.equal((await finished(r2, r2.submit('fakebank', 'efaktura', {}).id)).events.at(-1)!.message, 'Not supported by fakebank.');
});

test('efaktura: an invoice the inbox already has with a document is never overwritten', async () => {
  const root = setup();
  saveToInbox(root, 'fakebank', invoiceMeta('fakebank', LIST[0], { kind: 'pdf', host: 'fakebank.test' }, new Date()), [{ ext: 'pdf', data: Buffer.from('%PDF-1 original') }]);
  const log: Log = { opened: [], closed: [] };
  const r = runner(root, solution(log));
  await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.equal(fs.readFileSync(path.join(root, 'invoices/inbox/fakebank/fake-ef-1/faktura.pdf'), 'utf8'), '%PDF-1 original');
});

test('sync: the eFaktura step runs after the transactions when the feature is there', async () => {
  const root = setup();
  const log: Log = { opened: [], closed: [] };
  const order: string[] = [];
  const sol = solution(log, {
    transactions: async () => { order.push('transactions'); return []; },
    eFakturas: async () => { order.push('eFakturas'); return LIST; },
  });
  const r = runner(root, sol);
  const j = await finished(r, r.submit('fakebank', 'sync', {}).id);
  assert.equal(j.state, 'done');
  assert.equal(order.at(-1), 'eFakturas');
  assert.ok(order.indexOf('eFakturas') > order.lastIndexOf('transactions'));
  const res = j.result as SyncResult;
  assert.equal(res.accounts.length, 1);
  assert.equal(res.efaktura?.saved !== undefined, true);
});

test('sync: a failing eFaktura step does not fail the sync; without the feature there is no step', async () => {
  const root = setup();
  const log: Log = { opened: [], closed: [] };
  const r = runner(root, solution(log, { eFakturas: async () => { throw new Error('The bank answered 500 for eFaktura.'); } }));
  const j = await finished(r, r.submit('fakebank', 'sync', {}).id);
  assert.equal(j.state, 'done');
  assert.deepEqual((j.result as SyncResult).efaktura, { error: 'The bank answered 500 for eFaktura.' });
  assert.ok(j.events.some((e) => e.message === 'eFaktura failed: The bank answered 500 for eFaktura.'));
  const r2 = runner(root, solution(log, { eFakturas: async () => { throw new Error('should not run'); } }, ['transactions']));
  const j2 = await finished(r2, r2.submit('fakebank', 'sync', {}).id);
  assert.equal(j2.state, 'done');
  assert.equal((j2.result as SyncResult).efaktura, undefined);
});

test('efaktura: a capture that never ends times out; its tab is closed and the next invoices are saved', async () => {
  const root = setup();
  const log: Log = { opened: [], closed: [] };
  const swept: string[] = [];
  const r = runner(root, solution(log), async (t) => {
    const id = (t.page as unknown as { id: string }).id;
    if (id === 'fake-ef-1') return await new Promise<Captured>(() => {});
    return CAPTURES[id];
  }, { invoiceTimeoutMs: 50, afterInvoice: (c: string) => swept.push(c) });
  const job = await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.equal(job.state, 'done');
  assert.deepEqual(log.closed, ['fake-ef-1', 'fake-ef-2', 'fake-ef-3']);
  assert.deepEqual(swept, ['fakebank', 'fakebank', 'fakebank']);
  const res = job.result as EFakturaResult;
  assert.deepEqual(res.invoices[0], { eInvoiceId: 'fake-ef-1', sender: 'Fake Strøm AS', outcome: 'failed', error: 'Timed out saving the invoice.' });
  assert.equal(res.saved, 2);
  assert.ok(job.events.some((e) => e.message === 'Fake Strøm AS: failed: Timed out saving the invoice. (1 of 3)'));
});

test('efaktura: an open that never ends times out; a tab that opens after the limit is closed', async () => {
  const root = setup();
  const log: Log = { opened: [], closed: [] };
  let release: () => void = () => {};
  const sol = solution(log);
  const open = sol.openEFaktura!;
  sol.openEFaktura = async (id: string) => {
    if (id === 'fake-ef-1') await new Promise<void>((res) => { release = res; });
    return await open(id);
  };
  const r = runner(root, sol, undefined, { invoiceTimeoutMs: 50 });
  const job = await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.equal((job.result as EFakturaResult).invoices[0].error, 'Timed out saving the invoice.');
  assert.equal((job.result as EFakturaResult).saved, 2);
  release();
  for (let i = 0; i < 100 && !log.closed.includes('fake-ef-1'); i++) await new Promise((res) => setTimeout(res, 5));
  assert.ok(log.closed.includes('fake-ef-1'));
  assert.equal(fs.existsSync(path.join(root, META('fake-ef-1'))), false);
});

test('efaktura: an inbox JSON that cannot be read is skipped and reported; the PDF stays', async () => {
  const root = setup();
  const dir = path.join(root, 'invoices/inbox/fakebank/fake-ef-1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'faktura.pdf'), '%PDF-1 original');
  fs.writeFileSync(path.join(dir, 'metadata.json'), '{"broken');
  const log: Log = { opened: [], closed: [] };
  const r = runner(root, solution(log));
  const job = await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.deepEqual(log.opened, ['fake-ef-2', 'fake-ef-3']);
  const res = job.result as EFakturaResult;
  assert.equal(res.attention, 1);
  assert.deepEqual(res.invoices[0], { eInvoiceId: 'fake-ef-1', sender: 'Fake Strøm AS', outcome: 'skipped', error: 'The saved metadata cannot be read: check it by hand.' });
  assert.ok(job.events.some((e) => e.message === 'Fake Strøm AS: skipped: The saved metadata cannot be read: check it by hand.'));
  assert.equal(fs.readFileSync(path.join(dir, 'faktura.pdf'), 'utf8'), '%PDF-1 original');
});

test('eFakturaPingDue: ping once the keepalive interval minus a whole slow invoice has passed, and after a failure', () => {
  const base = { lastPing: 0, keepaliveMs: 150_000, invoiceMs: 130_000, afterFailure: false };
  assert.equal(eFakturaPingDue({ ...base, now: 19_999 }), false);
  assert.equal(eFakturaPingDue({ ...base, now: 20_000 }), true);
  assert.equal(eFakturaPingDue({ ...base, now: 1_000, afterFailure: true }), true);
  // Worst case: the last ping at 0, an invoice starts just before 20 s and
  // takes its whole 130 s: the next ping comes at about 150 s, inside the
  // keepalive interval, far from the bank's 300 s idle logout.
  assert.ok(19_999 + base.invoiceMs <= base.keepaliveMs);
  // An invoice longer than the interval: ping before every one.
  assert.equal(eFakturaPingDue({ ...base, invoiceMs: 200_000, now: 0 }), true);
  assert.equal(eFakturaPingDue({ ...base, keepaliveMs: 240_000, now: 109_999 }), false);
  assert.equal(eFakturaPingDue({ ...base, keepaliveMs: 240_000, now: 110_000 }), true);
});

test('efaktura: keepalive right after an invoice that failed, not before the first one', async () => {
  const root = setup();
  const log: Log = { opened: [], closed: [] };
  const order: string[] = [];
  const sol = solution(log, {
    keepalive: async () => { order.push('keepalive'); return LOGGED_IN; },
    openEFaktura: async (id: string) => {
      order.push(id);
      log.opened.push(id);
      return { url: `http://x/${id}`, page: { id } as never, download: async () => null, close: async () => { log.closed.push(id); } };
    },
  }, ['eFaktura', 'transactions', 'keepalive']);
  const r = runner(root, sol, async (t) => {
    const id = (t.page as unknown as { id: string }).id;
    if (id === 'fake-ef-1') throw new Error('The hotel page did not load.');
    return CAPTURES[id];
  }, { invoiceTimeoutMs: 50 });
  const job = await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.equal(job.state, 'done');
  assert.deepEqual(order, ['fake-ef-1', 'keepalive', 'fake-ef-2', 'fake-ef-3']);
  assert.ok(r.connectionStatus('fakebank').lastKeepalive);
});

test('efaktura: with an interval no longer than a slow invoice, keepalive before every invoice', async () => {
  const root = setup();
  const log: Log = { opened: [], closed: [] };
  let pings = 0;
  const sol = solution(log, { keepalive: async () => { pings++; return LOGGED_IN; } }, ['eFaktura', 'transactions', 'keepalive']);
  const r = runner(root, sol, undefined, { keepaliveSeconds: () => 130, invoiceTimeoutMs: 120_000 });
  const job = await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.equal(job.state, 'done');
  assert.equal(pings, 3);
});

test('efaktura: a multi-document capture is saved as a folder; the capture gets a deadline inside the time limit', async () => {
  const root = setup();
  const log: Log = { opened: [], closed: [] };
  const deadlines: number[] = [];
  const started = Date.now();
  const multi: Captured = { kind: 'html-print', host: 'edok.ec.evry.com', files: [], documents: [
    { title: 'Faktura side', kind: 'html-print', data: Buffer.from('%PDF-1 main') },
    { title: 'Faktura', kind: 'pdf', data: Buffer.from('%PDF-1 f') },
  ] };
  const r = runner(root, solution(log, { eFakturas: async () => [LIST[0]] }), async (_t: HotelTab, o?: { deadline?: number }) => {
    deadlines.push(o?.deadline ?? 0);
    return multi;
  }, { invoiceTimeoutMs: 120_000 });
  const job = await finished(r, r.submit('fakebank', 'efaktura', {}).id);
  assert.equal(job.state, 'done');
  assert.deepEqual(inbox(root), ['fake-ef-1']);
  assert.deepEqual(inboxFiles(root, 'fake-ef-1'), ['01 Faktura side.pdf', '02 Faktura.pdf', 'metadata.json']);
  const meta = JSON.parse(fs.readFileSync(path.join(root, META('fake-ef-1')), 'utf8'));
  assert.deepEqual(meta.documents, [{ file: '01 Faktura side.pdf', title: 'Faktura side', kind: 'html-print' }, { file: '02 Faktura.pdf', title: 'Faktura', kind: 'pdf' }]);
  assert.equal(meta.source.host, 'edok.ec.evry.com');
  assert.equal(deadlines.length, 1);
  assert.ok(deadlines[0] > started && deadlines[0] <= Date.now() + 120_000 - 25_000, String(deadlines[0] - started));
});
