import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DOC_FILE_RE, EINVOICE_ID_RE, docFileName, filedForPayment, inboxDir, invoiceMeta, markChecked, markFailed, markPaid, markSigning, needsSaving, unresolvedPayments, isUnpaidStatus, listingChanged, recordListing, safeText, saveToInbox, savedInvoice, withFilingLock } from '../src/invoices.ts';
import type { EFaktura } from '../src/types.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'invoices-'));
const NOW = new Date('2026-12-07T10:00:00Z');
const EF: EFaktura = {
  eInvoiceId: 'fake-ef-1', sender: { name: 'Fake Strøm AS', orgNo: '999999991' }, amount: 1234.5, currency: 'NOK',
  dueDate: '2026-12-20', kid: '0000000012345', creditAccount: '1234.56.78999', status: 'UNPAID', documentType: 'INVOICE', raw: { x: 1 },
};
const pdf = Buffer.from('%PDF-1.4 fake\n%%EOF\n');
const INBOX = 'invoices/inbox/fakebank/fake-ef-1';
const ls = (p: string) => fs.readdirSync(p).sort();
// A filed invoice folder as PHP makes it.
function filed(dir: string, rel: string, meta: object, files: Record<string, string | Buffer> = {}): string {
  const d = path.join(dir, 'invoices', rel);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'metadata.json'), typeof meta === 'string' ? meta : JSON.stringify(meta));
  for (const [n, v] of Object.entries(files)) fs.writeFileSync(path.join(d, n), v);
  return d;
}

test('EINVOICE_ID_RE: plain ids only', () => {
  for (const ok of ['a', 'fake-ef-1', 'A_b-9', 'x'.repeat(64)]) assert.match(ok, EINVOICE_ID_RE);
  for (const bad of ['', '../x', 'a/b', 'a.b', 'a b', 'x'.repeat(65), '..', 'ø']) assert.doesNotMatch(bad, EINVOICE_ID_RE, bad);
});

test('inboxDir: refuses bad connection ids and eInvoiceIds', () => {
  assert.equal(inboxDir('fakebank', 'fake-ef-1'), INBOX);
  assert.throws(() => inboxDir('../x', 'fake-ef-1'), /Bad connection/);
  assert.throws(() => inboxDir('fakebank', '../../etc'), /Bad eInvoice id/);
});

test('invoiceMeta: the metadata shape', () => {
  assert.deepEqual(invoiceMeta('fakebank', EF, { kind: 'pdf', host: 'fakebank.test' }, NOW), {
    connection: 'fakebank', eInvoiceId: 'fake-ef-1', sender: { name: 'Fake Strøm AS', orgNo: '999999991' }, amount: 1234.5, currency: 'NOK',
    dueDate: '2026-12-20', kid: '0000000012345', creditAccount: '1234.56.78999', status: 'UNPAID', documentType: 'INVOICE',
    source: { host: 'fakebank.test', kind: 'pdf' }, savedAt: '2026-12-07T10:00:00.000Z', subject: null, subjectBy: null,
    banks: { fakebank: {
      seenAt: '2026-12-07T10:00:00.000Z', status: 'UNPAID', sender: { name: 'Fake Strøm AS', orgNo: '999999991' }, amount: 1234.5, currency: 'NOK',
      dueDate: '2026-12-20', kid: '0000000012345', creditAccount: '1234.56.78999', documentType: 'INVOICE',
    } },
  });
  const none = invoiceMeta('fakebank', EF, { kind: 'none', host: 'x.test', note: 'No handler for this site.' }, NOW);
  assert.deepEqual(none.source, { host: 'x.test', kind: 'none', note: 'No handler for this site.' });
});

test('saveToInbox writes the folder inbox/<c>/<id>/ with faktura.pdf + metadata.json; then it counts as saved', () => {
  const dir = tmp();
  assert.equal(needsSaving(dir, 'fakebank', 'fake-ef-1'), true);
  const written = saveToInbox(dir, 'fakebank', invoiceMeta('fakebank', EF, { kind: 'pdf', host: 'fakebank.test' }, NOW), [{ ext: 'pdf', data: pdf }]);
  assert.deepEqual(written, [`${INBOX}/faktura.pdf`, `${INBOX}/metadata.json`]);
  assert.deepEqual(fs.readFileSync(path.join(dir, written[0])), pdf);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, written[1]), 'utf8')).source.kind, 'pdf');
  assert.deepEqual(savedInvoice(dir, 'fake-ef-1'), { where: 'inbox', kind: 'pdf', connection: 'fakebank' });
  assert.equal(needsSaving(dir, 'fakebank', 'fake-ef-1'), false);
  assert.equal(needsSaving(dir, 'other', 'fake-ef-1'), false, 'saved by another bank counts as saved');
  assert.deepEqual(ls(path.join(dir, 'invoices/inbox/fakebank')), ['fake-ef-1'], 'no tmp folder left');
  assert.deepEqual(ls(path.join(dir, INBOX)), ['faktura.pdf', 'metadata.json']);
});

