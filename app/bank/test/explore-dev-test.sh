#!/usr/bin/env bash
#
# Test of `dev-up.sh --explore`, `--blocked` and `--allow` against the fake
# bank (no real bank, made-up fødselsnummer). Runs the real dev-up.sh, so it
# uses dev-up's project and .dev/ and refuses while a dev stack is up. An
# explore file in a throwaway dir points at http://fakebank.test/ (http only
# with PD_BANK_EXPLORE_ALLOW_HTTP_FOR_TESTS=1, set here and nowhere else).
# A login job opens the start page; a CDP script types the fnr into the
# fake bank's form, which posts it and also carries it in the query string,
# and loads a host that is not allowed. Then: the fnr is nowhere in .dev/
# (except its own secret file) or the docker logs. Tears down with --down.
# Slow and needs Docker: check.sh runs it only with PD_BANK_TESTS=1.
set -uo pipefail
BANK="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEV="$BANK/.dev"
FNR=01010112345
ID=exploretest
BLOCKED=blocked.example.test
export PD_DEV_PORT=18182

if [ -e "$DEV" ] || [ -n "$(docker ps -aq -f label=com.docker.compose.project=pd-bank)" ]; then
    echo "A dev stack (or pd-bank project) exists: take it down first ($BANK/dev-up.sh --down)." >&2
    exit 1
fi
TMP="$(mktemp -d)"
export PD_BANK_RECORDINGS="$TMP/recordings"
cleanup() {
    "$BANK/dev-up.sh" --down > /dev/null 2>&1
    rm -rf "$TMP"
}
trap cleanup EXIT

fail=0
check() { if [ "$2" = ok ]; then echo "ok - $1"; else echo "FAIL - $1"; fail=1; fi; }
svc() { docker ps -q -f label=com.docker.compose.project=pd-bank -f "label=com.docker.compose.service=$1"; }

cat > "$TMP/$ID.json" <<JSON
{ "id": "$ID", "implementation": "explore", "startUrl": "http://fakebank.test/",
  "allowlist": ["fakebank.test"], "accounts": [] }
JSON

out=$(printf '%s\n' "$FNR" | PD_BANK_EXPLORE_ALLOW_HTTP_FOR_TESTS=1 "$BANK/dev-up.sh" --explore "$TMP/$ID.json" 2>&1)
rc=$?
[ "$rc" = 0 ] && check "dev-up.sh --explore exits 0" ok || { check "dev-up.sh --explore (exit $rc): $out" no; exit 1; }
echo "$out" | grep -q 'noVNC:    http://' && check "prints the noVNC URL" ok || check "prints the noVNC URL" no
echo "$out" | grep -q -- '--allow <host>' && check "prints the next commands" ok || check "prints the next commands" no
echo "$out" | grep -q -- "$FNR" && check "the fnr is not echoed" no || check "the fnr is not echoed" ok

CONFIG="$DEV/data/bank/config.json"
[ "$(jq -c '[.debug, (.connections | length), .connections[0].id]' "$CONFIG")" = "[true,1,\"$ID\"]" ] \
    && check "config: debug on, the one explore connection" ok || check "config: $(cat "$CONFIG")" no
f="$DEV/secrets/bank/fnr-$ID"
[ "$(stat -c %a "$f" 2>/dev/null)" = 600 ] && [ "$(cat "$f")" = "$FNR" ] \
    && check "fnr file written, mode 600, no newline" ok || check "fnr file written, mode 600" no

WORKER=$(svc bank-worker)
docker exec "$WORKER" env | grep -q '^PD_BANK_EXPLORE=1$' && check "bank-worker has PD_BANK_EXPLORE=1" ok || check "bank-worker has PD_BANK_EXPLORE=1" no
logs=""
for _ in $(seq 60); do
    logs=$(docker logs "$WORKER" 2>&1)
    echo "$logs" | grep -q 'allowlist has' && break
    sleep 1
done
echo "$logs" | grep -q "$ID: explore mode (no request bodies)$" && check "worker: explore mode, with an fnr to redact" ok \
    || check "worker: explore mode line ($logs)" no

# A login job (what the app's Log in button starts) opens the start page.
LOGIN_JS='const s = require("fs").readFileSync("/secrets/worker-secret", "utf8").trim();
fetch("http://bank-worker-ctl:8080/jobs", {method: "POST", headers: {Authorization: "Bearer " + s, "Content-Type": "application/json"},
  body: JSON.stringify({connection: process.argv[1], action: "login", params: {}})}).then(async r => console.log(r.status), () => console.log("000"));'
[ "$(docker exec "$WORKER" node -e "$LOGIN_JS" "$ID" 2>/dev/null)" = 200 ] && check "login job started" ok || check "login job started" no

