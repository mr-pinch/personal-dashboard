// The worker's link to bank-chrome: one CDP connection and one page per
// bank connection, plus network capture on that page. connectionPage() needs
// a live Chrome (exercised by test/e2e-test.sh); capture() is unit-tested
// with a fake page.
//
// Capture: every finished or failed request appends {time, method, url,
// status, size} to <data>/traffic/worker-<connection>-YYYY-MM-DD.jsonl (kept
// 90 days). With debug on, request/response bodies also go to
// <data>/debug/worker-<connection>-YYYY-MM-DD.jsonl (kept 3 days); this is
// our own listener, since connectOverCDP contexts can't use recordHar.
//
// Typed input, two layers:
// - Pause: from input-needed until the main frame has loaded a new document
//   after the input (the page's `load` event; same-document navigations
//   such as pushState or a hash change do not count), requests are marked
//   unrecorded when they start: no debug line, URL logged without query.
// - Redaction: while the job runs, its typed values (as typed and URL/form
//   encoded) are replaced by [redacted] in every traffic and debug line; a
//   response body containing one is dropped.
//
// Per-connection capture options (setCaptureOptions(), main.ts sets them
// for every connection before connecting: the fnr, plus the explore extras):
// requestBodies false = no request body is ever written (requestBody null,
// requestBodyOmitted true); redactHeaderValues (on by default) = Cookie,
// Set-Cookie and Authorization values become <redacted> (names kept);
// textBodiesOnly = a response body that is not
// text (text/*, JSON, XML, JS, form; by content-type) is not written, only
// its content-type and length; redactValues = values redacted like typed
// ones for the worker's lifetime (the fødselsnummer), in more forms
// (redact.ts permanentValues(): 6+5 written forms, base64/base64url), JWTs
// whose payload holds one become <redacted>, and a UTF-8 response body has
// them replaced instead of being dropped (a non-UTF-8 one is dropped);
// redactTokens (on by default, every connection) = every JWT and
// token/secret-named value becomes <redacted> (redact.ts redactTokens()),
// in lines and text bodies.
import dns from 'node:dns/promises';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import v8 from 'node:v8';
import { chromium } from 'playwright-core';
import type { Page, Request } from 'playwright-core';
import type { Recording } from './jobs.ts';
import { bufferContains, permanentValues, redactJwts, redactJwtsDeep, redactString, redactTokens, redactTokensDeep, redactValue } from './redact.ts';
import { DEBUG_KEEP_DAYS, TRAFFIC_KEEP_DAYS, pruneDaily } from './prune.ts';

// downloadsDir: the downloads volume shared with bank-chrome (same path in
// both containers). Playwright has Chrome save downloads into its artifacts
// dir and reads them from there itself, so over CDP that dir must be one
// both containers see: <downloadsDir>/<connection>, emptied at connect.
// Unset: Playwright's own temp dir (downloads cannot be read then).
export type BrowserOptions = { dataDir?: string; debug?: boolean; host?: string; downloadsDir?: string };

// Removes everything in <downloadsDir>/<connection> (symlinks themselves,
// never what they point to); after each eFaktura.
export function emptyDownloadsDir(downloadsDir: string, connection: string): void {
  const dir = path.join(downloadsDir, connection);
  let names: string[];
  try {
    if (!fs.lstatSync(dir).isDirectory()) return;
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
}

export function downloadsDirFor(downloadsDir: string, connection: string): string {
  const dir = path.join(downloadsDir, connection);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const MAX_DEBUG_BODY = 1024 * 1024;

type RecState = { paused: boolean; resumeOnLoad: boolean; typed: Set<string> };
const rec = new Map<string, RecState>();
function recState(connection: string): RecState {
  let s = rec.get(connection);
  if (!s) {
    s = { paused: false, resumeOnLoad: false, typed: new Set() };
    rec.set(connection, s);
  }
  return s;
}

export function pauseRecording(connection: string): void {
  const s = recState(connection);
  s.paused = true;
  s.resumeOnLoad = false;
}

export function resumeRecording(connection: string): void {
  const s = recState(connection);
  s.paused = false;
  s.resumeOnLoad = false;
}

// Stays paused until the main frame next loads a new document.
export function resumeRecordingAfterNavigation(connection: string): void {
  const s = recState(connection);
  if (s.paused) s.resumeOnLoad = true;
}

export type CaptureOptions = { requestBodies: boolean; redactHeaderValues: boolean; textBodiesOnly: boolean; redactTokens: boolean; redactValues: string[] };
type ActiveOptions = CaptureOptions & { permanent: string[] }; // permanentValues(redactValues)
const DEFAULT_CAPTURE: ActiveOptions = { requestBodies: true, redactHeaderValues: true, textBodiesOnly: false, redactTokens: true, redactValues: [], permanent: [] };
const captureOpts = new Map<string, ActiveOptions>();

export function setCaptureOptions(connection: string, opts: Partial<CaptureOptions>): void {
  const o = { ...DEFAULT_CAPTURE, ...opts };
  const redactValues = o.redactValues.filter((v) => v !== '');
  captureOpts.set(connection, { ...o, redactValues, permanent: permanentValues(redactValues) });
}

function captureOptions(connection: string): ActiveOptions {
  return captureOpts.get(connection) ?? DEFAULT_CAPTURE;
}

function contentType(h: Record<string, string> | null): string | null {
  for (const [k, v] of Object.entries(h ?? {})) if (k.toLowerCase() === 'content-type') return v;
  return null;
}

function isTextType(ct: string | null): boolean {
  const mime = (ct ?? '').split(';')[0].trim().toLowerCase();
  return mime.startsWith('text/') || /(json|xml|javascript|ecmascript|x-www-form-urlencoded)$/.test(mime);
}

const SECRET_HEADERS = new Set(['cookie', 'set-cookie', 'authorization']);
const HEADER_REDACTED = '<redacted>';

function redactHeaders(h: Record<string, string> | null): Record<string, string> | null {
  if (!h) return h;
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, SECRET_HEADERS.has(k.toLowerCase()) ? HEADER_REDACTED : v]));
}

