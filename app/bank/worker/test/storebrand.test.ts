// The storebrand implementation, the parts that run without the bank:
// login-page parsing, the observer (templates, token, log lines, session
// length), the transactions replay loop and the account key lookup. Fake
// data only. The page-driving code is verified by hand (plan Task 5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { accountKey, attachObserver, hotelUrlFrom, inSigningFlow, replayEFakturaView, userActive, keepaliveStamp, expiresAtFrom, findBankIdLoginUrl, loginStage, keepaliveLine, lastInteractionMs, Observer, passwordStep, replayTransactions, sessionLivedLine } from '../src/banks/storebrand.ts';
import type { ObsRequest, ObsResponse } from '../src/banks/storebrand.ts';
import { implementations } from '../src/registry.ts';
import type { SdcTemplate } from '../src/banks/storebrand-sdc.ts';

const SDC = 'https://api-proxy-neos.sdc.eu/api/neos';
const TOKEN = 'fake-token-aaaa';
const TOKEN2 = 'fake-token-bbbb';
const KEY = '00000000-0000-4000-8000-0000000000a1';
const GUID = '00000000-0000-4000-8000-0000000000b2';

const amt = (v: number) => ({ amount: v, currencyCode: 'NOK' });

function req(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string | null } = {}): ObsRequest {
  const headers = opts.headers ?? {};
  return {
    url: () => url,
    method: () => opts.method ?? 'POST',
    headers: () => headers,
    allHeaders: async () => headers,
    postData: () => opts.body ?? null,
  };
}
function resp(r: ObsRequest, status: number, body: unknown): ObsResponse {
  return { url: () => r.url(), status: () => status, json: async () => body, request: () => r };
}
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}
function observer(now = () => Date.UTC(2026, 0, 1, 12, 0, 0)) {
  const lines: string[] = [];
  const o = new Observer({ log: (l) => lines.push(l), now });
  return { o, lines };
}

// --- registry / factory ------------------------------------------------------

test('storebrand is registered with its allowlist, features and keepalive', () => {
  const factory = implementations.storebrand;
  assert.equal(typeof factory, 'function');
  const ctx = new EventEmitter() as EventEmitter & { pages(): unknown[] };
  ctx.pages = () => [];
  const page = { route: async () => {}, context: () => ctx, on: () => {} };
  const s = factory({ page: page as never, connection: { id: 'sb', implementation: 'storebrand', accounts: [] } as never, fnr: () => '' });
  assert.equal(s.id, 'storebrand');
  assert.deepEqual(s.allowlist(), ['bank.storebrand.no', 'www.storebrand.no', 'id.storebrand.no', 'assets.storebrand.no', 'api-proxy-neos.sdc.eu', 'azure-sign-p1.sdc.dk', 'auth.sdc.dk', 'api.storebrand.no', 'auth.storebrand.no']);
  assert.deepEqual([...s.features()].sort(), ['eFaktura', 'keepalive', 'payments', 'transactions']);
  assert.equal(typeof s.eFakturas, 'function');
  assert.equal(typeof s.openEFaktura, 'function');
  assert.equal(s.keepaliveSeconds, 150);
});

// --- login page ---------------------------------------------------------------

const BANKID_URL = `https://bank.storebrand.no/login/init?loginType=${GUID}&returnUri=%2fnb%2fnetbank&loginSequence=Default&referer=Default`;
const loginTypes = [
  { Id: '00000000-0000-4000-8000-0000000000c3', url: 'https://bank.storebrand.no/login/iframe', loginTypeName: 'sms Login', loginTypeMethod: 'IFrame', headline: 'Logg inn med passord', text: '', showDescription: false },
  { Id: GUID, url: BANKID_URL, loginTypeName: '', loginTypeMethod: 'Redirect', headline: 'BankID', text: '', showDescription: true },
];
const PAGE_URL = 'https://bank.storebrand.no/nb/login/?returnUri=%2fnb%2fnetbank';

test('findBankIdLoginUrl: the Redirect login type from a script variable', () => {
  const html = `<html><script>window.x = 1; var contextModel = ${JSON.stringify({ title: 'Logg inn [x]', loginTypes })};</script></html>`;
  assert.equal(findBankIdLoginUrl(html, PAGE_URL), BANKID_URL);
});

