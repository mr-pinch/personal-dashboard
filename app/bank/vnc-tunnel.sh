#!/usr/bin/env bash
#
# noVNC tunnel to bank-chrome on the server, for taking over a bank session
# by hand. noVNC is not published on a host port: bank-chrome sits only on
# internal Docker networks, so this finds its IP on pd-bank-browser on the
# server and forwards local port 6080 to it. Stop with Ctrl-C.
# Run from your laptop (it ssh's to the server).
set -euo pipefail
. "$(dirname "$0")/../deploy-env.sh"

IP="$(ssh $HOST "docker inspect -f '{{(index .NetworkSettings.Networks \"pd-bank-browser\").IPAddress}}' \$(docker ps -q -f label=com.docker.compose.project=pd-bank -f label=com.docker.compose.service=bank-chrome)")"
if ! [[ "$IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "Could not find bank-chrome's IP on pd-bank-browser (is the bank stack up?). Got: '$IP'" >&2
    exit 1
fi
echo "Open http://localhost:6080/vnc.html"
exec ssh -N -L "6080:$IP:6080" $HOST
