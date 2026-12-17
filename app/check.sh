#!/usr/bin/env bash
#
# Run all checks: PHP syntax lint + unit, smoke and other tests. Run before
# deploying.
#
# Quiet: prints only what failed (with its details) and one summary line,
# e.g. "1253 tests OK (41s)" or "3 of 1253 tests failed (41s)".
# Verbose (everything, as the tests print it): ./check.sh -v, or
# PD_CHECK_VERBOSE=1 ./check.sh.
# Exit 0 when everything passed, 1 otherwise.
#
# Tests report each case on its own line: "ok ..." passed, "FAIL ..." failed
# (node --test: "✔"/"✖" and its "ℹ pass N" / "ℹ fail N" totals). These
# lines are counted for the summary; a failing command with no FAIL line
# (lint error, crash) counts as one failure.
set -uo pipefail
cd "$(dirname "$0")"

verbose="${PD_CHECK_VERBOSE:-0}"
case "${1:-}" in
    -v|--verbose) verbose=1 ;;
    "") ;;
    *) echo "Usage: $0 [-v|--verbose]" >&2; exit 2 ;;
esac

out="$(mktemp)"
trap 'rm -f "$out"' EXIT
passed=0
failed=0
start=$SECONDS

section() { # <title>
    [ "$verbose" = 1 ] && printf '\n== %s ==\n' "$1"
    return 0
}

# Runs one command with its output captured. Quiet: prints nothing when it
# passes; when it fails, its output without the passing lines.
run() { # <label> <command...>
    local label="$1" rc p f
    shift
    "$@" > "$out" 2>&1
    rc=$?
    if grep -qE '^ℹ pass [0-9]+$' "$out"; then
        p=$(sed -nE 's/^ℹ pass ([0-9]+)$/\1/p' "$out" | awk '{s+=$1} END {print s+0}')
        f=$(sed -nE 's/^ℹ fail ([0-9]+)$/\1/p' "$out" | awk '{s+=$1} END {print s+0}')
    else
        p=$(grep -cE '^(ok |✔ )' "$out")
        f=$(grep -cE '^FAIL' "$out")
    fi
    if [ "$rc" -eq 0 ]; then
        f=0
    elif [ "$f" -eq 0 ]; then
        f=1
    fi
    passed=$((passed + p))
    failed=$((failed + f))
    if [ "$verbose" = 1 ]; then
        cat "$out"
    elif [ "$rc" -ne 0 ]; then
        printf '\n=== FAILED: %s (exit %s) ===\n' "$label" "$rc"
        grep -vE '^(ok |✔ )' "$out"
    fi
    return "$rc"
}

section "PHP syntax check"
lint_fail=0
while IFS= read -r f; do
    run "php -l $f" php -l "$f" || lint_fail=1
done < <(find src -name '*.php')

section "JS syntax check"
js_fail=0
for f in src/frontend/*.js src/bin/*.js; do
    run "node --check $f" node --check "$f" || js_fail=1
done

section "PHP unit tests"
unit_fail=0
for f in tests/*-test.php; do
    run "$f" php "$f" || unit_fail=1
done

section "healthcheck tests (../healthcheck)"
healthcheck_fail=0
if [ -x ../healthcheck/test/run-all.sh ]; then
    run "healthcheck tests" ../healthcheck/test/run-all.sh || healthcheck_fail=1
elif [ "$verbose" = 1 ]; then
    echo "skipped: no ../healthcheck (not run from the repo)"
fi

section "JS unit tests"
jsunit_fail=0
for f in tests/*-test.js; do
    run "$f" node "$f" || jsunit_fail=1
done

section "Smoke tests"
run tests/smoke-test.sh tests/smoke-test.sh
smoke_fail=$?

section "Devices API test (php -S, no Docker)"
run tests/devices-api-test.sh tests/devices-api-test.sh
devicesapi_fail=$?

section "Auto-deploy test"
run auto-deploy/test.sh auto-deploy/test.sh
autodeploy_fail=$?

section "Deploy settings test"
run tests/deploy-env-test.sh tests/deploy-env-test.sh
deployenv_fail=$?

section "Devices test"
run tests/devices-test.sh tests/devices-test.sh
devices_fail=$?

# Unit tests of the bank worker/proxy: fast, but need Docker (Node 24 image).
section "Bank unit tests"
run bank/test.sh bank/test.sh
bankunit_fail=$?

# Slow (builds and starts the bank containers): only with PD_BANK_TESTS=1.
bank_fail=0
if [ "${PD_BANK_TESTS:-}" = 1 ]; then
    section "Bank isolation test"
    run bank/test/isolation-test.sh bank/test/isolation-test.sh || bank_fail=1

    section "Bank e2e test (fake bank)"
    run bank/test/e2e-test.sh bank/test/e2e-test.sh || bank_fail=1

    section "Bank explore dev test (dev-up.sh --explore, fake bank)"
    run bank/test/explore-dev-test.sh bank/test/explore-dev-test.sh || bank_fail=1

    section "Bank dev test (dev-up.sh --bank, fake bank)"
    run bank/test/bank-dev-test.sh bank/test/bank-dev-test.sh || bank_fail=1
fi

total=$((passed + failed))
[ "$verbose" = 1 ] && echo
if [ "$failed" -eq 0 ]; then
    echo "$total tests OK ($((SECONDS - start))s)"
else
    echo
    echo "$failed of $total tests failed ($((SECONDS - start))s)"
fi

[ "$lint_fail" -eq 0 ] && [ "$js_fail" -eq 0 ] && [ "$unit_fail" -eq 0 ] && [ "$jsunit_fail" -eq 0 ] && [ "$smoke_fail" -eq 0 ] && [ "$devicesapi_fail" -eq 0 ] && [ "$devices_fail" -eq 0 ] && [ "$deployenv_fail" -eq 0 ] && [ "$autodeploy_fail" -eq 0 ] && [ "$bankunit_fail" -eq 0 ] && [ "$bank_fail" -eq 0 ] && [ "$healthcheck_fail" -eq 0 ]