test('findBankIdLoginUrl: from inline application/json and from an HTML-escaped attribute', () => {
  const json = `<script type="application/json">${JSON.stringify({ contextModel: { loginTypes } })}</script>`;
  assert.equal(findBankIdLoginUrl(json, PAGE_URL), BANKID_URL);
  const attr = `<div data-model="${JSON.stringify({ contextModel: { loginTypes } }).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></div>`;
  assert.equal(findBankIdLoginUrl(attr, PAGE_URL), BANKID_URL);
});

test('findBankIdLoginUrl: a relative url is made absolute; another host or no Redirect type gives null', () => {
  const rel = [{ ...loginTypes[1], url: '/login/init?loginType=x' }];
  assert.equal(findBankIdLoginUrl(`<script>var contextModel = ${JSON.stringify({ loginTypes: rel })}</script>`, PAGE_URL), 'https://bank.storebrand.no/login/init?loginType=x');
  const other = [{ ...loginTypes[1], url: 'https://evil.example/login' }];
  assert.equal(findBankIdLoginUrl(`<script>var contextModel = ${JSON.stringify({ loginTypes: other })}</script>`, PAGE_URL), null);
  assert.equal(findBankIdLoginUrl(`<script>var contextModel = ${JSON.stringify({ loginTypes: [loginTypes[0]] })}</script>`, PAGE_URL), null);
  assert.equal(findBankIdLoginUrl('<html>no model</html>', PAGE_URL), null);
  assert.equal(findBankIdLoginUrl('<script>var contextModel = {"loginTypes": [ {"broken": </script>', PAGE_URL), null);
});

// --- observer ----------------------------------------------------------------

const sdcHeaders = {
  authorization: `Bearer ${TOKEN}`, 'ocp-apim-subscription-key': 'fake-sub-key', 'eu-device-id': 'fake-device',
  'x-sdc-session-id': 'FAKE123', sdcguid: 'fake-guid', 'content-type': 'application/json', cookie: 'x=1',
};

test('observer keeps the latest template per path, the bearer token and the session id', async () => {
  const { o, lines } = observer();
  const r1 = req(`${SDC}/ebanking-account/v1/api/transactions/list`, { headers: sdcHeaders, body: '{"scrollKey":""}' });
  await o.onRequest(r1);
  const r2 = req(`${SDC}/ebanking-account/v1/api/transactions/list`, { headers: { ...sdcHeaders, authorization: `Bearer ${TOKEN2}` }, body: '{"scrollKey":"2"}' });
  await o.onRequest(r2);
  await o.onRequest(req('https://bank.storebrand.no/nb/netbank', { method: 'GET', headers: { authorization: 'Bearer not-sdc' } }));
  const t = o.template('transactions')!;
  assert.equal(t.body, '{"scrollKey":"2"}');
  assert.equal(t.headers['ocp-apim-subscription-key'], 'fake-sub-key');
  assert.equal(t.headers.cookie, undefined);
  assert.equal(o.token, TOKEN2);
  assert.equal(o.sdcSessionId, 'FAKE123');
  assert.equal(o.template('accounts'), undefined);
  assert.deepEqual(lines, []);
});

test('observer: next() resolves with the next 200 JSON of that kind, null on timeout', async () => {
  const { o } = observer();
  const waiting = o.next('accounts', 5000);
  const r = req(`${SDC}/ebanking-account/v1/api/accounts/list`, { headers: sdcHeaders, body: '{}' });
  o.onRequest(r);
  await o.onResponse(resp(r, 401, { statusCode: 401 }));
  await o.onResponse(resp(req(`${SDC}/ebanking-account/v1/api/accounts/reverse-sweeps/list`), 200, { other: true }));
  await o.onResponse(resp(r, 200, { accountList: [] }));
  assert.deepEqual(await waiting, { accountList: [] });
  assert.deepEqual(o.latest('accounts'), { accountList: [] });
  assert.equal(await o.next('transactions', 10), null);
});

