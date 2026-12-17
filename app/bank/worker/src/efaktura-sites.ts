// eFaktura hotels: the invoice sites a bank hands an eFaktura over to (a new
// tab with a one-time URL). The handler is chosen by the hotel's host
// (spec "eFaktura invoice sites"):
//   pdfDownload  the site sends the PDF as a download (fair24.no,
//                e-faktura1.stralfors.net, the fake bank's /hotel-pdf/)
//   htmlPrint    the site shows the invoice as HTML: CDP Page.printToPDF of
//                the tab (efaktura.mastercard.no, the
//                fake bank's /hotel-html/); if Chrome refuses to print, an
//                MHTML snapshot + a full-page screenshot (kind html-snapshot)
//   multiDoc     the site shows the invoice as HTML with links to more
//                documents (edok.ec.evry.com, the fake bank's
//                /hotel-multi/): the page printed (document 1, "Faktura
//                side"), then each same-host link: a PDF saved as it is, an
//                HTML page printed (and the PDFs it links to, one level
//                deep); at most MAX_DOCUMENTS in all (captureMulti)
//   none         anything else, or a handler that got nothing: a full-page
//                screenshot + the HTML, saved as kind "none" with a fixed
//                note (retried on the next run); Chrome's error page (a
//                refused host, a failed load): nothing but the note
// Every handler first: a download, or the tab's own answer being a PDF
// (shown inline in Chrome's PDF viewer, which prints blank), is the PDF
// (firstPdf). Then, for a page that is HTML, before a print or the "none"
// fallback: a PDF inside a JSON answer of the page (base64, Compello's
// pdf.js viewer; JsonPdfs), a PDF the page embeds (embed/iframe/object, fetched with the
// page's cookies), else a download link ("Last ned", <a download>, a .pdf
// link: fetched, or clicked) (pagePdf; Compello, Addoro). Before
// any of it the page gets up to SETTLE_MS to go network-idle (script-
// rendered sites), and LINK_WAIT_MS (SLOW_LINK_HOSTS: SLOW_LINK_WAIT_MS)
// for such a link to show up.
// The hotel URL's token is never stored (see "the hotel URL's token" below).
// The real sites' handlers are verified by hand (plan Task 6).
//
// Downloads: Playwright (over CDP) has Chrome save every download into its
// artifacts dir; browser.ts points that at the downloads volume shared by
// bank-chrome and bank-worker, so the worker can read the file (by path,
// never through a symlink: readDownloadFile()). Each download is deleted
// once read, the ones nobody took when the tab closes, and the job empties
// the connection's downloads dir after each invoice (main.ts).
//
// Time limits: every page call here has its own (CALL_WAIT_MS), and the job
// puts one on the whole open + capture of an invoice (jobs.ts).
//
// openHotelTab()/openHotelUrl() open the tab and watch for downloads from
// the start (a download can begin before the tab is handed back; Playwright
// reports it on the new tab, or on the bank tab when the new one is not
// ready yet). They are what an implementation's openEFaktura() returns.
import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Download, Page, Response } from 'playwright-core';

export type HandlerName = 'pdfDownload' | 'htmlPrint' | 'multiDoc' | 'none';
export type SourceKind = 'pdf' | 'html-print' | 'html-snapshot' | 'none';

export const PDF_HOSTS = ['fair24.no', 'e-faktura1.stralfors.net', 'edi.hatteland.com'];
export const HTML_HOSTS = ['efaktura.mastercard.no'];
export const MULTI_DOC_HOSTS = ['edok.ec.evry.com'];
// Hosts whose download link the page's scripts render late (Angular):
// pagePdf() waits longer for it.
export const SLOW_LINK_HOSTS = ['invoices.addoro.com'];
const FAKE_HOST = 'fakebank.test';

export const DOWNLOAD_WAIT_MS = 30_000;
// Any hotel may answer with a download (edi.hatteland.com does, its
// tab stays blank): a download that comes wins over printing the tab.
export const EARLY_DOWNLOAD_MS = 8_000;
const LOAD_WAIT_MS = 30_000;
const OPEN_WAIT_MS = 30_000;
const MAX_DOCUMENT_BYTES = 30 * 1024 * 1024;
// Page calls (CDP sends, content(), screenshots) never wait longer than this.
const CALL_WAIT_MS = 20_000;

export function withTimeout<T>(p: Promise<T>, ms: number, message = 'Timed out.'): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => { t = setTimeout(() => reject(new Error(message)), ms); })])
    .finally(() => clearTimeout(t));
}

// Fixed texts only: errors from the page could carry the hotel URL's token.
export const NOTES = {
  noHandler: 'No handler for this site.',
  noDownload: 'No PDF download came.',
  downloadFailed: 'The download failed.',
  notPdf: 'The download was not a PDF.',
  printFailed: 'Printing failed.',
  notLoaded: 'The site did not load.',
  someMissing: 'Not every linked document could be saved.',
  offSite: 'The site sent us to the bank, so nothing was saved.',
  someSkipped: 'Some links were skipped as possible actions.',
} as const;

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

const onHost = (host: string, list: string[]): boolean => list.some((h) => host === h || host.endsWith(`.${h}`));

export function handlerFor(url: string): HandlerName {
  const host = hostOf(url);
  if (host === FAKE_HOST) {
    const p = new URL(url).pathname;
    if (p.startsWith('/hotel-pdf/')) return 'pdfDownload';
    if (p.startsWith('/hotel-html/')) return 'htmlPrint';
    if (p.startsWith('/hotel-multi/')) return 'multiDoc';
    return 'none';
  }
  if (onHost(host, MULTI_DOC_HOSTS)) return 'multiDoc';
  if (onHost(host, PDF_HOSTS)) return 'pdfDownload';
  if (onHost(host, HTML_HOSTS)) return 'htmlPrint';
  return 'none';
}

// --- the hotel tab ----------------------------------------------------------

export type HotelPage = Pick<Page, 'url' | 'isClosed' | 'content' | 'screenshot' | 'waitForLoadState' | 'context' | 'evaluate' | 'waitForResponse'>;
export type TabDownload = Pick<Download, 'failure' | 'path' | 'delete'>;
export type TabResponse = Pick<Response, 'headers' | 'body'>;
export type HotelTab = {
  url: string;                 // the URL the bank handed over (chooses the handler; only its host is stored)
  page: HotelPage;             // the hotel tab
  // The first download since the tab was opened, waiting up to timeoutMs; null if none.
  download(timeoutMs: number): Promise<TabDownload | null>;
  // The tab's latest main-frame document response, waiting up to timeoutMs
  // for one; null if none (a download has none).
  response?(timeoutMs: number): Promise<TabResponse | null>;
  // PDFs inside the JSON answers of the hotel tab and our document tabs (Compello).
  json?: JsonPdfs;
  close(): Promise<void>;      // closes the hotel tab (never the bank's) and stops watching
};

type Watch = {
  watch(p: Page, hotel?: boolean): void;
  stop(): Promise<void>;
  next(timeoutMs: number): Promise<Download | null>;
  response(timeoutMs: number): Promise<Response | null>;
  json: JsonPdfs;
};

const wait = (ms: number, until: (wake: () => void) => void): Promise<void> => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, Math.max(0, ms));
  until(() => { clearTimeout(t); resolve(); });
});

// Downloads of the watched pages, oldest first, and the hotel tab's
// main-frame document responses (the latest), and the JSON answers of the
// hotel tab (json: pinned once makeTab knows the hotel URL). stop() stops
// watching and deletes the downloads nobody took (a second file, one from
// the bank tab).
function watchDownloads(): Watch {
  const downloads: Download[] = [];
  const pages: Page[] = [];
  const hotels: Page[] = [];
  let wake: (() => void) | null = null;
  let wakeResponse: (() => void) | null = null;
  let mainResponse: Response | null = null;
  const json = new JsonPdfs();
  const onDownload = (d: Download) => {
    downloads.push(d);
    wake?.();
  };
  const onResponse = (r: Response) => {
    try {
      if (r.request().resourceType() !== 'document' || r.frame().parentFrame() !== null) return;
    } catch {
      return;
    }
    mainResponse = r;
    wakeResponse?.();
  };
  return {
    json,
    watch(p, hotel = false) {
      p.on('download', onDownload);
      pages.push(p);
      if (hotel) {
        p.on('response', onResponse);
        hotels.push(p);
        json.watch(p);
      }
    },
    async stop() {
      for (const p of pages) p.off('download', onDownload);
      for (const p of hotels) p.off('response', onResponse);
      json.stop();
      wake?.();
      wakeResponse?.();
      // Never longer than CLOSE_WAIT_MS in all (the job's per-invoice
      // budget counts on it); the job empties the downloads dir after.
      const left = downloads.splice(0);
      await withTimeout(Promise.all(left.map((d) => d.delete().catch(() => {}))), CLOSE_WAIT_MS).catch(() => {});
    },
    async next(timeoutMs) {
      if (downloads.length === 0) {
        await wait(timeoutMs, (w) => { wake = w; });
        wake = null;
      }
      return downloads.shift() ?? null;
    },
    async response(timeoutMs) {
      if (mainResponse === null) {
        await wait(timeoutMs, (w) => { wakeResponse = w; });
        wakeResponse = null;
      }
      return mainResponse;
    },
  };
}

