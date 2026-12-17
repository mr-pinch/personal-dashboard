import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonPdfs, MAX_DOCUMENTS, MAX_INVOICE_BYTES, allowedUrl, captureHotel, dispositionName, docLinks, genericDocName, seriesTitles, largestPdfInJson, looksLikeAction, handlerFor, hostOf, isErrorPage, openHotelTab, openHotelUrl, pdfFromResponse, readDownloadFile, sameSite, secretParts, withoutUrl } from '../src/efaktura-sites.ts';
import type { HotelPage, HotelTab, TabDownload, TabResponse } from '../src/efaktura-sites.ts';

test('handlerFor: by host (and the fake bank by path)', () => {
  assert.equal(handlerFor('https://fair24.no/x/y?t=1'), 'pdfDownload');
  assert.equal(handlerFor('https://www.fair24.no/x'), 'pdfDownload');
  assert.equal(handlerFor('https://e-faktura1.stralfors.net/a'), 'pdfDownload');
  assert.equal(handlerFor('https://efaktura.mastercard.no/a'), 'htmlPrint');
  assert.equal(handlerFor('https://edi.hatteland.com/a'), 'pdfDownload');
  assert.equal(handlerFor('http://fakebank.test/hotel-pdf/fake-ef-1'), 'pdfDownload');
  assert.equal(handlerFor('http://fakebank.test/hotel-html/fake-ef-2'), 'htmlPrint');
  assert.equal(handlerFor('http://fakebank.test/accounts'), 'none');
  assert.equal(handlerFor('http://unknown-hotel.test/hotel-unknown/fake-ef-3'), 'none');
  assert.equal(handlerFor('https://evilfair24.no/x'), 'none');
  assert.equal(handlerFor('https://fair24.no.evil.test/x'), 'none');
  assert.equal(handlerFor('not a url'), 'none');
  assert.equal(hostOf('https://Fair24.no:443/x'), 'fair24.no');
  assert.equal(hostOf('nope'), '');
});

type Sent = { method: string; params?: object }[];
type Over = Partial<{ url: string; closed: boolean; html: string; mhtml: string; print: () => Promise<unknown>; screenshotFails: boolean;
  links: { href: string; text: string }[]; cands: { embeds: string[]; links: { index: number; href: string; text: string; download: boolean }[] };
  fetch: (url: string, max: number) => unknown; click: (index: number) => void; contentType: string; pdfResponse: () => TabResponse | null; newPage: () => Promise<unknown> }>;
// A fake hotel page: page ops (page.evaluate) answered from `over`, each
// recorded in `sent` as { method: 'op:<name>' }; CDP calls recorded too.
function fakePage(over: Over = {}, sent: Sent = []): HotelPage {
  return {
    url: () => over.url ?? 'about:blank',
    isClosed: () => over.closed ?? false,
    waitForLoadState: async (state: string) => { sent.push({ method: `load:${state}` }); },
    content: async () => over.html ?? '<html><body>Fake invoice</body></html>',
    screenshot: async () => { if (over.screenshotFails) throw new Error('no'); return Buffer.from('PNGDATA'); },
    evaluate: async (_fn: unknown, a: { op: string; url?: string; index?: number }) => {
      sent.push({ method: `op:${a.op}`, params: a });
      if (a.op === 'links') return over.links ?? [];
      if (a.op === 'strip') return true;
      if (a.op === 'pdfCandidates') return over.cands ?? { embeds: [], links: [] };
      if (a.op === 'fetch') return over.fetch ? over.fetch(a.url!, (a as { max?: number }).max ?? 0) : { status: 404, type: 'text/plain' };
      if (a.op === 'click') { over.click?.(a.index!); return true; }
      if (a.op === 'contentType') return over.contentType ?? 'text/html';
      throw new Error('unknown op');
    },
    route: async () => { sent.push({ method: 'route' }); },
    waitForResponse: async (_pred: unknown, o: { timeout: number }) => {
      for (let i = 0; i < 20; i++) {
        const r = over.pdfResponse?.();
        if (r) return r;
        await new Promise((res) => setTimeout(res, Math.min(o.timeout, 200) / 20));
      }
      throw new Error('timeout');
    },
    context: () => ({
      newPage: over.newPage ?? (async () => { throw new Error('no tabs here'); }),
      newCDPSession: async () => ({
        send: async (method: string, params?: object) => {
          sent.push({ method, params });
          if (method === 'Page.printToPDF') return over.print ? await over.print() : { data: Buffer.from('%PDF-1.4 printed').toString('base64') };
          if (method === 'Page.captureSnapshot') return { data: over.mhtml ?? 'MHTML-DATA' };
          throw new Error(`unexpected ${method}`);
        },
        detach: async () => {},
      }),
    }),
  } as unknown as HotelPage;
}
const dlDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'downloads-')));
let dlN = 0;
function fakeDownload(body: string, failure: string | null = null): TabDownload & { deleted: boolean } {
  const file = path.join(dlDir, `guid-${++dlN}`);
  fs.writeFileSync(file, body);
  const d = {
    deleted: false,
    failure: async () => failure,
    path: async () => file,
    delete: async () => { d.deleted = true; fs.rmSync(file, { force: true }); },
  };
  return d;
}
function tab(url: string, page: HotelPage, download: TabDownload | null = null, response: TabResponse | null = null): HotelTab {
  return { url, page, download: async () => download, response: async () => response, close: async () => {} };
}
const pdfResp = (body: string, type = 'application/pdf'): TabResponse => ({ headers: () => ({ 'content-type': type }), body: async () => Buffer.from(body) }) as unknown as TabResponse;

test('pdfDownload: the download, if it is a PDF; the download is deleted afterwards', async () => {
  const d = fakeDownload('%PDF-1.7 fake invoice');
  const c = await captureHotel(tab('http://fakebank.test/hotel-pdf/fake-ef-1', fakePage(), d));
  assert.equal(c.kind, 'pdf');
  assert.equal(c.host, 'fakebank.test');
  assert.deepEqual(c.files.map((f) => [f.ext, f.data.toString()]), [['pdf', '%PDF-1.7 fake invoice']]);
  assert.equal(d.deleted, true);
});

test('pdfDownload: no download, or not a PDF -> saved as none with a fixed note', async () => {
  const none = await captureHotel(tab('https://fair24.no/x', fakePage({ html: '<p>Fake</p>' }), null));
  assert.equal(none.kind, 'none');
  assert.equal(none.host, 'fair24.no');
  assert.equal(none.note, 'No PDF download came.');
  assert.deepEqual(none.files.map((f) => f.ext), ['png', 'html']);
  const notPdf = await captureHotel(tab('https://fair24.no/x', fakePage(), fakeDownload('<html>')));
  assert.equal(notPdf.kind, 'none');
  assert.equal(notPdf.note, 'The download was not a PDF.');
  const failed = await captureHotel(tab('https://fair24.no/x', fakePage(), fakeDownload('', 'canceled')));
  assert.equal(failed.note, 'The download failed.');
});

test('htmlPrint: Page.printToPDF on the hotel tab', async () => {
  const sent: Sent = [];
  const c = await captureHotel(tab('http://fakebank.test/hotel-html/fake-ef-2', fakePage({}, sent)));
  assert.equal(c.kind, 'html-print');
  assert.deepEqual(c.files.map((f) => [f.ext, f.data.toString()]), [['pdf', '%PDF-1.4 printed']]);
  assert.equal(sent.find((x) => x.method.startsWith('Page.'))?.method, 'Page.printToPDF');
});

test('htmlPrint: printing refused -> MHTML snapshot + full-page screenshot (html-snapshot)', async () => {
  const c = await captureHotel(tab('https://efaktura.mastercard.no/x', fakePage({ print: async () => { throw new Error('PrintToPDF is not implemented'); } })));
  assert.equal(c.kind, 'html-snapshot');
  assert.deepEqual(c.files.map((f) => [f.ext, f.data.toString()]), [['mhtml', 'MHTML-DATA'], ['png', 'PNGDATA']]);
});

test('no handler: screenshot + HTML, the host kept; a closed tab still gives a result', async () => {
  const c = await captureHotel(tab('http://unknown-hotel.test/hotel-unknown/fake-ef-3', fakePage({ html: '<p>refused</p>' })));
  assert.equal(c.kind, 'none');
  assert.equal(c.host, 'unknown-hotel.test');
  assert.equal(c.note, 'No handler for this site.');
  assert.deepEqual(c.files.map((f) => [f.ext, f.data.toString()]), [['png', 'PNGDATA'], ['html', '<p>refused</p>']]);
  const closed = await captureHotel(tab('http://unknown-hotel.test/x', fakePage({ closed: true })));
  assert.equal(closed.kind, 'none');
  assert.deepEqual(closed.files, []);
});

