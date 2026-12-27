#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)
cd -- "$root"

service=${1:?Usage: build-image.sh <app|edge|supervisor|agent-computer|egress-proxy> [Buildx options]}
shift
options=(--platform "${OWNBOT_IMAGE_PLATFORM:-linux/amd64}" "$@")
for arg in "$@"; do
  case "$arg" in
    --platform|--platform=*) options=("$@"); break ;;
  esac
done

case "$service" in
  app|edge|supervisor)
    docker buildx build "${options[@]}" --file infra/compose/Dockerfile --target "$service" . ;;
  agent-computer)
    INCLUDE_TEST_AGENT=0 BROWSER=chromium bash apps/agent-computer/build-image.sh --buildx "${options[@]}" ;;
  egress-proxy)
    bash apps/egress-proxy/build-image.sh --buildx "${options[@]}" ;;
  *)
    printf 'Unknown production image: %s\n' "$service" >&2
    exit 2 ;;
esac
