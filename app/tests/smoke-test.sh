#!/usr/bin/env bash
#
# API smoke tests against tests/harness.sh (local bare repo as "GitHub").
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

tests/harness.sh start || { echo "FAIL: harness start"; exit 1; }
trap 'tests/harness.sh stop' EXIT
TMP="$(cat tests/.run/tmp-dir)"
BASE="http://localhost:$(cat tests/.run/app-port)"
AUTH='Authorization: bearer eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'

fail=0
check() { # name, expected, actual
    if [ "$2" == "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected [$2], got [$3]"; fail=1; fi
}
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
save() { # baseSha, content, message
    jq -n --arg b "$1" --arg c "$2" --arg m "$3" '{baseSha:$b, content:$c, message:$m}' \
        | curl -s -w '\n%{http_code}' -H "$AUTH" -H 'Content-Type: application/json' --data-binary @- "$BASE/api/todo/save"
}
originTodo() { git --git-dir="$TMP/origin.git" show main:TODO.md; }
# Simulates a commit pushed from elsewhere (laptop / GitHub web).
pushElsewhere() { # sed expression
    local w="$TMP/elsewhere"
    rm -rf "$w"; git clone -q "$TMP/origin.git" "$w"
    sed -i "$1" "$w/TODO.md"
    git -C "$w" -c user.name=X -c user.email=x@example.com commit -q -am 'Elsewhere'
    git -C "$w" push -q origin main
}

# --- auth ---
check 'todo without auth -> 401' 401 "$(status "$BASE/api/todo")"
NEW=11111111-1111-4111-8111-111111111111
check 'authenticate new device -> NOT_YET' NOT_YET \
    "$(curl -s -H 'Content-Type: application/json' -d "{\"deviceId\":\"$NEW\",\"deviceName\":\"t\"}" "$BASE/api/authenticate" | jq -r .authenticated)"
check 'unapproved device -> 403' 403 "$(status -H "Authorization: bearer $NEW" "$BASE/api/todo")"
check 'app shell served' 200 "$(status "$BASE/")"
check 'app shell under prefix' 200 "$(status "$BASE/personal-dashboard/")"
check 'prefix without slash redirects' '301 /personal-dashboard/' \
    "$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "$BASE/personal-dashboard" | sed 's#http://[^/]*##')"
for f in manifest.json logo.png logo-192.png logo-512.png; do
    check "$f under prefix" 200 "$(status "$BASE/personal-dashboard/$f")"
done
check 'sw.js served' 200 "$(status "$BASE/sw.js")"
check 'todo-model.js served under prefix' 200 "$(status "$BASE/personal-dashboard/todo-model.js")"
check 'todo-model.js cache-busted in shell' 1 "$(curl -s "$BASE/" | grep -c 'todo-model.js?v=')"

# --- read ---
GET="$(curl -s -H "$AUTH" "$BASE/api/todo")"
SHA0="$(echo "$GET" | jq -r .sha)"
CONTENT0="$(echo "$GET" | jq -r .content)"
check 'get returns fixture' "$(cat tests/fixtures/TODO.md)" "$CONTENT0"
check 'get returns build' true "$(echo "$GET" | jq '.build | length > 0')"

# --- plain save ---
C1="$(echo "$CONTENT0" | sed 's/^- \[ \] Beta$/- [x] Beta/')"
check 'test edit changed content' 1 "$(echo "$C1" | grep -c '^- \[x\] Beta$')"
R="$(save "$SHA0" "$C1" 'Check: Beta')"
check 'save -> 200' 200 "$(echo "$R" | tail -1)"
check 'save pushed to origin' "$C1" "$(originTodo)"
check 'commit message' 'Check: Beta' "$(git --git-dir="$TMP/origin.git" log -1 --format=%s main)"

# --- TODO.md at an older commit (the client's base, for error details) ---
check 'get ?sha= returns old content' "$CONTENT0" "$(curl -s -H "$AUTH" "$BASE/api/todo?sha=$SHA0" | jq -r .content)"
check 'get ?sha= invalid -> 400' 400 "$(status -H "$AUTH" "$BASE/api/todo?sha=nope")"

# --- replay of the same save is a no-op ---
R="$(save "$SHA0" "$C1" 'Check: Beta')"
check 'replay -> 200' 200 "$(echo "$R" | tail -1)"
check 'replay not committed' false "$(echo "$R" | head -n -1 | jq -r .committed)"

# --- stale base, non-overlapping edit elsewhere -> merged ---
SHA1="$(git --git-dir="$TMP/origin.git" rev-parse main)"
pushElsewhere 's/- \[ \] Gamma/- [ ] Gamma edited elsewhere/'
C2="$(echo "$C1" | sed 's/^- \[ \] Alpha$/- [x] Alpha/')"
R="$(save "$SHA1" "$C2" 'Check: Alpha')"
check 'merge save -> 200' 200 "$(echo "$R" | tail -1)"
check 'merge kept both edits' 2 "$(originTodo | grep -c -E '^- \[x\] Alpha$|Gamma edited elsewhere')"

# --- overlapping edit -> 409, origin untouched ---
SHA2="$(git --git-dir="$TMP/origin.git" rev-parse main)"
pushElsewhere 's/- \[x\] Alpha$/- [x] Alpha renamed elsewhere/'
BEFORE="$(originTodo)"
C3="$(git --git-dir="$TMP/origin.git" show "$SHA2":TODO.md | sed 's/- \[x\] Alpha$/- [x] Alpha renamed here/')"
R="$(save "$SHA2" "$C3" 'Edit: Alpha')"
check 'conflict -> 409' 409 "$(echo "$R" | tail -1)"
check 'conflict left origin untouched' "$BEFORE" "$(originTodo)"
D="$(echo "$R" | head -n -1 | jq .details)"
check 'conflict details: baseSha' "$SHA2" "$(echo "$D" | jq -r .baseSha)"
check 'conflict details: headSha' "$(git --git-dir="$TMP/origin.git" rev-parse main)" "$(echo "$D" | jq -r .headSha)"
check 'conflict details: commit since base' 'Elsewhere' "$(echo "$D" | jq -r '.commitsSinceBase[0]' | sed 's/.*: //')"
check 'conflict details: one hunk' 1 "$(echo "$D" | jq '.hunks | length')"
check 'conflict details: hunk shows both sides' 2 \
    "$(echo "$D" | jq -r '.hunks[0].text' | grep -c -E 'Alpha renamed (here|elsewhere)')"
DUMP="$TMP$(echo "$D" | jq -r .savedAs)" # /data is $TMP/data
check 'conflict dump has all three versions' 'true true true' \
    "$(jq -r '[.ours, .base, .theirs] | map(type == "string") | join(" ")' "$DUMP" 2>&1)"

# --- edit on the line next to one changed elsewhere -> merged (merge-file alone would 409) ---
SHA3="$(git --git-dir="$TMP/origin.git" rev-parse main)"
pushElsewhere 's/^  - \[x\] Alpha child$/  - [ ] Alpha child/'
C4="$(git --git-dir="$TMP/origin.git" show "$SHA3":TODO.md | sed 's/^- \[x\] Beta$/- [x] Beta edited here/')"
R="$(save "$SHA3" "$C4" 'Edit: Beta')"
check 'neighbour merge -> 200' 200 "$(echo "$R" | tail -1)"
check 'neighbour merge kept both edits' 2 "$(originTodo | grep -c -E '^  - \[ \] Alpha child$|^- \[x\] Beta edited here$')"

# --- validation ---
check 'unknown baseSha -> 409' 409 "$(save "$(printf 'a%.0s' {1..40})" "x" 'm' | tail -1)"
check 'missing fields -> 400' 400 "$(status -H "$AUTH" -d '{}' "$BASE/api/todo/save")"

# --- .md files ---
MD=machinery/tractor.md
saveFile() { # path, baseSha, content, message
    jq -n --arg p "$1" --arg b "$2" --arg c "$3" --arg m "$4" '{path:$p, baseSha:$b, content:$c, message:$m}' \
        | curl -s -w '\n%{http_code}' -H "$AUTH" -H 'Content-Type: application/json' --data-binary @- "$BASE/api/file/save"
}
originHead() { git --git-dir="$TMP/origin.git" rev-parse main; }
originMd() { git --git-dir="$TMP/origin.git" show "main:$MD"; }
originSubject() { git --git-dir="$TMP/origin.git" log -1 --format=%s main; }
getFile() { curl -s -G -H "$AUTH" --data-urlencode "path=$1" "$BASE/api/file"; }
statusFile() { curl -s -o /dev/null -w '%{http_code}' -G -H "$AUTH" --data-urlencode "path=$1" "$BASE/api/file"; }
pushMdElsewhere() { # sed expression
    local w="$TMP/elsewhere"
    rm -rf "$w"; git clone -q "$TMP/origin.git" "$w"
    sed -i "$1" "$w/$MD"
    git -C "$w" -c user.name=X -c user.email=x@example.com commit -q -am 'Elsewhere md'
    git -C "$w" push -q origin main
}

check 'files without auth -> 401' 401 "$(status "$BASE/api/files")"
check 'file without auth -> 401' 401 "$(status "$BASE/api/file?path=$MD")"
check 'file save without auth -> 401' 401 "$(status -d '{}' "$BASE/api/file/save")"
check 'files lists only tracked .md' 'TODO.md machinery/tractor.md' \
    "$(curl -s -H "$AUTH" "$BASE/api/files" | jq -r '.files | join(" ")')"

F="$(getFile "$MD")"
FSHA="$(echo "$F" | jq -r .sha)"
check 'file get returns content' "$(originMd)" "$(echo "$F" | jq -r .content)"
check 'non-md file -> 404' 404 "$(statusFile notes.txt)"
check 'missing file -> 404' 404 "$(statusFile machinery/nope.md)"
check 'traversal -> 404' 404 "$(statusFile ../devices/device-eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee.json)"
check 'dot-dot path to tracked file -> 404' 404 "$(statusFile machinery/../TODO.md)"
check 'no path -> 404' 404 "$(status -H "$AUTH" "$BASE/api/file")"
check 'path as array -> 404' 404 "$(status -g -H "$AUTH" "$BASE/api/file?path[]=TODO.md")"

BEFORE="$(originHead)"
check 'save non-md -> 404' 404 "$(saveFile notes.txt "$FSHA" 'x' 'm' | tail -1)"
check 'save new file -> 404' 404 "$(saveFile machinery/new.md "$FSHA" 'x' 'm' | tail -1)"
check 'save traversal -> 404' 404 "$(saveFile ../x.md "$FSHA" 'x' 'm' | tail -1)"
check 'file save missing fields -> 400' 400 "$(status -H "$AUTH" -d '{}' "$BASE/api/file/save")"
check 'rejected saves pushed nothing' "$BEFORE" "$(originHead)"

M1="$(originMd | sed 's/^- Year: 2001$/- Year: 2002/')"
R="$(saveFile "$MD" "$FSHA" "$M1" 'Tractor: fix year')"
check 'file save -> 200' 200 "$(echo "$R" | tail -1)"
check 'file save pushed to origin' "$M1" "$(originMd)"
check 'file save commit message' 'Tractor: fix year' "$(originSubject)"
R="$(saveFile "$MD" "$FSHA" "$M1" 'Tractor: fix year')"
check 'file replay not committed' false "$(echo "$R" | head -n -1 | jq -r .committed)"

saveFile "$MD" "$(originHead)" "$(originMd | sed 's/^Old note$/Newer note/')" '' > /dev/null
check 'file save empty message -> default' "Update $MD" "$(originSubject)"

BASE2="$(originHead)"
M2="$(originMd | sed 's/^# Tractor$/# Tractor here/')"
pushMdElsewhere 's/^Newer note$/Note from elsewhere/'
R="$(saveFile "$MD" "$BASE2" "$M2" 'Merge test')"
check 'file merge save -> 200' 200 "$(echo "$R" | tail -1)"
check 'file merge kept both edits' 2 "$(originMd | grep -c -E '^# Tractor here$|^Note from elsewhere$')"
check 'file merge returns merged content' "$(originMd)" "$(echo "$R" | head -n -1 | jq -r .content)"

BASE3="$(originHead)"
pushMdElsewhere 's/^Note from elsewhere$/Elsewhere again/'
BEFORE="$(originMd)"
R="$(saveFile "$MD" "$BASE3" "$(git --git-dir="$TMP/origin.git" show "$BASE3:$MD" | sed 's/^Note from elsewhere$/Here again/')" 'Clash')"
check 'file conflict -> 409' 409 "$(echo "$R" | tail -1)"
check 'file conflict left origin untouched' "$BEFORE" "$(originMd)"
check 'file conflict details name the file' "$MD" "$(echo "$R" | head -n -1 | jq -r .details.file)"
check 'file conflict hunk shows both sides' 2 \
    "$(echo "$R" | head -n -1 | jq -r '.details.hunks[0].text' | grep -c -E '^(Here|Elsewhere) again$')"

# --- create .md file ---
createFile() { # path, content, message
    jq -n --arg p "$1" --arg c "$2" --arg m "$3" '{path:$p, content:$c, message:$m}' \
        | curl -s -w '\n%{http_code}' -H "$AUTH" -H 'Content-Type: application/json' --data-binary @- "$BASE/api/file/create"
}
check 'create without auth -> 401' 401 "$(status -d '{}' "$BASE/api/file/create")"
check 'create missing fields -> 400' 400 "$(status -H "$AUTH" -d '{}' "$BASE/api/file/create")"
BEFORE="$(originHead)"
for bad in notes.txt ../x.md machinery/../y.md .hidden.md .git/x.md /abs.md 'a//b.md' 'machinery/ .md' 'a\b.md'; do
    check "create bad path [$bad] -> 400" 400 "$(createFile "$bad" 'x' '' | tail -1)"
done
check 'create existing (other content) -> 409' 409 "$(createFile TODO.md 'x' '' | tail -1)"
check 'create file under a file -> 409' 409 "$(createFile TODO.md/x.md 'x' '' | tail -1)"
check 'rejected creates pushed nothing' "$BEFORE" "$(originHead)"

R="$(createFile 'garden/Ny plen.md' $'# Ny plen\n' '')"
check 'create -> 200' 200 "$(echo "$R" | tail -1)"
check 'create committed' true "$(echo "$R" | head -n -1 | jq -r .committed)"
check 'create pushed to origin' '# Ny plen' "$(git --git-dir="$TMP/origin.git" show 'main:garden/Ny plen.md')"
check 'create default message' 'Create garden/Ny plen.md' "$(originSubject)"
check 'created file listed' 1 "$(curl -s -H "$AUTH" "$BASE/api/files" | jq -r '.files[]' | grep -cx 'garden/Ny plen.md')"
check 'created file readable' '# Ny plen' "$(getFile 'garden/Ny plen.md' | jq -r .content)"
R="$(createFile 'garden/Ny plen.md' $'# Ny plen\n' '')"
check 'create replay -> 200' 200 "$(echo "$R" | tail -1)"
check 'create replay not committed' false "$(echo "$R" | head -n -1 | jq -r .committed)"
check 'create taken path -> 409' 409 "$(createFile 'garden/Ny plen.md' 'other' '' | tail -1)"
createFile machinery/mower.md 'Mower' 'Add mower' > /dev/null
check 'create in existing folder, own message' 'Add mower' "$(originSubject)"

# --- delete .md file ---
deleteFile() { # path, baseSha, message
    jq -n --arg p "$1" --arg b "$2" --arg m "$3" '{path:$p, baseSha:$b, message:$m}' \
        | curl -s -w '\n%{http_code}' -H "$AUTH" -H 'Content-Type: application/json' --data-binary @- "$BASE/api/file/delete"
}
check 'delete without auth -> 401' 401 "$(status -d '{}' "$BASE/api/file/delete")"
check 'delete missing fields -> 400' 400 "$(status -H "$AUTH" -d '{}' "$BASE/api/file/delete")"
DSHA="$(originHead)"
check 'delete TODO.md -> 400' 400 "$(deleteFile TODO.md "$DSHA" '' | tail -1)"
check 'delete unknown file -> 409' 409 "$(deleteFile garden/never.md "$DSHA" '' | tail -1)"
check 'delete traversal -> 404' 404 "$(deleteFile ../x.md "$DSHA" '' | tail -1)"
check 'delete bad baseSha -> 400' 400 "$(deleteFile machinery/mower.md nope '' | tail -1)"
OLDSHA="$(git --git-dir="$TMP/origin.git" log --format=%H -2 main | tail -1)"
check 'delete file changed since baseSha -> 409' 409 "$(deleteFile machinery/mower.md "$OLDSHA" '' | tail -1)"
check 'rejected deletes pushed nothing' "$DSHA" "$(originHead)"

R="$(deleteFile 'garden/Ny plen.md' "$DSHA" '')"
check 'delete -> 200' 200 "$(echo "$R" | tail -1)"
check 'delete committed' true "$(echo "$R" | head -n -1 | jq -r .committed)"
check 'delete default message' 'Delete garden/Ny plen.md' "$(originSubject)"
check 'deleted file gone on origin' 0 "$(git --git-dir="$TMP/origin.git" ls-tree -r --name-only main | grep -cx 'garden/Ny plen.md')"
check 'deleted file not listed' 0 "$(curl -s -H "$AUTH" "$BASE/api/files" | jq -r '.files[]' | grep -cx 'garden/Ny plen.md')"
R="$(deleteFile 'garden/Ny plen.md' "$DSHA" '')"
check 'delete replay -> 200' 200 "$(echo "$R" | tail -1)"
check 'delete replay not committed' false "$(echo "$R" | head -n -1 | jq -r .committed)"

# --- service status ---
postCheck() { # json body
    curl -s -w '\n%{http_code}' -H "$AUTH" -H 'Content-Type: application/json' -d "$1" "$BASE/api/status/check"
}
check 'status without auth -> 401' 401 "$(status "$BASE/api/status")"

S="$(curl -s -H "$AUTH" "$BASE/api/status")"
check 'status before first run: 3 services' 3 "$(echo "$S" | jq '.services | length')"
check 'status before first run: level null' 3 "$(echo "$S" | jq '[.services[] | select(.level == null)] | length')"
check 'status before first run: checkedAt null' null "$(echo "$S" | jq -r .checkedAt)"

R="$(postCheck '{"service":null}')"
check 'check now all -> 200' 200 "$(echo "$R" | tail -1)"
S="$(echo "$R" | head -n -1)"
check 'check now: host health OK' OK "$(echo "$S" | jq -r '.services[] | select(.id == "host-test") | .level')"
check 'check now: redirect OK' OK "$(echo "$S" | jq -r '.services[] | select(.id == "redirect-test") | .level')"
check 'check now: flip ERROR' ERROR "$(echo "$S" | jq -r '.services[] | select(.id == "flip-test") | .level')"
check 'check now: no raw responses in list' null "$(echo "$S" | jq -c '.services[0].responses')"
check 'check now: checkedAt set' true "$(echo "$S" | jq '.checkedAt != null')"
check 'check now: down list (no endpoint down)' '[]' "$(echo "$S" | jq -c '.services[] | select(.id == "host-test") | .down')"

echo up > "$TMP/mock-data/flip"
R="$(postCheck '{"service":"flip-test"}')"
check 'check one -> 200' 200 "$(echo "$R" | tail -1)"
check 'flip service OK' OK "$(echo "$R" | head -n -1 | jq -r .level)"
check 'transition recorded' 1 "$(grep -c '"service":"flip-test","check":null,"from":"ERROR","to":"OK"' "$TMP/data/status/transitions.jsonl")"

echo warn > "$TMP/mock-data/host-mode"
R="$(postCheck '{"service":"host-test"}')"
check 'host warn' WARN "$(echo "$R" | head -n -1 | jq -r .level)"
D="$(curl -s -H "$AUTH" "$BASE/api/status/host-test")"
check 'detail: responsesAtLastOk status OK' OK "$(echo "$D" | jq -r '.responsesAtLastOk.host1.checks[0].status')"
check 'detail: responses status WARN' WARN "$(echo "$D" | jq -r '.responses.host1.checks[0].status')"
check 'detail: endpoints listed' 2 "$(echo "$D" | jq '.endpoints | length')"

check 'unknown service detail -> 404' 404 "$(status -H "$AUTH" "$BASE/api/status/nope")"
check 'unknown service check -> 404' 404 "$(postCheck '{"service":"nope"}' | tail -1)"

postCheck '{"service":null}' | tail -1 > "$TMP/p1" &
postCheck '{"service":null}' | tail -1 > "$TMP/p2" &
wait
check 'parallel check now: both 200' '200 200' "$(cat "$TMP/p1") $(cat "$TMP/p2")"
check 'parallel check now: state files parse' 0 "$(for f in "$TMP"/data/status/*.json; do jq . "$f" > /dev/null 2>&1 || echo bad; done | wc -l)"

source tests/mcp-smoke.sh

# --- unlocks ---
BANK=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb
OAUTH=cccccccc-cccc-4ccc-8ccc-cccccccccccc
HARNESS=eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee
printf '{"deviceId":"%s","deviceName":"Bank device","authenticated":"SUCCESS","banking":true}\n' "$BANK" > "$TMP/data/devices/device-$BANK.json"
printf '{"deviceId":"%s","deviceName":"OAuth device","authenticated":"SUCCESS","source":"oauth","banking":true}\n' "$OAUTH" > "$TMP/data/devices/device-$OAUTH.json"
unlockPost() { # token, path, json body: prints body, then the HTTP code
    curl -s -w '\n%{http_code}' -H "Authorization: bearer $1" -H 'Content-Type: application/json' -d "$3" "$BASE/api/$2"
}
unlocksGet() { curl -s -H "$AUTH" "$BASE/api/unlocks"; }
check 'unlocks without auth -> 401' 401 "$(status "$BASE/api/unlocks")"
check 'unlocks list: bank-mcp locked' 'bank-mcp false' "$(unlocksGet | jq -r '.unlocks[] | "\(.id) \(.unlocked)"')"
check 'unlock without banking -> 403' 403 "$(unlockPost "$HARNESS" unlock '{"id":"bank-mcp","minutes":60}' | tail -1)"
check 'unlock by oauth device -> 403' 403 "$(unlockPost "$OAUTH" unlock '{"id":"bank-mcp","minutes":60}' | tail -1)"
check 'unlock by oauth device: message' 'Unlocks can only be changed in the Personal Dashboard app.' "$(unlockPost "$OAUTH" unlock '{"id":"bank-mcp","minutes":60}' | head -n -1 | jq -r .error)"
check 'unlock 30 minutes -> 400' 400 "$(unlockPost "$BANK" unlock '{"id":"bank-mcp","minutes":30}' | tail -1)"
check 'unlock minutes string -> 400' 400 "$(unlockPost "$BANK" unlock '{"id":"bank-mcp","minutes":"60"}' | tail -1)"
check 'unlock id number -> 400' 400 "$(unlockPost "$BANK" unlock '{"id":5,"minutes":60}' | tail -1)"
check 'unlock unknown id -> 404' 404 "$(unlockPost "$BANK" unlock '{"id":"nope","minutes":60}' | tail -1)"
R="$(unlockPost "$BANK" unlock '{"id":"bank-mcp","minutes":60}')"
check 'unlock with banking -> 200' 200 "$(echo "$R" | tail -1)"
check 'unlock returns state' 'true Bank device' "$(echo "$R" | head -n -1 | jq -r '"\(.unlocked) \(.unlockedBy)"')"
check 'unlocks list: bank-mcp unlocked' true "$(unlocksGet | jq -r '.unlocks[0].unlocked')"
check 'lock by oauth device -> 403' 403 "$(unlockPost "$OAUTH" lock '{"id":"bank-mcp"}' | tail -1)"
check 'lock unknown id -> 404' 404 "$(unlockPost "$BANK" lock '{"id":"nope"}' | tail -1)"
check 'lock id missing -> 400' 400 "$(unlockPost "$BANK" lock '{}' | tail -1)"
R="$(unlockPost "$BANK" lock '{"id":"bank-mcp"}')"
check 'lock -> 200' 200 "$(echo "$R" | tail -1)"
check 'lock returns state' false "$(echo "$R" | head -n -1 | jq -r .unlocked)"
check 'unlocks list: bank-mcp locked again' false "$(unlocksGet | jq -r '.unlocks[0].unlocked')"
check 'unlocks_get via MCP' "$(unlocksGet | jq -c '.unlocks | map(.id)')" "$(mcpTool "$TOKEN" unlocks_get '{}' | jq -c '.structuredContent.unlocks | map(.id)')"
check 'tools/list: unlocks_get, no unlock/lock tool' 'true 0' "$(mcp "$TOKEN" tools/list '{}' | jq -r '[.result.tools[].name] | "\(index("unlocks_get") != null) \(map(select(. == "unlock" or . == "lock" or . == "unlock_tool" or . == "lock_tool")) | length)"')"

# --- bank (test worker = mock at /worker, made-up data only) ---
bankReq() { # token, method, path, json body (optional): prints body, then the HTTP code
    local t="$1" m="$2" p="$3"; shift 3
    if [ $# -gt 0 ]; then
        curl -s -w '\n%{http_code}' -X "$m" -H "Authorization: bearer $t" -H 'Content-Type: application/json' -d "$1" "$BASE/api/bank/$p"
    else
        curl -s -w '\n%{http_code}' -X "$m" -H "Authorization: bearer $t" "$BASE/api/bank/$p"
    fi
}
bankBody() { head -n -1; }
bankCode() { tail -1; }
SENTINEL='S3cret-sentinel'
MOCK_CONTAINER=personal-dashboard-test-mock
TEST_NET=personal-dashboard-test-net

check 'bank status without auth -> 401' 401 "$(status "$BASE/api/bank/status")"
check 'bank status, device without banking -> 403' 403 "$(bankReq "$HARNESS" GET status | bankCode)"
check 'bank status, banking message' 'This device does not have banking. Approve it with ./approve-device.sh --banking eeeeeeee.' "$(bankReq "$HARNESS" GET status | bankBody | jq -r .error)"
check 'bank status, oauth device (bank-mcp locked) -> 403' 403 "$(bankReq "$OAUTH" GET status | bankCode)"
check 'bank status, oauth message (locked)' 'Bank over MCP is locked. Unlock it in the Personal Dashboard app.' "$(bankReq "$OAUTH" GET status | bankBody | jq -r .error)"
check 'bank screenshot, oauth device -> 403' 403 "$(bankReq "$OAUTH" GET screenshot/examplebank | bankCode)"
check 'bank screenshot, oauth message' 'Banking is only available in the Personal Dashboard app.' "$(bankReq "$OAUTH" GET screenshot/examplebank | bankBody | jq -r .error)"
check 'bank job, device without banking -> 403' 403 "$(bankReq "$HARNESS" POST job '{"connection":"examplebank","action":"status"}' | bankCode)"
check 'bank audit, device without banking -> 403' 403 "$(bankReq "$HARNESS" GET audit | bankCode)"

R="$(bankReq "$BANK" GET status)"
check 'bank status -> 200' 200 "$(echo "$R" | bankCode)"
check 'bank status: workerUp, connection' 'true examplebank logged-in' "$(echo "$R" | bankBody | jq -r '"\(.workerUp) \(.connections[0].id) \(.connections[0].state)"')"
check 'bank status: savedAt set' true "$(echo "$R" | bankBody | jq '.savedAt != null')"
check 'bank state saved' examplebank "$(jq -r '.connections[0].id' "$TMP/data/bank/state/connections.json")"

check 'bank job: pay without invoices -> 400' '400 params.invoices must be 1 to 20 different eInvoice ids.' \
    "$(R="$(bankReq "$BANK" POST job '{"connection":"examplebank","action":"pay"}')"; echo "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error)")"
check 'bank job: pay with a bad id / twice / 21 -> 400' '400 400 400' "$(bankReq "$BANK" POST job '{"connection":"examplebank","action":"pay","params":{"invoices":["../x"]}}' | bankCode) $(bankReq "$BANK" POST job '{"connection":"examplebank","action":"pay","params":{"invoices":["ef-1","ef-1"]}}' | bankCode) $(bankReq "$BANK" POST job "{\"connection\":\"examplebank\",\"action\":\"pay\",\"params\":{\"invoices\":$(jq -nc '[range(21) | "ef-\(.)"]')}}" | bankCode)"
check 'bank job: pay, device without banking -> 403' 403 "$(bankReq "$HARNESS" POST job '{"connection":"examplebank","action":"pay","params":{"invoices":["ef-5"]}}' | bankCode)"
# The OAuth device (the claude.ai connector) can never start a payment, also with banking and unlocked (see below).
R="$(bankReq "$OAUTH" POST job '{"connection":"examplebank","action":"pay","params":{"invoices":["ef-5"]}}')"
check 'bank job: pay by an oauth device -> 403' '403' "$(echo "$R" | bankCode)"
# An app device with banking: the job starts (only invoices passed on), waits for the approval.
R="$(bankReq "$BANK" POST job '{"connection":"examplebank","action":"pay","params":{"invoices":["ef-5"],"other":1}}')"
check 'bank job: pay by the app device -> 200, params only the invoices' '200 pay {"invoices":["ef-5"]}' "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -c -r '"\(.action) \(.params | tojson)"')"
PAYJOB="$(echo "$R" | bankBody | jq -r .id)"
check 'bank job: the app device sees the approval data (token, signing text)' 'approve-payment feedfacefeedfacefeedfacefeedface Fra konto: 1234.56.78903' \
    "$(bankReq "$BANK" GET "job/$PAYJOB" | bankBody | jq -r '.events[-1] | "\(.kind) \(.data.token) \(.data.text)"')"
check 'bank audit: pay job request with the invoice ids' '["ef-5"]' "$(bankReq "$BANK" GET audit | bankBody | jq -c '[.entries[] | select(.action == "job-request" and .details.job == "pay" and .outcome == "ok")][0].details.invoices')"
check 'bank input: pay approval by a device without banking -> 403' 403 "$(bankReq "$HARNESS" POST "job/$PAYJOB/input" '{"value":"approve:feedfacefeedfacefeedfacefeedface","kind":"approve-payment"}' | bankCode)"
check 'bank input: pay approval by an oauth device -> 403' 403 "$(bankReq "$OAUTH" POST "job/$PAYJOB/input" '{"value":"approve:feedfacefeedfacefeedfacefeedface","kind":"approve-payment"}' | bankCode)"
check 'bank input: pay approval by the app device -> 204' 204 "$(bankReq "$BANK" POST "job/$PAYJOB/input" '{"value":"approve:feedfacefeedfacefeedfacefeedface","kind":"approve-payment"}' | bankCode)"
check 'bank audit: approval audited with the approving device' 'approved payment approved by Bank device (bbbbbbbb)' \
    "$(bankReq "$BANK" GET audit | bankBody | jq -r '[.entries[] | select(.action == "input" and .jobId == "'"$PAYJOB"'")][0] | "\(.outcome) \(.details.message)"')"
check 'bank input: no kind -> 400' 400 "$(bankReq "$BANK" POST "job/$PAYJOB/input" '{"value":"cancel"}' | bankCode)"
R="$(bankReq "$BANK" POST "job/$PAYJOB/input" '{"value":"approve:feedfacefeedfacefeedfacefeedface","kind":"password"}')"
check 'bank input: an answer for another question than the pending one -> 409' '409 This job is not waiting for that input.' "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error)"
bankReq "$BANK" POST "job/$PAYJOB/input" '{"value":"approve:0000000000000000000000000000dead","kind":"approve-payment"}' > /dev/null
check 'bank audit: an answer without the question'"'"'s token is a cancel' 'cancelled payment cancelled by Bank device (bbbbbbbb)' \
    "$(bankReq "$BANK" GET audit | bankBody | jq -r '[.entries[] | select(.action == "input" and .jobId == "'"$PAYJOB"'")][0] | "\(.outcome) \(.details.message)"')"
check 'bank audit: the token is never in the audit files' 0 "$(cat "$TMP"/data/bank/audit/app-*.jsonl | grep -c -e feedface -e 0000000000000000000000000000dead)"
check 'bank job: action keepalive -> 400' 400 "$(bankReq "$BANK" POST job '{"connection":"examplebank","action":"keepalive"}' | bankCode)"
check 'bank job: bad connection -> 400' 400 "$(bankReq "$BANK" POST job '{"connection":"../x","action":"status"}' | bankCode)"
check 'bank job: params not an object -> 400' 400 "$(bankReq "$BANK" POST job '{"connection":"examplebank","action":"status","params":5}' | bankCode)"
check 'bank job: unknown connection -> 404 from worker' 404 "$(bankReq "$BANK" POST job '{"connection":"nobank","action":"status"}' | bankCode)"
R="$(bankReq "$BANK" POST job '{"connection":"examplebank","action":"login"}')"
check 'bank job: login -> 200' 200 "$(echo "$R" | bankCode)"
JOB="$(echo "$R" | bankBody | jq -r .id)"
check 'bank job: id shape' 1 "$(echo "$JOB" | grep -c '^[a-z0-9-]\+$')"
R="$(bankReq "$BANK" GET "job/$JOB")"
check 'bank job: readable by id' "200 $JOB login" "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '"\(.id) \(.action)"')"
check 'bank job: unknown id -> 404' 404 "$(bankReq "$BANK" GET job/nope-1 | bankCode)"
check 'bank job: POST on job id -> 405' 405 "$(bankReq "$BANK" POST "job/$JOB" '{}' | bankCode)"
STATUS_JOB="$(bankReq "$BANK" POST job '{"connection":"examplebank","action":"status"}' | bankBody | jq -r .id)"

# Typed input: forwarded, never kept.
R="$(bankReq "$BANK" POST "job/$JOB/input" "{\"value\":\"$SENTINEL\",\"kind\":\"bankid-pin\"}")"
check 'bank input -> 204' 204 "$(echo "$R" | bankCode)"
check 'bank input: empty body' '' "$(echo "$R" | bankBody)"
R="$(bankReq "$BANK" POST "job/$STATUS_JOB/input" "{\"value\":\"$SENTINEL\",\"kind\":\"bankid-pin\"}")"
check 'bank input, job not waiting -> 409' 409 "$(echo "$R" | bankCode)"
check 'bank input: 409 message' 'This job is not waiting for input.' "$(echo "$R" | bankBody | jq -r .error)"
check 'bank input: value must be a string -> 400' 400 "$(bankReq "$BANK" POST "job/$JOB/input" '{"value":5}' | bankCode)"
check 'bank input: device without banking -> 403' 403 "$(bankReq "$HARNESS" POST "job/$JOB/input" "{\"value\":\"$SENTINEL\",\"kind\":\"bankid-pin\"}" | bankCode)"
check 'bank audit: input given (kind), no value' 'input given (bankid-pin)' \
    "$(bankReq "$BANK" GET audit | bankBody | jq -r '[.entries[] | select(.action == "input" and .outcome == "given")][0].details.message')"

# Audit: app entries plus the worker's fixture file, newest first.
mkdir -p "$TMP/data/bank/audit"
MONTH="$(date -u +%Y-%m)"
printf '%s\n' \
    "{\"time\":\"$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%S.000Z)\",\"source\":\"worker\",\"connection\":\"examplebank\",\"action\":\"login\",\"jobId\":\"job-fixture\",\"outcome\":\"done\",\"details\":{}}" \
    "{\"time\":\"$(date -u -d '2 hour ago' +%Y-%m-%dT%H:%M:%S.000Z)\",\"source\":\"worker\",\"action\":\"worker\",\"outcome\":\"started\",\"details\":{}}" \
    > "$TMP/data/bank/audit/worker-$MONTH.jsonl"
R="$(bankReq "$BANK" GET audit)"
check 'bank audit -> 200' 200 "$(echo "$R" | bankCode)"
check 'bank audit: both sources' 'app worker' "$(echo "$R" | bankBody | jq -r '[.entries[].source] | unique | join(" ")')"
check 'bank audit: newest first' true "$(echo "$R" | bankBody | jq '[.entries[].time] == ([.entries[].time] | sort | reverse)')"
check 'bank audit: app entry has device' 'Bank device (bbbbbbbb)' "$(echo "$R" | bankBody | jq -r '[.entries[] | select(.action == "job-request")][0].device')"
check 'bank audit: limit' 2 "$(bankReq "$BANK" GET 'audit?limit=2' | bankBody | jq '.entries | length')"
check 'bank audit: connection filter' 'examplebank' "$(bankReq "$BANK" GET 'audit?connection=examplebank' | bankBody | jq -r '[.entries[].connection] | unique | join(",")')"
check 'bank audit: bad connection -> 400' 400 "$(bankReq "$BANK" GET 'audit?connection=../x' | bankCode)"

check 'bank audit: status call is audited with device' 'Bank device (bbbbbbbb)' "$(echo "$R" | bankBody | jq -r '[.entries[] | select(.action == "status-view")][0].device')"
check 'bank audit: audit view is audited' 1 "$(bankReq "$BANK" GET audit | bankBody | jq '[.entries[] | select(.action == "audit-view")] | length > 0 | if . then 1 else 0 end')"
BEFORE_POLL="$(bankReq "$BANK" GET audit | bankBody | jq '[.entries[] | select(.jobId == "'"$JOB"'")] | length')"
bankReq "$BANK" GET "job/$JOB" > /dev/null; bankReq "$BANK" GET "job/$JOB" > /dev/null
check 'bank audit: job polls are not audited' "$BEFORE_POLL" "$(bankReq "$BANK" GET audit | bankBody | jq '[.entries[] | select(.jobId == "'"$JOB"'")] | length')"

AUDIT_ALL="$(bankReq "$BANK" GET 'audit?limit=1000' | bankBody)"
check 'bank audit: refused input (409) is audited' 'refused' "$(echo "$AUDIT_ALL" | jq -r --arg j "$STATUS_JOB" '[.entries[] | select(.action == "input" and .outcome == "refused")][0].outcome')"
check 'bank audit: denied for device without banking' 'Harness pre-approved device (eeeeeeee)' "$(echo "$AUDIT_ALL" | jq -r '[.entries[] | select(.outcome == "denied" and (.device | startswith("Harness")))][0].device')"
check 'bank audit: denied for oauth device, 8-char prefix' 'OAuth device (cccccccc)' "$(echo "$AUDIT_ALL" | jq -r '[.entries[] | select(.outcome == "denied" and (.device | startswith("OAuth")))][0].device')"
check 'bank audit: no full device id in the audit files' 0 "$(cat "$TMP"/data/bank/audit/app-*.jsonl | grep -c "$OAUTH")"
check 'bank audit: no 401 entries (unauthenticated is not audited)' 0 "$(echo "$AUDIT_ALL" | jq '[.entries[] | select(.device == null and .action == "status-view")] | length')"
check 'bank audit: invalid request audited' invalid "$(echo "$AUDIT_ALL" | jq -r '[.entries[] | select(.action == "job-request" and .outcome == "invalid")][0].outcome')"

# Only the last 2 months are read: last month's worker file counts, three months ago does not.
PREV_MONTH="$(date -u -d "$(date -u +%Y-%m-15) -1 month" +%Y-%m)"
OLD_MONTH="$(date -u -d "$(date -u +%Y-%m-15) -3 month" +%Y-%m)"
printf '{"time":"%s-20T10:00:00.000Z","source":"worker","action":"login","jobId":"job-prevmonth","outcome":"done","details":{}}\n' "$PREV_MONTH" > "$TMP/data/bank/audit/worker-$PREV_MONTH.jsonl"
printf '{"time":"%s-20T10:00:00.000Z","source":"worker","action":"login","jobId":"job-oldmonth","outcome":"done","details":{}}\n' "$OLD_MONTH" > "$TMP/data/bank/audit/worker-$OLD_MONTH.jsonl"
AUDIT_ALL="$(bankReq "$BANK" GET 'audit?limit=1000' | bankBody)"
check 'bank audit: last month is read' 1 "$(echo "$AUDIT_ALL" | jq '[.entries[] | select(.jobId == "job-prevmonth")] | length')"
check 'bank audit: three months ago is not read' 0 "$(echo "$AUDIT_ALL" | jq '[.entries[] | select(.jobId == "job-oldmonth")] | length')"
check 'bank audit: newest first across months' true "$(echo "$AUDIT_ALL" | jq '[.entries[].time] == ([.entries[].time] | sort | reverse)')"
# A big file: only the tail is read (limit 3 gives the 3 newest, whole file is 20000 lines).
awk -v m="$MONTH" 'BEGIN { for (i = 0; i < 20000; i++) printf "{\"time\":\"%s-01T00:%02d:%02d.000Z\",\"source\":\"worker\",\"action\":\"bulk\",\"jobId\":\"bulk-%d\",\"outcome\":\"done\",\"details\":{}}\n", m, int(i / 60) % 60, i % 60, i }' > "$TMP/data/bank/audit/worker-$MONTH.jsonl.big"
cat "$TMP/data/bank/audit/worker-$MONTH.jsonl.big" >> "$TMP/data/bank/audit/worker-$MONTH.jsonl"
rm "$TMP/data/bank/audit/worker-$MONTH.jsonl.big"
check 'bank audit: big file, limit 1 -> 200' 200 "$(bankReq "$BANK" GET 'audit?limit=1' | bankCode)"
check 'bank audit: big file, limit 1 -> 1 entry' 1 "$(bankReq "$BANK" GET 'audit?limit=1' | bankBody | jq '.entries | length')"

# Transactions from files the worker wrote.
mkdir -p "$TMP/data/bank/transactions/examplebank/1234.56.7890x"
printf '{"connection":"examplebank","account":"1234.56.7890x","transactions":[{"date":"2026-01-05","text":"Coffee shop","amount":-45.5}]}\n' \
    > "$TMP/data/bank/transactions/examplebank/1234.56.7890x/2026-01-01_2026-01-31.json"
R="$(bankReq "$BANK" GET 'transactions?connection=examplebank&account=1234.56.7890x')"
check 'bank transactions -> 200' 200 "$(echo "$R" | bankCode)"
check 'bank transactions: content' 'Coffee shop -45.5' "$(echo "$R" | bankBody | jq -r '.transactions[0] | "\(.text) \(.amount)"')"
ln -sf /data/outside.json "$TMP/data/bank/transactions/examplebank/1234.56.7890x/evil.json"
printf '{"transactions":[{"text":"Outside file","amount":1}]}\n' > "$TMP/data/outside.json"
mkdir -p "$TMP/data/outside-dir"; printf '{"transactions":[{"text":"Outside dir","amount":1}]}\n' > "$TMP/data/outside-dir/x.json"
ln -sfn /data/outside-dir "$TMP/data/bank/transactions/examplebank/linkacct"
check 'bank transactions: symlinked file is skipped' 'Coffee shop' "$(bankReq "$BANK" GET 'transactions?connection=examplebank&account=1234.56.7890x' | bankBody | jq -r '[.transactions[].text] | join(",")')"
check 'bank transactions: symlinked directory is skipped' 0 "$(bankReq "$BANK" GET 'transactions?connection=examplebank&account=linkacct' | bankBody | jq '.transactions | length')"
check 'bank transactions: no files -> empty' 0 "$(bankReq "$BANK" GET 'transactions?connection=examplebank&account=9999' | bankBody | jq '.transactions | length')"
# Two overlapping fetches: each row carries its own sourceFile, so rows are
# deduped on (account, id), the newer file's copy kept.
OV="$TMP/data/bank/transactions/examplebank/1234.56.7890y"
mkdir -p "$OV"
printf '{"connection":"examplebank","account":"1234.56.7890y","transactions":[{"id":"t1","account":"1234.56.7890y","date":"2026-01-03","text":"Bakery","amount":-30,"sourceFile":"transactions/examplebank/1234.56.7890y/2026-01-01_2026-01-15.json"},{"id":"t2","account":"1234.56.7890y","date":"2026-01-10","text":"Pending grocer","amount":-99,"sourceFile":"transactions/examplebank/1234.56.7890y/2026-01-01_2026-01-15.json"}]}\n' > "$OV/2026-01-01_2026-01-15.json"
printf '{"connection":"examplebank","account":"1234.56.7890y","transactions":[{"id":"t2","account":"1234.56.7890y","date":"2026-01-10","text":"Grocer","amount":-99.5,"sourceFile":"transactions/examplebank/1234.56.7890y/2026-01-05_2026-01-31.json"},{"id":"t3","account":"1234.56.7890y","date":"2026-01-20","text":"Fake salary","amount":1234.56,"sourceFile":"transactions/examplebank/1234.56.7890y/2026-01-05_2026-01-31.json"}]}\n' > "$OV/2026-01-05_2026-01-31.json"
touch -d '2026-01-15 12:00' "$OV/2026-01-01_2026-01-15.json"
touch -d '2026-01-31 12:00' "$OV/2026-01-05_2026-01-31.json"
check 'bank transactions: overlapping files deduped on (account, id), newest file wins' 't1 Bakery,t2 Grocer,t3 Fake salary' \
    "$(bankReq "$BANK" GET 'transactions?connection=examplebank&account=1234.56.7890y' | bankBody | jq -r '[.transactions[] | "\(.id) \(.text)"] | sort | join(",")')"
check 'bank transactions: overlapping files, both listed' 2 "$(bankReq "$BANK" GET 'transactions?connection=examplebank&account=1234.56.7890y' | bankBody | jq '.files | length')"
check 'bank transactions: fetches has period and count per file' '2026-01-01 2026-01-15 2' \
    "$(bankReq "$BANK" GET 'transactions?connection=examplebank&account=1234.56.7890y' | bankBody | jq -r '.fetches[] | select(.from == "2026-01-01") | "\(.from) \(.to) \(.count)"')"
EMPTY="$TMP/data/bank/transactions/examplebank/1234.56.7890z"
mkdir -p "$EMPTY"
printf '{"connection":"examplebank","account":"1234.56.7890z","from":"2026-02-01","to":"2026-02-28","fetchedAt":"2026-02-28T10:00:00.000Z","transactions":[]}\n' > "$EMPTY/2026-02-01_2026-02-28.json"
check 'bank transactions: an empty fetch is listed (count 0)' '0 2026-02-01 2026-02-28 0' \
    "$(bankReq "$BANK" GET 'transactions?connection=examplebank&account=1234.56.7890z' | bankBody | jq -r '"\(.transactions | length) \(.fetches[0].from) \(.fetches[0].to) \(.fetches[0].count)"')"
check 'bank transactions: connection ../x -> 400' 400 "$(bankReq "$BANK" GET 'transactions?connection=../x&account=1' | bankCode)"
check 'bank transactions: account .. -> 400' 400 "$(bankReq "$BANK" GET 'transactions?connection=examplebank&account=..' | bankCode)"
check 'bank transactions: account missing -> 400' 400 "$(bankReq "$BANK" GET 'transactions?connection=examplebank' | bankCode)"
# Superseding: a newer fetch (fetchedAt, not mtime) replaces older rows in its
# period; the reservation r1 vanished from the bank, so it is gone.
SUP="$TMP/data/bank/transactions/examplebank/1234.56.7890w"
mkdir -p "$SUP"
printf '{"connection":"examplebank","account":"1234.56.7890w","from":"2026-01-01","to":"2026-01-31","fetchedAt":"2026-01-20T10:00:00.000Z","transactions":[{"id":"t1","account":"1234.56.7890w","date":"2026-01-05","text":"Bakery","amount":-30},{"id":"r1","account":"1234.56.7890w","date":"2026-01-18","text":"Reserved hotel","amount":-500},{"id":"t2","account":"1234.56.7890w","date":"2026-01-19","text":"Pending grocer","amount":-99}]}\n' > "$SUP/2026-01-01_2026-01-31.json"
printf '{"connection":"examplebank","account":"1234.56.7890w","from":"2026-01-15","to":"2026-01-31","fetchedAt":"2026-01-31T10:00:00.000Z","transactions":[{"id":"t2b","account":"1234.56.7890w","date":"2026-01-16","text":"Grocer","amount":-99.5}]}\n' > "$SUP/2026-01-15_2026-01-31.json"
touch -d '2026-02-01 12:00' "$SUP/2026-01-01_2026-01-31.json"  # newer mtime, older fetchedAt
touch -d '2026-01-31 12:00' "$SUP/2026-01-15_2026-01-31.json"
check 'bank transactions: newer fetch supersedes older rows in its period' 't1 Bakery,t2b Grocer' \
    "$(bankReq "$BANK" GET 'transactions?connection=examplebank&account=1234.56.7890w' | bankBody | jq -r '[.transactions[] | "\(.id) \(.text)"] | sort | join(",")')"
check 'bank transactions: fetches newest fetchedAt first' '2026-01-15 2026-01-01' \
    "$(bankReq "$BANK" GET 'transactions?connection=examplebank&account=1234.56.7890w' | bankBody | jq -r '[.fetches[].from] | join(" ")')"
# A newer wide fetch with only recent rows (the bank keeps N years) covers only
# from its earliest row: the older real row stays.
SHORT="$TMP/data/bank/transactions/examplebank/1234.56.7890u"
mkdir -p "$SHORT"
printf '{"connection":"examplebank","account":"1234.56.7890u","from":"2026-01-01","to":"2026-01-31","fetchedAt":"2026-01-31T10:00:00.000Z","transactions":[{"id":"o1","account":"1234.56.7890u","date":"2026-01-10","text":"Older real row","amount":-10}]}\n' > "$SHORT/2026-01-01_2026-01-31.json"
printf '{"connection":"examplebank","account":"1234.56.7890u","from":"2000-01-01","to":"2026-03-31","fetchedAt":"2026-03-31T10:00:00.000Z","transactions":[{"id":"n1","account":"1234.56.7890u","date":"2026-03-10","text":"Recent row","amount":-20}]}\n' > "$SHORT/2000-01-01_2026-03-31.json"
check 'bank transactions: a short newer fetch hides no older rows' 'n1,o1' \
    "$(bankReq "$BANK" GET 'transactions?connection=examplebank&account=1234.56.7890u' | bankBody | jq -r '[.transactions[].id] | sort | join(",")')"

# Fetch status per account (GET fetches), from the files above.
DONE="$TMP/data/bank/transactions/examplebank/1234.56.7890v"
mkdir -p "$DONE"
TODAY="$(date -u +%F)"
printf '{"connection":"examplebank","account":"1234.56.7890v","from":"2000-01-01","to":"%s","fetchedAt":"%s","transactions":[]}\n' "$TODAY" "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" > "$DONE/2000-01-01_$TODAY.json"
R="$(bankReq "$BANK" GET 'fetches?connection=examplebank')"
check 'bank fetches -> 200' 200 "$(echo "$R" | bankCode)"
check 'bank fetches: accounts with files (symlinked dir skipped)' '1234.56.7890u 1234.56.7890v 1234.56.7890w 1234.56.7890x 1234.56.7890y 1234.56.7890z' \
    "$(echo "$R" | bankBody | jq -r '.accounts | keys | join(" ")')"
check 'bank fetches: today' "$TODAY" "$(echo "$R" | bankBody | jq -r .today)"
check 'bank fetches: coverage, history, last fetch' '2026-01-01 2026-01-31 false 2026-01-31T10:00:00.000Z' \
    "$(echo "$R" | bankBody | jq -r '.accounts["1234.56.7890w"] | "\(.coverage[0].from) \(.coverage[0].to) \(.historyComplete) \(.lastFetchedAt)"')"
check 'bank fetches: missing = history before + after, without the settle window' "2000-01-01 2025-12-31,2026-02-01 $(date -u -d '31 days ago' +%F)" \
    "$(echo "$R" | bankBody | jq -r '.accounts["1234.56.7890w"].missing | map("\(.from) \(.to)") | join(",")')"
check 'bank fetches: complete history, nothing missing' 'true 0 0' \
    "$(echo "$R" | bankBody | jq -r '.accounts["1234.56.7890v"] | "\(.historyComplete) \(.missing | length) \(.fetches[0].count)"')"
check 'bank fetches: name-only file gets its period from the name' '2026-01-01 2026-01-31' \
    "$(echo "$R" | bankBody | jq -r '.accounts["1234.56.7890x"].fetches | map("\(.from) \(.to)") | join(",")')"
check 'bank fetches: unknown connection -> no accounts' '{}' "$(bankReq "$BANK" GET 'fetches?connection=nobank' | bankBody | jq -c .accounts)"
check 'bank fetches: connection ../x -> 400' 400 "$(bankReq "$BANK" GET 'fetches?connection=../x' | bankCode)"
check 'bank fetches: device without banking -> 403' 403 "$(bankReq "$HARNESS" GET 'fetches?connection=examplebank' | bankCode)"

# Account list (GET accounts): saved accounts job result + configured (mock worker) + file-only accounts.
accNums() { bankBody | jq -r '[.accounts[] | "\(.number):\(.configured):\(.fetched)"] | join(" ")'; }
FILEONLY='1234.56.7890u:false:false 1234.56.7890v:false:false 1234.56.7890w:false:false 1234.56.7890x:false:false 1234.56.7890y:false:false 1234.56.7890z:false:false'
# The mock worker's config ignores 1234.56.7890z (left out while the worker answers) and has 1234.56.78904 without a name or subject.
FILEONLY_UP="${FILEONLY% 1234.56.7890z:false:false}"
R="$(bankReq "$BANK" GET 'accounts?connection=examplebank')"
check 'bank accounts, no saved file -> 200, configured then file-only (ignored left out)' "200 1234.56.78901:true:false 1234.56.78902:true:false 1234.56.78903:true:false 1234.56.78904:true:false $FILEONLY_UP null null" \
    "$(echo "$R" | bankCode) $(echo "$R" | accNums) $(echo "$R" | bankBody | jq -r '"\(.fetchedAt) \(.configuredUnknown)"')"
check 'bank accounts: configured name, subject, paysEfaktura; file-only name null' 'Fake firma regninger firma true null' \
    "$(echo "$R" | bankBody | jq -r '"\(.accounts[2].name) \(.accounts[2].subject) \(.accounts[2].paysEfaktura) \(.accounts[4].name)"')"
check 'bank accounts: a configured account without a subject has none (the app says "no subject")' '1234.56.78904 null null' \
    "$(echo "$R" | bankBody | jq -r '.accounts[3] | "\(.number) \(.name) \(.subject)"')"
mkdir -p "$TMP/data/bank/accounts"
printf '{"connection":"examplebank","fetchedAt":"2026-12-01T10:00:00.000Z","accounts":[{"number":"1234.56.78902","name":"Fake firma drift","subject":"firma","balance":2500.5,"currency":"NOK"},{"number":"1234.56.7890x","name":"Fake extra","subject":"privat","balance":-12,"currency":"NOK"}]}\n' \
    > "$TMP/data/bank/accounts/examplebank.json"
R="$(bankReq "$BANK" GET 'accounts?connection=examplebank')"
check 'bank accounts, saved file: its order first, then configured, then file-only' \
    "1234.56.78902:true:true 1234.56.7890x:false:true 1234.56.78901:true:false 1234.56.78903:true:false 1234.56.78904:true:false ${FILEONLY_UP/1234.56.7890x:false:false /}" "$(echo "$R" | accNums)"
check 'bank accounts: balance and fetchedAt from the saved file' '2500.5 NOK 2026-12-01T10:00:00.000Z' "$(echo "$R" | bankBody | jq -r '"\(.accounts[0].balance) \(.accounts[0].currency) \(.fetchedAt)"')"
docker network disconnect "$TEST_NET" "$MOCK_CONTAINER" > /dev/null
R="$(bankReq "$BANK" GET 'accounts?connection=examplebank')"
docker network connect "$TEST_NET" "$MOCK_CONTAINER" > /dev/null
check 'bank accounts, worker down -> 200, saved + file-only, configuredUnknown' "200 1234.56.78902:false:true 1234.56.7890x:false:true ${FILEONLY/1234.56.7890x:false:false /} true" \
    "$(echo "$R" | bankCode) $(echo "$R" | accNums) $(echo "$R" | bankBody | jq -r .configuredUnknown)"
check 'bank accounts: unknown connection -> empty' '[] null' "$(bankReq "$BANK" GET 'accounts?connection=nobank' | bankBody | jq -c '.accounts, .fetchedAt' | tr '\n' ' ' | sed 's/ $//')"
cp "$TMP/data/bank/accounts/examplebank.json" "$TMP/data/outside-accounts.json"
ln -sfn /data/outside-accounts.json "$TMP/data/bank/accounts/linkbank.json"
check 'bank accounts: symlinked saved file is not read' 'null' "$(bankReq "$BANK" GET 'accounts?connection=linkbank' | bankBody | jq -c .fetchedAt)"
check 'bank accounts: connection ../x -> 400' 400 "$(bankReq "$BANK" GET 'accounts?connection=../x' | bankCode)"
check 'bank accounts: device without banking -> 403' 403 "$(bankReq "$HARNESS" GET 'accounts?connection=examplebank' | bankCode)"
check 'bank audit: accounts-read with counts only' '{"accounts":9,"fetched":2,"workerUp":true}' \
    "$(bankReq "$BANK" GET 'audit?limit=50' | bankBody | jq -c '[.entries[] | select(.action == "accounts-read" and .connection == "examplebank" and .details.workerUp == true)][0].details')"
check 'bank job: sync -> 200' '200 sync' "$(R="$(bankReq "$BANK" POST job '{"connection":"examplebank","action":"sync"}')"; echo "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .action)")"

