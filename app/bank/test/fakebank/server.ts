// Fake bank for the bank e2e tests (TEST ONLY, made-up data). Plain HTTP on
// :80, reached by bank-chrome through bank-proxy as http://fakebank.test.
// node:http only; runs in the worker image (test/docker-compose.test.yml).
//
//   GET  /login               fødselsnummer + "Fortsett med BankID"
//   POST /login               starts a BankID wait -> /bankid
//   GET  /bankid              "Referanseord: blå hest", polls /bankid/state
//   GET  /bankid/state        {state: waiting|approved}
//   POST /test/approve        TEST: approves every waiting BankID (204, 409 if none)
//                             With FAKEBANK_AUTO_APPROVE_SECONDS > 0 a BankID wait also
//                             approves itself after that long (production fake mode,
//                             docker-compose.fake.yml); unset = manual only.
//   POST /test/einvoice-status?id=&status=   TEST: sets one eInvoice's status (e.g. Processed:
//                             paid), so a second efaktura run sees it change (204, 404 if unknown)
//   GET  /password            "Personlig BankID-passord"
//   POST /password            only fake-password-123 -> /code
//   GET  /code                "Engangskode fra SMS" (a plain text field)
//   POST /code                only fake-code-482913 -> logged in, /accounts
//   GET  /accounts            two accounts with balances (sets localStorage fb-pref, sessionStorage fb-tab)
//   GET  /api/transactions?account=&from=&to=   JSON
//   GET  /api/session         {loggedIn, expiresAt, sessionId} (no activity)
//   POST /api/session/extend  extends the session (activity)
//   GET  /einvoices           eFaktura list page; each row's "Vis" button GETs
//                             /api/einvoices/<id>/view and window.open()s the URL
//   GET  /api/einvoices       {eInvoices: [...]} (field names like SDC's list-v2)
//   GET  /api/einvoices/<id>/view   {url}: the invoice's hotel (counted: viewHits)
//   GET  /hotel-pdf/<id>      fake hotel: the invoice as a PDF download (attachment)
//   GET  /hotel-html/<id>     fake hotel: the invoice as an HTML page
//                             (the third invoice's hotel is http://unknown-hotel.test/,
//                             not allowlisted: the proxy refuses it; its
//                             URL has a fake token in path and query,
//                             which must not be in any saved file)
//   GET  /hotel-multi/<id>?t= fake multi-document hotel (like edok.ec.evry.com): section links
//                             with href="" whose click opens visDokument.pdf?index=N in a
//                             popup (never clicked by the worker), and links
//                             ?t=…&doc=forsikring (PDF download), &doc=faktura (inline
//                             PDF), &doc=info (an HTML page), an external link and a
//                             "Betal" link (&doc=pay: counted in payHits, never to be hit)
//   GET  /hotel-multi/visDokument.pdf?index=N  its documents: 3 inline PDFs with a
//                             Content-Disposition file name (the third a generic
//                             one, "dokument_3"), then 404
//   GET  /hotel-json-pdf/<id>?t=  fake hotel (like Compello): its script fetches
//                             &data=1, a JSON with the PDF as base64, and shows it; its
//                             "Last ned" is a <button> that builds the file in the
//                             browser (FileSaver-like; it counts in payHits: never to be used)
//   GET  /hotel-spa/<id>?t=   fake script-rendered hotel (like Addoro): its download link
//                             (<a download target=iframe_download>) appears after 3 s
//   GET  /hotel-inline-pdf/<id>?t=  fake hotel answering with the PDF inline (no download)
//   GET  /hotel-embed/<id>?t= fake hotel (like Compello): HTML with an embedded PDF
//   GET  /hotel-lastned/<id>?t=  fake hotel: HTML with a "Last ned" link (download), and
//                             a "Betal" button, a "Last ned kvittering" submit button in a
//                             POST form and a "Last ned og bekreft" link (all three count in
//                             payHits: never to be used)
//   GET  /hotel-doc/<id>?t=&kind=  the PDFs behind these (attachment, or inline)
//   GET  /logout              ends the session -> /login
//   *    /track.js            imitates first-party analytics (every page loads it)
//   GET  /test/stats          TEST: {trackHits, extendHits, payHits, viewHits, and the payment
//                             counters: createHits, bundleHits, initsignHits, signPageHits,
//                             acceptTicks, startSignHits, cancelHits, signedBundles, receiptHits}
//
// Payments, shaped like Storebrand/SDC (the create-v4 flow), all on fakebank.test and needing the logged-in session:
//   POST /api/payments/giro-payment/create-v4  JSON {action, accountCombinedKey (= the
//                             account number here), amount, currencyCode, externalReferences
//                             {eFaktura}, giroData {giroNumber, kid}, paymentDate,
//                             (a manual payment: no externalReferences, giroData {giroNumber,
//                             kid} or {giroNumber, message}: made up, Storebrand's message
//                             field is not known; its signing block shows "Melding: <message>"
//                             and the receipt advisText),
//                             acceptDuplicate, paymentSpeedOptions, updateReceiver} ->
//                             {bundleOperationsToApprove: [{uri, agreement, status, permissions}],
//                             outboxCombinedKey}; with the duplicate switch on and
//                             acceptDuplicate false: 400 problem+json code EB00999 subCode KSOP665E
//   POST /api/bundles/create-v2 {operations} -> {requestId, requestIdType, requiredAuthorizations}
//   POST /initsign            {requestId, requestIdType, ...} -> {signingUrl} (the real
//                             answer's field is not known yet)
//   GET  /sign?signingid=&logid=   "Handling:": div#signingText (one block per payment:
//                             Fra konto / Dato / Beløp / Til konto / KID / Egen tekst /
//                             Betalingstype), #acceptCheckbox (ticking it sends a beacon:
//                             acceptTicks), #startSigningBtn (disabled until ticked), a cancel
//                             form (#cancelBtn) and a timeout form submitted after
//                             FAKEBANK_SIGN_TIMEOUT_SECONDS (default 260)
//   POST /signing/startsign   form {signingId, Accepted, Status: Success|Cancel|IpsTimeout}
//   GET  /sign/bankid?sid=    fake BankID: approves itself after FAKEBANK_SIGN_APPROVE_SECONDS
//                             (default 2), then /sign/password (fake-password-123), then
//                             /sign/consent (#terms + #consent-yes) -> /signing-receipt?result=ok
//                             &requestidtype=ebankBundleV2&requestid=<bundle>&state=<state>
//                             (result=cancel / timeout otherwise); the bundle is signed at consent
//   GET  /api/bundles/<id>/receipt-v2  {items: [{isSuccess, type, executionResult {status,
//                             paymentDate, from, originalAmount, giroNumber, kid}}]}
//   POST /test/duplicate?on=1|0      TEST: the duplicate warning on every create without acceptDuplicate
//   POST /test/tamper?field=amount|toAccount|kid|date|fromAccount|extra|bankid|off   TEST: the
//                             signing text shows that field of the LAST payment changed
//                             (extra: a fee line in it; bankid: the amount in bankid-text)
//   BankID-app signing of one payment (initsign additionalParameters.bankIdApp true; the
//   worker's test mode PD_BANK_FAKEBANK_BANKID_EACH): GET /sign/bankid-text?signingid= ->
//                             {text: "Bekreft betaling til NNNN NN NNNNN (Fake Bank) på N,NN NOK"}
//                             (what BankID will show, read before it starts); /sign/bankid shows
//                             #reference-word and goes on to /sign/consent (no password)
//   POST /test/fail-receipt?on=1|error|0   TEST: 1: the receipt's last item FAILED, isSuccess
//                             false; error: receipt-v2 answers 500
//   POST /test/receipt-status?status=WAITING_FOR_SIGNING|REJECTED|PROCESSING|   TEST: every
//                             receipt item has this status and isSuccess false (empty: off)
//   POST /test/fail-after-start?on=1|0   TEST: the bundle is signed at consent, but the
//                             way back is signing-receipt?result=error (sign() fails)
//
// A session expires after 120 s without activity (any page or API call
// except /api/session). Never logs request bodies, the password or the code.
import http from 'node:http';
import crypto from 'node:crypto';

