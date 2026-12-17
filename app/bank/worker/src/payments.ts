// Pure rules of the pay job (jobs.ts #pay): which filed eFakturas may be
// paid together (buildBatch), the payment date, reading the bank's signing
// text (parseSigningText) and comparing it with what we expect to pay
// (compareSigning), and tying the receipt to the payments (matchReceipt).
//
// THIS DECIDES WHAT GETS SIGNED. compareSigning() is strict: values are
// normalised only in the ways listed here (account numbers to their 11
// digits, Norwegian amount texts to øre, DD.MM.YYYY / YYYY-MM-DD dates to
// ISO, KID to digits); anything that does not parse is a mismatch, and
// every expected payment must match exactly one block of the text and
// every block one payment. Never "close enough".
import type { ConfigAccount, Connection } from './config.ts';
import type { PaymentItem, ReceiptItem, SigningLine } from './types.ts';

export const MAX_BATCH = 20;
export const DEFAULT_MAX_PAYMENT_NOK = 50_000;
export const DEFAULT_MAX_BATCH_NOK = 100_000;
// A pay job started over MCP (origin 'mcp'): each payment and the batch sum (config maxMcpPaymentNok).
export const DEFAULT_MAX_MCP_PAYMENT_NOK = 10_000;
// Payments started over MCP per connection in any 24 hours (config maxMcpDailyNok; paid and unknown count).
export const DEFAULT_MAX_MCP_DAILY_NOK = 20_000;
export type PaymentLimits = { maxPaymentNok: number; maxBatchNok: number };

// --- values ------------------------------------------------------------------

// A NOK amount (number) in whole øre; null when it is not a finite number
// of whole øre (1.005).
export function toOre(amount: unknown): number | null {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return null;
  const ore = Math.round(amount * 100);
  return Math.abs(amount * 100 - ore) < 1e-6 ? ore : null;
}

// Norwegian amount text -> øre: "1 234,56", "1.234,56", "1234,56 kr",
// "kr 1 234,56", "99,00 NOK", "899"; thousands split by spaces (also NBSP,
// thin spaces) or dots in groups of three, one or two decimals after a
// comma. Another currency, a sign, a decimal dot or anything else: null.
export function parseNokText(text: unknown): number | null {
  if (typeof text !== 'string') return null;
  let t = text.replace(/[    ]/g, ' ').trim();
  const m = /^(?:(?:kr|nok)\s*)?([0-9][0-9 .,]*?)\s*(?:kr|nok)?$/i.exec(t);
  if (!m) return null;
  t = m[1];
  const n = /^(\d{1,3}(?:( |\.)\d{3})(?:\2\d{3})*|\d+)(?:,(\d{1,2}))?$/.exec(t);
  if (!n) return null;
  const whole = Number(n[1].replace(/[ .]/g, ''));
  const dec = n[3] === undefined ? 0 : Number(n[3].padEnd(2, '0'));
  const ore = whole * 100 + dec;
  return Number.isSafeInteger(ore) ? ore : null;
}

// A Norwegian account number (11 digits, maybe split by dots or spaces) ->
// its digits; anything else null.
export function accountDigits(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!/^[0-9. ]+$/.test(t)) return null;
  const d = t.replace(/[. ]/g, '');
  return /^\d{11}$/.test(d) ? d : null;
}

// DD.MM.YYYY or YYYY-MM-DD -> YYYY-MM-DD, real dates only; else null.
export function parseDateText(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  let m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(t);
  const iso = m ? `${m[3]}-${m[2]}-${m[1]}` : (/^\d{4}-\d{2}-\d{2}$/.test(t) ? t : null);
  if (iso === null) return null;
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)!;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === iso ? iso : null;
}

// A KID: digits (spaces dropped); else null.
export function kidDigits(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const d = text.replace(/\s+/g, '');
  return /^\d{1,25}$/.test(d) ? d : null;
}

