#!/usr/bin/env bash
#
# bank-chrome entrypoint. One Xvfb display :99 for all connections, one
# Chromium per connection in /config/config.json (own profile, own DevTools
# port), x11vnc + websockify (noVNC) for takeover. If any process exits, the
# container exits and Docker restarts it.
#
# DevTools for connection i (its position in config.json): Chromium listens on
# 127.0.0.1:(9200+i) (headful Chrome binds DevTools to localhost only), and
# socat forwards <browser IP>:(9300+i) to it, for bank-worker.
#
# DevTools and VNC have no authentication, so they listen only on this
# container's IP on pd-bank-browser (the network shared with bank-worker
# only), never on pd-bank-egress where bank-proxy is. The compose alias
# bank-chrome-browser exists on pd-bank-browser only, so resolving it gives
# that IP. x11vnc and Chromium's own DevTools stay on localhost.
set -euo pipefail

export DISPLAY=:99
export HOME=/tmp/home
mkdir -p "$HOME"

mapfile -t ids < <(python3 -c '
import json, re, sys
for c in json.load(open("/config/config.json"))["connections"]:
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", c["id"]):
        sys.exit("bad connection id: %r" % c["id"])
    print(c["id"])
')
[ "${#ids[@]}" -gt 0 ] || { echo "start.sh: no connections in /config/config.json" >&2; exit 1; }

browser_ip=""
for _ in $(seq 50); do
    browser_ip="$(getent ahostsv4 bank-chrome-browser | awk 'NR == 1 { print $1 }')" && [ -n "$browser_ip" ] && break
    sleep 0.1
done
[ -n "$browser_ip" ] || { echo "start.sh: cannot resolve bank-chrome-browser (own IP on pd-bank-browser)" >&2; exit 1; }

Xvfb :99 -screen 0 1600x1000x24 -nolisten tcp &
for _ in $(seq 50); do [ -e /tmp/.X11-unix/X99 ] && break; sleep 0.1; done

x11vnc -display :99 -forever -shared -nopw -localhost -rfbport 5900 -quiet &
websockify --web /usr/share/novnc "$browser_ip:6080" localhost:5900 &

pids=()
for i in "${!ids[@]}"; do
    id="${ids[$i]}"
    # A profile lock left by a killed container (deploy-bank --force-recreate,
    # a crash) names the old container's hostname: Chromium then refuses the
    # profile ("in use on another computer") and exits, and so does this
    # container, in a loop. Only this container uses these profiles.
    rm -f "/profiles/$id/SingletonLock" "/profiles/$id/SingletonSocket" "/profiles/$id/SingletonCookie"
    chromium \
        --user-data-dir="/profiles/$id" \
        --remote-debugging-port=$((9200 + i)) \
        --proxy-server=http://bank-proxy:3128 \
        --window-position=$((i * 40)),$((i * 40)) \
        --no-first-run \
        --no-default-browser-check \
        --password-store=basic &
    pids+=("$!")
    socat TCP-LISTEN:$((9300 + i)),bind="$browser_ip",fork,reuseaddr TCP:127.0.0.1:$((9200 + i)) &
    echo "start.sh: $id on DevTools $browser_ip:$((9300 + i))"
done

# Watch every Chromium: its process alive and its DevTools port answering.
# (wait -n alone missed browsers killed inside the container, e.g. by the
# memory limit: the container stayed up with every DevTools port dead.)
# Anything gone -> exit, and Docker restarts the container.
sleep 30
while :; do
    for i in "${!ids[@]}"; do
        if ! kill -0 "${pids[$i]}" 2>/dev/null \
            || ! curl --noproxy "*" -fsS -m 5 -o /dev/null "http://127.0.0.1:$((9200 + i))/json/version"; then
            echo "start.sh: ${ids[$i]}'s Chromium is gone (pid ${pids[$i]}, DevTools $((9200 + i))), stopping" >&2
            exit 1
        fi
    done
    sleep 15
done
