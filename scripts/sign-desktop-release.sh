#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'Desktop release signing failed: %s\n' "$1" >&2
  exit 1
}

[[ $# == 2 ]] ||
  fail 'Usage: sign-desktop-release.sh <target> <package>'

target=$1
package=$2
repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
package=$(cd -- "$(dirname -- "$package")" && pwd -P)/$(basename -- "$package")
[[ -f $package ]] || fail "Package does not exist: $package"
scratch=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/desktop-release-sign.XXXXXX")
mounted=false
keychain=
original_keychains=()
original_default=
stage_fingerprint=

cleanup() {
  local status=$?
  trap - EXIT
  [[ $mounted != true ]] ||
    hdiutil detach "$scratch/mount" -force >/dev/null 2>&1 || true
  if [[ -n $keychain ]]; then
    if ((${#original_keychains[@]})); then
      security list-keychains -d user -s "${original_keychains[@]}" \
        >/dev/null 2>&1 || true
    fi
    [[ -z $original_default ]] ||
      security default-keychain -d user -s "$original_default" \
        >/dev/null 2>&1 || true
    security delete-keychain "$keychain" >/dev/null 2>&1 || true
  fi
  chmod -R u+w "$scratch" 2>/dev/null || true
  rm -rf -- "$scratch"
  exit "$status"
}
trap cleanup EXIT

require_secret() {
  local name=$1
  [[ -n ${!name:-} ]] || fail "Required signing secret $name is unavailable"
}

decode_secret() {
  local name=$1 output=$2
  node --input-type=module - "$name" "$output" <<'NODE'
import { writeFileSync } from 'node:fs';
const [name, output] = process.argv.slice(2);
const value = process.env[name];
if (!value) throw new Error(`Missing ${name}`);
writeFileSync(output, Buffer.from(value, 'base64'));
NODE
  chmod 600 "$output"
}

case "$target" in
  x86_64-unknown-linux-gnu)
    [[ $package == *.AppImage ]] || fail 'Linux signing expects an AppImage'
    require_secret DESKTOP_RELEASE_GPG_PRIVATE_KEY
    require_secret DESKTOP_RELEASE_GPG_PASSPHRASE
    require_secret DESKTOP_RELEASE_GPG_FINGERPRINT
    export GNUPGHOME="$scratch/gnupg"
    mkdir -m 700 -- "$GNUPGHOME"
    node --input-type=module - "$GNUPGHOME/private.asc" <<'NODE' >/dev/null
import { writeFileSync } from 'node:fs';
const value = process.env.DESKTOP_RELEASE_GPG_PRIVATE_KEY;
if (!value) throw new Error('Missing private key');
writeFileSync(process.argv[2], value);
NODE
    chmod 600 "$GNUPGHOME/private.asc"
    gpg --batch --import "$GNUPGHOME/private.asc" >/dev/null 2>&1
    fingerprint=$(
      gpg --batch --with-colons --list-secret-keys |
        awk -F: '
          $1 == "sec" { primary = 1; next }
          primary && $1 == "fpr" { print $10; primary = 0 }
        '
    )
    [[ -n $fingerprint ]] || fail 'Imported GPG key has no fingerprint'
    [[ $(printf '%s\n' "$fingerprint" | awk 'NF { count++ } END { print count + 0 }') == 1 ]] ||
      fail 'Imported release private key contains multiple primary keys'
    [[ $fingerprint == "$DESKTOP_RELEASE_GPG_FINGERPRINT" ]] ||
      fail 'Imported release GPG key is not the pinned fingerprint'
    gpg --batch --yes --pinentry-mode loopback \
      --passphrase-fd 3 --local-user "$fingerprint" \
      --armor --detach-sign --output "$package.asc" "$package" \
      3< <(node -e 'process.stdout.write(process.env.DESKTOP_RELEASE_GPG_PASSPHRASE ?? "")')
    gpg --batch --armor --export "$fingerprint" \
      > "$(dirname -- "$package")/desktop-release-signing-public-key.asc"
    gpg --batch --verify "$package.asc" "$package" >/dev/null 2>&1
    method=gpg
    ;;
  x86_64-pc-windows-msvc)
    [[ $package == *.msi ]] || fail 'Windows signing expects an MSI'
    require_secret DESKTOP_RELEASE_WINDOWS_PFX_BASE64
    require_secret DESKTOP_RELEASE_WINDOWS_PFX_PASSWORD
    require_secret DESKTOP_RELEASE_WINDOWS_CERTIFICATE_THUMBPRINT
    decode_secret DESKTOP_RELEASE_WINDOWS_PFX_BASE64 "$scratch/release.pfx"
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
    "$signtool" sign \
      /fd SHA256 \
      /td SHA256 \
      /tr http://timestamp.digicert.com \
      /f "$(cygpath -w "$scratch/release.pfx")" \
      /p "$DESKTOP_RELEASE_WINDOWS_PFX_PASSWORD" \
      "$(cygpath -w "$package")" >/dev/null
    "$signtool" verify /pa /v "$(cygpath -w "$package")" >/dev/null
    method=authenticode
    ;;
  aarch64-apple-darwin)
    [[ $package == *.dmg ]] || fail 'macOS signing expects a DMG'
    require_secret DESKTOP_RELEASE_APPLE_P12_BASE64
    require_secret DESKTOP_RELEASE_APPLE_P12_PASSWORD
    require_secret DESKTOP_RELEASE_APPLE_SIGNING_IDENTITY
    require_secret DESKTOP_RELEASE_APPLE_NOTARY_KEY_BASE64
    require_secret DESKTOP_RELEASE_APPLE_NOTARY_KEY_ID
    require_secret DESKTOP_RELEASE_APPLE_NOTARY_ISSUER
    require_secret DESKTOP_RELEASE_APPLE_TEAM_ID
    decode_secret DESKTOP_RELEASE_APPLE_P12_BASE64 "$scratch/release.p12"
    decode_secret DESKTOP_RELEASE_APPLE_NOTARY_KEY_BASE64 "$scratch/notary.p8"
    keychain="$scratch/release-signing.keychain-db"
    keychain_password=$(openssl rand -hex 32)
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
    security create-keychain -p "$keychain_password" "$keychain" >/dev/null
    security set-keychain-settings -lut 21600 "$keychain" >/dev/null
    security unlock-keychain -p "$keychain_password" "$keychain" >/dev/null
    security list-keychains -d user -s "$keychain" >/dev/null
    security default-keychain -d user -s "$keychain" >/dev/null
    security import "$scratch/release.p12" \
      -k "$keychain" \
      -P "$DESKTOP_RELEASE_APPLE_P12_PASSWORD" \
      -T /usr/bin/codesign \
      -T /usr/bin/security >/dev/null
    security set-key-partition-list \
      -S apple-tool:,apple: \
      -s \
      -k "$keychain_password" \
      "$keychain" >/dev/null
    mkdir -p -- "$scratch/mount" "$scratch/signed-root"
    hdiutil attach "$package" -nobrowse -readonly -mountpoint "$scratch/mount" \
      >/dev/null
    mounted=true
    app_bundle=$(find "$scratch/mount" -maxdepth 2 -type d -name '*.app' -print -quit)
    [[ -n $app_bundle ]] || fail 'Mounted DMG does not contain an application'
    ditto "$app_bundle" "$scratch/signed-root/Software Factory.app"
    chmod -R u+w "$scratch/signed-root/Software Factory.app"
    ln -s /Applications "$scratch/signed-root/Applications"
    codesign \
      --force \
      --deep \
      --options runtime \
      --timestamp \
      --sign "$DESKTOP_RELEASE_APPLE_SIGNING_IDENTITY" \
      "$scratch/signed-root/Software Factory.app" >/dev/null
    cat > "$scratch/node.entitlements" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
</dict>
</plist>
PLIST
    /usr/bin/plutil -lint "$scratch/node.entitlements" >/dev/null
    runtime="$scratch/signed-root/Software Factory.app/Contents/Resources/runtime"
    codesign \
      --force \
      --options runtime \
      --entitlements "$scratch/node.entitlements" \
      --timestamp \
      --sign "$DESKTOP_RELEASE_APPLE_SIGNING_IDENTITY" \
      "$runtime/bin/node" >/dev/null
    build_values=$(
      node --input-type=module - \
        "$(dirname -- "$package")/build-evidence.json" <<'NODE'
import { readFileSync } from 'node:fs';
const evidence = JSON.parse(readFileSync(process.argv[2], 'utf8'));
process.stdout.write(`${evidence.revision}|${evidence.builtAt}`);
NODE
    )
    IFS='|' read -r revision built_at <<< "$build_values"
    rm -- \
      "$runtime/resources.paths" \
      "$runtime/resources.sha256" \
      "$runtime/runtime-manifest.json"
    node "$repo/scripts/desktop-resource-manifest.mjs" create \
      --root "$runtime" \
      --target "$target" \
      --revision "$revision" \
      --built-at "$built_at" \
      --lock "$repo/package-lock.json" \
      --targets "$repo/scripts/desktop-targets.json"
    stage_fingerprint=$(
      node "$repo/scripts/desktop-resource-manifest.mjs" stage-fingerprint \
        --root "$runtime"
    )
    cp -- "$runtime/resources.paths" "$(dirname -- "$package")/resources.paths"
    cp -- "$runtime/resources.sha256" "$(dirname -- "$package")/resources.sha256"
    cp -- \
      "$runtime/runtime-manifest.json" \
      "$(dirname -- "$package")/runtime-manifest.json"
    codesign \
      --force \
      --options runtime \
      --timestamp \
      --sign "$DESKTOP_RELEASE_APPLE_SIGNING_IDENTITY" \
      "$scratch/signed-root/Software Factory.app" >/dev/null
    codesign \
      --verify \
      --deep \
      --strict \
      "$scratch/signed-root/Software Factory.app" >/dev/null
    node_entitlements=$(
      codesign \
        -d \
        --entitlements :- \
        "$runtime/bin/node" 2>/dev/null
    )
    for entitlement in \
      com.apple.security.cs.allow-jit \
      com.apple.security.cs.allow-unsigned-executable-memory
    do
      printf '%s' "$node_entitlements" |
        grep -A1 "$entitlement" |
        grep -q '<true/>' ||
        fail "Signed Node executable is missing $entitlement"
    done
    hdiutil detach "$scratch/mount" -force >/dev/null
    mounted=false
    signed_package="$scratch/$(basename -- "$package")"
    hdiutil create \
      -volname 'Software Factory' \
      -srcfolder "$scratch/signed-root" \
      -ov \
      -format UDZO \
      "$signed_package" >/dev/null
    codesign \
      --force \
      --timestamp \
      --sign "$DESKTOP_RELEASE_APPLE_SIGNING_IDENTITY" \
      "$signed_package" >/dev/null
    xcrun notarytool submit \
      "$signed_package" \
      --key "$scratch/notary.p8" \
      --key-id "$DESKTOP_RELEASE_APPLE_NOTARY_KEY_ID" \
      --issuer "$DESKTOP_RELEASE_APPLE_NOTARY_ISSUER" \
      --wait \
      --output-format json \
      > "$scratch/notarization.json"
    node --input-type=module - "$scratch/notarization.json" <<'NODE'
import { readFileSync } from 'node:fs';
const result = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (result.status !== 'Accepted') {
  throw new Error(`Apple notarization returned ${result.status ?? 'no status'}`);
}
NODE
    xcrun stapler staple "$signed_package" >/dev/null
    xcrun stapler validate "$signed_package" >/dev/null
    spctl --assess --type open --context context:primary-signature \
      "$signed_package" >/dev/null
    rm -- "$package"
    mv -- "$signed_package" "$package"
    method=apple-notarized
    ;;
  *) fail "Unsupported desktop release target: $target" ;;
esac

release_evidence_args=(
  refresh \
  --target "$target" \
  --package "$package" \
  --method "$method"
)
if [[ -n $stage_fingerprint ]]; then
  release_evidence_args+=(--stage-fingerprint "$stage_fingerprint")
fi
node "$repo/scripts/desktop-release-evidence.mjs" "${release_evidence_args[@]}"
bash "$repo/scripts/verify-desktop-release.sh" "$target" "$package"
unset \
  DESKTOP_RELEASE_GPG_PRIVATE_KEY \
  DESKTOP_RELEASE_GPG_PASSPHRASE \
  DESKTOP_RELEASE_GPG_FINGERPRINT \
  DESKTOP_RELEASE_WINDOWS_PFX_BASE64 \
  DESKTOP_RELEASE_WINDOWS_PFX_PASSWORD \
  DESKTOP_RELEASE_APPLE_P12_BASE64 \
  DESKTOP_RELEASE_APPLE_P12_PASSWORD \
  DESKTOP_RELEASE_APPLE_NOTARY_KEY_BASE64 \
  DESKTOP_RELEASE_APPLE_NOTARY_KEY_ID \
  DESKTOP_RELEASE_APPLE_NOTARY_ISSUER \
  DESKTOP_RELEASE_APPLE_TEAM_ID \
  DESKTOP_RELEASE_WINDOWS_CERTIFICATE_THUMBPRINT 2>/dev/null || true
printf 'Signed and verified desktop release package %s.\n' \
  "$(basename -- "$package")"
