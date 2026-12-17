# MCP endpoint checks. Sourced by smoke-test.sh (uses check, status, save,
# originTodo, pushElsewhere, $BASE, $AUTH, $TMP). Does not exit.
TOKEN=eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee

mcpRaw() { # token, json body, extra curl args...
    local t="$1" b="$2"; shift 2
    curl -s -H "Authorization: bearer $t" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' "$@" -d "$b" "$BASE/mcp"
}
mcp() { # token, method, params-json: prints the response body
    mcpRaw "$1" "$(jq -nc --arg m "$2" --argjson p "$3" '{jsonrpc:"2.0", id:1, method:$m, params:$p}')"
}
mcpTool() { # token, tool name, args-json: prints .result
    mcp "$1" tools/call "$(jq -nc --arg n "$2" --argjson a "$3" '{name:$n, arguments:$a}')" | jq -c .result
}
mcpStatus() { # json body, extra curl args...
    local b="$1"; shift
    curl -s -o /dev/null -w '%{http_code}' -H "Authorization: bearer $TOKEN" -H 'Content-Type: application/json' "$@" -d "$b" "$BASE/mcp"
}
# "<isError> <http code>" of one tool call.
mcpErrAndCode() { # tool name, args-json
    local out
    out="$(curl -s -w '\n%{http_code}' -H "Authorization: bearer $TOKEN" -H 'Content-Type: application/json' \
        -d "$(jq -nc --arg n "$1" --argjson a "$2" '{jsonrpc:"2.0", id:1, method:"tools/call", params:{name:$n, arguments:$a}}')" "$BASE/mcp")"
    echo "$(echo "$out" | head -n -1 | jq -r .result.isError) $(echo "$out" | tail -1)"
}
PING='{"jsonrpc":"2.0","id":1,"method":"ping"}'
originHeadSha() { git --git-dir="$TMP/origin.git" rev-parse main; }

check 'initialize echoes version' 2025-06-18 "$(mcp "$TOKEN" initialize '{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}' | jq -r .result.protocolVersion)"
check 'unknown version -> newest' 2025-11-25 "$(mcp "$TOKEN" initialize '{"protocolVersion":"1999-01-01"}' | jq -r .result.protocolVersion)"
check 'initialize server name' personal-dashboard "$(mcp "$TOKEN" initialize '{"protocolVersion":"2025-06-18"}' | jq -r .result.serverInfo.name)"
check 'tools/list matches route table' "$(php -r 'require "src/common/routes.php"; $n = array_map(fn($r) => $r["tool"]["name"], apiTools()); sort($n); echo implode(" ", $n);')" "$(mcp "$TOKEN" tools/list '{}' | jq -r '[.result.tools[].name]|sort|join(" ")')"
check 'empty schema is object' object "$(mcp "$TOKEN" tools/list '{}' | jq -r '.result.tools[]|select(.name=="status_get").inputSchema.properties|type')"
check 'parity todo_get' "$(curl -s -H "$AUTH" "$BASE/api/todo")" "$(mcpTool "$TOKEN" todo_get '{}' | jq -r '.content[0].text')"
check 'parity status_get' "$(curl -s -H "$AUTH" "$BASE/api/status")" "$(mcpTool "$TOKEN" status_get '{}' | jq -r '.content[0].text')"
check 'file_get' "$(curl -s -H "$AUTH" "$BASE/api/file?path=TODO.md")" "$(mcpTool "$TOKEN" file_get '{"path":"TODO.md"}' | jq -r '.content[0].text')"
check 'structuredContent is the data' "$(curl -s -H "$AUTH" "$BASE/api/files" | jq -c .)" "$(mcpTool "$TOKEN" files_list '{}' | jq -c .structuredContent)"
check 'status_service unknown isError, HTTP 200' 'true 200' "$(mcpErrAndCode status_service '{"id":"nope"}')"
check 'status_service id wrong type' 'true 200' "$(mcpErrAndCode status_service '{"id":5}')"
check 'status_service id wrong type: message' 'id must be a string.' "$(mcpTool "$TOKEN" status_service '{"id":5}' | jq -r '.content[0].text | fromjson | .error')"
check 'todo_save missing args isError' true "$(mcpTool "$TOKEN" todo_save '{}' | jq -r .isError)"
check 'tools/call no arguments' true "$(mcp "$TOKEN" tools/call '{"name":"todo_save"}' | jq -r .result.isError)"
check 'no trace on tool error' 0 "$(mcpTool "$TOKEN" todo_save '{}' | grep -c '#0')"