const TOKEN_URL = 'https://hotel.test/inv/Ab12Cd34Ef56Gh78/view?token=fakeTok3n0123456789%2B%3D&lang=nb';

test("Chrome's error page (refused host, failed load): nothing stored but the note", async () => {
  // By the tab's URL.
  const byUrl = await captureHotel(tab(TOKEN_URL, fakePage({ url: 'chrome-error://chromewebdata/', html: `<p>${TOKEN_URL}</p>` })));
  assert.deepEqual([byUrl.kind, byUrl.host, byUrl.note, byUrl.files], ['none', 'hotel.test', 'The site did not load.', []]);
  // By its HTML (the URL not switched yet).
  const errHtml = `<html><body class="neterror" id="t"><div id="main-frame-error"><p>The webpage at ${TOKEN_URL} might be down</p></div></body></html>`;
  const byHtml = await captureHotel(tab(TOKEN_URL, fakePage({ url: TOKEN_URL, html: errHtml })));
  assert.deepEqual([byHtml.note, byHtml.files], ['The site did not load.', []]);
  // A print hotel showing the error page: not printed either.
  const sent: Sent = [];
  const printedErr = await captureHotel(tab('https://efaktura.mastercard.no/x/Ab12Cd34Ef56', fakePage({ url: 'chrome-error://chromewebdata/' }, sent)));
  assert.deepEqual([printedErr.kind, printedErr.note, printedErr.files, sent.filter((x) => x.method.startsWith('Page.'))], ['none', 'The site did not load.', [], []]);
  // A PDF hotel whose download never came and whose tab shows the error page.
  const pdfErr = await captureHotel(tab('https://fair24.no/x', fakePage({ url: 'chrome-error://chromewebdata/' }), null));
  assert.deepEqual([pdfErr.note, pdfErr.files], ['The site did not load.', []]);
  assert.equal(isErrorPage('https://fair24.no/x', '<p>fine</p>'), false);
});

test('a page that loaded: its HTML is stored without the hotel URL (path and query token, &amp;, encoded)', async () => {
  const html = `<a href="${TOKEN_URL}">self</a><a href="${TOKEN_URL.replace(/&/g, '&amp;')}">x</a>`
    + '<form action="/inv/Ab12Cd34Ef56Gh78/pay"></form><input value="fakeTok3n0123456789+=">'
    + '<a target="_blank" href="/help">Help</a>';
  const c = await captureHotel(tab(TOKEN_URL, fakePage({ print: async () => { throw new Error('PrintToPDF is not implemented'); }, url: TOKEN_URL, html })));
  assert.equal(c.kind, 'none');
  const stored = c.files.find((f) => f.ext === 'html')!.data.toString();
  assert.doesNotMatch(stored, /Ab12Cd34Ef56Gh78|fakeTok3n0123456789/);
  assert.match(stored, /target="_blank" href="\/help"/);
  assert.ok(secretParts(TOKEN_URL).includes('Ab12Cd34Ef56Gh78'));
  assert.ok(!secretParts(TOKEN_URL).includes('nb') && !secretParts(TOKEN_URL).includes('view'));
  assert.deepEqual(secretParts('about:blank'), []);
});

test('html-snapshot: the MHTML is stored without the hotel URL, also quoted-printable split', async () => {
  const url = 'https://efaktura.mastercard.no/doc/Zz98Yy76Xx54Ww32?t=fakeTok3n0123456789';
  const mhtml = `Snapshot-Content-Location: ${url}\r\nContent-Location: ${url}\r\n\r\n`
    + '<a href=3D"https://efaktura.mastercard.no/doc/Zz98Yy76Xx54=\r\nWw32?t=3DfakeTok3n01234=\r\n56789">x</a>';
  const c = await captureHotel(tab(url, fakePage({ url, mhtml, print: async () => { throw new Error('PrintToPDF is not implemented'); } })));
  assert.equal(c.kind, 'html-snapshot');
  const stored = c.files.find((f) => f.ext === 'mhtml')!.data.toString();
  assert.doesNotMatch(stored, /Zz98|fakeTok3n|Ww32/);
  assert.match(stored, /^Snapshot-Content-Location: REDACTED/);
  assert.equal(withoutUrl('no url here', [url]), 'no url here');
});

test('readDownloadFile: a regular file only, never through a symlink', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dl-')));
  fs.writeFileSync(path.join(dir, 'a'), '%PDF-1 a');
  assert.equal(readDownloadFile(path.join(dir, 'a')).toString(), '%PDF-1 a');
  const secret = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'other-')), 'secret.pdf');
  fs.writeFileSync(secret, '%PDF-1 someone else');
  fs.symlinkSync(secret, path.join(dir, 'link'));
  assert.throws(() => readDownloadFile(path.join(dir, 'link')));
  fs.symlinkSync(path.dirname(secret), path.join(dir, 'dirlink'));
  assert.throws(() => readDownloadFile(path.join(dir, 'dirlink', 'secret.pdf')), /not a plain path/);
  fs.mkdirSync(path.join(dir, 'sub'));
  assert.throws(() => readDownloadFile(path.join(dir, 'sub')), /not a plain file/);
});

test('pdfDownload: a download that is a symlink is not read', async () => {
  const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'other-')), 'x.pdf');
  fs.writeFileSync(target, '%PDF-1 not this');
  const d = fakeDownload('');
  const file = await d.path();
  fs.rmSync(file);
  fs.symlinkSync(target, file);
  const c = await captureHotel(tab('http://fakebank.test/hotel-pdf/x', fakePage(), d));
  assert.equal(c.kind, 'none');
  assert.equal(c.note, 'The download failed.');
});

// Fake Playwright pages/context: EventEmitters with the calls used.
class FakeTabPage extends EventEmitter {
  closed = false;
  ctx: FakeContext | null;
  u: string;
  op: unknown = null;
  constructor(ctx: FakeContext | null = null, u = 'about:blank', op: unknown = null) { super(); this.ctx = ctx; this.u = u; this.op = op; }
  async opener() { return this.op; }
  context() { return this.ctx; }
  url() { return this.u; }
  isClosed() { return this.closed; }
  async close() { this.closed = true; }
  async goto(url: string) { this.u = url; }
}
class FakeContext extends EventEmitter {
  pages: FakeTabPage[] = [];
  async newPage() { const p = new FakeTabPage(this); this.pages.push(p); return p; }
}

test('openHotelTab: the tab the bank opens; a tab opened too late is closed when it arrives', async () => {
  const ctx = new FakeContext();
  const bank = new FakeTabPage(ctx);
  const hotel = new FakeTabPage(ctx, 'http://fakebank.test/hotel-html/a');
  const t = await openHotelTab(bank as never, async () => { setTimeout(() => ctx.emit('page', hotel), 5); return 'http://fakebank.test/hotel-html/a'; }, 1000);
  assert.equal(t.page, hotel);
  assert.equal(t.url, 'http://fakebank.test/hotel-html/a');
  await t.close();
  assert.equal(hotel.closed, true);
  assert.equal(bank.closed, false);
  assert.equal(ctx.listenerCount('page'), 0);

  const late = new FakeTabPage(ctx);
  await assert.rejects(openHotelTab(bank as never, async () => {}, 20, 1000), /did not open the invoice/);
  ctx.emit('page', late);
  assert.equal(late.closed, true);
  const early = new FakeTabPage(ctx);
  await assert.rejects(openHotelTab(bank as never, async () => { ctx.emit('page', early); throw new Error('click failed'); }, 1000, 1000), /click failed/);
  assert.equal(early.closed, true);
});

test("openHotelTab: after a failed open, the next invoice's tab is not closed as the late one", async () => {
  const ctx = new FakeContext();
  const bank = new FakeTabPage(ctx);
  await assert.rejects(openHotelTab(bank as never, async () => {}, 20, 60_000), /did not open the invoice/);
  const next = new FakeTabPage(ctx, 'http://fakebank.test/hotel-pdf/b');
  const t = await openHotelTab(bank as never, async () => { setTimeout(() => ctx.emit('page', next), 5); }, 1000);
  assert.equal(t.page, next);
  assert.equal(next.closed, false);
  await t.close();
  assert.equal(ctx.listenerCount('page'), 0);
  // The same when the next one is opened by URL.
  await assert.rejects(openHotelTab(bank as never, async () => {}, 20, 60_000), /did not open the invoice/);
  const t2 = await openHotelUrl(bank as never, 'http://fakebank.test/hotel-pdf/c');
  assert.equal(ctx.listenerCount('page'), 1); // only the open tab's own popup watch, not the late-tab watch
  const mine = ctx.pages[ctx.pages.length - 1];
  ctx.emit('page', mine);
  assert.equal(mine.closed, false);
  await t2.close();
});