check 'bank job: efaktura -> 200' '200 efaktura' "$(R="$(bankReq "$BANK" POST job '{"connection":"examplebank","action":"efaktura"}')"; echo "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .action)")"

# eFaktura: inbox folders as the worker writes them (made-up data), filed by rules and
# picked subjects; rules in bank/efaktura-rules.md of the test repo. Every invoice is a
# folder: inbox/<c>/<id>/, filed [<category>/]<subject>/<yyyy>/[NOT-PAID - ]<due> - <amount> kr - <sender>/.
INV="$TMP/data/bank/invoices"
EX="$INV/inbox/examplebank"
mkdir -p "$EX"
efMeta() { # id, sender name, orgNo json, dueDate, kind
    mkdir -p "$EX/$1"
    jq -n --arg id "$1" --arg s "$2" --argjson o "$3" --arg d "$4" --arg k "$5" \
        '{connection:"examplebank", eInvoiceId:$id, sender:{name:$s, orgNo:$o}, amount:1234.5, currency:"NOK", dueDate:$d, kid:"0000000012345", creditAccount:"1234.56.78990", status:"UNPAID", documentType:"INVOICE", source:{host:"fakebank.test", kind:$k}, savedAt:"2026-12-07T12:00:00.000Z", subject:null, subjectBy:null}' \
        > "$EX/$1/metadata.json"
}
originRules() { git --git-dir="$TMP/origin.git" show main:bank/efaktura-rules.md 2> /dev/null; }
mkdir -p "$EX/ef-1" "$EX/ef-2"
printf '%%PDF-1.4 fake invoice\n' > "$EX/ef-1/faktura.pdf"
efMeta ef-1 'Fake Strøm AS' '"999999991"' 2026-12-20 pdf
base64 -d > "$EX/ef-2/faktura.png" <<< 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
printf '<html><body>Fake hotel page<script>alert(1)</script></body></html>' > "$EX/ef-2/faktura.html"
efMeta ef-2 'Fake Ukjent AS' null 2026-12-21 none
check 'efakturas: device without banking -> 403' 403 "$(bankReq "$HARNESS" GET 'efakturas?connection=examplebank' | bankCode)"
check 'efakturas: bad connection -> 400' 400 "$(bankReq "$BANK" GET 'efakturas?connection=../x' | bankCode)"
R="$(bankReq "$BANK" GET 'efakturas?connection=examplebank')"
check 'efakturas -> 200' 200 "$(echo "$R" | bankCode)"
check 'efakturas: no rules file, nothing filed; newest due first' '0 ef-2,ef-1' "$(echo "$R" | bankBody | jq -r '"\(.filedNow) \([.invoices[].eInvoiceId] | join(","))"')"
check 'efakturas: fields' 'Fake Strøm AS 999999991 1234.5 pdf false pdf null' "$(echo "$R" | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-1") | "\(.sender.name) \(.sender.orgNo) \(.amount) \(.source.kind) \(.filed) \(.documents | join(",")) \(.payFrom)"')"
check 'efakturas: no subject yet' 'No subject yet' "$(echo "$R" | bankBody | jq -r '.invoices[0].payFromProblem')"
check 'efakturas: none documents png first' 'png,html' "$(echo "$R" | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-2") | .documents | join(",")')"

