#!/usr/bin/env bash
#
# End-to-end test of the bank stack against the fake bank
# (test/fakebank/server.ts, added by test/docker-compose.test.yml). Brings
# bank-chrome, bank-proxy, bank-worker and fakebank up on throwaway dirs
# under its own project name and networks, drives the worker API from a
# container on pd-bank-ctl (where the PHP app sits) with the worker secret:
# a Chrome restart during the BankID wait, login with BankID + password +
# one-time code, accounts, transactions, eFaktura (a PDF download, an HTML
# hotel printed, an unknown hotel the proxy refuses, a multi-document hotel, a
# script-rendered one, an inline PDF, an embedded PDF, a "Last ned" button),
# paying filed eFakturas through the fake signing flow (approved, tampered
# signing text, duplicate warning, stale approval token, over the limit, signed
# without an answer: marked and refused until the receipt resolves it),
# paying manual invoices (payManual: KID and message, kinds never mixed, a
# tampered message), payments started over MCP (origin mcp: no app approval; payManual only
# on fakebank2, which signs each payment with its own fake BankID in this test, the BankID
# text checked first; the MCP cap; an eFaktura), a second connection (fakebank2, implementation fakebank, its own Chrome and
# session) listing the same eFakturas (nothing saved twice, banks.fakebank2
# recorded) and paying one from its account (refused by a fakebank pay job),
# keepalive past the fake bank's 120 s
# idle limit, a worker restart, sign out of all banks. Debug is on.
# Checks the data, traffic, debug and audit files, the profile's cookies, and
# that the typed password and code are written nowhere. Made-up data only. Slow and needs Docker: check.sh runs
# it only with PD_BANK_TESTS=1.
set -uo pipefail
PROJECT=pd-bank-e2e
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
COMPOSE_FILES=("$BANK/test/docker-compose.test.yml")

PASSWORD=fake-password-123
CODE=fake-code-482913
REFERENCE='blå hest'
FROM=2026-11-01
TO=2026-11-30

# debug on: request/response bodies go to debug/, which the never-written
# grep at the end covers too.
cat > "$PD_BANK_DATA/config.json" <<'JSON'
{
  "debug": true,
  "connections": [
    {
      "id": "fakebank",
      "implementation": "fakebank",
      "keepaliveSeconds": 60,
      "accounts": [
        { "number": "1234.56.78901", "name": "Fake brukskonto", "subject": "privat" },
        { "number": "1234.56.78902", "name": "Fake drift", "subject": "firma" },
        { "number": "1234.56.78903", "ignore": true }
      ]
    },
    {
      "id": "fakebank2",
      "implementation": "fakebank",
      "keepaliveSeconds": 60,
      "accounts": [
        { "number": "1234.56.78903", "name": "Fake brukskonto 2", "subject": "privat" }
      ]
    }
  ]
}
JSON
printf '%s' 01010112345 > "$PD_BANK_SECRETS/fnr-fakebank"
printf '%s' 01010112345 > "$PD_BANK_SECRETS/fnr-fakebank2"

bank_up

WORKER_IMAGE="$(docker inspect -f '{{.Config.Image}}' "$(cid bank-worker)")"
CLIENT="$PROJECT-client"
EXTRA_CLEANUP="docker rm -f $CLIENT"
# The API client: a hardened container on pd-bank-ctl only, like the PHP app.
docker run -d --name "$CLIENT" --network "$PD_BANK_CTL_NET" --read-only --cap-drop ALL \
    --security-opt no-new-privileges:true --user "$CURRENT_UID:$CURRENT_GID" \
    -v "$PD_BANK_SECRETS/worker-secret:/secret:ro" "$WORKER_IMAGE" \
    node -e 'setInterval(() => {}, 1 << 30)' > /dev/null || { check "start API client" no; exit 1; }

# api METHOD PATH [BODY]: prints "<status> <body>" (status 000 when the
# worker does not answer). No curl in the image: node's fetch.
API_JS='const [method, path, body] = process.argv.slice(1);
const secret = require("fs").readFileSync("/secret", "utf8").trim();
fetch("http://bank-worker:8080" + path, {method, body: body || undefined,
    headers: {Authorization: "Bearer " + secret, "Content-Type": "application/json"},
    signal: AbortSignal.timeout(90000)})
  .then(async r => console.log(r.status + " " + await r.text()), () => console.log("000 "));'
api() { docker exec "$CLIENT" node -e "$API_JS" "$@" 2>/dev/null; }
# q 'JS expression over d' < json: evaluates it in the client container.
q() { docker exec -i "$CLIENT" node -e "const d = JSON.parse(require('fs').readFileSync(0, 'utf8')); const v = ($1); console.log(typeof v === 'string' ? v : JSON.stringify(v));" 2>/dev/null; }
body() { printf '%s' "${1#* }"; }
status() { printf '%s' "${1%% *}"; }

submit_on() { # connection action [params JSON] -> job id
    local out params="${3:-}"
    [ -n "$params" ] || params='{}'
    out=$(api POST /jobs "{\"connection\":\"$1\",\"action\":\"$2\",\"params\":$params}")
    [ "$(status "$out")" = 200 ] || { echo "submit $1 $2: $out" >&2; return 1; }
    body "$out" | q 'd.id'
}
submit() { submit_on fakebank "$@"; } # action [params JSON] -> job id (on fakebank)
job() { body "$(api GET "/jobs/$1")"; }
# wait_job ID SECONDS 'JS condition over d' -> prints the job when true
wait_job() {
    local j
    for _ in $(seq "$2"); do
        j=$(job "$1")
        [ "$(printf '%s' "$j" | q "$3")" = true ] && { printf '%s' "$j"; return 0; }
        sleep 1
    done
    printf '%s' "$j"
    return 1
}
conn_state() { body "$(api GET /connections)" | q 'd[0].state'; }
fakebank() { compose exec -T fakebank node -e "$1" 2>/dev/null; }
stat() { fakebank "fetch('http://127.0.0.1/test/stats').then(r => r.json()).then(s => console.log(s.$1), () => console.log('?'))"; }
# Domains of all cookies in bank-chrome's profile (CDP Network.getAllCookies,
# from the worker container: the only one that reaches DevTools).
COOKIES_JS='const { chromium } = require("playwright-core");
(async () => {
  const { address } = await require("dns").promises.lookup("bank-chrome-browser", { family: 4 });
  const b = await chromium.connectOverCDP("http://" + address + ":9300");
  const ctx = b.contexts()[0];
  const s = await ctx.newCDPSession(ctx.pages()[0]);
  const { cookies } = await s.send("Network.getAllCookies");
  console.log("ok " + cookies.map(c => c.domain).join(","));
  await b.close();
})().catch(e => console.log("error " + e.message));'
cookie_domains() { compose exec -T bank-worker node -e "$COOKIES_JS" 2>/dev/null; }
# "ok <localStorage fb-pref of http://fakebank.test> pages=<n>": the number of
# pages in the context, then the value read from a page of its own.
STORAGE_JS='const { chromium } = require("playwright-core");
(async () => {
  const { address } = await require("dns").promises.lookup("bank-chrome-browser", { family: 4 });
  const b = await chromium.connectOverCDP("http://" + address + ":9300");
  const ctx = b.contexts()[0];
  const n = ctx.pages().length;
  const p = await ctx.newPage();
  await p.goto("http://fakebank.test/login", { timeout: 20000 });
  const v = await p.evaluate(() => localStorage.getItem("fb-pref"));
  await p.close();
  console.log("ok " + v + " pages=" + n);
  await b.close();
})().catch(e => console.log("error " + e.message));'
site_storage() { compose exec -T bank-worker node -e "$STORAGE_JS" 2>/dev/null; }
wait_features() {
    features=""
    for _ in $(seq 90); do
        features=$(body "$(api GET /connections)" | q 'd[0].features.join(",")')
        [ "$features" = eFaktura,keepalive,manualPayments,manualPaymentsMessage,payments,transactions ] && return 0
        sleep 1
    done
    return 1
}
approve() { fakebank 'fetch("http://127.0.0.1/test/approve", {method: "POST"}).then(r => console.log(r.status), () => console.log("000"))'; }
state_of() { body "$(api GET /connections)" | q "(d.find(c => c.id === '$1') || {}).state || ''"; }
# login_on CONNECTION: the whole login (BankID with the reference word, approved on the
# fake bank, the password, the one-time code); 0 when logged in, else the job on stderr.
login_on() {
    local id j
    id=$(submit_on "$1" login) || return 1
    j=$(wait_job "$id" 60 "d.events.some(e => e.type === 'bankid-waiting' && e.referenceWord === '$REFERENCE') || ['done','failed'].includes(d.state)") \
        || { echo "login $1: no BankID wait: $j" >&2; return 1; }
    [ "$(approve)" = 204 ] || { echo "login $1: approve failed" >&2; return 1; }
    j=$(wait_job "$id" 30 "d.events.some(e => e.type === 'input-needed' && e.kind === 'password') || ['done','failed'].includes(d.state)") \
        || { echo "login $1: no password question: $j" >&2; return 1; }
    [ "$(status "$(api POST "/jobs/$id/input" "{\"value\":\"$PASSWORD\",\"kind\":\"password\"}")")" = 204 ] || return 1
    j=$(wait_job "$id" 30 "d.events.some(e => e.type === 'input-needed' && e.kind === 'text') || ['done','failed'].includes(d.state)") \
        || { echo "login $1: no code question: $j" >&2; return 1; }
    [ "$(status "$(api POST "/jobs/$id/input" "{\"value\":\"$CODE\",\"kind\":\"text\"}")")" = 204 ] || return 1
    j=$(wait_job "$id" 30 "['done','failed'].includes(d.state)")
    [ "$(printf '%s' "$j" | q 'd.state')" = done ] && [ "$(state_of "$1")" = logged-in ] || { echo "login $1: $j" >&2; return 1; }
}
# The metadata.json of an eInvoice id in the inbox or filed (subject/year/name).
pay_meta() { grep -lE "\"eInvoiceId\": *\"$1\"" "$PD_BANK_DATA"/invoices/*/*/*/metadata.json 2>/dev/null | head -1; }

# --- the worker comes up and connects to fakebank's Chrome ---------------
wait_features
[ "$features" = eFaktura,keepalive,manualPayments,manualPaymentsMessage,payments,transactions ] && check "worker connected to Chrome, features $features" ok \
    || { check "worker connected to Chrome (features '$features')"  no; compose logs bank-worker 2>&1 | tail -30; exit 1; }

# --- Chrome restarts during a job (the BankID wait) ------------------------
connected() { grep -c '"action":"browser","outcome":"connected"' "$PD_BANK_DATA"/audit/worker-*.jsonl 2>/dev/null | awk -F: '{ n += $NF } END { print n + 0 }'; }
ST=$(submit status)
j=$(wait_job "$ST" 30 "['done','failed'].includes(d.state)")
[ "$(conn_state)" = logged-out ] && check "before the Chrome restart: state known (logged-out)" ok \
    || check "before the Chrome restart: state known (got '$(conn_state)', job: $j)" no
