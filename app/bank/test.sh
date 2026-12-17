#!/usr/bin/env bash
#
# Unit tests of the bank worker and proxy: `node --test` in the worker image
# (Node 24, same as production) with worker/ mounted read-only. No network
# needed: the proxy tests only use loopback.
set -uo pipefail
BANK="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE=pd-bank-worker-unittest

docker build -q -t "$IMAGE" "$BANK/worker" > /dev/null || { echo "FAIL - docker build"; exit 1; }
exec docker run --rm --network none --read-only --tmpfs /tmp:size=64m \
    --cap-drop ALL --security-opt no-new-privileges:true \
    --user "$(id -u):$(id -g)" -e HOME=/tmp \
    -v "$BANK/worker/src:/worker/src:ro" -v "$BANK/worker/test:/worker/test:ro" \
    -v "$BANK/config.example.json:/config.example.json:ro" \
    -v "$BANK/DEPENDENCIES.json:/bank-src/DEPENDENCIES.json:ro" \
    -v "$BANK/worker/package.json:/bank-src/worker/package.json:ro" \
    -v "$BANK/worker/package-lock.json:/bank-src/worker/package-lock.json:ro" \
    -v "$BANK/worker/Dockerfile:/bank-src/worker/Dockerfile:ro" \
    -v "$BANK/chrome/Dockerfile:/bank-src/chrome/Dockerfile:ro" \
    -e PD_BANK_DIR=/bank-src -w /worker \
    "$IMAGE" node --test 'test/*.test.ts'