test('observer logs renew, extend, logout and 401 with time and name only', async () => {
  const { o, lines } = observer();
  await o.onRequest(req('https://bank.storebrand.no/api/sdc/security/accesstoken/renew', { headers: { cookie: 'secret=1' } }));
  await o.onRequest(req('https://bank.storebrand.no/api/sdc/security/accesstoken/extendusersession'));
  await o.onRequest(req('https://bank.storebrand.no/api/sdc/security/logout', { body: '{}' }));
  const r = req(`${SDC}/ebanking-einvoice/v1/api/e-invoice/1`, { method: 'GET', headers: sdcHeaders });
  await o.onRequest(r);
  await o.onResponse(resp(r, 401, { _message: 'IDX10223 expired' }));
  await o.onResponse(resp(req(`${SDC}/ebanking-account/v1/api/transactions/reservations/list`), 403, { code: 'EB00403' }));
  o.idleDialogSeen();
  assert.deepEqual(lines, [
    'storebrand: 2026-01-01T12:00:00.000Z accesstoken/renew',
    'storebrand: 2026-01-01T12:00:00.000Z accesstoken/extendusersession',
    'storebrand: 2026-01-01T12:00:00.000Z security/logout',
    'storebrand: 2026-01-01T12:00:00.000Z sdc-api 401',
    'storebrand: 2026-01-01T12:00:00.000Z idle dialog showing',
  ]);
  assert.ok(!lines.join('\n').includes(TOKEN));
});

test('session length: logged in, then one "session lived" line when found gone', () => {
  let t = Date.UTC(2026, 0, 1, 12, 0, 0);
  const { o, lines } = observer(() => t);
  o.sessionGone('keepalive found the login page'); // never logged in: nothing
  o.loggedIn();
  t += 37 * 60_000 + 30_000;
  o.sessionGone('keepalive found the login page');
  o.sessionGone('again');
  assert.deepEqual(lines, ['storebrand: logged in', 'storebrand: session lived 37.5 min (keepalive found the login page)']);
  assert.equal(sessionLivedLine(90_000, 'x'), 'storebrand: session lived 1.5 min (x)');
});

test('session length: a main-frame redirect to the login or logged-out page ends the session', () => {
  let t = Date.UTC(2026, 0, 1, 12, 0, 0);
  const { o, lines } = observer(() => t);
  const frame = (url: string, main = true) => ({ url: () => url, parentFrame: () => (main ? null : {}) });
  o.loggedIn();
  t += 6 * 60_000;
  o.onNavigated(frame('https://bank.storebrand.no/nb/netbank'));
  o.onNavigated(frame('https://bank.storebrand.no/nb/login/?returnUri=x', false));
  assert.equal(lines.length, 1);
  o.onNavigated(frame('https://bank.storebrand.no/nb/login/?returnUri=x'));
  assert.equal(lines[1], 'storebrand: session lived 6.0 min (redirected to the login page)');
  o.loggedIn();
  o.onNavigated(frame('https://www.storebrand.no/infosider/utlogget-nettbank'));
  assert.equal(lines[3], 'storebrand: session lived 0.0 min (logout redirect)');
});

test('attachObserver: every page of the context, once each, also new ones', async () => {
  const { o } = observer();
  const p1 = new EventEmitter();
  const ctx = Object.assign(new EventEmitter(), { pages: () => [p1] });
  attachObserver(ctx as never, o);
  attachObserver(ctx as never, o);
  assert.equal(p1.listenerCount('request'), 1);
  assert.equal(ctx.listenerCount('page'), 1);
  const p2 = new EventEmitter();
  ctx.emit('page', p2);
  assert.equal(p2.listenerCount('request'), 1);
  p2.emit('request', req(`${SDC}/ebanking-account/v1/api/accounts/list`, { headers: sdcHeaders, body: '{}' }));
  await settle();
  assert.equal(o.token, TOKEN);
  // A new observer on the same context (after a sign out) takes over.
  const { o: o2 } = observer();
  attachObserver(ctx as never, o2);
  assert.equal(p1.listenerCount('request'), 1);
  p1.emit('request', req(`${SDC}/x/v1/api/y`, { headers: { authorization: `Bearer ${TOKEN2}` } }));
  await settle();
  assert.equal(o2.token, TOKEN2);
  assert.equal(o.token, TOKEN);
});

// --- replay ---------------------------------------------------------------------

const template: SdcTemplate = {
  url: `${SDC}/ebanking-account/v1/api/transactions/list`,
  method: 'POST',
  headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
  body: JSON.stringify({ accountCombinedKey: 'other', scrollKey: '', numTransPerPage: 20, searchArguments: { fromDate: '2000-01-01', toDate: '2000-01-02' } }),
};
const tx = (id: string, date: string) => ({ transactionCombinedKey: id, bookingDate: date, transactionAmount: amt(-10), transactionText: 'Fake butikk' });