// A Norwegian account number whose mod 11 check digit is right (the
// manual invoice form checks it, so a typo cannot pay a stranger).
export function accountCheckOk(text: unknown): boolean {
  const d = accountDigits(text);
  if (d === null) return false;
  const w = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const r = w.reduce((s, x, i) => s + x * Number(d[i]), 0) % 11;
  const check = r === 0 ? 0 : 11 - r;
  return check !== 10 && check === Number(d[10]);
}

// A KID of 2-25 digits (exactly, no spaces) whose last digit is a mod 10
// (Luhn) or mod 11 check digit: either is accepted, as banks do.
export function kidCheckOk(text: unknown): boolean {
  if (typeof text !== 'string' || !/^\d{2,25}$/.test(text)) return false;
  const body = text.slice(0, -1);
  const last = Number(text.slice(-1));
  let luhn = 0;
  let m11 = 0;
  for (let i = body.length - 1, k = 0; i >= 0; i--, k++) {
    let x = Number(body[i]);
    m11 += x * (2 + (k % 6));
    if (k % 2 === 0) { x *= 2; if (x > 9) x -= 9; }
    luhn += x;
  }
  const c10 = (10 - (luhn % 10)) % 10;
  const r = m11 % 11;
  const c11 = r === 0 ? 0 : 11 - r;
  return last === c10 || (c11 !== 10 && last === c11);
}

// A manual payment's message as the bank compares it: whitespace runs
// collapsed, trimmed; null when empty or not a string.
export function messageText(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const t = text.replace(/\s+/g, ' ').trim();
  return t === '' ? null : t;
}
// A message the form accepts (PHP the same): 1-140 characters, no control characters.
export const MAX_MESSAGE = 140;
export function messageOk(text: unknown): boolean {
  const t = messageText(text);
  return t !== null && [...t].length <= MAX_MESSAGE && !/[\u0000-\u001f\u007f]/.test(String(text));
}