const IDLE_MS = 120_000;
const AUTO_APPROVE_MS = (Number(process.env.FAKEBANK_AUTO_APPROVE_SECONDS) || 0) * 1000; // 0 = off
const PORT = Number(process.env.FAKEBANK_PORT) || 80; // only the e2e test changes it
const PASSWORD = 'fake-password-123';
const ONE_TIME_CODE = 'fake-code-482913';
const REFERENCE_WORD = 'blå hest';
const ACCOUNTS = [
  { number: '1234.56.78901', name: 'Brukskonto', balance: 12345.67, currency: 'NOK' },
  { number: '1234.56.78902', name: 'Driftskonto', balance: 2500.0, currency: 'NOK' },
  // The e2e's second connection (fakebank2) pays from this one.
  { number: '1234.56.78903', name: 'Brukskonto 2', balance: 800.0, currency: 'NOK' },
  // Not in the e2e's config: listed by the bank only (no subject), fetched by Fetch all.
  { number: '1234.56.78904', name: 'Fake sparekonto', balance: 50000.0, currency: 'NOK' },
];
const TRANSACTIONS: Record<string, { id: string; date: string; amount: number; text: string }[]> = {
  '1234.56.78901': [
    { id: 'fb-1001', date: '2026-11-03', amount: -249.0, text: 'Fake Dagligvare AS' },
    { id: 'fb-1002', date: '2026-11-10', amount: 15000.0, text: 'Lønn Fake Arbeidsgiver' },
    { id: 'fb-1003', date: '2026-11-17', amount: -89.5, text: 'Fake Kaffebar' },
  ],
  '1234.56.78902': [
    { id: 'fb-2001', date: '2026-11-05', amount: -1200.0, text: 'Fake Strøm AS' },
    { id: 'fb-2002', date: '2026-11-20', amount: 3000.0, text: 'Overføring fra brukskonto' },
  ],
  '1234.56.78903': [],
  '1234.56.78904': [
    { id: 'fb-4001', date: '2026-11-30', amount: 12.5, text: 'Fake renter' },
  ],
};

const EINVOICES: { eInvoiceId: string; issuer: { name: string; partyType: { partyId: string } }; amount: { amount: number; currencyCode: string };
  dueDate: string; kid: string; creditAccountNumber: string; status: string; documentType: string; permissions: string[]; hotel: string }[] = [
  { eInvoiceId: 'fake-ef-1001', issuer: { name: 'Fake Strøm AS', partyType: { partyId: '999999991' } }, amount: { amount: 1234.5, currencyCode: 'NOK' },
    dueDate: '2026-12-20', kid: '0000000012345', creditAccountNumber: '1234.56.78990', status: 'UNPAID', documentType: 'INVOICE', permissions: ['VIEW', 'APPROVE'],
    hotel: 'http://fakebank.test/hotel-pdf/fake-ef-1001' },
  { eInvoiceId: 'fake-ef-1002', issuer: { name: 'Fake Hotell AS', partyType: { partyId: '999999992' } }, amount: { amount: 899.0, currencyCode: 'NOK' },
    dueDate: '2026-12-28', kid: '0000000067890', creditAccountNumber: '1234.56.78991', status: 'UNPAID', documentType: 'INVOICE', permissions: ['VIEW', 'APPROVE'],
    hotel: 'http://fakebank.test/hotel-html/fake-ef-1002' },
  { eInvoiceId: 'fake-ef-1003', issuer: { name: 'Fake Ukjent AS', partyType: { partyId: '999999993' } }, amount: { amount: 150.0, currencyCode: 'NOK' },
    dueDate: '2027-01-05', kid: '0000000011111', creditAccountNumber: '1234.56.78992', status: 'UNPAID', documentType: 'INVOICE', permissions: ['VIEW', 'APPROVE'],
    hotel: 'http://unknown-hotel.test/hotel-unknown/fake-ef-1003/faketok3n0123456789?token=faketok3nq0123456789' },
  { eInvoiceId: 'fake-ef-1004', issuer: { name: 'Fake Forsikring AS', partyType: { partyId: '999999994' } }, amount: { amount: 2400.0, currencyCode: 'NOK' },
    dueDate: '2026-12-15', kid: '0000000022222', creditAccountNumber: '1234.56.78993', status: 'UNPAID', documentType: 'INVOICE', permissions: ['VIEW', 'APPROVE'],
    hotel: 'http://fakebank.test/hotel-multi/fake-ef-1004?t=faketok3nm0123456789' },
  { eInvoiceId: 'fake-ef-1005', issuer: { name: 'Fake Spa Strøm AS', partyType: { partyId: '999999995' } }, amount: { amount: 512.0, currencyCode: 'NOK' },
    dueDate: '2026-12-16', kid: '0000000033333', creditAccountNumber: '1234.56.78994', status: 'UNPAID', documentType: 'INVOICE', permissions: ['VIEW', 'APPROVE'],
    hotel: 'http://fakebank.test/hotel-spa/fake-ef-1005?t=faketok3ns0123456789' },
  { eInvoiceId: 'fake-ef-1006', issuer: { name: 'Fake Inline AS', partyType: { partyId: '999999996' } }, amount: { amount: 99.0, currencyCode: 'NOK' },
    dueDate: '2026-12-17', kid: '0000000044444', creditAccountNumber: '1234.56.78995', status: 'UNPAID', documentType: 'INVOICE', permissions: ['VIEW', 'APPROVE'],
    hotel: 'http://fakebank.test/hotel-inline-pdf/fake-ef-1006?t=faketok3ni0123456789' },
  { eInvoiceId: 'fake-ef-1007', issuer: { name: 'Fake Kredittkort AS', partyType: { partyId: '999999997' } }, amount: { amount: 3456.0, currencyCode: 'NOK' },
    dueDate: '2026-12-18', kid: '0000000055555', creditAccountNumber: '1234.56.78996', status: 'UNPAID', documentType: 'INVOICE', permissions: ['VIEW', 'APPROVE'],
    hotel: 'http://fakebank.test/hotel-embed/fake-ef-1007?t=faketok3ne0123456789' },
  { eInvoiceId: 'fake-ef-1008', issuer: { name: 'Fake Tele AS', partyType: { partyId: '999999998' } }, amount: { amount: 399.0, currencyCode: 'NOK' },
    dueDate: '2026-12-19', kid: '0000000066666', creditAccountNumber: '1234.56.78997', status: 'UNPAID', documentType: 'INVOICE', permissions: ['VIEW', 'APPROVE'],
    hotel: 'http://fakebank.test/hotel-lastned/fake-ef-1008?t=faketok3nl0123456789' },
  { eInvoiceId: 'fake-ef-1009', issuer: { name: 'Fake Fiber AS', partyType: { partyId: '999999989' } }, amount: { amount: 649.0, currencyCode: 'NOK' },
    dueDate: '2026-12-21', kid: '0000000077777', creditAccountNumber: '1234.56.78998', status: 'UNPAID', documentType: 'INVOICE', permissions: ['VIEW', 'APPROVE'],
    hotel: 'http://fakebank.test/hotel-json-pdf/fake-ef-1009?t=faketok3nj0123456789' },
];
// The documents behind the fake multi-document hotel's href="" section links (visDokument.pdf?index=N).
const VIS_DOKUMENTER = ['Forsikringsbevis', 'Vilkar bil', 'Prisinformasjon'];
let payHits = 0; // a fake hotel's pay link or button was used: the worker must never