# Document streaming.
docReq() { curl -s -o "$TMP/doc.out" -D "$TMP/doc.headers" -w '%{http_code} %{content_type}' -H "Authorization: bearer $1" "$BASE/api/bank/invoice/$2"; }
check 'document: pdf inline' '200 application/pdf %PDF' "$(docReq "$BANK" examplebank/ef-1/document) $(head -c 4 "$TMP/doc.out")"
check 'document: inline disposition' 1 "$(grep -ci '^content-disposition: inline; filename="ef-1.pdf"' "$TMP/doc.headers")"
check 'document: none -> png by default' '200 image/png' "$(docReq "$BANK" examplebank/ef-2/document)"
check 'document: html on request' '200 text/html; charset=utf-8' "$(docReq "$BANK" 'examplebank/ef-2/document?format=html')"
check 'document: html has a CSP sandbox' 1 "$(grep -ci "^content-security-policy: sandbox; default-src 'none'" "$TMP/doc.headers")"
check 'document: nosniff' 1 "$(grep -ci '^x-content-type-options: nosniff' "$TMP/doc.headers")"
check 'document: format not saved -> 404' 404 "$(docReq "$BANK" 'examplebank/ef-1/document?format=png' | cut -d' ' -f1)"
check 'document: bad format -> 400' 400 "$(docReq "$BANK" 'examplebank/ef-1/document?format=../x' | cut -d' ' -f1)"
check 'document: unknown id -> 404' 404 "$(docReq "$BANK" examplebank/nope/document | cut -d' ' -f1)"
check 'document: traversal in id -> 404' 404 "$(docReq "$BANK" 'examplebank/..%2F..%2Fstate/document' | cut -d' ' -f1)"
check 'document: traversal in connection -> 404' 404 "$(docReq "$BANK" '../ef-1/document' | cut -d' ' -f1)"
check 'document: device without banking -> 403' 403 "$(docReq "$HARNESS" examplebank/ef-1/document | cut -d' ' -f1)"
check 'document: oauth device -> 403' 403 "$(docReq "$OAUTH" examplebank/ef-1/document | cut -d' ' -f1)"
mkdir -p "$TMP/data/outside-inbox/ef-9"; printf '%%PDF outside\n' > "$TMP/data/outside-inbox/ef-9/faktura.pdf"
jq '.eInvoiceId = "ef-9"' "$EX/ef-1/metadata.json" > "$TMP/data/outside-inbox/ef-9/metadata.json"
ln -sfn /data/outside-inbox "$INV/inbox/linkbank"
ln -sfn /data/outside-inbox/ef-9 "$EX/ef-9"
check 'document: symlinked inbox folder not served' 404 "$(docReq "$BANK" examplebank/ef-9/document | cut -d' ' -f1)"
check 'document: symlinked connection dir not served' 404 "$(docReq "$BANK" linkbank/ef-9/document | cut -d' ' -f1)"
check 'efakturas: symlinked inbox folder not listed' 'ef-2,ef-1' "$(bankReq "$BANK" GET 'efakturas?connection=examplebank' | bankBody | jq -r '[.invoices[].eInvoiceId] | join(",")')"
rm "$EX/ef-9"

