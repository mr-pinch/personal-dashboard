// Storebrand eFaktura with a fake bank tab (no browser): what eFakturas()
// and openEFaktura() do with the page. Fake data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { hotelUrlFrom, userActive } from '../src/banks/storebrand.ts';
import type { ObsRequest, ObsResponse } from '../src/banks/storebrand.ts';
import { implementations } from '../src/registry.ts';

const SDC = 'https://api-proxy-neos.sdc.eu/api/neos';
const LIST_V2 = `${SDC}/ebanking-einvoice/v1/api/e-invoice/list-v2`;
const AGR = '00000000-0000-4000-8000-0000000000c3';
const HOTEL = 'https://efaktura.mastercard.no/invoice/invoice/1/1/faktura.html?hotelType=nets&token=fake-hotel-token';
const BANK_HOSTS = ['bank.storebrand.no', 'www.storebrand.no', 'id.storebrand.no', 'api-proxy-neos.sdc.eu', 'auth.sdc.dk'];
const EINVOICE_PAGE = 'https://bank.storebrand.no/netbank/payments/einvoice/e-invoice-approval';
const sdcHeaders = {
  authorization: 'Bearer fake-token-aaaa', 'ocp-apim-subscription-key': 'fake-sub-key', 'eu-device-id': 'fake-device',
  'x-sdc-session-id': 'FAKE123', 'content-type': 'application/json',
};

function req(url: string, headers: Record<string, string>, body: string | null): ObsRequest {
  return { url: () => url, method: () => 'POST', headers: () => headers, allHeaders: async () => headers, postData: () => body };
}
function resp(r: ObsRequest, status: number, body: unknown): ObsResponse {
  return { url: () => r.url(), status: () => status, json: async () => body, request: () => r };
}
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

test('hotelUrlFrom: a trailing dot, case, port or IP literal does not get past the bank-host check', () => {
  for (const url of [
    'https://bank.storebrand.no./x?token=secret-tok', 'https://bank.storebrand.no%2e/x?token=secret-tok', 'https://BANK.Storebrand.NO:443/x?token=secret-tok',
    'https://bank.storebrand.no:8443/x?token=secret-tok', 'https://api-proxy-neos.sdc.eu../x?token=secret-tok', 'https://storebrand.no./x?token=secret-tok',
    'https://0x7f.1/x?token=secret-tok', 'https://127.0.0.1/x?token=secret-tok', 'https://[::1]/x?token=secret-tok',
  ]) {
    assert.throws(() => hotelUrlFrom({ eInvoiceNoUrl: { url } }, BANK_HOSTS), (e: Error) => e.message === 'The bank handed over an unexpected invoice address.', url);
  }
  assert.equal(hotelUrlFrom({ eInvoiceNoUrl: { url: 'https://EFAKTURA.mastercard.no/x' } }, BANK_HOSTS), 'https://efaktura.mastercard.no/x');
});

// goto() of the eFaktura page makes the page's list-v2 request and answer
// (through the observer's listeners); evaluate() records its argument and
// answers the in-page view-v2 fetch.
function fakeBankTab(list: unknown[]) {
  const handlers: Record<string, ((x: never) => unknown)[]> = {};
  const ctx = new EventEmitter() as EventEmitter & { pages(): unknown[]; newPage(): Promise<unknown> };
  const gotos: string[] = [];
  const evals: unknown[] = [];
  const hotelGotos: string[] = [];
  let current = 'https://bank.storebrand.no/nb/netbank';
  const page = {
    route: async () => {},
    context: () => ctx,
    on: (ev: string, f: (x: never) => unknown) => { (handlers[ev] ??= []).push(f); },
    url: () => current,
    async goto(u: string) {
      gotos.push(u);
      current = u;
      const r = req(LIST_V2, { ...sdcHeaders }, '{}');
      for (const f of handlers.request ?? []) f(r as never);
      await settle();
      for (const f of handlers.response ?? []) f(resp(r, 200, { eInvoicesNo: list }) as never);
      await settle();
    },
    async evaluate(_fn: unknown, arg: unknown) {
      evals.push(arg);
      if (arg && typeof arg === 'object' && String((arg as { url?: unknown }).url).includes('/e-invoice/view-v2')) {
        return { status: 200, body: { eInvoiceNoUrl: { url: HOTEL } } };
      }
      return null;
    },
  };
  ctx.pages = () => [page];
  ctx.newPage = async () => ({
    on: () => {}, off: () => {}, isClosed: () => false, close: async () => {}, url: () => HOTEL,
    goto: async (u: string) => { hotelGotos.push(u); },
  });
  const s = implementations.storebrand({ page: page as never, connection: { id: 'sb', implementation: 'storebrand', accounts: [] } as never, fnr: () => '' });
  return { s, gotos, evals, hotelGotos };
}
const listItem = (id: string) => ({
  eInvoiceId: id, agreementCombinedKey: AGR, status: 'Unpaid', documentType: 'EFAKTURA',
  issuer: { name: 'Fake Strøm AS', partyType: { partyId: '999999991', partyType: 'ORG_NO' } },
  amount: { amount: 10, currencyCode: 'NOK' }, dueDate: '2026-12-20',
});
const isStamp = (v: unknown) => typeof v === 'string' && /^\d+:pd-keepalive$/.test(v);

test('eFakturas: the page\'s own list-v2; our load is stamped as the keepalive\'s; the cache is cleared only without a template', async () => {
  const { s, gotos, evals } = fakeBankTab([listItem('100001'), listItem('100002')]);
  const list = await s.eFakturas!();
  assert.deepEqual(list.map((e) => e.eInvoiceId), ['100001', '100002']);
  assert.deepEqual(gotos, [EINVOICE_PAGE]);
  assert.equal(evals[0], 'e-?invoice'); // no template yet: the page's cached e-invoice answers are dropped first
  assert.ok(isStamp(evals.at(-1)));
  assert.equal(userActive(evals.at(-1) as string, Date.now()), false);
  evals.length = 0;
  await s.eFakturas!();
  assert.equal(evals.includes('e-?invoice'), false); // a template now: the replay covers a cached answer
  assert.ok(isStamp(evals.at(-1)));
});

test('openEFaktura: view-v2 from the bank tab, the hotel in a new tab, no page load; an unknown id fails at once', async () => {
  const { s, gotos, evals, hotelGotos } = fakeBankTab([listItem('100001')]);
  await s.eFakturas!();
  gotos.length = 0;
  evals.length = 0;
  const tab = await s.openEFaktura!('100001');
  assert.equal(tab.url, HOTEL);
  assert.deepEqual(hotelGotos, [HOTEL]);
  assert.deepEqual(gotos, []);
  const call = evals[0] as { url: string; method: string };
  assert.equal(call.method, 'GET');
  assert.equal(call.url, `${SDC}/ebanking-einvoice/v1/api/e-invoice/view-v2?agreementCombinedKey=${AGR}&id=100001`);
  await assert.rejects(s.openEFaktura!('999999'), /^Error: No agreement key for this eFaktura in the bank's list\.$/);
  await assert.rejects(s.openEFaktura!('../x'), /Bad eInvoice id/);
  assert.deepEqual(gotos, []);
});

test('openEFaktura without a list yet loads the eFaktura page first', async () => {
  const { s, gotos, hotelGotos } = fakeBankTab([listItem('100001')]);
  await s.openEFaktura!('100001');
  assert.deepEqual(gotos, [EINVOICE_PAGE]);
  assert.deepEqual(hotelGotos, [HOTEL]);
});