test('saveToInbox never overwrites a saved document; a "none" folder is replaced as a whole', () => {
  const dir = tmp();
  saveToInbox(dir, 'fakebank', invoiceMeta('fakebank', EF, { kind: 'none', host: 'x.test' }, NOW),
    [{ ext: 'png', data: Buffer.from('png') }, { ext: 'html', data: Buffer.from('<p>x</p>') }]);
  assert.deepEqual(ls(path.join(dir, INBOX)), ['faktura.html', 'faktura.png', 'metadata.json']);
  assert.equal(needsSaving(dir, 'fakebank', 'fake-ef-1'), true);
  saveToInbox(dir, 'fakebank', invoiceMeta('fakebank', EF, { kind: 'pdf', host: 'fakebank.test' }, NOW), [{ ext: 'pdf', data: pdf }]);
  assert.deepEqual(ls(path.join(dir, INBOX)), ['faktura.pdf', 'metadata.json']);
  assert.deepEqual(ls(path.join(dir, 'invoices/inbox/fakebank')), ['fake-ef-1']);
  assert.throws(() => saveToInbox(dir, 'fakebank', invoiceMeta('fakebank', EF, { kind: 'none', host: 'x.test' }, NOW), [{ ext: 'png', data: Buffer.from('png') }]),
    /already saved/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, INBOX, 'metadata.json'), 'utf8')).source.kind, 'pdf');
  // An html-snapshot: faktura.mhtml + faktura.png.
  const d2 = tmp();
  saveToInbox(d2, 'fakebank', invoiceMeta('fakebank', EF, { kind: 'html-snapshot', host: 'h' }, NOW),
    [{ ext: 'mhtml', data: Buffer.from('m') }, { ext: 'png', data: Buffer.from('p') }]);
  assert.deepEqual(ls(path.join(d2, INBOX)), ['faktura.mhtml', 'faktura.png', 'metadata.json']);
  assert.throws(() => saveToInbox(tmp(), 'fakebank', invoiceMeta('fakebank', EF, { kind: 'pdf', host: 'h' }, NOW), [{ ext: 'sh' as 'pdf', data: pdf }]), /Bad file type/);
});

test('filed invoices (folders with metadata.json, found by reading it) count as saved; a filed "none" does not', () => {
  const dir = tmp();
  filed(dir, 'privat/2026/2026-12-20 - 1 234,50 kr - Fake Strøm AS', { connection: 'fakebank', eInvoiceId: 'fake-ef-1', source: { kind: 'html-print' } });
  filed(dir, 'privat/2026/NOT-PAID - 2026-12-21 - 10 kr - Fake X', { connection: 'fakebank', eInvoiceId: 'fake-ef-2', source: { kind: 'none' } });
  filed(dir, 'privat/2026/2026-12-22 - 10 kr - Fake X', { connection: 'fakebank', eInvoiceId: 'ef-1', source: { kind: 'pdf' } });
  filed(dir, 'kredittkort/firma/2026/NOT-PAID - 2026-12-23 - 5 kr - Fake Bank', { connection: 'fakebank', eInvoiceId: 'fake-ef-3', source: { kind: 'pdf' } });
  assert.deepEqual(savedInvoice(dir, 'fake-ef-1'), { where: 'filed', kind: 'html-print', connection: 'fakebank' });
  assert.equal(needsSaving(dir, 'fakebank', 'fake-ef-1'), false);
  assert.equal(needsSaving(dir, 'fakebank', 'fake-ef-2'), true);
  assert.equal(needsSaving(dir, 'other', 'fake-ef-2'), false, 'a none copy is retried only by the bank that saved it');
  assert.equal(needsSaving(dir, 'other', 'fake-ef-1'), false);
  assert.equal(savedInvoice(dir, 'ef-1')?.kind, 'pdf');
  assert.deepEqual(savedInvoice(dir, 'fake-ef-3'), { where: 'filed', kind: 'pdf', connection: 'fakebank' }, 'in a category folder');
  assert.equal(savedInvoice(dir, 'nope'), null);
  assert.throws(() => saveToInbox(dir, 'fakebank', invoiceMeta('fakebank', EF, { kind: 'pdf', host: 'h' }, NOW), [{ ext: 'pdf', data: pdf }]), /already saved/);
});

test('the filed lookup reads only metadata.json: not the inbox, dot folders, old-layout files, too deep, or a corrupt one', () => {
  const dir = tmp();
  const meta = { connection: 'fakebank', eInvoiceId: 'fake-ef-1', source: { kind: 'pdf' } };
  // Old layout leftovers (a JSON per invoice) are not the new layout: ignored.
  fs.mkdirSync(path.join(dir, 'invoices/privat/2026'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'invoices/privat/2026/2026-12-20_x_fakebank_fake-ef-1.json'), JSON.stringify(meta));
  filed(dir, 'privat/2026/.hidden', meta);
  filed(dir, 'a/b/c/d/e', meta);
  filed(dir, 'privat/2026/garbage', 'garbage');
  assert.equal(savedInvoice(dir, 'fake-ef-1'), null);
  // Another connection's inbox folder is found as an inbox copy, never as a filed one.
  filed(dir, 'inbox/other/fake-ef-1', { ...meta, connection: 'other' });
  assert.deepEqual(savedInvoice(dir, 'fake-ef-1'), { where: 'inbox', kind: 'pdf', connection: 'other' });
  // An inbox entry that is not a valid connection name, or a dot entry, is not looked at.
  fs.rmSync(path.join(dir, 'invoices/inbox/other'), { recursive: true });
  filed(dir, 'inbox/Bad_Name/fake-ef-1', meta);
  filed(dir, 'inbox/.hidden/fake-ef-1', meta);
  assert.equal(savedInvoice(dir, 'fake-ef-1'), null);
});