# Picking a subject (moves the folder), remembering it (rules file in the repo).
N1='NOT-PAID - 2026-12-20 - 1 234,50 kr - Fake Strøm AS'
N2='NOT-PAID - 2026-12-21 - 1 234,50 kr - Fake Ukjent AS'
subj() { bankReq "$1" POST "invoice/examplebank/$2/subject" "$3"; }
check 'subject: bad subject -> 400' 400 "$(subj "$BANK" ef-1 '{"subject":"../inbox"}' | bankCode)"
check 'subject: remember not bool -> 400' 400 "$(subj "$BANK" ef-1 '{"subject":"firma","remember":"yes"}' | bankCode)"
check 'subject: unknown id -> 404' 404 "$(subj "$BANK" nope '{"subject":"firma"}' | bankCode)"
check 'subject: traversal -> 404' 404 "$(subj "$BANK" '..%2Fx' '{"subject":"firma"}' | bankCode)"
check 'subject: device without banking -> 403' 403 "$(subj "$HARNESS" ef-1 '{"subject":"firma"}' | bankCode)"
R="$(subj "$BANK" ef-1 '{"subject":"firma"}')"
check 'subject: picked -> 200, filed, paid from the paysEfaktura firma account' '200 firma picked true 1234.56.78903 Fake firma regninger false' \
    "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '.invoice | "\(.subject) \(.subjectBy) \(.filed) \(.payFrom.number) \(.payFrom.name)"') $(echo "$R" | bankBody | jq -r .remembered)"
check 'subject: folder moved, named "NOT-PAID - <due> - <amount> kr - <sender>"' "firma/2026/$N1/faktura.pdf firma/2026/$N1/metadata.json" "$(cd "$INV" && find firma -type f | sort | tr '\n' ' ' | sed 's/ $//')"
check 'subject: inbox copy gone' 0 "$(ls "$EX" | grep -c '^ef-1$')"
check 'subject: filed metadata' 'firma picked examplebank ef-1 pdf' "$(jq -r '"\(.subject) \(.subjectBy) \(.connection) \(.eInvoiceId) \(.source.kind)"' "$INV/firma/2026/$N1/metadata.json")"
check 'subject: no rules file without remember' '' "$(originRules)"
check 'document: filed pdf still served' '200 application/pdf' "$(docReq "$BANK" examplebank/ef-1/document)"
R="$(subj "$BANK" ef-2 '{"subject":"firma2","remember":true}')"
check 'subject: remember -> 200, firma2 pays from the other bank' '200 true otherbank 1234.56.78906 null' "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '"\(.remembered) \(.invoice.payFrom.connection) \(.invoice.payFrom.number) \(.invoice.payFromProblem)"')"
check 'subject: rules file created in the repo (with the Folder column)' '|  | Fake Ukjent AS | firma2 | |' "$(originRules | tail -1)"
check 'subject: rules commit message' 'eFaktura rule: Fake Ukjent AS → firma2' "$(git --git-dir="$TMP/origin.git" log -1 --format=%s main)"
check 'subject: no invoice data in the repo' 0 "$(originRules | grep -c -E '1234|0000000012345')"
R="$(subj "$BANK" ef-1 '{"subject":"privat","remember":true}')"
check 'subject: re-pick of a filed invoice moves it' '200 privat 1234.56.78901' "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '"\(.invoice.subject) \(.invoice.payFrom.number)"')"
check 'subject: remember adds a row with the org no' '| 999999991 | Fake Strøm AS | privat | |' "$(originRules | tail -1)"
check 'subject: re-pick same subject = no change' 'false' "$(subj "$BANK" ef-1 '{"subject":"privat"}' | bankBody | jq -r .changed)"
R="$(subj "$BANK" ef-1 '{"subject":"firma","remember":true}')"
check 'subject: remember replaces the sender row' '1 | 999999991 | Fake Strøm AS | firma | |' "$(originRules | grep -c 999999991) $(originRules | grep 999999991)"
# A new eFaktura from a remembered sender is filed by the rule when listed.
mkdir -p "$EX/ef-3"; printf '%%PDF-1.4 fake invoice 3\n' > "$EX/ef-3/faktura.pdf"
efMeta ef-3 'fake ukjent as' null 2027-01-05 pdf
R="$(bankReq "$BANK" GET 'efakturas?connection=examplebank')"
check 'efakturas: filed by rule when listed' '1 firma2 rule true' "$(echo "$R" | bankBody | jq -r '"\(.filedNow) \(.invoices[0].subject) \(.invoices[0].subjectBy) \(.invoices[0].filed)"')"
check 'efakturas: rule-filed folder in place (sender as the bank wrote it)' 1 "$(test -f "$INV/firma2/2027/NOT-PAID - 2027-01-05 - 1 234,50 kr - fake ukjent as/faktura.pdf" && echo 1)"
check 'efakturas: picked one not overridden' 'firma picked' "$(echo "$R" | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-1") | "\(.subject) \(.subjectBy)"')"
# A filed kind-none copy is replaced when the worker saves a better one into the inbox.
rm -rf "$EX/ef-2"; mkdir -p "$EX/ef-2"; printf '%%PDF-1.4 fake invoice 2 better\n' > "$EX/ef-2/faktura.pdf"
efMeta ef-2 'Fake Ukjent AS' null 2026-12-21 pdf
R="$(bankReq "$BANK" GET 'efakturas?connection=examplebank')"
check 'efakturas: none replaced by the better copy' 'firma2 picked pdf pdf' "$(echo "$R" | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-2") | "\(.subject) \(.subjectBy) \(.source.kind) \(.documents | join(","))"')"
check 'efakturas: old png/html gone, same folder name' 'faktura.pdf metadata.json' "$(ls "$INV/firma2/2026/$N2" | sort | tr '\n' ' ' | sed 's/ $//')"
# The bank's own status word never makes it paid; our payment (paidBy) does: NOT-PAID - goes.
check 'efakturas: paid false while UNPAID' 'false UNPAID' "$(echo "$R" | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-1") | "\(.paid) \(.status)"')"
EF1="$INV/firma/2026/$N1/metadata.json"
jq '.status = "Processed" | .statusAt = "2026-12-08T09:00:00.000Z"' "$EF1" > "$TMP/ef-1.json" && mv "$TMP/ef-1.json" "$EF1"
R="$(bankReq "$BANK" GET 'efakturas?connection=examplebank')"
check 'efakturas: bank status Processed alone -> still not paid, not renamed' 'false Processed true' "$(echo "$R" | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-1") | "\(.paid) \(.status)"') $(test -d "$INV/firma/2026/$N1" && echo true)"
jq '.paidBy = "personal-dashboard"' "$EF1" > "$TMP/ef-1.json" && mv "$TMP/ef-1.json" "$EF1"
R="$(bankReq "$BANK" GET 'efakturas?connection=examplebank')"
P1='2026-12-20 - 1 234,50 kr - Fake Strøm AS'
check 'efakturas: paid by us -> true, statusAt, still filed' 'true Processed 2026-12-08T09:00:00.000Z firma picked' "$(echo "$R" | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-1") | "\(.paid) \(.status) \(.statusAt) \(.subject) \(.subjectBy)"')"
check 'efakturas: paid -> the folder renamed without NOT-PAID -' "$P1" "$(ls "$INV/firma/2026/")"
check 'document: renamed pdf still served' '200 application/pdf' "$(docReq "$BANK" examplebank/ef-1/document)"
check 'efakturas: no rename again' "$P1" "$(bankReq "$BANK" GET 'efakturas?connection=examplebank' > /dev/null; ls "$INV/firma/2026/")"
check 'bank audit: renamed counted' 1 "$(bankReq "$BANK" GET 'audit?limit=50' | bankBody | jq '[.entries[] | select(.action == "efakturas-read" and .details.renamed == 1)] | length')"
# Corrupt metadata: reported, never moved.
mkdir -p "$EX/ef-4"; printf '{not json' > "$EX/ef-4/metadata.json"
check 'efakturas: corrupt metadata in attention' 'ef-4 inbox/examplebank/ef-4/metadata.json' "$(bankReq "$BANK" GET 'efakturas?connection=examplebank' | bankBody | jq -r '.attention[0] | "\(.eInvoiceId) \(.file)"')"
check 'subject: corrupt -> 409' 409 "$(subj "$BANK" ef-4 '{"subject":"firma"}' | bankCode)"
check 'document: corrupt -> 409' 409 "$(docReq "$BANK" examplebank/ef-4/document | cut -d' ' -f1)"
check 'bank audit: document 409 audited' 'refused ef-4' "$(bankReq "$BANK" GET 'audit?limit=50' | bankBody | jq -r '[.entries[] | select(.action == "invoice-document" and .outcome == "refused")][0] | "\(.outcome) \(.details.eInvoiceId)"')"
rm -rf "$EX/ef-4"
# Old layout leftovers (a JSON per invoice): listed under attention, nothing crashes or moves.
jq '.eInvoiceId = "ef-7"' "$INV/firma/2026/$P1/metadata.json" > "$EX/ef-7.json"; printf '%%PDF old\n' > "$EX/ef-7.pdf"
R="$(bankReq "$BANK" GET 'efakturas?connection=examplebank')"
check 'efakturas: old layout -> 200, attention "old layout: delete and fetch again"' '200 inbox/examplebank/ef-7.json old layout: delete and fetch again' \
    "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '.attention[] | select(.eInvoiceId == "ef-7") | "\(.file) \(.problem)"')"
check 'document: old layout not served' 404 "$(docReq "$BANK" examplebank/ef-7/document | cut -d' ' -f1)"
rm "$EX/ef-7.json" "$EX/ef-7.pdf"
# Several documents ("NN <title>.pdf" in the invoice's folder) and a category folder (the rule's 4th column).
mkdir -p "$EX/ef-5"
printf '%%PDF-1.4 main\n' > "$EX/ef-5/01 Faktura side.pdf"
printf '%%PDF-1.4 vilkar\n' > "$EX/ef-5/02 Vilkår.pdf"
efMeta ef-5 'Fake Strøm AS' '"999999991"' 2026-12-22 html-print
jq '.documents = [{file: "01 Faktura side.pdf", title: "Faktura side", kind: "html-print"}, {file: "02 Vilkår.pdf", title: "Vilkår", kind: "pdf"}]' \
    "$EX/ef-5/metadata.json" > "$TMP/ef-5.json" && mv "$TMP/ef-5.json" "$EX/ef-5/metadata.json"
rm -rf "$TMP/elsewhere"; git clone -q "$TMP/origin.git" "$TMP/elsewhere"
sed -i "s/^| 999999991 | Fake Strøm AS | firma |.*/| 999999991 | Fake Strøm AS | firma | kredittkort |/" "$TMP/elsewhere/bank/efaktura-rules.md"
git -C "$TMP/elsewhere" -c user.name=X -c user.email=x@example.com commit -q -am 'Folder' && git -C "$TMP/elsewhere" push -q origin main
R="$(bankReq "$BANK" GET 'efakturas?connection=examplebank')"
check 'efakturas: multi-document invoice filed under the rule folder, documentList (titles, no paths)' 'kredittkort firma pdf Faktura side|0|html-print,Vilkår|1|pdf' \
    "$(echo "$R" | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-5") | "\(.folder) \(.subject) \(.documents | join(",")) \([.documentList[] | "\(.title)|\(.index)|\(.kind)"] | join(","))"')"
check 'efakturas: the folder and its files on disk' '01 Faktura side.pdf|02 Vilkår.pdf|metadata.json' \
    "$(ls "$INV/kredittkort/firma/2026/NOT-PAID - 2026-12-22 - 1 234,50 kr - Fake Strøm AS" | sort | tr '\n' '|' | sed 's/|$//')"
check 'efakturas: no path in the list answer' 0 "$(echo "$R" | bankBody | grep -c -E '02 Vilk|kredittkort/')"
check 'document: doc=1 -> the second document' '200 application/pdf %PDF-1.4 vilkar' "$(docReq "$BANK" 'examplebank/ef-5/document?doc=1') $(cat "$TMP/doc.out")"
check 'document: default = the first document' '200 application/pdf %PDF-1.4 main' "$(docReq "$BANK" examplebank/ef-5/document) $(cat "$TMP/doc.out")"
check 'document: doc out of range -> 404' 404 "$(docReq "$BANK" 'examplebank/ef-5/document?doc=2' | cut -d' ' -f1)"
check 'document: bad doc -> 400' '400 400 400' "$(docReq "$BANK" 'examplebank/ef-5/document?doc=..%2Fx' | cut -d' ' -f1) $(docReq "$BANK" 'examplebank/ef-5/document?doc=01' | cut -d' ' -f1) $(docReq "$BANK" 'examplebank/ef-5/document?doc=1&format=png' | cut -d' ' -f1)"
R="$(bankReq "$BANK" GET 'efakturas?connection=examplebank')"
check 'efakturas: an already filed invoice of that sender moved into the folder on a later list' 'kredittkort true' \
    "$(echo "$R" | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-1") | .folder') $(test -f "$INV/kredittkort/firma/2026/$P1/faktura.pdf" && echo true)"
check 'subject: remember keeps the Folder cell' '| 999999991 | Fake Strøm AS | firma | kredittkort |' \
    "$(subj "$BANK" ef-1 '{"subject":"firma","remember":true}' > /dev/null; originRules | grep 999999991)"
check 'invoices dir: no index or log file (only .filing.lock)' '.filing.lock' "$(ls -A "$INV" | grep '^\.' | tr '\n' ' ' | sed 's/ $//')"
# Paying: payable per invoice (the worker's batch rules) and the connection's pay limits.
R="$(bankReq "$BANK" GET 'efakturas?connection=examplebank')"
check 'efakturas: payLimits from the worker (canPay: feature payments; default limits)' '{"canPay":true,"maxPaymentNok":50000,"maxBatchNok":100000,"maxBatch":20,"canPayManual":true,"canPayMessage":false}' "$(echo "$R" | bankBody | jq -c .payLimits.examplebank)"
check 'efakturas: payable / reasons' 'ef-1 false Already paid.|ef-2 false otherbank cannot pay eFakturas from Personal Dashboard yet.|ef-5 true null' \
    "$(echo "$R" | bankBody | jq -r '[.invoices[] | select(.eInvoiceId == "ef-1" or .eInvoiceId == "ef-2" or .eInvoiceId == "ef-5") | "\(.eInvoiceId) \(.payable) \(.notPayableReason)"] | sort | join("|")')"
# One list across banks: no connection = every bank; ?connection= = what that bank listed (saved it, or metadata banks).
EF2="$(grep -l '"eInvoiceId": *"ef-2"' -r "$INV" --include=metadata.json | grep -v '/inbox/')"
jq '.banks = {otherbank: {seenAt: "2026-12-08T10:00:00.000Z", status: "UNPAID", sender: .sender, amount: .amount, currency: .currency, dueDate: .dueDate, kid: .kid, creditAccount: .creditAccount, documentType: .documentType}}' \
    "$EF2" > "$TMP/ef-2.json" && mv "$TMP/ef-2.json" "$EF2"
