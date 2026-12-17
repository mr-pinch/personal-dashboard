// Storebrand payments, the parts that run without the bank: where a URL is
// in the signing flow, how cancelSigning() leaves it, sign()'s flow on a
// stand-in port (above all: SigningNotStartedError only before the first
// page action), and the factory's register / initsign / receipt / cancel on
// a stand-in page. Fake data only. The real bank: Task 4, by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fillNationalId, inSigningFlow, isTermsCheckbox, nationalIdField, signCancelAction, signingResult, signingStage, signPayment } from '../src/banks/storebrand.ts';
import type { SignPort } from '../src/banks/storebrand.ts';
import { SigningNotStartedError } from '../src/payments.ts';
import { implementations } from '../src/registry.ts';
import type { JobEvent, PaymentItem } from '../src/types.ts';

const SIGN = 'https://auth.sdc.dk/sign?signingid=eyJmYWtlIjoxfQ%3D%3D&logid=00000000-0000-4000-8000-0000000000c1';
const IDP = 'https://idp.esign-stoe.cloud/';
const RECEIPT_OK = 'https://bank.storebrand.no/nb/netbank/signing-receipt?result=ok&requestidtype=ebankBundleV2&requestid=00000000-0000-4000-8000-0000000000b1';
const NETBANK = 'https://bank.storebrand.no/nb/netbank';
const TEXT = 'Godkjenne betaling\n------------------\nFra konto: 1234.56.78901\nDato: 20.12.2026\nBeløp: 1 234,50 NOK\nTil konto: 9876.54.32109\nKID: 0000000012345\nEgen tekst:\nBetalingstype: Standard betaling';

// --- URL classification -------------------------------------------------------

test('signingStage: each page of the flow; everything else is outside', () => {
  const cases: [string, string][] = [
    [SIGN, 'sign-page'], ['https://auth.sdc.dk/sign', 'sign-page'],
    ['http://auth.sdc.dk/sign?x', 'sdc'], ['https://auth.sdc.dk:444/sign', 'sdc'], ['https://auth.sdc.dk/sign/', 'sdc'],
    ['https://auth.sdc.dk/signing/norwegianbankid/startsign/?SDCGuid=x', 'sdc'], ['https://auth.sdc.dk/initsign', 'sdc'], ['https://azure-sign-p1.sdc.dk/x', 'sdc'],
    ['https://csc-gw.esign-stoe.cloud/csc/v2/oauth2/authorize?x', 'bankid'], ['https://csc.esign.bankid.no/csc/v2/oauth2/authorize', 'bankid'],
    [IDP, 'bankid'], ['https://idp.esign-stoe.cloud/api/bis/post-login', 'bankid'], ['https://csfe.bankid.no/CentralServerFEJS/a', 'bankid'],
    ['https://auth.storebrand.no/oidc/signcomplete?state=x', 'signcomplete'],
    [RECEIPT_OK, 'receipt'], ['https://bank.storebrand.no/netbank/signing-receipt?result=ok', 'receipt'],
    [NETBANK, 'outside'], ['https://bank.storebrand.no/nb/netbank/payments/einvoice/e-invoice-approval', 'outside'], ['https://bank.storebrand.no/nb/login/', 'outside'],
    ['about:blank', 'outside'], ['not a url', 'outside'], ['https://auth.sdc.dk.evil.test/sign', 'outside'],
  ];
  for (const [u, s] of cases) assert.equal(signingStage(u), s, u);
});

test('signCancelAction: cancel form on the sign page; back to the netbank from BankID, consent, the way back; nothing elsewhere', () => {
  assert.equal(signCancelAction(SIGN), 'cancel-form');
  for (const u of ['https://csc-gw.esign-stoe.cloud/x', 'https://csc.esign.bankid.no/x', IDP, 'https://idp.esign-stoe.cloud/api/bis/post-login',
    'https://auth.sdc.dk/signing/norwegianbankid/startsign/', 'https://auth.storebrand.no/oidc/signcomplete', 'https://login.bankid.no/']) {
    assert.equal(signCancelAction(u), 'netbank', u);
  }
  for (const u of [NETBANK, RECEIPT_OK, 'about:blank', 'https://bank.storebrand.no/nb/login/']) assert.equal(signCancelAction(u), 'none', u);
});

test('signingResult: the result word of signing-receipt only', () => {
  assert.equal(signingResult(RECEIPT_OK), 'ok');
  assert.equal(signingResult('https://bank.storebrand.no/nb/netbank/signing-receipt?result=cancel'), 'cancel');
  assert.equal(signingResult('https://bank.storebrand.no/nb/netbank/signing-receipt'), 'missing');
  assert.equal(signingResult('https://bank.storebrand.no/nb/netbank/signing-receipt?result=%3Cscript%3E'), 'unexpected');
  assert.equal(signingResult(NETBANK), null);
  assert.equal(signingResult('https://evil.test/nb/netbank/signing-receipt?result=ok'), null);
});

