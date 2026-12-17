#!/usr/bin/env bash
#
# deploy-env.sh: reads deploy.env, refuses a missing or unfilled one.
set -uo pipefail
cd "$(dirname "$0")/.."
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fails=0
check() { # <name> <expected> <actual>
    if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected [$2], got [$3]"; fails=$((fails + 1)); fi
}
load() { # runs deploy-env.sh on $T/deploy.env in a clean shell
    PD_DEPLOY_ENV="$T/deploy.env" bash -c '. ./deploy-env.sh && echo "$HOST|$REPO|$PD_PUBLIC_URL|$PD_GIT_EMAIL"' 2>&1
}
check 'no deploy.env: refused, says what to do' 1 "$(load | grep -c 'copy app/deploy.env.example')"
cp deploy.env.example "$T/deploy.env"
check 'the example unchanged: refused' 1 "$(load | grep -c 'still has example values')"
printf 'PD_HOST=box\nPD_REPO=me/pd\nPD_PUBLIC_URL=https://pd.test\nPD_GIT_EMAIL=pd@test\n' > "$T/deploy.env"
check 'values loaded' 'box|me/pd|https://pd.test|pd@test' "$(load)"
sed -i '/PD_REPO/d' "$T/deploy.env"
check 'a missing value: refused by name' 1 "$(load | grep -c 'PD_REPO is not set')"
[ "$fails" = 0 ]