# Round trip of non-ASCII through a save.
G="$(curl -s -H "$AUTH" "$BASE/api/todo")"
NS="$(echo "$G" | jq -r .sha)"
NC="$(echo "$G" | jq -r .content)"$'\n- [ ] æøå'
mcpTool "$TOKEN" todo_save "$(jq -nc --arg b "$NS" --arg c "$NC" '{baseSha:$b, content:$c, message:"MCP: æøå"}')" > /dev/null
check 'æøå round trip' 'æøå' "$(mcpTool "$TOKEN" file_get '{"path":"TODO.md"}' | jq -r '.content[0].text' | grep -o 'æøå' | head -1)"

# Two clashing saves from the same base, changing the same line.
BS="$(originHeadSha)"
BT="$(git --git-dir="$TMP/origin.git" show "$BS":TODO.md)"
mcpTool "$TOKEN" todo_save "$(jq -nc --arg b "$BS" --arg c "$(echo "$BT" | sed 's/^\(- \[.\] Alpha.*\)$/\1 one/')" '{baseSha:$b, content:$c, message:"First"}')" > /dev/null
R="$(mcpTool "$TOKEN" todo_save "$(jq -nc --arg b "$BS" --arg c "$(echo "$BT" | sed 's/^\(- \[.\] Alpha.*\)$/\1 two/')" '{baseSha:$b, content:$c, message:"Second"}')")"
check '409 isError with hunks' 'true 1' "$(echo "$R" | jq -r '[.isError, (.content[0].text | fromjson | .details.hunks | length)] | join(" ")')"
check 'commit names device' 1 "$(git --git-dir="$TMP/origin.git" log -1 --format=%B main | grep -c 'Harness pre-approved device')"

check 'ping result is object' '{}' "$(mcp "$TOKEN" ping '{}' | jq -c .result)"
check 'unknown method' -32601 "$(mcp "$TOKEN" nope '{}' | jq -r .error.code)"
check 'unknown tool' -32602 "$(mcp "$TOKEN" tools/call '{"name":"nope"}' | jq -r .error.code)"
check 'notification -> 202' 202 "$(mcpStatus '{"jsonrpc":"2.0","method":"notifications/initialized"}')"
check 'GET -> 405' 405 "$(status -H "$AUTH" "$BASE/mcp")"
check 'DELETE -> 405' 405 "$(status -X DELETE -H "$AUTH" "$BASE/mcp")"
check 'bad Origin -> 403' 403 "$(mcpStatus "$PING" -H 'Origin: https://evil.example')"
check 'claude Origin ok' 200 "$(mcpStatus "$PING" -H 'Origin: https://claude.ai')"
check 'bad protocol version -> 400' 400 "$(mcpStatus "$PING" -H 'MCP-Protocol-Version: 1999-01-01')"
check 'good protocol version ok' 200 "$(mcpStatus "$PING" -H 'MCP-Protocol-Version: 2025-06-18')"
check 'no token -> 401' 401 "$(curl -s -o /dev/null -w '%{http_code}' -d "$PING" "$BASE/mcp")"
check 'bad token -> 401' 401 "$(curl -s -o /dev/null -w '%{http_code}' -H 'Authorization: bearer nope' -d "$PING" "$BASE/mcp")"
check 'WWW-Authenticate' 1 "$(curl -s -D - -o /dev/null -d "$PING" "$BASE/mcp" | grep -c "^WWW-Authenticate: Bearer resource_metadata=\"$BASE/.well-known/oauth-protected-resource\"")"
check '401 keeps JSON body' 'Missing Authorization header.' "$(curl -s -d "$PING" "$BASE/mcp" | jq -r .error)"
check 'bad JSON -> -32700' -32700 "$(mcpRaw "$TOKEN" 'nope' | jq -r .error.code)"
check 'bad JSON -> HTTP 400' 400 "$(mcpStatus 'nope')"
check 'batch -> -32600' -32600 "$(mcpRaw "$TOKEN" '[]' | jq -r .error.code)"
check 'under prefix' 200 "$(curl -s -o /dev/null -w '%{http_code}' -H "$AUTH" -H 'Content-Type: application/json' -d "$PING" "$BASE/personal-dashboard/mcp")"

check 'PRM resource' "$BASE/mcp" "$(curl -s "$BASE/.well-known/oauth-protected-resource" | jq -r .resource)"
for p in /.well-known/oauth-protected-resource/personal-dashboard/mcp /personal-dashboard/.well-known/oauth-protected-resource; do
    check "PRM at $p" "$BASE/mcp" "$(curl -s "$BASE$p" | jq -r .resource)"