test('openHotelUrl: a new tab that comes too late is closed when it arrives', async () => {
  class SlowContext extends FakeContext {
    async newPage() { await new Promise((r) => setTimeout(r, 80)); return super.newPage(); }
  }
  const ctx = new SlowContext();
  const bank = new FakeTabPage(ctx);
  await assert.rejects(openHotelUrl(bank as never, 'http://fakebank.test/hotel-pdf/a', 1000, 20), /did not open/);
  assert.equal(bank.listenerCount('download'), 0);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(ctx.pages.length, 1);
  assert.equal(ctx.pages[0].closed, true);
});

test('close(): downloads nobody took (a second file, one on the bank tab) are deleted', async () => {
  const ctx = new FakeContext();
  const bank = new FakeTabPage(ctx);
  const t = await openHotelUrl(bank as never, 'http://fakebank.test/hotel-pdf/a');
  const hotel = ctx.pages[0];
  const d1 = fakeDownload('%PDF-1 one');
  const d2 = fakeDownload('%PDF-1 two');
  const d3 = fakeDownload('%PDF-1 three');
  hotel.emit('download', d1);
  hotel.emit('download', d2);
  bank.emit('download', d3);
  const c = await captureHotel(t);
  assert.equal(c.kind, 'pdf');
  assert.equal(d1.deleted, true);
  assert.equal(d2.deleted, false);
  await t.close();
  assert.equal(hotel.closed, true);
  assert.equal(d2.deleted, true);
  assert.equal(d3.deleted, true);
  assert.equal(hotel.listenerCount('download') + bank.listenerCount('download'), 0);
});

test('withoutUrl keeps invoice content: digit-only pieces (KID, invoice no) and token-free URLs are not redacted', () => {
  const tok = 'V67YZJyZI1uZ7Gtbyq7Fake';
  const url = `https://hotel.example.test/inv/${tok}?invoiceNo=20261234&kid=0000000012345`;
  const html = `<p>Faktura 20261234 KID 0000000012345</p><a href="${url}">x</a><a href="/view/x">y</a>`;
  const out = withoutUrl(html, [url, 'https://hotel.example.test/v']);
  assert.ok(out.includes('Faktura 20261234 KID 0000000012345'), out);
  assert.ok(out.includes('href="/view/x"'), out);
  assert.ok(!out.includes(tok), out);
  assert.deepEqual(secretParts('https://hotel.example.test/v'), []);
});

test('any hotel: a download that comes wins over printing (the site sends its PDF as a download, the tab stays blank)', async () => {
  const sent: Sent = [];
  const d = fakeDownload('%PDF-1.5 download fake');
  const c = await captureHotel(tab('https://efaktura.mastercard.no/x', fakePage({}, sent), d));
  assert.equal(c.kind, 'pdf');
  assert.deepEqual(c.files.map((f) => [f.ext, f.data.toString()]), [['pdf', '%PDF-1.5 download fake']]);
  assert.equal(sent.length, 0);
  assert.equal(handlerFor('https://edi.hatteland.com/invoice-hotel/x'), 'pdfDownload');
});

// --- multiDoc, inline PDFs, PDFs a page embeds or links to ---------------------

const MULTI = 'https://edok.ec.evry.com/edok/faktura?t=Tok3nAbcdef123456';
const b64 = (s: string) => Buffer.from(s).toString('base64');
// A page fetch with no visDokument.pdf documents (the edok hotel's series): the generic links are followed.
const noVis = (f: (url: string, max: number) => unknown) => (url: string, max: number) => (/visDokument\.pdf/.test(url) ? { status: 404, type: 'text/html' } : f(url, max));

test('handlerFor: multiDoc for edok.ec.evry.com (edok.ec.evry.com) and the fake /hotel-multi/', () => {
  assert.equal(handlerFor(MULTI), 'multiDoc');
  assert.equal(handlerFor('http://fakebank.test/hotel-multi/fake-ef-4?t=x'), 'multiDoc');
  assert.equal(handlerFor('https://edok.ec.evry.com.evil.test/x'), 'none');
  assert.equal(handlerFor('http://fakebank.test/hotel-spa/fake-ef-5'), 'none');
  assert.equal(sameSite('https://einvoicepublic.compello.com/a', 'https://einvoicepublicapi.compello.com/b'), true);
  assert.equal(sameSite('https://compello.com.evil.test/a', 'https://einvoicepublic.compello.com/b'), false);
});

const Q = (q: string) => `${MULTI}&${q}`;
test('docLinks: pinned host only, deduped, never the page itself, external, mailto/javascript or action-like links (text, path, query); titles without any token', () => {
  const seen = new Set<string>();
  const links = docLinks(MULTI, MULTI, [
    { href: Q('doc=1'), text: '  Forsikrings\n dokumenter ' },
    { href: Q('doc=2'), text: 'Faktura' },
    { href: Q('doc=2#top'), text: 'Faktura again' },
    { href: MULTI, text: 'This page' },
    { href: `${MULTI}#x`, text: 'Anchor' },
    { href: 'https://www.insurer.no/', text: 'edok.ec.evry.com' },
    { href: 'https://get.adobe.com/reader/', text: 'Adobe Reader' },
    { href: 'mailto:kunde@example.test', text: 'Mail' },
    { href: 'javascript:void(0)', text: 'Script' },
    { href: 'http://edok.ec.evry.com/edok/faktura?doc=3', text: 'Other scheme' },
    { href: 'https://other.ec.evry.com/edok/faktura?doc=3', text: 'Other host, same site' },
    { href: Q('doc=pay'), text: 'Betal nå' },
    { href: 'https://edok.ec.evry.com/edok/approve?id=1', text: 'Neste' },
    { href: Q('action=delete'), text: 'Dokument' },
    { href: Q('cmd=unsubscribe'), text: 'x' },
    { href: Q('a=avmeld%20varsel'), text: 'x' },
    { href: Q('doc=6'), text: 'Bestill papirfaktura' },
    { href: Q('doc=7'), text: 'Si opp avtalen' },
    { href: Q('doc=8'), text: 'Send på e-post' },
    { href: Q('doc=9'), text: 'Endre samtykke' },
    { href: Q('doc=4'), text: 'eFaktura i nettbanken Tok3nAbcdef123456' },
    { href: Q('doc=5'), text: '' },
  ], seen, [MULTI]);
  assert.deepEqual(links.map((l) => l.title), ['Forsikrings dokumenter', 'Faktura', 'eFaktura i nettbanken REDACTED', 'Dokument']);
  assert.ok(links.every((l) => l.url.startsWith('https://edok.ec.evry.com/edok/faktura?t=')));
  // Already seen: not again (level two skips level one's links).
  assert.deepEqual(docLinks(MULTI, MULTI, [{ href: Q('doc=1'), text: 'x' }], seen, []), []);
  // A token that only looks like an action word is cut out before the check.
  assert.equal(docLinks('https://h.test/i?t=Xsend0123456789AB', 'https://h.test/i', [{ href: 'https://h.test/d?t=Xsend0123456789AB&n=2', text: 'Vedlegg' }], new Set(), ['https://h.test/i?t=Xsend0123456789AB']).length, 1);
  // Level two: only .pdf hrefs.
  assert.deepEqual(docLinks(MULTI, MULTI, [{ href: Q('doc=10'), text: 'Mer' }, { href: 'https://edok.ec.evry.com/files/vilkar.pdf?t=Tok3nAbcdef123456', text: 'Vilkår' }], new Set(), [MULTI], true).map((l) => l.title), ['Vilkår']);
  // Bank hosts never, also when the hotel pin itself is one.
  assert.deepEqual(docLinks('https://bank.storebrand.no/x', 'https://bank.storebrand.no/x', [{ href: 'https://bank.storebrand.no/doc', text: 'Faktura' }], new Set(), []), []);
});

