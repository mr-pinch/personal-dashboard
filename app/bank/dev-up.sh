#!/usr/bin/env bash
#
# Local dev stack on the laptop: the main app plus the bank stack, all on
# throwaway dirs under app/bank/.dev/ (git-ignored). No real data: a local
# bare repo stands in for GitHub, the worker secret is generated here, and
# the device below is pre-approved with banking.
#
#   app/bank/dev-up.sh           bank stack with the example config
#   app/bank/dev-up.sh --fake    plus the fake bank, as connection `fakebank`
#   app/bank/dev-up.sh --explore <name>
#                                a real bank by hand in noVNC, recorded:
#                                connection from explore/<name>.json (or a
#                                path); asks for the fødselsnummer (redacted)
#   app/bank/dev-up.sh --bank <name>[,<name>...]
#                                a real bank implementation, recorded: like
#                                --explore, connection from local/<name>.json
#                                (git-ignored, see local/README.md)
#   app/bank/dev-up.sh --blocked hosts the proxy refused, newest first
#   app/bank/dev-up.sh --allow <host>...
#                                add hosts to the explore allowlist
#   app/bank/dev-up.sh --down    stop and remove everything (containers,
#                                networks, .dev/ with the fnr file); the
#                                recordings (traffic, debug) are first moved
#                                to .recordings/<time>/ (git-ignored), also
#                                on a new start
#
# Needs Docker. App on http://localhost:${PD_DEV_PORT:-8182}.
set -uo pipefail
BANK="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$BANK/.." && pwd)"
DEV="$BANK/.dev"
RECORDINGS="${PD_BANK_RECORDINGS:-$BANK/.recordings}"
LOCAL="${PD_BANK_LOCAL:-$BANK/local}"
PORT="${PD_DEV_PORT:-8182}"
APP=pd-dev-app
CHECKER=pd-dev-checker
WEBNET=pd-dev-web
IMAGE=pd-dev-app-image
NETS=(pd-bank-ctl pd-bank-browser pd-bank-egress)
# Made up, fixed: pre-approved below, with banking.
DEVICE_ID=dddddddd-0000-4000-8000-000000000001
DEVICE_NAME='Local dev device'

export CURRENT_UID CURRENT_GID
CURRENT_UID="$(id -u)"
CURRENT_GID="$(id -g)"
export PD_BANK_PROFILES="$DEV/profiles"
export PD_BANK_DATA="$DEV/data/bank"
export PD_BANK_SECRETS="$DEV/secrets/bank"

# Laptop only: never on the server (the down step below removes containers).
if [ -e /opt/personal-dashboard ]; then
    echo "This looks like the server. dev-up.sh is for the laptop only." >&2
    exit 1
fi

EXPLORE=""
compose() {
    docker compose -f "$BANK/docker-compose.yml" -f "$BANK/test/docker-compose.test.yml" \
        ${EXPLORE:+-f "$BANK/docker-compose.explore.yml"} "$@"
}

down() {
    compose down -v --rmi local --remove-orphans > /dev/null 2>&1
    # Keep the recordings: never delete traffic/debug that holds anything.
    local rec="$DEV/data/bank" keep
    if [ -n "$(ls -A "$rec/traffic" "$rec/debug" 2> /dev/null)" ]; then
        keep="$RECORDINGS/$(date +%Y%m%d-%H%M%S)"
        mkdir -p "$keep" && chmod 700 "$RECORDINGS" \
            && cp -r "$rec/traffic" "$rec/debug" "$keep/" 2> /dev/null \
            || { echo "Could not copy the recordings to $keep; $DEV left in place." >&2; return 1; }
        echo "Recordings kept in $keep"
    fi
    docker rm -f "$APP" "$CHECKER" > /dev/null 2>&1
    docker network rm "$WEBNET" "${NETS[@]}" > /dev/null 2>&1
    # Containers wrote some of .dev under other uids (Chrome profiles): try
    # plainly, then through a throwaway root container, and fail loudly.
    if [ -e "$DEV" ]; then
        rm -rf "$DEV" 2> /dev/null
        if [ -e "$DEV" ]; then
            docker run --rm --user 0 -v "$DEV:/dev-dir" --entrypoint /bin/sh "$IMAGE" -c 'rm -rf /dev-dir/* /dev-dir/.[!.]*' > /dev/null 2>&1
            rm -rf "$DEV" 2> /dev/null
        fi
    fi
    docker rmi "$IMAGE" > /dev/null 2>&1
    if [ -e "$DEV" ]; then
        echo "Could not remove $DEV (files owned by another user?). Remove it by hand." >&2
        return 1
    fi
}

