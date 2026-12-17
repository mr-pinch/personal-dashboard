#!/usr/bin/env bash
#
# Isolation test for the bank compose project (app/bank/docker-compose.yml).
# Brings bank-chrome, bank-proxy and bank-worker up with a fake config (one
# connection "fakebank") on throwaway dirs, under its own project name and
# its own internal networks, checks the network isolation and hardening,
# then tears everything down. Slow and needs Docker: check.sh runs it only
# with PD_BANK_TESTS=1.
set -uo pipefail
PROJECT=pd-bank-test
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

cat > "$PD_BANK_DATA/config.json" <<'JSON'
{
  "connections": [
    {
      "id": "fakebank",
      "implementation": "fakebank",
      "accounts": [
        { "number": "1234.56.78901", "name": "Fake brukskonto", "subject": "privat" }
      ]
    }
  ]
}
JSON

bank_up

CHROME="$(cid bank-chrome)"
PROXY="$(cid bank-proxy)"
WORKER="$(cid bank-worker)"
WORKER_IMAGE="$(docker inspect -f '{{.Config.Image}}' "$WORKER")"
CHROME_IP="$(ip_on "$CHROME" "$PD_BANK_BROWSER_NET")"
CHROME_EGRESS_IP="$(ip_on "$CHROME" "$PD_BANK_EGRESS_NET")"

# TCP probe in node (in the worker image): prints "OPEN" or "CLOSED <code>",
# so a probe that did not run at all (exec failure) never counts as closed.
PROBE='const [host, port] = process.argv.slice(1);
const s = require("net").connect({host, port: +port, timeout: 3000});
s.on("connect", () => { console.log("OPEN"); s.destroy(); });
s.on("timeout", () => { console.log("CLOSED timeout"); s.destroy(); });
s.on("error", e => console.log("CLOSED " + e.code));'
closed() { # description, probe output
    case "$2" in "CLOSED "*) check "$1 unreachable ($2)" ok ;; *) check "$1 unreachable (got '$2')" no ;; esac
}

# DevTools of connection 0 (fakebank) from the worker, by its pd-bank-browser
# IP (Chrome refuses a non-IP Host header). Chrome takes a few seconds.
devtools=""
for _ in $(seq 60); do
    devtools=$(compose exec -T bank-worker node -e \
        "fetch('http://$CHROME_IP:9300/json/version').then(r => r.text()).then(t => console.log(t), () => process.exit(1))" 2>/dev/null) && break
    sleep 1
done
echo "$devtools" | grep -q '"Browser"' && check "DevTools /json/version from bank-worker" ok \
    || { check "DevTools /json/version from bank-worker (ip '$CHROME_IP')" no; compose logs bank-chrome 2>&1 | tail -40; }

# Each container on exactly its networks.
nets_of() { docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$1" | tr ' ' '\n' | sed '/^$/d' | sort | tr '\n' ' '; }
want() { printf '%s\n' "$@" | sort | tr '\n' ' '; }
for pair in "$CHROME:$(want "$PD_BANK_BROWSER_NET" "$PD_BANK_EGRESS_NET")" \
            "$WORKER:$(want "$PD_BANK_CTL_NET" "$PD_BANK_BROWSER_NET")" \
            "$PROXY:$(want "$PD_BANK_EGRESS_NET" "${PROJECT}_default")"; do
    c="${pair%%:*}"; expect="${pair#*:}"; got="$(nets_of "$c")"
    [ "$got" = "$expect" ] && check "$(docker inspect -f '{{.Name}}' "$c") networks: $got" ok \
        || check "$(docker inspect -f '{{.Name}}' "$c") networks: '$got', want '$expect'" no
done

# bank-proxy is internet-facing: it must not reach DevTools or noVNC on any
# of Chrome's IPs.
for ip in "$CHROME_IP" "$CHROME_EGRESS_IP"; do
    for port in 9300 6080; do
        closed "from bank-proxy: bank-chrome $ip:$port" "$(compose exec -T bank-proxy node -e "$PROBE" "$ip" "$port" 2>&1)"
    done
done
# Positive control: the proxy itself does reach the internet.
out=$(compose exec -T bank-proxy node -e \
    "fetch('https://example.com/', {signal: AbortSignal.timeout(10000)}).then(r => console.log('REACHED ' + r.status), e => console.log('FAILED ' + e.message))" 2>&1)
case "$out" in "REACHED "*) check "bank-proxy reaches the internet ($out)" ok ;; *) check "bank-proxy reaches the internet (got '$out')" no ;; esac