done
for p in /.well-known/oauth-authorization-server /.well-known/openid-configuration /.well-known/oauth-authorization-server/personal-dashboard /.well-known/openid-configuration/personal-dashboard /personal-dashboard/.well-known/openid-configuration /personal-dashboard/.well-known/oauth-authorization-server; do
    check "AS at $p" "$BASE S256 none $BASE/oauth/authorize $BASE/oauth/token $BASE/oauth/register" "$(curl -s "$BASE$p" | jq -r '[.issuer, .code_challenge_methods_supported[0], .token_endpoint_auth_methods_supported[0], .authorization_endpoint, .token_endpoint, .registration_endpoint] | join(" ")')"
done
CB=https://claude.ai/api/mcp/auth_callback
register() { # json body: prints "<http code> <client_secret>"
    local out
    out="$(curl -s -w '\n%{http_code}' -H 'Content-Type: application/json' -d "$1" "$BASE/oauth/register")"
    echo "$(echo "$out" | tail -1) $(echo "$out" | head -n -1 | jq -r .client_secret)"
}
check 'register ok, no secret' '201 null' "$(register "{\"redirect_uris\":[\"$CB\"]}")"
check 'register response' 'none ["authorization_code"] 32' "$(curl -s -H 'Content-Type: application/json' -d "{\"redirect_uris\":[\"$CB\"]}" "$BASE/oauth/register" | jq -r '[.token_endpoint_auth_method, (.grant_types|tojson), (.client_id|length)] | join(" ")')"
check 'register no-store' 1 "$(curl -s -D - -o /dev/null -H 'Content-Type: application/json' -d "{\"redirect_uris\":[\"$CB\"]}" "$BASE/oauth/register" | grep -ic '^Cache-Control: no-store')"
check 'register dedupes redirects' 1 "$(curl -s -H 'Content-Type: application/json' -d "{\"redirect_uris\":[\"$CB\",\"$CB\",\"$CB\"]}" "$BASE/oauth/register" | jq -r '.redirect_uris | length')"
check 'register bad redirect' '400 null' "$(register '{"redirect_uris":["https://evil.example/cb"]}')"
check 'register bad redirect: error' invalid_redirect_uri "$(curl -s -H 'Content-Type: application/json' -d '{"redirect_uris":["https://evil.example/cb"]}' "$BASE/oauth/register" | jq -r .error)"
check 'register mixed redirects' '400 null' "$(register "{\"redirect_uris\":[\"$CB\",\"https://evil.example/cb\"]}")"
check 'register no redirects' '400 null' "$(register '{}')"
check 'register empty redirects' '400 null' "$(register '{"redirect_uris":[]}')"

# --- OAuth flow: authorize, approval by the code on the page, token, cleanup ---
OAPP=personal-dashboard-test-app
CB2=https://claude.com/api/mcp/auth_callback
ZERO_CLIENT=00000000000000000000000000000000
newClient() { curl -s -H 'Content-Type: application/json' -d "{\"redirect_uris\":[\"$CB\"]}" "$BASE/oauth/register" | jq -r .client_id; }
pkce() { php -r 'echo rtrim(strtr(base64_encode(hash("sha256", $argv[1], true)), "+/", "-_"), "=");' "$1"; }
authorize() { # client id, redirect uri, challenge, extra curl args (a later param wins over an earlier one)
    local c="$1" r="$2" ch="$3"; shift 3
    curl -s -G --data-urlencode "client_id=$c" --data-urlencode "redirect_uri=$r" --data-urlencode response_type=code \
        --data-urlencode code_challenge_method=S256 --data-urlencode "code_challenge=$ch" "$@" "$BASE/oauth/authorize"
}
GOOD_CHALLENGE="$(pkce good-verifier)"
queryParam() { php -r 'parse_str((string)parse_url($argv[1], PHP_URL_QUERY), $q); echo $q[$argv[2]] ?? "";' "$1" "$2"; }
requestUrl() { echo "$BASE/oauth/authorize?request=$1"; }
requestLocation() { curl -s -o /dev/null -w '%{redirect_url}' "$(requestUrl "$1")"; }
approve() { docker exec "$OAPP" php /app/bin/devices.php approve "$1"; }
codeFiles() { find "$TMP/data/oauth/codes" -name '*.json' 2>/dev/null | wc -l; }
deviceFiles() { find "$TMP/data/devices" -name "device-$1*.json" | wc -l; }
codeFile() { printf %s "$1" | sha256sum | cut -d' ' -f1; }
expire() { # kind, id
    local f="$TMP/data/oauth/$1/$2.json"
    jq '.expiresAt = 1' "$f" > "$f.new" && mv "$f.new" "$f"
}
# Registers a client and starts authorize. Prints "<client> <request id> <page's code> <verifier>".
oauthStart() { # optional state
    local client verifier location request args=()
    client="$(newClient)"
    verifier="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    [ $# -gt 0 ] && args=(--data-urlencode "state=$1")
    location="$(authorize "$client" "$CB" "$(pkce "$verifier")" "${args[@]}" -o /dev/null -w '%{redirect_url}')"
    request="$(queryParam "$location" request)"
    echo "$client $request $(curl -s "$(requestUrl "$request")" | grep -oE 'approve-device\.sh [a-f0-9]{8}' | cut -d' ' -f2) $verifier"
}
# A flow taken through approval. Prints "<client> <code> <verifier>".
oauthApproved() {
    local client request short verifier
    read -r client request short verifier <<< "$(oauthStart)"
    approve "$short" > /dev/null
    echo "$client $(queryParam "$(requestLocation "$request")" code) $verifier"
}
tokenPost() { # code, client, redirect uri, verifier, extra curl args
    local code="$1" client="$2" uri="$3" verifier="$4"; shift 4
    curl -s --data-urlencode grant_type=authorization_code --data-urlencode "code=$code" --data-urlencode "client_id=$client" \
        --data-urlencode "redirect_uri=$uri" --data-urlencode "code_verifier=$verifier" "$@" "$BASE/oauth/token"
}