before=$(connected)
L0=$(submit login)
j=$(wait_job "$L0" 60 "d.events.some(e => e.type === 'bankid-waiting') || ['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q "d.state === 'running' && d.events.some(e => e.type === 'bankid-waiting')")" = true ] \
    && check "login job waiting for BankID" ok || check "login job waiting for BankID (job: $j)" no
compose restart bank-chrome > /dev/null 2>&1
j=$(wait_job "$L0" 30 "['done','failed','interrupted'].includes(d.state)")
[ "$(printf '%s' "$j" | q 'd.state')" = interrupted ] && check "Chrome restart mid-job: job interrupted ($(printf '%s' "$j" | q 'd.events.at(-1).message'))" ok \
    || check "Chrome restart mid-job: job interrupted (job: $j)" no
[ "$(conn_state)" = unknown ] && check "Chrome restart: /connections state unknown" ok || check "Chrome restart: state unknown (got '$(conn_state)')" no
grep -q "\"jobId\":\"$L0\".*\"outcome\":\"interrupted\"" "$PD_BANK_DATA"/audit/worker-*.jsonl && check "audit: the job interrupted" ok || check "audit: the job interrupted" no
for _ in $(seq 60); do [ "$(connected)" -gt "$before" ] && break; sleep 1; done
[ "$(connected)" -gt "$before" ] && check "worker reconnected to the restarted Chrome by itself" ok || check "worker reconnected to the restarted Chrome ($before -> $(connected))" no
ST=$(submit status)
j=$(wait_job "$ST" 60 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q 'd.state')" = done ] && [ "$(conn_state)" = logged-out ] && check "after the Chrome restart: a status job works (logged-out)" ok \
    || check "after the Chrome restart: a status job (state '$(conn_state)', job: $j)" no

# --- login: BankID with reference word, the password, a one-time code ------
LOGIN=$(submit login) && check "login job submitted ($LOGIN)" ok || { check "login job submitted" no; exit 1; }
j=$(wait_job "$LOGIN" 60 "d.events.some(e => e.type === 'bankid-waiting' && e.referenceWord === '$REFERENCE') || ['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q "d.events.some(e => e.type === 'bankid-waiting' && e.referenceWord === '$REFERENCE')")" = true ] \
    && check "bankid-waiting with referenceWord '$REFERENCE'" ok || { check "bankid-waiting with the reference word (job: $j)" no; exit 1; }

code=$(approve)
[ "$code" = 204 ] && check "POST /test/approve on the fake bank ($code)" ok || check "POST /test/approve on the fake bank (got '$code')" no

# Fake bank auto-approve (production fake mode) is off unless
# FAKEBANK_AUTO_APPROVE_SECONDS is set. Throwaway servers beside the real one:
# start a BankID wait, read its state 3 s later.
AUTO_JS="fetch('http://127.0.0.1:' + process.env.FAKEBANK_PORT + '/login', {method: 'POST', redirect: 'manual', headers: {'content-type': 'application/x-www-form-urlencoded'}, body: 'fnr=01010112345'}).then(async r => { const c = r.headers.get('set-cookie').split(';')[0]; await new Promise(f => setTimeout(f, 3000)); const s = await fetch('http://127.0.0.1:' + process.env.FAKEBANK_PORT + '/bankid/state', {headers: {cookie: c}}); console.log((await s.json()).state); })"
auto_state() { # port, extra env assignment ("" for none)
    compose exec -T fakebank sh -c 'env FAKEBANK_PORT=$1 $2 node /fakebank/server.ts > /dev/null & pid=$!; sleep 1; FAKEBANK_PORT=$1 node -e "$3"; kill $pid' sh "$1" "$2" "$AUTO_JS" 2>/dev/null
}
[ "$(auto_state 8081 '')" = waiting ] && check "fake bank without FAKEBANK_AUTO_APPROVE_SECONDS: BankID stays waiting" ok \
    || check "fake bank without FAKEBANK_AUTO_APPROVE_SECONDS: BankID stays waiting" no
[ "$(auto_state 8082 FAKEBANK_AUTO_APPROVE_SECONDS=1)" = approved ] && check "fake bank with FAKEBANK_AUTO_APPROVE_SECONDS=1: BankID approves itself" ok \
    || check "fake bank with FAKEBANK_AUTO_APPROVE_SECONDS=1: BankID approves itself" no

j=$(wait_job "$LOGIN" 30 "d.events.some(e => e.type === 'input-needed') || ['done','failed'].includes(d.state)")
need=$(printf '%s' "$j" | q "d.events.find(e => e.type === 'input-needed') || null")
[ "$(printf '%s' "$need" | q "d.kind")" = password ] && check "input-needed kind password (prompt: $(printf '%s' "$need" | q 'd.prompt'))" ok \
    || { check "input-needed kind password (job: $j)" no; exit 1; }

out=$(api POST "/jobs/$LOGIN/input" "{\"value\":\"$PASSWORD\"}")
[ "$(status "$out")" = 204 ] && check "POST /jobs/<id>/input -> 204" ok || check "POST /jobs/<id>/input (got '$out')" no

j=$(wait_job "$LOGIN" 30 "d.events.filter(e => e.type === 'input-needed').length === 2 || ['done','failed'].includes(d.state)")
need=$(printf '%s' "$j" | q "d.events.filter(e => e.type === 'input-needed')[1] || null")
[ "$(printf '%s' "$need" | q "d.kind")" = text ] && check "input-needed kind text, the one-time code (prompt: $(printf '%s' "$need" | q 'd.prompt'))" ok \
    || { check "input-needed kind text (job: $j)" no; exit 1; }
out=$(api POST "/jobs/$LOGIN/input" "{\"value\":\"$CODE\"}")
[ "$(status "$out")" = 204 ] && check "POST /jobs/<id>/input (code) -> 204" ok || check "POST /jobs/<id>/input (code) (got '$out')" no

j=$(wait_job "$LOGIN" 30 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q 'd.state')" = done ] && check "login job done" ok || check "login job done (job: $j)" no
[ "$(conn_state)" = logged-in ] && check "/connections: logged-in" ok || check "/connections: logged-in (got '$(conn_state)')" no

# --- accounts: balances, one line per account -----------------------------
ACC=$(submit accounts)
j=$(wait_job "$ACC" 30 "['done','failed'].includes(d.state)")
# Every account the bank lists: the configured two, 1234.56.78904 (not configured: the bank's name, no subject); 1234.56.78903 ignored.
[ "$(printf '%s' "$j" | q "d.state === 'done' && d.result.map(a => a.number + ':' + a.name + ':' + (a.subject || '-')).join(',')")" = '1234.56.78901:Fake brukskonto:privat,1234.56.78902:Fake drift:firma,1234.56.78904:Fake sparekonto:-' ] \
    && check "accounts job: 1234.56.78901, 1234.56.78902 (config names), 1234.56.78904 (bank name, no subject), not the ignored 1234.56.78903" ok || check "accounts job (job: $j)" no
bal="$PD_BANK_DATA/balances/fakebank.jsonl"
lines=$(wc -l < "$bal" 2>/dev/null || echo 0)
[ "$lines" -eq 3 ] && grep -q '"account":"1234.56.78901".*"balance":' "$bal" && grep -q '"account":"1234.56.78902".*"currency":"NOK"' "$bal" \
    && check "balances/fakebank.jsonl: one line per account" ok || check "balances/fakebank.jsonl: one line per account (got $lines: $(cat "$bal" 2>/dev/null))" no
saved="$PD_BANK_DATA/accounts/fakebank.json"
[ "$(q "d.connection === 'fakebank' && typeof d.fetchedAt === 'string' && d.accounts.map(a => a.number).sort().join(',')" < "$saved" 2>/dev/null)" = 1234.56.78901,1234.56.78902,1234.56.78904 ] \
    && check "accounts/fakebank.json: the accounts job result saved" ok || check "accounts/fakebank.json (got: $(cat "$saved" 2>/dev/null))" no

# --- transactions ---------------------------------------------------------
TX=$(submit transactions "{\"account\":\"1234.56.78901\",\"from\":\"$FROM\",\"to\":\"$TO\"}")
j=$(wait_job "$TX" 30 "['done','failed'].includes(d.state)")
rel="transactions/fakebank/1234.56.78901/${FROM}_${TO}.json"
n=$(printf '%s' "$j" | q "d.state === 'done' && d.result.length >= 2 && d.result.every(t => t.raw !== undefined && t.sourceFile === '$rel') ? d.result.length : 'no'")
[ "$n" != no ] && [ -n "$n" ] && check "transactions job: $n rows, each with raw and sourceFile $rel" ok || check "transactions job (job: $j)" no
[ -s "$PD_BANK_DATA/$rel" ] && grep -q '"raw"' "$PD_BANK_DATA/$rel" && check "transactions written to $rel" ok || check "transactions written to $rel" no
# An account the config ignores: refused, nothing written.
TXI=$(submit transactions "{\"account\":\"1234.56.78903\",\"from\":\"$FROM\",\"to\":\"$TO\"}")
j=$(wait_job "$TXI" 30 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q "d.state + ' ' + d.events.at(-1).message")" = 'failed Account 1234.56.78903 is ignored in the config.' ] \
    && [ ! -e "$PD_BANK_DATA/transactions/fakebank/1234.56.78903" ] \
    && check "transactions job for an ignored account: refused, nothing written" ok || check "transactions job for an ignored account (job: $j)" no

# --- eFaktura: a PDF hotel (download), an HTML hotel (printed), an unknown one
# "Pages in the context: <n>" (from the worker container, over CDP).
PAGES_JS='const { chromium } = require("playwright-core");
(async () => {
  const { address } = await require("dns").promises.lookup("bank-chrome-browser", { family: 4 });
  const b = await chromium.connectOverCDP("http://" + address + ":9300");
  console.log("ok " + b.contexts()[0].pages().map(p => p.url()).join(" "));
  await b.close();
})().catch(e => console.log("error " + e.message));'
EF=$(submit efaktura)
j=$(wait_job "$EF" 300 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q "d.state === 'done' && d.result.found === 9 && d.result.saved === 9 && d.result.none === 1 && d.result.failed === 0")" = true ] \
    && check "efaktura job: 9 found, 9 saved, 1 without a handler ($(printf '%s' "$j" | q "d.events.filter(e => e.type === 'progress').map(e => e.message).join(' | ')"))" ok \
    || check "efaktura job (job: $j)" no
# Every invoice is a folder: inbox/<connection>/<eInvoiceId>/ with faktura.<ext> (or
# "NN <title>.pdf") + metadata.json.
inbox="$PD_BANK_DATA/invoices/inbox/fakebank"
meta() { q "$2" < "$inbox/$1/metadata.json"; }
files() { ls "$inbox/$1" 2>&1 | tr '\n' '|' | sed 's/|$//'; }
[ "$(head -c 5 "$inbox/fake-ef-1001/faktura.pdf" 2>/dev/null)" = '%PDF-' ] && [ "$(meta fake-ef-1001 "d.source.kind + ' ' + d.source.host")" = 'pdf fakebank.test' ] \
    && [ "$(files fake-ef-1001)" = 'faktura.pdf|metadata.json' ] \
    && check "fake-ef-1001: the hotel's PDF download saved (kind pdf) as faktura.pdf + metadata.json in its folder" ok \
    || check "fake-ef-1001: PDF download saved (files: $(files fake-ef-1001); meta: $(cat "$inbox/fake-ef-1001/metadata.json" 2>/dev/null))" no
