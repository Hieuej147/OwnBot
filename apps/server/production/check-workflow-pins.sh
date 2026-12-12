#!/usr/bin/env bash
set -euo pipefail

if (($# == 0)); then
  printf 'Usage: check-workflow-pins.sh <workflow.yml> ...\n' >&2
  exit 2
fi

uses='^[[:space:]]*(-[[:space:]]+)?uses:[[:space:]]*(.*)$'
pinned='^[^[:space:]@]+@[0-9a-f]{40}[[:space:]]+#[[:space:]]+v[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?[[:space:]]*$'
failed=0
for workflow in "$@"; do
  line_number=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line_number=$((line_number + 1))
    [[ "$line" =~ $uses ]] || continue
    reference=${BASH_REMATCH[2]}
    if [[ "$reference" != ./* && ! "$reference" =~ $pinned ]]; then
      printf '%s:%s: External action must use a full commit SHA and a version comment.\n' "$workflow" "$line_number" >&2
      failed=1
    fi
  done < "$workflow"
done
exit "$failed"
