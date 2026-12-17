#!/usr/bin/env bash
#
# Deploy the bank stack (compose project pd-bank) on the server. Run
# ./app/deploy.sh first: it rsyncs app/ (including app/bank/) and creates the
# networks. Run from your laptop (it ssh's to the server).
#
# Rebuilding recreates bank-chrome and bank-worker, which ends bank
# sessions. So this refuses while any connection is logged in or has a
# running job, unless --force.
#
# --fake adds the fake bank (docker-compose.fake.yml, made-up data) and, if
# they are missing, a config.json and fnr file for it. See app/CLAUDE.md, Bank.
#
# Quiet on success (the build's output goes to a log, printed only on a
# failure); -v prints everything.
set -euo pipefail
. "$(dirname "$0")/../deploy-env.sh"
FORCE=0
FAKE=0
VERBOSE=0
for arg in "$@"; do
    case "$arg" in
        --force) FORCE=1 ;;
        --fake) FAKE=1 ;;
        -v|--verbose) VERBOSE=1 ;;
        *) echo "Usage: $0 [--force] [--fake] [-v]" >&2; exit 2 ;;
    esac
done

# Is the worker running? Only "not running" is safe to skip the check: a
# running worker that does not answer properly (401, 500, no secret in the
# app container) may still hold live sessions.
WORKER_UP="$(ssh $HOST "docker ps -q -f label=com.docker.compose.project=pd-bank -f label=com.docker.compose.service=bank-worker")"
BUSY=""
if [ -n "$WORKER_UP" ]; then
    # Asks the worker through the app container (it has the secret and sits
    # on pd-bank-ctl). The PHP goes over stdin, so no remote shell quoting.
    # One output line per problem: a busy connection, or a worker answer
    # that is not 200 (then sessions cannot be ruled out).
    BUSY="$(ssh $HOST docker exec -i personal-dashboard-container php <<'PHP'
<?php
require "/app/common/bank.php";
$r = bankWorker("GET", "/connections");
if (($r["code"] ?? null) !== 200) {
    echo "worker is running but did not answer 200 (" . ($r["code"] ?? "no answer") . "); sessions cannot be ruled out\n";
    exit(0);
}
if (!is_array($r["json"] ?? null) || !array_is_list($r["json"])) {
    echo "worker answered 200 but not with a list; sessions cannot be ruled out\n";
    exit(0);
}
foreach ($r["json"] as $c) {
    if (($c["state"] ?? "") === "logged-in" || !empty($c["busy"])) {
        echo ($c["id"] ?? "?") . " (" . ($c["state"] ?? "?") . (!empty($c["busy"]) ? ", job running" : "") . ")\n";
    }
}
PHP
)"
fi
if [ -n "$BUSY" ] && [ "$FORCE" != 1 ]; then
    echo "Refusing:" >&2
    echo "$BUSY" >&2
    echo "Sign out first, or run with --force." >&2
    exit 1
fi

# Say so before a normal deploy replaces a stack that was started with --fake.
FAKE_UP="$(ssh $HOST "docker ps -q -f label=com.docker.compose.project=pd-bank -f label=com.docker.compose.service=fakebank")"
if [ -n "$FAKE_UP" ] && [ "$FAKE" != 1 ]; then
    echo "Note: the running stack has the fake bank; this deploy removes it."
    echo "If data/bank/config.json still lists the fakebank connection, replace it with the real one."
fi

remote() {
ssh $HOST bash -s "$FAKE" <<'REMOTE'
set -euo pipefail
FAKE="$1"
cd /opt/personal-dashboard
for net in pd-bank-ctl pd-bank-browser pd-bank-egress; do
    docker network inspect "$net" > /dev/null 2>&1 \
        || { echo "Network $net missing: run ./app/setup-server.sh" >&2; exit 1; }
    [ "$(docker network inspect -f '{{.Internal}}' "$net")" = true ] \
        || { echo "Network $net is not internal. Remove it (docker network rm $net) and re-run setup-server.sh." >&2; exit 1; }
done
# --fake: made-up config and fnr, only if missing (never overwritten).
if [ "$FAKE" = 1 ]; then
    mkdir -p data/bank
    [ -e data/bank/config.json ] || cat > data/bank/config.json <<'JSON'
{
  "connections": [
    {
      "id": "fakebank",
      "implementation": "fakebank",
      "accounts": [
        { "number": "1234.56.78901", "name": "Fake privat", "subject": "privat" },
        { "number": "1234.56.78902", "name": "Fake firma", "subject": "firma" }
      ]
    }
  ]
}
JSON
    [ -e secrets/bank/fnr-fakebank ] || (umask 077; printf '%s' 01010112345 > secrets/bank/fnr-fakebank)
fi
# Made by hand on the first bank deploy (see app/CLAUDE.md, Bank).
[ -f data/bank/config.json ] \
    || { echo "data/bank/config.json missing: copy app/bank/config.example.json there and edit it." >&2; exit 1; }
ids="$(python3 -c 'import json; print(*[c["id"] for c in json.load(open("data/bank/config.json"))["connections"]])')" \
    || { echo "data/bank/config.json: cannot read the connection ids." >&2; exit 1; }
for id in $ids; do
    [ -s "secrets/bank/fnr-$id" ] \
        || { echo "secrets/bank/fnr-$id missing or empty: create it (mode 600)." >&2; exit 1; }
done
cd app/bank
files="-f docker-compose.yml"
[ "$FAKE" = 1 ] && files="$files -f docker-compose.fake.yml"
# --remove-orphans: a deploy without --fake removes a running fakebank.
# --force-recreate: bank-chrome reads config.json only at start (one Chromium
# per connection), so a config change alone must recreate it.
CURRENT_UID=$(id -u) CURRENT_GID=$(id -g) docker compose $files up -d --build --force-recreate --remove-orphans
REMOTE
}

start=$SECONDS
if [ "$VERBOSE" = 1 ]; then
    remote
else
    LOG="$(mktemp)"
    trap 'rm -f "$LOG"' EXIT
    printf -- '[%s] Build and restart the bank stack... ' "$(date +%H:%M:%S)"
    if remote > "$LOG" 2>&1; then
        echo "ok ($((SECONDS - start))s)"
    else
        echo FAILED
        cat "$LOG"
        exit 1
    fi
fi
ssh $HOST "docker ps -a -f label=com.docker.compose.project=pd-bank --format '  {{.Label \"com.docker.compose.service\"}}: {{.Status}}'" | sort
echo "Bank stack deployed$([ "$FAKE" = 1 ] && echo ' (with the fake bank)')."
