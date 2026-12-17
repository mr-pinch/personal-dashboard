#!/usr/bin/env bash
#
# One-time install of the Personal Dashboard auto-deploy. Run ON the server, as
# the user that owns /opt/personal-dashboard and runs docker (not root, not from
# the laptop); idempotent. Best run from the deploy clone itself (README.md:
# one command clones it and runs this), but any checkout works.
#
# Host needs: git, docker with the compose plugin, systemd (and sudo once).
# No php/node/jq/curl/rsync: checks, tests, rsync and the health check run
# in the tools image (tools/Dockerfile).
#
# Makes or updates the deploy clone /opt/personal-dashboard/deploy/repo (fetches
# with the app's deploy key), builds the tools image, then installs and
# starts pd-auto-deploy@$USER.timer from the clone's unit files (sudo).
# The first run, within ~2 min, deploys origin/main. See README.md.
# Needs ./app/setup-server.sh to have run (deploy key, known_hosts, secrets).
set -euo pipefail
# PD_BASE / PD_REPO_URL: only for a dry run elsewhere.
base=${PD_BASE:-/opt/personal-dashboard}
repo=$base/deploy/repo
# PD_REPO_URL, written by setup-server.sh
# shellcheck source=/dev/null
[ ! -f "$base/config.env" ] || . "$base/config.env"
url=${PD_REPO_URL:-git@github.com:YOUR-USER/personal-dashboard.git}

[ "$(id -u)" != 0 ] || { echo "Run as the user that owns $base, not root (sudo is asked for when needed)." >&2; exit 1; }
[ -w "$base" ] || { echo "$base missing or not writable: run on the server, as its owner (app/setup-server.sh first)." >&2; exit 1; }

missing=
for cmd in git docker systemctl sudo; do
    command -v "$cmd" > /dev/null || missing="$missing $cmd"
done
[ -z "$missing" ] || { echo "Missing on $(hostname):$missing" >&2; exit 1; }
docker compose version > /dev/null 2>&1 || { echo "docker compose missing: install the compose plugin (docker-compose-plugin)." >&2; exit 1; }
docker info > /dev/null 2>&1 || { echo "$USER cannot use docker (not in the docker group? daemon down?)." >&2; exit 1; }
for f in secrets/deploy_key secrets/known_hosts; do
    [ -f "$base/$f" ] || { echo "$base/$f missing: run app/setup-server.sh first" >&2; exit 1; }
done

mkdir -p "$base/deploy" "$base/logs"
ssh_cmd="ssh -i $base/secrets/deploy_key -o UserKnownHostsFile=$base/secrets/known_hosts -o StrictHostKeyChecking=yes"
if [ ! -d "$repo/.git" ]; then
    GIT_SSH_COMMAND="$ssh_cmd" git clone -q -b main "$url" "$repo"
fi
git -C "$repo" config core.sshCommand "$ssh_cmd"
git -C "$repo" fetch -q origin main
# Before the first deploy (no last-good) the clone may follow main, so the
# units and the tools image below are the current ones. After that only
# auto-deploy moves it (it refuses a HEAD other than last-good).
if [ ! -f "$base/deploy/last-good" ]; then
    git -C "$repo" merge -q --ff-only origin/main
fi
echo "Deploy clone OK at $(git -C "$repo" rev-parse --short HEAD) (origin/main $(git -C "$repo" rev-parse --short origin/main))"

echo "Building the tools image (php, node, jq, curl, rsync, docker CLI)..."
docker build -q -t pd-auto-deploy-tools "$repo/app/auto-deploy/tools" > /dev/null

d=$repo/app/auto-deploy/systemd
sudo install -m 644 "$d/pd-auto-deploy@.service" "$d/pd-auto-deploy@.timer" /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now "pd-auto-deploy@$USER.timer"
systemctl list-timers "pd-auto-deploy@$USER.timer" --no-pager
echo "Installed. Log: $base/logs/auto-deploy.log (first deploy within ~2 min)."
