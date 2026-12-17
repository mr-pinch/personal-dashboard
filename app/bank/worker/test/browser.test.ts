// capture() with a fake page (no Chrome): pause/resume and redaction of
// typed input in traffic and debug lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_PLAYWRIGHT_OBJECTS, capPlaywrightObjects, capture, clearBrowserData, clearOrigins, memoryLine, originsToClear, recording, replacePage, seenOrigins, setCaptureOptions } from '../src/browser.ts';
import type { CapturePage, CaptureRequest, ClearPage } from '../src/browser.ts';

const SENTINEL = 'S3cret sentinel&1';

function fakeRequest(url: string, postData: string | null, body = 'ok'): CaptureRequest {
  return {
    method: () => (postData === null ? 'GET' : 'POST'),
    url: () => url,
    postData: () => postData,
    failure: () => null,
    allHeaders: async () => ({ 'content-type': 'application/x-www-form-urlencoded' }),
    response: async () => ({ status: () => 200, body: async () => Buffer.from(body), allHeaders: async () => ({}) }),
    sizes: async () => ({ responseBodySize: body.length }),
  } as unknown as CaptureRequest;
}

function readAll(dir: string): string {
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

test('same-document navigation keeps recording paused; a load resumes it; typed values are redacted', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const conn = 'capa';
  const page = new EventEmitter() as unknown as CapturePage & EventEmitter;
  capture(page, conn, data, true);
  capture(page, conn, data, true); // a second call adds no listeners
  assert.equal((page as EventEmitter).listenerCount('requestfinished'), 1);

  const send = async (req: CaptureRequest) => {
    (page as EventEmitter).emit('request', req);
    (page as EventEmitter).emit('requestfinished', req);
    await settle();
  };
  const enc = encodeURIComponent(SENTINEL);
  const formEnc = enc.replace(/%20/g, '+');

  // input-needed -> paused; the user answers; the page submits.
  recording.pause(conn);
  recording.addTyped(conn, SENTINEL);
  recording.resumeAfterNavigation(conn);
  await send(fakeRequest(`https://bank.test/login?pw=${enc}`, `pw=${formEnc}`));

  // Same-document navigation (pushState / hash): Playwright's framenavigated,
  // but no load. Still paused.
  (page as EventEmitter).emit('framenavigated', {});
  await send(fakeRequest(`https://bank.test/spa?code=${enc}`, `code=${formEnc}`));
  let debug = readAll(path.join(data, 'debug'));
  assert.equal(debug, '', 'no debug line while paused');
  let traffic = readAll(path.join(data, 'traffic'));
  assert.equal(traffic.trim().split('\n').length, 2);
  assert.ok(traffic.includes('https://bank.test/spa?[paused]'), traffic);

  // A new document loads: recording resumes, redaction still applies.
  (page as EventEmitter).emit('load');
  await send(fakeRequest(`https://bank.test/home?x=${enc}`, `echo=${formEnc}&raw=${SENTINEL}`, `hello ${SENTINEL}`));
  await send(fakeRequest('https://bank.test/plain', null, 'plain body'));
  debug = readAll(path.join(data, 'debug'));
  traffic = readAll(path.join(data, 'traffic'));
  const lines = debug.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].url, 'https://bank.test/home?x=[redacted]');
  assert.equal(lines[0].requestBody, 'echo=[redacted]&raw=[redacted]');
  assert.equal(lines[0].responseBodyBase64, null);
  assert.equal(lines[0].responseBodyRedacted, true);
  assert.equal(Buffer.from(lines[1].responseBodyBase64, 'base64').toString(), 'plain body');
  for (const text of [debug, traffic]) {
    for (const v of [SENTINEL, enc, formEnc]) assert.ok(!text.includes(v), `found ${v} in ${text}`);
  }

  // After the job: values forgotten, but a request started while they were
  // known is still redacted when it finishes later.
  const late = fakeRequest(`https://bank.test/late?pw=${enc}`, null);
  (page as EventEmitter).emit('request', late);
  recording.forgetTyped(conn);
  (page as EventEmitter).emit('requestfinished', late);
  await settle();
  assert.ok(!readAll(path.join(data, 'traffic')).includes(enc));
  assert.ok(!readAll(path.join(data, 'debug')).includes(enc));
});