test('isTermsCheckbox: the consent terms box only, never an opt-in', () => {
  for (const d of [{ id: 'terms', name: '', label: '' }, { id: '', name: 'acceptTerms', label: '' }, { id: 'cb1', name: '', label: 'Jeg har lest og godtar vilkårene' },
    { id: '', name: 'consent', label: '' }, { id: 'x', name: '', label: 'I accept the terms of use' }, { id: 'samtykke', name: '', label: '' }]) {
    assert.equal(isTermsCheckbox(d), true, JSON.stringify(d));
  }
  for (const d of [{ id: 'rememberMe', name: '', label: '' }, { id: 'cb2', name: '', label: 'Husk meg på denne enheten' }, { id: 'x', name: 'y', label: '' },
    { id: 'terms-newsletter', name: '', label: '' }, { id: 'cb3', name: '', label: 'Send meg nyhetsbrev' }, { id: '', name: '', label: '' }]) {
    assert.equal(isTermsCheckbox(d), false, JSON.stringify(d));
  }
});

test('inSigningFlow covers the sign page, so the keepalive never reloads it', () => {
  assert.equal(inSigningFlow(SIGN), true);
  assert.equal(inSigningFlow('https://auth.sdc.dk/signing/norwegianbankid/startsign/'), true);
});

// --- sign() on a stand-in port ---------------------------------------------------

type Scenario = {
  url?: string; history?: string[] | null; text?: string | Error;
  userId?: boolean; userIdFails?: boolean; approveAfterSleeps?: number; refused?: boolean; noConsent?: boolean; result?: string;
  consentHost?: string; tickFails?: boolean; startFails?: boolean; receiptOnlyInHistory?: boolean;
  textNavigatesTo?: string; // the tab moves there while the text is being read (then the read answers per `text`)
};
function fakePort(s: Scenario) {
  const actions: string[] = [];
  let url = s.url ?? SIGN;
  const history = s.history === undefined ? [SIGN] : s.history;
  let userIdVisible = false;
  let passwordVisible = false;
  let consentVisible = false;
  let sleeps = 0;
  let clock = 0;
  const go = (u: string) => { url = u; history?.push(u); };
  const port: SignPort = {
    url: () => url,
    history: () => (history === null ? null : [...history]),
    signingText: async () => {
      if (s.textNavigatesTo) go(s.textNavigatesTo);
      if (s.text instanceof Error) throw s.text;
      return s.text ?? TEXT;
    },
    tickAccept: async () => { actions.push('tick'); if (s.tickFails) throw new Error('Ticking failed (on auth.sdc.dk/sign).'); },
    clickStart: async () => {
      actions.push('start');
      if (s.startFails) throw new Error('Starting failed.');
      go('https://csc-gw.esign-stoe.cloud/csc/v2/oauth2/authorize');
      go(s.consentHost ?? IDP);
      userIdVisible = s.userId ?? true;
    },
    userIdField: async () => userIdVisible,
    fillUserId: async () => {
      actions.push('userid');
      if (s.userIdFails) throw new Error('The fødselsnummer file does not hold 11 digits.');
      userIdVisible = false;
    },
    passwordField: async () => (passwordVisible ? 'BankID-passord' : null),
    fillPassword: async (v) => {
      actions.push(`password ${v}`);
      if (s.refused) return;
      passwordVisible = false;
      if (!s.noConsent) consentVisible = true;
    },
    clickNext: async () => { actions.push('next'); },
    passwordRefused: async () => s.refused === true,
    consentVisible: async () => consentVisible,
    consent: async () => {
      actions.push('consent');
      consentVisible = false;
      go('https://auth.storebrand.no/oidc/signcomplete?state=x');
      go(`https://bank.storebrand.no/nb/netbank/signing-receipt?result=${s.result ?? 'ok'}`);
      if (s.receiptOnlyInHistory) go(NETBANK); // the SPA moved on before we looked
    },
  };
  const timing = {
    bankIdWaitMs: 180_000, stepMs: 30_000, now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
      sleeps++;
      if (!passwordVisible && !consentVisible && !userIdVisible && sleeps === (s.approveAfterSleeps ?? 2) && actions.includes('start') && !actions.some((a) => a.startsWith('password'))) {
        passwordVisible = true; // the BankID app was approved
      }
    },
  };
  return { port, actions, timing, setUrl: (u: string) => { url = u; } };
}
const sp = { text: TEXT, lines: [], unknown: [] };
async function run(s: Scenario) {
  const f = fakePort(s);
  const events: Omit<JobEvent, 'time'>[] = [];
  const asked: string[] = [];
  let error: unknown = null;
  try {
    await signPayment(f.port, sp, (e) => events.push(e), async (kind, prompt) => { asked.push(`${kind}: ${prompt}`); return 'fake-password-123'; }, f.timing);
  } catch (e) {
    error = e;
  }
  return { ...f, events, asked, error };
}
const notStarted = (e: unknown) => e instanceof SigningNotStartedError;
const plain = (e: unknown) => e instanceof Error && !(e instanceof SigningNotStartedError);

test('sign(): the whole flow -> tick, start, user id, app, password via ask, consent, result=ok', async () => {
  const r = await run({});
  assert.equal(r.error, null);
  assert.deepEqual(r.actions, ['tick', 'start', 'userid', 'password fake-password-123', 'consent']);
  assert.deepEqual(r.asked, ['password: BankID-passord']);
  assert.deepEqual(r.events.map((e) => e.type), ['bankid-waiting']);
});

test('sign(): the receipt URL seen only in the history (the page moved on) still counts', async () => {
  const r = await run({ receiptOnlyInHistory: true });
  assert.equal(r.error, null);
});

