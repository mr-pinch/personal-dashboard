#!/usr/bin/env bash
#
# HTTP test of the #/devices API (and the page's wiring), without Docker: runs
# src/webroot/index.php with the local `php -S` on throwaway device / unlock /
# bank dirs (PD_DEVICE_DIR, PD_UNLOCK_DIR, PD_BANK_DATA_DIR). PHP=<binary> to use
# another php. Rules themselves: tests/device-admin-test.php.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PHP="${PHP:-php}"
PORT="${DEVICES_TEST_PORT:-18287}"
TMP="$(mktemp -d)"
SERVER=
cleanup() { [ -n "$SERVER" ] && kill "$SERVER" 2>/dev/null; rm -rf "$TMP"; }
trap cleanup EXIT
command -v jq > /dev/null || { echo "FAIL: jq missing"; exit 1; }
mkdir -p "$TMP/devices"

now=$(date +%s)
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%S+00:00; }
mk() { # id name authenticated registeredAt-epoch [extra json]
    printf '{"deviceId": "%s", "deviceName": "%s", "authenticated": "%s", "registeredAt": "%s"%s}\n' "$1" "$2" "$3" "$(iso "$4")" "${5:-}" > "$TMP/devices/device-$1.json"
}
BANK=bbbbbbbb-0000-4000-8000-000000000001
PLAIN=cccccccc-0000-4000-8000-000000000002
OAUTH=dddddddd-0000-4000-8000-000000000003
NEW1=11111111-0000-4000-8000-000000000004
NEW2=22222222-0000-4000-8000-000000000005
OLD=33333333-0000-4000-8000-000000000006
mk $BANK 'bank phone' SUCCESS $now ', "banking": true'
mk $PLAIN laptop SUCCESS $now
mk $OAUTH 'claude.ai connector dddddddd' SUCCESS $now ', "source": "oauth"'
mk $NEW1 'new phone' NOT_YET $((now - 60)) ', "ipAddress": "10.0.0.9", "userAgent": "TestUA"'
mk $NEW2 'new tablet' NOT_YET $((now - 60))
mk $OLD 'old request' NOT_YET $((now - 90000))

PD_DEVICE_DIR="$TMP/devices" PD_UNLOCK_DIR="$TMP/unlocks" PD_BANK_DATA_DIR="$TMP/bank" PD_PUBLIC_URL="http://localhost:$PORT" \
    "$PHP" -S "127.0.0.1:$PORT" "$ROOT/src/webroot/index.php" > "$TMP/server.log" 2>&1 &
SERVER=$!
BASE="http://127.0.0.1:$PORT"
for _ in $(seq 50); do curl -s -o /dev/null "$BASE/" && break; sleep 0.1; done

fail=0
check() { # name expected actual
    if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1"; echo "  expected: $2"; echo "  actual:   $3"; fail=1; fi
}
get() { curl -s -H "Authorization: bearer $1" "$BASE/api/devices"; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
post() { # token path json [extra curl args]: prints body, then the code on its own line
    local t=$1 p=$2 b=$3; shift 3
    curl -s -w '\n%{http_code}' -X POST -H "Authorization: bearer $t" -H 'Content-Type: application/json' "$@" -d "$b" "$BASE/api/devices/$p"
}
ref() { get $BANK | jq -r --arg n "$2" ".$1[] | select(.name == \$n) | .ref"; }

check 'list without auth -> 401' 401 "$(code "$BASE/api/devices")"
check 'list by oauth device -> 403' 403 "$(code -H "Authorization: bearer $OAUTH" "$BASE/api/devices")"
check 'list: pending names' 'new phone,new tablet,old request' "$(get $PLAIN | jq -r '[.pending[].name] | sort | join(",")')"
check 'list: pending row' '11111111 10.0.0.9 TestUA approved false' "$(get $PLAIN | jq -r '.pending[] | select(.name == "new phone") | "\(.id8) \(.ipAddress) \(.userAgent) \(.requestedLevel) \(.expired)"')"
check 'list: old request expired' true "$(get $PLAIN | jq -r '.pending[] | select(.name == "old request") | .expired')"
LIST="$(get $BANK)"
leaks=0
for id in $BANK $PLAIN $OAUTH $NEW1 $NEW2 $OLD; do grep -q "$id" <<< "$LIST" && leaks=1; done
check 'list holds no full device id' 0 $leaks
check 'mcp tools/list has no device tool' 0 "$(curl -s -H "Authorization: bearer $BANK" -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' "$BASE/mcp" | jq '[.result.tools[]?.name | select(test("device"))] | length')"

R1=$(ref pending 'new phone'); R2=$(ref pending 'new tablet'); RO=$(ref pending 'old request')

# CSRF
check 'cross-site POST -> 403' 403 "$(post $BANK approve "{\"ref\":\"$R1\",\"level\":\"approved\"}" -H 'Sec-Fetch-Site: cross-site' | tail -1)"
check 'same-site (other subdomain) POST -> 403' 403 "$(post $BANK approve "{\"ref\":\"$R1\",\"level\":\"approved\"}" -H 'Sec-Fetch-Site: same-site' | tail -1)"
check 'form-encoded POST -> 415' 415 "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Authorization: bearer $BANK" -H 'Content-Type: text/plain' -d "{\"ref\":\"$R1\",\"level\":\"approved\"}" "$BASE/api/devices/approve")"
check 'POST without auth -> 401' 401 "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' "$BASE/api/devices/approve")"
check 'still pending after refused POSTs' NOT_YET "$(jq -r .authenticated "$TMP/devices/device-$NEW1.json")"

