#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$root/scripts/run-ts-entry.mjs" "server/slices/runs/proofs/prove-team-runs" "$@"
