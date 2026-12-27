#!/usr/bin/env bash
set -euo pipefail
umask 022

die() {
  printf '%s\n' "$*" >&2
  exit 1
}

usage() {
  printf 'Usage: %s <server|agent> [--check]\n' "$0" >&2
  exit 2
}

check=false
if [[ ${1:-} == --check ]]; then
  check=true
  shift
fi
case ${1:-} in
  server) service=k3s ;;
  agent) service=k3s-agent ;;
  *) usage ;;
esac
shift
if [[ $# == 1 && $1 == --check && $check == false ]]; then
  check=true
  shift
fi
[[ $# == 0 ]] || usage
(( EUID == 0 )) || die 'Run node-prep.sh as root.'

arch=$(uname -m)
case $arch in
  x86_64|aarch64) ;;
  *) die "Unsupported gVisor architecture: $arch" ;;
esac
release=20261207.3
bin=/usr/local/bin
manifest="/var/lib/ownbot-node-prep/gvisor-$arch-$release.sha512"
template=/var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.tmpl
sysctls=/etc/sysctl.d/90-ownbot-k3s.conf
modules=/etc/modules-load.d/ownbot-k3s.conf

render_template() {
  cat <<'TOML'
{{ template "base" . }}
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runsc]
  runtime_type = "io.containerd.runsc.v1"
  pod_annotations = ["dev.gvisor.spec.mount.*"]
TOML
}

render_sysctls() {
  cat <<'CONF'
net.ipv4.ip_forward = 1
net.bridge.bridge-nf-call-iptables = 1
CONF
}

runtime_verified() {
  [[ -r $manifest && -x $bin/runsc && -x $bin/containerd-shim-runsc-v1 &&
    -x $bin/gvisor-bin/gvisor_sentry ]] &&
    (cd "$bin" && sha512sum --check --strict --status "$manifest")
}

verify() {
  runtime_verified || die "Installed gVisor files failed verification for $arch release $release."
  render_template | cmp -s - "$template" || die "Missing or different containerd template: $template"
  render_sysctls | cmp -s - "$sysctls" || die "Missing or different sysctl file: $sysctls"
  printf '%s\n' br_netfilter | cmp -s - "$modules" || die "Missing or different module file: $modules"
  for key in net.ipv4.ip_forward net.bridge.bridge-nf-call-iptables; do
    [[ $(sysctl -n "$key") == 1 ]] || die "Expected $key=1."
  done
  printf 'Verified gVisor %s (%s), containerd template, and sysctls for %s.\n' "$release" "$arch" "$service"
}

if [[ $check == true ]]; then
  verify
  exit 0
fi

# Preserve a site-managed containerd template.
if [[ -e $template || -L $template ]]; then
  render_template | cmp -s - "$template" || die "Existing containerd template differs: $template"
fi

if ! runtime_verified; then
  stage=$(mktemp -d)
  trap 'rm -rf -- "$stage"' EXIT
  (
    cd "$stage"
    url="https://storage.googleapis.com/gvisor/releases/release/$release/$arch"
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --remote-name "$url/gvisor.tar.bz2" \
      --remote-name "$url/gvisor.tar.bz2.sha512"
    sha512sum --check --strict gvisor.tar.bz2.sha512
    tar -xjf gvisor.tar.bz2

    files=(runsc containerd-shim-runsc-v1 gvisor-bin/*)
    [[ -f gvisor-bin/gvisor_sentry ]] || die 'The gVisor archive is missing gvisor_sentry.'
    sha512sum -- "${files[@]}" > installed.sha512
    install -d -m 0755 "$bin/gvisor-bin" "$(dirname "$manifest")"
    install -m 0755 runsc containerd-shim-runsc-v1 "$bin/"
    install -m 0755 gvisor-bin/* "$bin/gvisor-bin/"
    install -m 0644 installed.sha512 "$manifest"
  )
fi

install -d -m 0755 "$(dirname "$template")"
if [[ ! -e $template ]]; then
  render_template > "$template"
fi
printf '%s\n' br_netfilter > "$modules"
render_sysctls > "$sysctls"
modprobe br_netfilter
sysctl -p "$sysctls" >/dev/null
verify
printf 'Start or restart %s to load the containerd template.\n' "$service"