k2=$(meta fake-ef-1002 'd.source.kind')
[ "$k2" = html-print ] && [ "$(head -c 5 "$inbox/fake-ef-1002/faktura.pdf" 2>/dev/null)" = '%PDF-' ] \
    && check "fake-ef-1002: the HTML hotel printed to PDF (Page.printToPDF works in bank-chrome)" ok \
    || check "fake-ef-1002: HTML hotel printed (kind '$k2', files: $(files fake-ef-1002))" no
[ "$(meta fake-ef-1003 "d.source.kind + ' ' + d.source.host + ' ' + d.source.note")" = 'none unknown-hotel.test The site did not load.' ] \
    && [ "$(files fake-ef-1003)" = metadata.json ] \
    && check "fake-ef-1003: refused hotel saved as none, only the metadata (Chrome's error page is not stored)" ok \
    || check "fake-ef-1003: refused hotel saved as none, metadata only (files: $(files fake-ef-1003); meta: $(cat "$inbox/fake-ef-1003/metadata.json" 2>/dev/null))" no
# edok.ec.evry.com-like: the page printed + the 3 documents behind its href="" section links
# (visDokument.pdf?index=0..2, fetched in the page; no click, no popup), titled by their
# file names (the third's file name is generic, "dokument_3": titled by its section link
# instead), in its folder; its other links are then not followed (never the "Betal" link).
mdir="$inbox/fake-ef-1004"
[ "$(files fake-ef-1004)" = '01 Faktura side.pdf|02 Forsikringsbevis.pdf|03 Vilkar bil.pdf|04 Prisinformasjon.pdf|metadata.json' ] \
    && [ "$(for f in "$mdir"/*.pdf; do head -c 5 "$f"; echo; done | sort -u)" = '%PDF-' ] \
    && check "fake-ef-1004: a folder with 4 PDFs \"NN <title>.pdf\" (page printed + 3 visDokument.pdf documents) + metadata.json" ok \
    || check "fake-ef-1004: folder with 4 PDFs (got: $(ls "$inbox" | tr '\n' ' ') / $(files fake-ef-1004))" no
[ "$(meta fake-ef-1004 "d.source.kind + ' ' + d.source.host + ' ' + (d.source.note || '-') + ' ' + d.documents.map(x => x.title + ':' + x.kind).join(',')")" \
    = 'html-print fakebank.test - Faktura side:html-print,Forsikringsbevis:pdf,Vilkar bil:pdf,Prisinformasjon:pdf' ] \
    && check "fake-ef-1004 metadata.json: documents with titles and kinds (generic file name -> section link text)" ok || check "fake-ef-1004 metadata.json documents ($(cat "$mdir/metadata.json" 2>/dev/null))" no
for x in 'fake-ef-1005 script-rendered download link fetched' 'fake-ef-1006 inline PDF answer taken' 'fake-ef-1007 embedded PDF fetched' 'fake-ef-1008 "Last ned" link fetched' 'fake-ef-1009 PDF taken from the JSON answer (Compello-like)'; do
    id=${x%% *}
    [ "$(meta "$id" "d.source.kind")" = pdf ] && [ "$(head -c 5 "$inbox/$id/faktura.pdf" 2>/dev/null)" = '%PDF-' ] \
        && check "$id: ${x#* } (kind pdf)" ok || check "$id: ${x#* } (meta: $(cat "$inbox/$id/metadata.json" 2>/dev/null))" no
done
pay=$(fakebank 'fetch("http://127.0.0.1/test/stats").then(r => r.json()).then(s => console.log(s.payHits), () => console.log("error"))')
[ "$pay" = 0 ] && check "no pay link, button or form of a fake hotel was used (nor the JSON hotel's Last ned button)" ok || check "fake hotels' pay links never used (payHits '$pay')" no
grep -rlq faketok3n "$PD_BANK_DATA/invoices" 2>/dev/null \
    && check "no saved eFaktura file holds the hotel URL's token ($(grep -rl faketok3n "$PD_BANK_DATA/invoices"))" no \
    || check "no saved eFaktura file holds the hotel URL's token" ok
[ "$(meta fake-ef-1001 "[d.connection, d.eInvoiceId, d.sender.name, d.sender.orgNo, d.amount, d.currency, d.dueDate, d.kid, d.creditAccount, d.status, d.documentType, typeof d.savedAt, d.subject, d.subjectBy].join('|')")" \
    = 'fakebank|fake-ef-1001|Fake Strøm AS|999999991|1234.5|NOK|2026-12-20|0000000012345|1234.56.78990|UNPAID|INVOICE|string||' ] \
    && check "fake-ef-1001 metadata.json: the metadata fields" ok || check "fake-ef-1001 metadata.json ($(cat "$inbox/fake-ef-1001/metadata.json" 2>/dev/null))" no
sleep 1
grep -q '"host":"unknown-hotel.test".*"allowed":false' "$PD_BANK_DATA"/traffic/proxy-*.jsonl 2>/dev/null \
    && check "proxy log: unknown-hotel.test refused" ok || check "proxy log: unknown-hotel.test refused" no
pg=$(compose exec -T bank-worker node -e "$PAGES_JS" 2>/dev/null)
[ "$pg" = "ok http://fakebank.test/einvoices" ] && check "hotel tabs closed, the bank tab left ($pg)" ok || check "hotel tabs closed, one bank tab left (got '$pg')" no
left=$(compose exec -T bank-worker sh -c 'ls -A /downloads/fakebank' 2>&1)
[ -z "$left" ] && check "downloads dir empty after the job" ok || check "downloads dir empty after the job (got '$left')" no
grep -q '"action":"efaktura".*"outcome":"summary".*"found":9,"saved":9,"skipped":0,"failed":0,"none":1' "$PD_BANK_DATA"/audit/worker-*.jsonl \
    && check "audit: efaktura summary (counts only)" ok || check "audit: efaktura summary" no
EF2=$(submit efaktura)
j=$(wait_job "$EF2" 120 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q "d.state === 'done' && d.result.skipped === 8 && d.result.saved === 1 && d.result.invoices.find(i => i.outcome === 'saved').eInvoiceId === 'fake-ef-1003'")" = true ] \
    && check "second efaktura job: the eight saved skipped, only the 'none' one tried again" ok || check "second efaktura job (job: $j)" no
# Filing by Personal Dashboard (PHP bank.php, run here on the host against the same data
# dir): each invoice's folder named "NOT-PAID - <due> - <amount> kr - <sender>". The
# bank's list is its unpaid list: an invoice that leaves it is left as it is (only our
# own payment, paidBy "personal-dashboard", makes it paid). A paid one is then renamed and
# moved to the laptop by pull.sh (bin/bank-pull.php list/done, run here likewise).
if command -v php > /dev/null; then
    # collect: "<filed now> <renamed> <attention>" (rules: Fake Strøm AS -> privat, Fake
    # Forsikring AS -> privat, Fake Kredittkort AS -> firma in the category folder kredittkort)
    php_collect() {
        php -r 'class HttpException extends Exception {} require $argv[1]; $b = realpath($argv[2]);
            $r = "| 999999991 | Fake Strøm AS | privat |\n| 999999994 | Fake Forsikring AS | privat |\n| 999999997 | Fake Kredittkort AS | firma | kredittkort |\n";
            $c = bankEfakturaLocked($b, fn() => bankEfakturaCollect($b, bankEfakturaRulesParse($r)));
            echo $c["filed"], " ", $c["renamed"], " ", count($c["attention"]), "\n";' "$BANK/../src/common/bank.php" "$PD_BANK_DATA/invoices" 2>&1
    }
    bank_pull() { PD_BANK_DATA_DIR="$PD_BANK_DATA" php "$BANK/../src/bin/bank-pull.php" "$@" 2>&1; }
    filed="$PD_BANK_DATA/invoices/privat/2026"
    n1='NOT-PAID - 2026-12-20 - 1 234,50 kr - Fake Strøm AS'
    out=$(php_collect)
    [ "$out" = '3 0 0' ] && [ -s "$filed/$n1/faktura.pdf" ] && [ -s "$filed/$n1/metadata.json" ] \
        && check "filed by Personal Dashboard while unpaid: privat/2026/$n1/" ok \
        || check "filed while unpaid (collect '$out', files: $(ls "$filed" 2>&1 | tr '\n' ' '))" no
    m4="$filed/NOT-PAID - 2026-12-15 - 2 400 kr - Fake Forsikring AS"
    [ "$(ls "$m4" 2>/dev/null | tr '\n' '|')" = '01 Faktura side.pdf|02 Forsikringsbevis.pdf|03 Vilkar bil.pdf|04 Prisinformasjon.pdf|metadata.json|' ] && [ ! -e "$inbox/fake-ef-1004" ] \
        && check "multi-document invoice filed as one folder: \"NOT-PAID - 2026-12-15 - 2 400 kr - Fake Forsikring AS/\" with its 4 PDFs + metadata.json" ok \
        || check "multi-document filed (files: $(ls "$filed" 2>&1 | tr '\n' ' ') / $(ls "$m4" 2>&1 | tr '\n' ' '))" no
    [ -s "$PD_BANK_DATA/invoices/kredittkort/firma/2026/NOT-PAID - 2026-12-18 - 3 456 kr - Fake Kredittkort AS/faktura.pdf" ] \
        && check "a rule with Folder files it under the category folder kredittkort/firma/2026/" ok \
        || check "category folder (files: $(cd "$PD_BANK_DATA/invoices" && find . -path '*Kredittkort*' | tr '\n' ' '))" no
    [ "$(ls -A "$PD_BANK_DATA/invoices" | grep '^\.' | tr '\n' ' ')" = '.filing.lock ' ] \
        && check "invoices/: no index or log file (only .filing.lock)" ok || check "invoices/ dot files: $(ls -A "$PD_BANK_DATA/invoices" | grep '^\.' | tr '\n' ' ')" no
    before=$(cat "$filed/$n1/metadata.json")
    code=$(fakebank 'fetch("http://127.0.0.1/test/einvoice-status?id=fake-ef-1001&status=Processed", {method: "POST"}).then(r => console.log(r.status), () => console.log("000"))')
    [ "$code" = 204 ] && check "fake bank: fake-ef-1001 now Processed (gone from its unpaid list)" ok || check "fake bank: set status (got '$code')" no
    EF3=$(submit efaktura)
    j=$(wait_job "$EF3" 120 "['done','failed'].includes(d.state)")
    [ "$(printf '%s' "$j" | q "d.state === 'done' && d.result.found === 8 && d.result.statusUpdated === 0 && !d.result.invoices.some(i => i.eInvoiceId === 'fake-ef-1001')")" = true ] \
        && check "third efaktura job: 8 found (fake-ef-1001 left the unpaid list), nothing updated" ok || check "third efaktura job (job: $j)" no
    [ "$(cat "$filed/$n1/metadata.json")" = "$before" ] && [ "$(php_collect)" = '0 0 0' ] && [ -d "$filed/$n1" ] \
        && check "gone from the unpaid list: left as it is, still NOT-PAID -, not renamed" ok \
        || check "gone from the list left alone (files: $(ls "$filed" | tr '\n' ' '))" no
    [ -z "$(bank_pull list)" ] && check "bank-pull list: nothing paid, nothing to pull" ok || check "bank-pull list empty (got: $(bank_pull list))" no
    # Our own payment (later: the payment flow) sets paidBy: the next listing drops NOT-PAID -.
    q "JSON.stringify({...d, paidBy: 'personal-dashboard'})" < "$filed/$n1/metadata.json" > "$TMP/paid.json" && cat "$TMP/paid.json" > "$filed/$n1/metadata.json"
    p1='2026-12-20 - 1 234,50 kr - Fake Strøm AS'
    out=$(php_collect)
    [ "$out" = '0 1 0' ] && [ ! -e "$filed/$n1" ] && [ "$(ls "$filed/$p1" 2>/dev/null | tr '\n' '|')" = 'faktura.pdf|metadata.json|' ] \
        && check "paid by us: the folder renamed to privat/2026/$p1/" ok || check "renamed when paid (collect '$out', files: $(ls "$filed" | tr '\n' ' '))" no
    [ "$(php_collect)" = '0 0 0' ] && check "listed once more: no rename loop" ok || check "no rename loop" no
    # pull.sh's steps, all local: list, copy the listed folders, done.
    listed=$(bank_pull list)
    laptop="$TMP/laptop"
    mkdir -p "$laptop"
    printf '%s\n' "$listed" | cut -f2- | rsync -a -r --files-from=- "$PD_BANK_DATA/invoices/" "$laptop/"
    [ "$(printf '%s\n' "$listed" | cut -f2-)" = "privat/2026/$p1" ] && [ -z "$(rsync -a -n -i --checksum "$PD_BANK_DATA/invoices/privat/2026/$p1/" "$laptop/privat/2026/$p1/")" ] \
        && check "bank-pull list: only the paid folder; copied whole to the laptop dir" ok || check "bank-pull list/copy (listed: $listed)" no
    done_out=$(printf '%s\n' "$listed" | bank_pull done)
    [ "$done_out" = "$(printf 'deleted\tprivat/2026/%s' "$p1")" ] && [ ! -e "$filed/$p1" ] && [ -d "$m4" ] && [ -s "$laptop/privat/2026/$p1/faktura.pdf" ] \
        && check "bank-pull done: the paid folder deleted on the server (the laptop has it); unpaid ones stay" ok \
        || check "bank-pull done (out: $done_out; files: $(ls "$filed" | tr '\n' ' '))" no
