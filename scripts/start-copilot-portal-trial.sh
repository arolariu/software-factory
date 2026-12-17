#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$root/dist/server/slices/tasks/trials/copilot-portal-trial.js" "$@"
