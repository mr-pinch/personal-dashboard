#!/usr/bin/env bash
#
# Tests bin/devices.php banking/unbanking against a temp /data in the test image.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/devices"
chmod 777 "$TMP" "$TMP/devices"

mk() { # id name authenticated [extra json]
    printf '{\n"deviceId": "%s",\n"deviceName": "%s",\n"authenticated": "%s"%s\n}\n' "$1" "$2" "$3" "${4:-}" > "$TMP/devices/device-$1.json"
}
PHONE=11111111-aaaa-bbbb-cccc-000000000001
mk $PHONE phone SUCCESS ', "userAgent": "UA"'
mk 22222222-aaaa-bbbb-cccc-000000000002 claude SUCCESS ', "source": "oauth"'
mk 33333333-aaaa-bbbb-cccc-000000000003 new NOT_YET

docker build -q -t personal-dashboard-test-image "$ROOT/src" > /dev/null || { echo "FAIL: docker build"; exit 1; }
dev() { docker run --rm --user "$(id -u):$(id -g)" -v "$ROOT/src:/app:ro" -v "$TMP:/data" personal-dashboard-test-image php /app/bin/devices.php "$@"; }

fail=0
check() { if [ "$2" = ok ]; then echo "ok - $1"; else echo "FAIL - $1"; fail=1; fi; }

chmod 640 "$TMP/devices/device-$PHONE.json"
out=$(dev banking phone 2>&1); rc=$?
[ "$(stat -c %a "$TMP/devices/device-$PHONE.json")" = 640 ] && check "file mode kept" ok || check "file mode kept" no
[ $rc -eq 0 ] && grep -q '"banking": true' "$TMP/devices/device-$PHONE.json" && [ "$out" = "phone (11111111): banking on" ] && check "banking phone" ok || check "banking phone ($rc: $out)" no
grep -q '"userAgent": "UA"' "$TMP/devices/device-$PHONE.json" && check "other fields kept" ok || check "other fields kept" no

out=$(dev banking claude 2>&1); rc=$?
[ $rc -eq 1 ] && [ "$out" = "OAuth connectors can never get banking." ] && check "banking oauth refused" ok || check "banking oauth refused ($rc: $out)" no

out=$(dev banking new 2>&1); rc=$?
[ $rc -eq 1 ] && check "banking pending refused" ok || check "banking pending refused ($rc: $out)" no

out=$(dev unbanking phone 2>&1); rc=$?
[ $rc -eq 0 ] && ! grep -q '"banking": true' "$TMP/devices/device-$PHONE.json" && [ "$out" = "phone (11111111): banking off" ] && check "unbanking phone" ok || check "unbanking phone ($rc: $out)" no

exit $fail