else
    echo "ok - filing and pull steps skipped (no php on this host)"
fi

# --- a second bank: fakebank2 (implementation fakebank, its own Chrome) lists the same eFakturas
# Same fake bank, so the same eInvoice ids: all already saved by fakebank. Nothing is opened
# or saved again; fakebank2's listing goes into each one's metadata (banks.fakebank2).
if login_on fakebank2; then check "fakebank2: login (BankID + password + code)" ok
else check "fakebank2: login (BankID + password + code)" no; fi
m2=$(pay_meta fake-ef-1002)
d2=$(dirname "$m2")
sha0=$(sha256sum "$d2/faktura.pdf" 2>/dev/null | cut -d' ' -f1)
files0=$(ls "$d2" 2>/dev/null | tr '\n' '|')
bank0=$(q 'JSON.stringify((d.banks || {}).fakebank || null)' < "$m2")
v0=$(stat viewHits)
EFB=$(submit_on fakebank2 efaktura)
j=$(wait_job "$EFB" 120 "['done','failed'].includes(d.state)")
counts=$(printf '%s' "$j" | q "(d.events.filter(e => e.type === 'progress' && e.data && e.data.counts).at(-1) || {data: {}}).data.counts || null")
[ "$(printf '%s' "$j" | q "d.state === 'done' && d.result.found > 0 && d.result.saved === 0 && d.result.skipped === d.result.found && d.result.statusUpdated === d.result.found")" = true ] \
    && [ "$(printf '%s' "$counts" | q 'd.toSave === 0 && d.savedBefore === d.found')" = true ] && [[ "$v0" =~ ^[0-9]+$ ]] && [ "$(stat viewHits)" = "$v0" ] \
    && check "fakebank2 efaktura: every id already saved by fakebank -> 0 saved, nothing opened (counts $counts, viewHits $v0)" ok \
    || check "fakebank2 efaktura: every id already saved -> 0 saved, nothing opened (counts $counts, viewHits $v0 -> $(stat viewHits), job: $j)" no
[ "$(pay_meta fake-ef-1002)" = "$m2" ] && [ "$(sha256sum "$d2/faktura.pdf" 2>/dev/null | cut -d' ' -f1)" = "$sha0" ] && [ -n "$sha0" ] \
    && [ "$(ls "$d2" | tr '\n' '|')" = "$files0" ] \
    && [ "$(q "d.connection === 'fakebank' && JSON.stringify(d.banks.fakebank) === JSON.stringify($bank0) && $bank0 !== null && typeof d.banks.fakebank2.seenAt === 'string' && d.banks.fakebank2.amount === 899 && d.banks.fakebank2.kid === '0000000067890'" < "$m2")" = true ] \
    && check "fakebank2 efaktura: banks.fakebank2 written, banks.fakebank kept, documents unchanged (fake-ef-1002)" ok \
    || check "fakebank2 efaktura: banks on fake-ef-1002 (sha $sha0, files $files0 -> $(ls "$d2" | tr '\n' '|'), meta: $(cat "$m2" 2>/dev/null))" no

