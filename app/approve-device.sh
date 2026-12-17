#!/usr/bin/env bash
#
# Approve a device on the server.
#   ./approve-device.sh            list pending devices (newest first), pick one
#   ./approve-device.sh <id|name>  approve by device name, full id, or the
#                                  first few characters of the id
#   ./approve-device.sh --banking <id|name>     give an approved device banking
#   ./approve-device.sh --no-banking <id|name>  take it away again
set -euo pipefail
. "$(dirname "$0")/deploy-env.sh"
DEVICES='docker exec personal-dashboard-container php /app/bin/devices.php'

if [ "${1:-}" = "--banking" ] || [ "${1:-}" = "--no-banking" ]; then
    [ $# -eq 2 ] || { echo "Usage: $0 $1 <id|name>" >&2; exit 2; }
    cmd=banking
    [ "$1" = "--no-banking" ] && cmd=unbanking
    ssh $HOST "$DEVICES $cmd $(printf '%q' "$2")"
    exit
fi

if [ $# -gt 0 ]; then
    ssh $HOST "$DEVICES approve $(printf '%q' "$1")"
    exit
fi

mapfile -t PENDING < <(ssh $HOST "$DEVICES pending")
if [ ${#PENDING[@]} -eq 0 ]; then
    echo "No devices waiting for approval. Open the app on the new device first."
    exit 1
fi

for i in "${!PENDING[@]}"; do
    IFS=$'\t' read -r id registered name agent <<< "${PENDING[$i]}"
    printf '%d) %s  %s  %s\n   %s\n' $((i + 1)) "$registered" "$name" "${id:0:8}" "${agent:0:100}"
done
read -r -p "Approve which? [1] " choice
choice=${choice:-1}
[[ "$choice" =~ ^[0-9]+$ ]] && [ "$choice" -ge 1 ] && [ "$choice" -le ${#PENDING[@]} ] || { echo "No such number."; exit 1; }
ssh $HOST "$DEVICES approve ${PENDING[$((choice - 1))]%%$'\t'*}"
