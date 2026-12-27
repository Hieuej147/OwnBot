#!/bin/sh
set -eu

OWNBOT_EDGE_PROXY=${OWNBOT_EDGE_PROXY:-direct}
case "$OWNBOT_EDGE_PROXY" in
    direct|cloudflare) export OWNBOT_EDGE_PROXY ;;
    *) printf '%s\n' 'OWNBOT_EDGE_PROXY must be direct or cloudflare.' >&2; exit 1 ;;
esac

if [ "${OWNBOT_EDGE_UPSTREAM:-}" = kubernetes ]; then
    exec "$@"
fi

exec ownbot-caddy-start "$@"