test('a value with !\'()~"\\ and a space is redacted from query, form, JSON and response bodies', async () => {
  const HARD = `Hemm "el\\ig!'(1)~ x`;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const conn = 'capb';
  const page = new EventEmitter() as unknown as CapturePage & EventEmitter;
  capture(page, conn, data, true);
  recording.resume(conn);
  recording.addTyped(conn, HARD);
  const url = new URL('https://bank.test/a');
  url.searchParams.set('pw', HARD); // what the browser sends for a GET form
  const form = new URLSearchParams({ pw: HARD }).toString();
  const reqs = [
    fakeRequest(url.toString(), form),
    fakeRequest('https://bank.test/json', JSON.stringify({ pw: HARD })),
    fakeRequest('https://bank.test/echo', null, JSON.stringify({ echoed: HARD })),
  ];
  for (const r of reqs) {
    (page as EventEmitter).emit('request', r);
    (page as EventEmitter).emit('requestfinished', r);
  }
  await settle();
  recording.forgetTyped(conn);
  const debug = readAll(path.join(data, 'debug'));
  const traffic = readAll(path.join(data, 'traffic'));
  const lines = debug.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].requestBody, 'pw=[redacted]');
  assert.equal(lines[0].url, 'https://bank.test/a?pw=[redacted]');
  assert.equal(lines[1].requestBody, '{"pw":"[redacted]"}');
  assert.equal(lines[2].responseBodyRedacted, true);
  const encs = [HARD, form.slice(3), encodeURIComponent(HARD), JSON.stringify(HARD).slice(1, -1)];
  for (const text of [debug, traffic]) for (const v of encs) assert.ok(!text.includes(v), `found ${v} in ${text}`);
});

test('clearOrigins: https and http per host, *.domain gives the domain, junk dropped', () => {
  assert.deepEqual(clearOrigins(['fakebank.test', '*.bankid.no', 'FAKEBANK.test.', '', 'a/b']),
    ['https://fakebank.test', 'http://fakebank.test', 'https://bankid.no', 'http://bankid.no']);
});

test('clearBrowserData: cookies, cache, storage per origin (all), then detach', async () => {
  const sent: [string, object | undefined][] = [];
  let detached = false;
  const page: ClearPage = {
    context: () => ({
      newCDPSession: async () => ({
        send: async (m: string, p?: object) => { sent.push([m, p]); return {}; },
        detach: async () => { detached = true; },
      }),
    }),
  };
  await clearBrowserData(page, clearOrigins(['fakebank.test']));
  assert.deepEqual(sent, [
    ['Network.clearBrowserCookies', undefined],
    ['Network.clearBrowserCache', undefined],
    ['Storage.clearDataForOrigin', { origin: 'https://fakebank.test', storageTypes: 'all' }],
    ['Storage.clearDataForOrigin', { origin: 'http://fakebank.test', storageTypes: 'all' }],
  ]);
  assert.ok(detached);
});

test('origins seen by capture are cleared too (a subdomain of a *.domain entry)', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const page = new EventEmitter() as unknown as CapturePage & EventEmitter;
  capture(page, 'seen-a', data, false);
  for (const u of ['https://login.sub.bank.test/x?y=1', 'https://login.sub.bank.test/z', 'data:text/plain,x', 'blob:https://q.test/1']) {
    (page as EventEmitter).emit('request', fakeRequest(u, null));
  }
  assert.deepEqual(seenOrigins('seen-a'), ['https://login.sub.bank.test']);
  assert.deepEqual(seenOrigins('other'), []);
  assert.deepEqual(originsToClear('seen-a', ['*.bank.test']),
    ['https://bank.test', 'http://bank.test', 'https://login.sub.bank.test']);
});

