#!/usr/bin/env bash
# Host firewall of the sandbox network. For the OPERATOR to run as
# root before starting the supervisor; the application, the supervisor and agents never run it.
# Supported: Linux Docker Engine with the iptables firewall backend
# (`docker info --format '{{json .FirewallBackend}}'` says "iptables"); not Docker Desktop, rootless
# Docker or the nftables backend.
#
# The supervisor names every sandbox bridge (apps/supervisor/src/spec.ts bridgeNames):
#   ownbot-ci* (previously obi<12 hex>): a bot's internal network: its computer and its proxy (Docker: internal, no gateway)
#   obo<12 hex>  a bot's outbound network: its proxy only (non-internal, masquerade, IPv6 off)
# Rules (chains OWNBOT-SANDBOX-FWD from DOCKER-USER, OWNBOT-SANDBOX-IN from INPUT):
#   - replies of connections already allowed pass (the worker on the host calls a computer: OUTPUT)
#   - internal bridges: only computer -> proxy TCP 4750; nothing else, never to the host
#   - outbound bridges: DNS to the operator's resolver(s) only, TCP 80/443 to public addresses only;
#     private, loopback, link-local/metadata, CGNAT, reserved ranges and the host are dropped
#   - IPv6 from either kind of bridge is dropped
# Docker's own isolation chains still run after an allowed packet (RETURN, not ACCEPT).
#
# Usage: sudo EGRESS_DNS=<resolver IPv4>[,<IPv4>...] bash apps/supervisor/firewall/egress-firewall.sh apply|check|remove
# Rules do not survive a reboot: install them from the host's boot (before docker.service) yourself.
set -euo pipefail

action=${1:-check}
FWD=OWNBOT-SANDBOX-FWD
IN=OWNBOT-SANDBOX-IN
PROXY_PORT=4750
NON_PUBLIC="0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4"

remove() {
  iptables -D DOCKER-USER -j "$FWD" 2>/dev/null || true
  iptables -D INPUT -j "$IN" 2>/dev/null || true
  for chain in "$FWD" "$IN"; do
    iptables -F "$chain" 2>/dev/null || true
    iptables -X "$chain" 2>/dev/null || true
  done
  for bridge in 'obi+' 'ownbot-ci+' 'obo+'; do
    ip6tables -D FORWARD -i "$bridge" -j DROP 2>/dev/null || true
    ip6tables -D INPUT -i "$bridge" -j DROP 2>/dev/null || true
  done
}

apply() {
  local dns=${EGRESS_DNS:?EGRESS_DNS is required: the IPv4 resolver(s) the proxies use (SUPERVISOR_EGRESS_DNS)}
  local resolver
  for resolver in ${dns//,/ }; do
    [[ "$resolver" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || { echo "EGRESS_DNS: $resolver is not an IPv4 address" >&2; exit 1; }
  done
  iptables -L DOCKER-USER -n > /dev/null || { echo "no DOCKER-USER chain: is Docker running with the iptables backend?" >&2; exit 1; }
  remove

  iptables -N "$FWD"
  iptables -A "$FWD" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  # Internal bridges: the computer reaches its proxy, nothing else is forwarded.
  local bridge
  for bridge in 'obi+' 'ownbot-ci+'; do
    iptables -A "$FWD" -i "$bridge" -o "$bridge" -p tcp --dport "$PROXY_PORT" -m conntrack --ctstate NEW -j RETURN
    iptables -A "$FWD" -i "$bridge" -j DROP
    iptables -A "$FWD" -o "$bridge" -j DROP
  done
  # Outbound bridges: DNS to the operator's resolver, then TCP 80/443 to public addresses only.
  for resolver in ${dns//,/ }; do
    iptables -A "$FWD" -i 'obo+' -d "$resolver" -p udp --dport 53 -j RETURN
    iptables -A "$FWD" -i 'obo+' -d "$resolver" -p tcp --dport 53 -j RETURN
  done
  for range in $NON_PUBLIC; do
    iptables -A "$FWD" -i 'obo+' -d "$range" -j DROP
  done
  iptables -A "$FWD" -i 'obo+' -p tcp -m multiport --dports 80,443 -m conntrack --ctstate NEW -j RETURN
  iptables -A "$FWD" -i 'obo+' -j DROP
  iptables -I DOCKER-USER 1 -j "$FWD"

  # Nothing from a sandbox bridge reaches a service of the host itself (Docker's embedded DNS runs
  # inside each container's namespace, not here).
  iptables -N "$IN"
  iptables -A "$IN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  iptables -A "$IN" -i 'obi+' -j DROP
  iptables -A "$IN" -i 'ownbot-ci+' -j DROP
  iptables -A "$IN" -i 'obo+' -j DROP
  iptables -I INPUT 1 -j "$IN"

  for bridge in 'obi+' 'ownbot-ci+' 'obo+'; do
    ip6tables -I FORWARD 1 -i "$bridge" -j DROP
    ip6tables -I INPUT 1 -i "$bridge" -j DROP
  done
  echo "sandbox firewall applied"
}

check() {
  iptables -C DOCKER-USER -j "$FWD" 2>/dev/null && iptables -C INPUT -j "$IN" 2>/dev/null \
    && ip6tables -C FORWARD -i 'ownbot-ci+' -j DROP 2>/dev/null \
    && ip6tables -C FORWARD -i 'obo+' -j DROP 2>/dev/null && ip6tables -C FORWARD -i 'obi+' -j DROP 2>/dev/null \
    || { echo "sandbox firewall: MISSING" >&2; exit 1; }
  echo "sandbox firewall: present"
  iptables -S "$FWD"
  iptables -S "$IN"
}

case "$action" in
  apply) apply ;;
  check) check ;;
  remove) remove; echo "sandbox firewall removed" ;;
  *) echo "usage: EGRESS_DNS=<ip>[,<ip>] $0 apply|check|remove" >&2; exit 2 ;;
esac