const readJson = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'));

test('saved: an id saved by bank A counts as saved for bank B (inbox and filed)', () => {
  const dir = tmp();
  const e = { ...EF, eInvoiceId: 'fake-1' };
  saveToInbox(dir, 'a', invoiceMeta('a', e, { kind: 'pdf', host: 'fakebank.test' }, NOW), [{ ext: 'pdf', data: pdf }]);
  assert.equal(needsSaving(dir, 'b', 'fake-1'), false);
  assert.equal(savedInvoice(dir, 'fake-1')?.connection, 'a');
  // Filed by PHP (the folder moved as a whole).
  const to = path.join(dir, 'invoices/privat/2027/NOT-PAID - 2026-12-20 - 1 234,50 kr - Fake Strøm AS');
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(path.join(dir, 'invoices/inbox/a/fake-1'), to);
  assert.equal(needsSaving(dir, 'b', 'fake-1'), false);
  assert.deepEqual(savedInvoice(dir, 'fake-1'), { where: 'filed', kind: 'pdf', connection: 'a' });
  assert.throws(() => saveToInbox(dir, 'b', invoiceMeta('b', e, { kind: 'pdf', host: 'h' }, NOW), [{ ext: 'pdf', data: pdf }]), /already saved/);
});

test('saved: a none copy is retried only by the bank that saved it', () => {
  const dir = tmp();
  const id = 'fake-1';
  saveToInbox(dir, 'a', invoiceMeta('a', { ...EF, eInvoiceId: id }, { kind: 'none', host: 'x.test' }, NOW), [{ ext: 'png', data: Buffer.from('png') }]);
  assert.equal(needsSaving(dir, 'a', id), true);
  assert.equal(needsSaving(dir, 'b', id), false);
  assert.throws(() => saveToInbox(dir, 'b', invoiceMeta('b', { ...EF, eInvoiceId: id }, { kind: 'pdf', host: 'h' }, NOW), [{ ext: 'pdf', data: pdf }]), /already saved/);
  assert.equal(fs.existsSync(path.join(dir, 'invoices/inbox/b')), false, 'never two inbox folders for one id');
});

test('re-saved none copy keeps banks.b (inbox and filed none copies)', () => {
  const later = new Date('2026-12-08T10:00:00Z');
  // Inbox none copy, then bank b lists it (another amount), then a retries and gets a PDF.
  const dir = tmp();
  saveToInbox(dir, 'a', invoiceMeta('a', EF, { kind: 'none', host: 'x.test' }, NOW), [{ ext: 'png', data: Buffer.from('png') }]);
  recordListing(dir, 'b', { ...EF, amount: 99 }, NOW);
  saveToInbox(dir, 'a', invoiceMeta('a', EF, { kind: 'pdf', host: 'h' }, later), [{ ext: 'pdf', data: pdf }]);
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'invoices/inbox/a/fake-ef-1/metadata.json'), 'utf8'));
  assert.deepEqual(Object.keys(m.banks), ['a', 'b'], 'the saving bank first');
  assert.equal(m.banks.b.amount, 99);
  assert.equal(m.banks.b.seenAt, NOW.toISOString());
  assert.equal(m.banks.a.seenAt, later.toISOString(), 'the saving bank\'s entry is the fresh one');
  // Filed none copy: the new inbox copy carries the filed copy's other banks.
  const d2 = tmp();
  filed(d2, 'privat/2026/NOT-PAID - 2026-12-20 - 1 234,50 kr - Fake Strøm AS', { connection: 'a', eInvoiceId: 'fake-ef-1', source: { kind: 'none' },
    banks: { a: { seenAt: NOW.toISOString(), amount: 1 }, b: { seenAt: NOW.toISOString(), amount: 99 } } });
  saveToInbox(d2, 'a', invoiceMeta('a', EF, { kind: 'pdf', host: 'h' }, later), [{ ext: 'pdf', data: pdf }]);
  const m2 = JSON.parse(fs.readFileSync(path.join(d2, 'invoices/inbox/a/fake-ef-1/metadata.json'), 'utf8'));
  assert.deepEqual(Object.keys(m2.banks), ['a', 'b']);
  assert.equal(m2.banks.a.amount, 1234.5);
  assert.equal(m2.banks.b.amount, 99);
});

test('invoiceMeta: banks has the saving bank\'s listing', () => {
  const meta = invoiceMeta('a', EF, { kind: 'pdf', host: 'fakebank.test' }, NOW);
  assert.deepEqual(Object.keys(meta.banks), ['a']);
  assert.equal(meta.banks.a.seenAt, NOW.toISOString());
  assert.equal(meta.banks.a.amount, 1234.5);
  assert.equal(meta.banks.a.changedAt, undefined);
});