test('replacePage: fresh page first (captured, adopted), then every old page closed', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const order: string[] = [];
  type P = EventEmitter & { name: string; close(): Promise<void> };
  const mk = (name: string): P => Object.assign(new EventEmitter(), {
    name,
    close: async () => { order.push(`close ${name}`); pages.splice(pages.indexOf(p(name)), 1); },
  });
  const pages: P[] = [mk('old1'), mk('old2')];
  const p = (name: string) => pages.find((x) => x.name === name)!;
  const ctx = { newPage: async () => { const f = mk('fresh'); pages.push(f); order.push('new'); return f; }, pages: () => [...pages] };
  const fresh = await replacePage(ctx, 'rp-a', { dataDir: data }, (f) => order.push(`adopt ${f.name}`));
  assert.equal(fresh.name, 'fresh');
  assert.deepEqual(order, ['new', 'adopt fresh', 'close old1', 'close old2']);
  assert.deepEqual(pages.map((x) => x.name), ['fresh']);
  assert.ok(fresh.listenerCount('request') > 0, 'capture attached to the fresh page');
});

// --- explore capture options -------------------------------------------------

const FNR = '01010112345';
const TYPED_BY_HAND = 'Hunter2-typed-by-hand';

function hdrRequest(url: string, postData: string | null, body: string | Buffer, reqHeaders: Record<string, string>, respHeaders: Record<string, string>, failed = false): CaptureRequest {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return {
    method: () => (postData === null ? 'GET' : 'POST'),
    url: () => url,
    postData: () => postData,
    failure: () => (failed ? { errorText: `net::ERR_FAILED for ${FNR}` } : null),
    allHeaders: async () => reqHeaders,
    response: async () => ({ status: () => 200, body: async () => buf, allHeaders: async () => respHeaders }),
    sizes: async () => ({ responseBodySize: buf.length }),
  } as unknown as CaptureRequest;
}

async function sendAll(page: EventEmitter, reqs: CaptureRequest[], failed = false): Promise<void> {
  for (const r of reqs) {
    page.emit('request', r);
    page.emit(failed ? 'requestfailed' : 'requestfinished', r);
  }
  await settle();
}

const REQ_HEADERS = { Cookie: 'sid=abc123cookie', authorization: 'Bearer tok-xyz', 'x-customer': FNR, accept: 'application/json' };
const RESP_HEADERS = { 'Set-Cookie': 'sid=newcookie456; HttpOnly', 'content-type': 'application/json', location: `/kunde/${FNR}` };

test('explore capture: no request body, cookie/auth header values redacted, fnr redacted in URL, query, headers, body, errors', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const conn = 'explore-a';
  setCaptureOptions(conn, { requestBodies: false, redactHeaderValues: true, textBodiesOnly: true, redactValues: [FNR] });
  const page = new EventEmitter() as unknown as CapturePage & EventEmitter;
  capture(page, conn, data, true);
  await sendAll(page, [
    hdrRequest(`https://bank.example.test/api/kunde/${FNR}?fnr=${FNR}&x=1`, `{"username":"${FNR}","password":"${TYPED_BY_HAND}"}`,
      `{"customer":{"ssn":"${FNR}","name":"Fake Person"}}`, REQ_HEADERS, RESP_HEADERS),
    hdrRequest('https://bank.example.test/login', `password=${TYPED_BY_HAND}`, 'plain ok', REQ_HEADERS, RESP_HEADERS),
  ]);
  await sendAll(page, [hdrRequest(`https://bank.example.test/fail?id=${FNR}`, `pw=${TYPED_BY_HAND}`, '', REQ_HEADERS, RESP_HEADERS, true)], true);

  const debug = readAll(path.join(data, 'debug'));
  const traffic = readAll(path.join(data, 'traffic'));
  for (const text of [debug, traffic]) {
    for (const v of [FNR, TYPED_BY_HAND, 'abc123cookie', 'tok-xyz', 'newcookie456']) assert.ok(!text.includes(v), `found ${v} in ${text}`);
  }
  const lines = debug.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].url, 'https://bank.example.test/api/kunde/[redacted]?fnr=[redacted]&x=1');
  assert.equal(lines[0].requestBody, null);
  assert.equal(lines[0].requestBodyOmitted, true);
  assert.deepEqual(lines[0].requestHeaders, { Cookie: '<redacted>', authorization: '<redacted>', 'x-customer': '[redacted]', accept: 'application/json' });
  assert.deepEqual(lines[0].responseHeaders, { 'Set-Cookie': '<redacted>', 'content-type': 'application/json', location: '/kunde/[redacted]' });
  // The body is kept (it is what we came to learn), with the fnr replaced.
  assert.equal(Buffer.from(lines[0].responseBodyBase64, 'base64').toString(), '{"customer":{"ssn":"[redacted]","name":"Fake Person"}}');
  assert.equal(lines[0].responseBodyRedacted, false);
  assert.equal(lines[1].requestBody, null);
  assert.equal(Buffer.from(lines[1].responseBodyBase64, 'base64').toString(), 'plain ok');
  const tl = traffic.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(tl.length, 3);
  assert.equal(tl[2].url, 'https://bank.example.test/fail?id=[redacted]');
  assert.equal(tl[2].failure, 'net::ERR_FAILED for [redacted]');
});

