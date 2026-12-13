#!/usr/bin/env bash
# Builds the bot computer from a staged context. The test build adds an echoing CLI entry.
# Usage: [BROWSER=chromium|chrome|brave] [INCLUDE_TEST_AGENT=1] bash apps/agent-computer/build-image.sh [--buildx <options>]
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$root"

NODE_IMAGE=${NODE_IMAGE:-node:24.18.1-bookworm-slim@sha256:235600a8101ab264e117b1768e925532262668dc9b581ef1dd7d96ced463b8e7}
BUILD_IMAGE=${BUILD_IMAGE:-node:24.18.1-bookworm@sha256:19cd848a0e073d34bd8cd5545a1b6b4d28489b3e3b607366621ced442bd5f6b4}
INCLUDE_TEST_AGENT=${INCLUDE_TEST_AGENT:-0}
BROWSER=${BROWSER:-chromium}
case "$BROWSER" in chromium|chrome|brave) ;; *) echo 'BROWSER must be chromium, chrome or brave' >&2; exit 1 ;; esac
for image in "$NODE_IMAGE" "$BUILD_IMAGE"; do
  [[ "$image" =~ @sha256:[a-f0-9]{64}$ ]] || { echo 'Node images must be pinned by digest' >&2; exit 1; }
done
[[ "$INCLUDE_TEST_AGENT" == 0 || "$INCLUDE_TEST_AGENT" == 1 ]] || { echo "INCLUDE_TEST_AGENT must be 0 or 1" >&2; exit 1; }
if [[ "$INCLUDE_TEST_AGENT" == 1 ]]; then default_tag=ownbot-agent-computer:6.1-test; else default_tag=ownbot-agent-computer:6.1; fi
if [[ "$BROWSER" != chromium ]]; then default_tag="$default_tag-$BROWSER"; fi
TAG=${TAG:-$default_tag}
context=$(mktemp -d apps/agent-computer/.context.XXXXXX)
trap 'rm -rf -- "$context"' EXIT
mkdir -p "$context/apps/agent-computer/guard" "$context/apps/agent-computer/src" "$context/apps/agent-computer/desktop" "$context/packages/contracts/src" "$context/node_modules"
mkdir -p "$context/apps/supervisor/scripts"
cp apps/supervisor/NOTICE "$context/apps/supervisor/"
cp apps/supervisor/scripts/LICENSE.rakazo "$context/apps/supervisor/scripts/"
cp apps/agent-computer/guard/ownbot_guard.c "$context/apps/agent-computer/guard/"
cp apps/agent-computer/package.json "$context/apps/agent-computer/"
find apps/agent-computer/src -maxdepth 1 -name '*.ts' ! -name '*.test.ts' -exec cp {} "$context/apps/agent-computer/src/" \;
cp apps/agent-computer/src/{terminal-pty,shell-job,workspace-archive}.py "$context/apps/agent-computer/src/"
find apps/agent-computer/desktop -maxdepth 1 -type f ! -name 'test_*' -exec cp {} "$context/apps/agent-computer/desktop/" \;
if [[ "$INCLUDE_TEST_AGENT" == 1 ]]; then
  printf '%s\n' '{"profiles":{"ownbot-test-agent":{"command":"/bin/cat"}}}' > "$context/apps/agent-computer/agent-catalog.json"
else
  cp apps/agent-computer/agent-catalog.json "$context/apps/agent-computer/"
fi
cp packages/contracts/src/{sandbox.ts,artifacts.ts,bot-messaging.ts,sandbox-desktop.ts,sandbox-desktop.node.ts,sandbox-screen.ts,sandbox-owner.ts,screen-relay.node.ts,tool-catalog.ts,skills.ts,builtin-catalog.ts,a2ui.ts,step-label.ts,policy.ts,api-keys.ts,teach-task.ts,skill-learning.ts,providers.ts,approvals.ts,boundaries.ts,composio.ts,mcp.ts,events.ts,secrets.ts,reasoning.ts,interrupts.ts,message-content.ts,confirm-card.ts} "$context/packages/contracts/src/"
cp packages/contracts/src/{provider-settings,schedules,run-status}.ts "$context/packages/contracts/src/"
cp -RL apps/agent-computer/node_modules/zod "$context/node_modules/zod"

options=(--file apps/agent-computer/Dockerfile --build-arg NODE_IMAGE="$NODE_IMAGE"
  --build-arg BUILD_IMAGE="$BUILD_IMAGE" --build-arg BROWSER="$BROWSER")
if [[ ${1:-} == --buildx ]]; then
  shift
  docker buildx build "${options[@]}" "$@" "$context"
else
  docker build "${options[@]}" -t "$TAG" "$context" >&2
  docker image inspect "$TAG" --format '{{.Id}}'
fi