test('recordListing: another bank adds banks.<c>, top level and documents untouched', () => {
  const dir = tmp();
  saveToInbox(dir, 'a', invoiceMeta('a', EF, { kind: 'pdf', host: 'fakebank.test' }, NOW), [{ ext: 'pdf', data: pdf }]);
  const file = path.join(dir, 'invoices/inbox/a/fake-ef-1/metadata.json');
  const before = readJson(file);
  const e = { ...EF, status: 'NEW', sender: { name: 'FAKE STRØM', orgNo: '999999991' } };
  const later = new Date('2026-12-08T09:00:00Z');
  assert.equal(listingChanged(dir, 'b', e), true);
  assert.deepEqual(recordListing(dir, 'b', e, later), { written: true, statusChanged: false });
  const after = readJson(file);
  assert.equal(after.banks.b.status, 'NEW');
  assert.equal(after.banks.b.sender.name, 'FAKE STRØM');
  assert.equal(after.banks.b.seenAt, '2026-12-08T09:00:00.000Z');
  assert.equal(after.banks.b.changedAt, '2026-12-08T09:00:00.000Z');
  assert.deepEqual(after.banks.a, before.banks.a);
  assert.equal(after.status, 'UNPAID');
  assert.equal(after.statusAt, undefined);
  assert.equal(after.paidBy, undefined);
  assert.deepEqual({ ...after, banks: undefined }, { ...before, banks: undefined });
  assert.deepEqual(fs.readFileSync(path.join(dir, 'invoices/inbox/a/fake-ef-1/faktura.pdf')), pdf);
  assert.deepEqual(ls(path.join(dir, 'invoices/inbox/a/fake-ef-1')), ['faktura.pdf', 'metadata.json'], 'no tmp file left');
  // The same listing again: nothing written, seenAt kept.
  assert.equal(listingChanged(dir, 'b', e), false);
  assert.deepEqual(recordListing(dir, 'b', e, new Date('2026-12-09T09:00:00Z')), { written: false, statusChanged: false });
  assert.deepEqual(readJson(file), after);
  // A field differs: rewritten, seenAt kept, changedAt moved.
  const even = new Date('2026-12-10T09:00:00Z');
  assert.deepEqual(recordListing(dir, 'b', { ...e, amount: 99 }, even), { written: true, statusChanged: false });
  assert.deepEqual([readJson(file).banks.b.amount, readJson(file).banks.b.seenAt, readJson(file).banks.b.changedAt],
    [99, '2026-12-08T09:00:00.000Z', '2026-12-10T09:00:00.000Z']);
  // Not saved, or unreadable: nothing.
  assert.equal(listingChanged(dir, 'b', { ...e, eInvoiceId: 'nope' }), false);
  assert.deepEqual(recordListing(dir, 'b', { ...e, eInvoiceId: 'nope' }), { written: false, statusChanged: false });
});

test('recordListing: the first bank refreshes top-level status/statusAt as before', () => {
  const dir = tmp();
  saveToInbox(dir, 'a', invoiceMeta('a', EF, { kind: 'pdf', host: 'fakebank.test' }, NOW), [{ ext: 'pdf', data: pdf }]);
  const file = path.join(dir, 'invoices/inbox/a/fake-ef-1/metadata.json');
  assert.equal(listingChanged(dir, 'a', EF), false, 'the listing it was saved with');
  assert.deepEqual(recordListing(dir, 'a', EF, NOW), { written: false, statusChanged: false });
  const later = new Date('2026-12-08T09:00:00Z');
  assert.equal(listingChanged(dir, 'a', { ...EF, status: 'Processed' }), true);
  const r = recordListing(dir, 'a', { ...EF, status: 'Processed' }, later);
  assert.equal(r.statusChanged, true);
  const m = readJson(file);
  assert.equal(m.status, 'Processed');
  assert.equal(m.statusAt, '2026-12-08T09:00:00.000Z');
  assert.equal(m.paidBy, undefined);
  assert.equal(m.banks.a.status, 'Processed');
  // Another bank's status never touches the top level.
  assert.equal(recordListing(dir, 'b', { ...EF, status: 'Paid' }, later).statusChanged, false);
  assert.equal(readJson(file).status, 'Processed');
  // No status from the bank: the top level is kept.
  recordListing(dir, 'a', { ...EF, status: null }, later);
  assert.equal(readJson(file).status, 'Processed');
  assert.equal(readJson(file).banks.a.status, null);
});

test('recordListing: old metadata without banks gets banks.<c> and keeps its fields', () => {
  const dir = tmp();
  const old = { connection: 'fakebank', eInvoiceId: 'fake-ef-2', status: 'Unpaid', subject: 'firma', subjectBy: 'rule', source: { kind: 'pdf' }, savedAt: '2026-11-01T00:00:00.000Z' };
  const f = filed(dir, 'firma/2026/NOT-PAID - 2026-12-20 - 1 234,50 kr - Fake Strøm AS', old, { 'faktura.pdf': pdf });
  const e = { ...EF, eInvoiceId: 'fake-ef-2', status: 'Unpaid' };
  const later = new Date('2026-12-08T09:00:00Z');
  assert.equal(listingChanged(dir, 'fakebank', e), true);
  assert.deepEqual(recordListing(dir, 'fakebank', e, later), { written: true, statusChanged: false });
  const m = readJson(path.join(f, 'metadata.json'));
  assert.deepEqual({ ...m, banks: undefined }, { ...old, banks: undefined });
  assert.deepEqual(m.banks, { fakebank: {
    seenAt: '2026-12-08T09:00:00.000Z', changedAt: '2026-12-08T09:00:00.000Z', status: 'Unpaid', sender: { name: 'Fake Strøm AS', orgNo: '999999991' },
    amount: 1234.5, currency: 'NOK', dueDate: '2026-12-20', kid: '0000000012345', creditAccount: '1234.56.78999', documentType: 'INVOICE',
  } });
  assert.deepEqual(ls(f), ['faktura.pdf', 'metadata.json']);
});