// The date in Oslo (the bank's day), YYYY-MM-DD.
export function osloToday(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// The payment date: the due date; today when due today or overdue. No
// weekend or holiday logic: the bank moves those itself.
export function paymentDate(dueDate: string, today: string): string {
  return dueDate >= today ? dueDate : today;
}

// Øre as Norwegian text for messages: "1 234,50", "50 000" (",00" dropped,
// like PHP's bankEfakturaAmountText).
export function oreText(ore: number): string {
  const whole = Math.floor(ore / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const dec = ore % 100;
  return dec === 0 ? whole : `${whole},${String(dec).padStart(2, '0')}`;
}

// --- the batch ---------------------------------------------------------------

// How an error names a pay-from account: its config name, else the end of
// its number (never the whole number).
export function payAccountLabel(a: { name?: string; number: string }): string {
  if (a.name !== undefined && a.name !== '') return a.name;
  const tail = a.number.replace(/[^0-9A-Za-z]/g, '').slice(-4);
  return `the account ending ${tail === '' ? '?' : tail}`;
}

// A configured account with the connection (bank) it is in.
export type PayAccount = ConfigAccount & { connection: string };

// Every connection's accounts that can pay (configured with a subject, not
// ignored), in config order (connections, then accounts). Accounts the bank
// lists without a subject in the config never pay.
export function allPayAccounts(connections: Connection[]): PayAccount[] {
  return connections.flatMap((c) => c.accounts.filter((a) => a.subject !== undefined && a.ignore !== true).map((a) => ({ ...a, connection: c.id })));
}

// The account that pays a subject's eFakturas, across all banks (PHP
// bankEfakturaPayFrom, same order and texts): the candidates are the
// accounts with that subject, config order. (a) chosen (metadata
// payFromAccount {connection, number}, set by the owner; null/undefined =
// none) -> that account while it is still a candidate, else a problem,
// never another account; (b) exactly one candidate with paysEfaktura -> it,
// two or more -> a problem; (c) none flagged -> the first candidate; no
// candidate -> a problem.
export function payFromAccount(accounts: PayAccount[], subject: unknown, chosen?: unknown): { account: PayAccount | null; problem: string | null } {
  const candidates = accounts.filter((a) => a.subject === subject);
  if (chosen !== undefined && chosen !== null) {
    const c = typeof chosen === 'object' && !Array.isArray(chosen) ? chosen as { connection?: unknown; number?: unknown } : {};
    const hit = candidates.find((a) => typeof c.connection === 'string' && typeof c.number === 'string' && a.connection === c.connection && a.number === c.number);
    return hit ? { account: hit, problem: null } : { account: null, problem: `The chosen account is no longer set up for ${String(subject)}: choose again` };
  }
  const flagged = candidates.filter((a) => a.paysEfaktura === true);
  if (flagged.length === 1) return { account: flagged[0], problem: null };
  if (flagged.length > 1) return { account: null, problem: `${flagged.length} accounts pay ${String(subject)} eFakturas (paysEfaktura): fix the bank config` };
  if (candidates.length > 0) return { account: candidates[0], problem: null };
  return { account: null, problem: `No account for ${String(subject)} in any bank` };
}

// The fields the banks' listings of one invoice must agree on (metadata
// banks.<c>, invoices.ts BankListing), each normalised: amount in øre,
// kid and creditAccount as digits (dots and spaces dropped). A value that
// does not normalise (a missing one, text for an amount, letters in a KID)
// is compared as it is, so it never equals a real value. Status, sender
// and document type may differ between banks: not compared.
const MISMATCH_FIELDS = ['amount', 'currency', 'dueDate', 'kid', 'creditAccount'] as const;
function listingValue(field: typeof MISMATCH_FIELDS[number], v: unknown): string {
  if (v === undefined || v === '') v = null;
  if (field === 'amount') {
    const ore = toOre(v);
    if (ore !== null) return `ore:${ore}`;
  }
  if ((field === 'kid' || field === 'creditAccount') && typeof v === 'string' && /^[0-9. ]+$/.test(v.trim())) {
    return `digits:${v.replace(/[. ]/g, '')}`;
  }
  return `raw:${JSON.stringify(v)}`;
}

// The compared fields on which the banks that listed this invoice
// (metadata banks) disagree, in MISMATCH_FIELDS order. The first bank's
// entry (banks[meta.connection]) is made from the top-level fields when it
// is missing (an invoice saved before banks existed, later listed by
// another bank), the same as PHP. [] when that leaves fewer than two
// banks. An entry that is not an object counts as all values missing.
export function listingMismatch(meta: Record<string, unknown>): string[] {
  const raw = meta.banks;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
  const banks: Record<string, unknown> = { ...raw as Record<string, unknown> };
  if (typeof meta.connection === 'string' && !Object.hasOwn(banks, meta.connection)) {
    banks[meta.connection] = Object.fromEntries(MISMATCH_FIELDS.map((f) => [f, meta[f]]));
  }
  const entries = Object.values(banks)
    .map((e) => (typeof e === 'object' && e !== null && !Array.isArray(e) ? e as Record<string, unknown> : {}));
  if (entries.length < 2) return [];
  return MISMATCH_FIELDS.filter((f) => new Set(entries.map((e) => listingValue(f, e[f]))).size > 1);
}

// One invoice asked for: its filed metadata.json (null: none found), and
// whether its document is there. problem: why it cannot be used (found
// in the inbox too, say).
export type PayCandidate = { eInvoiceId: string; meta: Record<string, unknown> | null; hasDocument: boolean; problem?: string };
export type Batch = { items: PaymentItem[]; dueDates: string[]; sumOre: number; errors: string[] };

// A payment marker that is not resolved (invoices.ts PaymentMarker): the
// outcome of an earlier signing is unknown, so it must not be paid again.
const RESOLVED = ['failed', 'cleared'];
export function unresolvedMarker(meta: Record<string, unknown>): { startedAt: string | null } | null {
  const mk = meta.payment;
  if (mk === undefined || mk === null) return null;
  const o = typeof mk === 'object' && !Array.isArray(mk) ? mk as { state?: unknown; startedAt?: unknown } : {};
  if (RESOLVED.includes(String(o.state))) return null;
  return { startedAt: typeof o.startedAt === 'string' ? o.startedAt : null };
}

// The batch rules: 1-20 invoices, none twice; each filed (has a subject),
// not paid by us, no unresolved payment marker, a saved document, the
// banks agree on it (listingMismatch), an account to pay from
// (payFromAccount over all banks' accounts, with the owner's choice
// metadata payFromAccount) that is in this job's connection and has 11
// digits, NOK, amount > 0 in whole øre and at most maxPaymentNok, a due
// date, a KID, an 11-digit account to pay to; the sum at most maxBatchNok.
// Any error refuses the whole batch (items empty).
export function buildBatch(ids: string[], found: PayCandidate[], accounts: PayAccount[], connection: string, limits: PaymentLimits, today: string): Batch {
  const errors: string[] = [];
  const fail = (): Batch => ({ items: [], dueDates: [], sumOre: 0, errors });
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_BATCH) {
    errors.push(`A payment batch is 1 to ${MAX_BATCH} invoices`);
    return fail();
  }
  const items: PaymentItem[] = [];
  const dueDates: string[] = [];
  let sum = 0;
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) {
      errors.push(`${id}: asked for twice`);
      continue;
    }
    seen.add(id);
    const c = found.find((x) => x.eInvoiceId === id);
    const bad = (why: string) => errors.push(`${id}: ${why}`);
    if (c?.problem !== undefined) { bad(c.problem); continue; }
    const m = c?.meta;
    if (!c || !m || m.eInvoiceId !== id) { bad('no filed invoice'); continue; }
    if (m.kind === 'manual') { bad('a manual invoice: pay it as a manual payment'); continue; }
    if (typeof m.subject !== 'string' || m.subject === '') { bad('not filed (no subject yet)'); continue; }
    if (m.paidBy !== undefined && m.paidBy !== null) { bad('already paid'); continue; }
    const open = unresolvedMarker(m);
    if (open !== null) {
      bad(`A payment of this invoice was started ${open.startedAt ?? '(time unknown)'} and its result is unknown: check the bank (outgoing payments) before paying again`);
      continue;
    }
    if (!c.hasDocument) { bad('no saved document'); continue; }
    const differ = listingMismatch(m);
    if (differ.length > 0) { bad(`The banks disagree on ${differ.join(', ')}: check the invoice in each bank`); continue; }
    const pick = payFromAccount(accounts, m.subject, m.payFromAccount);
    const from = pick.account;
    if (from === null) { bad(pick.problem ?? `No account for ${m.subject} in any bank`); continue; }
    if (from.connection !== connection) { bad(`pays from ${from.connection}, not ${connection}`); continue; }
    if (accountDigits(from.number) === null) { bad(`bad account to pay from (${payAccountLabel(from)} in the config)`); continue; }
    if (m.currency !== 'NOK') { bad('not in NOK'); continue; }
    const ore = toOre(m.amount);
    if (ore === null || ore <= 0) { bad('bad amount'); continue; }
    if (ore > limits.maxPaymentNok * 100) { bad(`${oreText(ore)} kr is over the limit of ${oreText(limits.maxPaymentNok * 100)} kr per payment`); continue; }
    const due = parseDateText(m.dueDate);
    if (due === null || due !== m.dueDate) { bad('no due date'); continue; }
    if (m.kid === null || m.kid === undefined || m.kid === '') { bad('no KID'); continue; }
    if (typeof m.kid !== 'string' || kidDigits(m.kid) !== m.kid) { bad('bad KID'); continue; }
    const to = accountDigits(m.creditAccount);
    if (to === null) { bad('bad account to pay to'); continue; }
    const sender = typeof (m.sender as { name?: unknown } | null)?.name === 'string' ? (m.sender as { name: string }).name : '';
    items.push({
      eInvoiceId: id, fromAccount: from.number, amount: ore / 100, currency: 'NOK', toAccount: to, kid: m.kid,
      paymentDate: paymentDate(due, today), sender: sender.trim() === '' ? 'Unknown sender' : sender.trim(),
    });
    dueDates.push(due);
    sum += ore;
  }
  if (errors.length === 0 && sum > limits.maxBatchNok * 100) {
    errors.push(`The sum ${oreText(sum)} kr is over the limit of ${oreText(limits.maxBatchNok * 100)} kr per batch`);
  }
  return errors.length > 0 ? fail() : { items, dueDates, sumOre: sum, errors };
}