test('sign(): BankID without a user id field, password prefilled flow', async () => {
  const r = await run({ userId: false });
  assert.equal(r.error, null);
  assert.deepEqual(r.actions, ['tick', 'start', 'password fake-password-123', 'consent']);
});

test('contract 1: before any action, a changed or unreadable text is SigningNotStartedError and nothing is touched', async () => {
  let r = await run({ text: TEXT.replace('1 234,50', '1 234,51') });
  assert.ok(notStarted(r.error), String(r.error));
  assert.match(String(r.error), /changed before signing: nothing signed/);
  assert.deepEqual(r.actions, []);
  r = await run({ text: new Error('Timeout 30000ms exceeded') });
  assert.ok(notStarted(r.error), String(r.error));
  assert.deepEqual(r.actions, []);
});

test('contract 1: outside the flow with a clean history is SigningNotStartedError, nothing touched', async () => {
  for (const u of [NETBANK, 'https://bank.storebrand.no/nb/login/', 'about:blank']) {
    const r = await run({ url: u, history: [SIGN, u] });
    assert.ok(notStarted(r.error), `${u}: ${String(r.error)}`);
    assert.deepEqual(r.actions, []);
  }
});

test('contract 1: on any other page of the signing flow it is a plain Error (result unknown), nothing touched', async () => {
  for (const u of [IDP, 'https://idp.esign-stoe.cloud/api/bis/post-login', 'https://csc.esign.bankid.no/x', 'https://csc-gw.esign-stoe.cloud/x',
    'https://auth.sdc.dk/signing/norwegianbankid/startsign/', 'https://auth.storebrand.no/oidc/signcomplete', RECEIPT_OK]) {
    for (const history of [[SIGN, u], [SIGN]]) { // [SIGN]: even if the history missed the navigation
      const r = await run({ url: u, history });
      assert.ok(plain(r.error), `${u}: ${String(r.error)}`);
      assert.match(String(r.error), /result is unknown/);
      assert.deepEqual(r.actions, []);
    }
  }
});

test('contract 1: a history through the flow (or no history) is never SigningNotStartedError', async () => {
  // Back outside after a hand-made trip through BankID.
  let r = await run({ url: NETBANK, history: [SIGN, IDP, RECEIPT_OK, NETBANK] });
  assert.ok(plain(r.error), String(r.error));
  // On the sign page again, text changed / unreadable / same.
  r = await run({ history: [SIGN, IDP, SIGN], text: 'other' });
  assert.ok(plain(r.error), String(r.error));
  r = await run({ history: [SIGN, IDP, SIGN], text: new Error('x') });
  assert.ok(plain(r.error), String(r.error));
  r = await run({ history: [SIGN, IDP, SIGN] });
  assert.ok(plain(r.error), String(r.error));
  assert.deepEqual(r.actions, []);
  // No history known.
  r = await run({ url: NETBANK, history: null });
  assert.ok(plain(r.error), String(r.error));
  r = await run({ history: null, text: 'other' });
  assert.ok(plain(r.error), String(r.error));
});

test('contract 1 (I1): the tab moving during the text read is never SigningNotStartedError', async () => {
  // A hand click on "Signer med BankID" while sign() reads the text: the
  // element is gone (read fails), changed, or still read as before.
  for (const text of [new Error('Timeout 5000ms exceeded'), 'other', TEXT]) {
    for (const to of [IDP, 'https://auth.sdc.dk/signing/norwegianbankid/startsign/', 'https://csc-gw.esign-stoe.cloud/x']) {
      const r = await run({ textNavigatesTo: to, text });
      assert.ok(plain(r.error), `${to} ${String(text)}: ${String(r.error)}`);
      assert.match(String(r.error), /result is unknown/);
      assert.deepEqual(r.actions, []);
    }
  }
  // Moved outside the flow during the read (no flow page in between): still
  // not on the sign page now -> plain as well (only the sign page itself
  // proves the text check).
  const r = await run({ textNavigatesTo: NETBANK, text: new Error('gone') });
  assert.ok(plain(r.error), String(r.error));
  assert.deepEqual(r.actions, []);
});

test('contract 1: a failing tick or start click is a plain Error', async () => {
  let r = await run({ tickFails: true });
  assert.ok(plain(r.error), String(r.error));
  assert.deepEqual(r.actions, ['tick']);
  r = await run({ startFails: true });
  assert.ok(plain(r.error), String(r.error));
  assert.deepEqual(r.actions, ['tick', 'start']);
});

test('sign(): after the start every failure is a plain Error (app timeout, refused password, no consent page, result not ok)', async () => {
  let r = await run({ approveAfterSleeps: 1_000_000 });
  assert.ok(plain(r.error), String(r.error));
  assert.match(String(r.error), /Timed out waiting for the BankID app approval/);
  r = await run({ refused: true });
  assert.ok(plain(r.error), String(r.error));
  assert.match(String(r.error), /did not accept the BankID password/);
  r = await run({ noConsent: true });
  assert.ok(plain(r.error), String(r.error));
  assert.ok(!r.actions.includes('consent'));
  r = await run({ result: 'cancel' });
  assert.ok(plain(r.error), String(r.error));
  assert.match(String(r.error), /did not complete the signing \(result cancel\)/);
});

