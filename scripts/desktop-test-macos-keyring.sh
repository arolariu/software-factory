#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

[[ $(uname -s) == Darwin ]] ||
  { echo 'macOS Keychain test requires Darwin' >&2; exit 1; }

repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
scratch=$(mktemp -d "${RUNNER_TEMP:-$TMPDIR}/desktop-keyring-test.XXXXXX")
keychain="$scratch/factory-keyring-test.keychain-db"
password=$(openssl rand -hex 32)
original_default=
original_keychains=()
while IFS= read -r entry; do
  [[ -z $entry ]] || original_keychains+=("$entry")
done < <(
  security list-keychains -d user 2>/dev/null |
    sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//'
)
original_default=$(
  security default-keychain -d user 2>/dev/null |
    sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//'
)

cleanup() {
  local status=$?
  if ((${#original_keychains[@]})); then
    security list-keychains -d user -s "${original_keychains[@]}" \
      >/dev/null 2>&1 || true
  fi
  [[ -z $original_default ]] ||
    security default-keychain -d user -s "$original_default" \
      >/dev/null 2>&1 || true
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  chmod -R u+w "$scratch" 2>/dev/null || true
  rm -rf -- "$scratch"
  exit "$status"
}
trap cleanup EXIT

security create-keychain -p "$password" "$keychain" >/dev/null
security set-keychain-settings -lut 7200 "$keychain" >/dev/null
security unlock-keychain -p "$password" "$keychain" >/dev/null
security list-keychains -d user -s "$keychain" >/dev/null
security default-keychain -d user -s "$keychain" >/dev/null

cd "$repo"
if (($#)); then
  "$@"
else
  cargo test \
    --locked \
    --manifest-path src-tauri/Cargo.toml \
    -p factory-desktop-vault-key \
    native_keyring_creates_reloads_and_cleans_up \
    -- \
    --ignored \
    --nocapture
fi