test('explore capture: a non-UTF-8 body with the fnr is dropped; debug off writes no debug line', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const conn = 'explore-b';
  setCaptureOptions(conn, { requestBodies: false, redactHeaderValues: true, textBodiesOnly: true, redactValues: [FNR] });
  const page = new EventEmitter() as unknown as CapturePage & EventEmitter;
  capture(page, conn, data, true);
  const bin = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00]), Buffer.from(FNR)]);
  await sendAll(page, [hdrRequest('https://bank.example.test/latin', null, bin, {}, { 'content-type': 'text/plain' })]);
  const [line] = readAll(path.join(data, 'debug')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(line.responseBodyBase64, null);
  assert.equal(line.responseBodyRedacted, true);

  const data2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const page2 = new EventEmitter() as unknown as CapturePage & EventEmitter;
  capture(page2, conn, data2, false);
  await sendAll(page2, [hdrRequest(`https://bank.example.test/x?f=${FNR}`, `password=${TYPED_BY_HAND}`, 'ok', {}, {})]);
  assert.equal(readAll(path.join(data2, 'debug')), '');
  const t = readAll(path.join(data2, 'traffic'));
  assert.ok(t.includes('/x?f=[redacted]') && !t.includes(FNR) && !t.includes(TYPED_BY_HAND), t);
});

test('non-explore capture: request body kept, cookie/auth header values redacted (defaults)', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const page = new EventEmitter() as unknown as CapturePage & EventEmitter;
  capture(page, 'plain-a', data, true);
  await sendAll(page, [hdrRequest('https://bank.test/api?x=1', 'a=1', 'resp', REQ_HEADERS, RESP_HEADERS)]);
  const [line] = readAll(path.join(data, 'debug')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(line.requestBody, 'a=1');
  assert.equal('requestBodyOmitted' in line, false);
  assert.deepEqual(line.requestHeaders, { ...REQ_HEADERS, Cookie: '<redacted>', authorization: '<redacted>' });
  assert.deepEqual(line.responseHeaders, { ...RESP_HEADERS, 'Set-Cookie': '<redacted>' });
  assert.equal(Buffer.from(line.responseBodyBase64, 'base64').toString(), 'resp');
});

test('non-explore capture with an fnr: redacted in URL, request body, headers, response body; bodies kept', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const conn = 'plain-fnr';
  setCaptureOptions(conn, { redactValues: [FNR] }); // what main.ts sets for every connection with an fnr file
  const page = new EventEmitter() as unknown as CapturePage & EventEmitter;
  capture(page, conn, data, true);
  await sendAll(page, [
    hdrRequest(`https://bank.test/login?nnin=${FNR}`, `nnin=${FNR}&next=1`, `{"user":"${FNR}","name":"Fake Person"}`,
      REQ_HEADERS, RESP_HEADERS),
  ]);
  const debug = readAll(path.join(data, 'debug'));
  const traffic = readAll(path.join(data, 'traffic'));
  for (const text of [debug, traffic]) {
    for (const v of [FNR, 'abc123cookie', 'tok-xyz', 'newcookie456']) assert.ok(!text.includes(v), `found ${v} in ${text}`);
  }
  const [line] = debug.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(line.url, 'https://bank.test/login?nnin=[redacted]');
  assert.equal(line.requestBody, 'nnin=[redacted]&next=1');
  assert.equal(line.requestHeaders['x-customer'], '[redacted]');
  assert.equal(Buffer.from(line.responseBodyBase64, 'base64').toString(), '{"user":"[redacted]","name":"Fake Person"}');
});