test('recordListing under withFilingLock waits while PHP holds the lock', async () => {
  const dir = tmp();
  saveToInbox(dir, 'fakebank', invoiceMeta('fakebank', EF, { kind: 'pdf', host: 'fakebank.test' }, NOW), [{ ext: 'pdf', data: pdf }]);
  const lock = path.join(dir, 'invoices', '.filing.lock');
  const holder = spawn('flock', ['-x', lock, 'sh', '-c', 'echo held; sleep 0.6'], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise<void>((resolve) => holder.stdout.once('data', () => resolve()));
  const t0 = Date.now();
  const done = withFilingLock(dir, () => recordListing(dir, 'fakebank', { ...EF, status: 'Processed' }, NOW), 5);
  await new Promise((r) => setTimeout(r, 100));
  const status = () => JSON.parse(fs.readFileSync(path.join(dir, INBOX, 'metadata.json'), 'utf8')).status;
  assert.equal(status(), 'UNPAID', 'not written while the lock is held');
  assert.deepEqual(await done, { written: true, statusChanged: true });
  assert.ok(Date.now() - t0 >= 300);
  assert.equal(status(), 'Processed');
});

test('symlinks are not followed when looking for saved invoices', () => {
  const dir = tmp();
  const elsewhere = tmp();
  fs.mkdirSync(path.join(elsewhere, '2026', 'x'), { recursive: true });
  fs.writeFileSync(path.join(elsewhere, '2026', 'x', 'metadata.json'), JSON.stringify({ connection: 'fakebank', eInvoiceId: 'fake-ef-1', source: { kind: 'pdf' } }));
  fs.mkdirSync(path.join(dir, 'invoices'), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(dir, 'invoices', 'firma'));
  assert.equal(savedInvoice(dir, 'fake-ef-1'), null);
});

test('an inbox metadata.json that cannot be parsed counts as saved (kind corrupt): never overwritten', () => {
  const dir = tmp();
  const inbox = path.join(dir, INBOX);
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, 'faktura.pdf'), pdf);
  fs.writeFileSync(path.join(inbox, 'metadata.json'), '{"not json');
  assert.deepEqual(savedInvoice(dir, 'fake-ef-1'), { where: 'inbox', kind: 'corrupt', connection: 'fakebank' });
  assert.equal(needsSaving(dir, 'other', 'fake-ef-1'), false);
  assert.equal(needsSaving(dir, 'fakebank', 'fake-ef-1'), false);
  assert.throws(() => saveToInbox(dir, 'fakebank', invoiceMeta('fakebank', EF, { kind: 'pdf', host: 'h' }, NOW), [{ ext: 'pdf', data: Buffer.from('%PDF-new') }]), /already saved/);
  assert.deepEqual(fs.readFileSync(path.join(inbox, 'faktura.pdf')), pdf);
  fs.writeFileSync(path.join(inbox, 'metadata.json'), '[1]');
  assert.equal(savedInvoice(dir, 'fake-ef-1')?.kind, 'corrupt');
  assert.equal(listingChanged(dir, 'fakebank', { ...EF, status: 'Processed' }), false);
  assert.deepEqual(recordListing(dir, 'fakebank', { ...EF, status: 'Processed' }, NOW), { written: false, statusChanged: false });
  assert.equal(fs.readFileSync(path.join(inbox, 'metadata.json'), 'utf8'), '[1]');
});

test('withFilingLock: waits for the filing lock PHP holds (flock on invoices/.filing.lock)', async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'invoices'));
  const lock = path.join(dir, 'invoices', '.filing.lock');
  // Another holder (as PHP's flock) for 600 ms.
  const holder = spawn('flock', ['-x', lock, 'sh', '-c', 'echo held; sleep 0.6'], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise<void>((resolve) => holder.stdout.once('data', () => resolve()));
  await assert.rejects(withFilingLock(dir, () => 1, 0), /Cannot take the filing lock/);
  const t0 = Date.now();
  assert.equal(await withFilingLock(dir, () => 'ran', 5), 'ran');
  assert.ok(Date.now() - t0 >= 300, 'ran only once the other holder let go');
  // Released afterwards: taken again at once, and a throwing fn releases it too.
  await assert.rejects(withFilingLock(dir, () => { throw new Error('boom'); }, 1), /boom/);
  assert.equal(await withFilingLock(dir, () => 2, 0), 2);
});

test('safeText / docFileName: unsafe characters as -, whitespace collapsed, capped, no leading dot', () => {
  assert.equal(safeText('  Annen  informasjon / Vilkår: "bil" ', 60), 'Annen informasjon - Vilkår- -bil-');
  assert.equal(safeText('a\\b*c?d<e>f|g\u0001h\nI', 60), 'a-b-c-d-e-f-g-h I');
  assert.equal(safeText('...skjult.', 60), 'skjult');
  assert.equal([...safeText('ø'.repeat(99), 60)].length, 60);
  assert.equal(docFileName(0, 'Faktura side'), '01 Faktura side.pdf');
  assert.equal(docFileName(19, ''), '20 Dokument.pdf');
  assert.equal(docFileName(2, ' / '), '03 -.pdf');
  assert.match(docFileName(0, 'x'.repeat(99)), DOC_FILE_RE);
  assert.match(docFileName(0, 'Vilkår ÆØÅ'), DOC_FILE_RE);
  for (const bad of ['01-x.pdf', '1 x.pdf', '01 a/b.pdf', '01 .pdf', `01 ${'x'.repeat(61)}.pdf`]) assert.doesNotMatch(bad, DOC_FILE_RE, bad);
});

