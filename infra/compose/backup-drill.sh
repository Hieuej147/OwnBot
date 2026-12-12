#!/usr/bin/env bash
# Run a full recovery proof and dispose of its fresh project and volumes.
set -euo pipefail
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
exec python3 -B "$scripts/restore.py" --drill "$@"