const b64url = (x: string) => Buffer.from(x).toString('base64url');
const jwt = (payload: object) => `${b64url('{"alg":"RS256","typ":"JWT"}')}.${b64url(JSON.stringify(payload))}.c2lnbmF0dXJlLWZha2U`;

test('explore capture: JWTs carrying the fnr (body, URL, custom header) and base64 fnr are redacted', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const conn = 'explore-c';
  // redactTokens off: this tests the fnr-JWT redaction on its own.
  setCaptureOptions(conn, { requestBodies: false, redactHeaderValues: true, textBodiesOnly: true, redactTokens: false, redactValues: [FNR] });
  const page = new EventEmitter() as unknown as CapturePage & EventEmitter;
  capture(page, conn, data, true);
  const idToken = jwt({ pid: FNR, iss: 'https://idp.example.test', nonce: 'n-1' });
  const formattedTok = jwt({ sub: '010101 12345' });
  const plainTok = jwt({ sub: 'fake-user-1' });
  const b64 = Buffer.from(`{"ssn":"${FNR}"}`).toString('base64');
  await sendAll(page, [
    hdrRequest(`https://bank.example.test/cb?id_token=${idToken}&state=${encodeURIComponent(b64)}`, null,
      JSON.stringify({ access_token: idToken, id_token: formattedTok, other: plainTok, name: 'Fake Person', shown: '010101-12345' }),
      { 'x-access-token': idToken }, { 'content-type': 'application/json; charset=utf-8', 'x-token': formattedTok }),
  ]);
  const debug = readAll(path.join(data, 'debug'));
  const traffic = readAll(path.join(data, 'traffic'));
  const [line] = debug.trim().split('\n').map((l) => JSON.parse(l));
  const body = Buffer.from(line.responseBodyBase64, 'base64').toString();
  assert.deepEqual(JSON.parse(body), { access_token: '<redacted>', id_token: '<redacted>', other: plainTok, name: 'Fake Person', shown: '[redacted]' });
  assert.ok(line.url.startsWith('https://bank.example.test/cb?id_token=<redacted>&state='), line.url);
  assert.equal(line.requestHeaders['x-access-token'], '<redacted>');
  assert.equal(line.responseHeaders['x-token'], '<redacted>');
  for (const text of [debug, traffic, body]) {
    for (const v of [FNR, idToken, formattedTok, b64, encodeURIComponent(b64), b64url(FNR), Buffer.from(FNR).toString('base64')]) {
      assert.ok(!text.includes(v), `found ${v} in ${text}`);
    }
  }
});