// The body as text, or null when it is not valid UTF-8.
function utf8(buf: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

export const recording: Recording = {
  pause: pauseRecording,
  resume: resumeRecording,
  resumeAfterNavigation: resumeRecordingAfterNavigation,
  addTyped: (connection, value) => { if (value !== '') recState(connection).typed.add(value); },
  forgetTyped: (connection) => { recState(connection).typed.clear(); },
};

// Analytics on allowlisted (first-party) hosts: blocked in the page, with
// path patterns per implementation.
export async function blockRoutes(page: Page, patterns: (string | RegExp)[]): Promise<void> {
  for (const p of patterns) await page.route(p, (route) => route.abort('blockedbyclient'));
}

// Playwright keeps every Request, Response and Route it has reported to a
// listener (page.on('request'), capture(), the storebrand Observer) for as
// long as the browser context lives, up to 10000 of each kind; only past
// that does it drop the oldest tenth. Our context is Chrome's default one
// and lives as long as the worker, and each object costs ~20 KB of heap
// (headers, timing, promises). So every keepalive reload added a couple of
// MB, until the worker hit its 256 MB heap limit long before 10000. This
// lowers the limit for every kind to MAX_PLAYWRIGHT_OBJECTS; the objects
// dropped are the oldest, long since logged. We use no element or JS handles,
// which share the limit. The knob is Playwright-internal (exported as
// setMaxDispatchersForTest): false when it is gone (test/browser.test.ts
// fails on that after an upgrade).
export const MAX_PLAYWRIGHT_OBJECTS = 1000;

export function capPlaywrightObjects(max = MAX_PLAYWRIGHT_OBJECTS): boolean {
  try {
    const core = createRequire(import.meta.url)('playwright-core/lib/coreBundle') as { server?: { setMaxDispatchersForTest?: unknown } };
    const set = core.server?.setMaxDispatchersForTest;
    if (typeof set !== 'function') return false;
    set(max);
    return true;
  } catch {
    return false;
  }
}

// `bank-worker: memory heap 52/256 MB (20%), rss 150 MB`; " - high" from 75%.
export function memoryLine(mem: { heapUsed: number; rss: number } = process.memoryUsage(), limit = v8.getHeapStatistics().heap_size_limit): string {
  const mb = (n: number) => Math.round(n / 1048576);
  const pct = Math.round((100 * mem.heapUsed) / limit);
  return `bank-worker: memory heap ${mb(mem.heapUsed)}/${mb(limit)} MB (${pct}%), rss ${mb(mem.rss)} MB${pct >= 75 ? ' - high' : ''}`;
}

export async function connectionPage(connection: string, index: number, opts: BrowserOptions = {}): Promise<Page> {
  // The alias exists on pd-bank-browser only, where Chrome's DevTools
  // listens. Chrome refuses a DevTools Host header that is not an IP.
  const host = opts.host ?? process.env.PD_BANK_CHROME_HOST ?? 'bank-chrome-browser';
  const { address } = await dns.lookup(host, { family: 4 });
  const artifactsDir = opts.downloadsDir ? downloadsDirFor(opts.downloadsDir, connection) : undefined;
  const browser = await chromium.connectOverCDP(`http://${address}:${9300 + index}`, artifactsDir ? { artifactsDir } : {});
  try {
    const context = browser.contexts()[0] ?? await browser.newContext();
    const page = context.pages()[0] ?? await context.newPage();
    // Every page of the connection is recorded, also tabs and popups the
    // bank opens (eFaktura hotels, BankID windows); capture() is once per page.
    const rec = (p: unknown) => capture(p as CapturePage, connection, opts.dataDir ?? '/bank-data', opts.debug === true);
    for (const p of context.pages()) rec(p);
    context.on('page', rec);
    return page;
  } catch (e) {
    await browser.close().catch(() => {});
    throw e;
  }
}

// --- clearing (sign out of all banks) -------------------------------------

// Allowlist hosts -> origins to clear, https and http. `*.domain` gives
// only the domain itself: CDP has no wildcard. The subdomains actually used
// are in seenOrigins() (every origin capture() saw on this connection's
// pages this worker lifetime); originsToClear() is both.
export function clearOrigins(hosts: string[]): string[] {
  const out = new Set<string>();
  for (const h of hosts) {
    const host = h.trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
    if (host === '' || host.includes('*') || host.includes('/')) continue;
    out.add(`https://${host}`);
    out.add(`http://${host}`);
  }
  return [...out];
}

const seen = new Map<string, Set<string>>(); // connection -> origins seen

function noteOrigin(connection: string, url: string): void {
  let origin: string;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return;
    origin = u.origin;
  } catch {
    return;
  }
  let set = seen.get(connection);
  if (!set) seen.set(connection, (set = new Set()));
  set.add(origin);
}