C1="$(newClient)"
check 'authorize -> 303 to request' 303 "$(authorize "$C1" "$CB" "$GOOD_CHALLENGE" -o /dev/null -w '%{http_code}')"
check 'authorize under prefix keeps prefix' "$BASE/personal-dashboard/oauth/authorize" "$(curl -s -G --data-urlencode "client_id=$C1" --data-urlencode "redirect_uri=$CB" --data-urlencode response_type=code --data-urlencode code_challenge_method=S256 --data-urlencode "code_challenge=$GOOD_CHALLENGE" -o /dev/null -w '%{redirect_url}' "$BASE/personal-dashboard/oauth/authorize" | sed 's/?.*//')"
check 'authorize POST not routed' 404 "$(status -d x=1 "$BASE/oauth/authorize")"
check 'token GET not routed' 404 "$(status "$BASE/oauth/token")"

STATE='a b&c=<x>'
read -r FC FR FK FV <<< "$(oauthStart "$STATE")"
check 'request id is 32 hex' 1 "$(echo "$FR" | grep -cE '^[a-f0-9]{32}$')"
PAGE="$(curl -s "$(requestUrl "$FR")")"
HEADERS="$(curl -s -D - -o /dev/null "$(requestUrl "$FR")")"
check 'page shows approve command' 1 "$(echo "$PAGE" | grep -cE 'Approve on your laptop.*\./approve-device\.sh [a-f0-9]{8}')"
check 'page asks to approve only own flow' 1 "$(echo "$PAGE" | grep -c 'Only approve if you started this from claude.ai yourself, just now\.')"
check 'page reloads itself' 1 "$(echo "$PAGE" | grep -c '<meta http-equiv="refresh" content="3">')"
check 'page CSP' 1 "$(echo "$HEADERS" | grep -ic "^Content-Security-Policy: frame-ancestors 'none'")"
check 'page no-store' 1 "$(echo "$HEADERS" | grep -ic '^Cache-Control: no-store')"
check 'state not in page' 0 "$(echo "$PAGE" | grep -c '<x>')"
FD="$(jq -r .deviceId "$TMP/data/oauth/requests/$FR.json")"
check 'full device id not in page' 0 "$(echo "$PAGE" | grep -c "$FD")"
check 'device is marked and pending' "claude.ai connector $FK|NOT_YET|oauth" "$(jq -r '[.deviceName, .authenticated, .source] | join("|")' "$TMP/data/devices/device-$FD.json")"
check 'pending device refused on /mcp' 401 "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: bearer $FD" -d "$PING" "$BASE/mcp")"
check 'pending device: why' 'Device not approved.' "$(curl -s -H "Authorization: bearer $FD" -d "$PING" "$BASE/mcp" | jq -r .error)"