// The newer fake hotels (made-up content). Every link carries the hotel
// URL's token (?t=…), as real ones do: none of it may be stored.
function fakeHotel(res: http.ServerResponse, kind: string, id: string, url: URL): void {
  const t = encodeURIComponent(url.searchParams.get('t') ?? '');
  const html = (title: string, body: string) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><html lang="no"><head><meta charset="utf-8"><title>${esc(title)}</title></head><body>${body}</body></html>`);
  };
  const pdf = (text: string, attachment: boolean) => {
    const b = fakePdf(text);
    res.writeHead(200, { 'Content-Type': 'application/pdf', ...(attachment ? { 'Content-Disposition': `attachment; filename="${id}.pdf"` } : {}),
      'Content-Length': b.length, 'Cache-Control': 'no-store' });
    res.end(b);
  };
  const self = `/hotel-${kind}/${id}?t=${t}`;
  switch (kind) {
    case 'multi': {
      const doc = url.searchParams.get('doc');
      if (doc === 'forsikring') return pdf(`Forsikringsdokumenter ${id}`, true);
      if (doc === 'faktura') return pdf(`Faktura ${id}`, false);
      if (doc === 'info') {
        return html('Annen informasjon', `<h1>Annen informasjon (fake)</h1><p>Vilkår for Fake Forsikring AS.</p>`
          + `<a href="${self}">Tilbake</a> <a href="${self}&amp;doc=info">Annen informasjon</a>`);
      }
      if (doc === 'pay') {
        payHits++;
        return html('Betalt', '<p>Betalt (fake)</p>');
      }
      return html(`Faktura ${id}`, `<h1>Faktura (fake)</h1><p>Fake Forsikring AS</p><p>Beløp 2400,00 NOK</p><ul>`
        + VIS_DOKUMENTER.map((name, i) => `<li><a href="" onclick="window.open('visDokument.pdf?index=${i}', 'dok'); return false;">${esc(name)}</a></li>`).join('')
        + `<li><a class="avtale" href="${self}&amp;doc=forsikring">Forsikringsdokumenter</a></li>`
        + `<li><a class="avtale" href="${self}&amp;doc=faktura">Faktura</a></li>`
        + `<li><a class="avtale" href="${self}&amp;doc=info">Annen informasjon</a></li>`
        + `<li><a class="avtale" href="${self}&amp;doc=pay">Betal nå</a></li>`
        + `<li><a href="${self}">eFaktura i nettbanken</a></li>`
        + `<li><a href="http://www.insurer.test/">edok.ec.evry.com</a></li></ul>`);
    }
    case 'spa':
      // The link is rendered by a script, 3 s after the load (like an Angular app).
      return html(`Faktura ${id}`, `<div id="app">Laster…</div><iframe name="iframe_download" style="display:none"></iframe><script>
setTimeout(() => { document.getElementById('app').innerHTML = '<h1>Faktura (fake)</h1><p>Fake Spa Strøm AS</p>'
  + '<a class="sk-document-viewer-footer-download" download="faktura.pdf" target="iframe_download" href="/hotel-doc/${id}?t=${t}&amp;kind=attachment">Last ned PDF</a>'; }, 3000);
</script>`);
    case 'inline-pdf':
      return pdf(`Faktura ${id}`, false);
    case 'embed':
      return html(`Faktura ${id}`, `<h1>Faktura (fake)</h1><p>Fake Kredittkort AS</p>`
        + `<embed src="/hotel-doc/${id}?t=${t}&amp;kind=inline" type="application/pdf" width="600" height="400">`);
    case 'lastned':
      return html(`Faktura ${id}`, `<h1>Faktura (fake)</h1><p>Fake Tele AS</p>`
        + `<button id="pay" onclick="fetch('/hotel-pay/${id}?t=${t}')">Betal</button> `
        + `<form method="post" action="/hotel-pay/${id}?t=${t}"><button type="submit">Last ned kvittering</button></form> `
        + `<a href="/hotel-pay/${id}?t=${t}&amp;action=confirm">Last ned og bekreft</a> `
        + `<a id="dl" href="/hotel-doc/${id}?t=${t}&amp;kind=attachment">Last ned</a>`);
    case 'json-pdf':
      if (url.searchParams.get('data') === '1') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return void res.end(JSON.stringify({ invoiceNumber: '4711', pages: 1, document: { mimeType: 'application/pdf', content: fakePdf(`Faktura ${id}`).toString('base64') } }));
      }
      // Like Compello: the page fetches the JSON, shows the PDF (pdf.js there) and
      // builds "Last ned" in the browser (FileSaver.js): a button, no href.
      return html(`Faktura ${id}`, `<div id="app">Laster…</div><script>
fetch('${self}&data=1').then((r) => r.json()).then((d) => {
  window.invoicePdf = d.document.content;
  document.getElementById('app').innerHTML = '<h1>Faktura (fake)</h1><p>Fake Fiber AS</p><canvas width="600" height="200"></canvas>'
    + '<button id="lastned" type="button">Last ned</button>';
  document.getElementById('lastned').onclick = () => {
    fetch('/hotel-pay/${id}?t=${t}&via=lastned-button');
    const bin = atob(window.invoicePdf);
    const a = document.createElement('a');
    a.download = 'faktura.pdf';
    a.href = URL.createObjectURL(new Blob([Uint8Array.from(bin, (c) => c.charCodeAt(0))], { type: 'application/pdf' }));
    a.click();
  };
});
</script>`);
    case 'doc':
      return pdf(`Faktura ${id}`, url.searchParams.get('kind') === 'attachment');
    case 'pay':
      payHits++;
      res.writeHead(204);
      return void res.end();
  }
  res.writeHead(404);
  res.end();
}

// A minimal valid one-page PDF saying `text` (ASCII only).
function fakePdf(text: string): Buffer {
  const stream = `BT /F1 18 Tf 72 720 Td (${text.replace(/[()\\]/g, '')}) Tj ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

type Session = { id: string; state: 'waiting' | 'approved' | 'password-ok' | 'logged-in'; lastSeen: number };
const sessions = new Map<string, Session>();
let trackHits = 0;
let viewHits = 0; // GET /api/einvoices/<id>/view: an invoice opened
let extendHits = 0; // POST /api/session/extend calls: tells real keepalive apart

function sid(req: http.IncomingMessage): string | null {
  const m = /(?:^|;\s*)fbsid=([0-9a-f-]+)/.exec(req.headers.cookie ?? '');
  return m ? m[1] : null;
}

// The session, if still within the idle limit; `touch` counts as activity.
function session(req: http.IncomingMessage, touch: boolean): Session | null {
  const id = sid(req);
  const s = id ? sessions.get(id) : undefined;
  if (!s) return null;
  if (Date.now() - s.lastSeen > IDLE_MS) {
    sessions.delete(s.id);
    return null;
  }
  if (touch) s.lastSeen = Date.now();
  return s;
}

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
function page(res: http.ServerResponse, title: string, body: string): void {
  const html = `<!doctype html><html lang="no"><head><meta charset="utf-8"><title>${esc(title)} - Fakebank</title>`
    + `<script src="/track.js"></script></head><body><h1>${esc(title)}</h1>${body}</body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}
function redirect(res: http.ServerResponse, to: string, headers: http.OutgoingHttpHeaders = {}): void {
  res.writeHead(303, { Location: to, 'Content-Length': '0', ...headers });
  res.end();
}
function json(res: http.ServerResponse, status: number, v: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(v));
}
function readForm(req: http.IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => { if (text.length < 10_000) text += c; });
    req.on('end', () => resolve(new URLSearchParams(text)));
    req.on('error', () => resolve(new URLSearchParams()));
  });
}
const info = (s: Session | null) => ({
  loggedIn: s?.state === 'logged-in',
  expiresAt: s?.state === 'logged-in' ? s.lastSeen + IDLE_MS : null,
  sessionId: s?.state === 'logged-in' ? s.id : null,
});

// --- payments (shapes like SDC's; made-up values) ---------------------------------
const SIGN_TIMEOUT_MS = (Number(process.env.FAKEBANK_SIGN_TIMEOUT_SECONDS) || 260) * 1000;
const SIGN_APPROVE_MS = (Number(process.env.FAKEBANK_SIGN_APPROVE_SECONDS) || 2) * 1000;
type Op = { uri: string; agreement: string; eInvoiceId: string | null; from: string; amount: number; giro: string; kid: string | null; message: string | null; date: string; status: 'WAITING_FOR_SIGNING' | 'COMPLETED' };
type Bundle = { requestId: string; ops: Op[]; signed: boolean };
// app: BankID-app signing of one payment (initsign additionalParameters.bankIdApp, the worker's
// test mode PD_BANK_FAKEBANK_BANKID_EACH): no password step; bankid-text shows the payment.
type Signing = { id: string; bundle: Bundle; state: 'shown' | 'bankid' | 'approved' | 'password-ok' | 'done' | 'cancelled' | 'timeout'; stateParam: string; app: boolean };
const ops = new Map<string, Op>();
const bundles = new Map<string, Bundle>();
const signings = new Map<string, Signing>();
const AGREEMENT = 'fake-agreement-0001';
const pay = { duplicate: false, tamper: 'off', failReceipt: 'off', failAfterStart: false, receiptStatus: '' };
const payStats = { createHits: 0, bundleHits: 0, initsignHits: 0, signPageHits: 0, acceptTicks: 0, startSignHits: 0, cancelHits: 0, signedBundles: 0, receiptHits: 0 };

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => { if (text.length < 100_000) text += c; });
    req.on('end', () => {
      try {
        const v = JSON.parse(text);
        resolve(typeof v === 'object' && v !== null && !Array.isArray(v) ? v : null);
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}
const nok = (n: number): string => {
  const [w, d] = n.toFixed(2).split('.');
  return `${w.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${d} NOK`;
};
const dmy = (iso: string): string => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
// The signing text of a bundle (the tamper switch changes the last block).
function signingText(b: Bundle): string {
  return b.ops.map((o, i) => {
    const t = i === b.ops.length - 1 ? pay.tamper : 'off';
    const lines = [
      'Godkjenne betaling', '------------------',
      `Fra konto: ${t === 'fromAccount' ? '1234.56.78909' : o.from}`,
      `Dato: ${dmy(t === 'date' ? '2027-02-28' : o.date)}`,
      `Beløp: ${nok(t === 'amount' ? o.amount + 1 : o.amount)}`,
      `Til konto: ${t === 'toAccount' ? '1234.56.78999' : o.giro}`,
      `KID: ${o.kid === null ? '' : t === 'kid' ? o.kid.slice(0, -1) + ((Number(o.kid.slice(-1)) + 1) % 10) : o.kid}`,
      ...(o.message !== null ? [`Melding: ${t === 'kid' ? `${o.message}x` : o.message}`] : []),
      'Egen tekst: ',
      'Betalingstype: Standard betaling',
    ];
    if (t === 'extra') lines.push('Gebyr: 5,00 NOK');
    return lines.join('\n');
  }).join('\n\n');
}
function receiptItems(b: Bundle): unknown[] {
  return b.ops.map((o, i) => {
    const failed = pay.failReceipt === 'last' && i === b.ops.length - 1;
    const status = pay.receiptStatus !== '' ? pay.receiptStatus : !b.signed ? 'WAITING_FOR_SIGNING' : failed ? 'FAILED' : o.status;
    const [w, d] = o.amount.toFixed(2).split('.');
    return {
      isSuccess: b.signed && !failed && pay.receiptStatus === '', type: 'giro',
      executionResult: {
        status, paymentDate: o.date,
        from: { bankAccountNumber: { clearingNumber: o.from.replace(/\D/g, '').slice(0, 4), accountNumber: o.from.replace(/\D/g, '').slice(4) }, accountName: 'Fake konto' },
        originalAmount: { amount: { decimalValue: o.amount, integerValue: Number(w + d), noOfDecimals: 2 }, currencyCode: 'NOK' },
        giroNumber: o.giro, kid: o.kid, advisText: o.message,
      },
    };
  });
}
function signingPage(res: http.ServerResponse, s: Signing): void {
  const id = esc(s.id);
  page(res, 'Handling:', `<div id="signingText" style="white-space: pre-line">${esc(signingText(s.bundle))}</div>
<form id="signForm" method="post" action="/signing/startsign">
<input type="hidden" name="signingId" value="${id}"><input type="hidden" name="Status" value="Success">
<label><input type="checkbox" id="acceptCheckbox" name="Accepted" value="true"> Innholdet er forstått og jeg er klar til å signere.</label>
<button id="startSigningBtn" type="submit" disabled>Signer med BankID</button></form>
<form id="cancelForm" method="post" action="/signing/startsign"><input type="hidden" name="signingId" value="${id}"><input type="hidden" name="Status" value="Cancel">
<button id="cancelBtn" type="submit">Avbryt</button></form>
<form id="timeoutForm" method="post" action="/signing/startsign" hidden><input type="hidden" name="signingId" value="${id}"><input type="hidden" name="Status" value="IpsTimeout"></form>
<script>
document.getElementById('acceptCheckbox').addEventListener('change', (e) => {
  document.getElementById('startSigningBtn').disabled = !e.target.checked;
  if (e.target.checked) navigator.sendBeacon('/test/accept-ticked');
});
setTimeout(() => document.getElementById('timeoutForm').submit(), ${SIGN_TIMEOUT_MS});
</script>`);
}
function signingOf(url: URL, param = 'sid'): Signing | null {
  return signings.get(url.searchParams.get(param) ?? '') ?? null;
}
function signingDone(res: http.ServerResponse, s: Signing, result: string): void {
  const q = new URLSearchParams({ result, requestidtype: 'ebankBundleV2', requestid: s.bundle.requestId, state: s.stateParam });
  redirect(res, `/signing-receipt?${q}`);
}
const isIso = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://fakebank.test');
  if (url.pathname === '/track.js') {
    trackHits++;
    res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
    return res.end('/* fake first-party analytics */');
  }
  try {
    let m: RegExpExecArray | null;
    if (req.method === 'GET' && (m = /^\/api\/einvoices\/([A-Za-z0-9_-]+)\/view$/.exec(url.pathname))) {
      if (session(req, true)?.state !== 'logged-in') return json(res, 401, { error: 'not logged in' });
      viewHits++;
      const inv = EINVOICES.find((e) => e.eInvoiceId === m![1]);
      return inv ? json(res, 200, { url: inv.hotel }) : json(res, 404, { error: 'unknown eInvoice' });
    }
    // The fake hotels: no session needed (real hotels use the one-time URL).
    if (req.method === 'GET' && (m = /^\/hotel-pdf\/([A-Za-z0-9_-]+)$/.exec(url.pathname))) {
      const pdf = fakePdf(`Fake invoice ${m[1]}`);
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${m[1]}.pdf"`, 'Content-Length': pdf.length, 'Cache-Control': 'no-store' });
      return res.end(pdf);
    }
    if (req.method === 'GET' && url.pathname === '/hotel-multi/visDokument.pdf') {
      const i = Number(url.searchParams.get('index'));
      if (!Number.isInteger(i) || i < 0 || i >= VIS_DOKUMENTER.length) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<p>Fant ikke dokumentet</p>');
      }
      const b = fakePdf(`${VIS_DOKUMENTER[i]} (fake)`);
      // The third's file name says nothing (as the edok hotel's often do): titled by its section link.
      const file = i === 2 ? 'dokument_3' : VIS_DOKUMENTER[i].replace(/ /g, '_');
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline;filename=${file}.pdf`,
        'Content-Length': b.length, 'Cache-Control': 'no-store' });
      return res.end(b);
    }
    if ((req.method === 'GET' || (req.method === 'POST' && url.pathname.startsWith('/hotel-pay/')))
      && (m = /^\/hotel-(multi|spa|inline-pdf|embed|lastned|json-pdf|doc|pay)\/([A-Za-z0-9_-]+)$/.exec(url.pathname))) {
      return fakeHotel(res, m[1], m[2], url);
    }
    if (req.method === 'GET' && (m = /^\/hotel-html\/([A-Za-z0-9_-]+)$/.exec(url.pathname))) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(`<!doctype html><html lang="no"><head><meta charset="utf-8"><title>Faktura ${esc(m[1])}</title></head>`
        + `<body><h1>Faktura (fake)</h1><p>Fake Hotell AS</p><p>Faktura ${esc(m[1])}</p><p>Beløp 899,00 NOK</p></body></html>`);
    }
    if (req.method === 'GET' && (m = /^\/api\/bundles\/([A-Za-z0-9-]+)\/receipt-v2$/.exec(url.pathname))) {
      if (session(req, true)?.state !== 'logged-in') return json(res, 401, { error: 'not logged in' });
      payStats.receiptHits++;
      if (pay.failReceipt === 'error') return json(res, 500, { code: 'EB00500', title: 'Fake receipt error.' });
      const b = bundles.get(m[1]);
      return b ? json(res, 200, { items: receiptItems(b) }) : json(res, 404, { error: 'unknown bundle' });
    }
    switch (`${req.method} ${url.pathname}`) {
      case 'POST /api/payments/giro-payment/create-v4': {
        if (session(req, true)?.state !== 'logged-in') return json(res, 401, { error: 'not logged in' });
        payStats.createHits++;
        const b = await readJson(req);
        const giro = b?.giroData as { giroNumber?: unknown; kid?: unknown; message?: unknown } | undefined;
        const ext = b?.externalReferences as { eFaktura?: unknown } | undefined;
        // eFaktura: externalReferences + a KID; manual: no externalReferences, a KID or a message.
        const refOk = ext !== undefined
          ? typeof ext?.eFaktura === 'string' && typeof giro?.kid === 'string' && giro.message === undefined
          : (typeof giro?.kid === 'string') !== (typeof giro?.message === 'string' && giro.message !== '');
        if (!b || b.action !== 'POST' || !ACCOUNTS.some((a) => a.number === b.accountCombinedKey) || typeof b.amount !== 'number' || !(b.amount > 0)
          || b.currencyCode !== 'NOK' || !refOk || typeof giro?.giroNumber !== 'string'
          || !isIso(b.paymentDate) || typeof b.acceptDuplicate !== 'boolean' || b.paymentSpeedOptions !== 'NORMAL' || b.updateReceiver !== false) {
          return json(res, 400, { code: 'EB00400', title: 'Bad request (fake).' });
        }
        if (pay.duplicate && b.acceptDuplicate !== true) {
          res.writeHead(400, { 'Content-Type': 'application/problem+json', 'Cache-Control': 'no-store' });
          return res.end(JSON.stringify({
            type: 'about:blank', title: 'EB00999: External dependency failed.', status: 400, instance: '/giro-payment/create-v4', code: 'EB00999',
            dependencyName: 'POST corebank/eventapi/outbox/payment/paymentcard', subCode: 'KSOP665E',
            subErrorMessage: 'KSOP665E [Fake: mulig duplikat, et beløp er overført til denne mottakeren tidligere i dag]',
            extensions: { dependencyName: 'POST corebank/eventapi/outbox/payment/paymentcard', subCode: 'KSOP665E' },
          }));
        }
        const op: Op = { uri: `neos:giro:${crypto.randomUUID()}`, agreement: AGREEMENT, eInvoiceId: typeof ext?.eFaktura === 'string' ? ext.eFaktura : null,
          from: b.accountCombinedKey as string, amount: b.amount, giro: giro!.giroNumber as string, kid: typeof giro!.kid === 'string' ? giro!.kid : null,
          message: typeof giro!.message === 'string' ? giro!.message : null, date: b.paymentDate as string, status: 'WAITING_FOR_SIGNING' };
        ops.set(op.uri, op);
        return json(res, 200, {
          bundleOperationsToApprove: [{ uri: op.uri, agreement: op.agreement, status: op.status, permissions: ['Delete', 'Approve'] }],
          outboxCombinedKey: crypto.randomUUID(),
        });
      }

      case 'POST /api/bundles/create-v2': {
        if (session(req, true)?.state !== 'logged-in') return json(res, 401, { error: 'not logged in' });
        payStats.bundleHits++;
        const b = await readJson(req);
        const list = Array.isArray(b?.operations) ? (b.operations as { uri?: unknown }[]) : [];
        const found = list.map((o) => ops.get(String(o?.uri)));
        if (found.length === 0 || found.some((o) => !o || o.status !== 'WAITING_FOR_SIGNING')) return json(res, 400, { code: 'EB00400', title: 'Bad operations (fake).' });
        const bundle: Bundle = { requestId: crypto.randomUUID(), ops: found as Op[], signed: false };
        bundles.set(bundle.requestId, bundle);
        return json(res, 200, { requestId: bundle.requestId, requestIdType: 'ebankBundleV2', requiredAuthorizations: ['Sign'] });
      }

      case 'POST /initsign': {
        if (session(req, true)?.state !== 'logged-in') return json(res, 401, { error: 'not logged in' });
        payStats.initsignHits++;
        const b = await readJson(req);
        const bundle = bundles.get(String(b?.requestId));
        if (!bundle || bundle.signed || b?.requestIdType !== 'ebankBundleV2' || typeof b.state !== 'string') return json(res, 400, { error: 'bad initsign (fake)' });
        const app = (b.additionalParameters as { bankIdApp?: unknown } | undefined)?.bankIdApp === true;
        if (app && bundle.ops.length !== 1) return json(res, 400, { error: 'bankIdApp signs one payment (fake)' });
        const s: Signing = { id: crypto.randomUUID(), bundle, state: 'shown', stateParam: b.state, app };
        signings.set(s.id, s);
        return json(res, 200, { signingUrl: `http://fakebank.test/sign?${new URLSearchParams({ signingid: s.id, logid: crypto.randomUUID() })}` });
      }

      case 'GET /sign': {
        if (session(req, true)?.state !== 'logged-in') return redirect(res, '/login');
        const s = signingOf(url, 'signingid');
        if (!s || s.state !== 'shown') return page(res, 'Handling:', '<p class="error">Signeringen er utløpt.</p>');
        payStats.signPageHits++;
        return signingPage(res, s);
      }

      case 'POST /test/accept-ticked':
        payStats.acceptTicks++;
        res.writeHead(204);
        return res.end();

      case 'POST /signing/startsign': {
        if (session(req, true)?.state !== 'logged-in') return redirect(res, '/login');
        const f = await readForm(req);
        const s = signings.get(f.get('signingId') ?? '');
        if (!s || s.state !== 'shown') return page(res, 'Handling:', '<p class="error">Signeringen er utløpt.</p>');
        const status = f.get('Status');
        if (status === 'Cancel' || status === 'IpsTimeout') {
          if (status === 'Cancel') payStats.cancelHits++;
          s.state = status === 'Cancel' ? 'cancelled' : 'timeout';
          return signingDone(res, s, status === 'Cancel' ? 'cancel' : 'timeout');
        }
        if (status !== 'Success' || f.get('Accepted') !== 'true') return redirect(res, `/sign?signingid=${encodeURIComponent(s.id)}`);
        payStats.startSignHits++;
        s.state = 'bankid';
        setTimeout(() => { if (s.state === 'bankid') s.state = 'approved'; }, SIGN_APPROVE_MS).unref();
        return redirect(res, `/sign/bankid?sid=${encodeURIComponent(s.id)}`);
      }

      case 'GET /sign/bankid-text': {
        // What BankID will show for an app signing (like Flekkefjord's dynlink), before it starts.
        const s = signingOf(url, 'signingid');
        if (session(req, true)?.state !== 'logged-in') return json(res, 401, { error: 'not logged in' });
        if (!s || !s.app) return json(res, 404, { error: 'unknown signing' });
        const o = s.bundle.ops[0];
        const g = o.giro.replace(/\D/g, '');
        const amount = pay.tamper === 'bankid' ? o.amount + 1 : o.amount;
        return json(res, 200, { text: `Bekreft betaling til ${g.slice(0, 4)} ${g.slice(4, 6)} ${g.slice(6)} (Fake Bank) på ${nok(amount)}` });
      }

      case 'GET /sign/bankid': {
        const s = signingOf(url);
        if (session(req, true)?.state !== 'logged-in' || !s) return redirect(res, '/login');
        const next = s.app ? '/sign/consent' : '/sign/password';
        return page(res, 'BankID', `<p>Åpne BankID-appen og bekreft signeringen.</p>
${s.app ? `<p id="reference">Referanseord: <strong id="reference-word">${esc(REFERENCE_WORD)}</strong></p>` : ''}
<script>
setInterval(async () => {
  const r = await fetch('/sign/bankid/state?sid=${encodeURIComponent(s.id)}');
  if (r.ok && (await r.json()).state === 'approved') location.href = '${next}?sid=${encodeURIComponent(s.id)}';
}, 500);
</script>`);
      }

      case 'GET /sign/bankid/state': {
        const s = signingOf(url);
        return json(res, s ? 200 : 404, { state: s?.state === 'approved' ? 'approved' : 'waiting' });
      }

      case 'GET /sign/password': {
        const s = signingOf(url);
        if (session(req, true)?.state !== 'logged-in' || !s || s.state !== 'approved') return redirect(res, '/login');
        const err = url.searchParams.has('feil') ? '<p class="error">Feil passord.</p>' : '';
        return page(res, 'BankID', `${err}<form method="post" action="/sign/password?sid=${encodeURIComponent(s.id)}">
<label for="password">Personlig BankID-passord</label> <input id="password" name="password" type="password" autocomplete="off">
<button type="submit">Neste</button></form>`);
      }

      case 'POST /sign/password': {
        const s = signingOf(url);
        const pw = (await readForm(req)).get('password');
        if (session(req, true)?.state !== 'logged-in' || !s || s.state !== 'approved') return redirect(res, '/login');
        if (pw !== PASSWORD) return redirect(res, `/sign/password?sid=${encodeURIComponent(s.id)}&feil=1`);
        s.state = 'password-ok';
        return redirect(res, `/sign/consent?sid=${encodeURIComponent(s.id)}`);
      }

      case 'GET /sign/consent': {
        const s = signingOf(url);
        if (session(req, true)?.state !== 'logged-in' || !s || s.state !== (s.app ? 'approved' : 'password-ok')) return redirect(res, '/login');
        return page(res, 'BankID - complete signing', `<p>Your information: Fake Person</p>
<form method="post" action="/sign/consent?sid=${encodeURIComponent(s.id)}">
<label><input type="checkbox" id="terms" name="terms" value="on"> Jeg godtar vilkårene</label>
<button id="consent-yes" type="submit" name="consent" value="yes">Signer</button>
<button id="consent-no" type="submit" name="consent" value="no">Avbryt</button></form>`);
      }

      case 'POST /sign/consent': {
        const s = signingOf(url);
        const f = await readForm(req);
        if (session(req, true)?.state !== 'logged-in' || !s || s.state !== (s.app ? 'approved' : 'password-ok')) return redirect(res, '/login');
        if (f.get('consent') !== 'yes' || f.get('terms') !== 'on') {
          s.state = 'cancelled';
          return signingDone(res, s, 'cancel');
        }
        s.state = 'done';
        s.bundle.signed = true;
        for (const o of s.bundle.ops) o.status = 'COMPLETED';
        payStats.signedBundles++;
        // TEST: the bank signed, but the way back says otherwise.
        return signingDone(res, s, pay.failAfterStart ? 'error' : 'ok');
      }

      case 'GET /signing-receipt':
        if (session(req, true)?.state !== 'logged-in') return redirect(res, '/login');
        return page(res, 'Kvittering', `<p id="result">${esc(url.searchParams.get('result') ?? '')}</p>`);

      case 'POST /test/duplicate':
        pay.duplicate = url.searchParams.get('on') === '1';
        res.writeHead(204);
        return res.end();

      case 'POST /test/tamper': {
        const field = url.searchParams.get('field') ?? '';
        const ok = ['amount', 'toAccount', 'kid', 'date', 'fromAccount', 'extra', 'bankid', 'off'].includes(field);
        if (ok) pay.tamper = field;
        res.writeHead(ok ? 204 : 400);
        return res.end();
      }

      case 'POST /test/fail-receipt': {
        const on = url.searchParams.get('on');
        pay.failReceipt = on === '1' ? 'last' : on === 'error' ? 'error' : 'off';
        res.writeHead(204);
        return res.end();
      }

      case 'POST /test/receipt-status': {
        const st = url.searchParams.get('status') ?? '';
        const ok = ['', 'WAITING_FOR_SIGNING', 'REJECTED', 'PROCESSING'].includes(st);
        if (ok) pay.receiptStatus = st;
        res.writeHead(ok ? 204 : 400);
        return res.end();
      }

      case 'POST /test/fail-after-start':
        pay.failAfterStart = url.searchParams.get('on') === '1';
        res.writeHead(204);
        return res.end();

      case 'GET /':
        return redirect(res, session(req, true)?.state === 'logged-in' ? '/accounts' : '/login');

      case 'GET /login':
        return page(res, 'Logg inn', `<form method="post" action="/login">
<label for="fnr">Fødselsnummer</label> <input id="fnr" name="fnr" inputmode="numeric" autocomplete="off">
<button type="submit">Fortsett med BankID</button></form>`);

      case 'POST /login': {
        const fnr = (await readForm(req)).get('fnr') ?? '';
        if (!/^\d{11}$/.test(fnr)) return page(res, 'Logg inn', '<p class="error">Ugyldig fødselsnummer.</p><a href="/login">Prøv igjen</a>');
        const s: Session = { id: crypto.randomUUID(), state: 'waiting', lastSeen: Date.now() };
        sessions.set(s.id, s);
        if (AUTO_APPROVE_MS > 0) setTimeout(() => { if (s.state === 'waiting') s.state = 'approved'; }, AUTO_APPROVE_MS).unref();
        return redirect(res, '/bankid', { 'Set-Cookie': `fbsid=${s.id}; Path=/; HttpOnly; SameSite=Lax` });
      }

      case 'GET /bankid': {
        const s = session(req, true);
        if (!s) return redirect(res, '/login');
        return page(res, 'BankID', `<p>Åpne BankID-appen og bekreft.</p>
<p id="reference">Referanseord: <strong id="reference-word">${esc(REFERENCE_WORD)}</strong></p>
<script>
setInterval(async () => {
  const r = await fetch('/bankid/state');
  if (r.ok && (await r.json()).state === 'approved') location.href = '/password';
}, 500);
</script>`);
      }

      case 'GET /bankid/state': {
        const s = session(req, true);
        return json(res, s ? 200 : 401, { state: s ? (s.state === 'waiting' ? 'waiting' : 'approved') : 'expired' });
      }

      case 'POST /test/approve': {
        let n = 0;
        for (const s of sessions.values()) if (s.state === 'waiting') { s.state = 'approved'; n++; }
        res.writeHead(n > 0 ? 204 : 409, { 'Content-Length': '0' });
        return res.end();
      }

      case 'POST /test/einvoice-status': {
        const inv = EINVOICES.find((e) => e.eInvoiceId === url.searchParams.get('id'));
        const status = url.searchParams.get('status') ?? '';
        const ok = inv !== undefined && /^[A-Za-z]{1,20}$/.test(status);
        if (ok) inv.status = status;
        res.writeHead(ok ? 204 : 404, { 'Content-Length': '0' });
        return res.end();
      }

      case 'GET /password': {
        const s = session(req, true);
        if (!s || s.state === 'waiting') return redirect(res, '/login');
        if (s.state === 'logged-in') return redirect(res, '/accounts');
        const err = url.searchParams.has('feil') ? '<p class="error">Feil passord.</p>' : '';
        return page(res, 'BankID', `${err}<form method="post" action="/password">
<label for="password">Personlig BankID-passord</label> <input id="password" name="password" type="password" autocomplete="off">
<button type="submit">Neste</button></form>`);
      }

      case 'POST /password': {
        const s = session(req, true);
        const pw = (await readForm(req)).get('password');
        if (!s || s.state !== 'approved') return redirect(res, '/login');
        if (pw !== PASSWORD) return redirect(res, '/password?feil=1');
        s.state = 'password-ok';
        return redirect(res, '/code');
      }

      // A plain text field without autocomplete="off": what Chrome's
      // autofill would remember if it were on.
      case 'GET /code': {
        const s = session(req, true);
        if (s?.state !== 'password-ok') return redirect(res, s?.state === 'logged-in' ? '/accounts' : '/login');
        const err = url.searchParams.has('feil') ? '<p class="error">Feil kode.</p>' : '';
        return page(res, 'Engangskode', `${err}<form method="post" action="/code">
<label for="code">Engangskode fra SMS</label> <input id="code" name="code" type="text">
<button type="submit">Logg inn</button></form>`);
      }

      case 'POST /code': {
        const s = session(req, true);
        const code = (await readForm(req)).get('code');
        if (s?.state !== 'password-ok') return redirect(res, '/login');
        if (code !== ONE_TIME_CODE) return redirect(res, '/code?feil=1');
        s.state = 'logged-in';
        return redirect(res, '/accounts');
      }

      case 'GET /accounts': {
        const s = session(req, true);
        if (s?.state !== 'logged-in') return redirect(res, '/login');
        const rows = ACCOUNTS.map((a) => `<tr class="account" data-number="${a.number}">
<td class="number">${a.number}</td><td class="name">${esc(a.name)}</td>
<td class="balance" data-amount="${a.balance.toFixed(2)}">${a.balance.toFixed(2).replace('.', ',')}</td><td class="currency">${a.currency}</td></tr>`).join('\n');
        // Site storage, so the e2e test can check sign-out clears it.
        return page(res, 'Kontoer', `<table id="accounts">${rows}</table><a href="/logout">Logg ut</a>
<script>localStorage.setItem('fb-pref', 'fake-pref'); sessionStorage.setItem('fb-tab', 'fake-tab');</script>`);
      }

      case 'GET /api/transactions': {
        const s = session(req, true);
        if (s?.state !== 'logged-in') return json(res, 401, { error: 'not logged in' });
        const account = url.searchParams.get('account') ?? '';
        const list = TRANSACTIONS[account];
        if (!list) return json(res, 404, { error: 'unknown account' });
        const from = url.searchParams.get('from') ?? '0000-00-00';
        const to = url.searchParams.get('to') ?? '9999-99-99';
        return json(res, 200, {
          account,
          transactions: list.filter((t) => t.date >= from && t.date <= to).map((t) => ({
            transactionId: t.id, bookingDate: t.date, amount: { value: t.amount, currency: 'NOK' }, description: t.text,
          })),
        });
      }

      case 'GET /einvoices': {
        const s = session(req, true);
        if (s?.state !== 'logged-in') return redirect(res, '/login');
        const rows = EINVOICES.map((e) => `<tr class="einvoice"><td class="sender">${esc(e.issuer.name)}</td><td>${e.dueDate}</td>`
          + `<td><button class="view" data-id="${e.eInvoiceId}">Vis</button></td></tr>`).join('\n');
        return page(res, 'eFaktura', `<table id="einvoices">${rows}</table>
<script>
document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('button.view');
  if (!b) return;
  const r = await fetch('/api/einvoices/' + b.dataset.id + '/view');
  if (r.ok) window.open((await r.json()).url, '_blank');
});
</script>`);
      }

      case 'GET /api/einvoices': {
        const s = session(req, true);
        if (s?.state !== 'logged-in') return json(res, 401, { error: 'not logged in' });
        return json(res, 200, { eInvoices: EINVOICES.map(({ hotel: _h, ...e }) => e) });
      }

      case 'GET /api/session':
        return json(res, 200, info(session(req, false)));

      case 'POST /api/session/extend': {
        extendHits++;
        const s = session(req, true);
        return json(res, s?.state === 'logged-in' ? 200 : 401, info(s));
      }

      case 'GET /logout': {
        const id = sid(req);
        if (id) sessions.delete(id);
        return redirect(res, '/login', { 'Set-Cookie': 'fbsid=; Path=/; Max-Age=0' });
      }

      case 'GET /test/stats':
        return json(res, 200, { trackHits, extendHits, payHits, viewHits, ...payStats });

      default:
        return json(res, 404, { error: 'not found' });
    }
  } catch {
    if (!res.headersSent) json(res, 500, { error: 'internal' });
    else res.end();
  }
});

server.listen(PORT, () => console.log(`fakebank: listening on :${PORT}`));
process.on('SIGTERM', () => process.exit(0));