test("docLinks: a link's own token is cut from its title (and so its file name), also when the text is the URL itself", () => {
  const own = 'https://edok.ec.evry.com/edok/doc?sig=Zz9Yy8Xx7Ww6Vv5Uu4&id=77';
  const links = docLinks(MULTI, MULTI, [
    { href: own, text: own },
    { href: 'https://edok.ec.evry.com/edok/doc2?sig=Qq1Ww2Ee3Rr4Tt5Yy6', text: 'Vedlegg Qq1Ww2Ee3Rr4Tt5Yy6' },
    { href: 'https://edok.ec.evry.com/edok/doc3/Pp9Oo8Ii7Uu6Yy5Tt4', text: 'edok.ec.evry.com/edok/doc3/Pp9Oo8Ii7Uu6Yy5Tt4' },
  ], new Set(), [MULTI]);
  assert.equal(links.length, 3);
  for (const l of links) assert.doesNotMatch(l.title, /Zz9Yy8|Qq1Ww2|Pp9Oo8/, l.title);
  assert.equal(links[1].title, 'Vedlegg REDACTED');
});

test('action check: document titles kept, actions denied (whole words in the text, whole tokens in the URL)', () => {
  const base = 'https://edok.ec.evry.com/edok/doc?id=1';
  const kept = ['Forsikringsbekreftelse', 'Endringsbekreftelse', 'Bekreftelse på dekning', 'Opphørsbekreftelse', 'Kanselleringsbekreftelse',
    'Abonnementsvilkår', 'Forsendelse', 'Utsendelse', 'Reservasjon', 'Oppsigelse', 'Avslutningsbrev', 'Order confirmation',
    'Exchange rates', 'Endret dekning', 'Samtykkeerklæring', 'Betalingsinformasjon', 'Avtaledokument'];
  for (const t of kept) assert.equal(looksLikeAction(t, base, []), false, t);
  for (const u of ['https://edok.ec.evry.com/orders/123/doc', 'https://edok.ec.evry.com/border/x', 'https://edok.ec.evry.com/edok/doc?type=ENDRINGSBEKREFTELSE',
    'https://einvoicepublicapi.compello.com/doc?accept=application%2Fpdf', 'https://edok.ec.evry.com/edok/doc?action=view', 'https://edok.ec.evry.com/edok/doc?cmd=download&id=2',
    'https://edok.ec.evry.com/payment-info/doc']) {
    assert.equal(looksLikeAction('Dokument', u, []), false, u);
  }
  const denied = ['Bekreft', 'Betal', 'Godkjenn', 'Si opp', 'Si  opp avtalen', 'Endre', 'Send', 'Bestill', 'Slett', 'Avmeld', 'Logg ut', 'Log out', 'Pay now', 'Cancel'];
  for (const t of denied) assert.equal(looksLikeAction(t, base, []), true, t);
  for (const u of ['https://edok.ec.evry.com/unsubscribe', 'https://edok.ec.evry.com/x?action=delete', 'https://edok.ec.evry.com/x?cmd=confirm',
    'https://edok.ec.evry.com/x?op=update', 'https://edok.ec.evry.com/x?do=approve-all', 'https://edok.ec.evry.com/logout']) {
    assert.equal(looksLikeAction('Dokument', u, []), true, u);
  }
  // Download-like links: only the hard core.
  assert.equal(looksLikeAction('Send', 'https://h.test/f.pdf', [], true), false);
  assert.equal(looksLikeAction('x', 'https://h.test/f.pdf?op=update', [], true), false);
  assert.equal(looksLikeAction('Bekreft', 'https://h.test/f.pdf', [], true), true);
  assert.equal(looksLikeAction('x', 'https://h.test/delete/f.pdf', [], true), true);
});

test('multiDoc: links skipped as possible actions are counted and noted', async () => {
  const c = await captureHotel(tab(MULTI, fakePage({
    url: MULTI,
    links: [{ href: Q('doc=a'), text: 'Forsikringsbekreftelse' }, { href: Q('action=delete'), text: 'Fjern' }],
    fetch: noVis(() => ({ status: 200, type: 'application/pdf', b64: b64('%PDF-1.4 a') })),
  })));
  assert.deepEqual(c.documents!.map((d) => d.title), ['Faktura side', 'Forsikringsbekreftelse']);
  assert.equal(c.note, 'Some links were skipped as possible actions.');
});

test('Compello: an embed on the API host that the page cannot fetch is taken in a tab of its own (same site, not same host)', async () => {
  const api = 'https://einvoicepublicapi.compello.com/api/document/Ab12Cd34Ef56Gh78';
  const tabs: { closed: boolean }[] = [];
  const page = fakePage({
    url: COMPELLO,
    cands: { embeds: [api], links: [] },
    fetch: () => ({ status: 302, type: '', redirected: true }),
    newPage: async () => {
      const t = subTab([], [], api) as unknown as Record<string, unknown>;
      let u = 'about:blank';
      Object.assign(t, { url: () => u, goto: async (to: string) => { u = to; return pdfResp('%PDF-1.4 api'); } });
      tabs.push(t as unknown as { closed: boolean });
      return t;
    },
  });
  const c = await captureHotel(tab(COMPELLO, page), { earlyDownloadMs: 0 });
  assert.deepEqual([c.kind, c.files.map((f) => f.data.toString()), tabs.length, tabs[0].closed], ['pdf', ['%PDF-1.4 api'], 1, true]);
});

test('allowedUrl: pinned to the hotel site, never a bank host', () => {
  const pin = 'https://einvoicepublic.compello.com/i/x';
  assert.equal(allowedUrl('https://einvoicepublicapi.compello.com/doc', pin), true);
  assert.equal(allowedUrl('https://einvoicepublicapi.compello.com/doc', pin, true), false);
  for (const bad of ['https://bank.storebrand.no/x', 'https://www.storebrand.no/', 'https://api-proxy-neos.sdc.eu/x', 'https://x.sdc.dk/', 'https://csfe.bankid.no/', 'https://a.esign-stoe.cloud/', 'https://www.sparebank1.no/x', 'https://cdn.sparebank1.no/x', 'https://evil.test/', 'ftp://einvoicepublic.compello.com/', 'nope']) {
    assert.equal(allowedUrl(bad, pin), false, bad);
  }
  assert.equal(allowedUrl('https://bank.storebrand.no/a', 'https://bank.storebrand.no/b'), false);
});

// A tab of its own for an HTML document: answers HTML, links back to the
// main page and to one more PDF, prints.
function subTab(sent: Sent, links: { href: string; text: string }[], base: string) {
  let u = 'about:blank';
  const page = fakePage({ links, url: base }, sent) as unknown as Record<string, unknown>;
  return Object.assign(page, {
    url: () => u,
    closed: false,
    on: () => {},
    goto: async (url: string) => { u = url; return pdfResp('<html>', 'text/html'); },
    close: async function () { (this as { closed: boolean }).closed = true; },
  });
}

test('multiDoc: the page printed (hrefs dropped first), then each document: PDF as is, HTML printed in its own tab plus the PDFs it links to', async () => {
  const sent: Sent = [];
  const subSent: Sent = [];
  const tabs: { closed: boolean }[] = [];
  const page = fakePage({
    url: MULTI,
    links: [
      { href: `${MULTI}&doc=forsikring`, text: 'Forsikringsdokumenter' },
      { href: `${MULTI}&doc=faktura`, text: 'Faktura' },
      { href: `${MULTI}&doc=info`, text: 'Annen informasjon' },
      { href: `${MULTI}&doc=broken`, text: 'Broken' },
      { href: 'https://www.insurer.no/', text: 'edok.ec.evry.com' },
    ],
    fetch: (url) => {
      if (url.endsWith('doc=forsikring')) return { status: 200, type: 'application/pdf', b64: b64('%PDF-1.4 forsikring') };
      if (url.endsWith('doc=faktura')) return { status: 200, type: 'application/octet-stream', b64: b64('%PDF-1.4 faktura') };
      if (url.endsWith('doc=info')) return { status: 200, type: 'text/html; charset=utf-8' };
      if (url.endsWith('vilkar.pdf')) return { status: 200, type: 'application/pdf', b64: b64('%PDF-1.4 vilkar') };
      return { status: 500, type: 'text/plain' };
    },
    newPage: async () => {
      const t = subTab(subSent, [{ href: MULTI, text: 'Tilbake' }, { href: 'https://edok.ec.evry.com/edok/vilkar.pdf', text: 'Vilkår' },
        { href: `${MULTI}&doc=info`, text: 'Annen informasjon' }, { href: `${MULTI}&doc=more`, text: 'Mer' }], `${MULTI}&doc=info`);
      tabs.push(t as unknown as { closed: boolean });
      return t;
    },
  }, sent);
  const c = await captureHotel(tab(MULTI, page));
  assert.equal(c.kind, 'html-print');
  assert.equal(c.host, 'edok.ec.evry.com');
  assert.equal(c.note, 'Not every linked document could be saved.');
  assert.deepEqual(c.files, []);
  assert.deepEqual(c.documents!.map((d) => [d.title, d.kind, d.data.toString()]), [
    ['Faktura side', 'html-print', '%PDF-1.4 printed'],
    ['Forsikringsdokumenter', 'pdf', '%PDF-1.4 forsikring'],
    ['Faktura', 'pdf', '%PDF-1.4 faktura'],
    ['Annen informasjon', 'html-print', '%PDF-1.4 printed'],
    ['Vilkår', 'pdf', '%PDF-1.4 vilkar'],
  ]);
  // Settled, links read and hrefs dropped before the print; the sub tab too, and closed.
  const order = sent.map((x) => x.method);
  assert.ok(order.indexOf('load:networkidle') < order.indexOf('op:strip'));
  assert.ok(order.indexOf('op:links') < order.indexOf('op:strip') && order.indexOf('op:strip') < order.indexOf('Page.printToPDF'));
  assert.ok(subSent.map((x) => x.method).indexOf('op:strip') < subSent.map((x) => x.method).indexOf('Page.printToPDF'));
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].closed, true);
  // Never the external link, never the main page again.
  const fetched = sent.filter((x) => x.method === 'op:fetch').map((x) => (x.params as { url: string }).url);
  assert.equal(fetched[0], 'https://edok.ec.evry.com/edok/visDokument.pdf?index=0'); // the series first: none here
  assert.ok(fetched.slice(1).every((u) => u.startsWith(MULTI + '&doc=') || u === 'https://edok.ec.evry.com/edok/vilkar.pdf'));
  assert.ok(!fetched.some((u) => u.endsWith('doc=more')), 'level two follows .pdf links only');
  assert.equal(new Set(fetched).size, fetched.length);
  // The tab was guarded (bank hosts, off-site pages) before we acted on it.
  assert.ok(sent.map((x) => x.method).indexOf('route') < sent.map((x) => x.method).indexOf('op:links'));
  assert.ok(subSent.some((x) => x.method === 'route'));
});