R="$(bankReq "$BANK" GET 'efakturas')"
check 'efakturas: no connection -> 200, all banks' '200 null ef-1,ef-2,ef-3,ef-5' "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '"\(.connection) \([.invoices[].eInvoiceId] | sort | join(","))"')"
check 'bank audit: efakturas-read without a connection has none' 'null 4' "$(bankReq "$BANK" GET 'audit?limit=50' | bankBody | jq -r '[.entries[] | select(.action == "efakturas-read")][0] | "\(.connection) \(.details.invoices)"')"
check 'efakturas: banks (saving bank synthesized first) and no bankMismatch' 'examplebank,otherbank 0' "$(echo "$R" | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-2") | "\(.banks | keys_unsorted | join(",")) \(.bankMismatch | length)"')"
check 'efakturas: payLimits per connection' 'true false' "$(echo "$R" | bankBody | jq -r '"\(.payLimits.examplebank.canPay) \(.payLimits.otherbank.canPay)"')"
R="$(bankReq "$BANK" GET 'efakturas?connection=otherbank')"
check 'efakturas: ?connection=otherbank lists only what otherbank listed' '200 otherbank ef-2 examplebank' "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '"\(.connection) \([.invoices[].eInvoiceId] | join(",")) \(.invoices[0].connection)"')"
jq '.banks.otherbank.amount = 99' "$EF2" > "$TMP/ef-2.json" && mv "$TMP/ef-2.json" "$EF2"
check 'efakturas: the banks disagree -> bankMismatch' 'amount 1234.5 99' "$(bankReq "$BANK" GET 'efakturas' | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-2") | .bankMismatch[] | "\(.field) \(.values.examplebank) \(.values.otherbank)"')"
check 'efakturas: the banks disagree -> not payable (before the pay-from bank)' 'false The banks disagree on amount: check the invoice in each bank.' "$(bankReq "$BANK" GET 'efakturas' | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-2") | "\(.payable) \(.notPayableReason)"')"
# Agree again, so nothing below depends on that amount.
jq '.banks.otherbank.amount = .amount' "$EF2" > "$TMP/ef-2.json" && mv "$TMP/ef-2.json" "$EF2"
# A payment of ef-5 whose result is unknown (the worker's marker): not payable; released by hand after checking the bank.
EF5="$INV/kredittkort/firma/2026/NOT-PAID - 2026-12-22 - 1 234,50 kr - Fake Strøm AS/metadata.json"
STARTED="$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%S.000Z)"
jq --arg j "$JOB" --arg s "$STARTED" '.payment = {state: "signing", bundleId: "fake-bundle-1", startedAt: $s, jobId: $j, fromAccount: "1234.56.78903", toAccount: "12345678990", amount: 1234.5, kid: "0000000012345", paymentDate: "2026-12-22"}' \
    "$EF5" > "$TMP/ef-5.json" && mv "$TMP/ef-5.json" "$EF5"
R="$(bankReq "$BANK" GET 'efakturas?connection=examplebank')"
check 'efakturas: unknown payment -> not payable, the marker shown' "false signing A payment of this invoice was started $STARTED and its result is unknown: check the bank's outgoing payments." \
    "$(echo "$R" | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-5") | "\(.payable) \(.payment.state) \(.notPayableReason)"')"
clearReq() { bankReq "$1" POST "invoice/examplebank/$2/payment-clear" "$3"; }
check 'payment-clear: confirm must be the eInvoiceId -> 400' '400 400' "$(clearReq "$BANK" ef-5 '{}' | bankCode) $(clearReq "$BANK" ef-5 '{"confirm":"ef-1"}' | bankCode)"
check 'payment-clear: device without banking -> 403' 403 "$(clearReq "$HARNESS" ef-5 '{"confirm":"ef-5"}' | bankCode)"
check 'payment-clear: oauth device -> 403' 403 "$(clearReq "$OAUTH" ef-5 '{"confirm":"ef-5"}' | bankCode)"
check 'payment-clear: unknown invoice -> 404' 404 "$(clearReq "$BANK" nope '{"confirm":"nope"}' | bankCode)"
check 'payment-clear: no unknown payment (ef-2) -> 409' 409 "$(clearReq "$BANK" ef-2 '{"confirm":"ef-2"}' | bankCode)"
R="$(clearReq "$BANK" ef-5 '{"confirm":"ef-5"}')"
check 'payment-clear: the job that started it is still running -> 409' '409 The payment job is still running: wait for it to end.' "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error)"
check 'payment-clear: nothing written while refused' signing "$(jq -r .payment.state "$EF5")"
jq '.payment.jobId = "job-long-gone"' "$EF5" > "$TMP/ef-5.json" && mv "$TMP/ef-5.json" "$EF5"
# The job is over, but the tab may still have finished BankID: a receipt check after the settle time first.
R="$(clearReq "$BANK" ef-5 '{"confirm":"ef-5"}')"
check 'payment-clear: no receipt check since it could have completed -> 409 wait' "409 Wait: the bank's receipt has not been checked since the payment could have completed. Run Fetch eFaktura (it checks open payments), then check the bank's outgoing payments." "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error)"
jq --arg s "$(date -u -d '2 min ago' +%Y-%m-%dT%H:%M:%S.000Z)" '.payment.startedAt = $s | .payment.receiptCheckedAt = $s' "$EF5" > "$TMP/ef-5.json" && mv "$TMP/ef-5.json" "$EF5"
R="$(clearReq "$BANK" ef-5 '{"confirm":"ef-5"}')"
check 'payment-clear: started 2 min ago -> 409 wait' '409 Wait: the payment started 2 min ago' "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error | cut -d' ' -f1-7)"
jq --arg s "$STARTED" --arg c "$(date -u -d '1 min ago' +%Y-%m-%dT%H:%M:%S.000Z)" '.payment.startedAt = $s | .payment.receiptCheckedAt = $c' "$EF5" > "$TMP/ef-5.json" && mv "$TMP/ef-5.json" "$EF5"
check 'payment-clear: refusals wrote nothing' signing "$(jq -r .payment.state "$EF5")"
R="$(clearReq "$BANK" ef-5 '{"confirm":"ef-5"}')"
check 'payment-clear -> 200, payable again' '200 true cleared Bank device (bbbbbbbb)' "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '.invoice | "\(.payable) \(.payment.state) \(.payment.clearedBy)"')"
check 'payment-clear: on disk (state, from, bundle kept), not renamed' 'cleared signing fake-bundle-1' "$(jq -r '"\(.payment.state) \(.payment.clearedFrom) \(.payment.bundleId)"' "$EF5")"
check 'payment-clear: again -> 409' 409 "$(clearReq "$BANK" ef-5 '{"confirm":"ef-5"}' | bankCode)"
check 'bank audit: payment-clear audited (ids, device), no amount or KID' 'ok ef-5 fake-bundle-1 Bank device (bbbbbbbb) 0' \
    "$(bankReq "$BANK" GET 'audit?limit=50' | bankBody | jq -r '[.entries[] | select(.action == "payment-clear" and .outcome == "ok")][0] | "\(.outcome) \(.details.eInvoiceId) \(.details.bundleId) \(.device) \(tojson | test("1234\\.5|0000000012345") | if . then 1 else 0 end)"')"
check 'invoices dir: still no stray file after the release' '.filing.lock' "$(ls -A "$INV" | grep '^\.' | tr '\n' ' ' | sed 's/ $//')"
# Pay-from: the owner chooses the account that pays (any bank, a candidate; metadata only).
pfReq() { bankReq "$1" POST "invoice/examplebank/$2/pay-from" "$3"; }
check 'pay-from: options of ef-5 (every firma account, default marked)' 'examplebank 1234.56.78902 false|examplebank 1234.56.78903 true' \
    "$(bankReq "$BANK" GET 'efakturas' | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-5") | [.payFromOptions[] | "\(.connection) \(.number) \(.default)"] | join("|")')"
R="$(pfReq "$BANK" ef-5 '{"account":{"connection":"examplebank","number":"12345678902"}}')"
check 'pay-from: set to another firma account -> 200, chosen, still payable' '200 examplebank 1234.56.78902 true true' \
    "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '.invoice | "\(.payFrom.connection) \(.payFrom.number) \(.payFrom.chosen) \(.payable)"')"
check 'pay-from: on disk the config number, same folder' '{"connection":"examplebank","number":"1234.56.78902"}' "$(jq -c .payFromAccount "$EF5")"
check 'pay-from: not a candidate (otherbank firma2 for a firma invoice) -> 400' 400 "$(pfReq "$BANK" ef-5 '{"account":{"connection":"otherbank","number":"1234.56.78906"}}' | bankCode)"
check 'pay-from: bad body -> 400' '400 400 400' "$(pfReq "$BANK" ef-5 '{}' | bankCode) $(pfReq "$BANK" ef-5 '{"account":{"connection":"../x","number":"1"}}' | bankCode) $(pfReq "$BANK" ef-5 '{"account":"examplebank"}' | bankCode)"
check 'pay-from: not filed / unknown -> 404' 404 "$(pfReq "$BANK" nope '{"account":null}' | bankCode)"
check 'pay-from: device without banking -> 403' 403 "$(pfReq "$HARNESS" ef-5 '{"account":null}' | bankCode)"
check 'pay-from: oauth device (locked) -> 403' 403 "$(pfReq "$OAUTH" ef-5 '{"account":null}' | bankCode)"
R="$(pfReq "$BANK" ef-5 '{"account":null}')"
check 'pay-from: null -> default again (removed on disk)' '200 1234.56.78903 false true null null' \
    "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '.invoice | "\(.payFrom.number) \(.payFrom.chosen) \(.payable) \(.notPayableReason)"') $(jq -c .payFromAccount "$EF5")"
R="$(pfReq "$BANK" ef-2 '{"account":{"connection":"otherbank","number":"1234.56.78906"}}')"
check 'pay-from: set to otherbank account -> 200, payFrom.connection otherbank, not payable (no payments)' '200 otherbank true false otherbank cannot pay eFakturas from Personal Dashboard yet.' \
    "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '.invoice | "\(.payFrom.connection) \(.payFrom.chosen) \(.payable) \(.notPayableReason)"')"
check 'pay-from: null on ef-2 -> 200' '200 false' "$(R="$(pfReq "$BANK" ef-2 '{"account":null}')"; echo "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .invoice.payFrom.chosen)")"
check 'bank audit: invoice-pay-from (id, chosen connection), no account numbers' 'ok ef-2 otherbank 0' \
    "$(bankReq "$BANK" GET 'audit?limit=50' | bankBody | jq -r '[.entries[] | select(.action == "invoice-pay-from" and .outcome == "ok" and .details.payFromConnection != null)][0] | "\(.outcome) \(.details.eInvoiceId) \(.details.payFromConnection) \(tojson | test("1234\\.56|12345678") | if . then 1 else 0 end)"')"
# Worker down: the list still works, payFrom says why.
docker network disconnect "$TEST_NET" "$MOCK_CONTAINER" > /dev/null
R="$(bankReq "$BANK" GET 'efakturas?connection=examplebank')"
check 'efakturas: worker down -> 200, payFrom null with the reason' '200 null Bank worker unreachable' "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-1") | "\(.payFrom) \(.payFromProblem)"')"
check 'efakturas: worker down -> nothing payable, payLimits {}' 'false Bank worker unreachable. {}' "$(echo "$R" | bankBody | jq -c -r '(.invoices[] | select(.eInvoiceId == "ef-5") | "\(.payable) \(.notPayableReason)") + " \(.payLimits | tojson)"')"
docker network connect "$TEST_NET" "$MOCK_CONTAINER" > /dev/null
# The counterpart of payment-clear: the owner saw in the bank that it WAS paid (payment-paid).
jq --arg j "$JOB" --arg s "$(date -u -d '2 min ago' +%Y-%m-%dT%H:%M:%S.000Z)" '.payment = {state: "signing", connection: "otherbank", bundleId: "fake-bundle-2", startedAt: $s, jobId: $j, fromAccount: "1234.56.78903", toAccount: "12345678990", amount: 1234.5, kid: "0000000012345", paymentDate: "2026-12-22"}' \
    "$EF5" > "$TMP/ef-5.json" && mv "$TMP/ef-5.json" "$EF5"
paidReq() { bankReq "$1" POST "invoice/examplebank/$2/payment-paid" "$3"; }
check 'payment-paid: confirm must be the eInvoiceId -> 400' '400 400' "$(paidReq "$BANK" ef-5 '{}' | bankCode) $(paidReq "$BANK" ef-5 '{"confirm":"ef-1"}' | bankCode)"
check 'payment-paid: device without banking -> 403' 403 "$(paidReq "$HARNESS" ef-5 '{"confirm":"ef-5"}' | bankCode)"
check 'payment-paid: oauth device -> 403' "403 Banking is only available in the Personal Dashboard app." "$(R="$(paidReq "$OAUTH" ef-5 '{"confirm":"ef-5"}')"; echo "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error)")"
check 'payment-paid: unknown invoice -> 404' 404 "$(paidReq "$BANK" nope '{"confirm":"nope"}' | bankCode)"
check 'payment-paid: no unknown payment (ef-2) -> 409' 409 "$(paidReq "$BANK" ef-2 '{"confirm":"ef-2"}' | bankCode)"
R="$(paidReq "$BANK" ef-5 '{"confirm":"ef-5"}')"
check 'payment-paid: the job that started it is still running -> 409' '409 The payment job is still running: wait for it to end.' "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error)"
docker network disconnect "$TEST_NET" "$MOCK_CONTAINER" > /dev/null
R="$(paidReq "$BANK" ef-5 '{"confirm":"ef-5"}')"
docker network connect "$TEST_NET" "$MOCK_CONTAINER" > /dev/null
check 'payment-paid: worker cannot say whether the job ended -> 503' '503 The bank worker could not say whether the payment job has ended: try again later.' "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error)"
check 'payment-paid: refusals wrote nothing' 'signing null' "$(jq -r '"\(.payment.state) \(.paidBy)"' "$EF5")"
jq '.payment.jobId = "job-long-gone"' "$EF5" > "$TMP/ef-5.json" && mv "$TMP/ef-5.json" "$EF5"
# No settle wait or receipt check needed (started 2 min ago, never checked): marking paid never allows a second payment.
R="$(paidReq "$BANK" ef-5 '{"confirm":"ef-5"}')"
check 'payment-paid -> 200, paid, not payable, marker completed by the owner' '200 true false completed owner Bank device (bbbbbbbb) true' \
    "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '.invoice | "\(.paid) \(.payable) \(.payment.state) \(.payment.resolvedBy) \(.payment.resolvedByDevice) \(.paidAt != null)"')"
check 'payment-paid: on disk (paidBy, paidAt, from, bundle kept)' 'personal-dashboard true signing fake-bundle-2 true' \
    "$(jq -r '"\(.paidBy) \(.paidAt != null) \(.payment.markedPaidFrom) \(.payment.bundleId) \(.payment.resolvedAt != null)"' "$EF5")"
R="$(bankReq "$BANK" GET 'efakturas?connection=examplebank')"
check 'payment-paid: the next list drops NOT-PAID' 'true true false' \
    "$(echo "$R" | bankBody | jq -r '.invoices[] | select(.eInvoiceId == "ef-5") | .paid') $(test -f "$INV/kredittkort/firma/2026/2026-12-22 - 1 234,50 kr - Fake Strøm AS/metadata.json" && echo true) $(test -e "$EF5" && echo true || echo false)"
check 'payment-paid: again (already completed) -> 409' '409 This invoice is already marked paid.' "$(R="$(paidReq "$BANK" ef-5 '{"confirm":"ef-5"}')"; echo "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error)")"
check 'payment-clear: a paid invoice -> 409' 409 "$(clearReq "$BANK" ef-5 '{"confirm":"ef-5"}' | bankCode)"
check 'bank audit: payment-marked-paid audited (ids, device, the paying bank), refusals too, no amount or KID' 'otherbank ok ef-5 fake-bundle-2 Bank device (bbbbbbbb) 0 true' \
    "$(bankReq "$BANK" GET 'audit?limit=100' | bankBody | jq -r '[.entries[] | select(.action == "payment-marked-paid" and .outcome == "ok")][0] as $e | [.entries[] | select(.action == "payment-marked-paid" and .outcome != "ok")] as $r | "\($e.connection) \($e.outcome) \($e.details.eInvoiceId) \($e.details.bundleId) \($e.device) \($e | tojson | test("1234\\.5|0000000012345") | if . then 1 else 0 end) \($r | length >= 5)"')"
check 'mcp: no payment-paid tool (app device either)' '-32602' "$(mcp "$BANK" tools/call '{"name":"bank_invoice_payment_paid","arguments":{}}' | jq -r .error.code)"
AUDIT_ALL="$(bankReq "$BANK" GET 'audit?limit=1000' | bankBody)"
check 'bank audit: efaktura reads and writes audited' 'efakturas-read invoice-document invoice-pay-from invoice-subject' "$(echo "$AUDIT_ALL" | jq -r '[.entries[] | select(.outcome == "ok" and (.action | test("efakturas|invoice"))) | .action] | unique | join(" ")')"
check 'bank audit: no amount or KID in efaktura entries' 0 "$(echo "$AUDIT_ALL" | jq -c '.entries[] | select(.action | test("efakturas|invoice"))' | grep -c -E '1234\.5|0000000012345')"

