#!/usr/bin/env bash
#
# MOVE the paid filed eFaktura invoices from the server to the laptop:
#   app/bank/pull.sh [target dir]
# Default target: ~/bank-invoices/. Run from your laptop.
#   1. asks the app for the paid filed invoice folders (bin/bank-pull.php list:
#      "<fingerprint>\t<path below invoices/>"; never NOT-PAID - ones, never the inbox)
#   2. rsyncs exactly those folders into the target, keeping
#      [<category>/]<subject>/<yyyy>/<name>/ (nothing on the laptop is deleted)
#   3. checks each arrived whole (an rsync --checksum dry run that would change nothing)
#   4. tells the app (bank-pull.php done) which folders arrived; it deletes each on the
#      server only if it is still paid and unchanged since step 1 (and drops empty dirs)
# Unpaid invoices stay on the server until they are paid.
set -euo pipefail
. "$(dirname "$0")/../deploy-env.sh"
SRC=/opt/personal-dashboard/data/bank/invoices
PULL='docker exec -i personal-dashboard-container php /app/bin/bank-pull.php'
TARGET="${1:-$HOME/bank-invoices/}"
mkdir -p "$TARGET"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

ssh "$HOST" "$PULL list" > "$tmp/listed"
if [ ! -s "$tmp/listed" ]; then
    echo "No paid invoices to pull."
    exit 0
fi
cut -f2- "$tmp/listed" > "$tmp/paths"
rsync -a -s -r --files-from="$tmp/paths" "$HOST:$SRC/" "$TARGET"

# Step 3: a folder whose checksum dry run lists any file is not verified (kept on the server).
: > "$tmp/verified"
while IFS=$'\t' read -r fp rel; do
    if [ -d "$TARGET/$rel" ] && diff=$(rsync -a -s -n -i --checksum "$HOST:$SRC/$rel/" "$TARGET/$rel/" < /dev/null) && [ -z "$diff" ]; then
        printf '%s\t%s\n' "$fp" "$rel" >> "$tmp/verified"
    else
        echo "Not verified, left on the server: $rel" >&2
    fi
done < "$tmp/listed"

[ -s "$tmp/verified" ] || { echo "Nothing verified: nothing deleted on the server." >&2; exit 1; }
ssh "$HOST" "$PULL done" < "$tmp/verified"