test('multiDoc: a document tab that lands off the hotel site is dropped; one that runs out of time is closed', async () => {
  const tabs: { closed: boolean }[] = [];
  let mode: 'offsite' | 'slow' = 'offsite';
  const page = fakePage({
    url: MULTI,
    links: [{ href: Q('doc=a'), text: 'A' }],
    fetch: () => ({ status: 302, type: '', redirected: true }),
    newPage: async () => {
      const t = subTab([], [], MULTI) as unknown as Record<string, unknown>;
      let u = 'about:blank';
      Object.assign(t, {
        url: () => u,
        goto: async () => {
          if (mode === 'slow') await new Promise((r) => setTimeout(r, 3000));
          u = 'https://bank.storebrand.no/netbank';
          return pdfResp('<html>', 'text/html');
        },
      });
      tabs.push(t as unknown as { closed: boolean });
      return t;
    },
  });
  const c = await captureHotel(tab(MULTI, page));
  assert.deepEqual([c.documents, c.note, tabs.length, tabs[0].closed], [undefined, 'Not every linked document could be saved.', 1, true]);
  mode = 'slow';
  const c2 = await captureHotel(tab(MULTI, page), { deadline: Date.now() + 8_000 });
  assert.equal(c2.note, 'Not every linked document could be saved.');
  assert.equal(tabs[1].closed, true);
});

test('multiDoc: at most MAX_INVOICE_BYTES in all', async () => {
  const big = Buffer.alloc(25 * 1024 * 1024, 0x20);
  big.write('%PDF-1.4', 0);
  const b = big.toString('base64');
  const links = Array.from({ length: 5 }, (_, i) => ({ href: Q(`doc=${i}`), text: `D${i}` }));
  const sent: Sent = [];
  const c = await captureHotel(tab(MULTI, fakePage({ url: MULTI, links, fetch: noVis((_u, max) => (big.length > max ? { status: 200, type: 'application/pdf', big: true } : { status: 200, type: 'application/pdf', b64: b })) }, sent)));
  const total = c.documents!.reduce((n, d) => n + d.data.length, 0);
  assert.ok(total <= MAX_INVOICE_BYTES, String(total));
  assert.equal(c.documents!.length, 3);
  assert.equal(c.note, 'Not every linked document could be saved.');
  // Each fetch asked for no more than what is left.
  const maxes = sent.filter((x) => x.method === 'op:fetch').map((x) => (x.params as { max: number }).max);
  assert.ok(maxes[maxes.length - 1] < 30 * 1024 * 1024);
});

test('a hotel tab that went to the bank: nothing clicked, fetched or stored', async () => {
  const sent: Sent = [];
  const c = await captureHotel(tab(COMPELLO, fakePage({ url: 'https://bank.storebrand.no/netbank', html: '<p>bank</p>',
    cands: { embeds: [], links: [{ index: 0, href: 'https://bank.storebrand.no/x.pdf', text: 'Last ned', download: true }] } }, sent)), { earlyDownloadMs: 0 });
  assert.deepEqual([c.kind, c.note, c.files], ['none', 'The site sent us to the bank, so nothing was saved.', []]);
  assert.ok(!sent.some((x) => x.method === 'op:fetch' || x.method === 'op:click' || x.method === 'op:pdfCandidates' || x.method === 'Page.printToPDF'));
});

test('a redirected fetch is not followed in the page; an off-site embed is never fetched', async () => {
  const sent: Sent = [];
  const c = await captureHotel(tab(COMPELLO, fakePage({
    print: async () => { throw new Error('PrintToPDF is not implemented'); }, url: COMPELLO,
    cands: { embeds: ['https://einvoicepublicapi.compello.com/doc/1'], links: [] },
    fetch: () => ({ status: 0, type: '', redirected: true }),
  }, sent)), { earlyDownloadMs: 0 });
  // No tab can be opened in this fake: the redirect leads nowhere, the page is shown as it is.
  assert.equal(c.kind, 'none');
  assert.deepEqual(sent.filter((x) => x.method === 'op:fetch').length, 1);
});


test('multiDoc: at most MAX_DOCUMENTS; past the deadline no more documents; no links -> one printed PDF', async () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ href: `${MULTI}&doc=${i}`, text: `Dokument ${i}` }));
  const pdfs = { fetch: noVis(() => ({ status: 200, type: 'application/pdf', b64: b64('%PDF-1.4 x') })) };
  const c = await captureHotel(tab(MULTI, fakePage({ url: MULTI, links: many, ...pdfs })));
  assert.equal(c.documents!.length, MAX_DOCUMENTS);
  assert.equal(c.note, 'Not every linked document could be saved.');
  const late = await captureHotel(tab(MULTI, fakePage({ url: MULTI, links: many, ...pdfs })), { deadline: Date.now() });
  assert.equal(late.documents, undefined);
  assert.deepEqual(late.files.map((f) => f.ext), ['pdf']);
  assert.equal(late.note, 'Not every linked document could be saved.');
  const single = await captureHotel(tab(MULTI, fakePage({ url: MULTI })));
  assert.deepEqual([single.kind, single.documents, single.note, single.files.map((f) => f.ext)], ['html-print', undefined, undefined, ['pdf']]);
});

test('multiDoc: hrefs cannot be dropped -> not printed (falls back to none)', async () => {
  const page = fakePage({ url: MULTI });
  const ev = (page as unknown as { evaluate: (f: unknown, a: { op: string }) => Promise<unknown> });
  const orig = ev.evaluate;
  ev.evaluate = async (f, a) => { if (a.op === 'strip') throw new Error('no'); return orig(f, a); };
  const c = await captureHotel(tab(MULTI, page));
  assert.equal(c.kind, 'none');
  assert.equal(c.note, 'Printing failed.');
});

test("any hotel: the tab's own answer being a PDF (inline in Chrome's viewer) is the PDF; size and type bounded", async () => {
  for (const url of ['https://e-faktura1.stralfors.net/x', 'https://efaktura.mastercard.no/x', 'http://unknown-hotel.test/x', MULTI]) {
    const sent: Sent = [];
    const c = await captureHotel(tab(url, fakePage({ url }, sent), null, pdfResp('%PDF-1.4 inline')));
    assert.deepEqual([c.kind, c.files.map((f) => f.data.toString())], ['pdf', ['%PDF-1.4 inline']], url);
    assert.ok(!sent.some((x) => x.method === 'Page.printToPDF'), url);
  }
  // By magic with another type; never an HTML answer; never one too big.
  assert.equal((await pdfFromResponse(pdfResp('%PDF-1 x', 'application/octet-stream')))?.toString(), '%PDF-1 x');
  assert.equal(await pdfFromResponse(pdfResp('%PDF-1 x', 'text/html')), null);
  assert.equal(await pdfFromResponse(pdfResp('<html>')), null);
  const big = { headers: () => ({ 'content-type': 'application/pdf', 'content-length': String(31 * 1024 * 1024) }), body: async () => Buffer.from('%PDF-') } as unknown as TabResponse;
  assert.equal(await pdfFromResponse(big), null);
});

