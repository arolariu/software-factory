#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ ! -f "$root/dist/web/index.html" || ! -f "$root/dist/build.json" ]]; then
  (cd -- "$root" && npm run build)
fi
exec node "$root/scripts/run-ts-entry.mjs" "server/slices/tasks/trials/copilot-portal-trial" "$@"