if [ "${1:-}" = "--down" ]; then
    down || exit 1
    echo "Dev stack removed."
    exit 0
fi
if [ "${1:-}" = "--blocked" ]; then
    cat "$PD_BANK_DATA"/traffic/proxy-*.jsonl 2> /dev/null | jq -rs 'map(select(.allowed == false and .host != ""))
        | group_by(.host) | map({host: .[0].host, n: length, last: (map(.time) | max)})
        | sort_by(.last) | reverse | .[] | "\(.n)\t\(.host)\t(last \(.last))"'
    exit 0
fi
CONFIG="$PD_BANK_DATA/config.json"
if [ "${1:-}" = "--allow" ] && [ $# -gt 1 ]; then
    jq -e '.connections[0].implementation == "explore"' "$CONFIG" > /dev/null 2>&1 \
        || { echo "No explore stack: run $0 --explore <name> first." >&2; exit 1; }
    LC_ALL=C   # ASCII ranges: in a UTF-8 locale [a-z] also matches ø, é
    label='[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?'
    hosts=()
    for h in "${@:2}"; do
        h="${h,,}"
        # hostname or *.domain, two labels or more, no IP (last label not numeric), no port
        if ! [[ "$h" =~ ^(\*\.)?$label(\.$label)+$ ]] || [[ "${h##*.}" =~ ^([0-9]+|0x[0-9a-f]*)$ ]]; then
            echo "Not a host name or *.domain: $h" >&2
            exit 1
        fi
        hosts+=("$h")
    done
    # Rewritten in place: bank-chrome bind-mounts this file.
    new=$(jq '.connections[0].allowlist |= reduce $ARGS.positional[] as $h (.; if any(.[]; . == $h) then . else . + [$h] end)' \
        "$CONFIG" --args "${hosts[@]}") || exit 1
    printf '%s\n' "$new" > "$CONFIG"
    since=$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)
    compose restart bank-worker > /dev/null 2>&1 || { echo "Restarting bank-worker failed." >&2; exit 1; }
    # Up again only once it has loaded the config and written the allowlist.
    worker=$(compose ps -q bank-worker)
    for _ in $(seq 30); do
        docker logs --since "$since" "$worker" 2>&1 | grep -q 'allowlist has' && break
        sleep 1
    done
    if ! docker logs --since "$since" "$worker" 2>&1 | grep -q 'allowlist has'; then
        echo "bank-worker did not come back up: docker logs $worker" >&2
        exit 1
    fi
    echo "Allowlist (bank-worker restarted):"
    jq -r '.connections[0].allowlist[] | "  " + .' "$CONFIG"
    exit 0
fi
FAKE=0
CONN=""   # --explore/--bank: the one connection's file
connId() { jq -er "select($1) | .id | select(test(\"^[a-z0-9][a-z0-9-]*$\"))" "$CONN"; }
if [ "${1:-}" = "--fake" ]; then
    FAKE=1