check 'unknown client: error page, no redirect' 400 "$(authorize "$ZERO_CLIENT" "$CB" "$GOOD_CHALLENGE" -o /dev/null -w '%{http_code}')"
check 'unknown client: no Location' '' "$(authorize "$ZERO_CLIENT" "$CB" "$GOOD_CHALLENGE" -o /dev/null -w '%{redirect_url}')"
check 'bad client_id shape' 400 "$(authorize '../clients/x' "$CB" "$GOOD_CHALLENGE" -o /dev/null -w '%{http_code}')"
check 'client_id as array: no 500' 400 "$(status -g "$BASE/oauth/authorize?client_id[]=x&redirect_uri=$CB")"
check 'unregistered redirect: no redirect' 400 "$(authorize "$C1" 'https://evil.example/cb' "$GOOD_CHALLENGE" -o /dev/null -w '%{http_code}')"
check 'unregistered redirect: no Location' '' "$(authorize "$C1" 'https://evil.example/cb' "$GOOD_CHALLENGE" -o /dev/null -w '%{redirect_url}')"
check 'allowed redirect, other client: no redirect' 400 "$(authorize "$C1" "$CB2" "$GOOD_CHALLENGE" -o /dev/null -w '%{http_code}')"
check 'error page CSP' 1 "$(authorize "$ZERO_CLIENT" "$CB" "$GOOD_CHALLENGE" -o /dev/null -D - | grep -ic "^Content-Security-Policy: frame-ancestors 'none'")"
check 'plain PKCE refused' invalid_request "$(queryParam "$(authorize "$C1" "$CB" "$GOOD_CHALLENGE" --data-urlencode code_challenge_method=plain -o /dev/null -w '%{redirect_url}')" error)"
check 'empty challenge refused' invalid_request "$(queryParam "$(authorize "$C1" "$CB" '' -o /dev/null -w '%{redirect_url}')" error)"
check 'response_type token refused' invalid_request "$(queryParam "$(authorize "$C1" "$CB" "$GOOD_CHALLENGE" --data-urlencode response_type=token -o /dev/null -w '%{redirect_url}')" error)"
check 'error redirect keeps state' s1 "$(queryParam "$(authorize "$C1" "$CB" '' --data-urlencode state=s1 -o /dev/null -w '%{redirect_url}')" state)"
check 'wrong resource' invalid_target "$(queryParam "$(authorize "$C1" "$CB" "$GOOD_CHALLENGE" --data-urlencode resource=https://evil.example/mcp -o /dev/null -w '%{redirect_url}')" error)"
check 'right resource' 303 "$(authorize "$C1" "$CB" "$GOOD_CHALLENGE" --data-urlencode "resource=$BASE/mcp" -o /dev/null -w '%{http_code}')"
GOODQ="client_id=$C1&redirect_uri=$CB&response_type=code&code_challenge_method=S256&code_challenge=$GOOD_CHALLENGE"
check 'state not UTF-8 refused' invalid_request "$(queryParam "$(curl -s -o /dev/null -w '%{redirect_url}' "$BASE/oauth/authorize?$GOODQ&state=%ff")" error)"
check 'state as array refused' invalid_request "$(queryParam "$(curl -s -g -o /dev/null -w '%{redirect_url}' "$BASE/oauth/authorize?$GOODQ&state[]=x")" error)"
check 'challenge not base64url refused' invalid_request "$(queryParam "$(curl -s -o /dev/null -w '%{redirect_url}' "$BASE/oauth/authorize?client_id=$C1&redirect_uri=$CB&response_type=code&code_challenge_method=S256&code_challenge=%ff")" error)"
check 'unknown request' 400 "$(status "$(requestUrl "$ZERO_CLIENT")")"
check 'request as array: no 500' 400 "$(status -g "$BASE/oauth/authorize?request[]=x")"
# A User-Agent json_encode refuses must not leave an empty device file: that breaks devices.php for every device.
authorize "$C1" "$CB" "$GOOD_CHALLENGE" -A $'bad\xff' -o /dev/null
check 'odd User-Agent: device admin still works' 0 "$(docker exec "$OAPP" php /app/bin/devices.php pending > /dev/null 2>&1; echo $?)"

check 'pending: reload gives no code' 200 "$(status "$(requestUrl "$FR")")"
PHONE=22222222-2222-4222-8222-222222222222
curl -s -H 'Content-Type: application/json' -d "{\"deviceId\":\"$PHONE\",\"deviceName\":\"oauth-test-phone\"}" "$BASE/api/authenticate" > /dev/null
check 'connector not in picker' 0 "$(docker exec "$OAPP" php /app/bin/devices.php pending | grep -c connector)"
check 'phone still in picker' 1 "$(docker exec "$OAPP" php /app/bin/devices.php pending | grep -c oauth-test-phone)"

APPROVED="$(approve "$FK")"
DEVICE_ID="$FD"
check 'approve by the code on the page' "Approved: claude.ai connector $FK ($FK)" "$APPROVED"
check 'approve of a connector does not print the full id' 0 "$(echo "$APPROVED" | grep -c "$FD")"
REDIRECT="$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "$(requestUrl "$FR")")"
LOCATION="${REDIRECT#* }"
check 'approved: 302' 302 "${REDIRECT%% *}"
check 'approved: redirect' "$CB" "${LOCATION%%\?*}"
check 'approved: code in redirect' 1 "$(echo "$LOCATION" | grep -c '[?&]code=')"
check 'state intact' "$STATE" "$(queryParam "$LOCATION" state)"
check 'full device id not in redirect' 0 "$(echo "$LOCATION" | grep -c "$DEVICE_ID")"
CODE="$(queryParam "$LOCATION" code)"
check 'code stored by hash only' '0 1' "$(grep -rl "$CODE" "$TMP/data/oauth" | wc -l) $(find "$TMP/data/oauth/codes" -name "$(codeFile "$CODE").json" | wc -l)"
check 'second reload: no code' 400 "$(status "$(requestUrl "$FR")")"
check 'token: grant_type' unsupported_grant_type "$(tokenPost "$CODE" "$FC" "$CB" "$FV" --data-urlencode grant_type=password | jq -r .error)"
check 'token: missing verifier' invalid_request "$(curl -s --data-urlencode grant_type=authorization_code --data-urlencode "code=$CODE" --data-urlencode "client_id=$FC" --data-urlencode "redirect_uri=$CB" "$BASE/oauth/token" | jq -r .error)"
check 'token: array code' invalid_request "$(curl -s --data-urlencode grant_type=authorization_code --data-urlencode 'code[]=x' --data-urlencode "client_id=$FC" --data-urlencode "redirect_uri=$CB" --data-urlencode "code_verifier=$FV" "$BASE/oauth/token" | jq -r .error)"
check 'token: request id is not a code' invalid_grant "$(tokenPost "$FR" "$FC" "$CB" "$FV" | jq -r .error)"
TOKEN_OUT="$(tokenPost "$CODE" "$FC" "$CB" "$FV" -D "$TMP/token-headers")"
check 'token ok' "$DEVICE_ID" "$(echo "$TOKEN_OUT" | jq -r .access_token)"
check 'token type' Bearer "$(echo "$TOKEN_OUT" | jq -r .token_type)"
check 'token no-store' 1 "$(grep -ic '^Cache-Control: no-store' "$TMP/token-headers")"
check 'token works on /mcp' 2 "$(mcp "$DEVICE_ID" tools/list '{}' | jq -r '.result.tools[].name' | grep -cE '^(todo_get|status_get)$')"
check 'code reuse refused' invalid_grant "$(tokenPost "$CODE" "$FC" "$CB" "$FV" | jq -r .error)"

read -r C CODE V <<< "$(oauthApproved)"
check 'wrong verifier refused' invalid_grant "$(tokenPost "$CODE" "$C" "$CB" wrong-verifier | jq -r .error)"
check 'wrong verifier burns code' invalid_grant "$(tokenPost "$CODE" "$C" "$CB" "$V" | jq -r .error)"
read -r C CODE V <<< "$(oauthApproved)"
check 'wrong redirect refused' invalid_grant "$(tokenPost "$CODE" "$C" "$CB2" "$V" | jq -r .error)"
read -r C CODE V <<< "$(oauthApproved)"
check 'other client refused' invalid_grant "$(tokenPost "$CODE" "$(newClient)" "$CB" "$V" | jq -r .error)"
read -r C CODE V <<< "$(oauthApproved)"
check 'wrong resource at token refused' invalid_grant "$(tokenPost "$CODE" "$C" "$CB" "$V" --data-urlencode resource=https://evil.example/mcp | jq -r .error)"
read -r C CODE V <<< "$(oauthApproved)"
check 'right resource at token' Bearer "$(tokenPost "$CODE" "$C" "$CB" "$V" --data-urlencode "resource=$BASE/mcp" | jq -r .token_type)"
read -r C CODE V <<< "$(oauthApproved)"
expire codes "$(codeFile "$CODE")"
check 'expired code refused' invalid_grant "$(tokenPost "$CODE" "$C" "$CB" "$V" | jq -r .error)"
read -r C R K V <<< "$(oauthStart)"
RD="$(jq -r .deviceId "$TMP/data/oauth/requests/$R.json")"
approve "$K" > /dev/null
CODE="$(queryParam "$(requestLocation "$R")" code)"
rm -f "$TMP/data/devices/device-$RD.json"
check 'device revoked before token refused' invalid_grant "$(tokenPost "$CODE" "$C" "$CB" "$V" | jq -r .error)"

# Races: of parallel callers exactly one gets the code, and exactly one the token.
# Rarely hits the window between read and delete: these still pass with the
# delete-result checks removed, so they don't prove those checks.
read -r C R K V <<< "$(oauthStart)"
approve "$K" > /dev/null
for i in 1 2 3 4 5 6 7 8; do
    curl -s -o /dev/null -w '%{redirect_url}\n' "$(requestUrl "$R")" > "$TMP/race-$i" &
done
wait
check 'parallel reloads: one code' 1 "$(cat "$TMP"/race-* | grep -c '[?&]code=')"
CODE="$(queryParam "$(cat "$TMP"/race-* | grep '[?&]code=')" code)"
for i in 1 2 3 4 5 6 7 8; do
    tokenPost "$CODE" "$C" "$CB" "$V" > "$TMP/race-$i" &
done
wait
check 'parallel token: one token' 1 "$(cat "$TMP"/race-* | grep -c access_token)"

BEFORE="$(codeFiles)"
read -r C R K V <<< "$(oauthStart)"
curl -s "$(requestUrl "$R")" > /dev/null
check 'unapproved gives no code file' 0 "$(( $(codeFiles) - BEFORE ))"
check 'unapproved: no redirect' '' "$(requestLocation "$R")"
check 'unapproved: guessing the request id as code' invalid_grant "$(tokenPost "$R" "$C" "$CB" "$V" | jq -r .error)"

expire requests "$R"
approve "$K" > /dev/null
check 'approve after expiry: no code' 400 "$(status "$(requestUrl "$R")")"
check 'approve after expiry: no code file' 0 "$(( $(codeFiles) - BEFORE ))"

read -r C R K V <<< "$(oauthStart)"
expire requests "$R"
newClient > /dev/null
check 'expired NOT_YET connector deleted' 0 "$(deviceFiles "$K")"
check 'expired request deleted' 0 "$(find "$TMP/data/oauth/requests" -name "$R.json" | wc -l)"
check 'approve of deleted connector fails' 1 "$(approve "$K" > /dev/null 2>&1; echo $?)"
read -r C R K V <<< "$(oauthStart)"
approve "$K" > /dev/null
expire requests "$R"
newClient > /dev/null
check 'cleanup spares approved connector' 1 "$(deviceFiles "$K")"
check 'cleanup spares phone' 1 "$(deviceFiles "$PHONE")"
# A request pointing at a phone must not delete it: only marked devices go.
read -r C R K V <<< "$(oauthStart)"
jq --arg d "$PHONE" '.expiresAt = 1 | .deviceId = $d' "$TMP/data/oauth/requests/$R.json" > "$TMP/r.new"
mv "$TMP/r.new" "$TMP/data/oauth/requests/$R.json"
newClient > /dev/null
check 'cleanup spares unmarked device' 1 "$(deviceFiles "$PHONE")"
read -r C CODE V <<< "$(oauthApproved)"
CF="$(codeFile "$CODE")"
expire codes "$CF"
newClient > /dev/null
check 'expired code deleted' 0 "$(find "$TMP/data/oauth/codes" -name "$CF.json" | wc -l)"
OLD="$(newClient)"
YOUNG="$(newClient)"
touch -d '91 days ago' "$TMP/data/oauth/clients/$OLD.json"
touch -d '89 days ago' "$TMP/data/oauth/clients/$YOUNG.json"
newClient > /dev/null
check 'old client deleted' 0 "$(find "$TMP/data/oauth/clients" -name "$OLD.json" | wc -l)"
check 'younger client kept' 1 "$(find "$TMP/data/oauth/clients" -name "$YOUNG.json" | wc -l)"

rm -f "$TMP/data/devices/device-$DEVICE_ID.json"
check 'revoked token -> 401' 401 "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: bearer $DEVICE_ID" -d "$PING" "$BASE/mcp")"
check 'token not in logs' 0 "$(docker logs "$OAPP" 2>&1 | grep -c "$DEVICE_ID")"

