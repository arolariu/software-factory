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
scratch=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/desktop-prior-verify.XXXXXX")
mounted=false
cleanup() {
  local status=$?
  [[ $mounted != true ]] ||
    hdiutil detach "$scratch/mount" -force >/dev/null 2>&1 || true
  chmod -R u+w "$scratch" 2>/dev/null || true
  rm -rf -- "$scratch"
  exit "$status"
}
trap cleanup EXIT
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
  "${download_patterns[@]}"

prefix="desktop-$platform-$arch"
for pair in \
  build-evidence.json \
  package.sha256 \
  resources.paths \
  resources.sha256 \
  runtime-manifest.json \
  release-signature.json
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
case "$platform" in
  linux)
    [[ -n ${DESKTOP_RELEASE_GPG_FINGERPRINT:-} ]] ||
      fail 'DESKTOP_RELEASE_GPG_FINGERPRINT is not configured'
    mkdir -m 700 -- "$scratch/gnupg"
    GNUPGHOME="$scratch/gnupg" gpg --batch \
      --import "$output/desktop-release-signing-public-key.asc" \
      >/dev/null 2>&1
    fingerprint=$(
      GNUPGHOME="$scratch/gnupg" \
        gpg --batch --with-colons --list-keys |
        awk -F: '$1 == "fpr" { print $10; exit }'
    )
    [[ $fingerprint == "$DESKTOP_RELEASE_GPG_FINGERPRINT" ]] ||
      fail "Release GPG fingerprint $fingerprint is not pinned"
    GNUPGHOME="$scratch/gnupg" gpg --batch --verify \
      "$package.asc" "$package" >/dev/null 2>&1 ||
      fail 'Prior Linux package GPG signature is invalid'
    ;;
  windows)
    signtool=
    if command -v signtool.exe >/dev/null 2>&1; then
      signtool=$(command -v signtool.exe)
    else
      windows_kits=$(
        cygpath -u "$(printenv 'ProgramFiles(x86)')/Windows Kits/10/bin"
      )
      signtool=$(
        find "$windows_kits" -type f -path '*/x64/signtool.exe' -print |
          sort | tail -n 1
      )
    fi
    [[ -n $signtool && -x $signtool ]] ||
      fail 'Windows SDK signtool.exe is unavailable'
    "$signtool" verify /pa /v "$(cygpath -w "$package")" \
      >/dev/null 2>&1 ||
      fail 'Prior Windows package Authenticode signature is invalid'
    ;;
  macos)
    xcrun stapler validate "$package" >/dev/null
    spctl --assess --type open --context context:primary-signature \
      "$package" >/dev/null
    mkdir -p -- "$scratch/mount"
    hdiutil attach "$package" \
      -nobrowse \
      -readonly \
      -mountpoint "$scratch/mount" >/dev/null
    mounted=true
    app_bundle=$(
      find "$scratch/mount" \
        -maxdepth 2 \
        -type d \
        -name '*.app' \
        -print -quit
    )
    [[ -n $app_bundle ]] ||
      fail 'Prior DMG does not contain an application'
    codesign --verify --deep --strict "$app_bundle" >/dev/null
    hdiutil detach "$scratch/mount" -force >/dev/null
    mounted=false
    ;;
esac
printf '%s\n' "$package"
