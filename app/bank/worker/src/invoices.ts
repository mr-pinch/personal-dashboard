// eFaktura documents under the bank data dir (never in git). Every invoice is
// a folder holding its document(s) and metadata.json:
//   invoices/inbox/<connection>/<eInvoiceId>/
//     written here by the efaktura job (into a hidden tmp folder
//     .<eInvoiceId>.tmp/ that is renamed as a whole)
//   invoices/[<folder>/]<subject>/<yyyy>/[NOT-PAID - ]<dueDate> - <amount> kr - <sender>[ (n)]/
//     filed by PHP (src/common/bank.php) from the inbox; NOT-PAID - while
//     the status is unpaid (PHP renames it when the status changes);
//     <folder> is the category folder of the sender's rule (kredittkort, say)
// Inside the folder: one document = faktura.<ext> (pdf; an html-snapshot
// faktura.mhtml + faktura.png; kind none faktura.png + faktura.html);
// several (multiDoc) = "01 <title>.pdf", "02 <title>.pdf", ... listed in the
// metadata (documents: [{file, title, kind}]).
// The connection and eInvoiceId live only in metadata.json: an invoice is
// found by reading metadata.json files (inbox/<c>/<id>/metadata.json, else a
// walk of the filed folders). No index is kept.
// The bank's eFaktura list is its UNPAID list (each bank's eFakturas()
// keeps only unpaid entries, isUnpaidStatus). An invoice gone from it is
// left as it is: only our own payment (paidBy "personal-dashboard", markPaid)
// makes it paid; then PHP drops NOT-PAID - and pull.sh may move it to the
// laptop (never fetched again: it is not in the unpaid list).
// Saving runs under PHP's filing lock (invoices/.filing.lock, see
// withFilingLock), so PHP never files an inbox copy while its files are
// being replaced.
// An invoice counts as saved when either has its metadata, by ANY
// connection (the same eInvoice id is listed by every bank that has the
// eFaktura agreement): the inbox folder is inbox/<the bank that saved it>/,
// never a second one. A saved kind "none" (no document, only a screenshot)
// is saved again, but only by the bank that saved it.
// An inbox metadata.json that cannot be parsed counts as saved (kind
// "corrupt": the job skips it and reports it), so a saved PDF is never
// overwritten. (A filed one that cannot be read cannot be told apart: PHP
// lists it under attention.)
// A saved document is never overwritten.
//
// Metadata JSON (PHP reads it; keep in step):
//   {connection, eInvoiceId, sender{name, orgNo}, amount, currency, dueDate,
//    kid, creditAccount, status, documentType,
//    source{host, kind: pdf|html-print|html-snapshot|none, note?},
//    savedAt, subject: null, subjectBy: null, statusAt?, paidBy?, paidAt?, payment?,
//    documents?: [{file, title, kind: pdf|html-print}],
//    banks: {<c>: BankListing}}
//   The top-level fields are the saving ("first") bank's. status is the
//   bank's own word, kept as it is; statusAt is set when the efaktura job of
//   the first bank finds a new status (recordListing). banks: each bank's
//   own listing of the invoice (BankListing; the saving bank's written at
//   save, the others' by recordListing when they list it; older metadata may
//   lack it, PHP then takes the first bank's from the top level). paidBy:
//   "personal-dashboard" once our own payment paid it (markPaid, with paidAt;
//   payment = the payment marker, see PaymentMarker below);
//   the bank's status word alone never makes an invoice paid.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { CapturedDoc, CapturedFile, SourceKind } from './efaktura-sites.ts';
import type { EFaktura } from './types.ts';

export const EINVOICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CONNECTION_RE = /^[a-z0-9][a-z0-9-]*$/;
const EXTS = ['pdf', 'png', 'html', 'mhtml'] as const;
type Ext = typeof EXTS[number];
export const META_FILE = 'metadata.json';
// The single document's name: faktura.<ext>.
export const DOC_STEM = 'faktura';