elif [ "${1:-}" = "--explore" ] && [ $# = 2 ]; then
    case "$2" in */*) CONN="$2" ;; *) CONN="$BANK/explore/$2.json" ;; esac
    EXPLORE=1
    CONN_ID=$(connId '.implementation == "explore"') || { echo "$CONN: not an explore connection file." >&2; exit 1; }
    FNR_USE="redacted from the recordings; not shown, empty = none"
    FNR_EMPTY="it will not be redacted."
elif [ "${1:-}" = "--bank" ] && [ $# = 2 ]; then
    # One bank, or several comma-separated (storebrand,sparebank1): one config with
    # all of them, the same fødselsnummer for each (one person's banks).
    CONNS=()
    CONN_IDS=()
    IFS=',' read -ra names <<< "$2"
    for name in "${names[@]}"; do
        CONN="$LOCAL/$name.json"
        [ -f "$CONN" ] || { echo "No $CONN: create it with your accounts (see $LOCAL/README.md)." >&2; exit 1; }
        id=$(connId '.implementation != "explore"') \
            || { echo "$CONN: not a bank connection file (explore ones: --explore)." >&2; exit 1; }
        for seen in "${CONN_IDS[@]}"; do
            [ "$seen" != "$id" ] || { echo "Connection '$id' given twice." >&2; exit 1; }
        done
        CONNS+=("$CONN")
        CONN_IDS+=("$id")
    done
    [ "${#CONNS[@]}" -gt 0 ] || { echo "--bank needs a name." >&2; exit 2; }
    CONN_ID="${CONN_IDS[*]}"
    FNR_USE="to log in; not shown"
    FNR_EMPTY="logging in will fail."
elif [ $# -gt 0 ]; then
    echo "Usage: $0 [--fake|--explore <name>|--bank <name>[,<name>...]|--blocked|--allow <host>...|--down]" >&2
    exit 2
fi

down
mkdir -p "$PD_BANK_PROFILES" "$PD_BANK_SECRETS" "$PD_BANK_DATA"/{audit,traffic,transactions,state,debug,jobs} \
    "$DEV/data/devices" "$DEV/seed"
chmod 700 "$PD_BANK_SECRETS"

# Local worker secret (no trailing newline, like setup-server.sh).
(umask 077; od -An -tx1 -N32 /dev/urandom | tr -d ' \n' > "$PD_BANK_SECRETS/worker-secret")
cp "$PD_BANK_SECRETS/worker-secret" "$DEV/bank-worker-secret"

# Bank config.
if [ "$FAKE" = 1 ]; then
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
        { "number": "1234.56.78902", "name": "Fake drift", "subject": "firma" }
      ]
    }
  ]
}
JSON
    printf '%s' 01010112345 > "$PD_BANK_SECRETS/fnr-fakebank"
elif [ -n "$CONN" ]; then
    if [ -n "$EXPLORE" ]; then
        jq '{debug: true, connections: [.]}' "$CONN" > "$CONFIG"
    else
        jq -s '{debug: true, connections: .}' "${CONNS[@]}" > "$CONFIG"
    fi
    # Read once by the worker at start, so before compose up.
    while read -rsp "Fødselsnummer ($FNR_USE): " fnr; echo; ! [[ "$fnr" =~ ^([0-9]{11})?$ ]]; do
        echo "Not 11 digits (arrow keys and the like count as typing). Try again."
    done
    for id in $CONN_ID; do
        (umask 077; printf '%s' "$fnr" > "$PD_BANK_SECRETS/fnr-$id")
    done
    [ -n "$fnr" ] || echo "No fødselsnummer: $FNR_EMPTY"
    unset fnr
else
    cp "$BANK/config.example.json" "$PD_BANK_DATA/config.json"
fi

# Pre-approved device with banking.
cat > "$DEV/data/devices/device-$DEVICE_ID.json" <<JSON
{
    "deviceId": "$DEVICE_ID",
    "deviceName": "$DEVICE_NAME",
    "authenticated": "SUCCESS",
    "banking": true
}
JSON

# "GitHub": a local bare repo with the fixture TODO.md.
git init -q -b main "$DEV/seed"
cp "$APP_DIR/tests/fixtures/TODO.md" "$DEV/seed/TODO.md"
git -C "$DEV/seed" add TODO.md
git -C "$DEV/seed" -c user.name=Seed -c user.email=seed@example.com commit -q -m Seed
git clone -q --bare "$DEV/seed" "$DEV/origin.git"
git clone -q "$DEV/origin.git" "$DEV/data/repo"
git -C "$DEV/data/repo" remote set-url origin /origin.git

# Internal networks, like setup-server.sh.
for net in "${NETS[@]}"; do
    docker network create --internal "$net" > /dev/null || exit 1
    [ "$(docker network inspect -f '{{.Internal}}' "$net")" = true ] || { echo "$net is not internal" >&2; exit 1; }
done
docker network create "$WEBNET" > /dev/null || exit 1

echo "Building..."
docker build -q -t "$IMAGE" "$APP_DIR/src" > /dev/null || { echo "app image build failed" >&2; exit 1; }
if ! out=$(compose up -d --build 2>&1); then
    echo "$out" | tail -30
    echo "compose up failed" >&2
    exit 1
fi

# The app: on a normal network for the published port, and on pd-bank-ctl
# (internal networks never publish ports, so it is connected afterwards).
common=(--user "$CURRENT_UID:$CURRENT_GID"
    -v "$APP_DIR/src:/app:ro" -v "$DEV/data:/data"
    -v "$BANK/DEPENDENCIES.json:/bank-deps.json:ro"
    -e HOME=/tmp -e PD_REPO_DIR=/data/repo -e PD_BRANCH=main
    -e PD_PUBLIC_URL="http://localhost:$PORT"
    -e PD_BANK_WORKER_URL=http://bank-worker-ctl:8080
    -v "$DEV/bank-worker-secret:/secrets/bank-worker-secret:ro"
    -v "$DEV/origin.git:/origin.git"
    -e GIT_AUTHOR_NAME=Dev -e GIT_AUTHOR_EMAIL=dev@example.com
    -e GIT_COMMITTER_NAME=Dev -e GIT_COMMITTER_EMAIL=dev@example.com
    -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0='*')
docker create --name "$APP" --network "$WEBNET" -p "127.0.0.1:$PORT:80" -e PHP_CLI_SERVER_WORKERS=4 \
    "${common[@]}" "$IMAGE" > /dev/null || exit 1
docker network connect pd-bank-ctl "$APP" || exit 1
docker start "$APP" > /dev/null || exit 1
docker create --name "$CHECKER" --network "$WEBNET" "${common[@]}" "$IMAGE" php /app/bin/checker.php > /dev/null || exit 1
docker network connect pd-bank-ctl "$CHECKER" || exit 1
docker start "$CHECKER" > /dev/null || exit 1

for _ in $(seq 1 50); do
    curl -s -o /dev/null "http://localhost:$PORT/" && break
    sleep 0.2
done

# noVNC is on chrome's pd-bank-browser IP only (internal network: not
# reachable from the host in general; on Linux the bridge IP usually is).
chrome="$(compose ps -q bank-chrome)"
chrome_ip="$(docker inspect -f '{{(index .NetworkSettings.Networks "pd-bank-browser").IPAddress}}' "$chrome" 2>/dev/null)"

if [ -n "$chrome_ip" ]; then
    novnc="http://$chrome_ip:6080/vnc.html   (chrome's pd-bank-browser IP)"
else
    novnc="(could not find chrome's IP on pd-bank-browser)"
fi

cat <<EOF

Dev stack is up.
  App:      http://localhost:$PORT/
  noVNC:    $novnc
  Device:   $DEVICE_ID  (approved, banking)
  Set it in the browser console on the app page, then reload:
      localStorage.setItem('deviceId', '$DEVICE_ID'); localStorage.setItem('deviceName', '$DEVICE_NAME');
  Stop:     $BANK/dev-up.sh --down
EOF
if [ "$FAKE" = 1 ]; then
    echo "  Fake bank: connection 'fakebank', password fake-password-123."
    echo "  Approve its waiting BankID with:"
    echo "      docker exec $(docker ps -q -f label=com.docker.compose.project=pd-bank -f label=com.docker.compose.service=fakebank) node -e 'fetch(\"http://127.0.0.1/test/approve\", {method: \"POST\"}).then(r => console.log(r.status))'"
fi
if [ -n "$EXPLORE" ]; then
    cat <<EOF
  Explore:  in the app, Log in on '$CONN_ID' opens $(jq -r .startUrl "$CONN")
            in the bank Chrome; log in yourself there (noVNC, same tab).
  Then:     $BANK/dev-up.sh --blocked        hosts the proxy refused
            $BANK/dev-up.sh --allow <host>   allow more (restarts the worker)
  Recorded: $PD_BANK_DATA/traffic, debug  (gone after --down)
EOF
elif [ -n "$CONN" ]; then
    echo "  Bank:     $(jq -r '[.connections[] | "\(.id) (\(.implementation))"] | join(", ")' "$CONFIG"); watch it in noVNC."
    echo "  Recorded: $PD_BANK_DATA/traffic, debug  (kept by --down in $RECORDINGS)"
fi
exit 0
