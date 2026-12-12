#!/usr/bin/env bash
# Adapted from Rakazo's Docker computer firewall (Apache-2.0). See ../NOTICE.
set -Eeuo pipefail

readonly marker=ownbot-computer-egress
readonly installed_path=/usr/local/sbin/ownbot-computer-egress
readonly unit=ownbot-computer-egress.service
readonly unit_path=/etc/systemd/system/$unit

ipv4_rules() {
  local cidr
  printf '%s\n' \
    'INPUT -i ownbot-c+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT' \
    'INPUT -i ownbot-c+ -j DROP' \
    'DOCKER-USER -i ownbot-c+ -o ownbot-c+ -m physdev --physdev-is-bridged -p tcp --sport 4750 -m conntrack --ctstate ESTABLISHED -j RETURN' \
    'DOCKER-USER -i ownbot-c+ -o ownbot-c+ -m physdev --physdev-is-bridged -p tcp --dport 4750 -j RETURN' \
    'DOCKER-USER -i ownbot-cr+ -d 198.18.0.1/32 -p tcp --dport 4751 -j REJECT --reject-with tcp-reset'
  for cidr in \
    0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 \
    172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 \
    198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4; do
    printf 'DOCKER-USER -i ownbot-cr+ -d %s -j DROP\n' "$cidr"
  done
  printf '%s\n' \
    'DOCKER-USER -i ownbot-ci+ -j DROP' \
    'DOCKER-USER -o ownbot-ci+ -j DROP'
}

ipv6_rules() {
  # The Docker networks are IPv4-only. Also drop IPv6 at the host and forwarding paths.
  printf '%s\n' \
    'INPUT -i ownbot-c+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT' \
    'INPUT -i ownbot-c+ -j DROP' \
    "$1 -i ownbot-c+ -j DROP"
}

# Delete our previous copies below the newly inserted prefix, leaving other rules alone.
remove_rules() {
  local command=$1 chain=$2 keep=$3 position=0
  local rules line index
  local -a stale=()
  if ! rules=$("$command" -w -S "$chain" 2>/dev/null); then
    [[ "$chain" == DOCKER-USER ]] && return 0
    return 1
  fi
  while IFS= read -r line; do
    [[ "$line" == "-A $chain "* ]] || continue
    position=$((position + 1))
    if ((position > keep)) && [[ "$line" =~ [[:space:]]--comment[[:space:]]\"?ownbot-computer-egress\"?[[:space:]] ]]; then
      stale+=("$position")
    fi
  done < <(printf '%s\n' "$rules")
  for ((index = ${#stale[@]} - 1; index >= 0; index--)); do
    "$command" -w -D "$chain" "${stale[index]}"
  done
}

install_rules() {
  local mode=$1 command=$2 forward=$3 source=$4
  local -a rules args
  local i chain line inputs=0 forwards=0
  mapfile -t rules < <("$source" "$forward")
  # Insert forwarding rules first. INPUT's final order is established replies, then drop.
  for ((i = ${#rules[@]} - 1; i >= 0; i--)); do
    line=${rules[i]}
    chain=${line%% *}
    read -ra args < <(printf '%s\n' "${line#* }")
    if [[ "$mode" == print ]]; then
      printf '%s' "$command"
      printf ' %q' -w -I "$chain" 1 -m comment --comment "$marker" "${args[@]}"
      printf '\n'
    else
      "$command" -w -I "$chain" 1 -m comment --comment "$marker" "${args[@]}"
    fi
    if [[ "$chain" == INPUT ]]; then inputs=$((inputs + 1)); else forwards=$((forwards + 1)); fi
  done
  if [[ "$mode" == apply ]]; then
    remove_rules "$command" INPUT "$inputs"
    remove_rules "$command" "$forward" "$forwards"
  fi
}

apply() {
  local deadline=$((SECONDS + 30)) ipv6_chain=FORWARD
  command -v iptables >/dev/null
  command -v ip6tables >/dev/null
  until iptables -w -S DOCKER-USER >/dev/null 2>&1; do
    if ((SECONDS >= deadline)); then
      printf '%s\n' 'DOCKER-USER unavailable. Start Linux Docker Engine with the iptables firewall backend.' >&2
      return 1
    fi
    sleep 1
  done
  # Docker can omit IPv6 DOCKER-USER when IPv6 support is disabled.
  if ip6tables -w -S DOCKER-USER >/dev/null 2>&1; then ipv6_chain=DOCKER-USER; fi
  install_rules apply ip6tables "$ipv6_chain" ipv6_rules
  install_rules apply iptables DOCKER-USER ipv4_rules
}

persist() {
  if [[ "$(readlink -f "$0")" != "$installed_path" ]]; then
    install -m 0755 "$0" "$installed_path"
  fi
  printf '%s\n' \
    '[Unit]' \
    'Description=Restrict OwnBot computer egress' \
    'Requires=docker.service' \
    'After=docker.service' \
    'PartOf=docker.service' \
    '' \
    '[Service]' \
    'Type=oneshot' \
    'RemainAfterExit=yes' \
    "ExecStart=$installed_path --apply" \
    '' \
    '[Install]' \
    'WantedBy=docker.service' > "$unit_path"
  systemctl daemon-reload
  systemctl enable "$unit"
}

require_root() {
  if ((EUID != 0)); then
    printf '%s\n' 'Run this command as root on the Docker host.' >&2
    exit 1
  fi
}

case "${1:---install}" in
  --install) require_root; apply; persist ;;
  --apply) require_root; apply ;;
  --remove)
    require_root
    if [[ -f "$unit_path" ]]; then
      systemctl disable --now "$unit"
      rm -f "$unit_path"
      systemctl daemon-reload
    fi
    remove_rules iptables INPUT 0
    remove_rules iptables DOCKER-USER 0
    remove_rules ip6tables INPUT 0
    remove_rules ip6tables DOCKER-USER 0
    remove_rules ip6tables FORWARD 0
    rm -f "$installed_path"
    ;;
  --print)
    ipv6_chain=FORWARD
    if ip6tables -w -S DOCKER-USER >/dev/null 2>&1; then ipv6_chain=DOCKER-USER; fi
    install_rules print ip6tables "$ipv6_chain" ipv6_rules
    install_rules print iptables DOCKER-USER ipv4_rules
    ;;
  *) printf '%s\n' 'Usage: restrict-computer-egress.sh [--install|--apply|--remove|--print]' >&2; exit 2 ;;
esac
