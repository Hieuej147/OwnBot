#!/usr/bin/env bash
set -euo pipefail

case "${1:-}" in
  ownbot-backup.service|ownbot-health.service|ownbot-update.service) unit=$1 ;;
  *) printf '%s\n' 'OwnBot alert received an unknown service name.' >&2; exit 2 ;;
esac
message="OwnBot service failed. Inspect journalctl -u $unit on the deployment host."
if [[ $# -eq 2 && "$unit" == ownbot-update.service && "$2" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  message="OwnBot $2 is available. Run the manual updater to apply it."
elif [[ $# -ne 1 ]]; then
  printf '%s\n' 'OwnBot alert received invalid arguments.' >&2
  exit 2
fi
printf '%s\n' "$message" >&2

if [[ -n "${OWNBOT_ALERT_COMMAND:-}" ]]; then
  if [[ "$OWNBOT_ALERT_COMMAND" != /* ]] ||
    ! "$OWNBOT_ALERT_COMMAND" "$unit" "$message" >/dev/null 2>&1; then
    printf '%s\n' 'OWNBOT_ALERT_COMMAND must be an absolute executable path and exit successfully.' >&2
    exit 1
  fi
fi