test('replayTransactions follows scrollKey with the query set, and stops when it is absent', async () => {
  const pages: Record<string, unknown> = {
    '': { scrollKey: 'p2', transactionList: [tx('t1', '2026-03-30'), tx('t2', '2026-03-20')] },
    p2: { scrollKey: '', transactionList: [tx('t3', '2026-03-10')] },
  };
  const seen: { body: Record<string, unknown>; auth: string }[] = [];
  const out = await replayTransactions({
    template, token: TOKEN, key: KEY, from: '2026-03-01', to: '2026-03-31', perPage: 50,
    fetch: async (r) => {
      const body = JSON.parse(r.body!) as Record<string, unknown>;
      seen.push({ body, auth: r.headers.Authorization });
      return { status: 200, body: pages[body.scrollKey as string] };
    },
    renew: async () => { throw new Error('not called'); },
  });
  assert.deepEqual(out.list.map((t) => (t as { transactionCombinedKey: string }).transactionCombinedKey), ['t1', 't2', 't3']);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0].body, { accountCombinedKey: KEY, scrollKey: '', numTransPerPage: 50, searchArguments: { fromDate: '2026-03-01', toDate: '2026-03-31' } });
  assert.equal(seen[1].body.scrollKey, 'p2');
  assert.equal(seen[0].auth, `Bearer ${TOKEN}`);
});

test('replayTransactions stops once a page goes before from', async () => {
  let calls = 0;
  const out = await replayTransactions({
    template, token: TOKEN, key: KEY, from: '2026-03-15', to: '2026-03-31', perPage: 50,
    fetch: async () => { calls++; return { status: 200, body: { scrollKey: 'more', transactionList: [tx('t1', '2026-03-20'), tx('t2', '2026-03-10')] } }; },
    renew: async () => null,
  });
  assert.equal(calls, 1);
  assert.equal(out.list.length, 2);
});

test('replayTransactions: 401 renews and retries once with the new token', async () => {
  const auths: string[] = [];
  let renews = 0;
  const out = await replayTransactions({
    template, token: TOKEN, key: KEY, from: '2026-03-01', to: '2026-03-31', perPage: 50,
    fetch: async (r) => {
      auths.push(r.headers.Authorization);
      return auths.length === 1 ? { status: 401, body: { statusCode: 401 } } : { status: 200, body: { transactionList: [tx('t1', '2026-03-20')] } };
    },
    renew: async () => { renews++; return TOKEN2; },
  });
  assert.equal(renews, 1);
  assert.deepEqual(auths, [`Bearer ${TOKEN}`, `Bearer ${TOKEN2}`]);
  assert.equal(out.token, TOKEN2);
  assert.equal(out.list.length, 1);
});

test('replayTransactions: a second 401 or a failed renew is "Not logged in."; other errors are not', async () => {
  const base = { template, token: TOKEN, key: KEY, from: '2026-03-01', to: '2026-03-31', perPage: 50 };
  await assert.rejects(replayTransactions({ ...base, fetch: async () => ({ status: 401, body: null }), renew: async () => TOKEN2 }), /^Error: Not logged in\.$/);
  await assert.rejects(replayTransactions({ ...base, fetch: async () => ({ status: 401, body: null }), renew: async () => null }), /^Error: Not logged in\.$/);
  await assert.rejects(replayTransactions({ ...base, fetch: async () => ({ status: 403, body: { code: 'EB00403' } }), renew: async () => TOKEN2 }), /^Error: The bank answered 403 for transactions\.$/);
  await assert.rejects(replayTransactions({ ...base, fetch: async () => ({ status: 200, body: { nope: 1 } }), renew: async () => TOKEN2 }), /Unexpected transaction list/);
  await assert.rejects(replayTransactions({ ...base, template: { ...template, body: null }, fetch: async () => ({ status: 200, body: {} }), renew: async () => null }), /Unexpected transactions request/);
});

test('replayTransactions gives up after too many pages', async () => {
  let n = 0;
  await assert.rejects(replayTransactions({
    template, token: TOKEN, key: KEY, from: '2026-03-01', to: '2026-03-31', perPage: 50, maxPages: 3,
    fetch: async () => ({ status: 200, body: { scrollKey: `k${++n}`, transactionList: [tx(`t${n}`, '2026-03-20')] } }),
    renew: async () => null,
  }), /Too many pages of transactions/);
});

// --- account key, expiry -------------------------------------------------------------

