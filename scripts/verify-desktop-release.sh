#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'Desktop release verification failed: %s\n' "$1" >&2
  exit 1
}

[[ $# == 2 ]] ||
  fail 'Usage: verify-desktop-release.sh <target> <package>'
target=$1
package=$2
package=$(cd -- "$(dirname -- "$package")" && pwd -P)/$(basename -- "$package")
[[ -f $package ]] || fail "Package does not exist: $package"
scratch=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/desktop-release-verify.XXXXXX")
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

case "$target" in
  x86_64-unknown-linux-gnu)
    [[ $package == *.AppImage ]] || fail 'Linux verification expects an AppImage'
    [[ -n ${DESKTOP_RELEASE_GPG_FINGERPRINT:-} ]] ||
      fail 'DESKTOP_RELEASE_GPG_FINGERPRINT is not configured'
    public_key=$(dirname -- "$package")/desktop-release-signing-public-key.asc
    [[ -f $public_key && -f $package.asc ]] ||
      fail 'Linux release is missing its detached signature or public key'
    GNUPGHOME="$scratch/gnupg"
    export GNUPGHOME
    mkdir -m 700 -- "$GNUPGHOME"
    gpg --batch --import "$public_key" >/dev/null 2>&1
    fingerprints=$(
      gpg --batch --with-colons --list-keys |
        awk -F: '
          $1 == "pub" { primary = 1; next }
          primary && $1 == "fpr" { print $10; primary = 0 }
        '
    )
    [[ $(printf '%s\n' "$fingerprints" | awk 'NF { count++ } END { print count + 0 }') == 1 ]] ||
      fail 'Release public key contains an unexpected primary key'
    [[ $fingerprints == "$DESKTOP_RELEASE_GPG_FINGERPRINT" ]] ||
      fail 'Release GPG fingerprint is not pinned'
    gpg --batch --verify "$package.asc" "$package" >/dev/null 2>&1 ||
      fail 'Linux AppImage GPG signature is invalid'
    ;;
  x86_64-pc-windows-msvc)
    [[ $package == *.msi ]] || fail 'Windows verification expects an MSI'
    [[ -n ${DESKTOP_RELEASE_WINDOWS_CERTIFICATE_THUMBPRINT:-} ]] ||
      fail 'DESKTOP_RELEASE_WINDOWS_CERTIFICATE_THUMBPRINT is not configured'
    DESKTOP_RELEASE_PACKAGE=$(cygpath -w "$package") \
      powershell.exe -NoProfile -NonInteractive -Command '
        $signature = Get-AuthenticodeSignature $env:DESKTOP_RELEASE_PACKAGE
        if ($signature.Status -ne "Valid") {
          throw "Package Authenticode status is $($signature.Status)"
        }
        $thumbprint = $signature.SignerCertificate.Thumbprint
        if ($thumbprint -ne $env:DESKTOP_RELEASE_WINDOWS_CERTIFICATE_THUMBPRINT) {
          throw "Package signer certificate is not pinned"
        }
      ' >/dev/null
    ;;
  aarch64-apple-darwin)
    [[ $package == *.dmg ]] || fail 'macOS verification expects a DMG'
    [[ -n ${DESKTOP_RELEASE_APPLE_TEAM_ID:-} ]] ||
      fail 'DESKTOP_RELEASE_APPLE_TEAM_ID is not configured'
    codesign --verify --deep --strict "$package" >/dev/null
    package_team_id=$(
      codesign -dv --verbose=4 "$package" 2>&1 |
        sed -n 's/^TeamIdentifier=//p' |
        tail -n 1
    )
    [[ $package_team_id == "$DESKTOP_RELEASE_APPLE_TEAM_ID" ]] ||
      fail 'Release DMG Team Identifier is not pinned'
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
      find "$scratch/mount" -maxdepth 2 -type d -name '*.app' -print -quit
    )
    [[ -n $app_bundle ]] || fail 'Release DMG does not contain an application'
    codesign --verify --deep --strict "$app_bundle" >/dev/null
    team_id=$(
      codesign -dv --verbose=4 "$app_bundle" 2>&1 |
        sed -n 's/^TeamIdentifier=//p' |
        tail -n 1
    )
    [[ $team_id == "$DESKTOP_RELEASE_APPLE_TEAM_ID" ]] ||
      fail 'Release application Team Identifier is not pinned'
    hdiutil detach "$scratch/mount" -force >/dev/null
    mounted=false
    ;;
  *) fail "Unsupported desktop release target: $target" ;;
esac

printf 'Verified signed desktop release package %s.\n' \
  "$(basename -- "$package")"