// The batch rules of a manual payment (job payManual): as buildBatch, but
// only manual invoices (metadata kind "manual"), no banks-disagree rule (no
// bank listed it), and the reference checked as the form does: exactly one
// of a KID (2-25 digits, a mod 10 or mod 11 check digit) or a message
// (messageOk; only when the bank can pay with one: opts.message), and the
// account to pay to with a right mod 11 check digit. The item's message is
// messageText() of it. A manual invoice saved with "No document" (metadata
// noDocument: true; e.g. an account transfer) needs none.
export function buildManualBatch(ids: string[], found: PayCandidate[], accounts: PayAccount[], connection: string, limits: PaymentLimits, today: string, opts: { message: boolean }): Batch {
  const errors: string[] = [];
  const fail = (): Batch => ({ items: [], dueDates: [], sumOre: 0, errors });
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_BATCH) {
    errors.push(`A payment batch is 1 to ${MAX_BATCH} invoices`);
    return fail();
  }
  const items: PaymentItem[] = [];
  const dueDates: string[] = [];
  let sum = 0;
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) {
      errors.push(`${id}: asked for twice`);
      continue;
    }
    seen.add(id);
    const c = found.find((x) => x.eInvoiceId === id);
    const bad = (why: string) => errors.push(`${id}: ${why}`);
    if (c?.problem !== undefined) { bad(c.problem); continue; }
    const m = c?.meta;
    if (!c || !m || m.eInvoiceId !== id) { bad('no filed invoice'); continue; }
    if (m.kind !== 'manual') { bad('not a manual invoice: pay it with the eFaktura payment'); continue; }
    if (typeof m.subject !== 'string' || m.subject === '') { bad('not filed (no subject yet)'); continue; }
    if (m.paidBy !== undefined && m.paidBy !== null) { bad('already paid'); continue; }
    const open = unresolvedMarker(m);
    if (open !== null) {
      bad(`A payment of this invoice was started ${open.startedAt ?? '(time unknown)'} and its result is unknown: check the bank (outgoing payments) before paying again`);
      continue;
    }
    // No document is fine when it was saved so on purpose (noDocument).
    if (!c.hasDocument && m.noDocument !== true) { bad('no saved document'); continue; }
    const pick = payFromAccount(accounts, m.subject, m.payFromAccount);
    const from = pick.account;
    if (from === null) { bad(pick.problem ?? `No account for ${m.subject} in any bank`); continue; }
    if (from.connection !== connection) { bad(`pays from ${from.connection}, not ${connection}`); continue; }
    if (accountDigits(from.number) === null) { bad(`bad account to pay from (${payAccountLabel(from)} in the config)`); continue; }
    if (m.currency !== 'NOK') { bad('not in NOK'); continue; }
    const ore = toOre(m.amount);
    if (ore === null || ore <= 0) { bad('bad amount'); continue; }
    if (ore > limits.maxPaymentNok * 100) { bad(`${oreText(ore)} kr is over the limit of ${oreText(limits.maxPaymentNok * 100)} kr per payment`); continue; }
    const due = parseDateText(m.dueDate);
    if (due === null || due !== m.dueDate) { bad('no due date'); continue; }
    const hasKid = m.kid !== null && m.kid !== undefined && m.kid !== '';
    const hasMsg = m.message !== null && m.message !== undefined && m.message !== '';
    if (!hasKid && !hasMsg) { bad('no KID or message'); continue; }
    if (hasKid && hasMsg) { bad('both a KID and a message'); continue; }
    if (hasKid && !kidCheckOk(m.kid)) { bad('bad KID'); continue; }
    if (hasMsg && !messageOk(m.message)) { bad('bad message'); continue; }
    if (hasMsg && !opts.message) { bad(`${connection} cannot pay manual invoices with a message yet`); continue; }
    const to = accountDigits(m.creditAccount);
    if (to === null || !accountCheckOk(to)) { bad('bad account to pay to'); continue; }
    const sender = typeof (m.sender as { name?: unknown } | null)?.name === 'string' ? (m.sender as { name: string }).name : '';
    const head = { eInvoiceId: id, fromAccount: from.number, amount: ore / 100, currency: 'NOK', toAccount: to, kid: hasKid ? m.kid as string : null };
    const tail = { paymentDate: paymentDate(due, today), sender: sender.trim() === '' ? 'Unknown sender' : sender.trim() };
    items.push(hasMsg ? { ...head, message: messageText(m.message)!, ...tail } : { ...head, ...tail });
    dueDates.push(due);
    sum += ore;
  }
  if (errors.length === 0 && sum > limits.maxBatchNok * 100) {
    errors.push(`The sum ${oreText(sum)} kr is over the limit of ${oreText(limits.maxBatchNok * 100)} kr per batch`);
  }
  return errors.length > 0 ? fail() : { items, dueDates, sumOre: sum, errors };
}