test('accountKey: digits match; a configured account missing at the bank fails clearly', () => {
  const keys = new Map([['1234.56.78901', KEY]]);
  assert.equal(accountKey(keys, '12345678901'), KEY);
  assert.equal(accountKey(keys, '1234.56.78901'), KEY);
  assert.throws(() => accountKey(keys, '1234.56.78902'), /^Error: Account 1234\.56\.78902 was not found at the bank\.$/);
  assert.equal(accountKey(null, '1234.56.78901'), undefined);
});

test('expiresAtFrom: the page\'s lastInteraction + 300 s, else the fallback + 300 s', () => {
  assert.equal(expiresAtFrom('1767268800000:window-1', 5), 1767268800000 + 300_000);
  assert.equal(expiresAtFrom('1767268800000', 5), 1767268800000 + 300_000);
  assert.equal(expiresAtFrom(null, 1000), 301_000);
  assert.equal(expiresAtFrom('garbage', 1000), 301_000);
});

// --- fix round 1 ------------------------------------------------------------------------

test('lastInteractionMs reads the epoch ms before the colon', () => {
  assert.equal(lastInteractionMs('1767268800000:window-1'), 1767268800000);
  assert.equal(lastInteractionMs('1767268800000'), 1767268800000);
  assert.equal(lastInteractionMs(null), null);
  assert.equal(lastInteractionMs('x:1'), null);
});

test('keepaliveLine: ages in seconds before and after the reload, or absent', () => {
  const now = 1767268800000;
  assert.equal(keepaliveLine(String(now - 150_400) + ':w', String(now - 2_000) + ':w', now),
    'storebrand: keepalive reload, lastInteraction age 150s -> 2s');
  assert.equal(keepaliveLine(String(now - 150_000) + ':w', String(now - 150_000) + ':w', now),
    'storebrand: keepalive reload, lastInteraction age 150s -> 150s');
  assert.equal(keepaliveLine(null, null, now),
    'storebrand: keepalive reload, lastInteraction age absent -> absent (expiresAt from the reload time)');
  assert.equal(keepaliveLine(null, String(now) + ':w', now), 'storebrand: keepalive reload, lastInteraction age absent -> 0s');
});

test('passwordStep: only the outcome decides', () => {
  const s = { netbank: false, refused: false, fieldVisible: true, elapsedMs: 0, clickedNext: false, nextAfterMs: 4000, timeoutMs: 60_000 };
  assert.equal(passwordStep({ ...s, netbank: true }), 'ok');
  assert.equal(passwordStep({ ...s, netbank: true, elapsedMs: 99_000 }), 'ok');
  assert.equal(passwordStep({ ...s, refused: true }), 'refused');
  assert.equal(passwordStep(s), 'wait');
  assert.equal(passwordStep({ ...s, elapsedMs: 4000 }), 'click-next');
  assert.equal(passwordStep({ ...s, elapsedMs: 5000, clickedNext: true }), 'wait');
  assert.equal(passwordStep({ ...s, elapsedMs: 5000, fieldVisible: false }), 'wait'); // frame gone: submitted, wait for the netbank
  assert.equal(passwordStep({ ...s, elapsedMs: 60_000, clickedNext: true }), 'stuck');
  assert.equal(passwordStep({ ...s, elapsedMs: 60_000, fieldVisible: false }), 'timeout');
});

test('replayTransactions stops on an empty page or a repeated scrollKey', async () => {
  let calls = 0;
  const base = { template, token: TOKEN, key: KEY, from: '2026-03-01', to: '2026-03-31', perPage: 50, renew: async () => null };
  await replayTransactions({ ...base, fetch: async () => { calls++; return { status: 200, body: { scrollKey: 'k', transactionList: [] } }; } });
  assert.equal(calls, 1);
  calls = 0;
  await replayTransactions({ ...base, fetch: async () => { calls++; return { status: 200, body: { scrollKey: 'same', transactionList: [tx(`t${calls}`, '2026-03-20')] } }; } });
  assert.equal(calls, 2);
});

test('a session found gone drops the old templates and token', async () => {
  const { o } = observer();
  await o.onRequest(req(`${SDC}/ebanking-account/v1/api/transactions/list`, { headers: sdcHeaders, body: '{}' }));
  o.onNavigated({ url: () => 'https://bank.storebrand.no/nb/login/', parentFrame: () => null });
  assert.equal(o.template('transactions'), undefined);
  assert.equal(o.token, null);
});

