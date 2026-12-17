# Shared setup for the bank compose tests (isolation-test.sh, e2e-test.sh).
# Source it after setting:
#   PROJECT        compose project name; also the prefix of the networks
#   COMPOSE_FILES  (optional array) extra compose files after docker-compose.yml
# Gives: BANK, TMP, the PD_BANK_* exports, compose(), check(), fail, a trap
# that tears everything down, the throwaway dirs and the fake worker secret.
# The caller writes $PD_BANK_DATA/config.json, then calls bank_up.
BANK="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -v COMPOSE_FILES ] || COMPOSE_FILES=()

export PD_BANK_CTL_NET="$PROJECT-ctl"
export PD_BANK_BROWSER_NET="$PROJECT-browser"
export PD_BANK_EGRESS_NET="$PROJECT-egress"
export CURRENT_UID CURRENT_GID
CURRENT_UID="$(id -u)"
CURRENT_GID="$(id -g)"
TMP="$(mktemp -d)"
export PD_BANK_PROFILES="$TMP/profiles"
export PD_BANK_DATA="$TMP/data"
export PD_BANK_SECRETS="$TMP/secrets"
EXTRA_CLEANUP=""   # optional command the caller sets, run first on exit

compose() {
    local args=(-p "$PROJECT" -f "$BANK/docker-compose.yml") f
    for f in "${COMPOSE_FILES[@]}"; do args+=(-f "$f"); done
    docker compose "${args[@]}" "$@"
}
cleanup() {
    [ -n "$EXTRA_CLEANUP" ] && eval "$EXTRA_CLEANUP" > /dev/null 2>&1
    compose down -v --remove-orphans > /dev/null 2>&1
    docker network rm "$PD_BANK_CTL_NET" "$PD_BANK_BROWSER_NET" "$PD_BANK_EGRESS_NET" > /dev/null 2>&1
    rm -rf "$TMP"
}
trap cleanup EXIT

mkdir -p "$PD_BANK_PROFILES" "$PD_BANK_SECRETS" "$PD_BANK_DATA"/{audit,traffic,transactions,state,debug,jobs}
chmod 700 "$PD_BANK_SECRETS"
# No trailing newline, like the one setup-server.sh writes.
WORKER_SECRET=0000000000000000000000000000000000000000000000000000000000000000
printf '%s' "$WORKER_SECRET" > "$PD_BANK_SECRETS/worker-secret"

fail=0
check() { if [ "$2" = ok ]; then echo "ok - $1"; else echo "FAIL - $1"; fail=1; fi; }

# Creates the internal networks and brings the stack up; exits on failure.
bank_up() {
    local net out
    for net in "$PD_BANK_CTL_NET" "$PD_BANK_BROWSER_NET" "$PD_BANK_EGRESS_NET"; do
        docker network inspect "$net" > /dev/null 2>&1 || docker network create --internal "$net" > /dev/null
        if [ "$(docker network inspect -f '{{.Internal}}' "$net")" != true ]; then
            check "network $net is internal" no
            exit 1
        fi
    done
    if ! out=$(compose up -d --build 2>&1); then
        echo "$out" | tail -30
        check "compose up" no
        exit 1
    fi
    check "compose up" ok
}

cid() { compose ps -q "$1"; }
ip_on() { docker inspect -f "{{(index .NetworkSettings.Networks \"$2\").IPAddress}}" "$1" 2>/dev/null; }