# Manual invoices (paper, email, EHF): the app's form (multipart), filed like eFakturas, paid by payManual.
manReq() { # token, method, path, fields-json, file (optional): prints body, then the HTTP code
    local t="$1" m="$2" p="$3" f="$4"; shift 4
    if [ $# -gt 0 ]; then
        curl -s -w '\n%{http_code}' -X "$m" -H "Authorization: bearer $t" --form-string "fields=$f" -F "document=@$1" "$BASE/api/bank/$p"
    else
        curl -s -w '\n%{http_code}' -X "$m" -H "Authorization: bearer $t" --form-string "fields=$f" "$BASE/api/bank/$p"
    fi
}
printf '\xff\xd8\xff\xe0fake jpeg\n' > "$TMP/manual.jpg"
printf '%%PDF-1.4 fake manual\n' > "$TMP/manual.pdf"
printf 'not a document\n' > "$TMP/manual.txt"
MF='{"senderName":"Fake Rørlegger AS","senderOrgNo":"","creditAccount":"1234.56.78997","kid":"0000000012344","message":"","amount":"2 500,00","dueDate":"2026-12-24","subject":"privat"}'
MDIR="$INV/privat/2026/NOT-PAID - 2026-12-24 - 2 500 kr - Fake Rørlegger AS"
check 'manual: device without banking / oauth device -> 403' '403 403' "$(manReq "$HARNESS" POST invoice/manual "$MF" "$TMP/manual.jpg" | bankCode) $(manReq "$OAUTH" POST invoice/manual "$MF" "$TMP/manual.jpg" | bankCode)"
check 'manual: not a PDF/JPEG/PNG -> 415; fields not JSON -> 400' '415 400' \
    "$(manReq "$BANK" POST invoice/manual "$MF" "$TMP/manual.txt" | bankCode) $(manReq "$BANK" POST invoice/manual 'x' "$TMP/manual.jpg" | bankCode)"
# "No document" (e.g. an account transfer): the document is optional.
check 'manual: removeDocument on create -> 400' 400 "$(manReq "$BANK" POST invoice/manual "$(echo "$MF" | jq -c '.amount = "77" | .removeDocument = true')" | bankCode)"
R="$(manReq "$BANK" POST invoice/manual "$(echo "$MF" | jq -c '.amount = "77"')")"
NDID="$(echo "$R" | bankBody | jq -r .invoice.eInvoiceId)"
NDDIR="$INV/privat/2026/NOT-PAID - 2026-12-24 - 77 kr - Fake Rørlegger AS"
check 'manual: no document -> 200, noDocument, no documents, payable; the folder holds metadata.json only' '200 true [] true metadata.json' \
    "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -c -r '.invoice | "\(.noDocument) \(.documents | tojson) \(.payable)"') $(ls "$NDDIR" | tr '\n' '|' | sed 's/|$//')"
check 'manual: no document -> its document 404' 404 "$(docReq "$BANK" "manual/$NDID/document" | cut -d' ' -f1)"
R="$(manReq "$BANK" POST "invoice/manual/$NDID" "$(echo "$MF" | jq -c '.amount = "77"')" "$TMP/manual.pdf")"
check 'manual: edit adds a document (noDocument false)' '200 false pdf' "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '.invoice | "\(.noDocument) \(.documents | join(","))"')"
check 'manual: edit with a document and removeDocument -> 400' 400 "$(manReq "$BANK" POST "invoice/manual/$NDID" "$(echo "$MF" | jq -c '.amount = "77" | .removeDocument = true')" "$TMP/manual.pdf" | bankCode)"
R="$(manReq "$BANK" POST "invoice/manual/$NDID" "$(echo "$MF" | jq -c '.amount = "77" | .removeDocument = true')")"
check 'manual: edit removes the document (metadata.json only, payable)' '200 true true metadata.json' \
    "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '.invoice | "\(.noDocument) \(.payable)"') $(ls "$NDDIR" | tr '\n' '|' | sed 's/|$//')"
check 'manual: delete the one without a document -> 200' 200 "$(bankReq "$BANK" DELETE "invoice/manual/$NDID" | bankCode)"
R="$(manReq "$BANK" POST invoice/manual "$(echo "$MF" | jq -c '.kid = "0000000012345" | .creditAccount = "1234.56.78990"')" "$TMP/manual.jpg")"
check 'manual: a typo in the KID or the account (check digits) -> 400, each named' '400 creditAccount,kid' "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '.details.errors | keys | join(",")')"
R="$(manReq "$BANK" POST invoice/manual "$MF" "$TMP/manual.jpg")"
MID="$(echo "$R" | bankBody | jq -r .invoice.eInvoiceId)"
check 'manual: created -> 200, kind manual, no connection, filed privat, payable, first payment to the account' '200 manual null privat true true jpg' \
    "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '.invoice | "\(.kind) \(.connection) \(.subject) \(.payable) \(.firstToAccount) \(.documents | join(","))"')"
check 'manual: the id' 1 "$(echo "$MID" | grep -c -E '^m-[a-z2-7]{12}$')"
check 'manual: filed at once (NOT-PAID name, faktura.jpg + metadata)' 'faktura.jpg|metadata.json' "$(ls "$MDIR" | sort | tr '\n' '|' | sed 's/|$//')"
check 'manual: document by the "manual" segment, typed by us' '200 image/jpeg' "$(docReq "$BANK" "manual/$MID/document")"
R="$(manReq "$BANK" POST invoice/manual "$MF" "$TMP/manual.pdf")"
check 'manual: the same account, amount and KID again -> 409 with the duplicate' "409 $MID manual" "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '.details.duplicates[0] | "\(.eInvoiceId) \(.kind)"')"
R="$(manReq "$BANK" POST invoice/manual "$(echo "$MF" | jq -c '.allowDuplicate = true')" "$TMP/manual.pdf")"
MID2="$(echo "$R" | bankBody | jq -r .invoice.eInvoiceId)"
check 'manual: save anyway -> 200 (" (2)")' '200 true' "$(echo "$R" | bankCode) $(test -f "$MDIR (2)/faktura.pdf" && echo true)"
R="$(bankReq "$BANK" DELETE "invoice/manual/$MID2")"
check 'manual: delete -> 200, the folder gone' "200 $MID2 gone" "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .deleted) $(test -e "$MDIR (2)" || echo gone)"
check 'manual: delete again / unknown -> 404' '404 404' "$(bankReq "$BANK" DELETE "invoice/manual/$MID2" | bankCode) $(bankReq "$BANK" DELETE "invoice/manual/m-aaaaaaaaaaaa" | bankCode)"
R="$(manReq "$BANK" POST "invoice/manual/$MID" "$(echo "$MF" | jq -c '.amount = 2600 | .kid = "" | .message = "Faktura 77"')")"
check 'manual: edit -> 200, renamed (all or nothing), the document kept; a message needs canPayMessage' '200 true jpg false examplebank cannot pay manual invoices with a message yet.' \
    "$(echo "$R" | bankCode) $(test -f "$INV/privat/2026/NOT-PAID - 2026-12-24 - 2 600 kr - Fake Rørlegger AS/faktura.jpg" && echo true) $(echo "$R" | bankBody | jq -r '.invoice | "\(.documents | join(",")) \(.payable) \(.notPayableReason)"')"
R="$(bankReq "$BANK" GET 'efakturas')"
check 'efakturas: the manual invoice in the one list (kind manual, connection null, editable)' "manual null true" \
    "$(echo "$R" | bankBody | jq -r --arg id "$MID" '.invoices[] | select(.eInvoiceId == $id) | "\(.kind) \(.connection) \(.editable)"')"
check 'efakturas: eFakturas are kind efaktura' efaktura "$(echo "$R" | bankBody | jq -r '[.invoices[] | select(.eInvoiceId == "ef-2")][0].kind')"
check 'bank job: payManual by an oauth device -> 403' 403 "$(bankReq "$OAUTH" POST job '{"connection":"examplebank","action":"payManual","params":{"invoices":["'"$MID"'"]}}' | bankCode)"
check 'bank job: payManual with bad ids -> 400' 400 "$(bankReq "$BANK" POST job '{"connection":"examplebank","action":"payManual","params":{"invoices":["../x"]}}' | bankCode)"
R="$(bankReq "$BANK" POST job '{"connection":"examplebank","action":"payManual","params":{"invoices":["'"$MID"'"],"x":1}}')"
check 'bank job: payManual by the app device -> 200, params only the invoices' "200 payManual {\"invoices\":[\"$MID\"]}" "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -c -r '"\(.action) \(.params | tojson)"')"
R="$(manReq "$BANK" POST "invoice/manual/$MID" "$MF")"
check 'manual: edit while its payManual job is queued/running -> 409' '409 A payment of this invoice is running: wait for it to end. 409' \
    "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error) $(bankReq "$BANK" DELETE "invoice/manual/$MID" | bankCode)"
docker network disconnect "$TEST_NET" "$MOCK_CONTAINER" > /dev/null
check 'manual: edit/delete when the worker cannot say whether a payment runs -> 503' '503 503' \
    "$(manReq "$BANK" POST "invoice/manual/$MID" "$MF" | bankCode) $(bankReq "$BANK" DELETE "invoice/manual/$MID" | bankCode)"
docker network connect "$TEST_NET" "$MOCK_CONTAINER" > /dev/null
# A payment marker: signing (unknown) refuses; failed/cleared (payable again) allows.
R="$(manReq "$BANK" POST invoice/manual "$(echo "$MF" | jq -c '.amount = 31 | .senderName = "Fake Glassmester AS"')" "$TMP/manual.pdf")"
MID3="$(echo "$R" | bankBody | jq -r .invoice.eInvoiceId)"
MMETA="$INV/privat/2026/NOT-PAID - 2026-12-24 - 31 kr - Fake Glassmester AS/metadata.json"
jq '.payment = {state: "signing", bundleId: "fake-bundle-9", startedAt: "2026-12-09T10:00:00Z"}' "$MMETA" > "$TMP/m.json" && mv "$TMP/m.json" "$MMETA"
check 'manual: a payment with an unknown result -> no edit or delete (409)' '409 409' \
    "$(manReq "$BANK" POST "invoice/manual/$MID3" "$(echo "$MF" | jq -c '.amount = 31 | .senderName = "Fake Glassmester AS"')" | bankCode) $(bankReq "$BANK" DELETE "invoice/manual/$MID3" | bankCode)"
jq '.payment = {state: "failed", status: "NOT_SIGNED", bundleId: "fake-bundle-9"}' "$MMETA" > "$TMP/m.json" && mv "$TMP/m.json" "$MMETA"
R="$(manReq "$BANK" POST "invoice/manual/$MID3" "$(echo "$MF" | jq -c '.amount = 32 | .senderName = "Fake Glassmester AS"')")"
check 'manual: a failed payment (payable again) -> edit 200, editable, the marker kept' '200 true failed' "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r '.invoice | "\(.editable) \(.payment.state)"')"
check 'manual: subject over the subject endpoint (also the MCP tool) -> 409, use Edit' "409 A manual invoice's subject is changed with Edit in the Personal Dashboard app." \
    "$(R="$(bankReq "$BANK" POST "invoice/manual/$MID3/subject" '{"subject":"firma"}')"; echo "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error)")"
check 'manual: pay-from by the app device -> 200' 200 "$(bankReq "$BANK" POST "invoice/manual/$MID3/pay-from" '{"account":null}' | bankCode)"
check 'manual: delete with a failed payment -> 200' 200 "$(bankReq "$BANK" DELETE "invoice/manual/$MID3" | bankCode)"
check 'mcp: the manual invoice tools (JSON; the form stays app only)' 'bank_manual_invoice_create bank_manual_invoice_delete bank_manual_invoice_edit bank_manual_pay' "$(mcp "$OAUTH" tools/list '{}' | jq -r '[.result.tools[].name | select(test("manual"))] | sort | join(" ")')"
MAUDIT="$(bankReq "$BANK" GET 'audit?limit=1000' | bankBody | jq -c '[.entries[] | select(.action == "manual-invoice")]')"
check 'bank audit: manual-invoice created, edited, deleted, duplicate-warned' 'created deleted duplicate-warned edited' \
    "$(echo "$MAUDIT" | jq -r '[.[].outcome | select(. == "created" or . == "edited" or . == "deleted" or . == "duplicate-warned")] | unique | join(" ")')"
check 'bank audit: no amount, KID, account or message in manual-invoice entries' 0 "$(echo "$MAUDIT" | grep -c -E '2500|2600|0000000012344|78997|Faktura 77')"

# Screenshot passthrough.
check 'bank screenshot: PNG' '200 image/png 89504e47' "$(curl -s -o "$TMP/shot.png" -w '%{http_code} %{content_type}' -H "Authorization: bearer $BANK" "$BASE/api/bank/screenshot/examplebank") $(head -c 4 "$TMP/shot.png" | od -An -tx1 | tr -d ' \n')"
check 'bank screenshot: unknown connection -> 404' 404 "$(bankReq "$BANK" GET screenshot/nobank | bankCode)"
check 'bank screenshot: device without banking -> 403' 403 "$(bankReq "$HARNESS" GET screenshot/examplebank | bankCode)"

# Sign out of all banks: also locks bank-mcp.
unlockPost "$BANK" unlock '{"id":"bank-mcp","minutes":15}' > /dev/null
check 'bank-mcp unlocked before sign-out' true "$(unlocksGet | jq -r '.unlocks[0].unlocked')"
R="$(bankReq "$BANK" POST signout-all '{}')"
check 'bank signout-all -> 200' 200 "$(echo "$R" | bankCode)"
check 'bank signout-all: results' 'examplebank ok' "$(echo "$R" | bankBody | jq -r '.results[0] | "\(.connection) \(.logout)"')"
check 'bank signout-all: bank-mcp locked' false "$(unlocksGet | jq -r '.unlocks[0].unlocked')"
check 'bank signout-all: device without banking -> 403' 403 "$(bankReq "$HARNESS" POST signout-all '{}' | bankCode)"
check 'bank audit: unlock events mirrored (mcp-refused: the locked OAuth calls above)' 'lock mcp-refused unlock' "$(bankReq "$BANK" GET audit | bankBody | jq -r '[.entries[] | select(.action == "unlock") | .outcome] | unique | join(" ")')"
check 'bank audit: unlock events carry name and id prefix' true "$(bankReq "$BANK" GET 'audit?limit=1000' | bankBody | jq '[.entries[] | select(.action == "unlock" and .device == "Bank device (bbbbbbbb)")] | length > 0')"
check 'bank audit: signout-all entry' done "$(bankReq "$BANK" GET audit | bankBody | jq -r '[.entries[] | select(.action == "signout-all" and .outcome != "denied")][0].outcome')"

# --- bank over MCP (OAuth device = the claude.ai connector; mock worker) ---
LOCKED='Bank over MCP is locked. Unlock it in the Personal Dashboard app.'
APPONLY='Banking is only available in the Personal Dashboard app.'
mcpBank() { mcpTool "$OAUTH" "$1" "$2"; } # tool, args-json: prints .result
mcpErrText() { jq -r '"\(.isError // false) \(.structuredContent.error // "")"'; }
unlockLogEvents() { jq -c "select(.event == \"$1\")" "$TMP/data/unlocks/log.jsonl"; }
unlockPost "$BANK" lock '{"id":"bank-mcp"}' > /dev/null
TL="$(mcp "$OAUTH" tools/list '{}')"
check 'tools/list: the sixteen bank tools' 'bank_accounts bank_audit bank_efaktura_pay bank_efakturas bank_fetches bank_invoice_pay_from bank_invoice_subject bank_job_get bank_job_start bank_manual_invoice_create bank_manual_invoice_delete bank_manual_invoice_edit bank_manual_pay bank_signout_all bank_status bank_transactions' "$(echo "$TL" | jq -r '[.result.tools[].name | select(startswith("bank"))] | sort | join(" ")')"
check 'tools/list: bank tools say they need the unlock' 16 "$(echo "$TL" | jq '[.result.tools[] | select((.name | startswith("bank")) and (.description | startswith("Requires '"'"'Bank over MCP'"'"' to be unlocked. ")))] | length')"
check 'tools/list: no input or screenshot tool' 0 "$(echo "$TL" | jq '[.result.tools[].name | select(test("input|screenshot"))] | length')"
check 'tools/list: bank_job_start action enum' 'login,status,logout,accounts,transactions,sync,efaktura' "$(echo "$TL" | jq -r '.result.tools[] | select(.name == "bank_job_start") | .inputSchema.properties.action.enum | join(",")')"
check 'tools/call bank_job_input: unknown tool' -32602 "$(mcp "$OAUTH" tools/call '{"name":"bank_job_input","arguments":{"id":"x","value":"y"}}' | jq -r .error.code)"

