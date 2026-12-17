// BankID steps shared by the bank implementations: the national-id field
// (fødselsnummer) on a BankID host, and filling it; the code word of the
// app flow (sparebank1, flekkefjord). BankID's own page
// (app.bankid.no/authorization, `#nnin`, `#nnin-next-button`) is the same
// for every bank; Storebrand's payment signing shows it on
// idp.esign-stoe.cloud. The number is never put in an error or a log line.
import type { Frame, Locator, Page } from 'playwright-core';

// An error whose message is meant for the job (no URLs, no values): the
// implementations' step() wrappers pass it through as it is.
export class BankError extends Error {}

const parse = (url: string): URL | null => {
  try {
    return new URL(url);
  } catch {
    return null;
  }
};

// BankID's national-id step during signing. The page:
// "National ID number / What is your ID number? / 11 digits /
// Next" on idp.esign-stoe.cloud, which the old lookup (the login's ids in the
// main frame and the csfe frame) did not find, so the job waited for
// someone to type it. Found now in any frame on a BankID host by the login's
// ids, its label or its placeholder; only a visible, enabled text-like input.
const NATIONAL_ID_SELECTOR = '#nnin, input[name="nnin"], input[name="userId"], input#userId';
const NATIONAL_ID_LABEL = /\bID[- ]?(number|nummer)\b|f(ø|o)dselsnummer|personnummer|national id/i;
const NATIONAL_ID_PLACEHOLDER = /\b11\s*(digits|siffer)\b/i;
const NATIONAL_ID_NEXT = /^\s*(Neste|Next)\s*$/i;

/** A frame on a BankID host (*.esign-stoe.cloud, bankid.no, *.bankid.no), https only. */
export function onBankIdHost(url: string): boolean {
  const u = parse(url);
  if (!u || u.protocol !== 'https:') return false;
  const h = u.hostname.toLowerCase();
  return h.endsWith('.esign-stoe.cloud') || h === 'bankid.no' || h.endsWith('.bankid.no');
}

/** The visible national-id input in the frames on a BankID host, or null. */
export async function nationalIdField(frames: Frame[]): Promise<{ frame: Frame; field: Locator } | null> {
  for (const f of frames) {
    if (!onBankIdHost(f.url())) continue;
    for (const l of [f.locator(NATIONAL_ID_SELECTOR), f.getByLabel(NATIONAL_ID_LABEL), f.getByPlaceholder(NATIONAL_ID_PLACEHOLDER)]) {
      const c = l.first();
      if (!(await c.isVisible().catch(() => false))) continue;
      const d = await c.evaluate((el) => {
        const i = el as HTMLInputElement;
        return { tag: i.tagName, type: (i.getAttribute('type') ?? 'text').toLowerCase(), off: i.disabled === true || i.readOnly === true };
      }).catch(() => null);
      if (d && String(d.tag).toUpperCase() === 'INPUT' && ['text', 'tel', 'number', ''].includes(d.type) && !d.off) return { frame: f, field: c };
    }
  }
  return null;
}

/** Types the fødselsnummer (checked: 11 digits) into an empty national-id
 * field (one that already holds exactly that number is left as it is), then
 * clicks the frame's Next (#nnin-next-button, or a Neste/Next button), else
 * presses Enter. The number is never put in an error. */
export async function fillNationalId(found: { frame: Frame; field: Locator }, id: string, stepMs: number): Promise<void> {
  if (!/^\d{11}$/.test(id)) throw new BankError('The fødselsnummer file does not hold 11 digits.');
  const { frame, field } = found;
  const before = (await field.inputValue({ timeout: 5_000 }).catch(() => '')).replace(/\D/g, '');
  if (before === '') await field.fill(id, { timeout: stepMs });
  else if (before !== id) throw new BankError('The BankID national id field already holds another number: not changed.');
  const typed = (await field.inputValue({ timeout: 5_000 }).catch(() => '')).replace(/\D/g, '');
  if (typed !== id) throw new BankError('The BankID national id field did not take the number.');
  for (const b of [frame.locator('#nnin-next-button'), frame.getByRole('button', { name: NATIONAL_ID_NEXT })]) {
    const c = b.first();
    if (await c.isVisible().catch(() => false)) {
      await c.click({ timeout: stepMs });
      return;
    }
  }
  await field.press('Enter', { timeout: 5_000 }).catch(() => {});
}

// --- the code word of BankID's app flow (app.bankid.no/authorization) ---------

const WORD_RE = /^[\p{L}\p{N}][\p{L}\p{N} '’-]{0,59}$/u;
const str = (v: unknown): v is string => typeof v === 'string';
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A code word fit to show: letters/digits/spaces, at most 60 characters; else null. */
export function cleanCodeWord(v: unknown): string | null {
  if (!str(v)) return null;
  const w = v.replace(/\s+/g, ' ').trim();
  return WORD_RE.test(w) ? w : null;
}

/** The POST app.bankid.no/oidc/v1/fallback answer -> backchannel.userChallenge.value, or null. */
export function codeWordFrom(fallback: unknown): string | null {
  const bc = isObj(fallback) ? fallback.backchannel : undefined;
  const uc = isObj(bc) ? bc.userChallenge : undefined;
  return isObj(uc) ? cleanCodeWord(uc.value) : null;
}

/** The fallback call of BankID's app flow (POST, https://app.bankid.no/oidc/v1/fallback). */
export function isFallbackResponse(url: string, method: string): boolean {
  const u = parse(url);
  return !!u && method.toUpperCase() === 'POST' && u.protocol === 'https:' && u.hostname === 'app.bankid.no' && u.pathname === '/oidc/v1/fallback';
}

/** Listens for BankID's /oidc/v1/fallback answer (for timeoutMs); the
 * returned function gives the code word once it was heard, else null. */
export function watchCodeWord(page: Page, timeoutMs: number): () => string | null {
  let word: string | null = null;
  page.waitForResponse((r) => isFallbackResponse(r.url(), r.request().method()), { timeout: timeoutMs })
    .then(async (r) => { word = word ?? codeWordFrom(await r.json().catch(() => null)); }, () => {});
  return () => word;
}

export const CODE_WORD_SELECTOR = '#consumption_device_challenge_value';

/** The code word: heard() (the fallback answer), else the text of
 * p#consumption_device_challenge_value, for at most waitMs while
 * onBankId() holds. null when none was seen. A national id BankID
 * refused (#nninValidationMessage) is a BankError. */
export async function readCodeWord(page: Page, heard: () => string | null, onBankId: () => boolean, waitMs: number): Promise<string | null> {
  let word = heard();
  const by = Date.now() + waitMs;
  while (word === null && Date.now() < by && onBankId()) {
    const text = await page.locator(CODE_WORD_SELECTOR).textContent({ timeout: 1_000 }).catch(() => null);
    word = heard() ?? cleanCodeWord(text);
    if (word !== null) break;
    if (await page.locator('#nninValidationMessage').isVisible().catch(() => false)) {
      throw new BankError('BankID did not accept the national id (check the fødselsnummer file).');
    }
    await page.waitForTimeout(500);
  }
  return word;
}
