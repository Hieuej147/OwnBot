#!/usr/bin/env bash
# Builds ownbot-egress-proxy:6.1b from Stripe Smokescreen v0.1.0 (MIT, commit 609eb89…)
# with the repository's wrapper. Go 1.27.3 runs in the pinned Node builder image. The proxy runs
# FROM scratch as 65534:65534. The two tarballs are fetched once
# into apps/egress-proxy/.downloads/ (gitignored) and their sha256 checked before any use; nothing
# else is downloaded. Prints the image id to pin as SUPERVISOR_PROXY_IMAGE.
# Usage: bash apps/egress-proxy/build-image.sh [--buildx <options>]
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$root"

BUILD_IMAGE=${BUILD_IMAGE:-node:24.18.1-bookworm@sha256:19cd848a0e073d34bd8cd5545a1b6b4d28489b3e3b607366621ced442bd5f6b4}
TAG=${TAG:-ownbot-egress-proxy:6.1b}
SMOKESCREEN_COMMIT=609eb8931420453daf5893509be0b25b21bd9edb
SMOKESCREEN_SHA256=587ad4c23086a37ddb2b9f18187fa8f3fd1825fca02ddc68737b273b3089b414
GO_TARBALL=go1.27.3.linux-amd64.tar.gz
GO_SHA256=65efbc80fdc1fa2cd2631cad5b481777a68e8725f34e89f50fc6ac714e379b40

downloads=apps/egress-proxy/.downloads
mkdir -p "$downloads"
smokescreen="$downloads/smokescreen-${SMOKESCREEN_COMMIT:0:7}.tar.gz"
go="$downloads/$GO_TARBALL"
[[ -f "$smokescreen" ]] || curl -fsSL --proto '=https' -o "$smokescreen" "https://codeload.github.com/stripe/smokescreen/tar.gz/$SMOKESCREEN_COMMIT"
[[ -f "$go" ]] || curl -fsSL --proto '=https' -o "$go" "https://go.dev/dl/$GO_TARBALL"
# Checked here before staging, and again inside the build before unpacking.
printf '%s  %s\n%s  %s\n' "$SMOKESCREEN_SHA256" "$smokescreen" "$GO_SHA256" "$go" | sha256sum -c --quiet

context=$(mktemp -d apps/egress-proxy/.context.XXXXXX)
trap 'rm -rf -- "$context"' EXIT
mkdir -p "$context/wrapper"
cp "$smokescreen" "$context/smokescreen.tar.gz"
cp "$go" "$context/go.tar.gz"
printf '%s  smokescreen.tar.gz\n%s  go.tar.gz\n' "$SMOKESCREEN_SHA256" "$GO_SHA256" > "$context/SHA256SUMS"
cp apps/egress-proxy/wrapper/*.go "$context/wrapper/"

options=(--file apps/egress-proxy/Dockerfile --build-arg BUILD_IMAGE="$BUILD_IMAGE")
if [[ ${1:-} == --buildx ]]; then
  shift
  docker buildx build "${options[@]}" "$@" "$context"
else
  docker build "${options[@]}" -t "$TAG" "$context"
  docker image inspect "$TAG" --format '{{.Id}}'
fi
