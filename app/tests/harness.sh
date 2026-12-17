#!/usr/bin/env bash
#
# Starts/stops the dockerized app for tests, with a throwaway /data dir and
# a local bare repo standing in for GitHub (nothing external is called).
#
#   tests/harness.sh start
#   tests/harness.sh stop
#
# State is written to tests/.run/ (tmp-dir, app-port).
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="$ROOT/tests/.run"
APP_PORT="${SMOKE_PORT:-18181}"
APP='personal-dashboard-test-app'
MOCK='personal-dashboard-test-mock'
NET='personal-dashboard-test-net'
APPROVED_DEVICE_ID='eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'

start() {
    stop

    TMP="$(mktemp -d)"
    mkdir -p "$RUN_DIR"
    echo "$TMP" > "$RUN_DIR/tmp-dir"
    echo "$APP_PORT" > "$RUN_DIR/app-port"

    mkdir -p "$TMP/data/devices" "$TMP/seed" "$TMP/mock-data"
    # Test worker secret (the mock worker in tests/mock-http expects it).
    printf 'test-worker-secret\n' > "$TMP/bank-worker-secret"
    cat > "$TMP/data/devices/device-$APPROVED_DEVICE_ID.json" <<JSON
{
    "deviceId": "$APPROVED_DEVICE_ID",
    "deviceName": "Harness pre-approved device",
    "authenticated": "SUCCESS"
}
JSON

    # "GitHub": a bare repo seeded with a fixture TODO.md.
    git init -q -b main "$TMP/seed"
    cp "$ROOT/tests/fixtures/TODO.md" "$TMP/seed/TODO.md"
    mkdir "$TMP/seed/machinery"
    printf '# Tractor\n\n## Facts\n\n- Year: 2001\n\n## Notes\n\nOld note\n' > "$TMP/seed/machinery/tractor.md"
    echo 'not markdown' > "$TMP/seed/notes.txt"
    git -C "$TMP/seed" add TODO.md machinery notes.txt
    git -C "$TMP/seed" -c user.name=Seed -c user.email=seed@example.com commit -q -m 'Seed'
    git clone -q --bare "$TMP/seed" "$TMP/origin.git"
    # The app's clone; origin path as seen inside the container.
    git clone -q "$TMP/origin.git" "$TMP/data/repo"
    git -C "$TMP/data/repo" remote set-url origin /origin.git

    docker build -q -t personal-dashboard-test-image "$ROOT/src" > /dev/null || return 1

    docker network create "$NET" > /dev/null || return 1

    docker run -d --rm --name "$MOCK" --network "$NET" \
        -v "$ROOT/tests/mock-http:/mock:ro" \
        -v "$TMP/mock-data:/mock-data" \
        --user "$(id -u):$(id -g)" \
        php:8.5-cli php -S 0.0.0.0:80 /mock/index.php > /dev/null || return 1

    # The checker loop is not started here: tests use "Check now".
    docker run -d --rm --name "$APP" --network "$NET" \
        -v "$ROOT/tests/fixtures/services-test.php:/test-services.php:ro" \
        -e PD_STATUS_SERVICES=/test-services.php -e PHP_CLI_SERVER_WORKERS=4 \
        -e PD_PUBLIC_URL=http://localhost:$APP_PORT \
        -v "$ROOT/src:/app:ro" \
        -v "$TMP/data:/data" \
        -v "$TMP/bank-worker-secret:/secrets/bank-worker-secret:ro" \
        -e PD_BANK_WORKER_URL=http://$MOCK/worker \
        -v "$TMP/origin.git:/origin.git" \
        -e PD_REPO_DIR=/data/repo -e PD_BRANCH=main -e HOME=/tmp \
        -e GIT_AUTHOR_NAME=Test -e GIT_AUTHOR_EMAIL=test@example.com \
        -e GIT_COMMITTER_NAME=Test -e GIT_COMMITTER_EMAIL=test@example.com \
        -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0='*' \
        --user "$(id -u):$(id -g)" \
        -p "$APP_PORT:80" \
        personal-dashboard-test-image > /dev/null || return 1

    for _ in $(seq 1 50); do
        if curl -s -o /dev/null "http://localhost:$APP_PORT/"; then
            return 0
        fi
        sleep 0.2
    done
    echo "Test harness did not become ready." >&2
    return 1
}

stop() {
    docker rm -f "$APP" "$MOCK" > /dev/null 2>&1
    docker network rm "$NET" > /dev/null 2>&1
    if [ -f "$RUN_DIR/tmp-dir" ]; then
        rm -rf "$(cat "$RUN_DIR/tmp-dir")"
        rm -f "$RUN_DIR/tmp-dir"
    fi
    return 0
}

case "${1:-}" in
    start) start ;;
    stop) stop ;;
    *) echo "Usage: $0 start|stop" >&2; exit 2 ;;
esac
