#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'Prior desktop package unavailable: %s\n' "$1" >&2
  exit 2
}

[[ $# == 2 ]] ||
  fail 'Usage: download-desktop-prior.sh <target> <output>'
target=$1
output=$2
repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
case "$output" in
  ''|/|.|..) fail "Unsafe prior output path: $output" ;;
esac

case "$target" in
  x86_64-unknown-linux-gnu)
    platform=linux
    arch=x64
    extension=AppImage
    ;;
  x86_64-pc-windows-msvc)
    platform=windows
    arch=x64
    extension=msi
    ;;
  aarch64-apple-darwin)
    platform=macos
    arch=arm64
    extension=dmg
    ;;
  *) fail "Unsupported desktop target: $target" ;;
esac

tag=$(
  gh release list \
    --limit 100 \
    --exclude-drafts \
    --exclude-pre-releases \
    --json tagName \
    --jq 'map(.tagName | select(startswith("desktop-v"))) | .[0]'
)
if [[ -z $tag || $tag == null ]]; then
  printf 'No published desktop release exists yet.\n'
  exit 3
fi

rm -rf -- "$output"
mkdir -p -- "$output"
download_patterns=(
  "--pattern"
  "*.$extension"
  "--pattern"
  "desktop-$platform-$arch-*"
)
if [[ $platform == linux ]]; then
  download_patterns+=("--pattern" "*.AppImage.asc")
  download_patterns+=(
    "--pattern"
    "desktop-release-signing-public-key.asc"
  )
fi
gh release download "$tag" \
  --clobber \
  --dir "$output" \
  "${download_patterns[@]}" >/dev/null

prefix="desktop-$platform-$arch"
for pair in \
  build-evidence.json \
  package.sha256 \
  resources.paths \
  resources.sha256 \
  runtime-manifest.json \
  release-signature.json \
  desktop-e2e-build-evidence.json
do
  source="$output/$prefix-$pair"
  [[ -f $source ]] || fail "release $tag is missing $prefix-$pair"
  mv -- "$source" "$output/$pair"
done

package_count=$(
  find "$output" -maxdepth 1 -type f -name "*.$extension" -print | wc -l
)
[[ $package_count == 1 ]] ||
  fail "release $tag contains $package_count .$extension packages"
package=$(
  find "$output" -maxdepth 1 -type f -name "*.$extension" -print -quit
)
node "$repo/scripts/desktop-release-evidence.mjs" verify \
  --target "$target" \
  --package "$package"
bash "$repo/scripts/verify-desktop-release.sh" "$target" "$package" \
  >/dev/null
tag_revision=$(
  gh api "repos/{owner}/{repo}/commits/$tag" --jq .sha
)
evidence_revision=$(
  node --input-type=module - "$output/release-signature.json" <<'NODE'
import { readFileSync } from 'node:fs';
process.stdout.write(JSON.parse(readFileSync(process.argv[2], 'utf8')).revision);
NODE
)
[[ $tag_revision == "$evidence_revision" ]] ||
  fail "Prior release $tag does not resolve to $evidence_revision"
node "$repo/scripts/desktop-smoke-evidence.mjs" verify-release \
  --target "$target" \
  --package "$package" \
  --evidence "$output/$prefix-desktop-smoke.json"
node "$repo/scripts/desktop-e2e-evidence.mjs" verify \
  --target "$target" \
  --revision "$tag_revision" \
  --evidence "$output/$prefix-desktop-e2e.json" \
  --build-evidence "$output/desktop-e2e-build-evidence.json"
printf '%s\n' "$package"
