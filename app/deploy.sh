#!/usr/bin/env bash
#
# Deploy to the server:/opt/personal-dashboard/app: run checks, rsync this
# folder, rebuild + restart. First time: ./setup-server.sh.
# Normally not needed: the server deploys every push to main itself
# (auto-deploy/README.md). This is the manual way, e.g. to try a local change.
# Quiet on success (one line per step); a failing step prints its output.
set -uo pipefail
cd "$(dirname "$0")"
. ./deploy-env.sh

# Always deploy what is on GitHub: pull first, then re-run the (possibly
# updated) script, since bash keeps reading this file while it runs.
if [ -z "${PD_DEPLOY_PULLED:-}" ]; then
    printf -- '[%s] Pull... ' "$(date +%H:%M:%S)"
    if out="$(git pull --ff-only 2>&1)"; then
        echo ok
    else
        echo FAILED
        echo "$out"
        echo "Not deploying."
        exit 1
    fi
    PD_DEPLOY_PULLED=1 exec "./$(basename "$0")" "$@"
fi

LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT

step() { # description, command...
    local description="$1"
    shift
    local start=$SECONDS
    printf -- '[%s] %s... ' "$(date +%H:%M:%S)" "$description"
    if "$@" > "$LOG" 2>&1; then
        echo "ok ($((SECONDS - start))s)"
    else
        echo FAILED
        cat "$LOG"
        echo "Not deployed further."
        exit 1
    fi
}

step "Checks" ./check.sh
# Build id shown in the app footer (see build-id.sh).
./build-id.sh > src/BUILD
# Not while the server's auto-deploy (auto-deploy/README.md) is deploying:
# it holds this lock from its checks to its health check.
step "Auto-deploy idle" ssh $HOST 'l=/opt/personal-dashboard/deploy/lock; [ ! -e $l ] || flock -n $l true || { echo "auto-deploy is deploying right now (tail /opt/personal-dashboard/logs/auto-deploy.log); try again in a few minutes" >&2; exit 1; }'
step "Copy app" rsync --recursive --delete --exclude 'tests/.run/' --exclude 'bank/.dev/' --exclude 'deploy.env' ./ $HOST:/opt/personal-dashboard/app/
# Secrets check, bank networks, docker compose up -d --build: server-up.sh.
step "Build and restart" ssh $HOST bash /opt/personal-dashboard/app/server-up.sh
echo "[$(date +%H:%M:%S)] Deployed $(git rev-parse --short HEAD)$(git diff --quiet HEAD -- . || echo ' + uncommitted changes')."