# --- pay: filed eFakturas paid through the fake bank's signing flow -------------------
# Filed fixtures, as PHP files them: <subject>/<yyyy>/NOT-PAID - <due> - <amount> kr - <sender>/
# pay_fixture ID SUBJECT YEAR AMOUNT-TEXT AMOUNT DUE KID TO-ACCOUNT SENDER
pay_fixture() {
    local dir="$PD_BANK_DATA/invoices/$2/$3/NOT-PAID - $6 - $4 kr - $9"
    mkdir -p "$dir"
    printf '%%PDF-1.4 fake %s\n%%%%EOF\n' "$1" > "$dir/faktura.pdf"
    printf '{"connection":"fakebank","eInvoiceId":"%s","sender":{"name":"%s","orgNo":"999999980"},"amount":%s,"currency":"NOK","dueDate":"%s","kid":"%s","creditAccount":"%s","status":"UNPAID","documentType":"INVOICE","source":{"host":"fakebank.test","kind":"pdf"},"savedAt":"2026-12-01T10:00:00.000Z","subject":"%s","subjectBy":"picked"}\n' \
        "$1" "$9" "$5" "$6" "$7" "$8" "$2" > "$dir/metadata.json"
}
pay_fixture fake-pay-2001 privat 2027 '1 250' 1250 2027-01-15 0000000020011 1234.56.78980 'Fake Vann AS'
pay_fixture fake-pay-2002 firma 2026 '480,50' 480.5 2026-11-20 0000000020026 1234.56.78981 'Fake Renovasjon AS'
pay_fixture fake-pay-2003 privat 2027 '299' 299 2027-01-10 0000000020034 1234.56.78982 'Fake Avis AS'
pay_fixture fake-pay-2004 privat 2027 '549' 549 2027-01-20 0000000020042 1234.56.78983 'Fake Bredbånd AS'
pay_fixture fake-pay-2005 privat 2027 '150' 150 2027-01-05 0000000020059 1234.56.78984 'Fake Parkering AS'
pay_fixture fake-pay-2006 privat 2027 '60 000' 60000 2027-01-25 0000000020067 1234.56.78985 'Fake Bil AS'
pay_fixture fake-pay-2007 privat 2027 '777' 777 2027-01-12 0000000020075 1234.56.78986 'Fake Alarm AS'
pay_fixture fake-pay-2008 privat 2027 '888' 888 2027-01-14 0000000020083 1234.56.78987 'Fake Sikkerhet AS'
pay_fixture fake-pay-2009 privat 2027 '999' 999 2027-01-16 0000000020091 1234.56.78988 'Fake Vakt AS'
TODAY_OSLO=$(TZ=Europe/Oslo date +%F)
sw() { fakebank "fetch('http://127.0.0.1/test/$1', {method: 'POST'}).then(r => console.log(r.status), () => console.log('000'))"; }
has_need() { echo "d.events.some(e => e.type === 'input-needed' && e.kind === '$1') || ['done','failed'].includes(d.state)"; }
need_of() { printf '%s' "$1" | q "(([...d.events].reverse().find(e => e.type === 'input-needed' && e.kind === '$2') || {}).data || {}).token || ''"; }
paid_by() { local f; f=$(pay_meta "$1"); if [ -n "$f" ]; then q 'd.paidBy || "-"' < "$f"; else echo missing; fi; }
last_msg() { printf '%s' "$1" | q "d.events.at(-1).message || ''"; }
input() { status "$(api POST "/jobs/$1/input" "{\"value\":\"$2\"}")"; }
if command -v php > /dev/null; then
    [ "$(php_collect)" = '0 0 0' ] && check "pay fixtures filed where PHP wants them (nothing to move)" ok || check "pay fixtures in place (collect '$(php_collect)')" no
fi

# (1) two invoices: registered, the signing text matches, approved in the app with this
# batch's token, BankID (password), receipt COMPLETED, metadata paid.
PAY=$(submit pay '{"invoices":["fake-pay-2001","fake-pay-2002"]}')
j=$(wait_job "$PAY" 60 "$(has_need approve-payment)")
need="d.events.find(e => e.kind === 'approve-payment').data"
got=$(printf '%s' "$j" | q "JSON.stringify($need.matches) + ' ' + $need.expected.map(e => e.paymentDate).join(',') + ' ' + $need.signing.length + ' ' + $need.sumNok")
[ "$got" = "[true,true] 2027-01-15,$TODAY_OSLO 2 1730.5" ] \
    && check "pay: input-needed approve-payment with the verified lines (matches, payment dates due/today, sum: $got)" ok \
    || { check "pay: approve-payment asked (got '$got', job: $j)" no; }
TOK=$(need_of "$j" approve-payment)
[ "$(stat acceptTicks) $(stat startSignHits) $(stat signedBundles)" = '0 0 0' ] && check "pay: before the approval nothing on the signing page was ticked or started" ok \
    || check "pay: nothing ticked before approval (acceptTicks $(stat acceptTicks), startSignHits $(stat startSignHits))" no
[ "$(input "$PAY" "approve:$TOK")" = 204 ] && check "pay: approve:<token> given (204)" ok || check "pay: approve given" no
j=$(wait_job "$PAY" 60 "$(has_need password)")
[ "$(input "$PAY" "$PASSWORD")" = 204 ] && check "pay: BankID password asked and given during signing" ok || check "pay: BankID password asked (job: $j)" no
j=$(wait_job "$PAY" 60 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q "d.state === 'done' && d.result.paid === 2 && d.result.items.every(i => i.status === 'COMPLETED' && i.paid) && d.events.some(e => e.type === 'bankid-waiting')")" = true ] \
    && check "pay: job done, receipt COMPLETED for both, bankid-waiting on the way" ok || check "pay: job done (job: $j)" no
[ "$(paid_by fake-pay-2001) $(paid_by fake-pay-2002)" = 'personal-dashboard personal-dashboard' ] \
    && [ "$(q 'd.payment.status + " " + d.payment.paymentDate + " " + d.payment.fromAccount + " " + typeof d.paidAt' < "$(pay_meta fake-pay-2002)")" = "COMPLETED $TODAY_OSLO 1234.56.78902 string" ] \
    && check "pay: both metadata.json paidBy personal-dashboard, paidAt, payment {status, paymentDate, fromAccount}" ok \
    || check "pay: metadata paid ($(cat "$(pay_meta fake-pay-2002)" 2>/dev/null))" no
[ "$(stat signedBundles) $(stat startSignHits)" = '1 1' ] && [ "$(stat acceptTicks)" -ge 1 ] 2>/dev/null \
    && check "pay: the fake bank signed one bundle (accept ticked: control for the checks below)" ok \
    || check "pay: one bundle signed (signedBundles $(stat signedBundles), acceptTicks $(stat acceptTicks))" no

# (2) the signing text tampered (the amount): stops before the accept box, nothing signed.
sw 'tamper?field=amount' > /dev/null
a0=$(stat acceptTicks); s0=$(stat startSignHits); c0=$(stat cancelHits)
PAY2=$(submit pay '{"invoices":["fake-pay-2003"]}')
j=$(wait_job "$PAY2" 60 "['done','failed'].includes(d.state)")
msg=$(last_msg "$j")
[ "$(printf '%s' "$j" | q "d.state === 'failed' && !d.events.some(e => e.type === 'input-needed')")" = true ] && [[ "$msg" == *"does not match"*"amount"*"not signed"* ]] \
    && check "pay tampered: failed before any question ($msg)" ok || check "pay tampered: failed (job: $j)" no
[ "$(stat acceptTicks) $(stat startSignHits) $(stat cancelHits)" = "$a0 $s0 $((c0 + 1))" ] && [ "$(paid_by fake-pay-2003)" = - ] \
    && check "pay tampered: accept box never ticked, signing never started, signing page cancelled, not paid" ok \
    || check "pay tampered: nothing ticked (acceptTicks $a0 -> $(stat acceptTicks), startSignHits $s0 -> $(stat startSignHits), cancel $c0 -> $(stat cancelHits))" no
sw 'tamper?field=off' > /dev/null

# (3) the bank's duplicate warning: the job asks; only yes:<token> resends; then paid.
sw 'duplicate?on=1' > /dev/null
PAY3=$(submit pay '{"invoices":["fake-pay-2004"]}')
j=$(wait_job "$PAY3" 60 "$(has_need confirm-duplicate)")
prompt=$(printf '%s' "$j" | q "(d.events.find(e => e.kind === 'confirm-duplicate') || {}).prompt || ''")
[[ "$prompt" == *"Fake Bredbånd AS 549 kr. Personal Dashboard has no record of signing a payment of this invoice"*"Pay anyway?"* ]] && check "pay duplicate: paused with confirm-duplicate ($prompt)" ok || check "pay duplicate: paused (job: $j)" no
[ "$(input "$PAY3" "yes:$(need_of "$j" confirm-duplicate)")" = 204 ] || check "pay duplicate: yes given" no
j=$(wait_job "$PAY3" 60 "$(has_need approve-payment)")
# The answer marked for another question (the password) is refused; the question stays.
[ "$(status "$(api POST "/jobs/$PAY3/input" "{\"value\":\"approve:$(need_of "$j" approve-payment)\",\"kind\":\"password\"}")")" = 409 ] \
    && check "pay: an approval sent as another kind of input -> 409, still waiting" ok || check "pay: input kind check" no
[ "$(status "$(api POST "/jobs/$PAY3/input" "{\"value\":\"approve:$(need_of "$j" approve-payment)\",\"kind\":\"approve-payment\"}")")" = 204 ] || check "pay duplicate: approve with its kind" no
j=$(wait_job "$PAY3" 60 "$(has_need password)")
input "$PAY3" "$PASSWORD" > /dev/null
j=$(wait_job "$PAY3" 60 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q "d.state === 'done' && d.result.paid === 1")" = true ] && [ "$(paid_by fake-pay-2004)" = personal-dashboard ] \
    && check "pay duplicate: owner said yes -> resent, signed, paid" ok || check "pay duplicate: paid after yes (job: $j)" no
sw 'duplicate?on=0' > /dev/null

# (4) a stale approval (the first batch's token) is a no: nothing signed.
s0=$(stat startSignHits)
PAY4=$(submit pay '{"invoices":["fake-pay-2005"]}')
j=$(wait_job "$PAY4" 60 "$(has_need approve-payment)")
input "$PAY4" "approve:$TOK" > /dev/null
j=$(wait_job "$PAY4" 60 "['done','failed'].includes(d.state)")
msg=$(last_msg "$j")
[ "$(printf '%s' "$j" | q 'd.state')" = failed ] && [[ "$msg" == "Not approved: nothing was signed."* ]] && [ "$(stat startSignHits)" = "$s0" ] && [ "$(paid_by fake-pay-2005)" = - ] \
    && check "pay with a stale approval token: aborted, nothing signed ($msg)" ok || check "pay stale token (startSignHits $s0 -> $(stat startSignHits), job: $j)" no

# (5) over the per-payment limit (50 000 kr default): refused before any registration.
c0=$(stat createHits)
PAY5=$(submit pay '{"invoices":["fake-pay-2006"]}')
j=$(wait_job "$PAY5" 60 "['done','failed'].includes(d.state)")
msg=$(last_msg "$j")
[[ "$msg" == "Payment refused: fake-pay-2006: 60 000 kr is over the limit of 50 000 kr per payment." ]] && [ "$(stat createHits)" = "$c0" ] \
    && check "pay over the limit: refused before anything was registered ($msg)" ok || check "pay over the limit (createHits $c0 -> $(stat createHits), msg '$msg')" no

# (6) the bank signs but the way back fails and the receipt cannot be read: the result is
# unknown, the invoice is marked "payment started" and a retry is refused before any
# registration; once the receipt answers, the next job start (an efaktura job) resolves it.
sw 'fail-after-start?on=1' > /dev/null
sw 'fail-receipt?on=error' > /dev/null
PAY6=$(submit pay '{"invoices":["fake-pay-2007"]}')
j=$(wait_job "$PAY6" 60 "$(has_need approve-payment)")
input "$PAY6" "approve:$(need_of "$j" approve-payment)" > /dev/null
j=$(wait_job "$PAY6" 60 "$(has_need password)")
input "$PAY6" "$PASSWORD" > /dev/null
j=$(wait_job "$PAY6" 60 "['done','failed'].includes(d.state)")
msg=$(last_msg "$j")
[[ "$msg" == "Signing did not complete: "*"The receipt could not be read"*"The result of 1 payment is unknown: check the bank's outgoing payments"* ]] \
    && [ "$(q 'd.payment.state' < "$(pay_meta fake-pay-2007)")" = signing ] && [ "$(paid_by fake-pay-2007)" = - ] \
    && check "pay, signed but no answer: failed, result unknown, marked \"payment started\" ($msg)" ok || check "pay unknown result (job: $j)" no
c0=$(stat createHits)
PAY7=$(submit pay '{"invoices":["fake-pay-2007"]}')
j=$(wait_job "$PAY7" 60 "['done','failed'].includes(d.state)")
msg=$(last_msg "$j")
[[ "$msg" == "Payment refused: fake-pay-2007: A payment of this invoice was started "*"its result is unknown: check the bank (outgoing payments) before paying again." ]] && [ "$(stat createHits)" = "$c0" ] \
    && check "pay retry of an unknown result: refused before any registration ($msg)" ok || check "pay retry refused (createHits $c0 -> $(stat createHits), msg '$msg')" no
sw 'fail-receipt?on=0' > /dev/null
# The receipt answers WAITING_FOR_SIGNING: not a final word, so still unknown (locked).
sw 'receipt-status?status=WAITING_FOR_SIGNING' > /dev/null
EFW=$(submit efaktura)
j=$(wait_job "$EFW" 120 "['done','failed'].includes(d.state)")
[ "$(q 'd.payment.state' < "$(pay_meta fake-pay-2007)")" = signing ] && [ "$(paid_by fake-pay-2007)" = - ] \
    && check "receipt WAITING_FOR_SIGNING: the marker stays unknown (not payable)" ok || check "receipt WAITING keeps the marker (meta: $(cat "$(pay_meta fake-pay-2007)"))" no
# That check is recorded (PHP's release waits for one after the job ended).
[ "$(q '(d.payment.receiptCheckedAt || "") > (d.payment.startedAt || "~")' < "$(pay_meta fake-pay-2007)")" = true ] \
    && check "receipt check that left it unknown: receiptCheckedAt on the marker" ok || check "receiptCheckedAt (meta: $(cat "$(pay_meta fake-pay-2007)"))" no
sw 'receipt-status?status=' > /dev/null
EFR=$(submit efaktura)
j=$(wait_job "$EFR" 120 "['done','failed'].includes(d.state)")
[ "$(paid_by fake-pay-2007)" = personal-dashboard ] && [ "$(q 'd.payment.state' < "$(pay_meta fake-pay-2007)")" = completed ] \
    && check "next efaktura job: the receipt read resolves the marker (paid)" ok || check "marker resolved (job: $j, meta: $(cat "$(pay_meta fake-pay-2007)"))" no
# (7) the way back fails but the receipt answers: read at once, paid.
PAY8=$(submit pay '{"invoices":["fake-pay-2008"]}')
j=$(wait_job "$PAY8" 60 "$(has_need approve-payment)")
input "$PAY8" "approve:$(need_of "$j" approve-payment)" > /dev/null
j=$(wait_job "$PAY8" 60 "$(has_need password)")
input "$PAY8" "$PASSWORD" > /dev/null
j=$(wait_job "$PAY8" 60 "['done','failed'].includes(d.state)")
msg=$(last_msg "$j")
[[ "$msg" == "Signing did not complete: The bank did not complete the signing (result error). The bank's receipt: 1 paid, 0 not paid, 0 unknown." ]] && [ "$(paid_by fake-pay-2008)" = personal-dashboard ] \
    && check "pay, sign() failed after the bank signed: the receipt read anyway, marked paid" ok || check "pay sign failed, receipt read (msg '$msg')" no
# (8) the way back fails and the receipt says REJECTED (a final rejection): not paid, payable again.
sw 'receipt-status?status=REJECTED' > /dev/null
PAY9=$(submit pay '{"invoices":["fake-pay-2009"]}')
j=$(wait_job "$PAY9" 60 "$(has_need approve-payment)")
input "$PAY9" "approve:$(need_of "$j" approve-payment)" > /dev/null
j=$(wait_job "$PAY9" 60 "$(has_need password)")
input "$PAY9" "$PASSWORD" > /dev/null
j=$(wait_job "$PAY9" 60 "['done','failed'].includes(d.state)")
msg=$(last_msg "$j")
[[ "$msg" == *"The bank's receipt: 0 paid, 1 not paid, 0 unknown." ]] && [ "$(q 'd.payment.state + " " + d.payment.status' < "$(pay_meta fake-pay-2009)")" = 'failed REJECTED' ] && [ "$(paid_by fake-pay-2009)" = - ] \
    && check "pay, receipt REJECTED: marked failed, payable again ($msg)" ok || check "pay receipt REJECTED (msg '$msg')" no
sw 'receipt-status?status=' > /dev/null
sw 'fail-after-start?on=0' > /dev/null

auditf=$(ls "$PD_BANK_DATA"/audit/worker-*.jsonl 2>/dev/null)
for o in batch registered signing-verified approved signing-started signed receipt signing-mismatch cancelled duplicate-confirmed sign-failed receipt-failed marker-resolved; do
    grep -q "\"action\":\"pay\".*\"outcome\":\"$o\"" $auditf && check "audit: pay $o" ok || check "audit: pay $o" no
done
grep -q "$TOK" $auditf && check "audit: no approval token" no || check "audit: no approval token" ok
if command -v php > /dev/null; then
    out=$(php_collect)
    [ "$out" = '0 5 0' ] && [ -f "$PD_BANK_DATA/invoices/privat/2027/2027-01-15 - 1 250 kr - Fake Vann AS/faktura.pdf" ] \
        && [ -d "$PD_BANK_DATA/invoices/firma/2026/2026-11-20 - 480,50 kr - Fake Renovasjon AS" ] \
        && [ -d "$PD_BANK_DATA/invoices/privat/2027/NOT-PAID - 2027-01-10 - 299 kr - Fake Avis AS" ] \
        && check "pay: PHP drops \"NOT-PAID - \" from the five paid folders only" ok \
        || check "pay: PHP rename (collect '$out', $(ls "$PD_BANK_DATA"/invoices/privat/2027 | tr '\n' '|'))" no
fi

# (9) another bank pays: fake-pay-2010 (saved by fakebank) pays from fakebank2's account, the
# owner's choice (metadata payFromAccount). A pay job on fakebank refuses it before the bank
# is touched; the same on fakebank2 pays it.
pay_fixture fake-pay-2010 privat 2027 '321' 321 2027-01-18 0000000020109 1234.56.78979 'Fake Hage AS'
m10=$(pay_meta fake-pay-2010)
q "JSON.stringify({...d, payFromAccount: {connection: 'fakebank2', number: '1234.56.78903'}})" < "$m10" > "$TMP/p10.json" && cat "$TMP/p10.json" > "$m10"
regs0="$(stat createHits) $(stat bundleHits)"
PAYA=$(submit pay '{"invoices":["fake-pay-2010"]}')
j=$(wait_job "$PAYA" 60 "['done','failed'].includes(d.state)")
msg=$(last_msg "$j")
[ "$(printf '%s' "$j" | q 'd.state')" = failed ] && [[ "$msg" == *"fake-pay-2010: pays from fakebank2, not fakebank"* ]] \
    && [ "$(stat createHits) $(stat bundleHits)" = "$regs0" ] && [ "$(paid_by fake-pay-2010)" = - ] \
    && check "pay from another bank's account on fakebank: refused before any registration ($msg)" ok \
    || check "pay on fakebank refused (registrations $regs0 -> $(stat createHits) $(stat bundleHits), job: $j)" no
PAYB=$(submit_on fakebank2 pay '{"invoices":["fake-pay-2010"]}')
j=$(wait_job "$PAYB" 60 "$(has_need approve-payment)")
input "$PAYB" "approve:$(need_of "$j" approve-payment)" > /dev/null
j=$(wait_job "$PAYB" 60 "$(has_need password)")
input "$PAYB" "$PASSWORD" > /dev/null
j=$(wait_job "$PAYB" 60 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q "d.state === 'done' && d.result.paid === 1")" = true ] \
    && [ "$(q 'd.paidBy + " " + d.payment.connection + " " + d.payment.fromAccount + " " + d.payment.state + " " + d.connection' < "$(pay_meta fake-pay-2010)")" = 'personal-dashboard fakebank2 1234.56.78903 completed fakebank' ] \
    && check "pay on fakebank2: approved, paid; payment.connection fakebank2, fromAccount 1234.56.78903, paidBy personal-dashboard" ok \
    || check "pay on fakebank2 (job: $j, meta: $(cat "$(pay_meta fake-pay-2010)" 2>/dev/null))" no

# --- manual invoices: the payManual job through the fake bank's manual flow -------------
# Filed as PHP's form files them (kind manual, no connection, faktura.jpg|pdf):
# manual_fixture ID SUBJECT AMOUNT-TEXT AMOUNT DUE KID|- MESSAGE|- TO-ACCOUNT SENDER
manual_fixture() {
    local dir="$PD_BANK_DATA/invoices/$2/${5:0:4}/NOT-PAID - $5 - $3 kr - $9" kid msg
    mkdir -p "$dir"
    printf '\xff\xd8\xff\xe0fake picture %s\n' "$1" > "$dir/faktura.jpg"
    [ "$6" = - ] && kid=null || kid="\"$6\""
    [ "$7" = - ] && msg=null || msg="\"$7\""
    printf '{"kind":"manual","eInvoiceId":"%s","sender":{"name":"%s","orgNo":null},"amount":%s,"currency":"NOK","dueDate":"%s","kid":%s,"message":%s,"creditAccount":"%s","subject":"%s","subjectBy":"picked","createdAt":"2026-12-09T10:00:00Z","createdByDevice":"Fake phone (eeeeeeee)"}\n' \
        "$1" "$9" "$4" "$5" "$kid" "$msg" "$8" "$2" > "$dir/metadata.json"
}
# Valid check digits (mod 11 accounts; KID mod 10), made up.
manual_fixture m-aaaaaaaaaaaa privat '1 100' 1100 2027-01-22 0000000012344 - 12345678997 'Fake Rørlegger AS'
manual_fixture m-bbbbbbbbbbbb privat '450' 450 2027-01-23 - 'Faktura 4711' 12345678989 'Fake Snekker AS'
manual_fixture m-cccccccccccc privat '75' 75 2027-01-24 - 'Faktura 4712' 12345678970 'Fake Maler AS'
if command -v php > /dev/null; then
    # (1 renamed: fake-pay-2010, paid on fakebank2 above; the manual fixtures stay.)
    out=$(php_collect)
    [ "$out" = '0 1 0' ] && [ -f "$PD_BANK_DATA/invoices/privat/2027/NOT-PAID - 2027-01-22 - 1 100 kr - Fake Rørlegger AS/metadata.json" ] \
        && check "manual fixtures filed where PHP wants them (nothing moved)" ok || check "manual fixtures in place (collect '$out')" no
fi
# pay and payManual never mix: each refuses the other kind before the bank is touched.
regs0="$(stat createHits) $(stat bundleHits)"
PAYM0=$(submit pay '{"invoices":["m-aaaaaaaaaaaa"]}')
j=$(wait_job "$PAYM0" 60 "['done','failed'].includes(d.state)")
msg0=$(last_msg "$j")
PAYM1=$(submit payManual '{"invoices":["m-aaaaaaaaaaaa","fake-pay-2003"]}')
j=$(wait_job "$PAYM1" 60 "['done','failed'].includes(d.state)")
msg1=$(last_msg "$j")
[[ "$msg0" == *"m-aaaaaaaaaaaa: a manual invoice: pay it as a manual payment"* ]] && [[ "$msg1" == *"fake-pay-2003: not a manual invoice"* ]] \
    && [ "$(stat createHits) $(stat bundleHits)" = "$regs0" ] \
    && check "pay refuses a manual invoice, payManual an eFaktura: before any registration" ok \
    || check "kinds never mix (msgs '$msg0' / '$msg1', registrations $regs0 -> $(stat createHits) $(stat bundleHits))" no
# A KID and a message payment in one bundle: the signing text (KID / Melding) matches,
# approved with this batch's token, BankID, receipt COMPLETED (matched by KID / message), paid.
b0=$(stat signedBundles)
PAYM=$(submit payManual '{"invoices":["m-aaaaaaaaaaaa","m-bbbbbbbbbbbb"]}')
j=$(wait_job "$PAYM" 60 "$(has_need approve-payment)")
[ "$(printf '%s' "$j" | q "(() => { const n = [...d.events].reverse().find(e => e.kind === 'approve-payment'); return n.data.matches.join() === 'true,true' && n.data.signing.some(l => l.message === 'Faktura 4711') && /Melding: Faktura 4711/.test(n.data.text); })()")" = true ] \
    && check "payManual: approve-payment with both lines matched (KID, Melding)" ok || check "payManual: approval asked (job: $j)" no
input "$PAYM" "approve:$(need_of "$j" approve-payment)" > /dev/null
j=$(wait_job "$PAYM" 60 "$(has_need password)")
input "$PAYM" "$PASSWORD" > /dev/null
j=$(wait_job "$PAYM" 60 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q "d.state === 'done' && d.result.paid === 2")" = true ] && [ "$(stat signedBundles)" = "$((b0 + 1))" ] \
    && [ "$(paid_by m-aaaaaaaaaaaa) $(paid_by m-bbbbbbbbbbbb)" = 'personal-dashboard personal-dashboard' ] \
    && [ "$(q 'd.payment.state + " " + d.payment.message + " " + d.payment.kid + " " + d.payment.connection' < "$(pay_meta m-bbbbbbbbbbbb)")" = 'completed Faktura 4711 null fakebank' ] \
    && check "payManual: signed, receipt COMPLETED, both paid; the marker keeps the message" ok \
    || check "payManual paid (job: $j, meta: $(cat "$(pay_meta m-bbbbbbbbbbbb)" 2>/dev/null))" no
# The bank shows another message than typed: stopped before anything is ticked.
sw 'tamper?field=kid' > /dev/null
a0=$(stat acceptTicks)
PAYT=$(submit payManual '{"invoices":["m-cccccccccccc"]}')
j=$(wait_job "$PAYT" 60 "['done','failed'].includes(d.state)")
msg=$(last_msg "$j")
sw 'tamper?field=off' > /dev/null
[[ "$msg" == *"message differs"*"stopped before signing"* ]] && [ "$(stat acceptTicks)" = "$a0" ] && [ "$(paid_by m-cccccccccccc)" = - ] \
    && check "payManual tampered message: stopped before signing, nothing ticked ($msg)" ok || check "payManual tampered (msg '$msg')" no
grep -q '"action":"pay".*"outcome":"batch".*"kind":"manual"' "$PD_BANK_DATA"/audit/worker-*.jsonl && check "audit: pay batch kind manual" ok || check "audit: pay batch kind manual" no
if command -v php > /dev/null; then
    out=$(php_collect)
    [ "$out" = '0 2 0' ] && [ -f "$PD_BANK_DATA/invoices/privat/2027/2027-01-22 - 1 100 kr - Fake Rørlegger AS/faktura.jpg" ] \
        && [ -d "$PD_BANK_DATA/invoices/privat/2027/NOT-PAID - 2027-01-24 - 75 kr - Fake Maler AS" ] \
        && check "payManual: PHP drops \"NOT-PAID - \" from the two paid manual invoices only" ok \
        || check "payManual: PHP rename (collect '$out', $(ls "$PD_BANK_DATA"/invoices/privat/2027 | tr '\n' '|'))" no
fi

# --- payments started over MCP (params origin "mcp": PHP's bank_manual_pay / bank_efaktura_pay) ---
# No approve-payment question in the app: the bank's BankID is the
# approval. A manual one only on a connection that signs each payment with its own BankID
# showing it (feature bankIdPerPayment): fakebank2 here (PD_BANK_FAKEBANK_BANKID_EACH, test
# only), not fakebank. Every other rule stays (exact compare, markers, receipt).
features2=$(body "$(api GET /connections)" | q "d.find(c => c.id === 'fakebank2').features.join(',')")
[ "$features2" = bankIdPerPayment,eFaktura,keepalive,manualPayments,manualPaymentsMessage,payments,transactions ] \
    && check "fakebank2 (test mode): feature bankIdPerPayment; fakebank: not" ok || check "fakebank2 features ($features2)" no
# pay_from_2 ID: the owner's choice of fakebank2's account (as the app's pay-from does).
pay_from_2() { local m; m=$(pay_meta "$1"); q "JSON.stringify({...d, payFromAccount: {connection: 'fakebank2', number: '1234.56.78903'}})" < "$m" > "$TMP/pf.json" && cat "$TMP/pf.json" > "$m"; }
MCP_DOC=$(printf '\xff\xd8\xff\xe0fake mcp picture\n' | base64 -w0)
MCP_IN='{"sender":{"name":"Fake Elektriker AS"},"creditAccount":"1234.56.78997","kid":"0000000012344","amount":"1 250","dueDate":"2027-01-25","subject":"privat","document":{"filename":"faktura.jpg","contentType":"image/jpeg","base64":"'"$MCP_DOC"'"}}'
if command -v php > /dev/null; then
    # Entered through the MCP tool's input path (bankManualToolInput + bankManualCreate, as
    # bank_manual_invoice_create does), on the host against the same data dir.
    MCPID=$(php -r 'class HttpException extends Exception { public $details; public function __construct($m, $c, $d = null) { parent::__construct($m, $c); $this->details = $d; } }
        require $argv[1];
        $r = bankManualToolInput(json_decode($argv[3]), true);
        $tmp = bankManualTempDoc($r["doc"]);
        $res = bankManualCreate($argv[2], $r["fields"], $tmp, $r["docType"], "Fake connector (cccccccc)", array(), $r["allowDuplicate"]);
        unlink($tmp);
        echo $res["item"]["meta"]["eInvoiceId"] ?? "duplicate", "\n";' "$BANK/../src/common/bank.php" "$PD_BANK_DATA/invoices" "$MCP_IN" 2>&1)
    [[ "$MCPID" =~ ^m-[a-z2-7]{12}$ ]] && [ -f "$PD_BANK_DATA/invoices/privat/2027/NOT-PAID - 2027-01-25 - 1 250 kr - Fake Elektriker AS/faktura.jpg" ] \
        && check "MCP input path: manual invoice $MCPID filed with its JPEG" ok || check "MCP input path (got '$MCPID')" no
else
    MCPID=m-eeeeeeeeeeee
    manual_fixture "$MCPID" privat '1 250' 1250 2027-01-25 0000000012344 - 12345678997 'Fake Elektriker AS'
    echo "ok - MCP input path skipped (no php on this host): a fixture instead"
fi
# (1) fakebank has no bankIdPerPayment: refused before anything is registered.
regs0="$(stat createHits) $(stat bundleHits)"
PM0=$(submit payManual "{\"invoices\":[\"$MCPID\"],\"origin\":\"mcp\"}")
j=$(wait_job "$PM0" 60 "['done','failed'].includes(d.state)")
msg=$(last_msg "$j")
[[ "$msg" == *"does not sign each payment with its own BankID showing it"* ]] && [ "$(stat createHits) $(stat bundleHits)" = "$regs0" ] \
    && [ "$(printf '%s' "$j" | q "d.events.filter(e => e.type === 'input-needed').length")" = 0 ] \
    && check "payManual origin mcp on fakebank (no bankIdPerPayment): refused before any registration" ok || check "payManual mcp on fakebank refused (msg '$msg')" no
# (2) on fakebank2: no question in the app; one fake BankID (code word shown), checked against
# the payment before it starts; paid.
pay_from_2 "$MCPID"
s0=$(stat signedBundles)
PM1=$(submit_on fakebank2 payManual "{\"invoices\":[\"$MCPID\"],\"origin\":\"mcp\"}")
j=$(wait_job "$PM1" 90 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q "d.state === 'done' && d.result.paid === 1 && d.events.filter(e => e.type === 'input-needed').length === 0 && d.events.some(e => e.type === 'bankid-waiting' && e.referenceWord === '$REFERENCE') && d.events.some(e => e.type === 'progress' && /no approval in the app/.test(e.message || ''))")" = true ] \
    && [ "$(stat signedBundles)" = "$((s0 + 1))" ] && [ "$(paid_by "$MCPID")" = personal-dashboard ] \
    && [ "$(q 'd.payment.state + " " + d.payment.connection + " " + d.payment.fromAccount' < "$(pay_meta "$MCPID")")" = 'completed fakebank2 1234.56.78903' ] \
    && check "payManual origin mcp on fakebank2: no app approval, BankID per payment (code word), paid" ok \
    || check "payManual mcp on fakebank2 (job: $j, meta: $(cat "$(pay_meta "$MCPID")" 2>/dev/null))" no
grep -q "\"jobId\":\"$PM1\".*\"outcome\":\"approved\".*\"approvedBy\":\"bankid (mcp)\"" "$PD_BANK_DATA"/audit/worker-*.jsonl \
    && check "audit: approved by bankid (mcp)" ok || check "audit: approved by bankid (mcp)" no
# (3) what BankID would show differs from the payment: stopped before BankID, nothing ticked,
# payable again.
manual_fixture m-ffffffffffff privat '85' 85 2027-01-26 - 'Faktura 4713' 12345678989 'Fake Murer AS'
pay_from_2 m-ffffffffffff
sw 'tamper?field=bankid' > /dev/null
a0=$(stat acceptTicks)
PM2=$(submit_on fakebank2 payManual '{"invoices":["m-ffffffffffff"],"origin":"mcp"}')
j=$(wait_job "$PM2" 90 "['done','failed'].includes(d.state)")
msg=$(last_msg "$j")
sw 'tamper?field=off' > /dev/null
[[ "$msg" == *"BankID would show another amount"* ]] && [ "$(stat acceptTicks)" = "$a0" ] && [ "$(paid_by m-ffffffffffff)" = - ] \
    && [ "$(q 'd.payment.state + " " + d.payment.status' < "$(pay_meta m-ffffffffffff)")" = 'failed NOT_SIGNED' ] \
    && check "payManual mcp: BankID text differs -> stopped before BankID, nothing ticked, payable again ($msg)" ok || check "payManual mcp BankID text (msg '$msg')" no
# (4) over the MCP cap (maxMcpPaymentNok, default 10 000): refused before anything is registered.
manual_fixture m-gggggggggggg privat '12 000' 12000 2027-01-27 0000000012344 - 12345678997 'Fake Byggmester AS'
pay_from_2 m-gggggggggggg
regs0="$(stat createHits) $(stat bundleHits)"
PM3=$(submit_on fakebank2 payManual '{"invoices":["m-gggggggggggg"],"origin":"mcp"}')
j=$(wait_job "$PM3" 60 "['done','failed'].includes(d.state)")
msg=$(last_msg "$j")
[[ "$msg" == "Payment refused: "*"10 000"* ]] && [ "$(stat createHits) $(stat bundleHits)" = "$regs0" ] && [ "$(paid_by m-gggggggggggg)" = - ] \
    && check "payManual mcp over the 10 000 kr MCP cap: refused before any registration" ok || check "payManual mcp over the cap (msg '$msg')" no
# (5) an eFaktura over MCP on fakebank (feature payments; no bankIdPerPayment needed): no
# approve-payment question; the BankID password is still asked (typed in the app); paid.
pay_fixture fake-pay-2011 privat 2027 '210' 210 2027-01-19 0000000020109 1234.56.78979 'Fake Vaktmester AS'
PE=$(submit pay '{"invoices":["fake-pay-2011"],"origin":"mcp"}')
j=$(wait_job "$PE" 60 "$(has_need password)")
[ "$(printf '%s' "$j" | q "d.events.filter(e => e.type === 'input-needed').map(e => e.kind).join()")" = password ] \
    && check "pay origin mcp: no approve-payment question, only the bank's BankID password" ok || check "pay mcp: questions (job: $j)" no
input "$PE" "$PASSWORD" > /dev/null
j=$(wait_job "$PE" 60 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q "d.state === 'done' && d.result.paid === 1")" = true ] && [ "$(paid_by fake-pay-2011)" = personal-dashboard ] \
    && check "pay origin mcp: signed, receipt COMPLETED, paid" ok || check "pay mcp paid (job: $j)" no
# The app's own payManual on fakebank2 (no origin) still asks for approval first.
manual_fixture m-hhhhhhhhhhhh privat '64' 64 2027-01-28 0000000012344 - 12345678997 'Fake Taktekker AS'
pay_from_2 m-hhhhhhhhhhhh
PA=$(submit_on fakebank2 payManual '{"invoices":["m-hhhhhhhhhhhh"]}')
j=$(wait_job "$PA" 60 "$(has_need approve-payment)")
input "$PA" "no" > /dev/null
j=$(wait_job "$PA" 60 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q "d.state === 'failed' && d.events.some(e => e.kind === 'approve-payment') && !d.events.some(e => e.type === 'bankid-waiting')")" = true ] && [ "$(paid_by m-hhhhhhhhhhhh)" = - ] \
    && check "payManual without origin on fakebank2: the app's approval asked; declined, nothing signed" ok || check "payManual app on fakebank2 (job: $j)" no
if command -v php > /dev/null; then
    out=$(php_collect)
    [ "$(printf '%s' "$out" | cut -d' ' -f2)" = 2 ] && [ -d "$PD_BANK_DATA/invoices/privat/2027/2027-01-25 - 1 250 kr - Fake Elektriker AS" ] \
        && check "MCP payments: PHP drops \"NOT-PAID - \" from the two paid" ok || check "MCP payments: PHP rename (collect '$out')" no
fi

# --- sync (Fetch all): every configured account, missing periods + last 30 days
SY=$(submit sync)
j=$(wait_job "$SY" 120 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q "d.state === 'done' && d.result.accounts.map(a => a.account).join(',') === '1234.56.78901,1234.56.78902,1234.56.78904' && d.result.accounts.every(a => !a.error && a.periods > 0 && a.fetched === a.periods)")" = true ] \
    && check "sync job: every listed account fetched, the unconfigured 1234.56.78904 too, not the ignored one ($(printf '%s' "$j" | q "d.events.filter(e => e.type === 'progress').length") progress events)" ok || check "sync job (job: $j)" no
[ "$(printf '%s' "$j" | q "d.result.efaktura && d.result.efaktura.found - d.result.efaktura.skipped === 1 && d.result.efaktura.saved === 1")" = true ] \
    && check "sync job: the eFaktura step ran after the transactions ($(printf '%s' "$j" | q 'JSON.stringify({...d.result.efaktura, invoices: undefined})'))" ok \
    || check "sync job: eFaktura step (result: $(printf '%s' "$j" | q 'd.result && d.result.efaktura'))" no
# History comes in calendar-year chunks: the oldest is 2000.
srel="transactions/fakebank/1234.56.78902/2000-01-01_2000-12-31.json"
[ -s "$PD_BANK_DATA/$srel" ] && check "sync fetched history back to 2000 for the never-fetched account: $srel" ok || check "sync wrote $srel" no

# --- traffic and audit ----------------------------------------------------
sleep 1
traffic=$(cat "$PD_BANK_DATA"/traffic/worker-fakebank-*.jsonl 2>/dev/null)
grep -q 'fakebank.test/api/transactions' <<< "$traffic" && check "worker traffic log has fakebank.test/api/transactions" ok \
    || check "worker traffic log has fakebank.test/api/transactions" no
# The pages load /track.js; the implementation blocks it in the page.
if echo "$traffic" | grep '/track.js' | grep -qv 'ERR_BLOCKED_BY_CLIENT'; then
    check "worker traffic log: no request for /track.js left the page" no
else
    check "worker traffic log: no request for /track.js left the page ($(echo "$traffic" | grep -c '/track.js') blocked)" ok
fi
hits=$(stat trackHits)
[ "$hits" = 0 ] && check "fake bank saw no /track.js request" ok || check "fake bank saw no /track.js request (got '$hits')" no
grep -q '"host":"fakebank.test".*"allowed":true' "$PD_BANK_DATA"/traffic/proxy-*.jsonl 2>/dev/null \
    && check "proxy log: fakebank.test allowed" ok || check "proxy log: fakebank.test allowed" no
auditf=$(ls "$PD_BANK_DATA"/audit/worker-*.jsonl 2>/dev/null)
# Never let grep read stdin: no audit file is a failure of its own.
[ -n "$auditf" ] && check "worker audit file exists" ok || { check "worker audit file exists" no; exit 1; }
grep -q "\"action\":\"bankid-waiting\".*\"referenceWord\":\"$REFERENCE\"" $auditf && check "audit: bankid-waiting with the reference word" ok \
    || check "audit: bankid-waiting with the reference word" no
grep -q '"action":"login".*"outcome":"done"' $auditf && check "audit: login done" ok || check "audit: login done" no
grep -q '"action":"input".*"outcome":"given".*input given (password)' $auditf && check "audit: input given (password)" ok || check "audit: input given (password)" no
grep -q '"action":"input".*"outcome":"given".*input given (text)' $auditf && check "audit: input given (text)" ok || check "audit: input given (text)" no
grep -qs 'fakebank.test/api/transactions' "$PD_BANK_DATA"/debug/worker-fakebank-*.jsonl && check "debug on: debug/ has request lines (fakebank.test/api/transactions)" ok \
    || check "debug on: debug/ has request lines" no
grep -q '"action":"transactions".*"outcome":"done"' $auditf && check "audit: transactions done" ok || check "audit: transactions done" no

# --- keepalive: 150 s without user activity, past the 120 s idle limit -------
ext0=$(stat extendHits)
echo "# waiting 150 s (keepalive every 60 s in this config, ticks every 30 s)"
sleep 150
ST=$(submit status)
j=$(wait_job "$ST" 60 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q "d.state === 'done' && d.result.loggedIn")" = true ] && check "after 150 s idle: still logged in (status job)" ok \
    || check "after 150 s idle: still logged in (job: $j)" no
ext=$(stat extendHits)
[ -n "$ext0" ] && [ "$ext0" != '?' ] && [ "$ext" -gt "$ext0" ] 2>/dev/null && check "fake bank saw /api/session/extend ($ext0 -> $ext)" ok \
    || check "fake bank saw /api/session/extend (got '$ext0' -> '$ext')" no
conn=$(body "$(api GET /connections)")
[ "$(printf '%s' "$conn" | q "typeof d[0].lastKeepalive === 'string' && typeof d[0].deadline === 'string'")" = true ] \
    && check "/connections: lastKeepalive $(printf '%s' "$conn" | q 'd[0].lastKeepalive'), deadline $(printf '%s' "$conn" | q 'd[0].deadline')" ok \
    || check "/connections: lastKeepalive and deadline set (got $conn)" no
grep -q '"action":"keepalive".*"outcome":"done"' $auditf && check "audit: keepalive done" ok || check "audit: keepalive done" no

# --- worker restart: the session is re-tracked by itself, same deadline ----
dl0=$(printf '%s' "$conn" | q 'd[0].deadline')
compose restart bank-worker > /dev/null 2>&1
st=""
for _ in $(seq 30); do st=$(conn_state) && [ -n "$st" ] && break; sleep 1; done
# unknown until the re-track status check has run (it may already have).
case "$st" in unknown|logged-in) check "after restart: /connections answers (state $st)" ok ;;
    *) check "after restart: state unknown or logged-in (got '$st')" no ;; esac