# CDP from the worker container (the only one that reaches DevTools), on
# the connection's own page: wait for the start page, type the fnr, post the
# form with the fnr also in its query string, then load a refused host.
CDP_JS='const { chromium } = require("playwright-core");
const [fnr, blocked] = process.argv.slice(1);
(async () => {
  const { address } = await require("dns").promises.lookup("bank-chrome-browser", { family: 4 });
  const b = await chromium.connectOverCDP("http://" + address + ":9300");
  const p = b.contexts()[0].pages()[0];
  for (let i = 0; i < 60 && !p.url().startsWith("http://fakebank.test/login"); i++) await p.waitForTimeout(500);
  const title = await p.title();
  await p.locator("#fnr").pressSequentially(fnr);
  await p.evaluate(() => { const f = document.forms[0]; f.action = "/login?fnr=" + encodeURIComponent(f.fnr.value); });
  await Promise.all([p.waitForURL("**/bankid", { timeout: 20000 }), p.click("button[type=submit]")]);
  await p.evaluate((h) => fetch("http://" + h + "/pixel.gif").catch(() => {}), blocked);
  await p.waitForTimeout(1000);
  console.log("ok " + title);
  await b.close();
})().catch(e => console.log("error " + e.message));'
res=$(docker exec "$WORKER" node -e "$CDP_JS" "$FNR" "$BLOCKED" 2>&1)
[[ "$res" == "ok Logg inn"* ]] && check "the bank Chrome loaded the start page; fnr typed and posted" ok || check "CDP script: $res" no
sleep 2

traffic=$(cat "$DEV"/data/bank/traffic/worker-$ID-*.jsonl 2>/dev/null)
echo "$traffic" | grep -q 'fakebank.test/login?fnr=' && check "grep control: traffic has the form post with its query" ok \
    || check "grep control: traffic has the form post with its query" no
[ -n "$(ls "$DEV"/data/bank/debug/ 2>/dev/null)" ] && check "grep control: debug/ is not empty" ok || check "grep control: debug/ is not empty" no

# --blocked
b=$("$BANK/dev-up.sh" --blocked 2>&1)
echo "$b" | grep -q "	$BLOCKED	" && check "--blocked lists $BLOCKED" ok || check "--blocked lists $BLOCKED ($b)" no

# --allow
# Under a UTF-8 locale (the laptop's): there bash's [a-z] also matches ø, é.
for bad in 1.2.3.4 x:443 localhost '*.no' '*.1.2.3' 'a.b/c' 'bø.no' 'bé.no'; do
    LC_ALL=en_US.UTF-8 "$BANK/dev-up.sh" --allow "$bad" > /dev/null 2>&1 && check "--allow refuses $bad" no || check "--allow refuses $bad" ok
done
[ "$(jq -c '.connections[0].allowlist' "$CONFIG")" = '["fakebank.test"]' ] && check "refused hosts left the config alone" ok \
    || check "refused hosts left the config alone" no
a=$("$BANK/dev-up.sh" --allow ID.Example.test id.example.test 2>&1)
"$BANK/dev-up.sh" --allow id.example.test > /dev/null 2>&1
[ "$(jq -c '.connections[0].allowlist' "$CONFIG")" = '["fakebank.test","id.example.test"]' ] \
    && check "--allow adds id.example.test once, lowercased" ok || check "--allow: $(jq -c . "$CONFIG")" no
echo "$a" | grep -q '^  id.example.test$' && check "--allow prints the allowlist" ok || check "--allow prints the allowlist ($a)" no
WORKER=$(svc bank-worker)
found=no
for _ in $(seq 60); do
    docker exec "$WORKER" cat /run/allowlist/allowlist.txt 2>/dev/null | grep -qx id.example.test && { found=ok; break; }
    sleep 1
done
check "after the worker restart the proxy allowlist has id.example.test" $found

# The fnr: nowhere in .dev/ but its own secret file and the Chrome profile,
# nor in any docker log. Chrome itself keeps visited URLs (HTTP cache,
# session restore), so a URL with the fnr in it stays in the profile until
# --down; that is listed here, not a failure.
found=$(grep -rla --exclude="fnr-$ID" --exclude-dir=profiles -- "$FNR" "$DEV" 2>/dev/null)
[ -z "$found" ] && check "'$FNR' not in .dev/ (data, recordings, jobs, audit)" ok || check "'$FNR' found in: $found" no
inprofile=$(grep -rla -- "$FNR" "$DEV/profiles" 2>/dev/null | sed "s|^$DEV/||" | tr '\n' ' ')
[ -n "$inprofile" ] && echo "note - '$FNR' is in Chrome's own profile files (removed by --down): $inprofile"
for c in $(docker ps -q -f label=com.docker.compose.project=pd-bank) $(docker ps -q -f name=pd-dev-); do
    n=$(docker inspect -f '{{.Name}}' "$c")
    docker logs "$c" 2>&1 | grep -q -- "$FNR" && check "'$FNR' in docker logs of $n" no || check "'$FNR' not in docker logs of $n" ok
done

out=$("$BANK/dev-up.sh" --down 2>&1)
kept=$(ls -d "$PD_BANK_RECORDINGS"/*/traffic 2>/dev/null | head -1)
[ -n "$kept" ] && [ -n "$(ls -A "$kept")" ] && check "--down keeps the recordings ($out)" ok || check "--down did not keep the recordings: $out" no
[ ! -e "$DEV" ] && check "--down removes .dev/" ok || check "--down left .dev/" no

[ "$fail" -eq 0 ] && echo "All explore dev tests OK."
exit $fail