test('loginStage: netbank, the login page, and the hosts on the way to BankID', () => {
  assert.equal(loginStage('https://bank.storebrand.no/nb/netbank'), 'netbank');
  assert.equal(loginStage('https://bank.storebrand.no/nb/login/?returnUri=x&loginType=y'), 'login-page');
  assert.equal(loginStage('https://bank.storebrand.no/login/init?loginType=y'), 'bankid-flow');
  assert.equal(loginStage('https://id.storebrand.no/auth/realms/storebrand/protocol/openid-connect/auth?x=1'), 'bankid-flow');
  assert.equal(loginStage('https://auth.bankid.no/auth/realms/prod/precheck/auth'), 'bankid-flow');
  assert.equal(loginStage('https://app.bankid.no/authorization?x=1'), 'bankid-flow');
  assert.equal(loginStage('https://login.bankid.no/'), 'bankid-flow');
  assert.equal(loginStage('https://www.storebrand.no/infosider/utlogget-nettbank'), 'other');
  assert.equal(loginStage('not a url'), 'other');
});

test('userActive: recent page input (within 150 s) means a person is using the bank page', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  assert.equal(userActive(`${now - 10_000}:w1`, now), true);
  assert.equal(userActive(`${now - 149_000}:w1`, now), true);
  assert.equal(userActive(`${now - 150_000}:w1`, now), false);
  assert.equal(userActive(null, now), false);
  assert.equal(userActive('garbage', now), false);
  assert.equal(userActive(`${now + 60_000}:w1`, now), false);
});

test('keepaliveStamp: page format, and userActive ignores the keepalive\'s own stamp', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  assert.equal(keepaliveStamp(now), `${now}:pd-keepalive`);
  assert.equal(lastInteractionMs(keepaliveStamp(now)), now);
  assert.equal(userActive(keepaliveStamp(now - 5_000), now), false);
  assert.equal(userActive(`${now - 5_000}:w1`, now), true);
});

test('inSigningFlow: BankID / signing pages, not the netbank, login or logged-out pages', () => {
  for (const u of ['https://csc.esign.bankid.no/x', 'https://idp.esign-stoe.cloud/a', 'https://csc-gw.esign-stoe.cloud/b', 'https://auth.sdc.dk/initsign', 'https://auth.storebrand.no/x', 'https://login.bankid.no/']) assert.equal(inSigningFlow(u), true, u);
  for (const u of ['https://bank.storebrand.no/nb/netbank', 'https://bank.storebrand.no/nb/login/?x=1', 'https://www.storebrand.no/infosider/utlogget-nettbank', 'about:blank', 'not a url']) assert.equal(inSigningFlow(u), false, u);
});

// --- eFaktura ------------------------------------------------------------------

const LIST_V2 = `${SDC}/ebanking-einvoice/v1/api/e-invoice/list-v2`;
const AGR = '00000000-0000-4000-8000-0000000000c3';
const BANK_HOSTS = ['bank.storebrand.no', 'www.storebrand.no', 'id.storebrand.no', 'api-proxy-neos.sdc.eu', 'auth.sdc.dk'];
const HOTEL = 'https://efaktura.mastercard.no/invoice/invoice/1/1/faktura.html?hotelType=nets&token=fake-hotel-token';
const listTemplate: SdcTemplate = {
  url: LIST_V2, method: 'POST', body: '{"statuses":["Unpaid"]}',
  headers: { authorization: `Bearer ${TOKEN}`, 'ocp-apim-subscription-key': 'fake-sub-key', 'eu-device-id': GUID, 'x-sdc-session-id': 'FAKE123', 'content-type': 'application/json', accept: 'application/json' },
};

test('observer: the eFaktura page\'s list-v2 is its own kind (template + next())', async () => {
  const { o } = observer();
  const waiting = o.next('einvoices', 5000);
  const r = req(LIST_V2, { headers: { ...sdcHeaders }, body: '{}' });
  await o.onRequest(r);
  await o.onResponse(resp(r, 200, { eInvoicesNo: [], eInvoicesSe: [] }));
  assert.deepEqual(await waiting, { eInvoicesNo: [], eInvoicesSe: [] });
  assert.equal(o.template('einvoices')!.url, LIST_V2);
  assert.equal(o.template('accounts'), undefined);
});

