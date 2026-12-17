#!/usr/bin/env bash
#
# Tests auto-deploy against a throwaway "GitHub" (bare repo) and base dir,
# with stub check.sh / server-up.sh in the test repo and stub docker, curl,
# php on PATH. No network, no real docker. Run by ../check.sh.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$(cd "$HERE/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected [$2], got [$3]"; fail=1; fi; }

export GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.com
export GIT_CONFIG_GLOBAL=/dev/null

# Stubs. docker: logs each call; `run ... pd-auto-deploy-tools <cmd>` runs
# <cmd> here (in the -w dir), like the tools image would; inspect says
# running. curl (run through the tools image): / answers a ~200 KB page with
# the deployed BUILD near the top (like index.html: 157 KB, PD_BUILD at line
# 594, so a `curl | grep -q` under pipefail sees SIGPIPE), /api/todo 401. (So this test needs rsync where it runs: in the tools image
# under check.sh, or on a laptop.)
mkdir -p "$T/bin"
cat > "$T/bin/docker" <<EOF
#!/usr/bin/env bash
echo "docker \$*" >> "$T/docker.log"
case "\$1" in
    inspect) echo true ;;
    run)
        while [ \$# -gt 0 ] && [ "\$1" != pd-auto-deploy-tools ]; do
            [ "\$1" = -w ] && { cd "\$2" || exit 1; }
            shift
        done
        shift
        exec "\$@" ;;
esac
exit 0
EOF
# Like real curl -sS -w '\n%{http_code}': the status on its own last line,
# exit 0 on HTTP errors, 000 + exit 7 when nothing listens. The page is like
# index.html: const PD_BUILD = '<build>' near the top of ~200 KB.
cat > "$T/bin/curl" <<EOF
#!/bin/sh
printf "curl %s\\n" "\$*" >> "$T/curl.log"
case "\$*" in
    *api/todo*) printf 401; exit 0 ;;
esac
if [ ! -f "$T/base/app/src/BUILD" ]; then
    echo 'curl: (7) Failed to connect to 127.0.0.1 port 8181' >&2; printf '\n000'; exit 7
fi
if grep -q FAILHEALTH "$T/base/app/src/code"; then
    printf '<b>Fatal error</b>: Uncaught Exception\n500'; exit 0
fi
build=\$(cat "$T/base/app/src/BUILD")
grep -q STALE "$T/base/app/src/code" && build=stale-build
printf "<script>const PD_BUILD = '%s';</script>\n" "\$build"
yes 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' | head -c 200000
printf '\n200'
EOF
chmod +x "$T/bin/"*
export PATH="$T/bin:$PATH"

# "GitHub" with an app/ like the real one: real build-id.sh and auto-deploy,
# check.sh / server-up.sh that fail when the commit says so.
git init -q -b main "$T/work"
mkdir -p "$T/work/app/src" "$T/work/app/auto-deploy"
cp "$APP/build-id.sh" "$T/work/app/"
cp "$HERE/auto-deploy" "$T/work/app/auto-deploy/"
printf 'src/BUILD\ntests/.run/\n' > "$T/work/app/.gitignore"
printf '#!/bin/sh\n! grep -q FAILCHECK src/code\n' > "$T/work/app/check.sh"
# shellcheck disable=SC2016 # $0 is for the stub
printf '#!/bin/sh\n! grep -q FAILUP "$(dirname "$0")/src/code"\n' > "$T/work/app/server-up.sh"
chmod +x "$T/work/app/"*.sh
echo v1 > "$T/work/app/src/code"
git -C "$T/work" add -A && git -C "$T/work" commit -qm 'v1'
git clone -q --bare "$T/work" "$T/origin.git"
git -C "$T/work" remote add origin "$T/origin.git"
push() { # <file> <content> <message>
    mkdir -p "$(dirname "$T/work/$1")"
    echo "$2" > "$T/work/$1"
    git -C "$T/work" add -A && git -C "$T/work" commit -qm "$3" && git -C "$T/work" push -q origin main
}