test('explore capture: non-text response bodies are not written (content-type and length only)', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const conn = 'explore-d';
  setCaptureOptions(conn, { requestBodies: false, redactHeaderValues: true, textBodiesOnly: true, redactValues: [FNR] });
  const page = new EventEmitter() as unknown as CapturePage & EventEmitter;
  capture(page, conn, data, true);
  const pdf = Buffer.concat([Buffer.from('%PDF-1.7 stream'), Buffer.from([0x78, 0x9c, 0x01, 0x02, 0xff])]);
  await sendAll(page, [
    hdrRequest('https://bank.example.test/doc.pdf', null, pdf, {}, { 'content-type': 'application/pdf' }),
    hdrRequest('https://bank.example.test/logo.png', null, 'PNGDATA', {}, { 'content-type': 'image/png' }),
    hdrRequest('https://bank.example.test/blob', null, 'raw', {}, {}),
    hdrRequest('https://bank.example.test/page', null, '<p>hei</p>', {}, { 'content-type': 'text/html; charset=utf-8' }),
    hdrRequest('https://bank.example.test/app.js', null, 'let x=1', {}, { 'content-type': 'application/javascript' }),
    hdrRequest('https://bank.example.test/f', null, 'a=1', {}, { 'content-type': 'application/x-www-form-urlencoded' }),
    hdrRequest('https://bank.example.test/x.xml', null, '<a/>', {}, { 'content-type': 'application/xml' }),
    hdrRequest('https://bank.example.test/p.json', null, '{}', {}, { 'content-type': 'application/problem+json' }),
  ]);
  const lines = readAll(path.join(data, 'debug')).trim().split('\n').map((l) => JSON.parse(l));
  const by = (p: string) => lines.find((l) => l.url.endsWith(p));
  for (const [p, ct, len] of [['/doc.pdf', 'application/pdf', pdf.length], ['/logo.png', 'image/png', 7], ['/blob', null, 3]] as const) {
    const l = by(p);
    assert.equal(l.responseBodyBase64, null, p);
    assert.equal(l.responseBodyOmitted, true, p);
    assert.equal(l.responseContentType, ct, p);
    assert.equal(l.responseBodyLength, len, p);
  }
  for (const [p, text] of [['/page', '<p>hei</p>'], ['/app.js', 'let x=1'], ['/f', 'a=1'], ['/x.xml', '<a/>'], ['/p.json', '{}']]) {
    assert.equal(Buffer.from(by(p).responseBodyBase64, 'base64').toString(), text, p);
    assert.equal('responseBodyOmitted' in by(p), false, p);
  }
});

test('non-explore capture still writes binary bodies', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const page = new EventEmitter() as unknown as CapturePage & EventEmitter;
  capture(page, 'plain-b', data, true);
  await sendAll(page, [hdrRequest('https://bank.test/doc.pdf', null, '%PDF-fake', {}, { 'content-type': 'application/pdf' })]);
  const [line] = readAll(path.join(data, 'debug')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(Buffer.from(line.responseBodyBase64, 'base64').toString(), '%PDF-fake');
  assert.equal('responseBodyOmitted' in line, false);
});

test('explore capture: redactTokens removes every JWT and token value, even without an fnr', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const conn = 'explore-tok';
  setCaptureOptions(conn, { requestBodies: false, redactHeaderValues: true, textBodiesOnly: true, redactTokens: true, redactValues: [] });
  const page = new EventEmitter() as unknown as CapturePage & EventEmitter;
  capture(page, conn, data, true);
  const access = jwt({ sub: 'fake-user-1', exp: 1 });
  const refresh = jwt({ typ: 'Refresh', sid: 'fake-session-1' });
  await sendAll(page, [
    hdrRequest(`https://bank.example.test/api/renew?refresh_token=${refresh}`, null,
      JSON.stringify({ accessToken: access, refresh_token: refresh, opaqueToken: 'opaque-abc-123', expiresIn: 300 }),
      { 'x-xsrf-token': 'csrf-fake-1' }, { 'content-type': 'application/json' }),
  ]);
  const debug = readAll(path.join(data, 'debug'));
  const traffic = readAll(path.join(data, 'traffic'));
  const [line] = debug.trim().split('\n').map((l) => JSON.parse(l));
  const body = Buffer.from(line.responseBodyBase64, 'base64').toString();
  assert.deepEqual(JSON.parse(body), { accessToken: '<redacted>', refresh_token: '<redacted>', opaqueToken: '<redacted>', expiresIn: 300 });
  assert.equal(line.url, 'https://bank.example.test/api/renew?refresh_token=<redacted>');
  assert.equal(line.requestHeaders['x-xsrf-token'], '<redacted>');
  for (const text of [debug, traffic, body]) {
    for (const v of [access, refresh, 'opaque-abc-123', 'csrf-fake-1']) assert.ok(!text.includes(v), `found ${v}`);
  }
});