wait_features && check "after restart: reconnected to Chrome" ok || check "after restart: reconnected to Chrome (features '$features')" no
dl=""
for _ in $(seq 30); do
    conn=$(body "$(api GET /connections)")
    [ "$(printf '%s' "$conn" | q "d[0].state")" = logged-in ] && dl=$(printf '%s' "$conn" | q 'd[0].deadline') && [ "$dl" != null ] && break
    sleep 1
done
[ -n "$dl" ] && [ "$dl" = "$dl0" ] && check "after restart: re-tracked without a user job, same deadline ($dl)" ok \
    || check "after restart: re-tracked with the same deadline (before '$dl0', now '$dl', $conn)" no
grep -q '"action":"session".*"outcome":"session-resumed"' $auditf && check "audit: session-resumed" ok || check "audit: session-resumed" no
ST=$(submit status)
j=$(wait_job "$ST" 60 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q 'd.state')" = done ] && [ "$(conn_state)" = logged-in ] && check "after a status job: logged-in" ok \
    || check "after a status job: logged-in (state '$(conn_state)', job: $j)" no

# --- sign out of all banks: logout, cookies and storage cleared --------------
d=$(cookie_domains)
case ",${d#ok }," in *,fakebank.test,*) check "control: profile has a fakebank.test cookie before sign-out ($d)" ok ;;
    *) check "control: profile has a fakebank.test cookie before sign-out (got '$d')" no ;; esac