# A container on pd-bank-ctl only (where the PHP app is): reaches the
# worker's API, but not Chrome.
ctl_probe() {
    docker run --rm --network "$PD_BANK_CTL_NET" --read-only --cap-drop ALL --security-opt no-new-privileges:true \
        --user "$CURRENT_UID:$CURRENT_GID" "$WORKER_IMAGE" node -e "$PROBE" "$@" 2>&1
}
out=$(ctl_probe bank-worker 8080)
[ "$out" = OPEN ] && check "from pd-bank-ctl: bank-worker:8080 reachable" ok || check "from pd-bank-ctl: bank-worker:8080 reachable (got '$out')" no
closed "from pd-bank-ctl: name bank-chrome" "$(ctl_probe bank-chrome 9300)"
for ip in "$CHROME_IP" "$CHROME_EGRESS_IP"; do
    for port in 9300 6080; do
        closed "from pd-bank-ctl: bank-chrome $ip:$port" "$(ctl_probe "$ip" "$port")"
    done
done

# The worker API listens on its pd-bank-ctl address only: Chrome (on
# pd-bank-browser) gets connection refused.
compose exec -T bank-chrome curl -sS -m 5 --noproxy '*' http://bank-worker:8080/ > /dev/null 2>&1; rc=$?
case $rc in 7|28) check "from bank-chrome: bank-worker:8080 not listening on pd-bank-browser (curl $rc)" ok ;;
    *) check "from bank-chrome: bank-worker:8080 not listening on pd-bank-browser (curl $rc)" no ;; esac

# No route out from Chrome without the proxy: by name and by IP.
compose exec -T bank-chrome curl -sS -m 5 --noproxy '*' https://example.com > /dev/null 2>&1; rc=$?
case $rc in 6|7|28) check "bank-chrome: no direct route to example.com (curl $rc)" ok ;; *) check "bank-chrome: no direct route to example.com (curl $rc)" no ;; esac
compose exec -T bank-chrome curl -sS -m 5 --noproxy '*' http://1.1.1.1/ > /dev/null 2>&1; rc=$?
case $rc in 7|28) check "bank-chrome: no direct route to 1.1.1.1 (curl $rc)" ok ;; *) check "bank-chrome: no direct route to 1.1.1.1 (curl $rc)" no ;; esac

# The proxy answers, and refuses a host that is not allowlisted.
code=$(compose exec -T bank-chrome curl -s -m 10 -x http://bank-proxy:3128 -o /dev/null -w '%{http_connect}' https://example.com 2>/dev/null)
[ "$code" = 403 ] && check "via bank-proxy: example.com refused (403)" ok || check "via bank-proxy: example.com refused (got '$code')" no

# The refusal was logged, and the test-only IP bypass is not on in compose.
sleep 1
grep -q '"host":"example.com".*"allowed":false' "$PD_BANK_DATA"/traffic/proxy-*.jsonl 2>/dev/null \
    && check "bank-proxy logged the refused example.com" ok || check "bank-proxy logged the refused example.com" no
if docker exec "$PROXY" env | grep -qE '^PD_PROXY_(ALLOW_IP_FOR_TESTS|PRIVATE_OK_HOSTS)='; then
    check "bank-proxy has no PD_PROXY_ALLOW_IP_FOR_TESTS or PD_PROXY_PRIVATE_OK_HOSTS" no
else
    check "bank-proxy has no PD_PROXY_ALLOW_IP_FOR_TESTS or PD_PROXY_PRIVATE_OK_HOSTS" ok
fi
# The fake bank's test-only BankID-per-payment mode (test/docker-compose.test.yml only).
if docker exec "$WORKER" env | grep -q '^PD_BANK_FAKEBANK_BANKID_EACH='; then
    check "bank-worker has no PD_BANK_FAKEBANK_BANKID_EACH" no
else
    check "bank-worker has no PD_BANK_FAKEBANK_BANKID_EACH" ok
fi

# The worker has no route out either (the marker shows the fetch really ran).
out=$(compose exec -T bank-worker node -e \
    "fetch('http://1.1.1.1/', {signal: AbortSignal.timeout(5000)}).then(r => console.log('REACHED ' + r.status), e => console.log('NOROUTE ' + (e.cause?.code ?? e.name)))" 2>&1)
case "$out" in "NOROUTE "*) check "bank-worker: no route to 1.1.1.1 ($out)" ok ;; *) check "bank-worker: no route to 1.1.1.1 (got '$out')" no ;; esac

# Only the proxy is on a network with a way out.
for c in "$CHROME" "$WORKER"; do
    name=$(docker inspect -f '{{.Name}}' "$c")
    nets=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$c")
    bad=""
    for n in $nets; do [ "$(docker network inspect -f '{{.Internal}}' "$n")" = true ] || bad="$bad $n"; done
    [ -z "$bad" ] && check "$name only on internal networks ($nets)" ok || check "$name on non-internal network:$bad" no
