#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
target=${1:-}
bash "$repo/scripts/package-desktop-sidecar.sh" --stage ${target:+"$target"}

cd "$repo"
FACTORY_TEST_DESKTOP_STAGE="$repo/src-tauri/target/desktop-resources" \
  cargo +1.95.0 test \
    --locked \
    --manifest-path src-tauri/Cargo.toml \
    -p factory-desktop-supervisor \
    -- \
    --ignored