st=$(site_storage)
case "$st" in "ok fake-pref "*) check "control: fakebank.test localStorage set before sign-out ($st)" ok ;;
    *) check "control: fakebank.test localStorage set before sign-out (got '$st')" no ;; esac
t0=$(date +%s)
out=$(api POST /signout-all)
echo "# signout-all took $(($(date +%s) - t0)) s"
[ "$out" = '200 [{"connection":"fakebank","logout":"ok","cleared":true,"loggedIn":false},{"connection":"fakebank2","logout":"ok","cleared":true,"loggedIn":false}]' ] \
    && check "POST /signout-all -> fakebank and fakebank2 each {logout: ok, cleared: true, loggedIn: false}" ok \
    || check "POST /signout-all (got '$out')" no
d=$(cookie_domains)
case "$d" in
    ok*) case ",${d#ok }," in *fakebank.test*) check "no fakebank.test cookies after sign-out (got '$d')" no ;;
         *) check "no fakebank.test cookies in the profile after sign-out (CDP Network.getAllCookies: '${d#ok }')" ok ;; esac ;;
    *) check "CDP Network.getAllCookies after sign-out (got '$d')" no ;;
esac
st=$(site_storage)
[ "$st" = "ok null pages=1" ] && check "after sign-out: fakebank.test localStorage empty, one page left ($st)" ok \
    || check "after sign-out: fakebank.test localStorage empty, one page left (got '$st')" no