# Server: base dir with a running copy (an "old" build) and the deploy clone.
B="$T/base"
mkdir -p "$B/app/src" "$B/deploy"
echo old > "$B/app/src/code"
printf 'old-build' > "$B/app/src/BUILD"
printf '#!/bin/sh\nexit 0\n' > "$B/app/server-up.sh"
git clone -q "$T/origin.git" "$B/deploy/repo"
export PD_BASE="$B" PD_REPO_URL="$T/origin.git" PD_HEALTH_TRIES=3 PD_HEALTH_SLEEP=0
run() { "$B/deploy/repo/app/auto-deploy/auto-deploy" > "$T/out" 2>&1; echo $?; }
sha() { git -C "$T/work" rev-parse HEAD; }

# 1. First run (no last-good): deploys origin/main.
check 'first run exit' 0 "$(run)"
check 'first run deployed' v1 "$(cat "$B/app/src/code")"
check 'last-good = main' "$(sha)" "$(cat "$B/deploy/last-good")"
check 'build id has sha' 1 "$(grep -c -- "-$(git -C "$T/work" rev-parse --short HEAD)\$" "$B/app/src/BUILD")"
check 'tools image built from the clone' 1 "$(grep -c '^docker build -q -t pd-auto-deploy-tools app/auto-deploy/tools$' "$T/docker.log")"
# Options between -w and the image vary (docker socket mount only where a
# socket exists, e.g. the server and inside the tools image), so two greps.
check 'check.sh ran in the tools image' 1 "$(grep -- ' pd-auto-deploy-tools ./check.sh$' "$T/docker.log" | grep -c -- " -w $B/deploy/repo/app ")"
check 'rsync ran in the tools image' 1 "$(grep -c -- "pd-auto-deploy-tools rsync -a --delete --exclude tests/.run/ --exclude bank/.dev/ $B/deploy/repo/app/ $B/app/\$" "$T/docker.log")"
check 'test tmp dir removed' no "$([ -e "$B/deploy/tmp" ] && echo yes || echo no)"

# 2. Change outside app/: no deploy, clone and last-good move along.
before=$(stat -c %Y "$B/app/src/BUILD")
push TODO.md 'todo' 'TODO edit'
check 'todo-only exit' 0 "$(run)"
check 'todo-only last-good' "$(sha)" "$(cat "$B/deploy/last-good")"
check 'todo-only nothing deployed' "$before" "$(stat -c %Y "$B/app/src/BUILD")"

# 3. Failing checks: nothing deployed, clone back, not retried.
push app/src/code FAILCHECK 'broken check'
good=$(cat "$B/deploy/last-good")
check 'failing check exit' 1 "$(run)"
check 'failing check: old code still deployed' v1 "$(cat "$B/app/src/code")"
check 'failing check: clone back at last-good' "$good" "$(git -C "$B/deploy/repo" rev-parse HEAD)"
check 'failing check logged' 1 "$(grep -c 'FAILED check.sh' "$B/logs/auto-deploy.log")"
check 'same tree not retried' 0 "$(run)"
check 'same tree not retried: no new log line' 1 "$(grep -c 'FAILED check.sh' "$B/logs/auto-deploy.log")"

# 4. Failing switch: rolled back to the snapshot.
push app/src/code FAILUP 'broken start'
check 'failing switch exit' 1 "$(run)"
check 'failing switch: snapshot back' v1 "$(cat "$B/app/src/code")"
check 'failing switch: rolled back logged' 1 "$(grep -c 'ok rolled back' "$B/logs/auto-deploy.log")"
check 'failing switch: last-good kept' "$good" "$(cat "$B/deploy/last-good")"

# 4b. Started but unhealthy (/ errors): rolled back, and the old copy passes
# the health check again (a case where both failed).
push app/src/code FAILHEALTH 'unhealthy'
check 'unhealthy exit' 1 "$(run)"
check 'unhealthy: snapshot back' v1 "$(cat "$B/app/src/code")"
check 'unhealthy: old build back' "$(cat "$B/deploy/prev-app/src/BUILD")" "$(cat "$B/app/src/BUILD")"
check 'unhealthy: rolled back logged' 2 "$(grep -c 'ok rolled back' "$B/logs/auto-deploy.log")"
check 'unhealthy: no FAILED rollback' 0 "$(grep -c 'FAILED rollback' "$B/logs/auto-deploy.log")"
check 'unhealthy: reason (URL, status, snippet) in the note' 1 "$(grep -c 'FAILED health check: http://127.0.0.1:8181/ -> HTTP 500: <b>Fatal error</b>: Uncaught Exception; rolling back' "$B/logs/auto-deploy.log")"
check 'unhealthy: reason under a log header' 1 "$(grep -c '^--- .* health check failed after 3 tries: http://127.0.0.1:8181/ -> HTTP 500' "$B/logs/auto-deploy.log")"
check 'health curl bypasses proxies' 0 "$(grep -v -c -- "--noproxy \*" "$T/curl.log")"