test('several documents: the folder holds "NN <title>.pdf" + metadata.json listing them (titles and kinds, no URLs)', () => {
  const dir = tmp();
  const docs = [
    { title: 'Faktura side', kind: 'html-print' as const, data: Buffer.from('%PDF-1 main') },
    { title: 'Forsikringsdokumenter', kind: 'pdf' as const, data: Buffer.from('%PDF-1 a') },
    { title: 'Annen informasjon / Vilkår', kind: 'html-print' as const, data: Buffer.from('%PDF-1 b') },
  ];
  // A "none" copy first: replaced, its old files gone with its folder.
  saveToInbox(dir, 'fakebank', invoiceMeta('fakebank', EF, { kind: 'none', host: 'x.test' }, NOW), [{ ext: 'png', data: Buffer.from('png') }]);
  const meta = invoiceMeta('fakebank', EF, { kind: 'html-print', host: 'edok.ec.evry.com', documents: docs }, NOW);
  assert.deepEqual(meta.documents, [
    { file: '01 Faktura side.pdf', title: 'Faktura side', kind: 'html-print' },
    { file: '02 Forsikringsdokumenter.pdf', title: 'Forsikringsdokumenter', kind: 'pdf' },
    { file: '03 Annen informasjon - Vilkår.pdf', title: 'Annen informasjon / Vilkår', kind: 'html-print' },
  ]);
  const written = saveToInbox(dir, 'fakebank', meta, [], docs);
  assert.deepEqual(written, [`${INBOX}/01 Faktura side.pdf`, `${INBOX}/02 Forsikringsdokumenter.pdf`, `${INBOX}/03 Annen informasjon - Vilkår.pdf`, `${INBOX}/metadata.json`]);
  assert.deepEqual(ls(path.join(dir, INBOX)), ['01 Faktura side.pdf', '02 Forsikringsdokumenter.pdf', '03 Annen informasjon - Vilkår.pdf', 'metadata.json']);
  assert.equal(fs.readFileSync(path.join(dir, INBOX, '02 Forsikringsdokumenter.pdf'), 'utf8'), '%PDF-1 a');
  assert.deepEqual(savedInvoice(dir, 'fake-ef-1'), { where: 'inbox', kind: 'html-print', connection: 'fakebank' });
  // A single document: faktura.pdf, no documents list.
  assert.equal(invoiceMeta('fakebank', EF, { kind: 'html-print', host: 'h', documents: docs.slice(0, 1) }, NOW).documents, undefined);
  // The list must match the documents.
  const dir2 = tmp();
  assert.throws(() => saveToInbox(dir2, 'fakebank', meta, [], docs.slice(1)), /Bad documents/);
  assert.equal(fs.existsSync(path.join(dir2, INBOX)), false);
});

test('isUnpaidStatus: Unpaid/New in any case, or no status', () => {
  for (const s of ['Unpaid', 'UNPAID', ' new ', null, undefined, '', 7]) assert.equal(isUnpaidStatus(s), true, String(s));
  for (const s of ['Processed', 'Paid', 'Deleted', 'unpaid-ish']) assert.equal(isUnpaidStatus(s), false, s);
});

// --- paying (the pay job) ----------------------------------------------------

const FILED_META = { ...invoiceMeta('fakebank', EF, { kind: 'pdf', host: 'fakebank.test' }, NOW), subject: 'privat', subjectBy: 'picked' };
const NAME = 'privat/2026/NOT-PAID - 2026-12-20 - 1 234,50 kr - Fake Strøm AS';

test('filedForPayment: the filed copy\'s metadata and whether its document is there', () => {
  const dir = tmp();
  assert.deepEqual(filedForPayment(dir, 'fake-ef-1'), { eInvoiceId: 'fake-ef-1', meta: null, hasDocument: false });
  const d = filed(dir, NAME, FILED_META, { 'faktura.pdf': pdf });
  assert.deepEqual(filedForPayment(dir, 'fake-ef-1'), { eInvoiceId: 'fake-ef-1', meta: FILED_META, hasDocument: true });
  // No document, a symlink, or a kind without a PDF.
  fs.rmSync(path.join(d, 'faktura.pdf'));
  assert.equal(filedForPayment(dir, 'fake-ef-1').hasDocument, false);
  const elsewhere = path.join(dir, 'elsewhere.pdf');
  fs.writeFileSync(elsewhere, pdf);
  fs.symlinkSync(elsewhere, path.join(d, 'faktura.pdf'));
  assert.equal(filedForPayment(dir, 'fake-ef-1').hasDocument, false);
  fs.rmSync(path.join(d, 'faktura.pdf'));
  fs.writeFileSync(path.join(d, 'metadata.json'), JSON.stringify({ ...FILED_META, source: { host: 'x', kind: 'html-snapshot' } }));
  fs.writeFileSync(path.join(d, 'faktura.pdf'), pdf);
  assert.equal(filedForPayment(dir, 'fake-ef-1').hasDocument, false);
  fs.writeFileSync(path.join(d, 'metadata.json'), JSON.stringify({ ...FILED_META, source: { host: 'x', kind: 'html-print' } }));
  assert.equal(filedForPayment(dir, 'fake-ef-1').hasDocument, true);
  // Also in the inbox: not paid from here (PHP lists it under attention).
  fs.mkdirSync(path.join(dir, INBOX), { recursive: true });
  fs.writeFileSync(path.join(dir, INBOX, 'metadata.json'), JSON.stringify(invoiceMeta('fakebank', EF, { kind: 'pdf', host: 'x' }, NOW)));
  assert.match(filedForPayment(dir, 'fake-ef-1').problem ?? '', /also in the inbox/);
  assert.throws(() => filedForPayment(dir, 'a/b'), /Bad eInvoice id/);
});

