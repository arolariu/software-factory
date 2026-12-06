#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'Desktop package smoke failed: %s\n' "$1" >&2
  exit 1
}

repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
cd "$repo"

if [[ ${1:-} == --static-check ]]; then
  [[ $# == 1 ]] || fail 'Usage: desktop-package-smoke.sh --static-check'
  for platform in linux windows macos; do
    bash "scripts/desktop-smoke-$platform.sh" --static-check
  done
  printf 'Desktop package smoke static contracts passed (native execution is CI-only).\n'
  exit 0
fi

[[ $# == 2 || $# == 3 ]] ||
  fail 'Usage: desktop-package-smoke.sh <target> <package> [prior-package]'

target=$1
package=$2
prior=${3:-}
[[ -f $package ]] || fail "Package does not exist: $package"
[[ -z $prior || -f $prior ]] || fail "Prior package does not exist: $prior"

package=$(cd -- "$(dirname -- "$package")" && pwd -P)/$(basename -- "$package")
if [[ -n $prior ]]; then
  prior=$(cd -- "$(dirname -- "$prior")" && pwd -P)/$(basename -- "$prior")
fi

case "$target" in
  x86_64-unknown-linux-gnu) platform=linux; extension=AppImage ;;
  x86_64-pc-windows-msvc) platform=windows; extension=msi ;;
  aarch64-apple-darwin) platform=macos; extension=dmg ;;
  *) fail "Unsupported desktop target: $target" ;;
esac
[[ $package == *."$extension" ]] ||
  fail "Expected a .$extension package for $target"
[[ -z $prior || $prior == *."$extension" ]] ||
  fail "Expected the prior package to be .$extension"

evidence=${FACTORY_DESKTOP_SMOKE_EVIDENCE:-"$repo/desktop-smoke-$target.json"}
mkdir -p -- "$(dirname -- "$evidence")"
evidence_tool="$repo/scripts/desktop-smoke-evidence.mjs"
provenance_args=(
  --target "$target"
  --package "$package"
)
if [[ -n $prior ]]; then
  provenance_args+=(--prior "$prior")
fi
node "$evidence_tool" preflight "${provenance_args[@]}" ||
  fail 'Package provenance is invalid'
bash "scripts/desktop-smoke-$platform.sh" \
  "$target" "$package" "$prior" "$evidence"
[[ -s $evidence ]] || fail 'Native smoke did not create machine-readable evidence'
node "$evidence_tool" verify \
  "${provenance_args[@]}" \
  --evidence "$evidence" ||
  fail 'Native smoke evidence is invalid'
printf 'Desktop package smoke passed for %s; evidence: %s\n' \
  "$target" "$evidence"