export function seenOrigins(connection: string): string[] {
  return [...(seen.get(connection) ?? [])];
}

export function originsToClear(connection: string, hosts: string[]): string[] {
  return [...new Set([...clearOrigins(hosts), ...seenOrigins(connection)])];
}

// The parts of Playwright's Page that clearBrowserData() uses.
export type ClearPage = {
  context(): { newCDPSession(page: never): Promise<{ send(method: string, params?: object): Promise<unknown>; detach(): Promise<void> }> };
};

// All cookies and the cache of this connection's Chrome, plus every kind of
// storage for each origin (from originsToClear()).
export async function clearBrowserData(page: ClearPage, origins: string[]): Promise<void> {
  const cdp = await page.context().newCDPSession(page as never);
  try {
    await cdp.send('Network.clearBrowserCookies');
    await cdp.send('Network.clearBrowserCache');
    for (const origin of origins) {
      await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
    }
  } finally {
    await cdp.detach().catch(() => {});
  }
}

// A fresh about:blank page for the connection (capture attached), after
// which every other page of the context is closed: that drops
// sessionStorage and stops anything still driving the old pages. The fresh
// page is opened first so the browser never has zero pages.
export type PageContext<P> = { newPage(): Promise<P>; pages(): P[] };
// adopt(fresh) runs before the old pages close (so the caller has switched
// over before their close events fire).
export async function replacePage<P extends { close(): Promise<void> }>(
  context: PageContext<P>, connection: string, opts: BrowserOptions, adopt: (fresh: P) => void,
): Promise<P> {
  const fresh = await context.newPage();
  capture(fresh as unknown as CapturePage, connection, opts.dataDir ?? '/bank-data', opts.debug === true);
  adopt(fresh);
  for (const p of context.pages()) {
    if (p !== fresh) await p.close().catch(() => {});
  }
  return fresh;
}

// --- capture ------------------------------------------------------------

// The parts of Playwright's Page and Request that capture() uses.
export type CaptureRequest = Pick<Request, 'method' | 'url' | 'postData' | 'failure' | 'allHeaders'> & {
  response(): Promise<{ status(): number; body(): Promise<Buffer>; allHeaders(): Promise<Record<string, string>> } | null>;
  sizes(): Promise<{ responseBodySize: number }>;
};
export type CapturePage = {
  on(event: 'request' | 'requestfinished' | 'requestfailed', f: (r: CaptureRequest) => void): unknown;
  on(event: 'load', f: () => void): unknown;
};

const pruned = new Map<string, string>(); // dir -> day last pruned

function appendDaily(dir: string, connection: string, keepDays: number, line: unknown): void {
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  fs.mkdirSync(dir, { recursive: true });
  if (pruned.get(dir) !== day) {
    pruned.set(dir, day);
    pruneDaily(dir, keepDays, now.getTime());
  }
  fs.appendFileSync(path.join(dir, `worker-${connection}-${day}.jsonl`), JSON.stringify(line) + '\n');
}