export type InvoiceMeta = {
  connection: string;
  eInvoiceId: string;
  sender: { name: string; orgNo: string | null };
  amount: number | null;
  currency: string;
  dueDate: string | null;
  kid: string | null;
  creditAccount: string | null;
  status: string | null;
  documentType: string | null;
  source: { host: string; kind: SourceKind; note?: string };
  savedAt: string;
  subject: null;
  subjectBy: null;
  statusAt?: string;
  documents?: InvoiceDocument[];
  banks: Record<string, BankListing>;
};
// One bank's listing of an invoice (metadata banks.<c>): seenAt = the first
// time this bank listed it, changedAt = the last time its listing changed.
export type BankListing = {
  seenAt: string;
  changedAt?: string;
  status: string | null;
  sender: { name: string; orgNo: string | null };
  amount: number | null;
  currency: string;
  dueDate: string | null;
  kid: string | null;
  creditAccount: string | null;
  documentType: string | null;
};

export function bankListing(e: EFaktura, now: Date): BankListing {
  return {
    seenAt: now.toISOString(),
    status: e.status,
    sender: { name: e.sender.name, orgNo: e.sender.orgNo },
    amount: e.amount,
    currency: e.currency,
    dueDate: e.dueDate,
    kid: e.kid,
    creditAccount: e.creditAccount,
    documentType: e.documentType,
  };
}
export type InvoiceDocument = { file: string; title: string; kind: CapturedDoc['kind'] };

// Text fit for a file name (PHP's bankEfakturaSafeText does the same): the
// whitespace (newlines too) collapsed to one space, the characters file
// systems refuse (/ \ : * ? " < > | and other control characters) as '-', trimmed, at most max characters, no leading
// dot, no trailing dot or space.
export function safeText(text: string, max: number): string {
  const t = [...String(text ?? '').replace(/\s+/g, ' ').replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '-').trim()];
  return t.slice(0, max).join('').replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
}

// "NN <title>.pdf" of a multi-document invoice (PHP checks the same shape:
// BANK_EFAKTURA_DOC_FILE_RE).
export const DOC_FILE_RE = /^\d{2} [^\u0000-\u001f\u007f/\\:*?"<>|]{1,60}\.pdf$/u;
export function docFileName(i: number, title: string): string {
  const t = safeText(title, 60);
  return `${String(i + 1).padStart(2, '0')} ${t === '' ? 'Dokument' : t}.pdf`;
}

// The inbox folder of an invoice, relative to the data dir.
export function inboxDir(connection: string, eInvoiceId: string): string {
  if (!CONNECTION_RE.test(connection)) throw new Error('Bad connection id.');
  if (!EINVOICE_ID_RE.test(eInvoiceId)) throw new Error('Bad eInvoice id from the bank.');
  return path.posix.join('invoices', 'inbox', connection, eInvoiceId);
}

export function invoiceMeta(connection: string, e: EFaktura, source: { kind: SourceKind; host: string; note?: string; documents?: CapturedDoc[] }, now = new Date()): InvoiceMeta {
  const docs = Array.isArray(source.documents) && source.documents.length > 1 ? source.documents : null;
  return {
    connection,
    eInvoiceId: e.eInvoiceId,
    sender: { name: e.sender.name, orgNo: e.sender.orgNo },
    amount: e.amount,
    currency: e.currency,
    dueDate: e.dueDate,
    kid: e.kid,
    creditAccount: e.creditAccount,
    status: e.status,
    documentType: e.documentType,
    source: { host: source.host, kind: source.kind, ...(source.note !== undefined ? { note: source.note } : {}) },
    savedAt: now.toISOString(),
    subject: null,
    subjectBy: null,
    ...(docs ? { documents: docs.map((d, i) => ({ file: docFileName(i, d.title), title: d.title, kind: d.kind })) } : {}),
    banks: { [connection]: bankListing(e, now) },
  };
}

const isDir = (p: string): boolean => {
  try {
    return fs.lstatSync(p).isDirectory(); // never through a symlink
  } catch {
    return false;
  }
};

const exists = (p: string): boolean => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

type Meta = { connection?: unknown; eInvoiceId?: unknown; source?: { kind?: unknown }; status?: unknown; banks?: unknown };
// The metadata, null when there is no such regular file, 'corrupt' when
// there is one that is not a JSON object.
function readMeta(file: string): Meta | 'corrupt' | null {
  try {
    if (!fs.lstatSync(file).isFile()) return null;
  } catch {
    return null;
  }
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Meta : 'corrupt';
  } catch {
    return 'corrupt';
  }
}

// kind 'corrupt': a metadata file that cannot be read. It counts as saved
// (never overwritten, never saved again) and needs a look by hand.
export const CORRUPT = 'corrupt';
type Saved = { where: 'inbox' | 'filed'; kind: string; connection: string; file: string; meta: Meta | null };