const COMPELLO = 'https://einvoicepublic.compello.com/invoice/Ab12Cd34Ef56Gh78';

test('an HTML page with an embedded PDF (Compello): the PDF fetched with the page cookies, not printed', async () => {
  const sent: Sent = [];
  const c = await captureHotel(tab(COMPELLO, fakePage({
    url: COMPELLO,
    cands: { embeds: ['https://evil.test/x.pdf', 'https://einvoicepublicapi.compello.com/api/document/Ab12Cd34Ef56Gh78'], links: [] },
    fetch: (u) => (u.startsWith('https://einvoicepublicapi.compello.com/') ? { status: 200, type: 'application/pdf', b64: b64('%PDF-1.4 embedded') } : null),
  }, sent)));
  assert.deepEqual([c.kind, c.host, c.files.map((f) => f.data.toString())], ['pdf', 'einvoicepublic.compello.com', ['%PDF-1.4 embedded']]);
  assert.deepEqual(sent.filter((x) => x.method === 'op:fetch').map((x) => (x.params as { url: string }).url), ['https://einvoicepublicapi.compello.com/api/document/Ab12Cd34Ef56Gh78']);
  assert.ok(!sent.some((x) => x.method === 'Page.printToPDF'));
});

test('an HTML page with a "Last ned" link: fetched (a GET), never clicked; buttons and form controls are never candidates', async () => {
  const sent: Sent = [];
  const page = fakePage({
    url: COMPELLO,
    cands: { embeds: [], links: [
      { index: 1, href: 'https://einvoicepublic.compello.com/pay?x=1', text: 'Last ned og betal', download: false },
      { index: 2, href: 'https://einvoicepublic.compello.com/doc/Ab12Cd34Ef56Gh78', text: 'Last ned', download: false },
    ] },
    fetch: (u) => (u.endsWith('/doc/Ab12Cd34Ef56Gh78') ? { status: 200, type: 'application/pdf', b64: b64('%PDF-1.4 lastned') } : null),
  }, sent);
  const c = await captureHotel(tab(COMPELLO, page), { earlyDownloadMs: 0 });
  assert.deepEqual([c.kind, c.files.map((f) => f.data.toString())], ['pdf', ['%PDF-1.4 lastned']]);
  assert.ok(!sent.some((x) => x.method === 'op:click'));
  assert.deepEqual(sent.filter((x) => x.method === 'op:fetch').map((x) => (x.params as { url: string }).url), ['https://einvoicepublic.compello.com/doc/Ab12Cd34Ef56Gh78']);
});

test('pdfCandidates in a page: only <a href> (download, Last ned/Download text, .pdf); never buttons, submit inputs, form controls or "Lagre"/"PDF på e-post"', async () => {
  // Runs the real page function against a tiny fake DOM.
  type El = { tagName: string; href?: string; text: string; attrs: Record<string, string> };
  const els: El[] = [
    { tagName: 'BUTTON', text: 'Last ned', attrs: { type: 'submit' } },
    { tagName: 'INPUT', text: 'Download', attrs: { type: 'submit' } },
    { tagName: 'A', href: 'https://h.test/settings', text: 'Lagre', attrs: {} },
    { tagName: 'A', href: 'https://h.test/pdf-epost', text: 'PDF på e-post', attrs: {} },
    { tagName: 'A', href: 'https://h.test/d/1', text: 'Last ned', attrs: {} },
    { tagName: 'A', href: 'blob:https://h.test/x', text: 'x', attrs: { download: 'f.pdf' } },
    { tagName: 'A', href: 'https://h.test/f/2.pdf', text: 'Vedlegg', attrs: {} },
    { tagName: 'A', href: 'https://h.test/invoice/3/pdf', text: 'Vis PDF', attrs: {} },
    { tagName: 'A', href: 'https://h.test/invoice/4/x', text: ' PDF ', attrs: {} },
    { tagName: 'A', href: 'https://h.test/invoice/5/x', text: 'PDF-faktura: aktiver', attrs: {} },
  ];
  const node = (e: El) => ({
    tagName: e.tagName, href: e.href, innerText: e.text, textContent: e.text, title: '',
    getAttribute: (n: string) => e.attrs[n] ?? null, hasAttribute: (n: string) => n in e.attrs, removeAttribute: () => {}, click: () => {}, remove: () => {},
  });
  const g = globalThis as unknown as Record<string, unknown>;
  g.document = { querySelectorAll: (sel: string) => (sel === 'a[href]' ? els.filter((e) => e.tagName === 'A' && e.href).map(node) : []) };
  g.location = { href: 'https://h.test/i' };
  let got: { links: { text: string }[] } | null = null;
  try {
    await captureHotel(tab('https://h.test/i', {
      ...fakePage({ url: 'https://h.test/i' }),
      evaluate: async (fn: (a: unknown) => Promise<unknown>, a: { op: string }) => {
        const r = await fn(a);
        if (a.op === 'pdfCandidates') got = r as { links: { text: string }[] };
        return a.op === 'fetch' ? { status: 404, type: 'text/plain' } : r;
      },
    } as unknown as HotelPage), { earlyDownloadMs: 0 });
  } finally {
    delete g.document;
    delete g.location;
  }
  assert.deepEqual(got!.links.map((l) => l.text), ['Last ned', 'x', 'Vedlegg', 'Vis PDF', 'PDF']);
});

test('Addoro-like: the download link (download attribute) renders late, the click loads the PDF inline', async () => {
  const url = 'https://invoices.addoro.com/i/Ab12Cd34Ef56Gh78';
  let n = 0;
  let clicked = false;
  const page = fakePage({ url, pdfResponse: () => (clicked ? pdfResp('%PDF-1.4 addoro') : null), click: () => { clicked = true; } });
  const ev = page as unknown as { evaluate: (f: unknown, a: { op: string }) => Promise<unknown> };
  const orig = ev.evaluate;
  ev.evaluate = async (f, a) => (a.op === 'pdfCandidates'
    ? (++n < 3 ? { embeds: [], links: [] } : { embeds: [], links: [{ index: 0, href: 'blob:https://invoices.addoro.com/x', text: 'Download', download: true }] })
    : orig(f, a));
  const c = await captureHotel(tab(url, page), { earlyDownloadMs: 0 });
  assert.deepEqual([c.kind, c.files.map((f) => f.data.toString())], ['pdf', ['%PDF-1.4 addoro']]);
  assert.equal(n, 3);
});

test('a .pdf link on the hotel site is fetched (no click); one on another site is not followed', async () => {
  const sent: Sent = [];
  const c = await captureHotel(tab(COMPELLO, fakePage({
    url: COMPELLO,
    cands: { embeds: [], links: [
      { index: 0, href: 'https://evil.test/doc.pdf', text: 'PDF', download: false },
      { index: 1, href: 'https://einvoicepublic.compello.com/files/faktura.pdf', text: 'faktura.pdf', download: false },
    ] },
    fetch: () => ({ status: 200, type: 'application/pdf', b64: b64('%PDF-1.4 linked') }),
  }, sent)));
  assert.equal(c.kind, 'pdf');
  assert.deepEqual(sent.filter((x) => x.method.startsWith('op:fetch') || x.method === 'op:click').map((x) => (x.params as { url?: string }).url),
    ['https://einvoicepublic.compello.com/files/faktura.pdf']);
});

test('close(): popups of the hotel tab (and theirs) are closed; never the bank tab, a bank-host page or any other tab', async () => {
  const ctx = new FakeContext();
  const bank = new FakeTabPage(ctx);
  const t = await openHotelUrl(bank as never, 'http://fakebank.test/hotel-html/a');
  const hotel = ctx.pages[0];
  const popup = new FakeTabPage(ctx, 'https://h.test/popup', hotel);
  const popup2 = new FakeTabPage(ctx, 'https://h.test/popup2', popup);
  const byHand = new FakeTabPage(ctx, 'https://example.test/vnc');
  const freshBank = new FakeTabPage(ctx, 'https://bank.storebrand.no/nb/netbank', bank);
  const bankPopup = new FakeTabPage(ctx, 'https://bank.storebrand.no/x', hotel);
  for (const p of [popup, byHand, freshBank, bankPopup, bank]) ctx.emit('page', p);
  await new Promise((r) => setTimeout(r, 5));
  ctx.emit('page', popup2);
  await new Promise((r) => setTimeout(r, 5));
  await t.close();
  assert.deepEqual([hotel.closed, popup.closed, popup2.closed, bank.closed, byHand.closed, freshBank.closed, bankPopup.closed],
    [true, true, true, false, false, false, false]);
  assert.equal(ctx.listenerCount('page'), 0);
  const after = new FakeTabPage(ctx);
  ctx.emit('page', after);
  assert.equal(after.closed, false);
});