function withoutQuery(url: string): string {
  const i = url.search(/[?#]/);
  return i === -1 ? url : url.slice(0, i) + '?[paused]';
}

const captured = new WeakSet<object>();

export function capture(page: CapturePage, connection: string, dataDir: string, debug: boolean): void {
  if (captured.has(page)) return; // never stack listeners on one page
  captured.add(page);
  const trafficDir = path.join(dataDir, 'traffic');
  const debugDir = path.join(dataDir, 'debug');
  const unrecorded = new WeakSet<CaptureRequest>();
  // Typed values known when the request started: still redacted if the job
  // (and with it the recorder's list) ends before the request finishes.
  const typedAtStart = new WeakMap<CaptureRequest, string[]>();
  const st = recState(connection);

  page.on('request', (req: CaptureRequest) => {
    noteOrigin(connection, req.url());
    if (st.paused) unrecorded.add(req);
    if (st.typed.size > 0) typedAtStart.set(req, [...st.typed]);
  });
  // `load` fires only when a new document has loaded in the main frame.
  page.on('load', () => {
    if (st.resumeOnLoad) resumeRecording(connection);
  });

  const log = async (req: CaptureRequest, failed: boolean): Promise<void> => {
    const opts = captureOptions(connection);
    const paused = st.paused || unrecorded.has(req);
    const jobTyped = new Set([...st.typed, ...(typedAtStart.get(req) ?? [])]);
    const typed = new Set([...jobTyped, ...opts.permanent]);
    const redactLine = (v: unknown) => redactValue(redactJwtsDeep(opts.redactTokens ? redactTokensDeep(v) : v, opts.redactValues), typed);
    const resp = failed ? null : await req.response().catch(() => null);
    const size = failed ? null : await req.sizes().then((s) => s.responseBodySize, () => null);
    const line: Record<string, unknown> = {
      time: new Date().toISOString(),
      method: req.method(),
      url: paused ? withoutQuery(req.url()) : req.url(),
      status: resp?.status() ?? null,
      size,
    };
    if (failed) line.failure = req.failure()?.errorText ?? 'failed';
    appendDaily(trafficDir, connection, TRAFFIC_KEEP_DAYS, redactLine(line));

    if (!debug || paused || failed) return;
    const respHeaders = resp ? await resp.allHeaders().catch(() => null) : null;
    let body = resp ? await resp.body().catch(() => null) : null;
    let bodyRedacted = false;
    let omitted: Record<string, unknown> = {};
    if (body && opts.textBodiesOnly && !isTextType(contentType(respHeaders))) {
      omitted = { responseBodyOmitted: true, responseContentType: contentType(respHeaders), responseBodyLength: body.length };
      body = null;
    }
    if (body && bufferContains(body.subarray(0, MAX_DEBUG_BODY), jobTyped)) {
      body = null;
      bodyRedacted = true;
    }
    // Whole body, before truncation: no value is cut in two at the limit.
    if (body && (opts.redactValues.length > 0 || opts.redactTokens)) {
      const text = utf8(body);
      if (text !== null) {
        const tokensOut = opts.redactTokens ? redactTokens(text) : text;
        const out = redactString(redactJwts(tokensOut, opts.redactValues), opts.permanent);
        if (out !== text) body = Buffer.from(out, 'utf8');
      } else if (bufferContains(body, opts.permanent)) {
        body = null;
        bodyRedacted = true;
      }
    }
    const headers = (h: Record<string, string> | null) => (opts.redactHeaderValues ? redactHeaders(h) : h);
    appendDaily(debugDir, connection, DEBUG_KEEP_DAYS, redactLine({
      ...line,
      requestHeaders: headers(await req.allHeaders().catch(() => null)),
      requestBody: opts.requestBodies ? req.postData() : null,
      ...(opts.requestBodies ? {} : { requestBodyOmitted: true }),
      responseHeaders: headers(respHeaders),
      responseBodyBase64: body ? body.subarray(0, MAX_DEBUG_BODY).toString('base64') : null,
      responseBodyTruncated: body ? body.length > MAX_DEBUG_BODY : false,
      responseBodyRedacted: bodyRedacted,
      ...omitted,
    }));
  };
  const onError = () => console.error(`bank-worker: traffic capture failed (${connection})`);
  page.on('requestfinished', (req: CaptureRequest) => { log(req, false).catch(onError); });
  page.on('requestfailed', (req: CaptureRequest) => { log(req, true).catch(onError); });
}
