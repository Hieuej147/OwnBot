#!/usr/bin/env bash
# Download the pinned WAL-G release for this host into infra/compose/pitr/bin and verify its checksum.
set -euo pipefail

fail() { printf '%s\n' "$*" >&2; exit 1; }

# WAL-G v3.0.10, Apache-2.0, published 2026-11-17 by the wal-g GitHub organization.
# The Ubuntu 22.04 builds need glibc 2.35 or newer, which the Debian bookworm Postgres image provides.
version=v3.0.10
case $(uname -m) in
  x86_64) asset=wal-g-pg-22.04-amd64 sum=ef16ca5fc079feab65c79cfdb75d80ce0d84622a3ab25b1fd2c8a3b9f1e0d9e5 ;;
  aarch64) asset=wal-g-pg-22.04-aarch64 sum=b137200f2adef0787ac5b460d0c2be56be0284811bbb42f5f8819daa82058223 ;;
  *) fail "No pinned WAL-G build for $(uname -m)." ;;
esac

bin=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/bin
target=$bin/wal-g
[[ ! -e $target || -f $target ]] || fail "$target exists and is not a file."
mkdir -p -- "$bin"
download=$(mktemp "$bin/.wal-g.XXXXXX")
trap 'rm -f -- "$download"' EXIT
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --output "$download" \
  "https://github.com/wal-g/wal-g/releases/download/$version/$asset"
printf '%s  %s\n' "$sum" "$download" | sha256sum --check --status || fail 'The WAL-G download does not match its pinned checksum.'
chmod 0755 -- "$download"
mv -- "$download" "$target"
trap - EXIT
printf 'Installed WAL-G %s at %s\n' "$version" "$target"