// --- the signing text -----------------------------------------------------------

const LABELS: [string, keyof Omit<SigningLine, 'extra'>][] = [
  ['Fra konto', 'fromAccount'], ['Dato', 'date'], ['Beløp', 'amount'], ['Til konto', 'toAccount'],
  ['KID', 'kid'], ['Egen tekst', 'ownText'], ['Betalingstype', 'paymentType'], ['Melding', 'message'],
];
// Headings (the bank's "Godkjenne betaling" and its underline): ignored
// wherever they are; they carry no value. Anything else before the first
// block is unknown.
const HEADING = /^(Godkjenne betaling|-+)$/;

// The bank's signing text (div#signingText as text) -> one SigningLine per
// payment block. A block starts at "Fra konto:" (also right after the
// previous block's last line); within it each known label once (a repeat
// or any other line goes to the block's extra); lines before the first
// block that are not headings go to unknown.
export function parseSigningText(text: string): { lines: SigningLine[]; unknown: string[] } {
  const out: SigningLine[] = [];
  const unknown: string[] = [];
  let cur: SigningLine | null = null;
  const seen = new Set<string>();
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const l = raw.replace(/[    ]/g, ' ').trim();
    if (l === '') continue;
    const m = /^([^:]+):\s*(.*)$/.exec(l);
    const label = m ? LABELS.find(([name]) => name === m[1].trim()) : undefined;
    if (label && label[1] === 'fromAccount' && (cur === null || seen.has('fromAccount'))) {
      cur = { fromAccount: '', date: '', amount: '', toAccount: '', kid: '', ownText: '', paymentType: '', extra: [] };
      out.push(cur);
      seen.clear();
    }
    if (HEADING.test(l)) continue;
    if (cur === null) { unknown.push(l); continue; }
    if (!label || seen.has(label[1])) { cur.extra.push(l); continue; }
    seen.add(label[1]);
    cur[label[1]] = m![2].trim();
  }
  return { lines: out, unknown };
}