[ "$(conn_state)" = logged-out ] && check "/connections: logged-out after sign-out" ok || check "/connections: logged-out after sign-out (got '$(conn_state)')" no
ST=$(submit status)
j=$(wait_job "$ST" 60 "['done','failed'].includes(d.state)")
[ "$(printf '%s' "$j" | q "d.state === 'done' && d.result.loggedIn")" = false ] && check "a status job after sign-out runs (on the fresh page): logged out" ok \
    || check "a status job after sign-out (job: $j)" no
for o in logout-ok cleared fresh-page checked; do
    grep -q "\"action\":\"signout-all\".*\"outcome\":\"$o\"" $auditf && check "audit: signout-all $o" ok || check "audit: signout-all $o" no
done

# --- the typed password is written nowhere ----------------------------------
# Positive control: the same grep does find what was written (the reference word).
grep -rlq -- "$REFERENCE" "$PD_BANK_DATA" 2>/dev/null && check "grep control: '$REFERENCE' found in the bank data dir" ok \
    || check "grep control: '$REFERENCE' found in the bank data dir" no
[ -n "$(ls "$PD_BANK_DATA"/debug/ 2>/dev/null)" ] && check "grep control: debug/ is not empty" ok || check "grep control: debug/ is not empty" no
# -a: the Chrome profile holds binary files (Login Data, Web Data, ...).
for typed in "$PASSWORD" "$CODE"; do
    found=$(grep -rla -- "$typed" "$PD_BANK_DATA" "$PD_BANK_PROFILES" 2>/dev/null)
    [ -z "$found" ] && check "'$typed' not in the bank data dir (traffic, debug, jobs, audit, ...) or the Chrome profile" ok \
        || check "'$typed' found in: $found" no
    for svc in bank-chrome bank-proxy bank-worker fakebank; do
        id=$(cid "$svc")
        [ -n "$id" ] || { check "container id of $svc (for its docker logs)" no; continue; }
        if docker logs "$id" 2>&1 | grep -q -- "$typed"; then check "'$typed' in docker logs of $svc" no
        else check "'$typed' not in docker logs of $svc" ok; fi
    done
done

[ "$fail" -eq 0 ] && echo "All bank e2e tests OK."
exit $fail