# A credential-less /api/authenticate with a User-Agent json_encode refuses: the device file must be readable.
BADUA=33333333-3333-4333-8333-333333333333
curl -s -A $'bad\xff' -H 'Content-Type: application/json' -d "{\"deviceId\":\"$BADUA\",\"deviceName\":\"bad-ua-phone\"}" "$BASE/api/authenticate" > /dev/null
check 'authenticate odd User-Agent: devices pending ok' 0 "$(docker exec "$OAPP" php /app/bin/devices.php pending > /dev/null 2>&1; echo $?)"
check 'authenticate odd User-Agent: readable device file' "$BADUA" "$(jq -r .deviceId "$TMP/data/devices/device-$BADUA.json")"
# An empty device file is skipped, not fatal.
: > "$TMP/data/devices/device-99999999-9999-4999-8999-999999999999.json"
check 'empty device file: devices pending ok' 0 "$(docker exec "$OAPP" php /app/bin/devices.php pending > /dev/null 2>&1; echo $?)"
rm -f "$TMP/data/devices/device-99999999-9999-4999-8999-999999999999.json"

# A capital "Bearer", as real clients send it.
check 'Authorization: Bearer (capital B)' 200 "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "$PING" "$BASE/mcp")"

# file_save commits to origin.
FG="$(mcpTool "$TOKEN" file_get '{"path":"machinery/tractor.md"}' | jq -c '.structuredContent')"
FSHA="$(echo "$FG" | jq -r .sha)"
FCONTENT="$(echo "$FG" | jq -r .content)"$'\nMCP saved line'
FSAVED="$(mcpTool "$TOKEN" file_save "$(jq -nc --arg b "$FSHA" --arg c "$FCONTENT" '{path:"machinery/tractor.md", baseSha:$b, content:$c, message:"MCP file save"}')")"
check 'file_save ok' false "$(echo "$FSAVED" | jq -r '.isError // false')"
check 'file_save: commit on origin' 'MCP file save' "$(git --git-dir="$TMP/origin.git" log -1 --format=%s main)"
check 'file_save: content on origin' 1 "$(git --git-dir="$TMP/origin.git" show main:machinery/tractor.md | grep -c 'MCP saved line')"