test('sign(): consent is clicked only on idp.esign-stoe.cloud', async () => {
  const r = await run({ consentHost: 'https://csc.esign.bankid.no/csc/v2/x' });
  assert.ok(plain(r.error), String(r.error));
  assert.ok(!r.actions.includes('consent'), r.actions.join());
});

test('sign(): the national id is filled after the tick and start; a failure there is a plain Error', async () => {
  const r = await run({ userIdFails: true });
  assert.ok(plain(r.error), String(r.error));
  assert.deepEqual(r.actions, ['tick', 'start', 'userid']);
  assert.deepEqual(r.asked, []);
});

// --- the national-id field on a stand-in frame ---------------------------------------
// BankID's "National ID number / What is your ID number? / 11 digits / Next"
// step on idp.esign-stoe.cloud.

type FakeInput = { by: 'selector' | 'label' | 'placeholder'; tag?: string; type?: string; readOnly?: boolean; value?: string; visible?: boolean; takes?: boolean };
function fakeFrame(url: string, input: FakeInput | null, next: 'id' | 'role' | null = 'role') {
  const actions: string[] = [];
  let value = input?.value ?? '';
  const none = { first: () => none, isVisible: async () => false };
  const field = {
    first: () => field,
    isVisible: async () => input?.visible ?? true,
    evaluate: async () => ({ tag: input?.tag ?? 'INPUT', type: input?.type ?? 'text', off: input?.readOnly === true }),
    inputValue: async () => value,
    fill: async (v: string) => { actions.push('fill'); if (input?.takes !== false) value = v; },
    press: async (k: string) => { actions.push(`press ${k}`); },
  };
  const button = (what: string) => { const b = { first: () => b, isVisible: async () => true, click: async () => { actions.push(`click ${what}`); } }; return b; };
  const frame = {
    url: () => url,
    locator: (sel: string) => (sel === '#nnin-next-button' ? (next === 'id' ? button('#nnin-next-button') : none) : (input?.by === 'selector' ? field : none)),
    getByLabel: (re: RegExp) => (input?.by === 'label' && re.test('National ID number') && re.test('What is your ID number?') && re.test('Fødselsnummer') ? field : none),
    getByPlaceholder: (re: RegExp) => (input?.by === 'placeholder' && re.test('11 digits') && re.test('11 siffer') ? field : none),
    getByRole: (role: string, o: { name: RegExp }) => (role === 'button' && next === 'role' && o.name.test('Next') && o.name.test('Neste') && !o.name.test('Cancel') ? button('Next') : none),
  };
  return { frame: frame as never, actions, value: () => value };
}
const FNR = '01010112345';

test('nationalIdField: found on a BankID host by selector, label or placeholder; never elsewhere or a password/readonly field', async () => {
  for (const by of ['selector', 'label', 'placeholder'] as const) {
    const f = fakeFrame(IDP, { by });
    assert.ok(await nationalIdField([f.frame]), by);
  }
  for (const u of ['https://csfe.bankid.no/x', 'https://app.bankid.no/authorization']) assert.ok(await nationalIdField([fakeFrame(u, { by: 'label' }).frame]), u);
  // The second frame has it.
  const found = await nationalIdField([fakeFrame(IDP, null).frame, fakeFrame('https://csfe.bankid.no/x', { by: 'placeholder' }).frame]);
  assert.equal((found?.frame as unknown as { url(): string }).url(), 'https://csfe.bankid.no/x');
  for (const u of [SIGN, NETBANK, 'http://idp.esign-stoe.cloud/', 'https://esign-stoe.cloud.evil.example/', 'https://notbankid.no/']) {
    assert.equal(await nationalIdField([fakeFrame(u, { by: 'label' }).frame]), null, u);
  }
  for (const i of [{ type: 'password' }, { type: 'checkbox' }, { tag: 'TEXTAREA' }, { readOnly: true }, { visible: false }] as Partial<FakeInput>[]) {
    assert.equal(await nationalIdField([fakeFrame(IDP, { by: 'label', ...i }).frame]), null, JSON.stringify(i));
  }
  assert.ok(await nationalIdField([fakeFrame(IDP, { by: 'label', type: 'tel' }).frame]));
  assert.equal(await nationalIdField([]), null);
});