// Where an invoice is saved by any connection (inbox first, then filed),
// with its kind and the connection that saved it (the inbox folder's
// <c>; filed: metadata connection); null when it is in neither.
export function savedInvoice(dataDir: string, eInvoiceId: string): { where: 'inbox' | 'filed'; kind: string; connection: string } | null {
  const s = findSaved(dataDir, eInvoiceId);
  return s === null ? null : { where: s.where, kind: s.kind, connection: s.connection };
}

// The filed folders hold metadata.json at [<folder>/]<subject>/<yyyy>/<NAME>/:
// depth 3 or 4 below invoices/ (deeper is never looked at).
const MAX_DEPTH = 4;

// The metadata.json files of the filed copies of an id (any connection),
// at most max of them: a walk of invoices/ (not inbox/, no dot entries,
// no symlinks), each metadata.json read, stopping once max are found. A
// folder with a metadata.json is not gone into further.
function findFiled(root: string, eInvoiceId: string, max = 1, depth = 0, out: { file: string; meta: Meta }[] = []): { file: string; meta: Meta }[] {
  let names: string[];
  try {
    names = fs.readdirSync(root).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    if (out.length >= max) break;
    if (name.startsWith('.') || (depth === 0 && name === 'inbox')) continue;
    const dir = path.join(root, name);
    if (!isDir(dir)) continue;
    const file = path.join(dir, META_FILE);
    const m = depth >= 2 ? readMeta(file) : null;
    if (m !== null) {
      if (m !== 'corrupt' && m.eInvoiceId === eInvoiceId) out.push({ file, meta: m });
      continue;
    }
    if (depth + 1 < MAX_DEPTH) findFiled(dir, eInvoiceId, max, depth + 1, out);
  }
  return out;
}

// The one filed copy of an id (any connection) for paying it: 'twice' when
// there are two or more (never one of them picked), null when none.
function filedCopy(dataDir: string, eInvoiceId: string): { file: string; meta: Meta } | 'twice' | null {
  if (!EINVOICE_ID_RE.test(eInvoiceId)) throw new Error('Bad eInvoice id from the bank.');
  const root = path.join(dataDir, 'invoices');
  const found = isDir(root) ? findFiled(root, eInvoiceId, 2) : [];
  return found.length > 1 ? 'twice' : found[0] ?? null;
}

// savedInvoice() plus the metadata file's path and its content (null when
// corrupt). The inbox: each inbox/<c>/ (real dirs, valid connection names,
// sorted) for <c>/<id>/metadata.json; then the filed copies by id.
function findSaved(dataDir: string, eInvoiceId: string): Saved | null {
  if (!EINVOICE_ID_RE.test(eInvoiceId)) throw new Error('Bad eInvoice id from the bank.');
  const inboxRoot = path.join(dataDir, 'invoices', 'inbox');
  let conns: string[] = [];
  try {
    conns = isDir(inboxRoot) ? fs.readdirSync(inboxRoot).sort() : [];
  } catch {
    conns = [];
  }
  for (const c of conns) {
    if (!CONNECTION_RE.test(c) || !isDir(path.join(inboxRoot, c)) || !isDir(path.join(inboxRoot, c, eInvoiceId))) continue;
    const file = path.join(inboxRoot, c, eInvoiceId, META_FILE);
    const inbox = readMeta(file);
    if (inbox === 'corrupt') return { where: 'inbox', kind: CORRUPT, connection: c, file, meta: null };
    if (inbox) return { where: 'inbox', kind: String(inbox.source?.kind ?? 'none'), connection: c, file, meta: inbox };
  }
  const root = path.join(dataDir, 'invoices');
  if (!isDir(root)) return null;
  const f = findFiled(root, eInvoiceId)[0] ?? null;
  return f === null ? null : { where: 'filed', kind: String(f.meta.source?.kind ?? 'none'), connection: String(f.meta.connection ?? ''), file: f.file, meta: f.meta };
}

// True when the invoice is saved nowhere (by no connection), or saved as
// kind "none" by this same connection (only the bank that saved a none
// copy saves it again, so an id never gets two inbox folders).
export function needsSaving(dataDir: string, connection: string, eInvoiceId: string): boolean {
  const s = savedInvoice(dataDir, eInvoiceId);
  return s === null || (s.kind === 'none' && s.connection === connection);
}

