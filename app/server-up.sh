#!/usr/bin/env bash
#
# Runs on the server, from the deployed copy (/opt/personal-dashboard/app):
# check the secret files, make sure the bank networks exist and are internal,
# then (re)build and restart the app with docker compose. Used by deploy.sh
# (over ssh) and auto-deploy/auto-deploy (locally).
# Always (re)build: cheap when cached, and a Dockerfile change can never be
# left unapplied (the pos-on-the-road CMD gotcha).
# The bank networks are shared with the bank compose project (bank/), so
# they are made outside compose, and must be internal (no route out). The
# worker secret comes from setup-server.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
# The app mounts these files one by one (create_host_path: false).
for f in secrets/deploy_key secrets/known_hosts secrets/bank/worker-secret; do
    [ -f "$f" ] || { echo "$f missing or not a regular file: run ./setup-server.sh" >&2; exit 1; }
done
for net in pd-bank-ctl pd-bank-browser pd-bank-egress; do
    docker network inspect "$net" > /dev/null 2>&1 || docker network create --internal "$net" > /dev/null
    [ "$(docker network inspect -f '{{.Internal}}' "$net")" = true ] \
        || { echo "Network $net exists but is not internal. Remove it (docker network rm $net)." >&2; exit 1; }
done
cd app
# Public URL and commit address: config.env, written by setup-server.sh.
env_file=()
[ ! -f ../config.env ] || env_file=(--env-file ../config.env)
CURRENT_UID=$(id -u) CURRENT_GID=$(id -g) docker compose "${env_file[@]}" up -d --build
