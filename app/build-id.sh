#!/usr/bin/env bash
#
# Prints the build id shown in the app footer, for the checkout this file is
# in: <date>-<subject slug>-<sha>[-dirty]. Date and subject from the newest
# non-merge commit (a merge shows what it brought in); sha is HEAD, what is
# actually deployed; -dirty when app/ has uncommitted changes.
# Used by deploy.sh and auto-deploy/auto-deploy (they write it to src/BUILD).
set -euo pipefail
cd "$(dirname "$0")"
{
    git log -1 --no-merges --format='%cd %s' --date=format:%Y-%m-%d \
        | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9]+/-/g; /^.{61,}/ s/^(.{1,60})-.*/\1/; s/-+$//'
    printf -- '-%s' "$(git rev-parse --short HEAD)"
    git diff --quiet HEAD -- . || printf -- '-dirty'
} | tr -d '\n'