# file_create commits a new file to origin.
FCREATED="$(mcpTool "$TOKEN" file_create '{"path":"notes/mcp.md","content":"# MCP\n","message":"MCP file create"}')"
check 'file_create ok' false "$(echo "$FCREATED" | jq -r '.isError // false')"
check 'file_create: commit on origin' 'MCP file create' "$(git --git-dir="$TMP/origin.git" log -1 --format=%s main)"
check 'file_create: content on origin' '# MCP' "$(git --git-dir="$TMP/origin.git" show main:notes/mcp.md)"

# file_delete removes the file on origin.
DSHA="$(mcpTool "$TOKEN" file_get '{"path":"notes/mcp.md"}' | jq -r '.structuredContent.sha')"
FDELETED="$(mcpTool "$TOKEN" file_delete "$(jq -nc --arg b "$DSHA" '{path:"notes/mcp.md", baseSha:$b, message:"MCP file delete"}')")"
check 'file_delete ok' false "$(echo "$FDELETED" | jq -r '.isError // false')"
check 'file_delete: commit on origin' 'MCP file delete' "$(git --git-dir="$TMP/origin.git" log -1 --format=%s main)"
check 'file_delete: gone on origin' 0 "$(git --git-dir="$TMP/origin.git" ls-tree -r --name-only main | grep -cx 'notes/mcp.md')"