// Through a hidden tmp file .<name>.tmp beside it (PHP reads only
// metadata.json and the listed documents of a folder).
function atomicWrite(file: string, data: Buffer | string): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp`);
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

// Writes the invoice's folder inbox/<connection>/<id>/: the documents
// (faktura.<ext>, or the listed "NN <title>.pdf" of meta.documents), then
// metadata.json, all into a hidden tmp folder .<id>.tmp/ that is renamed
// to <id>/ as a whole. The job calls it under withFilingLock().
// Refuses (throws) when the invoice is already saved with a document.
// A "none" copy in the inbox is replaced as a whole folder. Re-saving a
// "none" copy (inbox or filed) keeps the other banks' entries of its
// metadata banks (decision 2 / R2); this bank's entry is meta's own.
// Returns the paths written, relative to the data dir.
export function saveToInbox(dataDir: string, connection: string, meta: InvoiceMeta, files: CapturedFile[], docs: CapturedDoc[] = []): string[] {
  const id = meta.eInvoiceId;
  const folderRel = inboxDir(connection, id);
  if (!needsSaving(dataDir, connection, id)) throw new Error('This eFaktura is already saved.');
  const before = findSaved(dataDir, id)?.meta?.banks;
  if (typeof before === 'object' && before !== null && !Array.isArray(before)) {
    const others = Object.fromEntries(Object.entries(before).filter(([c]) => c !== connection && CONNECTION_RE.test(c)));
    meta = { ...meta, banks: { ...meta.banks, ...others } as InvoiceMeta['banks'] };
  }
  const listed = meta.documents ?? [];
  if (listed.length !== 0 && (listed.length !== docs.length || files.length !== 0)) throw new Error('Bad documents.');
  const parent = path.join(dataDir, path.posix.dirname(folderRel));
  fs.mkdirSync(parent, { recursive: true });
  const folder = path.join(dataDir, folderRel);
  const tmpDir = path.join(parent, `.${id}.tmp`);
  const oldDir = path.join(parent, `.${id}.old`);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(oldDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir);
  const written: string[] = [];
  const put = (name: string, data: Buffer | string): void => {
    fs.writeFileSync(path.join(tmpDir, name), data);
    written.push(path.posix.join(folderRel, name));
  };
  try {
    for (const [i, d] of listed.entries()) {
      if (!DOC_FILE_RE.test(d.file) || listed.findIndex((x) => x.file === d.file) !== i) throw new Error('Bad document name.');
      put(d.file, docs[i].data);
    }
    for (const [i, f] of files.entries()) {
      if (!EXTS.includes(f.ext as Ext) || files.findIndex((x) => x.ext === f.ext) !== i) throw new Error('Bad file type.');
      put(`${DOC_STEM}.${f.ext}`, f.data);
    }
    put(META_FILE, JSON.stringify(meta, null, 1) + '\n');
    // A "none" copy there before: set aside, dropped once the new one is in.
    if (exists(folder)) fs.renameSync(folder, oldDir);
    fs.renameSync(tmpDir, folder);
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
  fs.rmSync(oldDir, { recursive: true, force: true });
  return written;
}

// A bank listed an invoice that is already saved (by it or another bank):
// its listing goes into the metadata's banks.<connection> when that entry
// is missing or any field differs (seenAt kept, changedAt set), and, only
// for the bank that saved it (meta.connection), a new bank status into the
// top-level status + statusAt (the bank gave one). In place (tmp + rename),
// every other field and the documents untouched; never paidBy. PHP renames
// a filed copy when it lists them. Call under withFilingLock() (PHP may be
// moving the folders). Nothing is written when the invoice is not saved or
// its metadata cannot be read.
// listingChanged(): whether recordListing() would write (a cheap check
// before taking the lock).
type ListingPlan = { file: string; meta: Meta; banks: Record<string, unknown>; listing: BankListing | null; status: string | null };
const LISTING_FIELDS = ['status', 'sender', 'amount', 'currency', 'dueDate', 'kid', 'creditAccount', 'documentType'] as const;
const sameListing = (old: unknown, now: BankListing): boolean => {
  if (typeof old !== 'object' || old === null || Array.isArray(old)) return false;
  const o = old as Record<string, unknown>;
  const pick = (x: Record<string, unknown>) => JSON.stringify(LISTING_FIELDS.map((k) => k === 'sender'
    ? [(x.sender as { name?: unknown } | null)?.name ?? null, (x.sender as { orgNo?: unknown } | null)?.orgNo ?? null]
    : x[k] ?? null));
  return pick(o) === pick(now as unknown as Record<string, unknown>);
};

function planListing(dataDir: string, connection: string, e: EFaktura, now: Date): ListingPlan | null {
  if (!CONNECTION_RE.test(connection)) throw new Error('Bad connection id.');
  const s = findSaved(dataDir, e.eInvoiceId);
  if (s === null || s.meta === null) return null;
  const banks = typeof s.meta.banks === 'object' && s.meta.banks !== null && !Array.isArray(s.meta.banks) ? s.meta.banks as Record<string, unknown> : {};
  const old = banks[connection];
  const fresh = bankListing(e, now);
  let listing: BankListing | null = null;
  if (!sameListing(old, fresh)) {
    const seenAt = typeof (old as { seenAt?: unknown } | undefined)?.seenAt === 'string' ? (old as { seenAt: string }).seenAt : fresh.seenAt;
    listing = { ...fresh, seenAt, changedAt: now.toISOString() };
  }
  const status = connection === s.meta.connection && typeof e.status === 'string' && e.status !== '' && s.meta.status !== e.status ? e.status : null;
  return listing === null && status === null ? null : { file: s.file, meta: s.meta, banks, listing, status };
}

export function listingChanged(dataDir: string, connection: string, e: EFaktura): boolean {
  return planListing(dataDir, connection, e, new Date()) !== null;
}

export function recordListing(dataDir: string, connection: string, e: EFaktura, now = new Date()): { written: boolean; statusChanged: boolean } {
  const p = planListing(dataDir, connection, e, now);
  if (p === null) return { written: false, statusChanged: false };
  const meta: Record<string, unknown> = { ...p.meta };
  if (p.status !== null) {
    meta.status = p.status;
    meta.statusAt = now.toISOString();
  }
  if (p.listing !== null) meta.banks = { ...p.banks, [connection]: p.listing };
  atomicWrite(p.file, JSON.stringify(meta, null, 1) + '\n');
  return { written: p.listing !== null, statusChanged: p.status !== null };
}

// --- paying (the pay job, jobs.ts #pay) ----------------------------------------

// A real (not symlinked) regular file.
const isFile = (p: string): boolean => {
  try {
    return fs.lstatSync(p).isFile();
  } catch {
    return false;
  }
};

// The filed copy of an id for the pay job, whatever connection saved it
// (the paying bank is decided by the pay-from account): its metadata (null:
// no filed copy; the inbox is never paid from), whether its document is
// there (kind pdf / html-print with faktura.pdf; a multi-document invoice:
// every listed "NN <title>.pdf"; real files only), and a problem when it is
// filed twice (never one of them picked) or is also in any bank's inbox
// (PHP lists both under attention). Call under withFilingLock(). Shape =
// payments.ts PayCandidate.
export function filedForPayment(dataDir: string, eInvoiceId: string): { eInvoiceId: string; meta: Record<string, unknown> | null; hasDocument: boolean; problem?: string } {
  const f = filedCopy(dataDir, eInvoiceId);
  if (f === 'twice') return { eInvoiceId, meta: null, hasDocument: false, problem: 'filed twice: check it by hand' };
  if (f === null) return { eInvoiceId, meta: null, hasDocument: false };
  const meta = f.meta as Record<string, unknown>;
  const dir = path.dirname(f.file);
  const docs = meta.documents;
  let hasDocument: boolean;
  if (meta.kind === 'manual') {
    // A manual invoice: its one document, as the form stored it.
    hasDocument = MANUAL_DOC_EXTS.some((ext) => isFile(path.join(dir, `${DOC_STEM}.${ext}`)));
  } else if (docs !== undefined) {
    hasDocument = Array.isArray(docs) && docs.length > 0 && docs.every((d) => typeof d?.file === 'string' && DOC_FILE_RE.test(d.file) && isFile(path.join(dir, d.file)));
  } else {
    hasDocument = ['pdf', 'html-print'].includes(String(f.meta.source?.kind)) && isFile(path.join(dir, `${DOC_STEM}.pdf`));
  }
  const out: { eInvoiceId: string; meta: Record<string, unknown>; hasDocument: boolean; problem?: string } = { eInvoiceId, meta, hasDocument };
  if (inInbox(dataDir, eInvoiceId)) out.problem = 'also in the inbox: check it by hand';
  return out;
}

// True when any bank's inbox (inbox/<c>/, real dirs with a valid connection
// name) has <id>/metadata.json.
function inInbox(dataDir: string, eInvoiceId: string): boolean {
  const inboxRoot = path.join(dataDir, 'invoices', 'inbox');
  let conns: string[] = [];
  try {
    conns = isDir(inboxRoot) ? fs.readdirSync(inboxRoot) : [];
  } catch {
    conns = [];
  }
  return conns.some((c) => CONNECTION_RE.test(c) && isDir(path.join(inboxRoot, c)) && exists(path.join(inboxRoot, c, eInvoiceId, META_FILE)));
}

export const PAID_BY = 'personal-dashboard';
// The document of a manual invoice (PHP's form): faktura.<ext>.
export const MANUAL_DOC_EXTS = ['pdf', 'jpg', 'png'];

// The payment marker in a filed invoice's metadata.json (`payment`), so a
// payment whose outcome is not known is never started again by mistake:
//   {state: "signing", connection, bundleId, startedAt, jobId, fromAccount,
//    toAccount, amount, kid, paymentDate}  written just before signing starts (after
//    the owner's approval, before the accept box is ticked); connection =
//    the bank that pays it (may differ from the invoice's connection, the
//    bank that saved it). The result is
//    unknown: the pay job refuses the invoice (buildBatch) until it is
//    resolved. Each efaktura / pay job start of the paying bank reads the
//    bundle's receipt once (read-only) to resolve it.
//   state "completed" (+ status, resolvedAt): the receipt said COMPLETED;
//    paidBy "personal-dashboard" and paidAt are set with it (markPaid). Also set
//    by PHP payment-paid when the owner saw in the bank that it was paid
//    (+ resolvedBy "owner", resolvedByDevice, markedPaidFrom).
//   state "failed" (+ status, resolvedAt): the receipt said explicitly not
//    completed (FAILED, WAITING_FOR_SIGNING, ...): payable again.
//   state "cleared" (+ clearedAt, clearedBy): the owner checked the bank and
//    cleared an unknown one by hand (PHP, Task 3): payable again.
// Any other state, or a marker without a state, counts as unknown.
export type PaymentMarker = {
  state: 'signing' | 'completed' | 'failed' | 'cleared';
  connection: string; // the paying bank (markers from before: missing, the invoice's connection)
  bundleId: string; startedAt: string; jobId: string;
  fromAccount: string; toAccount: string; amount: number; kid: string | null; paymentDate: string;
  message?: string; // a manual payment's message (no KID), only then
  bankPaymentId?: string; // the bank's own id of the registered payment (Flekkefjord), written before any approving call
  status?: string | null; resolvedAt?: string; clearedAt?: string; clearedBy?: string;
  receiptCheckedAt?: string; // the last receipt read that left it unknown (markChecked)
  payerConfirmed?: boolean; // false: paid at the bank, the paying account not confirmed (ReceiptItem)
  origin?: 'mcp'; // started over MCP (no approval in the app): counts toward the daily MCP total
};
export const RESOLVED_STATES = ['failed', 'cleared'];

// The filed copy of an id for a marker write; null when there is none or
// more than one (never one of them picked).
function filedRecord(dataDir: string, eInvoiceId: string): { file: string; meta: Record<string, unknown> } | null {
  const f = filedCopy(dataDir, eInvoiceId);
  return f === null || f === 'twice' ? null : { file: f.file, meta: f.meta as Record<string, unknown> };
}
const writeMeta = (file: string, meta: Record<string, unknown>): void => atomicWrite(file, JSON.stringify(meta, null, 1) + '\n');
const isPaid = (m: Record<string, unknown>): boolean => m.paidBy !== undefined && m.paidBy !== null;
const markerOf = (m: Record<string, unknown>): Partial<PaymentMarker> | null =>
  (typeof m.payment === 'object' && m.payment !== null && !Array.isArray(m.payment) ? m.payment as Partial<PaymentMarker> : null);

// Before signing: the "signing" marker (marker.connection = the paying
// bank). Call under withFilingLock(). False (nothing written) when there is
// no filed copy (or two), it is paid, it already has an unresolved marker,
// or (expect) its payment fields are no longer the ones the batch was built from.
// The fields a payment is built from (payments.ts buildBatch / buildManualBatch): the
// pay job snapshots them when it builds the batch (paidFields) and markSigning refuses an
// invoice whose fields changed since (an edit of a manual invoice while its job ran).
export const PAY_FIELDS = ['kind', 'subject', 'payFromAccount', 'currency', 'amount', 'dueDate', 'kid', 'message', 'creditAccount'] as const;
export function paidFields(meta: Record<string, unknown> | null | undefined): Record<string, unknown> {
  return Object.fromEntries(PAY_FIELDS.map((k) => [k, meta?.[k] ?? null]));
}

// expect: paidFields() of the metadata the batch was built from; any difference -> false.
export function markSigning(dataDir: string, eInvoiceId: string, marker: Omit<PaymentMarker, 'state'>, expect?: Record<string, unknown>): boolean {
  const f = filedRecord(dataDir, eInvoiceId);
  if (f === null || isPaid(f.meta)) return false;
  if (expect !== undefined && JSON.stringify(paidFields(f.meta)) !== JSON.stringify(paidFields(expect))) return false;
  const old = markerOf(f.meta);
  if (old !== null && !RESOLVED_STATES.includes(String(old.state))) return false;
  writeMeta(f.file, { ...f.meta, payment: { state: 'signing', ...marker } });
  return true;
}

// The receipt said COMPLETED for this bundle: paidBy "personal-dashboard",
// paidAt, and the marker state "completed" (bundleId, status, paymentDate,
// fromAccount kept), in place (tmp + rename), documents untouched; PHP
// then drops "NOT-PAID - " when it lists them. Call under
// withFilingLock(). False (nothing written) when there is no filed copy, it
// is already paid, or its marker belongs to another bundle.
// extra: more marker fields (payerConfirmed: false).
export function markPaid(dataDir: string, eInvoiceId: string, bundleId: string, status: string, now = new Date(), extra: Record<string, unknown> = {}): boolean {
  const f = filedRecord(dataDir, eInvoiceId);
  if (f === null || isPaid(f.meta)) return false;
  const old = markerOf(f.meta);
  if (old === null || old.bundleId !== bundleId) return false;
  writeMeta(f.file, { ...f.meta, paidBy: PAID_BY, paidAt: now.toISOString(),
    payment: { ...old, state: 'completed', status, resolvedAt: now.toISOString(), ...extra } });
  return true;
}

// The receipt said explicitly not completed: the marker state "failed"
// (payable again). Only an unresolved marker of this bundle.
export function markFailed(dataDir: string, eInvoiceId: string, bundleId: string, status: string, now = new Date()): boolean {
  const f = filedRecord(dataDir, eInvoiceId);
  if (f === null || isPaid(f.meta)) return false;
  const old = markerOf(f.meta);
  if (old === null || old.bundleId !== bundleId || old.state !== 'signing') return false;
  writeMeta(f.file, { ...f.meta, payment: { ...old, state: 'failed', status, resolvedAt: now.toISOString() } });
  return true;
}

// A receipt read of this bundle was attempted (read or not) and left the
// payment unknown: receiptCheckedAt on its unresolved marker. PHP's release
// (payment-clear) needs one made after the job ended, so a signing that may
// still have completed in the tab is looked for first. Call under the lock.
export function markChecked(dataDir: string, eInvoiceId: string, bundleId: string, now = new Date()): boolean {
  const f = filedRecord(dataDir, eInvoiceId);
  if (f === null || isPaid(f.meta)) return false;
  const old = markerOf(f.meta);
  if (old === null || old.bundleId !== bundleId || ['completed', ...RESOLVED_STATES].includes(String(old.state))) return false;
  writeMeta(f.file, { ...f.meta, payment: { ...old, receiptCheckedAt: now.toISOString() } });
  return true;
}

// Every filed invoice with an unresolved marker (state not
// completed/failed/cleared, not paid) paid from this connection: the
// marker's connection, else (markers from before) the invoice's. For the
// receipt check at job start: only the paying bank reads its receipt.
export function unresolvedPayments(dataDir: string, connection: string): { eInvoiceId: string; marker: Partial<PaymentMarker> }[] {
  const out: { eInvoiceId: string; marker: Partial<PaymentMarker> }[] = [];
  const walk = (dir: string, depth: number): void => {
    let names: string[];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith('.') || (depth === 0 && name === 'inbox')) continue;
      const sub = path.join(dir, name);
      if (!isDir(sub)) continue;
      const m = depth >= 2 ? readMeta(path.join(sub, META_FILE)) : null;
      if (m !== null) {
        if (m === 'corrupt' || typeof m.eInvoiceId !== 'string') continue;
        const meta = m as Record<string, unknown>;
        const mk = markerOf(meta);
        const payer = mk?.connection ?? m.connection;
        if (mk !== null && payer === connection && !isPaid(meta) && !['completed', ...RESOLVED_STATES].includes(String(mk.state))) out.push({ eInvoiceId: m.eInvoiceId, marker: mk });
        continue;
      }
      if (depth + 1 < MAX_DEPTH) walk(sub, depth + 1);
    }
  };
  walk(path.join(dataDir, 'invoices'), 0);
  return out;
}

// The NOK (in øre) of payments started over MCP (marker origin 'mcp') paid
// from this connection whose marker started in the 24 hours before now and is
// not resolved as not paid (failed / cleared): paid and unknown ones count.
// The daily MCP total (maxMcpDailyNok) is checked against it before a batch.
export function mcpSpentOre(dataDir: string, connection: string, now: Date): number {
  let sum = 0;
  const since = now.getTime() - 24 * 3600_000;
  const walk = (dir: string, depth: number): void => {
    let names: string[];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith('.') || (depth === 0 && name === 'inbox')) continue;
      const sub = path.join(dir, name);
      if (!isDir(sub)) continue;
      const m = depth >= 2 ? readMeta(path.join(sub, META_FILE)) : null;
      if (m !== null) {
        if (m === 'corrupt') continue;
        const mk = markerOf(m as Record<string, unknown>);
        const at = typeof mk?.startedAt === 'string' ? Date.parse(mk.startedAt) : NaN;
        if (mk !== null && mk.origin === 'mcp' && mk.connection === connection && !RESOLVED_STATES.includes(String(mk.state))
          && Number.isFinite(at) && at > since && typeof mk.amount === 'number' && Number.isFinite(mk.amount)) {
          sum += Math.round(mk.amount * 100);
        }
        continue;
      }
      if (depth + 1 < MAX_DEPTH) walk(sub, depth + 1);
    }
  };
  walk(path.join(dataDir, 'invoices'), 0);
  return sum;
}

// The bank's eFaktura list is its unpaid list: an entry whose status says
// something else (Processed, Paid, ...) is not in it. A missing status is
// kept (taken as unpaid). Each bank's eFakturas() filters with this.
export function isUnpaidStatus(status: unknown): boolean {
  return typeof status !== 'string' || status.trim() === '' || ['unpaid', 'new'].includes(status.trim().toLowerCase());
}

// How long saving waits for PHP's filing lock.
export const LOCK_WAIT_S = 10;

// Runs fn under PHP's filing lock: flock(2) on invoices/.filing.lock, the
// lock bankEfakturaLocked() in bank.php takes (the data dir is shared).
// Without it PHP could file an inbox "none" copy between our document and
// our JSON, taking the new PDF along with the old metadata. Node has no
// flock, so a flock(1) child holds the lock: it prints "locked" once it has
// it and keeps it until its stdin closes (also when the worker dies).
// Throws when the lock cannot be had within waitS seconds.
export async function withFilingLock<T>(dataDir: string, fn: () => T, waitS = LOCK_WAIT_S): Promise<T> {
  const dir = path.join(dataDir, 'invoices');
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn('flock', ['-x', '-w', String(waitS), path.join(dir, '.filing.lock'), 'sh', '-c', 'echo locked; read _ || true'],
    { stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });
  try {
    await new Promise<void>((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (b: Buffer) => {
        out += b.toString();
        if (out.includes('locked')) resolve();
      });
      const fail = () => reject(new Error('Cannot take the filing lock.'));
      child.once('error', fail);
      child.once('exit', fail);
    });
    return fn();
  } finally {
    child.stdin.end();
    let t: NodeJS.Timeout | undefined;
    await Promise.race([exited, new Promise<void>((resolve) => { t = setTimeout(resolve, 5_000); })]);
    clearTimeout(t);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}