test('replayEFakturaView: GET view-v2 with the list-v2 headers, -> the hotel URL', async () => {
  const seen: { url: string; method: string; headers: Record<string, string>; body: string | null }[] = [];
  const out = await replayEFakturaView({
    template: listTemplate, token: TOKEN, agreementKey: AGR, id: '12345', bankHosts: BANK_HOSTS,
    fetch: async (r) => { seen.push(r); return { status: 200, body: { eInvoiceNoUrl: { url: HOTEL } } }; },
    renew: async () => { throw new Error('not called'); },
  });
  assert.equal(out.url, HOTEL);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, `${SDC}/ebanking-einvoice/v1/api/e-invoice/view-v2?agreementCombinedKey=${AGR}&id=12345`);
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].body, null);
  assert.equal(seen[0].headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(seen[0].headers.authorization, undefined);
  assert.equal(seen[0].headers['ocp-apim-subscription-key'], 'fake-sub-key');
  assert.equal(seen[0].headers['x-sdc-session-id'], 'FAKE123');
  assert.equal(seen[0].headers['content-type'], undefined);
  assert.match(seen[0].headers.SDCGuid, /^[0-9a-f-]{36}$/);
});

test('replayEFakturaView: 401 renews and retries once; second 401 is "Not logged in."; other status fails', async () => {
  const auths: string[] = [];
  let renews = 0;
  const out = await replayEFakturaView({
    template: listTemplate, token: TOKEN, agreementKey: AGR, id: '12345', bankHosts: BANK_HOSTS,
    fetch: async (r) => {
      auths.push(r.headers.Authorization);
      return auths.length === 1 ? { status: 401, body: null } : { status: 200, body: { eInvoiceNoUrl: { url: HOTEL } } };
    },
    renew: async () => { renews++; return TOKEN2; },
  });
  assert.equal(renews, 1);
  assert.deepEqual(auths, [`Bearer ${TOKEN}`, `Bearer ${TOKEN2}`]);
  assert.equal(out.token, TOKEN2);
  const base = { template: listTemplate, token: TOKEN, agreementKey: AGR, id: '12345', bankHosts: BANK_HOSTS };
  await assert.rejects(replayEFakturaView({ ...base, fetch: async () => ({ status: 401, body: null }), renew: async () => TOKEN2 }), /^Error: Not logged in\.$/);
  await assert.rejects(replayEFakturaView({ ...base, fetch: async () => ({ status: 401, body: null }), renew: async () => null }), /^Error: Not logged in\.$/);
  await assert.rejects(replayEFakturaView({ ...base, fetch: async () => ({ status: 404, body: null }), renew: async () => null }), /^Error: The bank answered 404 for the eFaktura\.$/);
  await assert.rejects(replayEFakturaView({ ...base, template: { ...listTemplate, url: `${SDC}/ebanking-einvoice/v1/api/e-invoice/other` }, fetch: async () => ({ status: 200, body: null }), renew: async () => null }), /Unexpected eFaktura request/);
});

test('hotelUrlFrom: an https URL off the bank\'s hosts; errors never carry the URL', () => {
  assert.equal(hotelUrlFrom({ eInvoiceNoUrl: { url: HOTEL } }, BANK_HOSTS), HOTEL);
  // An unknown host is still handed back (saved as "none", refused by the proxy).
  assert.equal(hotelUrlFrom({ eInvoiceNoUrl: { url: 'https://unknown-hotel.test/x?token=t' } }, BANK_HOSTS), 'https://unknown-hotel.test/x?token=t');
  for (const body of [null, {}, { eInvoiceNoUrl: null }, { eInvoiceNoUrl: { url: '' } }, { eInvoiceNoUrl: { url: 5 } }]) {
    assert.throws(() => hotelUrlFrom(body, BANK_HOSTS), /^Error: The bank did not hand over an invoice address\.$/);
  }
  for (const url of [
    'http://efaktura.mastercard.no/x?token=secret-tok', '/api/e-invoice/view-v2?id=1&token=secret-tok', 'javascript:alert(1)//secret-tok',
    'https://user:pw@efaktura.mastercard.no/x?token=secret-tok', 'https://bank.storebrand.no/x?token=secret-tok',
    'https://evil.storebrand.no/x?token=secret-tok', 'https://api-proxy-neos.sdc.eu/x?token=secret-tok', 'file:///etc/passwd#secret-tok',
  ]) {
    assert.throws(() => hotelUrlFrom({ eInvoiceNoUrl: { url } }, BANK_HOSTS), (e: Error) => e.message === 'The bank handed over an unexpected invoice address.' && !e.message.includes('secret-tok'));
  }
});