# status_check: all services, then one; then status_service is the REST output byte for byte.
SC="$(mcpTool "$TOKEN" status_check '{"service":null}')"
check 'status_check null: ok' 'false 3' "$(echo "$SC" | jq -r '[(.isError // false), (.structuredContent.services | length)] | join(" ")')"
SC="$(mcpTool "$TOKEN" status_check '{"service":"host-test"}')"
check 'status_check one service' 'false host-test' "$(echo "$SC" | jq -r '[(.isError // false), .structuredContent.id] | join(" ")')"
check 'parity status_service' "$(curl -s -H "$AUTH" "$BASE/api/status/host-test")" "$(mcpTool "$TOKEN" status_service '{"id":"host-test"}' | jq -r '.content[0].text')"

# A tracked .md file that is not UTF-8: file_get must not answer with an empty success.
LW="$TMP/latin1"
rm -rf "$LW"; git clone -q "$TMP/origin.git" "$LW"
printf 'caf\xe9\n' >> "$LW/machinery/tractor.md"
git -C "$LW" -c user.name=X -c user.email=x@example.com commit -q -am 'Latin-1 byte'
git -C "$LW" push -q origin main
check 'file_get non-UTF-8: -32603' -32603 "$(mcp "$TOKEN" tools/call '{"name":"file_get","arguments":{"path":"machinery/tractor.md"}}' | jq -r .error.code)"
git -C "$LW" -c user.name=X -c user.email=x@example.com revert --no-edit HEAD > /dev/null
git -C "$LW" push -q origin main
check 'file_get works after restore' 1 "$(mcpTool "$TOKEN" file_get '{"path":"machinery/tractor.md"}' | jq -r '.content[0].text | fromjson | .content' | grep -c 'MCP saved line')"