test("strip: hrefs dropped in the page and its same-origin frames; frames it cannot reach are removed", async () => {
  const removed: string[] = [];
  const stripped: string[] = [];
  const mk = (name: string, links: string[], frames: unknown[]) => ({
    querySelectorAll: (sel: string) => (sel.startsWith('a[href]')
      ? links.map((l) => ({ removeAttribute: () => stripped.push(l) }))
      : frames),
    name,
  });
  const inner = mk('inner', ['in-1'], []);
  const frames = [
    { get contentDocument() { return inner; }, remove: () => removed.push('same-origin') },
    { get contentDocument(): unknown { throw new Error('cross-origin'); }, remove: () => removed.push('cross-origin') },
    { contentDocument: null, remove: () => removed.push('null') },
  ];
  const g = globalThis as unknown as Record<string, unknown>;
  g.document = mk('top', ['top-1', 'top-2'], frames);
  try {
    const page = fakePage({ url: 'https://efaktura.mastercard.no/x' });
    (page as unknown as { evaluate: unknown }).evaluate = async (fn: (a: unknown) => Promise<unknown>, a: { op: string }) => (a.op === 'strip' ? fn(a) : a.op === 'pdfCandidates' ? { embeds: [], links: [] } : '');
    const c = await captureHotel(tab('https://efaktura.mastercard.no/x', page), { earlyDownloadMs: 0 });
    assert.equal(c.kind, 'html-print');
  } finally {
    delete g.document;
  }
  assert.deepEqual(stripped, ['top-1', 'top-2', 'in-1']);
  assert.deepEqual(removed, ['cross-origin', 'null']);
});

test('Mastercard: a page without a PDF link is still printed; the page settles (network idle) first', async () => {
  const sent: Sent = [];
  const c = await captureHotel(tab('https://efaktura.mastercard.no/x', fakePage({ url: 'https://efaktura.mastercard.no/x' }, sent)));
  assert.equal(c.kind, 'html-print');
  const order = sent.map((x) => x.method);
  assert.ok(order.includes('load:networkidle'));
  assert.ok(order.indexOf('load:networkidle') < order.indexOf('Page.printToPDF'));
  assert.ok(order.indexOf('op:pdfCandidates') < order.indexOf('Page.printToPDF'));
});

test('none: the fallback screenshot waits for the page to settle', async () => {
  const sent: Sent = [];
  const c = await captureHotel(tab('http://unknown-hotel.test/x', fakePage({ print: async () => { throw new Error('PrintToPDF is not implemented'); }, url: 'http://unknown-hotel.test/x' }, sent)));
  assert.equal(c.kind, 'none');
  assert.ok(sent.some((x) => x.method === 'load:networkidle'));
});

test("a tab showing a PDF whose answer was not seen (opened by the bank): fetched again with the page's cookies", async () => {
  const url = 'https://e-faktura1.stralfors.net/inv/Ab12Cd34Ef56Gh78';
  const sent: Sent = [];
  const c = await captureHotel(tab(url, fakePage({ url, contentType: 'application/pdf', fetch: (u) => (u === url ? { status: 200, type: 'application/pdf', b64: b64('%PDF-1.4 again') } : null) }, sent)), { downloadMs: 0 });
  assert.deepEqual([c.kind, c.files.map((f) => f.data.toString())], ['pdf', ['%PDF-1.4 again']]);
  assert.ok(!sent.some((x) => x.method === 'Page.printToPDF'));
});

test('any hotel with no PDF on its own site: the page is printed (what the owner does by hand), links dropped first', async () => {
  const sent: Sent = [];
  const c = await captureHotel(tab('https://unknown-hotel.test/inv', fakePage({ url: 'https://unknown-hotel.test/inv' }, sent)), { earlyDownloadMs: 0 });
  assert.equal(c.kind, 'html-print');
  assert.ok(sent.some((x) => x.method === 'Page.printToPDF'));
});

// --- a PDF inside a JSON answer (Compello's pdf.js viewer, "Last ned" a <button>) ---

const jpdf = (extra = 0): Buffer => Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([0xfb, 0xef, 0xff, 0xfe, 0xf8, 0x3e]), Buffer.alloc(extra, 0x41), Buffer.from('\n%%EOF\n')]);
const jsonResp = (url: string, body: string, type = 'application/json; charset=utf-8', status = 200) =>
  ({ url: () => url, status: () => status, headers: () => ({ 'content-type': type }), body: async () => Buffer.from(body) });
const COMPELLO_API = 'https://einvoicepublicapi.compello.com/api/v1/invoicedata/x/compsign.Ab12Cd34Ef56Gh78';