# Locked: every bank tool refused over /mcp, every bank route refused over HTTP with the OAuth bearer.
for t in 'bank_status {}' 'bank_job_start {"connection":"examplebank","action":"login"}' 'bank_job_get {"id":"'"$JOB"'"}' \
    'bank_transactions {"connection":"examplebank","account":"1234.56.7890x"}' 'bank_fetches {"connection":"examplebank"}' 'bank_accounts {"connection":"examplebank"}' 'bank_audit {}' 'bank_signout_all {}' \
    'bank_efakturas {"connection":"examplebank"}' 'bank_invoice_subject {"connection":"examplebank","eInvoiceId":"ef-3","subject":"firma"}' \
    'bank_invoice_pay_from {"connection":"examplebank","eInvoiceId":"ef-3","account":null}' \
    'bank_manual_invoice_create {"sender":{"name":"x"}}' 'bank_manual_invoice_edit {"eInvoiceId":"m-aaaaaaaaaaaa"}' \
    'bank_manual_invoice_delete {"eInvoiceId":"m-aaaaaaaaaaaa"}' 'bank_manual_pay {"invoices":["m-aaaaaaaaaaaa"]}' 'bank_efaktura_pay {"invoices":["ef-3"]}'; do
    check "mcp locked: ${t%% *}" "true $LOCKED" "$(mcpBank "${t%% *}" "${t#* }" | mcpErrText)"
done
check 'mcp locked: app device over /mcp refused too' "true $LOCKED" "$(mcpTool "$BANK" bank_status '{}' | mcpErrText)"
for r in 'GET status' 'POST job' "GET job/$JOB" 'GET transactions?connection=examplebank&account=1234.56.7890x' 'GET fetches?connection=examplebank' 'GET accounts?connection=examplebank' 'GET audit' 'POST signout-all' 'GET efakturas?connection=examplebank' 'POST invoice/examplebank/ef-3/subject' 'POST invoice/examplebank/ef-3/pay-from'; do
    if [ "${r%% *}" = POST ]; then code="$(bankReq "$OAUTH" POST "${r#* }" '{"connection":"examplebank","action":"login","subject":"firma"}' | bankCode)"; else code="$(bankReq "$OAUTH" GET "${r#* }" | bankCode)"; fi
    check "http oauth locked: $r -> 403" 403 "$code"
done
check 'locked calls are logged as mcp-refused with via' 'http mcp' "$(unlockLogEvents mcp-refused | jq -rs 'map(.via) | unique | join(" ")')"
check 'bank audit: locked mcp call mirrored, via mcp' true "$(bankReq "$BANK" GET 'audit?limit=1000' | bankBody | jq '[.entries[] | select(.action == "unlock" and .outcome == "mcp-refused" and .via == "mcp" and .device == "OAuth device (cccccccc)")] | length > 0')"

# Unlocked: the OAuth device can use exactly the tagged tools.
unlockPost "$BANK" unlock '{"id":"bank-mcp","minutes":15}' > /dev/null
R="$(mcpBank bank_status '{}')"
check 'mcp bank_status ok' 'false true examplebank' "$(echo "$R" | jq -r '"\(.isError // false) \(.structuredContent.workerUp) \(.structuredContent.connections[0].id)"')"
check 'mcp bank_status = HTTP body (connections)' "$(bankReq "$BANK" GET status | bankBody | jq -c .connections)" "$(echo "$R" | jq -c .structuredContent.connections)"
R="$(mcpBank bank_job_start '{"connection":"examplebank","action":"login"}')"
MJOB="$(echo "$R" | jq -r .structuredContent.id)"
check 'mcp bank_job_start login -> job' 'false login examplebank' "$(echo "$R" | jq -r '"\(.isError // false) \(.structuredContent.action) \(.structuredContent.connection)"')"
check 'mcp bank_job_start bad action -> 400 text' 'true action must be one of: login, status, logout, accounts, transactions, sync, efaktura.' "$(mcpBank bank_job_start '{"connection":"examplebank","action":"nope"}' | mcpErrText)"
# Payments are not bank_job_start jobs over MCP (OAuth device, or the app device through /mcp), also
# unlocked: they go through bank_efaktura_pay / bank_manual_pay (below).
PAYONLY='Payments are not started with bank_job_start: use bank_efaktura_pay or bank_manual_pay.'
check 'mcp bank_job_start pay (oauth) -> refused' "true $PAYONLY" "$(mcpBank bank_job_start '{"connection":"examplebank","action":"pay","params":{"invoices":["ef-5"]}}' | mcpErrText)"
check 'mcp bank_job_start pay (app device through /mcp) -> refused' "true $PAYONLY" "$(mcpTool "$BANK" bank_job_start '{"connection":"examplebank","action":"pay","params":{"invoices":["ef-5"]}}' | mcpErrText)"
R="$(bankReq "$OAUTH" POST job '{"connection":"examplebank","action":"pay","params":{"invoices":["ef-5"]}}')"
check 'http oauth unlocked: pay -> 403' "403 $PAYONLY" "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error)"
check 'mcp bank_job_start payManual (oauth, app device through /mcp) -> refused' "true $PAYONLY|true $PAYONLY" \
    "$(mcpBank bank_job_start '{"connection":"examplebank","action":"payManual","params":{"invoices":["m-aaaaaaaaaaaa"]}}' | mcpErrText)|$(mcpTool "$BANK" bank_job_start '{"connection":"examplebank","action":"payManual","params":{"invoices":["m-aaaaaaaaaaaa"]}}' | mcpErrText)"
R="$(bankReq "$OAUTH" POST job '{"connection":"examplebank","action":"payManual","params":{"invoices":["m-aaaaaaaaaaaa"]}}')"
check 'http oauth unlocked: payManual -> 403' "403 $PAYONLY" "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error)"
R="$(manReq "$OAUTH" POST invoice/manual "$MF" "$TMP/manual.jpg")"
check 'http oauth unlocked: manual invoice form -> 403 (app only)' "403 $APPONLY" "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error)"
check 'mcp unlocked: bank_invoice_subject on a manual invoice -> refused (Edit in the app)' "true A manual invoice's subject is changed with Edit in the Personal Dashboard app." \
    "$(mcpBank bank_invoice_subject '{"connection":"manual","eInvoiceId":"'"$MID"'","subject":"firma"}' | mcpErrText)"
check 'mcp unlocked: bank_invoice_pay_from on a manual invoice -> refused (app only)' 'true Manual invoices are changed only in the Personal Dashboard app.' \
    "$(mcpBank bank_invoice_pay_from '{"connection":"manual","eInvoiceId":"'"$MID"'","account":null}' | mcpErrText)"
check 'mcp unlocked: bank_efakturas lists the manual invoice (kind manual, connection null)' 'manual null' \
    "$(mcpBank bank_efakturas '{}' | jq -r --arg id "$MID" '.structuredContent.invoices[] | select(.eInvoiceId == $id) | "\(.kind) \(.connection)"')"
check 'bank audit: refused pay requests audited (denied, via mcp)' true "$(bankReq "$BANK" GET 'audit?limit=1000' | bankBody | jq '[.entries[] | select(.action == "job-request" and .outcome == "denied" and .details.job == "pay" and .via == "mcp")] | length >= 3')"
check 'mcp: no payment-clear or input tool (app device either)' '-32602 -32602' "$(mcp "$BANK" tools/call '{"name":"bank_job_input","arguments":{"id":"x","value":"y"}}' | jq -r .error.code) $(mcp "$BANK" tools/call '{"name":"bank_invoice_payment_clear","arguments":{}}' | jq -r .error.code)"
check 'http oauth unlocked: payment-clear -> 403' "403 $APPONLY" "$(R="$(bankReq "$OAUTH" POST invoice/examplebank/ef-5/payment-clear '{"confirm":"ef-5"}')"; echo "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error)")"
# A pay job seen over MCP: its question's data (token, signing text) is hidden; the app device sees it.
R="$(mcpBank bank_job_get "{\"id\":\"$PAYJOB\"}")"
check 'mcp bank_job_get pay job (oauth): approval data redacted, kind kept' 'false approve-payment {"redacted":true} 0' \
    "$(echo "$R" | jq -r '"\(.isError // false) \(.structuredContent.events[-1].kind) \(.structuredContent.events[-1].data | tojson)"') $(echo "$R" | grep -c -e feedface -e 'Fra konto')"
R="$(mcpTool "$BANK" bank_job_get "{\"id\":\"$PAYJOB\"}")"
check 'mcp bank_job_get pay job (app device through /mcp): redacted too' '{"redacted":true} 0' "$(echo "$R" | jq -c '.structuredContent.events[-1].data') $(echo "$R" | grep -c feedface)"
check 'http oauth unlocked: job view redacted' '{"redacted":true}' "$(bankReq "$OAUTH" GET "job/$PAYJOB" | bankBody | jq -c '.events[-1].data')"
check 'http app device: job view has the data' feedfacefeedfacefeedfacefeedface "$(bankReq "$BANK" GET "job/$PAYJOB" | bankBody | jq -r '.events[-1].data.token')"
check 'mcp bank_job_start no connection -> error' 'true connection must be a connection id.' "$(mcpBank bank_job_start '{"action":"login"}' | mcpErrText)"
R="$(mcpBank bank_job_get "{\"id\":\"$MJOB\"}")"
check 'mcp bank_job_get -> job' "false $MJOB login" "$(echo "$R" | jq -r '"\(.isError // false) \(.structuredContent.id) \(.structuredContent.action)"')"
check 'mcp bank_job_get: input-needed has kind and prompt only' 'input-needed bankid-pin PIN? kind,prompt,time,type' "$(echo "$R" | jq -r '.structuredContent.events[-1] | "\(.type) \(.kind) \(.prompt) \(keys | join(","))"')"
check 'mcp bank_job_get: bad id -> 400' 'true id is not valid.' "$(mcpBank bank_job_get '{"id":"../screenshot/examplebank"}' | mcpErrText)"
check 'mcp status_service: bad id -> 400' 'true id is not valid.' "$(mcpTool "$TOKEN" status_service '{"id":"../x"}' | mcpErrText)"
check 'mcp status_service: valid id still works' 'false host-test' "$(mcpTool "$TOKEN" status_service '{"id":"host-test"}' | jq -r '"\(.isError // false) \(.structuredContent.id)"')"
check 'mcp bank_job_get: no id -> error' 'true id must be a string.' "$(mcpBank bank_job_get '{}' | mcpErrText)"
check 'mcp bank_transactions ok' 'false Coffee shop' "$(mcpBank bank_transactions '{"connection":"examplebank","account":"1234.56.7890x"}' | jq -r '"\(.isError // false) \(.structuredContent.transactions[0].text)"')"
check 'mcp bank_fetches ok' 'false 2026-01-01' "$(mcpBank bank_fetches '{"connection":"examplebank"}' | jq -r '"\(.isError // false) \(.structuredContent.accounts["1234.56.7890w"].coverage[0].from)"')"
check 'mcp bank_accounts ok' 'false 1234.56.78902 2500.5' "$(mcpBank bank_accounts '{"connection":"examplebank"}' | jq -r '"\(.isError // false) \(.structuredContent.accounts[0].number) \(.structuredContent.accounts[0].balance)"')"
check 'mcp bank_efakturas ok' 'false ef-3 firma2' "$(mcpBank bank_efakturas '{"connection":"examplebank"}' | jq -r '"\(.isError // false) \(.structuredContent.invoices[0].eInvoiceId) \(.structuredContent.invoices[0].subject)"')"
check 'mcp bank_efakturas without connection ok' 'false null true' "$(mcpBank bank_efakturas '{}' | jq -r '"\(.isError // false) \(.structuredContent.connection) \(.structuredContent.invoices | length > 0)"')"
R="$(mcpBank bank_invoice_subject '{"connection":"examplebank","eInvoiceId":"ef-3","subject":"privat"}')"
check 'mcp bank_invoice_subject ok' 'false privat picked 1234.56.78901' "$(echo "$R" | jq -r '"\(.isError // false) \(.structuredContent.invoice.subject) \(.structuredContent.invoice.subjectBy) \(.structuredContent.invoice.payFrom.number)"')"
check 'mcp bank_invoice_subject: bad id -> 400' 'true eInvoiceId is not valid.' "$(mcpBank bank_invoice_subject '{"connection":"examplebank","eInvoiceId":"../x","subject":"firma"}' | mcpErrText)"
check 'mcp bank_invoice_subject: bad subject -> 400' 'true subject must be one of: privat, firma, firma2.' "$(mcpBank bank_invoice_subject '{"connection":"examplebank","eInvoiceId":"ef-3","subject":"x"}' | mcpErrText)"
R="$(mcpBank bank_invoice_pay_from '{"connection":"examplebank","eInvoiceId":"ef-3","account":{"connection":"examplebank","number":"1234.56.78901"}}')"
check 'mcp bank_invoice_pay_from ok' 'false examplebank 1234.56.78901 true true' "$(echo "$R" | jq -r '"\(.isError // false) \(.structuredContent.invoice.payFrom.connection) \(.structuredContent.invoice.payFrom.number) \(.structuredContent.invoice.payFrom.chosen) \(.structuredContent.invoice.payable)"')"
check 'mcp bank_invoice_pay_from: null -> default' 'false false' "$(mcpBank bank_invoice_pay_from '{"connection":"examplebank","eInvoiceId":"ef-3","account":null}' | jq -r '"\(.isError // false) \(.structuredContent.invoice.payFrom.chosen)"')"
check 'mcp bank_invoice_pay_from: not a candidate -> 400' 'true That account is not set up for privat: choose one of the payFromOptions.' "$(mcpBank bank_invoice_pay_from '{"connection":"examplebank","eInvoiceId":"ef-3","account":{"connection":"otherbank","number":"1234.56.78906"}}' | mcpErrText)"
check 'mcp: no document tool' 0 "$(echo "$TL" | jq '[.result.tools[].name | select(test("document"))] | length')"
check 'mcp bank_audit ok' 'false 5' "$(mcpBank bank_audit '{"limit":5}' | jq -r '"\(.isError // false) \(.structuredContent.entries | length)"')"
check 'http oauth unlocked: status -> 200' 200 "$(bankReq "$OAUTH" GET status | bankCode)"
R="$(bankReq "$OAUTH" POST "job/$MJOB/input" "{\"value\":\"$SENTINEL\",\"kind\":\"bankid-pin\"}")"
check 'http oauth unlocked: input -> 403' "403 $APPONLY" "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error)"
check 'http oauth unlocked: screenshot -> 403' 403 "$(bankReq "$OAUTH" GET screenshot/examplebank | bankCode)"
check 'http oauth unlocked: unlock -> 403' 403 "$(unlockPost "$OAUTH" unlock '{"id":"bank-mcp","minutes":60}' | tail -1)"
check 'http oauth unlocked: lock -> 403' 403 "$(unlockPost "$OAUTH" lock '{"id":"bank-mcp"}' | tail -1)"
check 'still unlocked after the refused lock' true "$(unlocksGet | jq -r '.unlocks[0].unlocked')"
AUDIT_ALL="$(bankReq "$BANK" GET 'audit?limit=1000' | bankBody)"
check 'bank audit: MCP calls carry via mcp' 'accounts-read audit-view efakturas-read fetches-read invoice-pay-from invoice-subject job-request status-view transactions-read' "$(echo "$AUDIT_ALL" | jq -r '[.entries[] | select(.via == "mcp" and .device == "OAuth device (cccccccc)" and .source == "app" and .action != "unlock" and .outcome != "denied" and .outcome != "invalid") | .action] | unique | join(" ")')"
check 'bank audit: refused OAuth input audited, via mcp' true "$(echo "$AUDIT_ALL" | jq '[.entries[] | select(.action == "input" and .outcome == "denied" and .via == "mcp")] | length > 0')"
check 'bank audit: app device calls have no via (except its refused pay/payManual through /mcp)' 0 "$(echo "$AUDIT_ALL" | jq '[.entries[] | select(.device == "Bank device (bbbbbbbb)" and .action != "unlock" and .via != null and .details.job != "pay" and .details.job != "payManual")] | length')"
check 'unlock log: mcp-call has via (mcp and http)' 'http mcp' "$(unlockLogEvents mcp-call | jq -rs 'map(.via) | unique | join(" ")')"
check 'unlock log: mcp-call names tool and device' true "$(unlockLogEvents mcp-call | jq -s 'map(select(.tool == "bank_job_start" and .device == "OAuth device (cccccccc)")) | length > 0')"

# --- manual invoices and payments over MCP, bank-mcp unlocked ---
B64="$(base64 -w0 "$TMP/manual.jpg")"
MI='{"sender":{"name":"Fake Snekker AS"},"creditAccount":"1234.56.78997","kid":"0000000012344","amount":450,"dueDate":"2026-12-27","subject":"privat","document":{"filename":"faktura.jpg","contentType":"image/jpeg","base64":"'"$B64"'"}}'
R="$(mcpBank bank_manual_invoice_create "$MI")"
MMID="$(echo "$R" | jq -r .structuredContent.invoice.eInvoiceId)"
check 'mcp bank_manual_invoice_create (oauth, unlocked): filed, kind manual, payable, the document' 'false manual null privat true jpg' \
    "$(echo "$R" | jq -r '"\(.isError // false) \(.structuredContent.invoice | "\(.kind) \(.connection) \(.subject) \(.payable) \(.documents | join(","))")"')"
check 'mcp manual create: filed at once (NOT-PAID name)' 'faktura.jpg|metadata.json' "$(ls "$INV/privat/2026/NOT-PAID - 2026-12-27 - 450 kr - Fake Snekker AS" | sort | tr '\n' '|' | sed 's/|$//')"
R="$(mcpBank bank_manual_invoice_create "$(echo "$MI" | jq -c '.kid = "0000000012345" | .creditAccount = "1234.56.78990"')")"
check 'mcp manual create: typos in the KID and the account (check digits) -> refused, each named' 'true creditAccount,kid' "$(echo "$R" | jq -r '"\(.isError) \(.structuredContent.details.errors | keys | join(","))"')"
check 'mcp manual create: a JPEG said to be a PDF -> refused (type by its bytes)' 'true The document is not the contentType given (its bytes are jpg).' \
    "$(mcpBank bank_manual_invoice_create "$(echo "$MI" | jq -c '.document.contentType = "application/pdf"')" | mcpErrText)"
check 'mcp manual create: an unknown field -> refused' 'true Unknown field: origin.' "$(mcpBank bank_manual_invoice_create "$(echo "$MI" | jq -c '.origin = "mcp"')" | mcpErrText)"
R="$(mcpBank bank_manual_invoice_create "$MI")"
check 'mcp manual create: the same again -> duplicate warning with the first' "true $MMID" "$(echo "$R" | jq -r '"\(.isError) \(.structuredContent.details.duplicates[0].eInvoiceId)"')"
R="$(mcpBank bank_manual_invoice_create "$(echo "$MI" | jq -c '.saveAnyway = true')")"
MMID2="$(echo "$R" | jq -r .structuredContent.invoice.eInvoiceId)"
check 'mcp manual create: saveAnyway -> saved' 'false 1' "$(echo "$R" | jq -r '.isError // false') $(echo "$MMID2" | grep -c -E '^m-[a-z2-7]{12}$')"
check 'mcp bank_manual_invoice_delete -> deleted, folder gone' "false $MMID2 gone" \
    "$(mcpBank bank_manual_invoice_delete '{"eInvoiceId":"'"$MMID2"'"}' | jq -r '"\(.isError // false) \(.structuredContent.deleted)"') $(test -e "$INV/privat/2026/NOT-PAID - 2026-12-27 - 450 kr - Fake Snekker AS (2)" || echo gone)"
check 'mcp manual delete: unknown -> not found' 'true No manual invoice m-aaaaaaaaaaaa.' "$(mcpBank bank_manual_invoice_delete '{"eInvoiceId":"m-aaaaaaaaaaaa"}' | mcpErrText)"
check 'mcp manual delete: bad id -> 400' 'true eInvoiceId is not valid.' "$(mcpBank bank_manual_invoice_delete '{"eInvoiceId":"ef-3"}' | mcpErrText)"
R="$(mcpBank bank_manual_invoice_edit "$(echo "$MI" | jq -c --arg id "$MMID" '.eInvoiceId = $id | .amount = "460" | del(.document)')")"
check 'mcp bank_manual_invoice_edit: no document -> kept, renamed' 'false 460 jpg true' \
    "$(echo "$R" | jq -r '"\(.isError // false) \(.structuredContent.invoice.amount) \(.structuredContent.invoice.documents | join(","))"') $(test -f "$INV/privat/2026/NOT-PAID - 2026-12-27 - 460 kr - Fake Snekker AS/faktura.jpg" && echo true)"
check 'mcp bank_manual_invoice_edit: another subject -> refused (it decides the paying account: app only)' 'true The subject of a manual invoice (it decides the account that pays it) is changed only in the Personal Dashboard app: send its current subject.' \
    "$(mcpBank bank_manual_invoice_edit "$(echo "$MI" | jq -c --arg id "$MMID" '.eInvoiceId = $id | .amount = "460" | .subject = "firma" | del(.document)')" | mcpErrText)"
check 'mcp bank_manual_invoice_edit: payFromAccount is no input (app only)' 'true Unknown field: payFromAccount.' \
    "$(mcpBank bank_manual_invoice_edit "$(echo "$MI" | jq -c --arg id "$MMID" '.eInvoiceId = $id | .payFromAccount = {connection: "otherbank", number: "1234.56.78906"} | del(.document)')" | mcpErrText)"
# Paying over MCP: a manual invoice only on a bank that signs each payment with its own BankID.
check 'mcp bank_manual_pay on a bank without bankIdPerPayment -> refused' 'true examplebank does not sign each payment with its own BankID showing it, so manual payments over MCP are not allowed there: pay them in the Personal Dashboard app.' \
    "$(mcpBank bank_manual_pay '{"invoices":["'"$MMID"'"]}' | mcpErrText)"
check 'mcp pay: kinds never mix' "true ef-3: not a manual invoice (pay eFakturas with bank_efaktura_pay).|true $MMID: a manual invoice (pay it with bank_manual_pay)." \
    "$(mcpBank bank_manual_pay '{"invoices":["ef-3"]}' | mcpErrText)|$(mcpBank bank_efaktura_pay '{"invoices":["'"$MMID"'"]}' | mcpErrText)"
check 'mcp pay: bad ids / extra keys -> 400' 'true true' \
    "$(mcpBank bank_manual_pay '{"invoices":["../x"]}' | jq -r .isError) $(mcpBank bank_manual_pay '{"invoices":["'"$MMID"'"],"origin":"app"}' | jq -r .isError)"
printf '{"features":["transactions","eFaktura","payments","manualPayments","bankIdPerPayment"],"maxMcpPaymentNok":455}\n' > "$TMP/mock-data/examplebank.json"
check 'mcp pay over the MCP cap (maxMcpPaymentNok), manual and eFaktura -> refused' "true $MMID: over the limit of 455 kr per payment over MCP: pay it in the Personal Dashboard app.|true ef-3: over the limit of 455 kr per payment over MCP: pay it in the Personal Dashboard app." \
    "$(mcpBank bank_manual_pay '{"invoices":["'"$MMID"'"]}' | mcpErrText)|$(mcpBank bank_efaktura_pay '{"invoices":["ef-3"]}' | mcpErrText)"
printf '{"features":["transactions","eFaktura","payments","manualPayments","bankIdPerPayment"]}\n' > "$TMP/mock-data/examplebank.json"
R="$(mcpBank bank_manual_pay '{"invoices":["'"$MMID"'"]}')"
check 'mcp bank_manual_pay (oauth, unlocked, bankIdPerPayment, under 10 000) -> payManual job with origin mcp' "false payManual examplebank {\"invoices\":[\"$MMID\"],\"origin\":\"mcp\"}" \
    "$(echo "$R" | jq -r '"\(.isError // false) \(.structuredContent.job.action) \(.structuredContent.job.connection) \(.structuredContent.job.params | tojson)"')"
R="$(mcpBank bank_efaktura_pay '{"invoices":["ef-3"]}')"
MPJOB="$(echo "$R" | jq -r .structuredContent.job.id)"
check 'mcp bank_efaktura_pay (oauth, unlocked) -> pay job with origin mcp' 'false pay {"invoices":["ef-3"],"origin":"mcp"}' \
    "$(echo "$R" | jq -r '"\(.isError // false) \(.structuredContent.job.action) \(.structuredContent.job.params | tojson)"')"
check 'mcp pay: the job as returned has its questions redacted' '{"redacted":true}' "$(echo "$R" | jq -c '.structuredContent.job.events[-1].data')"
check 'mcp bank_job_get of the MCP pay job: questions redacted' '{"redacted":true} 0' "$(R="$(mcpBank bank_job_get '{"id":"'"$MPJOB"'"}')"; echo "$(echo "$R" | jq -c '.structuredContent.events[-1].data') $(echo "$R" | grep -c feedface)")"
check 'mcp manual edit while its MCP pay job is queued -> refused' 'true A payment of this invoice is running: wait for it to end.' \
    "$(mcpBank bank_manual_invoice_edit "$(echo "$MI" | jq -c --arg id "$MMID" '.eInvoiceId = $id | del(.document)')" | mcpErrText)"
R="$(bankReq "$BANK" POST mcp-pay/manual '{"invoices":["'"$MMID"'"]}')"
check 'http app device: the MCP pay endpoints -> 403 (the app pays with its own approval)' '403 403' "$(echo "$R" | bankCode) $(bankReq "$BANK" POST mcp-pay/efaktura '{"invoices":["ef-3"]}' | bankCode)"
check 'http app device: POST job cannot set params.origin (pay, payManual, transactions) -> 400' '400 400 400 params.origin cannot be set.' \
    "$(bankReq "$BANK" POST job '{"connection":"examplebank","action":"pay","params":{"invoices":["ef-3"],"origin":"mcp"}}' | bankCode) $(bankReq "$BANK" POST job '{"connection":"examplebank","action":"payManual","params":{"invoices":["'"$MMID"'"],"origin":"mcp"}}' | bankCode) $(R="$(bankReq "$BANK" POST job '{"connection":"examplebank","action":"transactions","params":{"account":"1234.56.78901","from":"2026-01-01","to":"2026-01-31","origin":"mcp"}}')"; echo "$(echo "$R" | bankCode) $(echo "$R" | bankBody | jq -r .error)")"
rm -f "$TMP/mock-data/examplebank.json"
MCPAUDIT="$(bankReq "$BANK" GET 'audit?limit=1000' | bankBody)"
check 'bank audit: manual invoices over MCP (created, edited, deleted, duplicate-warned, invalid, refusals), via mcp' 'created deleted denied duplicate-warned edited invalid not-found refused' \
    "$(echo "$MCPAUDIT" | jq -r '[.entries[] | select(.action == "manual-invoice" and .via == "mcp") | .outcome] | unique | join(" ")')"
check 'bank audit: MCP pay requests (ok, refused, denied), via mcp, origin mcp, ids' 'denied ok refused' \
    "$(echo "$MCPAUDIT" | jq -r '[.entries[] | select(.action == "job-request" and .via == "mcp" and .details.origin == "mcp" and (.details.invoices | type) == "array") | .outcome] | unique | join(" ")')"
check 'bank audit: no amount, KID or account in the MCP entries' 0 \
    "$(echo "$MCPAUDIT" | jq -c '.entries[] | select(.via == "mcp" and (.action == "manual-invoice" or .action == "job-request")) | .details' | grep -c -E '450|460|1234\.5|0000000012344|78997|78990')"
# "No document" over MCP: create without one, payable; add / remove;
# once paid, pull.sh lists the folder (metadata.json only).
MIND="$(echo "$MI" | jq -c '.amount = 451 | .sender.name = "Fake Overføring AS" | del(.document)')"
R="$(mcpBank bank_manual_invoice_create "$MIND")"
NMID="$(echo "$R" | jq -r .structuredContent.invoice.eInvoiceId)"
NMDIR="$INV/privat/2026/NOT-PAID - 2026-12-27 - 451 kr - Fake Overføring AS"
check 'mcp manual create without a document -> "No document", payable, metadata.json only' 'false true [] true metadata.json' \
    "$(echo "$R" | jq -c -r '"\(.isError // false) \(.structuredContent.invoice | "\(.noDocument) \(.documents | tojson) \(.payable)")"') $(ls "$NMDIR" | tr '\n' '|' | sed 's/|$//')"
check 'mcp manual create: removeDocument -> refused' 'true removeDocument is only for an edit.' "$(mcpBank bank_manual_invoice_create "$(echo "$MIND" | jq -c '.removeDocument = true')" | mcpErrText)"
R="$(mcpBank bank_manual_invoice_edit "$(echo "$MI" | jq -c --arg id "$NMID" '.eInvoiceId = $id | .amount = 451 | .sender.name = "Fake Overføring AS"')")"
check 'mcp manual edit: adds a document' 'false false jpg' "$(echo "$R" | jq -r '"\(.isError // false) \(.structuredContent.invoice | "\(.noDocument) \(.documents | join(","))")"')"
R="$(mcpBank bank_manual_invoice_edit "$(echo "$MIND" | jq -c --arg id "$NMID" '.eInvoiceId = $id | .removeDocument = true')")"
check 'mcp manual edit: removeDocument -> "No document" again, payable' 'false true true metadata.json' \
    "$(echo "$R" | jq -r '"\(.isError // false) \(.structuredContent.invoice | "\(.noDocument) \(.payable)")"') $(ls "$NMDIR" | tr '\n' '|' | sed 's/|$//')"
jq -c '.paidBy = "personal-dashboard"' "$NMDIR/metadata.json" > "$TMP/nd-meta.json" && cat "$TMP/nd-meta.json" > "$NMDIR/metadata.json"
bankReq "$BANK" GET efakturas > /dev/null # renames it (NOT-PAID dropped)
PULL="$(docker exec "$OAPP" php /app/bin/bank-pull.php list | grep 'Fake Overføring AS')"
check 'pull list: a paid manual invoice without a document is listed' 'privat/2026/2026-12-27 - 451 kr - Fake Overføring AS' "$(echo "$PULL" | cut -f2)"
check 'pull done: deleted' "deleted	privat/2026/2026-12-27 - 451 kr - Fake Overføring AS" "$(echo "$PULL" | docker exec -i "$OAPP" php /app/bin/bank-pull.php done)"

# The unlock expiring mid-session: the next call is refused (nothing cached).
jq '.unlockedUntil = (now | floor) - 10' "$TMP/data/unlocks/bank-mcp.json" > "$TMP/unlock.new" && mv "$TMP/unlock.new" "$TMP/data/unlocks/bank-mcp.json"
check 'expired: mcp bank_status refused' "true $LOCKED" "$(mcpBank bank_status '{}' | mcpErrText)"
check 'expired: http oauth status -> 403' 403 "$(bankReq "$OAUTH" GET status | bankCode)"
check 'expired: logged' 1 "$(unlockLogEvents expired | wc -l | tr -d ' ')"

# Sign out of all banks over MCP: works, and locks bank-mcp.
unlockPost "$BANK" unlock '{"id":"bank-mcp","minutes":15}' > /dev/null
R="$(mcpBank bank_signout_all '{}')"
check 'mcp bank_signout_all ok' 'false examplebank ok' "$(echo "$R" | jq -r '"\(.isError // false) \(.structuredContent.results[0].connection) \(.structuredContent.results[0].logout)"')"
check 'mcp bank_signout_all locked bank-mcp' false "$(unlocksGet | jq -r '.unlocks[0].unlocked')"
check 'after sign-out: next mcp call refused' "true $LOCKED" "$(mcpBank bank_status '{}' | mcpErrText)"
check 'bank audit: signout-all over mcp' true "$(bankReq "$BANK" GET audit | bankBody | jq '[.entries[] | select(.action == "signout-all" and .outcome == "done" and .via == "mcp")] | length > 0')"

# devices.php unbanking locks what that device unlocked (only that).
UNB=dddddddd-dddd-4ddd-8ddd-dddddddddddd
printf '{"deviceId":"%s","deviceName":"Unbank device","authenticated":"SUCCESS","banking":true}\n' "$UNB" > "$TMP/data/devices/device-$UNB.json"
unlockPost "$BANK" unlock '{"id":"bank-mcp","minutes":15}' > /dev/null
docker exec "$OAPP" php /app/bin/devices.php unbanking "$UNB" > /dev/null
check 'unbanking another device: still unlocked' true "$(unlocksGet | jq -r '.unlocks[0].unlocked')"
docker exec "$OAPP" php /app/bin/devices.php banking "$UNB" > /dev/null
unlockPost "$UNB" unlock '{"id":"bank-mcp","minutes":15}' > /dev/null
check 'unlocked by the unbank device' 'true Unbank device' "$(unlocksGet | jq -r '.unlocks[0] | "\(.unlocked) \(.unlockedBy)"')"
OUT="$(docker exec "$OAPP" php /app/bin/devices.php unbanking "$UNB")"
check 'unbanking output' $'Unbank device (dddddddd): banking off\nLocked: Bank over MCP' "$OUT"
check 'unbanking locks bank-mcp' false "$(unlocksGet | jq -r '.unlocks[0].unlocked')"
check 'unbanking: banking flag removed' null "$(jq -r .banking "$TMP/data/devices/device-$UNB.json")"
check 'unlock log: unbanking event' 'Unbank device (dddddddd)' "$(unlockLogEvents unbanking | jq -r .device)"
check 'bank audit: unbanking mirrored' true "$(bankReq "$BANK" GET audit | bankBody | jq '[.entries[] | select(.action == "unlock" and .outcome == "unbanking" and .device == "Unbank device (dddddddd)")] | length > 0')"

# Worker down (network cut): status falls back to the saved state, the rest -> 503.
docker network disconnect "$TEST_NET" "$MOCK_CONTAINER" > /dev/null
R="$(bankReq "$BANK" GET status)"
check 'bank worker down: status -> 200' 200 "$(echo "$R" | bankCode)"
check 'bank worker down: workerUp false, state unknown' 'false examplebank unknown' "$(echo "$R" | bankBody | jq -r '"\(.workerUp) \(.connections[0].id) \(.connections[0].state)"')"
check 'bank worker down: savedAt kept' true "$(echo "$R" | bankBody | jq '.savedAt != null')"
check 'bank worker down: lastKnownState from the saved copy' logged-in "$(echo "$R" | bankBody | jq -r '.connections[0].lastKnownState')"
check 'bank worker down: per-connection savedAt' true "$(echo "$R" | bankBody | jq '.connections[0].savedAt == .savedAt and .savedAt != null')"
R="$(bankReq "$BANK" POST job '{"connection":"examplebank","action":"status"}')"
check 'bank worker down: job -> 503' 503 "$(echo "$R" | bankCode)"
check 'bank worker down: message' 'Bank worker unreachable.' "$(echo "$R" | bankBody | jq -r .error)"
R="$(bankReq "$BANK" POST "job/$JOB/input" "{\"value\":\"$SENTINEL\",\"kind\":\"bankid-pin\"}")"
check 'bank worker down: input -> 503' 503 "$(echo "$R" | bankCode)"
check 'bank worker down: input response has no value' 0 "$(echo "$R" | grep -c "$SENTINEL")"
unlockPost "$BANK" unlock '{"id":"bank-mcp","minutes":15}' > /dev/null
R="$(bankReq "$BANK" POST signout-all '{}')"
check 'bank worker down: signout-all -> 503' 503 "$(echo "$R" | bankCode)"
check 'bank worker down: signout-all still locks bank-mcp' false "$(unlocksGet | jq -r '.unlocks[0].unlocked')"
docker network connect "$TEST_NET" "$MOCK_CONTAINER" > /dev/null
check 'bank worker back: status workerUp' true "$(bankReq "$BANK" GET status | bankBody | jq -r .workerUp)"

# The typed value is nowhere: not in /data, not in the logs.
check 'sentinel not in /data' 0 "$(grep -rl "$SENTINEL" "$TMP/data" 2>/dev/null | wc -l)"
check 'sentinel not in app logs' 0 "$(docker logs personal-dashboard-test-app 2>&1 | grep -c "$SENTINEL")"
check 'sentinel not in mock logs' 0 "$(docker logs "$MOCK_CONTAINER" 2>&1 | grep -c "$SENTINEL")"

# --- archive finished TODO items (after the MCP tests: it removes their lines) ---
archive() { # json body
    curl -s -w '\n%{http_code}' -H "$AUTH" -H 'Content-Type: application/json' -d "$1" "$BASE/api/todo/archive"
}
W="$TMP/elsewhere"
rm -rf "$W"; git clone -q "$TMP/origin.git" "$W"
printf '# TODO\n\n## Section A\n\n- [x] Done one\n  - [x] Done child\n- [ ] Open\n  - [x] Open kid\n\n## Already empty\n\n## Section B\n- [x] Done two\n' > "$W/TODO.md"
git -C "$W" -c user.name=X -c user.email=x@example.com commit -q -am 'Archive fixture'
# Checked off "in March 2025": the month comes from this commit's date.
GIT_COMMITTER_DATE='2025-03-15T12:00:00+01:00' git -C "$W" -c user.name=X -c user.email=x@example.com commit -q --amend --no-edit
git -C "$W" push -q -f origin main

check 'archive without auth -> 401' 401 "$(status -d '{}' "$BASE/api/todo/archive")"
check 'archive without apply -> 400' 400 "$(archive '{}' | tail -1)"
check 'archive apply not bool -> 400' 400 "$(archive '{"apply":"yes"}' | tail -1)"
BEFORE="$(originHead)"
R="$(archive '{"apply":false}')"
check 'archive preview -> 200' 200 "$(echo "$R" | tail -1)"
check 'archive preview items' '2025-03 ## Section A - [x] Done one|2025-03 ## Section B - [x] Done two' \
    "$(echo "$R" | head -n -1 | jq -r '[.items[] | "\(.month) \(.section) \(.lines[0])"] | join("|")')"
check 'archive preview path' 'archive/2025-03.md' "$(echo "$R" | head -n -1 | jq -r '.items[0].path')"
check 'archive preview subtree' 2 "$(echo "$R" | head -n -1 | jq '.items[0].lines | length')"
check 'archive preview headings' '## Already empty|## Section B' "$(echo "$R" | head -n -1 | jq -r '.headings | join("|")')"
check 'archive preview committed nothing' "$BEFORE" "$(originHead)"

R="$(archive '{"apply":true}')"
check 'archive apply -> 200' 200 "$(echo "$R" | tail -1)"
check 'archive apply committed' true "$(echo "$R" | head -n -1 | jq -r .committed)"
check 'archive: TODO.md left' "$(printf '# TODO\n\n## Section A\n\n- [ ] Open\n  - [x] Open kid')" "$(originTodo)"
NOW_MONTH="$(date -u +%Y-%m)"  # PHP runs in UTC
check 'archive: empty heading to this month' "$(printf '# Archive %s\n\n## Already empty' "$NOW_MONTH")" \
    "$(git --git-dir="$TMP/origin.git" show main:archive/$NOW_MONTH.md)"
check 'archive: month file' "$(printf '# Archive 2025-03\n\n## Section A\n\n- [x] Done one\n  - [x] Done child\n\n## Section B\n\n- [x] Done two')" \
    "$(git --git-dir="$TMP/origin.git" show main:archive/2025-03.md)"
check 'archive: one commit, all files' "TODO.md archive/2025-03.md archive/$NOW_MONTH.md" \
    "$(git --git-dir="$TMP/origin.git" show --format= --name-only main | LC_ALL=C sort | tr '\n' ' ' | sed 's/ $//')"
check 'archive: commit message' "Archive 2 finished TODO item(s) and 2 empty heading(s) to archive/2025-03.md, archive/$NOW_MONTH.md" "$(originSubject)"
AFTER="$(originHead)"
R="$(archive '{"apply":true}')"
check 'archive replay not committed' false "$(echo "$R" | head -n -1 | jq -r .committed)"
check 'archive replay pushed nothing' "$AFTER" "$(originHead)"
check 'archive via MCP: preview empty' 0 "$(mcpTool "$TOKEN" todo_archive '{"apply":false}' | jq -r '.content[0].text' | jq '.items | length')"

# --- todo_items / todo_item_update (model rules: tests/todo-model-test.js) ---
items() { curl -s -H "$AUTH" "$BASE/api/todo/items$1"; }
itemUpdate() { # json body
    curl -s -w '\n%{http_code}' -H "$AUTH" -H 'Content-Type: application/json' -d "$1" "$BASE/api/todo/item"
}
rm -rf "$W"; git clone -q "$TMP/origin.git" "$W"
printf '# TODO\n\n## Work\n- [ ] (due 2020-01-01) Late\n- [x] Done\n- [-] Declined\n- [ ] (not before 2099-01-01) Later\n  - [ ] Later child\n\n## Home\n- [ ] Paint\n' > "$W/TODO.md"
git -C "$W" -c user.name=X -c user.email=x@example.com commit -q -am 'Items fixture'
git -C "$W" push -q origin main
R="$(items '')"
check 'items: open, not snoozed' 'Late|Paint' "$(echo "$R" | jq -r '[.items[].text] | join("|")')"
check 'items: overdue, later' '1 1 overdue' "$(echo "$R" | jq -r '"\(.overdue) \(.later) \(.items[0].dueState)"')"
check 'items: sha = head' "$(originHead)" "$(echo "$R" | jq -r .sha)"
check 'items: include_snoozed' 4 "$(items '?include_snoozed=true' | jq '.items | length')"
check 'items: section' 'Paint' "$(items '?section=home' | jq -r '[.items[].text] | join("|")')"
check 'items: unknown list -> 400' 400 "$(status -H "$AUTH" "$BASE/api/todo/items?list=nope")"
check 'items via MCP = API' "$(echo "$R" | jq -c 'del(.now)')" "$(mcpTool "$TOKEN" todo_items '{"list":"main"}' | jq -c '.structuredContent | del(.now)')"
check 'items via MCP: include_snoozed bool' 4 "$(mcpTool "$TOKEN" todo_items '{"include_snoozed":true}' | jq '.structuredContent.items | length')"
SHA="$(echo "$R" | jq -r .sha)"
PAINT="$(echo "$R" | jq -r '.items[1].id')"
LATE="$(echo "$R" | jq -r '.items[0].id')"
pushElsewhere 's/^## Home$/## Home and garden/'
R="$(itemUpdate "{\"id\":\"$PAINT\",\"baseSha\":\"$SHA\",\"action\":\"check\"}")"
check 'item check (stale base, merged) -> 200' 200 "$(echo "$R" | tail -1)"
check 'item check: line' '- [x] Paint' "$(echo "$R" | head -n -1 | jq -r .line)"
check 'item check: both edits kept' $'## Home and garden\n- [x] Paint' "$(originTodo | tail -2)"
check 'item check: commit message' 'Check: Paint' "$(originSubject)"
R="$(itemUpdate "{\"id\":\"$PAINT\",\"baseSha\":\"$SHA\",\"action\":\"check\"}")"
check 'item check replay: no commit' false "$(echo "$R" | head -n -1 | jq -r .committed)"
R="$(itemUpdate "{\"id\":\"$PAINT\",\"baseSha\":\"$SHA\",\"action\":\"drop\"}")"
check 'item drop of a line changed since -> 409' 409 "$(echo "$R" | tail -1)"
R="$(mcpTool "$TOKEN" todo_item_update "{\"id\":\"$LATE\",\"baseSha\":\"$SHA\",\"action\":\"snooze\",\"until\":\"2099-02-01 08:00\"}")"
check 'item snooze via MCP' '- [ ] (not before 2099-02-01 08:00) (due 2020-01-01) Late' "$(echo "$R" | jq -r .structuredContent.line)"
check 'item snooze: in origin' '- [ ] (not before 2099-02-01 08:00) (due 2020-01-01) Late' "$(originTodo | sed -n 4p)"
check 'items: nothing open left' 0 "$(items '' | jq '.items | length')"
check 'item bad action -> 400' 400 "$(itemUpdate "{\"id\":\"$LATE\",\"baseSha\":\"$SHA\",\"action\":\"nope\"}" | tail -1)"
check 'item missing id -> 400' 400 "$(itemUpdate "{\"baseSha\":\"$SHA\",\"action\":\"check\"}" | tail -1)"

exit $fail
