#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
target=${1:-}
bash "$repo/scripts/package-desktop-sidecar.sh" --stage ${target:+"$target"}

cd "$repo"
export FACTORY_TEST_DESKTOP_STAGE="$repo/src-tauri/target/desktop-resources"
cmd=(
  cargo +1.95.0 test
  --locked
  --manifest-path src-tauri/Cargo.toml
  -p factory-desktop-supervisor
  --
  --ignored
)
if [[ $(uname -s) == Darwin ]]; then
  bash "$repo/scripts/desktop-test-macos-keyring.sh" "${cmd[@]}"
else
  "${cmd[@]}"
fi