test('largestPdfInJson: base64 PDFs in a JSON body (standard, URL-safe, JSON escapes); truncated or not a PDF ignored; the largest wins', () => {
  const small = jpdf();
  const big = jpdf(300);
  assert.ok(/[+/]/.test(small.toString('base64')));
  const one = largestPdfInJson(Buffer.from(JSON.stringify({ meta: { n: 1 }, document: { content: small.toString('base64') } })));
  assert.deepEqual(one, small);
  assert.deepEqual(largestPdfInJson(Buffer.from(`{"d":"${small.toString('base64url')}"}`)), small);
  // .NET (+) and PHP (\/) escapes, a MIME line break.
  const esc = small.toString('base64').replace(/\+/g, '\\u002B').replace(/\//g, '\\/').replace('CiUl', 'Ci\\r\\nUl');
  assert.deepEqual(largestPdfInJson(Buffer.from(`{"d":"${esc}"}`)), small);
  const b = big.toString('base64');
  assert.equal(largestPdfInJson(Buffer.from(`{"d":"${b.slice(0, b.length - 12)}"}`)), null, 'truncated: no %%EOF');
  assert.equal(largestPdfInJson(Buffer.from('{"d":"JVBERi0xLjQK!!"}')), null);
  assert.equal(largestPdfInJson(Buffer.from(`{"d":"${Buffer.from('%PDF-1.4 no end').toString('base64')}"}`)), null);
  assert.deepEqual(largestPdfInJson(Buffer.from(JSON.stringify([small.toString('base64'), b, small.toString('base64')]))), big);
  assert.equal(largestPdfInJson(Buffer.from(JSON.stringify([small.toString('base64')])), small.length), null, 'not bigger than one we have');
});

test('JsonPdfs: JSON answers on the pinned site only (never a bank host, never off-site), largest kept; answers before the pin wait for it', async () => {
  const small = jpdf();
  const big = jpdf(500);
  const j = new JsonPdfs();
  const ee = new EventEmitter();
  j.watch(ee as never);
  ee.emit('response', jsonResp(COMPELLO_API, JSON.stringify({ d: small.toString('base64') })));
  assert.equal(await j.pdf(100), null);
  j.setPin(COMPELLO);
  assert.deepEqual(await j.pdf(1000), small);
  ee.emit('response', jsonResp('https://www.storebrand.no/api/x', JSON.stringify({ d: big.toString('base64') })));
  ee.emit('response', jsonResp('https://evil.test/api/x', JSON.stringify({ d: big.toString('base64') })));
  ee.emit('response', jsonResp(COMPELLO_API, JSON.stringify({ d: big.toString('base64') }), 'text/html'));
  ee.emit('response', jsonResp(COMPELLO_API, JSON.stringify({ d: big.toString('base64') }), 'application/json', 500));
  ee.emit('response', jsonResp(COMPELLO_API, `{"d":"${big.toString('base64').slice(0, 40)}"}`));
  assert.deepEqual(await j.pdf(1000), small);
  ee.emit('response', jsonResp(COMPELLO_API, JSON.stringify({ d: big.toString('base64') }), 'text/plain'));
  assert.deepEqual(await j.pdf(1000), big);
  ee.emit('response', jsonResp(COMPELLO_API, JSON.stringify({ d: small.toString('base64') })));
  assert.deepEqual(await j.pdf(1000), big, 'the largest wins');
  let read = false;
  ee.emit('response', { ...jsonResp(COMPELLO_API, '{}'), headers: () => ({ 'content-type': 'application/json', 'content-length': String(31 * 1024 * 1024) }),
    body: async () => { read = true; return Buffer.from('{}'); } });
  await j.pdf(100);
  assert.equal(read, false, 'over the size cap: not read');
  j.stop();
  assert.equal(ee.listenerCount('response'), 0);
  assert.equal(await j.pdf(100), null);
});

test('Compello (JSON with the PDF, "Last ned" a <button>): the PDF from the JSON answer, nothing clicked or fetched, not printed', async () => {
  const sent: Sent = [];
  const j = new JsonPdfs(COMPELLO);
  j.onResponse(jsonResp(COMPELLO_API, JSON.stringify({ pages: 1, file: jpdf().toString('base64') })) as never);
  const c = await captureHotel({ ...tab(COMPELLO, fakePage({ url: COMPELLO }, sent)), json: j }, { earlyDownloadMs: 0 });
  assert.deepEqual([c.kind, c.files.map((f) => f.data)], ['pdf', [jpdf()]]);
  const order = sent.map((x) => x.method);
  assert.ok(order.includes('load:networkidle'));
  assert.ok(!order.some((m) => m === 'op:pdfCandidates' || m === 'op:click' || m === 'op:fetch' || m === 'Page.printToPDF'), order.join(' '));
  // A JSON without a PDF: on to the page's links and the print as before.
  const j2 = new JsonPdfs(COMPELLO);
  j2.onResponse(jsonResp(COMPELLO_API, '{"status":"ok"}') as never);
  const c2 = await captureHotel({ ...tab(COMPELLO, fakePage({ url: COMPELLO })), json: j2 }, { earlyDownloadMs: 0 });
  assert.equal(c2.kind, 'html-print');
});

// --- edok.ec.evry.com: href="" section links, documents at visDokument.pdf?index=i ---

test('dispositionName: the file name without extension, folder or odd characters', () => {
  assert.equal(dispositionName('inline;filename=Forsikringsbevis.pdf'), 'Forsikringsbevis');
  assert.equal(dispositionName('inline;filename=Vilkar_bil.pdf'), 'Vilkar bil');
  assert.equal(dispositionName('attachment; filename="Faktura 2026.pdf"'), 'Faktura 2026');
  assert.equal(dispositionName("inline; filename*=UTF-8''Vilk%C3%A5r%20bil.pdf; filename=\"x.pdf\""), 'Vilkår bil');
  assert.equal(dispositionName('inline; filename="../a\\b:c.pdf"'), 'b c');
  assert.equal(dispositionName('inline'), '');
  assert.equal(dispositionName(''), '');
});

test('multiDoc edok: visDokument.pdf?index=0,1,… fetched until one is not a PDF; titles from the file name, else the section link; no clicks, other links not followed', async () => {
  const sent: Sent = [];
  const base = 'https://edok.ec.evry.com/edok/visDokument.pdf?index=';
  const page = fakePage({
    url: MULTI,
    links: [
      { href: MULTI, text: 'Forsikringsbevis', empty: true },
      { href: MULTI, text: 'Vilkår', empty: true },
      { href: MULTI, text: 'Prisinformasjon', empty: true },
      { href: `${MULTI}&doc=x`, text: 'Annet' },
    ] as never,
    fetch: (url) => {
      if (url === `${base}0`) return { status: 200, type: 'application/pdf', b64: b64('%PDF-1.4 a'), disposition: 'inline;filename=Forsikringsbevis_Tok3nAbcdef123456.pdf' };
      if (url === `${base}1`) return { status: 200, type: 'application/pdf', b64: b64('%PDF-1.4 b'), disposition: 'inline' };
      if (url === `${base}2`) return { status: 200, type: 'application/pdf', b64: b64('%PDF-1.4 c') };
      if (url === `${base}3`) return { status: 404, type: 'text/html' };
      return { status: 200, type: 'application/pdf', b64: b64('%PDF-1.4 other') };
    },
    newPage: async () => { throw new Error('no tab may be opened'); },
  }, sent);
  const c = await captureHotel(tab(MULTI, page));
  assert.deepEqual(c.documents!.map((d) => [d.title, d.kind, d.data.toString()]), [
    ['Faktura side', 'html-print', '%PDF-1.4 printed'],
    ['Forsikringsbevis REDACTED', 'pdf', '%PDF-1.4 a'],
    ['Vilkår', 'pdf', '%PDF-1.4 b'],
    ['Prisinformasjon', 'pdf', '%PDF-1.4 c'],
  ]);
  assert.equal(c.note, undefined);
  const fetched = sent.filter((x) => x.method === 'op:fetch').map((x) => (x.params as { url: string }).url);
  assert.deepEqual(fetched, [0, 1, 2, 3].map((i) => base + i));
  assert.ok(!sent.some((x) => x.method === 'op:click'));
  // Not application/pdf: the series stops there; no section text: "Dokument <n>".
  const c2 = await captureHotel(tab(MULTI, fakePage({ url: MULTI, fetch: (url) => (url === `${base}0`
    ? { status: 200, type: 'application/pdf', b64: b64('%PDF-1.4 a') } : { status: 200, type: 'application/octet-stream', b64: b64('%PDF-1.4 b') }) })));
  assert.deepEqual(c2.documents!.map((d) => d.title), ['Faktura side', 'Dokument 1']);
});

test('genericDocName / seriesTitles: a file name that says nothing (or the same one twice) gives way to the section link text', () => {
  for (const g of ['dokument', 'Document', 'file', 'fil 2', 'Faktura', 'faktura 123456', 'faktura-12', 'invoice_7', 'pdf', '20261207', 'Vedlegg 1']) assert.equal(genericDocName(g), true, g);
  for (const n of ['Forsikringsbevis', 'Faktura side', 'Vilkår bil', 'Fakturagrunnlag', 'Prisinformasjon 2026']) assert.equal(genericDocName(n), false, n);
  const sections = ['Forsikringsdokumenter', 'Faktura', 'Annen informasjon', 'eFaktura i nettbanken'];
  // Four generic names -> the section links in page order.
  assert.deepEqual(seriesTitles(['dokument', 'dokument', 'faktura 1234', 'file'], sections), sections);
  // The same (not generic) name for several documents counts as generic too.
  assert.deepEqual(seriesTitles(['Vedtak', 'vedtak', 'Vilkår'], sections), ['Forsikringsdokumenter', 'Faktura', 'Vilkår']);
  // A good name wins; no section text: the name, else Dokument <n>.
  assert.deepEqual(seriesTitles(['Forsikringsbevis', '', 'dokument'], ['A']), ['Forsikringsbevis', 'Dokument 2', 'dokument']);
});

test('multiDoc edok: generic file names (Content-Disposition) titled by the i-th href="" link', async () => {
  const base = 'https://edok.ec.evry.com/edok/visDokument.pdf?index=';
  const names = ['dokument.pdf', 'dokument.pdf', 'faktura_123456.pdf', 'file.pdf'];
  const page = fakePage({
    url: MULTI,
    links: ['Forsikringsdokumenter', 'Faktura', 'Annen informasjon', 'eFaktura i nettbanken'].map((text) => ({ href: MULTI, text, empty: true })) as never,
    fetch: (url) => {
      const i = Number(url.slice(base.length));
      return url.startsWith(base) && i < 4 ? { status: 200, type: 'application/pdf', b64: b64(`%PDF-1.4 ${i}`), disposition: `inline;filename=${names[i]}` } : { status: 404, type: 'text/html' };
    },
    newPage: async () => { throw new Error('no tab may be opened'); },
  });
  const c = await captureHotel(tab(MULTI, page));
  assert.deepEqual(c.documents!.map((d) => d.title), ['Faktura side', 'Forsikringsdokumenter', 'Faktura', 'Annen informasjon', 'eFaktura i nettbanken']);
});

test('multiDoc edok: the series stops at MAX_INVOICE_BYTES', async () => {
  const big = Buffer.alloc(25 * 1024 * 1024, 0x20);
  big.write('%PDF-1.4', 0);
  const b = big.toString('base64');
  const sent: Sent = [];
  const c = await captureHotel(tab(MULTI, fakePage({ url: MULTI,
    fetch: (_u, max) => (big.length > max ? { status: 200, type: 'application/pdf', big: true } : { status: 200, type: 'application/pdf', b64: b }) }, sent)));
  assert.equal(c.documents!.length, 3);
  assert.ok(c.documents!.reduce((n, d) => n + d.data.length, 0) <= MAX_INVOICE_BYTES);
  const maxes = sent.filter((x) => x.method === 'op:fetch').map((x) => (x.params as { max: number }).max);
  assert.ok(maxes[maxes.length - 1] < 25 * 1024 * 1024);
});
