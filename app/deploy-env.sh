#!/usr/bin/env bash
#
# Sourced by the scripts that ssh to the server: reads deploy.env (copy
# deploy.env.example) and sets HOST, REPO, PD_PUBLIC_URL and PD_GIT_EMAIL.
# PD_DEPLOY_ENV points at another file (tests).
_pd_env="${PD_DEPLOY_ENV:-$(dirname "${BASH_SOURCE[0]}")/deploy.env}"
if [ ! -f "$_pd_env" ]; then
    echo "$_pd_env missing: copy app/deploy.env.example to app/deploy.env and fill it in." >&2
    exit 1
fi
# shellcheck source=/dev/null
. "$_pd_env"
for _pd_var in PD_HOST PD_REPO PD_PUBLIC_URL PD_GIT_EMAIL; do
    [ -n "${!_pd_var:-}" ] || { echo "$_pd_var is not set in $_pd_env" >&2; exit 1; }
done
case "$PD_HOST $PD_REPO $PD_PUBLIC_URL" in
    *your-server*|*YOUR-USER*|*example.com*)
        echo "$_pd_env still has example values: fill it in." >&2
        exit 1 ;;
esac
# shellcheck disable=SC2034  # used by the scripts that source this
HOST="$PD_HOST" REPO="$PD_REPO"
