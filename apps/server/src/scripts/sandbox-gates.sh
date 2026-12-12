#!/usr/bin/env bash
set -euo pipefail

# Runs the sandbox checks from any directory. Logs go to .agent-logs/sandbox/.
# Never reads .env. Usage: bash apps/server/src/scripts/sandbox-gates.sh <label> [web]
sandbox_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../../.." && pwd)
cd -- "$sandbox_root"
sandbox_label=${1:?Usage: bash apps/server/src/scripts/sandbox-gates.sh <label> [web]}
if [[ ! "$sandbox_label" =~ ^[a-z0-9-]{1,32}$ ]]; then
  echo "Invalid label" >&2
  exit 1
fi
mkdir -p .agent-logs/sandbox
unset OWNBOT_TEST_KEEP_DATABASES

run_gate() {
  local name=$1
  shift
  local output=".agent-logs/sandbox/${sandbox_label}-${name}.log"
  if "$@" > "$output" 2>&1; then
    echo "$sandbox_label $name: PASS"
    grep -E '^[[:space:]]+(Test Files|Tests )' "$output" || true
  else
    echo "$sandbox_label $name: FAIL ($output)" >&2
    tail -60 "$output" >&2
    return 1
  fi
}

run_gate typecheck pnpm typecheck
for sandbox_project in packages/*/tsconfig.json apps/server/tsconfig.json apps/web/tsconfig.json apps/worker/tsconfig.json apps/supervisor/tsconfig.json apps/agent-computer/tsconfig.json; do
  [[ -f "$sandbox_project" ]] || continue
  sandbox_name=${sandbox_project%/tsconfig.json}
  run_gate "unused-${sandbox_name//\//-}" pnpm exec tsc -p "$sandbox_project" --noEmit --noUnusedLocals --noUnusedParameters
done
run_gate test pnpm test --reporter=dot
run_gate postgres pnpm test:postgres --reporter=dot
run_gate scratch pnpm exec tsx packages/testkit/src/scripts/check-migration-scratch.ts
if [[ "${2:-}" == "web" ]]; then
  run_gate web pnpm --filter @ownbot/web build
fi