test('fillNationalId: types the 11 digits and clicks Next; never the number in an error', async () => {
  let f = fakeFrame(IDP, { by: 'label' });
  await fillNationalId((await nationalIdField([f.frame]))!, FNR, 1000);
  assert.deepEqual(f.actions, ['fill', 'click Next']);
  assert.equal(f.value(), FNR);
  // The login's #nnin-next-button first.
  f = fakeFrame(IDP, { by: 'selector' }, 'id');
  await fillNationalId((await nationalIdField([f.frame]))!, FNR, 1000);
  assert.deepEqual(f.actions, ['fill', 'click #nnin-next-button']);
  // No Next button: Enter.
  f = fakeFrame(IDP, { by: 'placeholder' }, null);
  await fillNationalId((await nationalIdField([f.frame]))!, FNR, 1000);
  assert.deepEqual(f.actions, ['fill', 'press Enter']);
  // Already holds the same number (spaced): not typed again, Next clicked.
  f = fakeFrame(IDP, { by: 'label', value: '010101 12345' });
  await fillNationalId((await nationalIdField([f.frame]))!, FNR, 1000);
  assert.deepEqual(f.actions, ['click Next']);
  const noNumber = (e: unknown) => e instanceof Error && !(e instanceof SigningNotStartedError) && !e.message.includes(FNR) && !e.message.includes('99999999999');
  // Another number there: left, nothing clicked.
  f = fakeFrame(IDP, { by: 'label', value: '99999999999' });
  await assert.rejects(fillNationalId((await nationalIdField([f.frame]))!, FNR, 1000), (e: unknown) => noNumber(e) && /another number/.test((e as Error).message));
  assert.deepEqual(f.actions, []);
  // The field did not take it: no Next.
  f = fakeFrame(IDP, { by: 'label', takes: false });
  await assert.rejects(fillNationalId((await nationalIdField([f.frame]))!, FNR, 1000), (e: unknown) => noNumber(e) && /did not take/.test((e as Error).message));
  assert.deepEqual(f.actions, ['fill']);
  // A bad fødselsnummer file: nothing typed.
  for (const bad of ['', '0101011234', '010101123456', '0101011234x', '010101 12345']) {
    f = fakeFrame(IDP, { by: 'label' });
    await assert.rejects(fillNationalId((await nationalIdField([f.frame]))!, bad, 1000), (e: unknown) => noNumber(e) && /11 digits/.test((e as Error).message));
    assert.deepEqual(f.actions, [], bad);
  }
});

// --- the factory on a stand-in page ----------------------------------------------------

const SDC = 'https://api-proxy-neos.sdc.eu/api/neos';
const ACC_KEY = '00000000-0000-4000-8000-0000000000aa';
const BUNDLE = '00000000-0000-4000-8000-0000000000b1';
const OP = (n: number) => ({ uri: `neos:giro:00000000-0000-4000-8000-00000000000${n}`, agreement: '00000000-0000-4000-8000-0000000000f2', status: 'WAITING_FOR_SIGNING', permissions: ['Delete', 'Approve'] });
const LIST_HEADERS = { authorization: 'Bearer fake-token-aaaa', 'ocp-apim-subscription-key': 'fake-sub-key', 'eu-device-id': 'fake-device', 'x-sdc-session-id': 'FAKE123', 'x-sdc-journey-id': 'fake-journey', 'content-type': 'application/json', accept: 'application/json' };
type Call = { url: string; method: string; headers: Record<string, string>; body: string | null };