# Levels
R="$(post $PLAIN approve "{\"ref\":\"$R2\",\"level\":\"banking\",\"confirm\":\"22222222\"}" -H 'Sec-Fetch-Site: same-origin')"
check 'non-banking session grants banking -> 403' 403 "$(tail -1 <<< "$R")"
check 'no banking flag written' 'NOT_YET null' "$(jq -r '"\(.authenticated) \(.banking)"' "$TMP/devices/device-$NEW2.json")"
check 'oauth device approves -> 403' 403 "$(post $OAUTH approve "{\"ref\":\"$R1\",\"level\":\"approved\"}" | tail -1)"
check 'expired request -> 410' 410 "$(post $BANK approve "{\"ref\":\"$RO\",\"level\":\"approved\"}" | tail -1)"
check 'banking without confirm -> 400' 400 "$(post $BANK approve "{\"ref\":\"$R2\",\"level\":\"banking\"}" | tail -1)"
check 'banking with confirm -> 200' 200 "$(post $BANK approve "{\"ref\":\"$R2\",\"level\":\"banking\",\"confirm\":\"22222222\"}" -H 'Sec-Fetch-Site: same-origin' | tail -1)"
check 'banking granted' 'SUCCESS true' "$(jq -r '"\(.authenticated) \(.banking)"' "$TMP/devices/device-$NEW2.json")"
check 'new banking device can bank-auth (unlock list)' 200 "$(code -H "Authorization: bearer $NEW2" "$BASE/api/unlocks")"
check 'plain approve by non-banking -> 200' 200 "$(post $PLAIN approve "{\"ref\":\"$R1\",\"level\":\"approved\"}" | tail -1)"
check 'approved device gets in' 200 "$(code -H "Authorization: bearer $NEW1" "$BASE/api/unlocks")"
check 'approved, not banking' 403 "$(post $NEW1 approve "{\"ref\":\"$R2\",\"level\":\"banking\",\"confirm\":\"22222222\"}" | tail -1)"

# Deny / revoke
check 'deny expired -> 200' 200 "$(post $PLAIN deny "{\"ref\":\"$RO\"}" | tail -1)"
check 'denied file gone' no "$([ -f "$TMP/devices/device-$OLD.json" ] && echo yes || echo no)"
RB=$(ref approved 'new tablet')
check 'non-banking revokes banking -> 403' 403 "$(post $PLAIN revoke "{\"ref\":\"$RB\"}" | tail -1)"
check 'revoke self -> 409' 409 "$(post $BANK revoke "{\"ref\":\"$(ref approved 'bank phone')\"}" | tail -1)"
check 'banking revokes banking -> 200' 200 "$(post $BANK revoke "{\"ref\":\"$RB\"}" | tail -1)"
check 'revoked device -> 401' 401 "$(code -H "Authorization: bearer $NEW2" "$BASE/api/unlocks")"

# Audit
AUDIT="$(cat "$TMP"/bank/audit/app-*.jsonl)"
check 'audit: outcomes' 'approve approve deny revoke' "$(jq -r 'select(.action == "device" and .outcome != "denied") | .outcome' <<< "$AUDIT" | sort | tr '\n' ' ' | sed 's/ $//')"
check 'audit: refusals recorded' true "$(jq -s '[.[] | select(.action == "device" and .outcome == "denied")] | length >= 5' <<< "$AUDIT")"
leaks=0
for id in $BANK $PLAIN $OAUTH $NEW1 $NEW2 $OLD; do grep -q "$id" <<< "$AUDIT" && leaks=1; grep -q "$id" "$TMP/server.log" && leaks=1; done
check 'no full device id in audit or server log' 0 $leaks

# authenticate: an expired request asks anew; requestedLevel is kept
mk $OLD 'old request' NOT_YET $((now - 90000))
curl -s -o /dev/null -X POST -H 'Content-Type: application/json' -d "{\"deviceId\":\"$OLD\",\"deviceName\":\"old again\",\"requestedLevel\":\"banking\"}" "$BASE/api/authenticate"
check 'expired request re-registered' 'old again banking false' "$(get $BANK | jq -r '.pending[] | select(.id8 == "33333333") | "\(.name) \(.requestedLevel) \(.expired)"')"
check 'authenticate never touches an approved device' SUCCESS "$(curl -s -X POST -H 'Content-Type: application/json' -d "{\"deviceId\":\"$PLAIN\",\"deviceName\":\"x\"}" "$BASE/api/authenticate" | jq -r .authenticated)"

# Page wiring
PAGE="$(curl -s "$BASE/")"
check 'page loads devices-model.js (cache-busted)' 1 "$(grep -c 'src="devices-model.js?v=' <<< "$PAGE")"
check 'page has #/devices view' 1 "$(grep -c '<main id="devices"' <<< "$PAGE")"
check 'devices-model.js served' 200 "$(code "$BASE/devices-model.js")"

exit $fail