done

# Published ports: none at all. (Docker cannot publish ports of a container
# that is only on internal networks; noVNC is reached from the host at
# bank-chrome's IP, which is what the ssh tunnel targets.)
for c in "$CHROME" "$PROXY" "$WORKER"; do
    ports=$(docker port "$c")
    [ -z "$ports" ] && check "$(docker inspect -f '{{.Name}}' "$c") publishes no ports" ok || check "$(docker inspect -f '{{.Name}}' "$c") ports: '$ports'" no
done
vnc=""
for _ in $(seq 15); do
    vnc=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://$CHROME_IP:6080/vnc.html") && [ "$vnc" = 200 ] && break
    sleep 1
done
[ "$vnc" = 200 ] && check "noVNC answers from the host on $CHROME_IP:6080" ok || check "noVNC from the host on $CHROME_IP:6080 (got '$vnc')" no

# Chrome runs with its sandbox: no --no-sandbox, and its renderers/zygotes
# live in their own user namespace.
procs=$(compose exec -T bank-chrome ps -eo pid=,args= 2>&1)
echo "$procs" | grep -q -- '--user-data-dir=/profiles/fakebank' && check "chromium runs for fakebank" ok || check "chromium runs for fakebank" no
echo "$procs" | grep -q -- '--no-sandbox' && check "no --no-sandbox in bank-chrome" no || check "no --no-sandbox in bank-chrome" ok
sandboxed=$(compose exec -T bank-chrome sh -c '
    base=$(readlink /proc/1/ns/user); n=0
    for p in $(pgrep -f -- "--type=(zygote|renderer)"); do
        ns=$(readlink /proc/$p/ns/user 2>/dev/null) && [ "$ns" != "$base" ] && n=$((n + 1))
    done
    echo $n' 2>&1)
[ "${sandboxed:-0}" -gt 0 ] 2>/dev/null && check "chromium sandbox: $sandboxed processes in their own user namespace" ok \
    || check "chromium sandbox: no process in its own user namespace ('$sandboxed')" no

# Managed policy: no password manager, no autofill.
policy=$(compose exec -T bank-chrome cat /etc/chromium/policies/managed/pd.json 2>&1 | tr -d ' \n')
for p in '"PasswordManagerEnabled":false' '"AutofillAddressEnabled":false' '"AutofillCreditCardEnabled":false'; do
    case "$policy" in *"$p"*) check "chromium managed policy has $p" ok ;; *) check "chromium managed policy has $p (got '$policy')" no ;; esac
done

# Memory and pid limits.
for pair in "$CHROME 2147483648 512" "$WORKER 536870912 256" "$PROXY 268435456 128"; do
    read -r c mem pids <<< "$pair"
    got=$(docker inspect -f '{{.HostConfig.Memory}} {{.HostConfig.PidsLimit}}' "$c")
    [ "$got" = "$mem $pids" ] && check "$(docker inspect -f '{{.Name}}' "$c") limits: memory $mem, pids $pids" ok \
        || check "$(docker inspect -f '{{.Name}}' "$c") limits (want '$mem $pids', got '$got')" no
done

# Hardening on every container.
for c in "$CHROME" "$PROXY" "$WORKER"; do
    name=$(docker inspect -f '{{.Name}}' "$c")
    user=$(docker inspect -f '{{.Config.User}}' "$c")
    case "$user" in ""|0|0:*|root|root:*) check "$name runs as non-root (User '$user')" no ;; *) check "$name runs as non-root (User '$user')" ok ;; esac
    uid=$(docker exec "$c" id -u 2>&1)
    [ "$uid" = "$CURRENT_UID" ] && check "$name process uid $uid" ok || check "$name process uid '$uid'" no
    # SecurityOpt holds the whole seccomp JSON: print just "seccomp=custom".
    hard=$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} [{{range .HostConfig.SecurityOpt}}{{if eq (printf "%.8s" .) "seccomp="}}seccomp=custom {{else}}{{.}} {{end}}{{end}}] {{.HostConfig.Privileged}}' "$c")
    case "$hard" in "true [ALL] "*no-new-privileges:true*" false") check "$name hardened ($hard)" ok ;; *) check "$name hardened ($hard)" no ;; esac
    if [ "$c" = "$CHROME" ]; then
        case "$hard" in *seccomp=custom*) check "$name uses the vendored seccomp profile" ok ;; *) check "$name uses the vendored seccomp profile" no ;; esac
    fi
    docker inspect -f '{{range .Mounts}}{{.Source}} {{end}}' "$c" | grep -q docker.sock && check "$name has no Docker socket" no || check "$name has no Docker socket" ok
done

[ "$fail" -eq 0 ] && echo "All bank isolation tests OK."
exit $fail