// kid: the payment's reference, "kid:<digits>" or (a manual payment)
// "msg:<messageText>". In the signing text a KID payment must show no
// message (Melding) and a message payment no KID.
type Norm = { from: string | null; date: string | null; ore: number | null; to: string | null; kid: string | null };
const FIELDS: [keyof Norm, string][] = [['from', 'from account'], ['date', 'date'], ['ore', 'amount'], ['to', 'to account'], ['kid', 'KID']];

function refExpected(e: PaymentItem): string | null {
  if (typeof e.kid === 'string' && e.kid !== '') {
    const k = kidDigits(e.kid);
    return k === null ? null : `kid:${k}`;
  }
  const m = messageText(e.message);
  return e.kid === null && m !== null ? `msg:${m}` : null;
}
function refOf(kid: string | null | undefined, message: string | null | undefined): string | null {
  const k = typeof kid === 'string' ? kid.trim() : '';
  const m = messageText(message);
  if (k !== '' && m !== null) return null;
  if (k !== '') {
    const d = kidDigits(k);
    return d === null ? null : `kid:${d}`;
  }
  return m === null ? null : `msg:${m}`;
}
function normExpected(e: PaymentItem): Norm {
  return {
    from: accountDigits(e.fromAccount), date: parseDateText(e.paymentDate), ore: e.currency === 'NOK' ? toOre(e.amount) : null,
    to: accountDigits(e.toAccount), kid: refExpected(e),
  };
}
function normLine(l: SigningLine): Norm {
  return { from: accountDigits(l.fromAccount), date: parseDateText(l.date), ore: parseNokText(l.amount), to: accountDigits(l.toAccount), kid: refOf(l.kid, l.message) };
}
// Fields that differ; a value that did not parse (null) never equals. The
// reference is named "message" for a message payment.
function diff(a: Norm, b: Norm): string[] {
  return FIELDS.filter(([k]) => a[k] === null || b[k] === null || a[k] !== b[k])
    .map(([k, name]) => (k === 'kid' && a.kid !== null && a.kid.startsWith('msg:') ? 'message' : name));
}
// A receipt item's reference matches: a KID payment by its KID (as
// before), a message payment by its message and no KID.
function receiptRefOk(expected: string | null, r: ReceiptItem): boolean {
  if (expected === null) return false;
  if (expected.startsWith('kid:')) { const k = kidDigits(r.kid); return k !== null && `kid:${k}` === expected; }
  const m = messageText(r.message);
  return (r.kid === null || r.kid === undefined || r.kid.trim() === '') && m !== null && `msg:${m}` === expected;
}