test('filedForPayment: a multi-document invoice needs every listed document', () => {
  const dir = tmp();
  const meta = { ...FILED_META, source: { host: 'fakebank.test', kind: 'html-print' }, documents: [
    { file: '01 Faktura side.pdf', title: 'Faktura side', kind: 'html-print' }, { file: '02 Vilkar.pdf', title: 'Vilkar', kind: 'pdf' }] };
  const d = filed(dir, NAME, meta, { '01 Faktura side.pdf': pdf, '02 Vilkar.pdf': pdf });
  assert.equal(filedForPayment(dir, 'fake-ef-1').hasDocument, true);
  fs.rmSync(path.join(d, '02 Vilkar.pdf'));
  assert.equal(filedForPayment(dir, 'fake-ef-1').hasDocument, false);
  fs.writeFileSync(path.join(d, '02 Vilkar.pdf'), pdf);
  fs.writeFileSync(path.join(d, 'metadata.json'), JSON.stringify({ ...meta, documents: [{ file: 'x/y.pdf', title: 'x', kind: 'pdf' }] }));
  assert.equal(filedForPayment(dir, 'fake-ef-1').hasDocument, false);
});

const MARK = { connection: 'fakebank', bundleId: 'fake-bundle-1', startedAt: '2026-12-07T09:00:00.000Z', jobId: 'job-1', fromAccount: '1234.56.78901',
  toAccount: '12345678999', amount: 1234.5, kid: '0000000012345', paymentDate: '2026-12-20' };
const metaOf = (d: string) => JSON.parse(fs.readFileSync(path.join(d, 'metadata.json'), 'utf8'));