// Closing a tab is Target.closeTarget, which works on a hung renderer too;
// still never wait for it longer than this. close() closes the tab and
// deletes the leftover downloads side by side, so it too takes at most this.
export const CLOSE_WAIT_MS = 10_000;

// Popups of the hotel tab (a page whose opener is the hotel tab or another
// such popup) that the context gets while the invoice is open are closed
// with the hotel tab; never the bank tab, never a page on a bank host, never
// any other tab (one opened by hand over noVNC, a fresh bank page). Our own
// document tabs close themselves (docInTab).
function makeTab(url: string, page: Page, w: Watch, bankPage: Page, context: BrowserContext): HotelTab {
  const others: Page[] = [];
  const onPage = (p: Page) => {
    if (p === page || p === bankPage) return;
    Promise.resolve().then(() => p.opener()).then((op) => {
      if (op && (op === page || others.includes(op))) others.push(p);
    }, () => {});
  };
  context.on('page', onPage);
  w.json.setPin(url);
  return {
    url,
    page,
    download: (ms) => w.next(ms),
    response: (ms) => w.response(ms),
    json: w.json,
    async close() {
      context.off('page', onPage);
      await Promise.all([
        ...[page, ...others.splice(0).filter((p) => !isBankHost(pageUrl(p)))]
          .map((p) => (p.isClosed() ? Promise.resolve() : withTimeout(p.close(), CLOSE_WAIT_MS).catch(() => {}))),
        w.stop(),
      ]);
    },
  };
}

// How long after a failed openHotelTab() a tab that the bank opens late is
// still closed on arrival: until then, or until the next invoice's tab is
// opened in that context (its tab must not be taken for the late one).
export const LATE_TAB_MS = 60_000;
const stopLateWatch = new WeakMap<object, () => void>();
const endLateWatch = (context: object): void => {
  stopLateWatch.get(context)?.();
  stopLateWatch.delete(context);
};

// The bank opens the hotel itself (window.open after a click): trigger()
// does the click and may return the URL the bank handed over (else the new
// tab's URL is used). On failure (trigger throws, or no tab in time) a tab
// that opens anyway, now or within LATE_TAB_MS, is closed.
export async function openHotelTab(bankPage: Page, trigger: () => Promise<string | void>, timeoutMs = OPEN_WAIT_MS, lateMs = LATE_TAB_MS): Promise<HotelTab> {
  const context = bankPage.context();
  endLateWatch(context);
  const w = watchDownloads();
  w.watch(bankPage);
  let failed = false;
  let first: Page | null = null;
  let gotPage: (p: Page) => void = () => {};
  const opened = new Promise<Page>((resolve) => { gotPage = resolve; });
  const onPage = (p: Page) => {
    if (failed || first) {
      if (failed) p.close().catch(() => {});
      return;
    }
    first = p;
    w.watch(p, true);
    gotPage(p);
  };
  context.on('page', onPage);
  let timer: NodeJS.Timeout | undefined;
  try {
    const url = await trigger();
    const page = await Promise.race([
      opened,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The bank did not open the invoice.')), timeoutMs); }),
    ]);
    context.off('page', onPage);
    return makeTab(typeof url === 'string' && url !== '' ? url : page.url(), page, w, bankPage, context);
  } catch (e) {
    failed = true;
    const p = first as Page | null;
    if (p) await withTimeout(p.close(), CLOSE_WAIT_MS).catch(() => {});
    await w.stop();
    const stop = () => {
      clearTimeout(late);
      context.off('page', onPage);
      if (stopLateWatch.get(context) === stop) stopLateWatch.delete(context);
    };
    const late = setTimeout(stop, lateMs);
    late.unref?.();
    stopLateWatch.set(context, stop);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// We open the URL the bank handed over in a new tab of the connection's
// context (what the bank's page would do). Navigation errors are not
// errors here: a download aborts the navigation, and a refused host shows
// Chrome's error page, which the "none" handler notes (storing none of it).
// A new tab that comes only after newPageMs is closed when it arrives.
export async function openHotelUrl(bankPage: Page, url: string, timeoutMs = LOAD_WAIT_MS, newPageMs = CALL_WAIT_MS): Promise<HotelTab> {
  const context = bankPage.context();
  endLateWatch(context);
  const w = watchDownloads();
  w.watch(bankPage);
  const pending = context.newPage();
  let page: Page;
  try {
    page = await withTimeout(pending, newPageMs, 'The invoice tab did not open.');
  } catch (e) {
    pending.then((p) => withTimeout(p.close(), CLOSE_WAIT_MS).catch(() => {}), () => {});
    await w.stop();
    throw e;
  }
  w.watch(page, true);
  await page.goto(url, { timeout: timeoutMs }).catch(() => {});
  return makeTab(url, page, w, bankPage, context);
}

// --- capture ----------------------------------------------------------------

export type CapturedFile = { ext: 'pdf' | 'png' | 'html' | 'mhtml'; data: Buffer };
// documents: a multi-document invoice (2 or more; files is then empty).
export type Captured = { kind: SourceKind; host: string; files: CapturedFile[]; note?: string; documents?: CapturedDoc[] };
// deadline: a Date.now() past which no more documents are started (multiDoc).
export type CaptureOptions = { downloadMs?: number; loadMs?: number; earlyDownloadMs?: number; linkWaitMs?: number; deadline?: number };

const isPdf = (b: Buffer): boolean => b.subarray(0, 5).toString('latin1') === '%PDF-';

// The downloaded file, read by its path: the downloads volume is shared
// with bank-chrome, so no symlink is followed (none in the directories
// either, O_NOFOLLOW for the file itself) and only a regular file of at most
// MAX_DOCUMENT_BYTES is read.
export function readDownloadFile(file: string): Buffer {
  const dir = path.dirname(file);
  if (!path.isAbsolute(file) || fs.realpathSync(dir) !== dir) throw new Error('not a plain path');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_DOCUMENT_BYTES) throw new Error('not a plain file');
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = fs.readSync(fd, buf, off, st.size - off, off);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally {
    fs.closeSync(fd);
  }
}

async function fromDownload(tab: HotelTab, ms: number): Promise<Buffer | string> {
  const d = await tab.download(ms);
  if (!d) return NOTES.noDownload;
  try {
    if (await withTimeout(d.failure(), CALL_WAIT_MS)) return NOTES.downloadFailed;
    const buf = readDownloadFile(await withTimeout(d.path(), DOWNLOAD_WAIT_MS));
    return isPdf(buf) ? buf : NOTES.notPdf;
  } catch {
    return NOTES.downloadFailed;
  } finally {
    await d.delete().catch(() => {});
  }
}

// --- the hotel URL's token never goes into what is stored ------------------
//
// The URL the bank hands over carries a one-time token (in its path or
// query). Chrome's own error page (a host the proxy refused, a load that
// failed) shows that URL in its text and its HTML, so nothing of an error
// page is stored: no HTML, no picture, no print; only the metadata note
// with the host. A page that did load may hold its own URL too (a link, a
// form, MHTML's Content-Location): the URL's parts are cut out of the HTML
// and the MHTML we store (secretParts, withoutUrl).

const ERROR_PAGE_URL = /^chrome-error:/i;
const ERROR_PAGE_HTML = /id="main-frame-error"|chrome-error:\/\/|<body[^>]*class="[^"]*\bneterror\b/i;

export function isErrorPage(pageUrl: string, html: string | null = null): boolean {
  return ERROR_PAGE_URL.test(pageUrl) || (html !== null && ERROR_PAGE_HTML.test(html));
}