export type SigningComparison = { ok: boolean; matches: boolean[]; lineMatched: boolean[]; problems: string[] };

// Expected payments vs the bank's signing lines: ok only when the counts
// are equal, nothing is unknown, no block has extra lines, and each
// expected payment matches its own block in from account, date, amount
// (NOK), to account and KID. matches[i]: expected i found; problems name
// the invoice and the fields (for the job's message and the audit).
export function compareSigning(expected: PaymentItem[], lines: SigningLine[], unknown: string[] = []): SigningComparison {
  const problems: string[] = [];
  const exp = expected.map(normExpected);
  const got = lines.map(normLine);
  const lineMatched = lines.map(() => false);
  const matches = expected.map((e, i) => {
    const j = got.findIndex((g, k) => !lineMatched[k] && lines[k].extra.length === 0 && diff(exp[i], g).length === 0);
    if (j < 0) return false;
    lineMatched[j] = true;
    return true;
  });
  matches.forEach((ok, i) => {
    if (ok) return;
    // The closest block not used, for the message.
    let best: string[] | null = null;
    got.forEach((g, k) => {
      if (lineMatched[k]) return;
      const d = diff(exp[i], g);
      if (lines[k].extra.length > 0) d.push(`extra lines (${lines[k].extra.join(' / ')})`);
      if (best === null || d.length < best.length) best = d;
    });
    problems.push(`${expected[i].eInvoiceId}: ${best === null ? 'missing from the signing text' : (best as string[]).join(', ')} differs`);
  });
  lines.forEach((l, k) => {
    if (!lineMatched[k] && matches.every(Boolean)) problems.push(`extra payment in the signing text (${l.amount || 'no amount'} to ${l.toAccount || 'no account'})`);
    if (lineMatched[k] && l.extra.length > 0) problems.push(`extra lines in the signing text: ${l.extra.join(' / ')}`);
  });
  if (unknown.length > 0) problems.push(`unexpected text in the signing text: ${unknown.join(' / ')}`);
  if (expected.length === 0) problems.push('nothing to pay');
  if (lines.length !== expected.length && problems.length === 0) problems.push('the number of payments differs');
  return { ok: problems.length === 0, matches, lineMatched, problems };
}