test('filedForPayment: found by id whatever its connection; filed twice -> problem', () => {
  const dir = tmp();
  // Saved by otherbank: found all the same (the paying bank is decided by pay-from).
  const other = { ...FILED_META, connection: 'otherbank' };
  filed(dir, NAME, other, { 'faktura.pdf': pdf });
  assert.deepEqual(filedForPayment(dir, 'fake-ef-1'), { eInvoiceId: 'fake-ef-1', meta: other, hasDocument: true });
  // In another bank's inbox too: not paid from here.
  fs.mkdirSync(path.join(dir, 'invoices/inbox/thirdbank/fake-ef-1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'invoices/inbox/thirdbank/fake-ef-1/metadata.json'), JSON.stringify(invoiceMeta('thirdbank', EF, { kind: 'pdf', host: 'x' }, NOW)));
  assert.match(filedForPayment(dir, 'fake-ef-1').problem ?? '', /also in the inbox/);
  fs.rmSync(path.join(dir, 'invoices/inbox'), { recursive: true });
  // The same id filed twice (any connections, any folders): refused, never one picked.
  filed(dir, 'firma/2026/NOT-PAID - 2026-12-20 - 1 234,50 kr - Fake Strøm AS', FILED_META, { 'faktura.pdf': pdf });
  const twice = filedForPayment(dir, 'fake-ef-1');
  assert.equal(twice.problem, 'filed twice: check it by hand');
  assert.equal(twice.meta, null);
  // The marker functions refuse it as well.
  assert.equal(markSigning(dir, 'fake-ef-1', MARK), false);
});

test('unresolvedPayments: by the marker\'s connection, else the invoice\'s', () => {
  const dir = tmp();
  // Saved by a, paid from b: b's jobs read its receipt, a's never do.
  const d = filed(dir, NAME, { ...FILED_META, connection: 'a' }, { 'faktura.pdf': pdf });
  assert.equal(markSigning(dir, 'fake-ef-1', { ...MARK, connection: 'b' }), true);
  assert.deepEqual(unresolvedPayments(dir, 'b'), [{ eInvoiceId: 'fake-ef-1', marker: { state: 'signing', ...MARK, connection: 'b' } }]);
  assert.deepEqual(unresolvedPayments(dir, 'a'), []);
  // The marker functions find it by id (no connection), and it resolves.
  assert.equal(markPaid(dir, 'fake-ef-1', 'fake-bundle-1', 'COMPLETED', NOW), true);
  assert.deepEqual(unresolvedPayments(dir, 'b'), []);
  // A marker from before this change (no connection): the invoice's connection.
  const { connection: _c, ...old } = MARK;
  void _c;
  fs.writeFileSync(path.join(d, 'metadata.json'), JSON.stringify({ ...FILED_META, connection: 'a', payment: { state: 'signing', ...old } }));
  assert.deepEqual(unresolvedPayments(dir, 'a'), [{ eInvoiceId: 'fake-ef-1', marker: { state: 'signing', ...old } }]);
  assert.deepEqual(unresolvedPayments(dir, 'b'), []);
});

test('payment marker: signing before signing starts, then markPaid (completed + paidBy); in place, documents untouched; never twice', () => {
  const dir = tmp();
  const d = filed(dir, NAME, FILED_META, { 'faktura.pdf': pdf });
  // No marker: not paid by itself (only a receipt of a bundle we signed).
  assert.equal(markPaid(dir, 'fake-ef-1', 'fake-bundle-1', 'COMPLETED', NOW), false);
  assert.equal(markSigning(dir, 'fake-ef-1', MARK), true);
  assert.deepEqual(metaOf(d), { ...FILED_META, payment: { state: 'signing', ...MARK } });
  assert.deepEqual(unresolvedPayments(dir, 'fakebank'), [{ eInvoiceId: 'fake-ef-1', marker: { state: 'signing', ...MARK } }]);
  assert.deepEqual(unresolvedPayments(dir, 'otherbank'), []);
  // An unresolved marker is never replaced by a new one.
  assert.equal(markSigning(dir, 'fake-ef-1', { ...MARK, bundleId: 'fake-bundle-2' }), false);
  // Another bundle's receipt does not resolve it.
  assert.equal(markPaid(dir, 'fake-ef-1', 'fake-bundle-2', 'COMPLETED', NOW), false);
  assert.equal(markPaid(dir, 'fake-ef-1', 'fake-bundle-1', 'COMPLETED', NOW), true);
  assert.deepEqual(metaOf(d), { ...FILED_META, paidBy: 'personal-dashboard', paidAt: NOW.toISOString(),
    payment: { state: 'completed', ...MARK, status: 'COMPLETED', resolvedAt: NOW.toISOString() } });
  assert.deepEqual(ls(d), ['faktura.pdf', 'metadata.json']);
  assert.deepEqual(fs.readFileSync(path.join(d, 'faktura.pdf')), pdf);
  assert.deepEqual(unresolvedPayments(dir, 'fakebank'), []);
  assert.equal(markPaid(dir, 'fake-ef-1', 'fake-bundle-1', 'COMPLETED', NOW), false);
  assert.equal(markSigning(dir, 'fake-ef-1', MARK), false);
  assert.equal(markSigning(dir, 'fake-ef-2', MARK), false);
  // Only a filed copy (the inbox is never paid from).
  const dir2 = tmp();
  saveToInbox(dir2, 'fakebank', invoiceMeta('fakebank', EF, { kind: 'pdf', host: 'x' }, NOW), [{ ext: 'pdf', data: pdf }]);
  assert.equal(markSigning(dir2, 'fake-ef-1', MARK), false);
});

test('payment marker: markChecked stamps receiptCheckedAt on an unresolved marker of that bundle only', () => {
  const dir = tmp();
  const d = filed(dir, NAME, FILED_META, { 'faktura.pdf': pdf });
  assert.equal(markChecked(dir, 'fake-ef-1', 'fake-bundle-1', NOW), false); // no marker
  markSigning(dir, 'fake-ef-1', MARK);
  assert.equal(markChecked(dir, 'fake-ef-1', 'fake-bundle-2', NOW), false);
  assert.equal(markChecked(dir, 'fake-ef-1', 'fake-bundle-1', NOW), true);
  assert.deepEqual(metaOf(d).payment, { state: 'signing', ...MARK, receiptCheckedAt: NOW.toISOString() });
  markFailed(dir, 'fake-ef-1', 'fake-bundle-1', 'FAILED', NOW);
  assert.equal(markChecked(dir, 'fake-ef-1', 'fake-bundle-1', NOW), false); // resolved: left alone
});

test('payment marker: markFailed (explicitly not completed) makes it payable again; cleared too', () => {
  const dir = tmp();
  const d = filed(dir, NAME, FILED_META, { 'faktura.pdf': pdf });
  markSigning(dir, 'fake-ef-1', MARK);
  assert.equal(markFailed(dir, 'fake-ef-1', 'fake-bundle-2', 'FAILED', NOW), false);
  assert.equal(markFailed(dir, 'fake-ef-1', 'fake-bundle-1', 'FAILED', NOW), true);
  assert.deepEqual(metaOf(d).payment, { state: 'failed', ...MARK, status: 'FAILED', resolvedAt: NOW.toISOString() });
  assert.equal(metaOf(d).paidBy, undefined);
  assert.deepEqual(unresolvedPayments(dir, 'fakebank'), []);
  assert.equal(markFailed(dir, 'fake-ef-1', 'fake-bundle-1', 'FAILED', NOW), false);
  assert.equal(markSigning(dir, 'fake-ef-1', { ...MARK, bundleId: 'fake-bundle-3' }), true);
  // Cleared by hand (the PHP side, Task 3): resolved.
  fs.writeFileSync(path.join(d, 'metadata.json'), JSON.stringify({ ...metaOf(d), payment: { ...metaOf(d).payment, state: 'cleared', clearedAt: 'x', clearedBy: 'y' } }));
  assert.deepEqual(unresolvedPayments(dir, 'fakebank'), []);
  // A marker without a known state counts as unresolved.
  fs.writeFileSync(path.join(d, 'metadata.json'), JSON.stringify({ ...FILED_META, payment: { bundleId: 'b' } }));
  assert.equal(unresolvedPayments(dir, 'fakebank').length, 1);
});
