#!/usr/bin/env bash
#
# Test of `dev-up.sh --bank <name>` against the fake bank (made-up data). A
# throwaway local/ dir (PD_BANK_LOCAL) holds a fakebank connection file; an
# explore file there is refused. The stack comes up without the explore
# override, debug on, the fnr file written; a login job records traffic
# (fnr and cookie values redacted, request body kept) and --down keeps it (PD_BANK_RECORDINGS, also throwaway). Uses dev-up's
# project and .dev/, so it refuses while a dev stack is up.
# Slow and needs Docker: check.sh runs it only with PD_BANK_TESTS=1.
set -uo pipefail
BANK="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEV="$BANK/.dev"
FNR=01010112345
ID=banktest
export PD_DEV_PORT=18182

if [ -e "$DEV" ] || [ -n "$(docker ps -aq -f label=com.docker.compose.project=pd-bank)" ]; then
    echo "A dev stack (or pd-bank project) exists: take it down first ($BANK/dev-up.sh --down)." >&2
    exit 1
fi
TMP="$(mktemp -d)"
export PD_BANK_RECORDINGS="$TMP/recordings" PD_BANK_LOCAL="$TMP/local"
cleanup() {
    "$BANK/dev-up.sh" --down > /dev/null 2>&1
    rm -rf "$TMP"
}
trap cleanup EXIT

fail=0
check() { if [ "$2" = ok ]; then echo "ok - $1"; else echo "FAIL - $1"; fail=1; fi; }
svc() { docker ps -q -f label=com.docker.compose.project=pd-bank -f "label=com.docker.compose.service=$1"; }

mkdir -p "$PD_BANK_LOCAL"
cat > "$PD_BANK_LOCAL/$ID.json" <<JSON
{ "id": "$ID", "implementation": "fakebank",
  "accounts": [{ "number": "1234.56.78901", "name": "Fake brukskonto", "subject": "privat" }] }
JSON
cat > "$PD_BANK_LOCAL/exp.json" <<JSON
{ "id": "exp", "implementation": "explore", "startUrl": "http://fakebank.test/", "allowlist": [], "accounts": [] }
JSON

# Refusals: before anything is started.
for name in exp missing; do
    out=$(printf '%s\n' "$FNR" | "$BANK/dev-up.sh" --bank "$name" 2>&1)
    rc=$?
    [ "$rc" != 0 ] && echo "$out" | grep -q 'not a bank connection file' && [ ! -e "$DEV" ] \
        && check "--bank $name is refused, nothing started" ok || check "--bank $name (exit $rc): $out" no
done

out=$(printf '%s\n' "$FNR" | "$BANK/dev-up.sh" --bank "$ID" 2>&1)
rc=$?
[ "$rc" = 0 ] && check "dev-up.sh --bank exits 0" ok || { check "dev-up.sh --bank (exit $rc): $out" no; exit 1; }
echo "$out" | grep -q "Bank:     connection '$ID' (fakebank)" && check "prints the connection" ok || check "prints the connection ($out)" no
echo "$out" | grep -q -- "$FNR" && check "the fnr is not echoed" no || check "the fnr is not echoed" ok

CONFIG="$DEV/data/bank/config.json"
[ "$(jq -c '[.debug, (.connections | length), .connections[0].id, .connections[0].implementation]' "$CONFIG")" = "[true,1,\"$ID\",\"fakebank\"]" ] \
    && check "config: debug on, the one connection from local/" ok || check "config: $(cat "$CONFIG")" no
f="$DEV/secrets/bank/fnr-$ID"
[ "$(stat -c %a "$f" 2>/dev/null)" = 600 ] && [ "$(cat "$f")" = "$FNR" ] \
    && check "fnr file written, mode 600, no newline" ok || check "fnr file written, mode 600" no

WORKER=$(svc bank-worker)
docker exec "$WORKER" env | grep -q '^PD_BANK_EXPLORE=' && check "bank-worker has no PD_BANK_EXPLORE" no || check "bank-worker has no PD_BANK_EXPLORE" ok
logs=""
for _ in $(seq 60); do
    logs=$(docker logs "$WORKER" 2>&1)
    echo "$logs" | grep -q 'allowlist has' && break
    sleep 1
done
echo "$logs" | grep -q 'allowlist has' && check "worker loaded the config" ok || check "worker loaded the config ($logs)" no
echo "$logs" | grep -q 'explore mode' && check "worker: not in explore mode" no || check "worker: not in explore mode" ok

# A login job: the fakebank implementation fills the fnr and waits for BankID.
LOGIN_JS='const s = require("fs").readFileSync("/secrets/worker-secret", "utf8").trim();
fetch("http://bank-worker-ctl:8080/jobs", {method: "POST", headers: {Authorization: "Bearer " + s, "Content-Type": "application/json"},
  body: JSON.stringify({connection: process.argv[1], action: "login", params: {}})}).then(async r => console.log(r.status), () => console.log("000"));'
[ "$(docker exec "$WORKER" node -e "$LOGIN_JS" "$ID" 2>/dev/null)" = 200 ] && check "login job started" ok || check "login job started" no
found=no
for _ in $(seq 30); do
    grep -q 'fakebank.test/bankid' "$DEV"/data/bank/traffic/worker-$ID-*.jsonl 2>/dev/null && { found=ok; break; }
    sleep 1
done
check "traffic recorded up to the BankID wait" $found
[ -n "$(ls "$DEV"/data/bank/debug/ 2>/dev/null)" ] && check "debug/ is not empty" ok || check "debug/ is not empty" no

# Redaction on a non-explore connection: the login form's request body is
# recorded with the fnr replaced; cookie values are hidden; the fnr is
# nowhere in .dev/ but its own secret file and Chrome's profile.
debug=$(cat "$DEV"/data/bank/debug/* 2>/dev/null)
echo "$debug" | jq -e 'select(.requestBody == "fnr=[redacted]")' > /dev/null 2>&1 \
    && check "debug has the login post's request body, fnr redacted" ok || check "debug has the login post's request body, fnr redacted" no
echo "$debug" | jq -r '(.requestHeaders // {}), (.responseHeaders // {}) | to_entries[] | select(.key | ascii_downcase | test("^(set-)?cookie$")) | .value' 2>/dev/null \
    | grep -qv '^<redacted>$' && check "cookie header values redacted" no || check "cookie header values redacted" ok
echo "$debug" | jq -e 'select(.responseHeaders["set-cookie"] == "<redacted>")' > /dev/null 2>&1 \
    && check "grep control: a set-cookie header was recorded" ok || check "grep control: a set-cookie header was recorded" no
found=$(grep -rla --exclude="fnr-$ID" --exclude-dir=profiles -- "$FNR" "$DEV" 2>/dev/null)
[ -z "$found" ] && check "'$FNR' not in .dev/ (data, recordings, jobs, audit)" ok || check "'$FNR' found in: $found" no

out=$("$BANK/dev-up.sh" --down 2>&1)
kept=$(ls -d "$PD_BANK_RECORDINGS"/*/traffic 2>/dev/null | head -1)
[ -n "$kept" ] && [ -n "$(ls -A "$kept")" ] && check "--down keeps the recordings ($out)" ok || check "--down did not keep the recordings: $out" no
[ ! -e "$DEV" ] && check "--down removes .dev/" ok || check "--down left .dev/" no

[ "$fail" -eq 0 ] && echo "All bank dev tests OK."
exit $fail