// --- the receipt -----------------------------------------------------------------

// The bank may move a payment date (weekend, holiday) to its next banking
// day in the receipt: a receipt date matches from the expected date up to
// this many calendar days later, never earlier (Easter moves Maundy
// Thursday to Tuesday, +5). The signing text's date stays exact.
export const RECEIPT_DATE_SLACK_DAYS = 7;
function dateWithin(got: string | null, expected: string): boolean {
  if (got === null) return false;
  const later = new Date(Date.parse(`${expected}T00:00:00Z`) + RECEIPT_DATE_SLACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  return got >= expected && got <= later;
}

// Each payment's receipt item (or null), one to one: to account, KID,
// amount and from account equal (no from account only with payerConfirmed
// false: the bank shows it paid but names no payer), the payment date within
// [expected, expected + RECEIPT_DATE_SLACK_DAYS] (and the eInvoiceId, when
// the bank gives one). Anything missing or different: null (unknown).
// The receipt is the one of our own bundle, so its items are ours; twins
// (identical payments) take the receipt's items in order.
export function matchReceipt(items: PaymentItem[], receipt: ReceiptItem[]): (ReceiptItem | null)[] {
  const used = receipt.map(() => false);
  return items.map((it) => {
    const e = normExpected(it);
    const k = receipt.findIndex((r, i) => !used[i]
      && (r.eInvoiceId === undefined || r.eInvoiceId === it.eInvoiceId)
      && e.to !== null && accountDigits(r.toAccount) === e.to
      && receiptRefOk(e.kid, r)
      && e.ore !== null && toOre(r.amount) === e.ore
      && e.date !== null && dateWithin(parseDateText(r.paymentDate), e.date)
      && e.from !== null && (accountDigits(r.fromAccount) === e.from || (r.payerConfirmed === false && r.fromAccount === null)));
    if (k < 0) return null;
    used[k] = true;
    return receipt[k];
  });
}

// Accepted by the bank (scheduled or paid): status COMPLETED and a success.
export function isCompleted(r: ReceiptItem): boolean {
  return r.status === 'COMPLETED' && r.isSuccess === true;
}

// Final rejections (any case): only these make a payment "failed" (payable
// again). Everything else, WAITING_FOR_SIGNING and words not seen before
// included, is unknown: a signing may still land. To be confirmed against
// the real bank (Task 4).
export const REJECTION_STATUSES = ['FAILED', 'REJECTED', 'CANCELLED', 'CANCELED', 'DECLINED', 'DELETED'];
export function isRejection(status: unknown): boolean {
  return typeof status === 'string' && REJECTION_STATUSES.includes(status.trim().toUpperCase());
}

// What a payment's receipt item says: completed (paid); failed (a final
// rejection word and no success, and sign() did not report the signing
// done: signedOk false); else unknown (the marker stays).
export function receiptOutcome(r: ReceiptItem | null, signedOk = false): 'completed' | 'failed' | 'unknown' {
  if (r === null) return 'unknown';
  if (isCompleted(r)) return 'completed';
  if (!signedOk && isRejection(r.status) && r.isSuccess !== true) return 'failed';
  return 'unknown';
}

// Thrown by an implementation's sign() for a failure before it ticked or
// clicked anything on the signing page (not on the page, text changed):
// nothing can have been signed, so the job marks the payments failed
// (NOT_SIGNED) without a receipt. Any other error from sign() means the
// outcome may be signed: the receipt decides, else unknown.
export class SigningNotStartedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SigningNotStartedError';
  }
}