function sbPage(api: (c: Call) => { status: number; body: unknown }, start = NETBANK, cancelLandsOn: string | null = 'https://bank.storebrand.no/nb/netbank/signing-receipt?result=cancel') {
  const page = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const ctx = Object.assign(new EventEmitter(), { pages: () => [page] });
  let current = start;
  const calls: Call[] = [];
  const actions: string[] = [];
  const req = (url: string, body: string) => ({ url: () => url, method: () => 'POST', headers: () => LIST_HEADERS, allHeaders: async () => LIST_HEADERS, postData: () => body });
  const navigate = (u: string) => {
    current = u;
    page.emit('framenavigated', { parentFrame: () => null, url: () => u });
    if (u === NETBANK) {
      const r = req(`${SDC}/ebanking-account/v1/api/accounts/list`, '{}');
      page.emit('request', r);
      setImmediate(() => page.emit('response', { url: () => r.url(), status: () => 200, request: () => r,
        json: async () => ({ accountList: [{ accountNumber: '12345678901', accountCombinedKey: ACC_KEY, accountBalance: {} }] }) }));
    }
  };
  const loc = (sel: string) => {
    const l = {
      innerText: async () => (sel === 'div#signingText' ? TEXT : ''),
      first: () => l, nth: () => l, count: async () => 0,
      isVisible: async () => false, isChecked: async () => false,
      check: async () => { actions.push(`check ${sel}`); }, click: async () => { actions.push(`click ${sel}`); },
      fill: async () => { actions.push(`fill ${sel}`); }, press: async () => {}, waitFor: async () => {},
    };
    return l;
  };
  Object.assign(page, {
    route: async () => {}, context: () => ctx, url: () => current,
    goto: async (u: string) => { actions.push(`goto ${u}`); navigate(u); },
    waitForURL: async () => {}, waitForLoadState: async () => {}, waitForTimeout: async () => {}, bringToFront: async () => {},
    locator: loc, getByRole: () => loc('role'), frames: () => [], mainFrame: () => ({ locator: loc }),
    evaluate: async (fn: unknown, arg: unknown) => {
      if (arg && typeof arg === 'object' && 'url' in (arg as object)) {
        calls.push(arg as Call);
        return api(arg as Call);
      }
      const src = String(fn);
      if (src.includes('accesstoken/renew')) { actions.push('renew'); return 'fake-token-new'; }
      if (src.includes('cancelForm')) {
        actions.push('submit cancelForm');
        if (cancelLandsOn === null) return false;
        navigate(cancelLandsOn);
        return true;
      }
      return null;
    },
  });
  return { page, ctx, calls, actions, setUrl: (u: string) => navigate(u), emitListV2: () => page.emit('request', req(`${SDC}/ebanking-einvoice/v1/api/e-invoice/list-v2`, '{"statuses":["Unpaid"]}')) };
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const connection = { id: 'sb', implementation: 'storebrand', accounts: [{ number: '1234.56.78901', name: 'Fake brukskonto', subject: 'privat' }] };
const make = (p: ReturnType<typeof sbPage>) => implementations.storebrand({ page: p.page as never, connection: connection as never, fnr: () => '01010112345' });
const item = (o: Partial<PaymentItem> = {}): PaymentItem => ({
  eInvoiceId: '100001', fromAccount: '1234.56.78901', amount: 1234.5, currency: 'NOK', toAccount: '98765432109',
  kid: '0000000012345', paymentDate: '2026-12-20', sender: 'Fake Kraft AS', ...o,
});

test('storebrand has the payments feature and methods', () => {
  const s = make(sbPage(() => ({ status: 500, body: null })));
  assert.ok(s.features().has('payments'));
  for (const m of ['registerPayments', 'openSigning', 'sign', 'cancelSigning', 'paymentReceipt'] as const) assert.equal(typeof s[m], 'function', m);
});

test('storebrand: registerManualPayments exists, but manualPayments is NOT reported until a recording confirms the body (spec call 1)', () => {
  const s = make(sbPage(() => ({ status: 500, body: null })));
  assert.equal(typeof s.registerManualPayments, 'function');
  assert.ok(!s.features().has('manualPayments'));
  assert.ok(!s.features().has('manualPaymentsMessage'));
});

test('registerManualPayments: create-v4 without externalReferences, then one bundle', async () => {
  const p = sbPage((c) => {
    if (c.url.endsWith('/giro-payment/create-v4')) return { status: 200, body: { bundleOperationsToApprove: [OP(1)], outboxCombinedKey: 'k' } };
    if (c.url.endsWith('/bundles/create-v2')) return { status: 200, body: { requestId: BUNDLE, requestIdType: 'ebankBundleV2', requiredAuthorizations: ['Sign'] } };
    return { status: 404, body: null };
  });
  const s = make(p);
  p.emitListV2();
  await settle();
  const reg = await s.registerManualPayments!([item({ eInvoiceId: 'm-aaaaaaaaaaaa', kid: '0000000012344' })], {
    confirmDuplicate: async () => { throw new Error('not asked'); }, registered: () => {},
  });
  assert.equal(reg.bundleId, BUNDLE);
  const create = p.calls.find((c) => c.url.endsWith('/create-v4'))!;
  assert.equal(create.body, JSON.stringify({ action: 'POST', accountCombinedKey: ACC_KEY, amount: 1234.5, currencyCode: 'NOK',
    giroData: { giroNumber: '98765432109', kid: '0000000012344' }, paymentDate: '2026-12-20', acceptDuplicate: false, paymentSpeedOptions: 'NORMAL', updateReceiver: false }));
  // A message payment is refused before anything is sent.
  const creates = () => p.calls.filter((c) => c.url.endsWith('/create-v4')).length;
  const n0 = creates();
  await assert.rejects(s.registerManualPayments!([item({ kid: null, message: 'Faktura 1' })], { confirmDuplicate: async () => false, registered: () => {} }), /message/);
  assert.equal(creates(), n0);
});

test('registerPayments: create-v4 per item with the recorded body and the page headers, then one bundle of the operations verbatim', async () => {
  let n = 0;
  const p = sbPage((c) => {
    if (c.url.endsWith('/giro-payment/create-v4')) return { status: 200, body: { bundleOperationsToApprove: [OP(++n)], outboxCombinedKey: 'k' } };
    if (c.url.endsWith('/bundles/create-v2')) return { status: 200, body: { requestId: BUNDLE, requestIdType: 'ebankBundleV2', requiredAuthorizations: ['Sign'] } };
    return { status: 404, body: null };
  });
  const s = make(p);
  p.emitListV2();
  await settle();
  const registered: string[] = [];
  const reg = await s.registerPayments!([item(), item({ eInvoiceId: '100002', amount: 99, kid: '55', toAccount: '9876.54.32100' })], {
    confirmDuplicate: async () => { throw new Error('not asked'); }, registered: (i) => registered.push(i.eInvoiceId),
  });
  assert.equal(reg.bundleId, BUNDLE);
  assert.deepEqual(registered, ['100001', '100002']);
  const creates = p.calls.filter((c) => c.url.endsWith('/create-v4'));
  assert.equal(creates.length, 2);
  assert.equal(creates[0].url, `${SDC}/ebanking-payments/v1/api/giro-payment/create-v4`);
  assert.equal(creates[0].method, 'POST');
  assert.equal(creates[0].body, JSON.stringify({ action: 'POST', accountCombinedKey: ACC_KEY, amount: 1234.5, currencyCode: 'NOK', externalReferences: { eFaktura: '100001' },
    giroData: { giroNumber: '98765432109', kid: '0000000012345' }, paymentDate: '2026-12-20', acceptDuplicate: false, paymentSpeedOptions: 'NORMAL', updateReceiver: false }));
  assert.equal(JSON.parse(creates[1].body!).giroData.giroNumber, '98765432100');
  const h = creates[0].headers;
  assert.equal(h.Authorization, 'Bearer fake-token-aaaa');
  assert.equal(h['ocp-apim-subscription-key'], 'fake-sub-key');
  assert.equal(h['x-sdc-session-id'], 'FAKE123');
  assert.equal(h['eu-device-id'], 'fake-device');
  assert.equal(h['content-type'], 'application/json');
  assert.match(h.SDCGuid, /^[0-9a-f-]{36}$/);
  const bundle = p.calls.find((c) => c.url.endsWith('/bundles/create-v2'))!;
  assert.equal(bundle.url, `${SDC}/ebanking-bundles/v1/api/bundles/create-v2`);
  assert.equal(bundle.body, JSON.stringify({ operations: [OP(1), OP(2)] }));
});

test('registerPayments: duplicate warning -> the hook; yes resends with acceptDuplicate true, no stops', async () => {
  const dup = { status: 400, body: { code: 'EB00999', subCode: 'KSOP665E', title: 'EB00999: External dependency failed.' } };
  for (const answer of [true, false]) {
    const bodies: string[] = [];
    const p = sbPage((c) => {
      if (c.url.endsWith('/create-v4')) {
        bodies.push(c.body!);
        return JSON.parse(c.body!).acceptDuplicate ? { status: 200, body: { bundleOperationsToApprove: [OP(1)] } } : dup;
      }
      return { status: 200, body: { requestId: BUNDLE, requestIdType: 'ebankBundleV2' } };
    });
    const s = make(p);
    p.emitListV2();
    await settle();
    const asked: string[] = [];
    const out = s.registerPayments!([item()], { confirmDuplicate: async (i) => { asked.push(i.eInvoiceId); return answer; }, registered: () => {} });
    if (answer) {
      assert.equal((await out).bundleId, BUNDLE);
      assert.deepEqual(bodies.map((b) => JSON.parse(b).acceptDuplicate), [false, true]);
      assert.equal(JSON.stringify({ ...JSON.parse(bodies[0]), acceptDuplicate: true }), bodies[1]);
    } else {
      await assert.rejects(out, /possible duplicate \(Fake Kraft AS\) was not confirmed/);
      assert.equal(bodies.length, 1);
      assert.equal(p.calls.filter((c) => c.url.endsWith('/bundles/create-v2')).length, 0);
    }
    assert.deepEqual(asked, ['100001']);
  }
});

test('registerPayments: 401 renews and retries once; another error stops', async () => {
  let first = true;
  const p = sbPage((c) => {
    if (c.url.endsWith('/create-v4')) {
      if (first) { first = false; return { status: 401, body: null }; }
      return { status: 200, body: { bundleOperationsToApprove: [OP(1)] } };
    }
    return { status: 200, body: { requestId: BUNDLE, requestIdType: 'ebankBundleV2' } };
  });
  const s = make(p);
  p.emitListV2();
  await settle();
  await s.registerPayments!([item()], { confirmDuplicate: async () => false, registered: () => {} });
  const creates = p.calls.filter((c) => c.url.endsWith('/create-v4'));
  assert.deepEqual(creates.map((c) => c.headers.Authorization), ['Bearer fake-token-aaaa', 'Bearer fake-token-new']);

  const p2 = sbPage(() => ({ status: 500, body: { code: 'EB00500' } }));
  const s2 = make(p2);
  p2.emitListV2();
  await settle();
  await assert.rejects(s2.registerPayments!([item()], { confirmDuplicate: async () => false, registered: () => {} }), /did not register the payment to Fake Kraft AS \(500 EB00500\)/);
});

test('registerPayments: a pay-from account the bank does not list is refused before anything is sent', async () => {
  const p = sbPage(() => ({ status: 200, body: {} }));
  const s = make(p);
  p.emitListV2();
  await settle();
  await assert.rejects(s.registerPayments!([item({ fromAccount: '1234.56.78999' })], { confirmDuplicate: async () => false, registered: () => {} }), /was not found at the bank/);
  assert.equal(p.calls.length, 0);
});

test('openSigning: initsign with the recorded body and the page headers, then the tab on the sign page; the text parsed', async () => {
  const p = sbPage((c) => (c.url === 'https://auth.sdc.dk/initsign' ? { status: 200, body: { signingUrl: SIGN } } : { status: 404, body: null }));
  const s = make(p);
  p.emitListV2();
  await settle();
  const page = await s.openSigning!({ bundleId: BUNDLE, items: [item()] });
  const init = p.calls[0];
  assert.equal(init.url, 'https://auth.sdc.dk/initsign');
  assert.equal(init.method, 'POST');
  const b = JSON.parse(init.body!);
  assert.equal(b.requestId, BUNDLE);
  assert.equal(b.requestIdType, 'ebankBundleV2');
  assert.equal(b.signingRedirectUrl, 'https://bank.storebrand.no/nb/netbank/signing-receipt');
  assert.equal(init.headers.Authorization, 'Bearer fake-token-aaaa');
  assert.equal(init.headers['x-sdc-journey-id'], 'fake-journey');
  assert.ok(p.actions.includes(`goto ${SIGN}`));
  assert.equal(page.text, TEXT);
  assert.equal(page.lines.length, 1);
  assert.equal(page.lines[0].kid, '0000000012345');
  // Nothing ticked or clicked.
  assert.deepEqual(p.actions.filter((a) => a.startsWith('check') || a.startsWith('click')), []);
});

test('openSigning: an initsign answer without a sign URL stops before any navigation', async () => {
  const p = sbPage(() => ({ status: 200, body: { signingId: 'x' } }));
  const s = make(p);
  p.emitListV2();
  await settle();
  await assert.rejects(s.openSigning!({ bundleId: BUNDLE, items: [item()] }), /initsign answer was not understood/);
  assert.deepEqual(p.actions.filter((a) => a.startsWith('goto')), []);
});

test('sign() through the factory: after openSigning, a changed text is SigningNotStartedError with nothing touched', async () => {
  const p = sbPage(() => ({ status: 200, body: { url: SIGN } }));
  const s = make(p);
  p.emitListV2();
  await settle();
  await s.openSigning!({ bundleId: BUNDLE, items: [item()] });
  const before = p.actions.length;
  await assert.rejects(s.sign!({ text: 'other', lines: [], unknown: [] }, () => {}, async () => ''), (e: unknown) => e instanceof SigningNotStartedError);
  // On BankID (someone clicked by hand): a plain Error.
  p.setUrl(IDP);
  await assert.rejects(s.sign!({ text: TEXT, lines: [], unknown: [] }, () => {}, async () => ''), (e: unknown) => e instanceof Error && !(e instanceof SigningNotStartedError));
  // Back on the netbank after that trip: still plain.
  p.setUrl(NETBANK);
  await assert.rejects(s.sign!({ text: TEXT, lines: [], unknown: [] }, () => {}, async () => ''), (e: unknown) => e instanceof Error && !(e instanceof SigningNotStartedError));
  assert.deepEqual(p.actions.slice(before).filter((a) => !a.startsWith('goto')), []);
});

test('cancelSigning: the sign page submits its cancel form; BankID / consent / the way back go to the netbank; never a click', async () => {
  let p = sbPage(() => ({ status: 200, body: null }), SIGN);
  await make(p).cancelSigning!({ text: TEXT, lines: [], unknown: [] });
  assert.deepEqual(p.actions, ['submit cancelForm']);
  // No cancel form: back to the netbank.
  p = sbPage(() => ({ status: 200, body: null }), SIGN, null);
  await make(p).cancelSigning!({ text: TEXT, lines: [], unknown: [] });
  assert.deepEqual(p.actions, ['submit cancelForm', `goto ${NETBANK}`]);
  for (const u of ['https://csc-gw.esign-stoe.cloud/csc/v2/oauth2/authorize', 'https://csc.esign.bankid.no/x', IDP, 'https://idp.esign-stoe.cloud/api/bis/post-login',
    'https://auth.sdc.dk/signing/norwegianbankid/startsign/', 'https://auth.storebrand.no/oidc/signcomplete']) {
    p = sbPage(() => ({ status: 200, body: null }), u);
    await make(p).cancelSigning!({ text: TEXT, lines: [], unknown: [] });
    assert.deepEqual(p.actions, [`goto ${NETBANK}`], u);
  }
  for (const u of [NETBANK, RECEIPT_OK]) {
    p = sbPage(() => ({ status: 200, body: null }), u);
    await make(p).cancelSigning!({ text: TEXT, lines: [], unknown: [] });
    assert.deepEqual(p.actions, [], u);
  }
});

test('paymentReceipt: GET receipt-v2 of the bundle with the page headers (no content-type), mapped', async () => {
  const p = sbPage((c) => (c.url.endsWith(`/bundles/${BUNDLE}/receipt-v2`) ? { status: 200, body: { items: [{ isSuccess: true, type: 'giro', executionResult: {
    status: 'COMPLETED', paymentDate: '2026-12-20', giroNumber: '98765432109', kid: '0000000012345', from: { bankAccountNumber: { clearingNumber: '1234', accountNumber: '5678901' } },
    originalAmount: { amount: { decimalValue: 1234.5, integerValue: 123450, noOfDecimals: 2 }, currencyCode: 'NOK' } } }] } } : { status: 404, body: null }), RECEIPT_OK);
  const s = make(p);
  p.emitListV2();
  await settle();
  const r = await s.paymentReceipt!({ bundleId: BUNDLE, items: [item()] });
  assert.deepEqual(r, [{ isSuccess: true, status: 'COMPLETED', toAccount: '98765432109', kid: '0000000012345', amount: 1234.5, paymentDate: '2026-12-20', fromAccount: '12345678901' }]);
  assert.equal(p.calls[0].method, 'GET');
  assert.equal(p.calls[0].url, `${SDC}/ebanking-bundles/v1/api/bundles/${BUNDLE}/receipt-v2`);
  assert.equal(p.calls[0].headers['content-type'], undefined);
  assert.equal(p.calls[0].body, null);
  await assert.rejects(s.paymentReceipt!({ bundleId: '../x', items: [] }), /Bad bundle id/);
});

test('paymentReceipt / isLoggedIn / keepalive never navigate away from a signing page', async () => {
  const p = sbPage(() => ({ status: 200, body: { items: [] } }), IDP);
  const s = make(p);
  p.emitListV2();
  await settle();
  await assert.rejects(s.paymentReceipt!({ bundleId: BUNDLE, items: [] }), /signing flow/);
  await s.isLoggedIn();
  await s.keepalive();
  p.setUrl(SIGN);
  await s.isLoggedIn();
  await s.keepalive();
  assert.deepEqual(p.actions.filter((a) => a.startsWith('goto')), []);
});
