#!/usr/bin/env bash
# Sets the product's version in every file that names it, so a release starts from one number.
# Usage: bash scripts/set-version.sh <x.y.z> [root]
# The root defaults to the Git top level. Nothing is changed unless the version is valid and every file is there.
set -euo pipefail

version=${1:-}
if [[ ! $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo "Version must be three numbers like 0.4.0, without a leading v or a suffix (got '$version')." >&2
  exit 1
fi
root=${2:-$(git rev-parse --show-toplevel)}

crates=(app protocol supervisor vault-key)
files=(package.json package-lock.json src-tauri/app/tauri.conf.json src-tauri/Cargo.lock)
for crate in "${crates[@]}"; do files+=("src-tauri/$crate/Cargo.toml"); done
for file in "${files[@]}"; do
  [[ -f $root/$file ]] || { echo "Cannot set the version: $file is missing from $root." >&2; exit 1; }
done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Each rewrite changes lines in place, so line endings and the rest of the file stay as they are.
# The first "version" at the top level, and the first one under the root package in the lock file.
awk -v v="$version" '!done && /^  "version": "/ { sub(/"version": "[^"]*"/, "\"version\": \"" v "\""); done = 1 } { print }' \
  "$root/package.json" > "$work/package.json"
awk -v v="$version" '
  !top && /^  "version": "/ { sub(/"version": "[^"]*"/, "\"version\": \"" v "\""); top = 1 }
  /^    "": \{/ { inRoot = 1 }
  inRoot && !pkg && /^      "version": "/ { sub(/"version": "[^"]*"/, "\"version\": \"" v "\""); pkg = 1 }
  { print }' "$root/package-lock.json" > "$work/package-lock.json"
awk -v v="$version" '!done && /^  "version": "/ { sub(/"version": "[^"]*"/, "\"version\": \"" v "\""); done = 1 } { print }' \
  "$root/src-tauri/app/tauri.conf.json" > "$work/tauri.conf.json"
for crate in "${crates[@]}"; do
  awk -v v="$version" '!done && /^version = "/ { sub(/"[^"]*"/, "\"" v "\""); done = 1 } { print }' \
    "$root/src-tauri/$crate/Cargo.toml" > "$work/Cargo-$crate.toml"
done
awk -v v="$version" '
  /^name = "factory-desktop-(app|protocol|supervisor|vault-key)"/ { ours = 1; print; next }
  ours && /^version = "/ { sub(/"[^"]*"/, "\"" v "\""); ours = 0 }
  { print }' "$root/src-tauri/Cargo.lock" > "$work/Cargo.lock"

# Write through the existing files so permissions stay.
cat "$work/package.json" > "$root/package.json"
cat "$work/package-lock.json" > "$root/package-lock.json"
cat "$work/tauri.conf.json" > "$root/src-tauri/app/tauri.conf.json"
for crate in "${crates[@]}"; do cat "$work/Cargo-$crate.toml" > "$root/src-tauri/$crate/Cargo.toml"; done
cat "$work/Cargo.lock" > "$root/src-tauri/Cargo.lock"
echo "Set the version to $version in ${#files[@]} files."