# 4c. Started, answers 200 but with another build (old copy still served):
# rolled back, the note names the build the page has.
push app/src/code STALE 'stale'
check 'stale exit' 1 "$(run)"
check 'stale: note names the served build' 1 "$(grep -c "FAILED health check: http://127.0.0.1:8181/ -> HTTP 200 but not build .* (page has: PD_BUILD = 'stale-build')" "$B/logs/auto-deploy.log")"
check 'stale: rolled back' v1 "$(cat "$B/app/src/code")"
check 'stale: no FAILED rollback' 0 "$(grep -c 'FAILED rollback' "$B/logs/auto-deploy.log")"

# 5. A fixed commit deploys.
push app/src/code v2 'fixed'
check 'fixed exit' 0 "$(run)"
check 'fixed deployed' v2 "$(cat "$B/app/src/code")"
check 'fixed last-good' "$(sha)" "$(cat "$B/deploy/last-good")"

# 5b. A healthcheck/-only change: check.sh runs (its tests cover healthcheck) and deploys.
runs_before=$(grep -c ' ./check.sh$' "$T/docker.log")
push healthcheck/lib/core.sh 'changed' 'healthcheck change'
check 'healthcheck-only exit' 0 "$(run)"
check 'healthcheck-only: check.sh ran' $((runs_before + 1)) "$(grep -c ' ./check.sh$' "$T/docker.log")"
check 'healthcheck-only last-good' "$(sha)" "$(cat "$B/deploy/last-good")"
# a failed tree is keyed on app/ + healthcheck/: a healthcheck fix is tried again
push app/src/code FAILCHECK 'broken check 2'
check 'failing again exit' 1 "$(run)"
push healthcheck/lib/core.sh 'fixed?' 'healthcheck fix attempt'
runs_before=$(grep -c ' ./check.sh$' "$T/docker.log")
run > /dev/null
check 'new healthcheck tree: retried' $((runs_before + 1)) "$(grep -c ' ./check.sh$' "$T/docker.log")"
push app/src/code v2 'fixed again'
check 'fixed again exit' 0 "$(run)"

# 6. Dirty clone: refused, logged once, nothing deployed.
push app/src/code v3 'v3'
echo stray > "$B/deploy/repo/app/stray"
check 'dirty exit' 1 "$(run)"
check 'dirty again' 1 "$(run)"
check 'dirty logged once' 1 "$(grep -c 'REFUSED deploy clone has uncommitted' "$B/logs/auto-deploy.log")"
check 'dirty: not deployed' v2 "$(cat "$B/app/src/code")"
rm "$B/deploy/repo/app/stray"

# 7. HEAD moved by hand: refused.
git -C "$B/deploy/repo" reset -q --hard HEAD~1
check 'unexpected HEAD exit' 1 "$(run)"
check 'unexpected HEAD logged' 1 "$(grep -c 'is not the last deployed commit' "$B/logs/auto-deploy.log")"
git -C "$B/deploy/repo" reset -q --hard "$(cat "$B/deploy/last-good")"

# 8. Wrong origin: refused.
git -C "$B/deploy/repo" remote set-url origin "$T/elsewhere.git"
check 'wrong origin exit' 1 "$(run)"
git -C "$B/deploy/repo" remote set-url origin "$T/origin.git"

# 9. Rewritten history (force push): refused.
git -C "$T/work" reset -q --hard HEAD~2
push app/src/code v9 rewritten 2>/dev/null
git -C "$T/work" push -q -f origin main
check 'force push exit' 1 "$(run)"
check 'force push logged' 1 "$(grep -c 'not a fast-forward' "$B/logs/auto-deploy.log")"
check 'force push: not deployed' v2 "$(cat "$B/app/src/code")"

[ "$fail" -eq 0 ] && echo "All auto-deploy tests OK."
exit "$fail"
