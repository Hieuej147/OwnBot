#!/usr/bin/env bash
# Adapted from Rakazo (infra/sandboxes/computer/Dockerfile), Apache-2.0. Modified by OwnBot contributors.
set -euo pipefail

: > /browser.gpg
case "$1" in
  chromium) exit 0 ;;
  chrome)
    if [[ "$(dpkg --print-architecture)" != amd64 ]]; then
      echo 'BROWSER=chrome requires linux/amd64. Use BROWSER=chromium on arm64.' >&2
      exit 1
    fi
    key_url=https://dl.google.com/linux/linux_signing_key.pub
    fingerprints=(EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796) ;;
  brave)
    key_url=https://brave-browser-apt-release.s3.brave.com/brave-browser-archive-keyring.gpg
    # Brave's published Linux Package Repositories release keys (brave.com/signing-keys).
    fingerprints=(DBF1A116C220B8C7164F98230686B78420038257
                  47D32A74E9A9E013A4B4926C68D513D36A73CD96
                  B2A3DCA350E67256740DF904DE4EC67BE4B0DCA0) ;;
  *) echo 'BROWSER must be chromium, chrome or brave' >&2; exit 1 ;;
esac

apt-get update
apt-get install -y --no-install-recommends ca-certificates curl gnupg
export GNUPGHOME
GNUPGHOME=$(mktemp -d)
trap 'rm -rf "$GNUPGHOME"' EXIT
curl -fsSL "$key_url" -o "$GNUPGHOME/release-key"
gpg --batch --import "$GNUPGHOME/release-key"
# Select pinned primary keys only, retaining their certified signing subkeys.
primary_keys=$(gpg --batch --list-keys --with-colons --fingerprint | awk -F: '$1 == "pub" { primary = 1 } $1 == "fpr" && primary { print $10; primary = 0 }')
for fingerprint in "${fingerprints[@]}"; do
  if printf '%s\n' "$primary_keys" | grep -Fxq "$fingerprint"; then
    gpg --batch --export "$fingerprint" >> /browser.gpg
  fi
done
if [[ ! -s /browser.gpg ]]; then
  echo 'The browser repository did not provide a pinned release key' >&2
  exit 1
fi
