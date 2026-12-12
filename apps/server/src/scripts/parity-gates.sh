#!/usr/bin/env bash
set -euo pipefail

# Run from any directory. Logs stay inside the workspace and never read .env.
parity_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../../.." && pwd)
cd -- "$parity_root"
parity_step=${1:?Usage: bash apps/server/src/scripts/parity-gates.sh <label> [web]. Use S followed by a digit from 0 through 6.}
if [[ ! "$parity_step" =~ ^S[0-6]$ ]]; then
  echo "Invalid check label. Use S followed by a digit from 0 through 6." >&2
  exit 1
fi
mkdir -p .agent-logs/parity
unset OWNBOT_TEST_KEEP_DATABASES

run_gate() {
  local name=$1
  shift
  local output=".agent-logs/parity/parity-${parity_step}-${name}.log"
  if "$@" > "$output" 2>&1; then
    echo "$parity_step $name: PASS"
    rg '^[[:space:]]+(Test Files|Tests |Duration)' "$output" || true
  else
    echo "$parity_step $name: FAIL ($output)" >&2
    tail -100 "$output" >&2
    return 1
  fi
}

run_gate typecheck pnpm typecheck
for parity_project in packages/*/tsconfig.json apps/server/tsconfig.json apps/web/tsconfig.json apps/worker/tsconfig.json; do
  [[ -f "$parity_project" ]] || continue
  parity_name=${parity_project%/tsconfig.json}
  run_gate "unused-${parity_name//\//-}" pnpm exec tsc -p "$parity_project" --noUnusedLocals --noUnusedParameters
done
run_gate test pnpm test --reporter=dot
run_gate postgres pnpm test:postgres --reporter=dot
run_gate scratch pnpm exec tsx packages/testkit/src/scripts/check-migration-scratch.ts
if [[ "${2:-}" == "web" ]]; then
  run_gate web pnpm --filter @ownbot/web build
fi
