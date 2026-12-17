#!/usr/bin/env bash
#
# One-time server setup on the server (idempotent): directories, a GitHub
# deploy key, and the git clone the app commits/pushes in. Then ./deploy.sh.
#
# Needs /opt/personal-dashboard to exist and be owned by you first:
#   ssh -t YOUR-SERVER 'sudo mkdir -p /opt/personal-dashboard && sudo chown $USER: /opt/personal-dashboard'
set -euo pipefail
cd "$(dirname "$0")"
. ./deploy-env.sh
KEY_TITLE="personal-dashboard@$HOST"

ssh $HOST bash -s <<'REMOTE'
set -euo pipefail
if [ ! -w /opt/personal-dashboard ]; then
    echo "Create it first: ssh -t YOUR-SERVER 'sudo mkdir -p /opt/personal-dashboard && sudo chown \$USER: /opt/personal-dashboard'" >&2
    exit 1
fi
cd /opt/personal-dashboard
mkdir -p app data logs run secrets
chmod 700 secrets
[ -f secrets/deploy_key ] || ssh-keygen -q -t ed25519 -N '' -C personal-dashboard -f secrets/deploy_key
[ -s secrets/known_hosts ] || ssh-keyscan -t ed25519 github.com > secrets/known_hosts 2>/dev/null

# Bank (app/bank/): Chrome profiles, bank data, worker secret, networks.
mkdir -p bank-profiles data/bank/{audit,traffic,transactions,state,debug,jobs} secrets/bank
chmod 700 bank-profiles data/bank secrets/bank
for f in secrets/bank/worker-secret data/bank/config.json; do
    if [ -e "$f" ] && [ ! -f "$f" ]; then
        echo "$f exists but is not a regular file (made by Docker?). Remove it and re-run." >&2
        exit 1
    fi
done
if [ ! -s secrets/bank/worker-secret ]; then
    (umask 077; od -An -tx1 -N32 /dev/urandom | tr -d ' \n' > secrets/bank/worker-secret)
fi
# The app mounts single files of secrets/ (deploy_key, known_hosts,
# bank/worker-secret), so no mountpoint files are needed any more.
[ -f data/bank/config.json ] || echo "Bank: no data/bank/config.json yet. Before ./bank/deploy-bank.sh: copy app/bank/config.example.json there, edit it, and create secrets/bank/fnr-<id> (mode 600) per connection. Or ./bank/deploy-bank.sh --fake for the fake test bank."
# Shared with the bank compose project, so made outside compose. Internal:
# no route out. An existing network that is not internal is an error.
for net in pd-bank-ctl pd-bank-browser pd-bank-egress; do
    docker network inspect "$net" > /dev/null 2>&1 || docker network create --internal "$net" > /dev/null
    if [ "$(docker network inspect -f '{{.Internal}}' "$net")" != true ]; then
        echo "Network $net exists but is not internal. Remove it (docker network rm $net) and re-run." >&2
        exit 1
    fi
done
REMOTE

# What the server needs to know: docker compose (server-up.sh) and the
# auto-deploy read this file.
printf 'PD_PUBLIC_URL=%s\nPD_GIT_EMAIL=%s\nPD_REPO_URL=git@github.com:%s.git\n' "$PD_PUBLIC_URL" "$PD_GIT_EMAIL" "$REPO" \
    | ssh $HOST 'cat > /opt/personal-dashboard/config.env'

# Write access: the app pushes TODO edits.
if ! gh repo deploy-key list --repo $REPO | grep -q "$KEY_TITLE"; then
    PUB_FILE="$(mktemp)"
    ssh $HOST cat /opt/personal-dashboard/secrets/deploy_key.pub > "$PUB_FILE"
    gh repo deploy-key add "$PUB_FILE" --repo $REPO --allow-write --title "$KEY_TITLE"
    rm "$PUB_FILE"
fi

ssh $HOST bash -s "$REPO" <<'REMOTE'
set -euo pipefail
cd /opt/personal-dashboard
export GIT_SSH_COMMAND="ssh -i /opt/personal-dashboard/secrets/deploy_key -o UserKnownHostsFile=/opt/personal-dashboard/secrets/known_hosts -o StrictHostKeyChecking=yes"
[ -d data/repo/.git ] || git clone -q "git@github.com:$1.git" data/repo
git -C data/repo fetch -q origin
echo "Clone OK at $(git -C data/repo rev-parse --short origin/main)"
REMOTE