test('non-explore capture redacts JWTs and token values too (redactTokens on by default)', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const page = new EventEmitter() as unknown as CapturePage & EventEmitter;
  capture(page, 'plain-tok', data, true);
  const tok = jwt({ sub: 'fake-user-1' });
  await sendAll(page, [hdrRequest(`https://bank.example.test/x?t=${tok}`, null, JSON.stringify({ access_token: 'opaque-abc-123', other: tok, n: 1 }), {}, { 'content-type': 'application/json' })]);
  const debug = readAll(path.join(data, 'debug'));
  const traffic = readAll(path.join(data, 'traffic'));
  const [line] = debug.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(JSON.parse(Buffer.from(line.responseBodyBase64, 'base64').toString()), { access_token: '<redacted>', other: '<redacted>', n: 1 });
  for (const text of [debug, traffic]) {
    for (const v of [tok, 'opaque-abc-123']) assert.ok(!text.includes(v), `found ${v}`);
  }
});

test('capture() twice on the same page records each request once (new-tab listener + explicit capture)', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const page = new EventEmitter() as unknown as CapturePage & EventEmitter;
  capture(page, 'twice', data, true);
  capture(page, 'twice', data, true);
  await sendAll(page, [hdrRequest('https://bank.example.test/once', null, '{}', {}, { 'content-type': 'application/json' })]);
  assert.equal(readAll(path.join(data, 'traffic')).trim().split('\n').length, 1);
});

// --- memory -------------------------------------------------------------

test('Playwright keeps at most MAX_PLAYWRIGHT_OBJECTS requests (the cap still works in this playwright-core)', async () => {
  const { createRequire } = await import('node:module');
  const { server } = createRequire(import.meta.url)('playwright-core/lib/coreBundle');
  assert.equal(capPlaywrightObjects(), true);
  try {
    // A page's Request dispatchers, as the connection's gc sees them.
    const conn = new server.DispatcherConnection(true);
    const disposed: string[] = [];
    const guids = Array.from({ length: MAX_PLAYWRIGHT_OBJECTS + 1 }, (_, i) => `request@${i}`);
    for (const g of guids) conn._dispatcherByGuid.set(g, { _dispose: () => disposed.push(g) });
    conn._dispatchersByBucket.set('Request', new Set(guids));
    conn.maybeDisposeStaleDispatchers('Request');
    assert.deepEqual(disposed, guids.slice(0, MAX_PLAYWRIGHT_OBJECTS / 10), 'the oldest tenth is dropped');
  } finally {
    server.setMaxDispatchersForTest(undefined);
  }
});

test('capture() keeps no request or response body once a request is logged', async () => {
  const v8 = await import('node:v8');
  const vm = await import('node:vm');
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc') as () => void;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const conn = 'capmem';
  setCaptureOptions(conn, { redactValues: ['01010112345'] });
  const page = new EventEmitter() as unknown as CapturePage & EventEmitter;
  capture(page, conn, data, true);
  recording.addTyped(conn, 'typed-value');
  const refs: WeakRef<object>[] = [];
  // In its own function: no frame of the test keeps the last request.
  const send = (): void => {
    const req = fakeRequest('https://bank.test/app.js', null, 'x'.repeat(256 * 1024));
    refs.push(new WeakRef(req));
    (page as EventEmitter).emit('request', req);
    (page as EventEmitter).emit('requestfinished', req);
  };
  for (let i = 0; i < 50; i++) send();
  await settle();
  recording.forgetTyped(conn);
  for (let i = 0; i < 5; i++) { gc(); await new Promise((r) => setImmediate(r)); }
  assert.equal(readAll(path.join(data, 'debug')).trim().split('\n').length, 50);
  assert.deepEqual(refs.flatMap((r, i) => (r.deref() === undefined ? [] : [i])), [], 'every request was collected');
});

test('memoryLine() gives heap, limit and rss in MB, and flags a high heap', () => {
  const M = 1048576;
  assert.equal(memoryLine({ heapUsed: 52 * M, rss: 150 * M }, 256 * M), 'bank-worker: memory heap 52/256 MB (20%), rss 150 MB');
  assert.equal(memoryLine({ heapUsed: 200 * M, rss: 400 * M }, 256 * M), 'bank-worker: memory heap 200/256 MB (78%), rss 400 MB - high');
});