// The parts of a URL that may be (or hold) its token: the URL itself, its
// path + query + hash, and each path segment, query value and hash that
// looks like a token (16+ characters, or 8+ with a digit), raw and decoded.
export function secretParts(url: string): string[] {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return [];
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return [];
  // A token is a long piece with letters in it: invoice content (KID,
  // account and invoice numbers, dates) is digits only and must survive.
  const isToken = (p: string) => /[A-Za-z]/.test(p) && (p.length >= 16 || (p.length >= 8 && /\d/.test(p)));
  const pieces = [...u.pathname.split('/'), ...u.search.replace(/^\?/, '').split('&').map((kv) => kv.slice(kv.indexOf('=') + 1)), u.hash.replace(/^#/, '')];
  const secrets = new Set<string>();
  for (const raw of pieces) {
    let dec = raw;
    try {
      dec = decodeURIComponent(raw.replace(/\+/g, ' '));
    } catch {
      // keep raw
    }
    for (const p of [raw, dec]) if (isToken(p)) secrets.add(p);
  }
  if (secrets.size === 0) return [];
  const tail = u.pathname + u.search + u.hash;
  const out = new Set<string>([u.href, url, tail, ...secrets]);
  return [...out].filter((p) => p.length > 1).sort((a, b) => b.length - a.length);
}

const reChar = (c: string): string => {
  const e = c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  if (c === '&') return '(?:&|&amp;|&#38;|&#x26;)';
  if (c === '=') return '(?:=|=3D)';
  return e;
};

// text with every secret part of the URLs replaced, also when written as
// HTML (&amp;) or in quoted-printable (=3D, soft line breaks), as MHTML does.
export function withoutUrl(text: string, urls: string[]): string {
  let out = text;
  for (const s of [...new Set(urls.flatMap(secretParts))].sort((a, b) => b.length - a.length)) {
    const re = new RegExp([...s].map(reChar).join('(?:=\\r?\\n)?'), 'gi');
    out = out.replace(re, 'REDACTED');
  }
  return out;
}

const pageUrl = (page: HotelPage): string => {
  try {
    return page.url();
  } catch {
    return '';
  }
};


type Cdp = { send(method: string, params?: object): Promise<unknown>; detach(): Promise<void> };

// --- a PDF the hotel answers with directly -----------------------------------
//
// Some hotels show the PDF inline (Chrome's PDF viewer) instead of sending a
// download (e-faktura1.stralfors.net did both): the tab's main-frame response
// is the PDF. Printing the viewer gives a blank page, so the response body is
// taken as it is (content type application/pdf, or the %PDF- magic), at most
// MAX_DOCUMENT_BYTES.

export async function pdfFromResponse(r: TabResponse | null): Promise<Buffer | null> {
  if (!r) return null;
  let type = '';
  try {
    const h = r.headers();
    type = String(h['content-type'] ?? '');
    if (Number(h['content-length'] ?? 0) > MAX_DOCUMENT_BYTES) return null;
  } catch {
    return null;
  }
  // An HTML or text answer is not read (a PDF would not be labelled so).
  if (!/pdf/i.test(type) && /html|text\/|json|xml/i.test(type)) return null;
  const b = await withTimeout(r.body(), CALL_WAIT_MS).catch(() => null);
  return b && b.length <= MAX_DOCUMENT_BYTES && isPdf(b) ? b : null;
}

// --- a PDF inside a JSON answer (Compello) ------------------------------------
//
// Script-rendered hotels may fetch the invoice as JSON holding the PDF as a
// base64 string, draw it with pdf.js and build the "Last ned" file in the
// browser (a <button>, no href: Compello's einvoicepublicapi.compello.com).
// While the hotel tab (and our document tabs) is captured, its answers are
// watched: on the pinned site only (allowedUrl: never a bank host), type
// JSON or text/plain, 2xx, at most MAX_JSON_BYTES, read one at a time; each
// base64 run starting "JVBERi0" ("%PDF-", also URL-safe and with JSON
// escapes) is decoded and kept when it is a whole PDF (%PDF- magic and
// %%EOF near the end); the largest wins. Nothing of the JSON or its URL is
// logged or stored; no request is made and nothing is clicked.

export const MAX_JSON_BYTES = MAX_DOCUMENT_BYTES;
// Answers seen before the pin is known (a tab the bank opened), held as references.
const MAX_JSON_QUEUE = 200;
const PDF_B64 = Buffer.from('JVBERi0', 'latin1');
const B64_CHAR = new Uint8Array(256);
for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/-_=') B64_CHAR[c.charCodeAt(0)] = 1;

// A whole PDF from a base64 string (standard or URL-safe), else null.
function pdfFromBase64(s: string): Buffer | null {
  const std = s.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(std) || std.replace(/=+$/, '').length % 4 === 1) return null;
  const b = Buffer.from(std, 'base64');
  if (!isPdf(b) || b.length > MAX_DOCUMENT_BYTES) return null;
  return b.subarray(Math.max(0, b.length - 1024)).includes('%%EOF', 0, 'latin1') ? b : null;
}

// The largest whole PDF held as a base64 string in a JSON (or text) body
// and bigger than `than` bytes; null when none.
export function largestPdfInJson(body: Buffer, than = 0): Buffer | null {
  let best: Buffer | null = null;
  let from = 0;
  for (;;) {
    const at = body.indexOf(PDF_B64, from);
    if (at < 0) break;
    // The run of base64 characters, through JSON escapes (\/, +, a \r\n line break).
    const parts: string[] = [];
    let start = at;
    let i = at;
    for (;;) {
      while (i < body.length && B64_CHAR[body[i]]) i++;
      parts.push(body.toString('latin1', start, i));
      if (body[i] !== 0x5c) break;
      const e = body[i + 1];
      let add = '';
      let len = 2;
      if (e === 0x2f) add = '/';
      else if (e === 0x72 || e === 0x6e) add = '';
      else if (e === 0x75) {
        const code = parseInt(body.toString('latin1', i + 2, i + 6), 16);
        if (!Number.isFinite(code) || code > 0xff || !B64_CHAR[code]) break;
        add = String.fromCharCode(code);
        len = 6;
      } else break;
      parts.push(add);
      i += len;
      start = i;
    }
    from = Math.max(i, at + 1);
    const pdf = pdfFromBase64(parts.join(''));
    if (pdf && pdf.length > Math.max(than, best?.length ?? 0)) best = pdf;
  }
  return best;
}

export type SniffResponse = Pick<Response, 'url' | 'status' | 'headers' | 'body'>;
type Watched = { on(e: 'response', f: (r: Response) => void): unknown; off(e: 'response', f: (r: Response) => void): unknown };

export class JsonPdfs {
  #pin: string | null;
  #queue: SniffResponse[] = [];
  #chain: Promise<void> = Promise.resolve();
  #pending = 0;
  #best: Buffer | null = null;
  #stopped = false;
  #pages: Watched[] = [];
  readonly onResponse = (r: SniffResponse): void => {
    if (this.#stopped) return;
    if (this.#pin === null) {
      if (this.#queue.length < MAX_JSON_QUEUE) this.#queue.push(r);
      return;
    }
    this.#take(r);
  };

  constructor(pin: string | null = null) {
    this.#pin = pin;
  }

  // The hotel URL the bank handed over: answers are taken on its site only.
  setPin(pin: string): void {
    this.#pin = pin;
    for (const r of this.#queue.splice(0)) this.#take(r);
  }

  watch(p: Watched): void {
    if (this.#stopped || this.#pages.includes(p)) return;
    p.on('response', this.onResponse);
    this.#pages.push(p);
  }

  unwatch(p: Watched): void {
    p.off('response', this.onResponse);
    this.#pages = this.#pages.filter((x) => x !== p);
  }

  #take(r: SniffResponse): void {
    try {
      const status = r.status();
      const h = r.headers();
      const type = String(h['content-type'] ?? '');
      if (status < 200 || status > 299 || !/json|text\/plain/i.test(type)) return;
      if (Number(h['content-length'] ?? 0) > MAX_JSON_BYTES) return;
      if (!allowedUrl(r.url(), this.#pin ?? '')) return;
    } catch {
      return;
    }
    this.#pending++;
    this.#chain = this.#chain.then(() => this.#read(r)).catch(() => {}).finally(() => { this.#pending--; });
  }

  async #read(r: SniffResponse): Promise<void> {
    if (this.#stopped) return;
    let body: Buffer | null = await withTimeout(r.body(), CALL_WAIT_MS).catch(() => null);
    if (!body || body.length > MAX_JSON_BYTES || this.#stopped) return;
    const pdf = largestPdfInJson(body, this.#best?.length ?? 0);
    body = null;
    if (pdf && !this.#stopped) this.#best = pdf;
  }

  // The largest PDF seen, after waiting up to ms for answers still being read.
  async pdf(ms: number): Promise<Buffer | null> {
    if (this.#pending > 0 && ms > 0) await withTimeout(this.#chain, ms).catch(() => {});
    return this.#best;
  }

  stop(): void {
    this.#stopped = true;
    for (const p of this.#pages.splice(0)) p.off('response', this.onResponse);
    this.#queue = [];
    this.#best = null;
  }
}

// A PDF from the hotel within ms: a download or the tab's own PDF answer,
// whichever comes; else the download's note (NOTES).
async function firstPdf(tab: HotelTab, ms: number): Promise<Buffer | string> {
  const viaResponse = (async () => (tab.response ? pdfFromResponse(await tab.response(ms)) : null))();
  viaResponse.catch(() => {});
  const viaDownload = fromDownload(tab, ms);
  const first = await Promise.race([viaDownload.then((d) => ({ d })), viaResponse.then((b) => ({ b }))]);
  if ('b' in first && first.b) return first.b;
  const d = 'd' in first ? first.d : await viaDownload;
  if (typeof d !== 'string') return d;
  return (await viaResponse) ?? d;
}

// Script-rendered hotels (Angular and the like) draw the invoice after the
// load event: before a print, a screenshot or a snapshot the page gets up
// to SETTLE_MS to go network-idle (a page that never does goes on anyway).
// Once per page: the per-invoice time limit counts on it.
export const SETTLE_MS = 10_000;
const settledPages = new WeakSet<object>();
async function settle(page: HotelPage, ms: number): Promise<void> {
  if (settledPages.has(page)) return;
  settledPages.add(page);
  await page.waitForLoadState('load', { timeout: ms }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: Math.min(ms, SETTLE_MS) }).catch(() => {});
}

// --- where we may go ------------------------------------------------------------
//
// Everything is pinned to the site of the hotel URL the bank handed over
// (tab.url, vetted by the bank's implementation), never the tab's current URL
// (a redirect target). A URL is allowed only when it is http(s), on that site
// (sameHost: on that very host, scheme and port), and never on a bank host:
// the hotel tab shares the bank's logged-in browser context.

// Flekkefjord Sparebank (TietoEvry/EDB): its own site and netbank, the EDB
// IdP (*.idp.edb.com, nettbank.edb.com) and TietoEvry's BankID relying
// party (bankidp.evry.com; not all of evry.com: an invoice hotel is
// edok.ec.evry.com).
export const BANK_HOSTS = ['storebrand.no', 'sdc.eu', 'sdc.dk', 'bankid.no', 'esign-stoe.cloud', 'sparebank1.no',
  'flekkefjordsparebank.no', 'idp.edb.com', 'nettbank.edb.com', 'bankidp.evry.com'];
export const isBankHost = (url: string): boolean => onHost(hostOf(url), BANK_HOSTS);

// Same site: the same last two host labels (einvoicepublic.compello.com and
// einvoicepublicapi.compello.com).
export function sameSite(a: string, b: string): boolean {
  const site = (u: string) => hostOf(u).split('.').slice(-2).join('.');
  return site(a) !== '' && site(a) === site(b);
}

export function allowedUrl(url: string, pin: string, sameHost = false): boolean {
  let u: URL;
  let p: URL;
  try {
    u = new URL(url);
    p = new URL(pin);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (isBankHost(u.href) || isBankHost(p.href)) return false;
  return sameHost ? u.protocol === p.protocol && u.host === p.host : sameSite(u.href, p.href);
}

// Links that may be actions are never followed, fetched or clicked. Deny
// actions, not document titles: in the text only whole words that are
// verbs/imperatives ("Bekreft" is denied, "Forsikringsbekreftelse" kept); in
// the decoded path, query and hash only whole tokens (split on anything but
// letters and digits: "ENDRINGSBEKREFTELSE" is one token and kept), plus any
// action/cmd/op/do/method/mode parameter whose value is not a viewing one.
// Download-like links (a .pdf path, level two, embeds, pagePdf's candidates)
// get only the hard core: pay, approve, delete, unsubscribe, confirm, cancel,
// log out. The URLs' token parts are cut out first.
const wordRe = (words: string[]): RegExp => new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.join('|')})(?![\\p{L}\\p{N}])`, 'iu');
const HARD_WORDS = ['betal', 'pay', 'godkjenn', 'approve', 'slett', 'delete', 'avmeld', 'unsubscribe', 'bekreft', 'confirm',
  'avbryt', 'cancel', 'logg\\s+(?:ut|av)', 'log\\s*-?\\s*out', 'sign\\s*-?\\s*out'];
export const ACTION_TEXT = wordRe([...HARD_WORDS, 'avvis', 'reject', 'fjern', 'remove', 'si\\s+opp', 'avslutt', 'terminate',
  'godta', 'aksepter', 'accept', 'send', 'submit', 'bestill', 'aktiver', 'activate', 'endre', 'change', 'kanseller',
  'stopp', 'stop', 'gi\\s+samtykke', 'samtykker', 'consent', 'abonner', 'subscribe', 'e-?post', 'email']);
export const HARD_ACTION_TEXT = wordRe(HARD_WORDS);
const HARD_TOKENS = ['pay', 'betal', 'approve', 'godkjenn', 'delete', 'slett', 'unsubscribe', 'avmeld', 'confirm', 'bekreft',
  'cancel', 'avbryt', 'logout', 'logoff', 'signout'];
const ACTION_TOKENS = new Set([...HARD_TOKENS, 'reject', 'avvis', 'remove', 'fjern', 'submit', 'subscribe', 'activate',
  'aktiver', 'terminate', 'avslutt']);
const ACTION_PARAMS = /^(action|cmd|command|op|do|method|mode)$/i;
const VIEW_VALUES = /^(view|show|open|display|read|get|download|pdf|print|vis|visning|last-?ned)?$/i;

const decoded = (s: string): string => {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
};

// Whether a link (its text and URL) reads like an action rather than a
// document; hardCore: only the hard core (download-like links).
export function looksLikeAction(text: string, url: string, secrets: string[], hardCore = false): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return true;
  }
  const all = [...secrets, url];
  const clean = (s: string) => withoutUrl(s, all);
  if ((hardCore ? HARD_ACTION_TEXT : ACTION_TEXT).test(clean(String(text ?? '')))) return true;
  const tokens = clean([decoded(u.pathname), decoded(u.search), decoded(u.hash)].join(' ')).toLowerCase().split(/[^\p{L}\p{N}]+/u);
  const deny = hardCore ? new Set(HARD_TOKENS) : ACTION_TOKENS;
  if (tokens.some((t) => deny.has(t))) return true;
  if (!hardCore) {
    for (const [k, v] of u.searchParams) {
      if (ACTION_PARAMS.test(k) && !VIEW_VALUES.test(clean(v).trim())) return true;
    }
  }
  return false;
}

// What the hotel tab may load while we act on it, as far as a route can
// tell: no request to a bank host, and no page load (a navigation of any
// frame) off the hotel's site. A route sees each new request, not the hops
// of a redirect: a 302 to the bank inside a document tab's goto is loaded
// once (one GET with the bank's cookies), and then the landing check drops
// that tab without acting on it. A route on the hotel tab and on our own
// document tabs, never on the bank tab.
async function guard(page: HotelPage, pin: string): Promise<boolean> {
  const p = page as unknown as Page;
  if (typeof p.route !== 'function') return false;
  try {
    await withTimeout(p.route('**/*', (route) => {
      let bad = true;
      try {
        const r = route.request();
        const u = r.url();
        bad = isBankHost(u) || (r.isNavigationRequest() && /^https?:/i.test(u) && !allowedUrl(u, pin));
      } catch {
        // bad
      }
      (bad ? route.abort('blockedbyclient') : route.continue()).catch(() => {});
    }), CALL_WAIT_MS);
    return true;
  } catch {
    return false;
  }
}

// What runs in the hotel page (page.evaluate): its links; dropping every
// link's href, also in same-origin frames, and removing the frames it cannot
// reach (a printed PDF keeps links as URI annotations, and the hotel's links
// carry its token); or a fetch of one document with the page's own cookies,
// never following a redirect (a PDF as base64; of an HTML answer only its
// type, never its body).
type PageOp = { op: 'links' } | { op: 'strip' } | { op: 'fetch'; url: string; ms: number; max: number } | { op: 'pdfCandidates' } | { op: 'click'; index: number; href: string } | { op: 'contentType' };
// pdfCandidates: the URLs of embedded documents (embed/iframe/object, and a
// file= parameter of theirs, as PDF.js viewers have), and the download-like
// links: <a href> only (never a button or form control) with a download
// attribute, a "Last ned"/"Download" text, a text that is just "PDF" (or
// "Vis PDF" and the like), or a .pdf href (index among all a[href], for op
// click).
export type Candidates = { embeds: string[]; links: { index: number; href: string; text: string; download: boolean }[] };
// empty: the link's href attribute is "" (the edok hotel's section links: a
// script opens the document; never followed).
export type RawLink = { href: string; text: string; empty?: boolean };
export type FetchAnswer = { status: number; type: string; b64?: string; big?: boolean; redirected?: boolean; disposition?: string };
type PageEl = { href?: string; innerText?: string; textContent: string | null; title?: string; tagName: string;
  removeAttribute(n: string): void; getAttribute(n: string): string | null; hasAttribute(n: string): boolean; click(): void; remove(): void;
  contentDocument?: { querySelectorAll(s: string): ArrayLike<PageEl> } | null };
async function pageOp(a: PageOp): Promise<unknown> {
  const doc = (globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<PageEl> } }).document;
  if (a.op === 'links') {
    return Array.from(doc.querySelectorAll('a[href]')).slice(0, 200)
      .map((e) => ({ href: String(e.href ?? ''), text: String(e.innerText || e.textContent || e.title || '').slice(0, 300),
        empty: String(e.getAttribute('href') ?? '').trim() === '' }));
  }
  if (a.op === 'strip') {
    const strip = (d: { querySelectorAll(s: string): ArrayLike<PageEl> }, depth: number): void => {
      for (const e of Array.from(d.querySelectorAll('a[href], area[href]'))) e.removeAttribute('href');
      for (const f of Array.from(d.querySelectorAll('iframe, frame'))) {
        let inner: { querySelectorAll(s: string): ArrayLike<PageEl> } | null | undefined = null;
        try {
          inner = f.contentDocument;
        } catch {
          inner = null;
        }
        if (inner && depth < 3) strip(inner, depth + 1);
        else f.remove();
      }
    };
    strip(doc, 0);
    return true;
  }
  const anchors = () => Array.from(doc.querySelectorAll('a[href]'));
  if (a.op === 'contentType') return String((doc as unknown as { contentType?: string }).contentType ?? '');
  if (a.op === 'click') {
    // Only the <a> we were shown (same index, same href).
    const e = anchors()[a.index];
    if (!e || e.tagName !== 'A' || String(e.href ?? '') !== a.href) return false;
    e.click();
    return true;
  }
  if (a.op === 'pdfCandidates') {
    const here = (globalThis as unknown as { location: { href: string } }).location.href;
    const abs = (u: string | null): string => {
      try {
        return u ? new URL(u, here).href : '';
      } catch {
        return '';
      }
    };
    const embeds: string[] = [];
    for (const e of Array.from(doc.querySelectorAll('embed[src], iframe[src], object[data]')).slice(0, 10)) {
      const u = abs(e.getAttribute('src') ?? e.getAttribute('data'));
      if (!u) continue;
      try {
        const f = new URL(u).searchParams.get('file');
        if (f) embeds.push(abs(f));
      } catch {
        // no file parameter
      }
      embeds.push(u);
    }
    const links = anchors().map((e, index) => ({
      index,
      href: String(e.href ?? ''),
      text: String(e.innerText || e.textContent || e.title || e.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 100),
      download: e.hasAttribute('download'),
    })).filter((l) => l.download || /^\s*(last ned|download)\b/i.test(l.text) || /^\s*((vis|åpne|apne|open|view|lagre som|save as)\s+)?pdf\s*$/i.test(l.text)
      || /\.pdf($|[?#])/i.test(l.href)).slice(0, 10);
    return { embeds, links };
  }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), a.ms);
  try {
    const r = await fetch(a.url, { credentials: 'include', signal: ctl.signal, redirect: 'manual' });
    if (r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400)) return { status: r.status, type: '', redirected: true };
    const type = r.headers.get('content-type') || '';
    if (Number(r.headers.get('content-length') || 0) > a.max) return { status: r.status, type, big: true };
    if (/html/i.test(type)) {
      ctl.abort();
      return { status: r.status, type };
    }
    const buf = new Uint8Array(await r.arrayBuffer());
    if (buf.length > a.max) return { status: r.status, type, big: true };
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return { status: r.status, type, b64: btoa(bin), disposition: (r.headers.get('content-disposition') || '').slice(0, 500) };
  } finally {
    clearTimeout(t);
  }
}
const evalOp = <T>(page: HotelPage, a: PageOp, ms = CALL_WAIT_MS): Promise<T> => withTimeout((async () => await page.evaluate(pageOp, a) as T)(), ms);

// The printed PDF (html-print), else MHTML + screenshot (html-snapshot);
// 'error-page' when the tab shows Chrome's error page; null when neither.
// The links' hrefs are dropped first; strict (multiDoc): no print when that
// fails, and no snapshot.
async function printed(page: HotelPage, url: string, ms: number, strict = false): Promise<Omit<Captured, 'host'> | 'error-page' | null> {
  if (page.isClosed()) return null;
  await settle(page, ms);
  if (isErrorPage(pageUrl(page))) return 'error-page';
  // Chrome's error page shows the hotel URL with its token: never print it
  // (checked by its HTML markers too, not only its chrome-error: URL).
  const html = await withTimeout(page.content(), CALL_WAIT_MS).catch(() => null);
  if (html !== null && isErrorPage(pageUrl(page), html)) return 'error-page';
  const stripped = await evalOp(page, { op: 'strip' }).then(() => true, () => false);
  if (strict && !stripped) return null;
  let cdp: Cdp;
  try {
    cdp = await withTimeout(page.context().newCDPSession(page as Page), CALL_WAIT_MS) as unknown as Cdp;
  } catch {
    return null;
  }
  try {
    try {
      const r = await withTimeout(cdp.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true }), CALL_WAIT_MS) as { data: string };
      const pdf = Buffer.from(r.data, 'base64');
      if (isPdf(pdf)) return { kind: 'html-print', files: [{ ext: 'pdf', data: pdf }] };
    } catch {
      // refused (e.g. headful Chrome): the snapshot below
    }
    if (strict) return null;
    try {
      const r = await withTimeout(cdp.send('Page.captureSnapshot', { format: 'mhtml' }), CALL_WAIT_MS) as { data: string };
      if (isErrorPage(pageUrl(page), r.data)) return 'error-page';
      const png = await withTimeout(page.screenshot({ type: 'png', fullPage: true, timeout: ms }), ms + 1000);
      const mhtml = withoutUrl(r.data, [url, pageUrl(page)]);
      return { kind: 'html-snapshot', files: [{ ext: 'mhtml', data: Buffer.from(mhtml, 'utf8') }, { ext: 'png', data: png }] };
    } catch {
      return null;
    }
  } finally {
    await withTimeout(cdp.detach(), CALL_WAIT_MS).catch(() => {});
  }
}

// HTML + screenshot of whatever the tab shows, each if it can be had; the
// HTML without the URL's parts. Chrome's error page: nothing (errorPage).
async function asIs(page: HotelPage, url: string, ms: number): Promise<{ files: CapturedFile[]; errorPage: boolean }> {
  const files: CapturedFile[] = [];
  if (page.isClosed()) return { files, errorPage: false };
  await settle(page, ms);
  if (isErrorPage(pageUrl(page))) return { files, errorPage: true };
  let html: string | null = null;
  try {
    html = await withTimeout(page.content(), CALL_WAIT_MS);
  } catch {
    // none
  }
  if (isErrorPage(pageUrl(page), html)) return { files: [], errorPage: true };
  try {
    files.push({ ext: 'png', data: await withTimeout(page.screenshot({ type: 'png', fullPage: true, timeout: ms }), ms + 1000) });
  } catch {
    // none
  }
  // The screenshot may have caught a load that failed meanwhile.
  if (isErrorPage(pageUrl(page))) return { files: [], errorPage: true };
  if (html !== null) files.push({ ext: 'html', data: Buffer.from(withoutUrl(html, [url, pageUrl(page)]), 'utf8') });
  return { files, errorPage: false };
}

// --- fetching one document -------------------------------------------------------

type Fetched = { pdf: Buffer; type: string; disposition: string } | 'html' | 'tab' | null;
// One document fetched from the hotel page (an allowed URL only): a PDF,
// 'html' (to print in a tab), 'tab' (the fetch failed or was redirected: try
// a guarded tab), null (nothing usable). At most max bytes.
async function fetchDoc(page: HotelPage, url: string, pin: string, ms: number, max = MAX_DOCUMENT_BYTES): Promise<Fetched> {
  if (!allowedUrl(url, pin) || max <= 0) return null;
  let a: FetchAnswer;
  try {
    a = await evalOp<FetchAnswer>(page, { op: 'fetch', url, ms, max }, ms + 1000);
  } catch {
    return 'tab';
  }
  if (!a || typeof a.status !== 'number') return null;
  if (a.redirected) return 'tab';
  if (a.status < 200 || a.status > 299 || a.big) return null;
  if (typeof a.b64 === 'string') {
    const b = Buffer.from(a.b64, 'base64');
    a.b64 = undefined; // not two copies longer than needed
    return isPdf(b) ? { pdf: b, type: String(a.type ?? ''), disposition: String(a.disposition ?? '') } : null;
  }
  return /html/i.test(String(a.type)) ? 'html' : null;
}

type InTab = { kind: 'pdf'; data: Buffer } | { kind: 'html-print'; data: Buffer; links: RawLink[]; base: string } | null;
// One document in a guarded tab of its own: a download, a PDF answer, or
// (not pdfOnly) the page printed (hrefs dropped first) with its links. The
// tab is closed in every case, also when ms runs out (the result is then
// null). A page that ends up off the hotel's site (sameHost: the hotel's
// host; the caller's rule) is dropped. json: its JSON answers are watched
// too (read before the tab closes, at most JSON_READ_MS).
const JSON_READ_MS = 5_000;
async function docInTab(page: HotelPage, url: string, pin: string, ms: number, sameHost: boolean, pdfOnly = false, max = MAX_DOCUMENT_BYTES, json?: JsonPdfs): Promise<InTab> {
  if (!allowedUrl(url, pin, sameHost)) return null;
  const holder: { p: Page | null; done: boolean } = { p: null, done: false };
  const work = docInTabWork(page, url, pin, ms, sameHost, pdfOnly, max, holder, json);
  work.catch(() => {});
  try {
    return await withTimeout(work, ms);
  } catch {
    return null;
  } finally {
    holder.done = true;
    const p = holder.p as Page | null;
    if (p && json) {
      if (!p.isClosed()) await json.pdf(JSON_READ_MS);
      json.unwatch(p);
    }
    if (p && !p.isClosed()) await withTimeout(p.close(), CLOSE_WAIT_MS).catch(() => {});
  }
}

async function docInTabWork(page: HotelPage, url: string, pin: string, ms: number, sameHost: boolean, pdfOnly: boolean, max: number, holder: { p: Page | null; done: boolean }, json?: JsonPdfs): Promise<InTab> {
  const pending = page.context().newPage();
  let p: Page;
  try {
    p = await withTimeout(pending, CALL_WAIT_MS);
  } catch {
    pending.then((x) => withTimeout(x.close(), CLOSE_WAIT_MS).catch(() => {}), () => {});
    return null;
  }
  holder.p = p;
  if (holder.done) return null;
  const downloads: Download[] = [];
  try {
    p.on('download', (d) => downloads.push(d));
    if (!await guard(p, pin)) return null;
    if (json && typeof p.on === 'function') json.watch(p);
    const resp = await p.goto(url, { timeout: ms }).catch(() => null);
    if (!resp) {
      const t0 = Date.now();
      while (downloads.length === 0 && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 100));
    }
    const d = downloads.shift();
    if (d) {
      try {
        if (await withTimeout(d.failure(), CALL_WAIT_MS)) return null;
        const b = readDownloadFile(await withTimeout(d.path(), ms));
        return isPdf(b) && b.length <= max ? { kind: 'pdf', data: b } : null;
      } catch {
        return null;
      } finally {
        await d.delete().catch(() => {});
      }
    }
    if (!resp || !allowedUrl(pageUrl(p), pin, sameHost)) return null;
    const pdf = await pdfFromResponse(resp);
    if (pdf) return pdf.length <= max ? { kind: 'pdf', data: pdf } : null;
    if (pdfOnly || isErrorPage(pageUrl(p))) return null;
    await settle(p, ms);
    if (!allowedUrl(pageUrl(p), pin, sameHost)) return null;
    const links = await evalOp<RawLink[]>(p, { op: 'links' }).catch(() => [] as RawLink[]);
    const base = pageUrl(p);
    const got = await printed(p, url, ms, true);
    if (got && got !== 'error-page' && got.kind === 'html-print' && got.files[0].data.length <= max) return { kind: 'html-print', data: got.files[0].data, links, base };
    return null;
  } finally {
    for (const x of downloads.splice(0)) await x.delete().catch(() => {});
  }
}

// --- a PDF the page embeds or links to (any hotel that shows HTML) ------------

// Other hosts: one look after the settle wait.
export const LINK_WAIT_MS = 0;
export const SLOW_LINK_WAIT_MS = 20_000;
// What pagePdf() leaves of the invoice's time for the print or the
// fallback after it; each try gets at most PAGE_PDF_TRY_MS.
const PRINT_RESERVE_MS = 30_000;
const PAGE_PDF_TRY_MS = 15_000;
const MAX_PAGE_PDF_TRIES = 3;

// Waits up to ms for a PDF the page loads (a download from the click, or a
// PDF answer in any frame).
async function afterClick(tab: HotelTab, click: () => Promise<unknown>, ms: number): Promise<Buffer | null> {
  const inline = withTimeout(tab.page.waitForResponse((r) => /application\/pdf/i.test(r.headers()['content-type'] ?? ''), { timeout: ms }), ms + 1000)
    .then((r) => pdfFromResponse(r), () => null);
  inline.catch(() => {});
  try {
    if (await withTimeout(click(), CALL_WAIT_MS) === false) return null;
  } catch {
    return null;
  }
  const viaDownload = fromDownload(tab, ms);
  const first = await Promise.race([viaDownload.then((d) => ({ d })), inline.then((b) => ({ b }))]);
  if ('b' in first && first.b) return first.b;
  const d = 'd' in first ? first.d : await viaDownload;
  if (typeof d !== 'string') return d;
  return await inline;
}

// The invoice as a PDF from an HTML hotel page on the pinned site: the page
// itself being a PDF (Chrome's viewer), an embedded PDF, else a download
// link (<a> only). Links with an http(s) href are fetched (a GET with the
// page's cookies, never a redirect followed); only a link whose href is a
// blob: of the hotel's own site is clicked. Never an action-like link
// (looksLikeAction, hard core: these are download-like). null when none.
export async function pagePdf(tab: HotelTab, linkWaitMs: number, loadMs: number, deadline: number): Promise<Buffer | null> {
  const page = tab.page;
  const pin = tab.url;
  if (page.isClosed()) return null;
  await settle(page, loadMs);
  if (isErrorPage(pageUrl(page)) || !allowedUrl(pageUrl(page), pin)) return null;
  const left = () => deadline - Date.now() - PRINT_RESERVE_MS;
  const tryMs = () => Math.min(PAGE_PDF_TRY_MS, left());
  const secrets = [pin, pageUrl(page)];
  // The tab shows a PDF itself (Chrome's viewer) but its answer was not
  // seen (a tab the bank opened may report it before we watch it): fetched
  // again with the page's cookies.
  if (/application\/pdf/i.test(await evalOp<string>(page, { op: 'contentType' }).catch(() => '')) && left() > 3000) {
    const f = await fetchDoc(page, pageUrl(page), pin, tryMs());
    if (f !== null && typeof f === 'object') return f.pdf;
  }
  const empty: Candidates = { embeds: [], links: [] };
  const until = Date.now() + Math.min(linkWaitMs, Math.max(0, left()));
  let c = empty;
  for (;;) {
    c = await evalOp<Candidates>(page, { op: 'pdfCandidates' }).catch(() => empty);
    if (!c || !Array.isArray(c.embeds) || !Array.isArray(c.links)) c = empty;
    if (c.embeds.length > 0 || c.links.length > 0 || Date.now() >= until || page.isClosed()) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  let tries = 0;
  let skipped = 0;
  const fetched = async (url: string): Promise<Buffer | null> => {
    const f = await fetchDoc(page, url, pin, tryMs());
    if (f !== null && typeof f === 'object') return f.pdf;
    if (f !== 'tab' || left() < 3000) return null;
    const t = await docInTab(page, url, pin, tryMs(), false, true, MAX_DOCUMENT_BYTES, tab.json);
    return t && t.kind === 'pdf' ? t.data : null;
  };
  for (const u of [...new Set(c.embeds)]) {
    if (tries >= MAX_PAGE_PDF_TRIES || left() < 3000) return null;
    if (!allowedUrl(u, pin)) continue;
    if (looksLikeAction('', u, secrets, true)) {
      skipped++;
      continue;
    }
    tries++;
    const b = await fetched(u);
    if (b) return b;
  }
  for (const l of c.links) {
    if (tries >= MAX_PAGE_PDF_TRIES || left() < 3000) return null;
    const href = String(l.href ?? '');
    if (/^https?:/i.test(href)) {
      if (!allowedUrl(href, pin)) continue;
      if (looksLikeAction(String(l.text), href, secrets, true)) {
        skipped++;
        continue;
      }
      tries++;
      const b = await fetched(href);
      if (b) return b;
      continue;
    }
    // A blob: link of the hotel's own site (made by its scripts): clicked.
    const inner = href.startsWith('blob:') ? href.slice(5) : '';
    if (inner === '' || !allowedUrl(inner, pin)) continue;
    if (HARD_ACTION_TEXT.test(withoutUrl(String(l.text), secrets))) {
      skipped++;
      continue;
    }
    tries++;
    const b = await afterClick(tab, () => evalOp(page, { op: 'click', index: l.index, href }), tryMs());
    if (b) return b;
  }
  logSkipped(hostOf(pin), skipped);
  return null;
}

// How many links were skipped as possible actions: a count and the host, never a URL.
function logSkipped(host: string, n: number): void {
  if (n > 0) console.log(`bank-worker: eFaktura ${host}: ${n} link(s) skipped as possible actions`);
}

// --- multiDoc -----------------------------------------------------------------

export const MAX_DOCUMENTS = 20;
// All documents of one invoice together (the worker's heap is small).
export const MAX_INVOICE_BYTES = 60 * 1024 * 1024;
export const MAIN_TITLE = 'Faktura side';
// Each document gets at most DOC_WAIT_MS, and none is started with less
// than MIN_DOC_MS left before the deadline.
export const DOC_WAIT_MS = 20_000;
const MIN_DOC_MS = 5_000;
const MAX_TITLE = 80;

export type CapturedDoc = { title: string; kind: 'pdf' | 'html-print'; data: Buffer };
export type DocLink = { url: string; title: string };

const noHash = (u: URL): string => {
  const c = new URL(u.href);
  c.hash = '';
  return c.href;
};

// A link text fit for a title: one line, at most MAX_TITLE characters,
// without the URLs' secret parts.
export function docTitle(text: string, secrets: string[]): string {
  const t = withoutUrl(String(text ?? '').replace(/\s+/g, ' ').trim(), secrets).slice(0, MAX_TITLE).trim();
  return t === '' ? 'Dokument' : t;
}

// The links worth saving as documents: on the pinned hotel host (scheme,
// host and port of `pin`); not the page itself again (`self`, same path and
// query); not already in `seen` (each one taken is added); deduped by URL
// without the hash; never an action-like one (looksLikeAction; a .pdf link
// or pdfOnly: the hard core), counted in counter.skipped; with pdfOnly only
// hrefs ending in .pdf. Titles without the token parts of the
// hotel URL or of the link's own URL.
export function docLinks(pin: string, self: string, raw: RawLink[], seen: Set<string>, secrets: string[], pdfOnly = false, counter: { skipped: number } = { skipped: 0 }): DocLink[] {
  let selfKey = '';
  try {
    selfKey = noHash(new URL(self));
  } catch {
    // none
  }
  const out: DocLink[] = [];
  for (const l of Array.isArray(raw) ? raw : []) {
    let u: URL;
    try {
      u = new URL(String(l?.href ?? ''));
    } catch {
      continue;
    }
    if (!allowedUrl(u.href, pin, true)) continue;
    const key = noHash(u);
    if (l?.empty || key === selfKey || seen.has(key)) continue;
    if (pdfOnly && !/\.pdf$/i.test(u.pathname)) continue;
    const own = [...secrets, u.href, String(l?.href ?? '')];
    if (looksLikeAction(String(l?.text ?? ''), u.href, own, pdfOnly || /\.pdf$/i.test(u.pathname))) {
      counter.skipped++;
      continue;
    }
    seen.add(key);
    out.push({ url: key, title: docTitle(String(l?.text ?? ''), own) });
  }
  return out;
}

// Hotels whose documents are visDokument.pdf?index=0,1,… beside the invoice
// page (edok.ec.evry.com; the fake bank's /hotel-multi/).
const VIS_DOKUMENT_HOSTS = ['edok.ec.evry.com'];
function visDokument(pin: string): boolean {
  const host = hostOf(pin);
  if (host === FAKE_HOST) return new URL(pin).pathname.startsWith('/hotel-multi/');
  return onHost(host, VIS_DOKUMENT_HOSTS);
}

// The file name of a Content-Disposition header (filename*= or filename=),
// without its folder and extension, underscores as spaces, without control or file-system
// characters; '' when none.
export function dispositionName(cd: string): string {
  const h = String(cd ?? '');
  let name = '';
  const star = /filename\*\s*=\s*([^;]*)/i.exec(h);
  if (star) {
    const v = star[1].trim().replace(/^"(.*)"$/, '$1');
    const m = /^[^']*'[^']*'(.*)$/.exec(v);
    try {
      name = decodeURIComponent(m ? m[1] : v);
    } catch {
      name = '';
    }
  }
  if (name === '') {
    const m = /(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(h);
    name = m ? (m[1] ?? m[2] ?? '') : '';
  }
  return name.replace(/^.*[\\/]/, '').replace(/\.[A-Za-z0-9]{1,5}\s*$/, '')
    .replace(/[\u0000-\u001f\u007f<>:"|?*\\/_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// A file name that says nothing about the document: dokument, document,
// file, fil, faktura, invoice, pdf, download, vedlegg (each maybe with a
// number), or just a number.
export function genericDocName(name: string): boolean {
  return /^(?:(?:dokument|document|doc|file|fil|faktura|invoice|pdf|download|vedlegg|attachment)[\s_-]*\d*|\d+)$/i.test(String(name ?? '').trim());
}

// The titles of the edok hotel's visDokument.pdf series: the document's file
// name (names[i], '' when none), unless it is generic (genericDocName) or
// the same name came for another document of the series: then the i-th
// href="" section link's text (sections[i]) in page order, else the name,
// else "Dokument <n>".
export function seriesTitles(names: string[], sections: string[]): string[] {
  const key = (n: string) => n.toLowerCase();
  return names.map((name, i) => {
    const vague = name === '' || genericDocName(name) || names.filter((n) => key(n) === key(name)).length > 1;
    if (!vague) return name;
    const section = sections[i] ?? '';
    if (section !== '') return section;
    return name !== '' ? name : `Dokument ${i + 1}`;
  });
}

// The multiDoc capture: the page printed (strict: hrefs dropped), then
// the edok hotel's visDokument.pdf series (visDokument()), else its
// links on the hotel host (never href=""), each a document: a PDF as it is, an HTML page
// printed in a guarded tab of its own plus the .pdf links of that page (one
// level deep). At most MAX_DOCUMENTS and MAX_INVOICE_BYTES, none started
// past the deadline. The URLs (and their tokens) are never stored: titles
// are link texts without them. null when the page cannot be printed (the
// caller falls back).
async function captureMulti(tab: HotelTab, loadMs: number, deadline: number): Promise<Captured | 'error-page' | null> {
  const page = tab.page;
  const pin = tab.url;
  const host = hostOf(pin);
  if (page.isClosed()) return null;
  await settle(page, loadMs);
  if (isErrorPage(pageUrl(page))) return 'error-page';
  const here = pageUrl(page) || pin;
  if (!allowedUrl(here, pin, true)) return null;
  const secrets = [pin, here];
  const links = await evalOp<RawLink[]>(page, { op: 'links' }).catch(() => [] as RawLink[]);
  const main = await printed(page, pin, loadMs, true);
  if (main === 'error-page') return 'error-page';
  if (!main) return null;
  const docs: CapturedDoc[] = [{ title: MAIN_TITLE, kind: 'html-print', data: main.files[0].data }];
  let bytes = docs[0].data.length;
  const seen = new Set<string>();
  for (const u of [here, pin]) {
    try {
      seen.add(noHash(new URL(u)));
    } catch {
      // not a URL
    }
  }
  const counter = { skipped: 0 };
  let missed = 0;
  const left = () => deadline - Date.now();
  const budget = () => Math.max(1000, Math.min(DOC_WAIT_MS, left() - 2000));
  const room = () => MAX_INVOICE_BYTES - bytes;
  const stop = () => docs.length >= MAX_DOCUMENTS || left() < MIN_DOC_MS || page.isClosed() || room() <= 0;
  const add = (title: string, kind: CapturedDoc['kind'], data: Buffer): void => {
    docs.push({ title, kind, data });
    bytes += data.length;
  };
  // edok.ec.evry.com: its section links have href="" and a script opens each
  // document in a popup (visDokument.pdf?index=i beside the invoice page):
  // fetched in turn (no click, no popup) until an answer is not a PDF.
  // When that gives documents, the page's other links are not followed.
  let series = 0;
  const names: string[] = [];
  const sectionTitles: string[] = [];
  if (visDokument(pin)) {
    const sections = (Array.isArray(links) ? links : []).filter((l) => l?.empty).map((l) => String(l?.text ?? ''));
    for (let i = 0; ; i++) {
      if (stop()) {
        missed++;
        break;
      }
      let url: string;
      try {
        url = new URL(`visDokument.pdf?index=${i}`, here).href;
      } catch {
        break;
      }
      if (!allowedUrl(url, pin, true)) break;
      const f = await fetchDoc(page, url, pin, budget(), Math.min(MAX_DOCUMENT_BYTES, room()));
      if (f === null || typeof f !== 'object' || !/application\/pdf/i.test(f.type)) break;
      const own = [...secrets, url];
      const name = dispositionName(f.disposition);
      names.push(name === '' ? '' : docTitle(name, own));
      sectionTitles.push(sections[i] && sections[i].trim() !== '' ? docTitle(sections[i], own) : '');
      add('', 'pdf', f.pdf);
      series++;
    }
    seriesTitles(names, sectionTitles).forEach((t, i) => { docs[1 + i].title = t; });
  }
  const level1 = series > 0 ? [] : docLinks(pin, here, links, seen, secrets, false, counter);
  for (const [i, l] of level1.entries()) {
    if (stop()) {
      missed += level1.length - i;
      break;
    }
    const f = await fetchDoc(page, l.url, pin, budget(), Math.min(MAX_DOCUMENT_BYTES, room()));
    if (f !== null && typeof f === 'object') {
      add(l.title, 'pdf', f.pdf);
      continue;
    }
    const t = f === null || stop() ? null : await docInTab(page, l.url, pin, budget(), true, false, Math.min(MAX_DOCUMENT_BYTES, room()));
    if (t === null) {
      missed++;
      continue;
    }
    if (t.kind === 'pdf') {
      add(l.title, 'pdf', t.data);
      continue;
    }
    add(l.title, 'html-print', t.data);
    // One level deeper: only the .pdf links of this page.
    for (const l2 of docLinks(pin, t.base, t.links, seen, [...secrets, l.url, t.base], true, counter)) {
      if (stop()) {
        missed++;
        break;
      }
      const f2 = await fetchDoc(page, l2.url, pin, budget(), Math.min(MAX_DOCUMENT_BYTES, room()));
      if (f2 !== null && typeof f2 === 'object') add(l2.title, 'pdf', f2.pdf);
      else missed++;
    }
  }
  logSkipped(host, counter.skipped);
  const notes = [...(missed > 0 ? [NOTES.someMissing] : []), ...(counter.skipped > 0 ? [NOTES.someSkipped] : [])];
  const note = notes.length > 0 ? { note: notes.join(' ') } : {};
  if (docs.length === 1) return { kind: 'html-print', host, files: main.files, ...note };
  return { kind: 'html-print', host, files: [], documents: docs, ...note };
}

// The deadline when the caller gives none (jobs.ts passes its own: the
// invoice's time limit less a margin).
const DEFAULT_DEADLINE_MS = 100_000;

export async function captureHotel(tab: HotelTab, opts: CaptureOptions = {}): Promise<Captured> {
  const host = hostOf(tab.url);
  const downloadMs = opts.downloadMs ?? DOWNLOAD_WAIT_MS;
  const loadMs = opts.loadMs ?? LOAD_WAIT_MS;
  const deadline = opts.deadline ?? Date.now() + DEFAULT_DEADLINE_MS;
  let note: string = NOTES.noHandler;
  const handler = handlerFor(tab.url);
  // Any hotel: a download, or the tab's own answer being a PDF, wins.
  if (handler !== 'pdfDownload') {
    const early = await firstPdf(tab, opts.earlyDownloadMs ?? EARLY_DOWNLOAD_MS);
    if (typeof early !== 'string') return { kind: 'pdf', host, files: [{ ext: 'pdf', data: early }] };
  }
  if (handler === 'pdfDownload') {
    const got = await firstPdf(tab, downloadMs);
    if (typeof got !== 'string') return { kind: 'pdf', host, files: [{ ext: 'pdf', data: got }] };
    note = got;
  }
  // From here on we act on the page: it may not go to a bank host or off
  // the hotel's site. A page that is not on it any more is left alone.
  // A tab the bank opened may still be about:blank: its first page first.
  if (!tab.page.isClosed()) await tab.page.waitForLoadState('domcontentloaded', { timeout: Math.min(loadMs, 10_000) }).catch(() => {});
  const onSite = allowedUrl(pageUrl(tab.page), tab.url);
  const guarded = onSite && !tab.page.isClosed() && await guard(tab.page, tab.url);
  if (handler === 'multiDoc' && guarded) {
    const got = await captureMulti(tab, loadMs, deadline);
    if (got === 'error-page') return { kind: 'none', host, note: NOTES.notLoaded, files: [] };
    if (got) return got;
    note = NOTES.printFailed;
  }
  // An HTML page: a PDF in its JSON answers (Compello: once it settled), a
  // PDF it embeds or links to, else printed (htmlPrint) or as it is.
  if (handler !== 'multiDoc' && guarded) {
    const fromJson = async (): Promise<Buffer | null> => {
      if (!tab.json) return null;
      if (!tab.page.isClosed()) await settle(tab.page, loadMs);
      return tab.json.pdf(Math.max(0, Math.min(SETTLE_MS, deadline - Date.now() - PRINT_RESERVE_MS)));
    };
    const json = await fromJson();
    if (json) return { kind: 'pdf', host, files: [{ ext: 'pdf', data: json }] };
    const linkWait = opts.linkWaitMs ?? (onHost(host, SLOW_LINK_HOSTS) || (host === FAKE_HOST && new URL(tab.url).pathname.startsWith('/hotel-spa/')) ? SLOW_LINK_WAIT_MS : LINK_WAIT_MS);
    const pdf = await pagePdf(tab, linkWait, loadMs, deadline) ?? await fromJson();
    if (pdf) return { kind: 'pdf', host, files: [{ ext: 'pdf', data: pdf }] };
  }
  if (isBankHost(pageUrl(tab.page))) return { kind: 'none', host, note: NOTES.offSite, files: [] };
  // No PDF on the page: print it (what the owner does by hand), for any hotel
  // on its own site; the none snapshot only when printing is not possible.
  if (handler === 'htmlPrint' || guarded) {
    // Strict outside the known HTML hotels: no print unless the links (which
    // may carry the token) could be dropped first.
    const got = await printed(tab.page, tab.url, loadMs, handler !== 'htmlPrint');
    if (got === 'error-page') return { kind: 'none', host, note: NOTES.notLoaded, files: [] };
    if (got) return { ...got, host };
    note = NOTES.printFailed;
  }
  const seen = await asIs(tab.page, tab.url, loadMs);
  return { kind: 'none', host, note: seen.errorPage ? NOTES.notLoaded : note, files: seen.files };
}
