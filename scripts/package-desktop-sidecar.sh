#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'Desktop packaging failed: %s\n' "$1" >&2
  exit 1
}

repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
fetch_model=0
if [[ ${1:-} == --fetch-model ]]; then fetch_model=1; shift; fi
mode=package
case ${1:-} in
  --dev) mode=dev; shift ;;
  --stage) mode=stage; shift ;;
esac

native_target() {
  case "$(uname -s):$(uname -m)" in
    Linux:x86_64) printf '%s' x86_64-unknown-linux-gnu ;;
    MINGW*:x86_64 | MSYS*:x86_64) printf '%s' x86_64-pc-windows-msvc ;;
    Darwin:arm64) printf '%s' aarch64-apple-darwin ;;
    *) fail 'This host is not one of the supported desktop build targets' ;;
  esac
}

if [[ $mode == package ]]; then
  case $# in
    0)
      target=$(native_target)
      output="$repo/src-tauri/target/desktop-package"
      ;;
    2)
      target=$1
      output=$2
      ;;
    *)
      fail 'Usage: package-desktop-sidecar.sh [--fetch-model] [--stage|--dev] [target] | <target> <output>'
      ;;
  esac
else
  [[ $# -le 1 ]] ||
    fail 'Usage: package-desktop-sidecar.sh [--fetch-model] [--stage|--dev] [target]'
  target=${1:-$(native_target)}
  output=
fi

# FACTORY_SIGN_UPDATE=1 also makes what the updater installs, signed with the release's key. Only the
# step that signs gets the key: not npm, the Rust build scripts, the build or the tools that the
# bundler downloads. On Linux and Windows that's `tauri signer sign`, after the bundle. macOS can't
# bundle without sealing the app, so there the bundling step signs, and it runs only Tauri's bundler
# and the system's tools.
sign_update=0
sign_env=()
if [[ $mode == package && ${FACTORY_SIGN_UPDATE:-} == 1 ]]; then
  [[ -n ${TAURI_SIGNING_PRIVATE_KEY:-} ]] ||
    fail 'FACTORY_SIGN_UPDATE=1 needs TAURI_SIGNING_PRIVATE_KEY, the updater signing key'
  sign_update=1
  sign_env=("TAURI_SIGNING_PRIVATE_KEY=$TAURI_SIGNING_PRIVATE_KEY")
  [[ -z ${TAURI_SIGNING_PRIVATE_KEY_PASSWORD+set} ]] ||
    sign_env+=("TAURI_SIGNING_PRIVATE_KEY_PASSWORD=$TAURI_SIGNING_PRIVATE_KEY_PASSWORD")
  unset TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD
fi
# FACTORY_UPDATE_PROOF=1 makes a test build for the release workflow's update proof. It looks for its
# update at a loopback address and can start the update by itself, so it is never a release package.
proof_update=0
if [[ $mode == package && ${FACTORY_UPDATE_PROOF:-} == 1 ]]; then
  [[ $sign_update == 0 ]] ||
    fail 'FACTORY_UPDATE_PROOF=1 makes a test build, which no release package may be'
  proof_update=1
fi

selected=$(
  node - "$repo/scripts/desktop-targets.json" "$target" <<'NODE'
const { readFileSync } = require('node:fs');
const [manifestPath, requested] = process.argv.slice(2);
const rows = JSON.parse(readFileSync(manifestPath, 'utf8'));
const row = rows.find((candidate) => candidate.target === requested);
if (!row) {
  console.error(`Unknown desktop target: ${requested}`);
  process.exit(1);
}
for (const field of [
  'archive', 'sha256', 'nodeExecutable', 'sqlitePrebuild',
  'copilotPackage', 'bundle',
]) {
  process.stdout.write(`${row[field]}${field === 'bundle' ? '' : '|'}`);
}
NODE
) || fail "Unknown desktop target $target"
IFS='|' read -r archive archive_sha256 node_executable sqlite_prebuild \
  copilot_package bundle <<< "$selected"

case "$target" in
  x86_64-unknown-linux-gnu)
    expected_host=Linux
    expected_arch=x86_64
    node_platform=linux
    node_arch=x64
    platform=linux
    extension=AppImage
    koffi_abi=linux_x64
    ;;
  x86_64-pc-windows-msvc)
    expected_host=Windows
    expected_arch=x86_64
    node_platform=win32
    node_arch=x64
    platform=windows
    extension=exe
    koffi_abi=win32_x64
    ;;
  aarch64-apple-darwin)
    expected_host=Darwin
    expected_arch=arm64
    node_platform=darwin
    node_arch=arm64
    platform=macos
    extension=dmg
    koffi_abi=darwin_arm64
    ;;
  *) fail "Unsupported desktop target $target" ;;
esac
koffi_package="@koromix/koffi-$node_platform-$node_arch"
sharp_package="@img/sharp-$node_platform-$node_arch"
sharp_libvips_package=
if [[ $node_platform != win32 ]]; then
  sharp_libvips_package="@img/sharp-libvips-$node_platform-$node_arch"
fi

host=$(uname -s)
arch=$(uname -m)
if [[ $expected_host == Windows && $host != MINGW* && $host != MSYS* ]] ||
  [[ $expected_host != Windows && $host != "$expected_host" ]] ||
  [[ $arch != "$expected_arch" ]]; then
  fail "Target $target must be built on its matching native host"
fi

node_version=24.22.3
npm_version=12.2.3
revision=$(git -C "$repo" rev-parse --verify HEAD)
stage="$repo/src-tauri/target/desktop-resources"
cache_dir="$repo/src-tauri/target/desktop-cache"
mkdir -p -- "$cache_dir"
scratch=$(mktemp -d "$repo/.factory-desktop-package.XXXXXX")
export NPM_CONFIG_CACHE="$cache_dir/npm-cache"
cleanup() {
  local status=$?
  trap - EXIT
  chmod -R u+w "$scratch" 2>/dev/null || true
  rm -rf -- "$scratch"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

sha256_file() {
  node -e '
    const { createHash } = require("node:crypto");
    const { readFileSync } = require("node:fs");
    process.stdout.write(
      createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"),
    );
  ' "$1"
}

download="$cache_dir/$archive"
if [[ ! -f $download || $(sha256_file "$download") != "$archive_sha256" ]]; then
  temp_download="$scratch/$archive"
  curl --fail --location --retry 3 --show-error --silent \
    "https://nodejs.org/dist/v$node_version/$archive" \
    --output "$temp_download"
  [[ $(sha256_file "$temp_download") == "$archive_sha256" ]] ||
    fail "Node archive $archive does not match its pinned SHA-256"
  mv -f -- "$temp_download" "$download"
fi

extract="$scratch/node"
mkdir -- "$extract"
archive_tar=tar
if [[ $archive == *.zip ]]; then
  archive_tar="$(cygpath -u "${SYSTEMROOT:-C:\\Windows}")/System32/tar.exe"
  [[ -x $archive_tar ]] || fail 'Windows native tar.exe is required for the Node ZIP'
fi
"$archive_tar" -xf "$download" -C "$extract"
release=${archive%.zip}
release=${release%.tar.xz}
release=${release%.tar.gz}
node_home="$extract/$release"
packaged_node="$node_home/$node_executable"
[[ -f $packaged_node ]] || fail "The Node archive is missing $node_executable"
[[ $("$packaged_node" -p '`${process.version}:${process.platform}:${process.arch}`') \
  == "v$node_version:$node_platform:$node_arch" ]] ||
  fail 'The downloaded Node runtime does not match the target'

npm_tools_dir="$cache_dir/npm-$npm_version"
npm_cli="$npm_tools_dir/node_modules/npm/bin/npm-cli.js"
if [[ ! -f $npm_cli || $("$packaged_node" "$npm_cli" --version 2>/dev/null || true) != "$npm_version" ]]; then
  bundled_npm=
  for candidate in \
    "$node_home/node_modules/npm/bin/npm-cli.js" \
    "$node_home/lib/node_modules/npm/bin/npm-cli.js"
  do
    [[ -f $candidate ]] && { bundled_npm=$candidate; break; }
  done
  [[ -n $bundled_npm ]] || fail 'The downloaded Node archive does not contain npm'
  rm -rf -- "$npm_tools_dir"
  "$packaged_node" "$bundled_npm" install \
    --prefix "$npm_tools_dir" \
    --no-package-lock \
    --ignore-scripts \
    --no-audit \
    --no-fund \
    "npm@$npm_version"
  [[ $("$packaged_node" "$npm_cli" --version) == "$npm_version" ]] ||
    fail "Could not resolve npm $npm_version"
fi

export PATH="$(dirname -- "$packaged_node"):$PATH"
(
  cd "$repo"
  if [[ $mode != dev || ! -f "$repo/node_modules/@tauri-apps/cli/tauri.js" ]]; then
    "$packaged_node" "$npm_cli" ci \
      --include=dev \
      --include=optional \
      --ignore-scripts \
      --strict-peer-deps \
      --no-audit \
      --no-fund
  fi
  if [[ $fetch_model == 1 ]]; then
    "$packaged_node" "$npm_cli" run model:prepare -- --fetch
  fi
  rm -rf -- "$repo/dist"
  "$packaged_node" "$npm_cli" run build
)

rm -rf -- "$stage"
mkdir -p -- "$stage/dist"
cp -R -- "$repo/dist/web" "$repo/dist/agents" "$repo/dist/build.json" "$stage/dist/"
cp -- "$repo/package.json" "$repo/package-lock.json" "$repo/.npmrc" "$stage/"
(
  cd "$stage"
  "$packaged_node" "$npm_cli" ci \
    --omit=dev \
    --include=optional \
    --ignore-scripts \
    --strict-peer-deps \
    --no-audit \
    --no-fund
  rm -f package-lock.json .npmrc node_modules/.package-lock.json
)
"$packaged_node" "$repo/scripts/bundle-desktop-server.mjs" "$stage"

rm -rf -- "$stage/node_modules/.bin" \
  "$stage/node_modules/better-sqlite3/deps" \
  "$stage/node_modules/better-sqlite3/src"
rm -f -- "$stage/node_modules/better-sqlite3/binding.gyp"
prebuilds="$stage/node_modules/better-sqlite3/prebuilds"
find "$prebuilds" -type f ! -name "$sqlite_prebuild" -delete
find "$stage/node_modules" -type f -name '*.map' -delete
# sharp comes with libraries under the LGPL, which wants its text beside them. The README lists them.
mkdir -p -- "$stage/licenses/libvips"
cp -- "$stage/node_modules/${sharp_libvips_package:-$sharp_package}/README.md" \
  "$repo/scripts/licenses/GPL-3.0.txt" "$repo/scripts/licenses/LGPL-3.0.txt" \
  "$stage/licenses/libvips/"
find "$stage/node_modules" -depth \
  \( -name .github -o -name .cache -o -name coverage \
     -o -name test -o -name tests -o -name __tests__ \
     -o -name fixture -o -name fixtures \
     -o -name benchmark -o -name benchmarks \
     -o -name docs -o -name documentation \
     -o -name examples -o -name proofs \) \
  -type d -exec rm -rf -- {} +
find "$stage/node_modules" -type f \
  \( -iname '*.md' -o -iname '*.mdx' -o -iname '*.rst' \) \
  ! -iname 'LICENSE*' ! -iname 'COPYING*' ! -iname 'NOTICE*' \
  -delete
for directory in "$stage/node_modules/@github"/copilot-sdk-*; do
  [[ -d $directory ]] || continue
  [[ $(basename -- "$directory") == "${copilot_package#@github/}" ]] ||
    rm -rf -- "$directory"
done
for directory in "$stage/node_modules/@koromix"/koffi-*; do
  [[ -d $directory ]] || continue
  [[ $(basename -- "$directory") == "${koffi_package#@koromix/}" ]] ||
    rm -rf -- "$directory"
done
for directory in "$stage/node_modules/$koffi_package"/*; do
  [[ -d $directory ]] || continue
  [[ $(basename -- "$directory") == "$koffi_abi" ]] ||
    rm -rf -- "$directory"
done
for directory in "$stage/node_modules/@img"/sharp-*; do
  [[ -d $directory ]] || continue
  base=$(basename -- "$directory")
  if [[ $base != "${sharp_package#@img/}" ]] &&
    [[ -z $sharp_libvips_package || $base != "${sharp_libvips_package#@img/}" ]]; then
    rm -rf -- "$directory"
  fi
done

node_dir=$(dirname -- "$node_executable")
mkdir -p -- "$stage/$node_dir"
cp -- "$packaged_node" "$stage/$node_executable"
mkdir -p -- "$stage/licenses/node"
cp -- "$node_home/LICENSE" "$stage/licenses/node/LICENSE"
chmod +x "$stage/$node_executable" 2>/dev/null || true
printf '{"target":"%s","revision":"%s","node":"%s"}\n' \
  "$target" "$revision" "$node_version" > "$stage/runtime.json"

[[ -f $stage/dist/server/core/composition/desktop-sidecar.js ]] ||
  fail 'The staged product is missing the desktop sidecar'
[[ -f $stage/dist/agents/factory-planner/com.github.copilot/agents/planner.agent.md ]] ||
  fail 'The staged product is missing dist/agents'
[[ -f $stage/node_modules/better-sqlite3/prebuilds/$sqlite_prebuild ]] ||
  fail "The staged product is missing $sqlite_prebuild"
[[ -d $stage/node_modules/$copilot_package ]] ||
  fail "The staged product is missing $copilot_package"
[[ -f $stage/node_modules/$koffi_package/$koffi_abi/koffi.node ]] ||
  fail "The staged product is missing $koffi_package"
[[ -d $stage/node_modules/$sharp_package ]] ||
  fail "The staged product is missing $sharp_package"
[[ -z $sharp_libvips_package || -d $stage/node_modules/$sharp_libvips_package ]] ||
  fail "The staged product is missing $sharp_libvips_package"
[[ -f $stage/$node_executable ]] ||
  fail 'The staged native runtime is incomplete'
[[ -s $stage/licenses/THIRD-PARTY.txt ]] ||
  fail 'The staged product is missing the licenses of the packages it leaves out'
(
  cd "$stage"
  "$stage/$node_executable" --input-type=module -e '
    import sharp from "sharp";
    await sharp({
      create: { width: 1, height: 1, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } },
    }).png().toBuffer();
  '
) || fail 'The staged sharp native runtime failed its smoke check'
# The repository around the stage has every package, and Node would take from there what the app lacks.
(
  cd "$stage"
  "$stage/$node_executable" --input-type=module -e '
    import { realpathSync } from "node:fs";
    import { registerHooks } from "node:module";
    import { pathToFileURL } from "node:url";
    const stage = `${pathToFileURL(realpathSync("."))}/`;
    registerHooks({
      resolve(name, context, next) {
        const found = next(name, context);
        if (found.url.startsWith("file:") && !found.url.startsWith(stage)) {
          throw new Error(`${name} is not in the stage`);
        }
        return found;
      },
    });
    await import(`${stage}dist/server/core/composition/desktop-sidecar.js`);
    process.exit();
  '
) || fail 'The staged server needs something that the app does not ship'
"$packaged_node" "$repo/scripts/smoke-typescript-worker.mjs" \
  "$stage/dist/server/core/composition/typescript-worker.js" "$stage" ||
  fail 'The staged TypeScript worker could not bind an approved call'
"$stage/$node_executable" "$repo/scripts/smoke-csharp.mjs" "$stage/dist/server/csharp" ||
  fail 'The staged C# compiler could not bind an approved call'
"$stage/$node_executable" "$repo/scripts/smoke-embedding.mjs" \
  "$stage/dist/server/core/composition/embeddings.js" "$stage" ||
  fail 'The staged offline encoder failed'

if [[ $mode == stage ]]; then
  printf 'Staged %s desktop runtime in %s\n' "$target" "$stage"
  exit 0
fi

rust_toolchain=1.95.0
rustc_binary=$(rustup which --toolchain "$rust_toolchain" rustc)
cargo_binary=$(rustup which --toolchain "$rust_toolchain" cargo)
export RUSTC=$rustc_binary
export CARGO=$cargo_binary
"$packaged_node" "$repo/scripts/rust-licenses.mjs" "$target" "$stage/licenses/RUST.txt"

tauri_args=(
  --config src-tauri/app/tauri.conf.json
  --config src-tauri/app/tauri.package.conf.json
  --config "src-tauri/app/tauri.$platform.conf.json"
  --target "$target"
)
[[ $sign_update == 0 ]] || tauri_args+=(--config src-tauri/app/tauri.updater.conf.json)
[[ $proof_update == 0 ]] ||
  tauri_args+=(--config src-tauri/app/tauri.update-test.conf.json --features update-proof)

if [[ $mode == dev ]]; then
  (
    cd "$repo"
    # Without its own server, Tauri gives the start screen the same address as in the installed app.
    "$packaged_node" "$repo/node_modules/@tauri-apps/cli/tauri.js" dev --no-dev-server \
      "${tauri_args[@]}" \
      --config src-tauri/app/tauri.dev.conf.json
  )
  exit 0
fi

if [[ $target == x86_64-unknown-linux-gnu ]]; then
  export APPIMAGE_EXTRACT_AND_RUN=1
fi
bundle_dir="$repo/src-tauri/target/$target/release/bundle/$bundle"
macos_dir="$repo/src-tauri/target/$target/release/bundle/macos"
bundles=$bundle
# On macOS the updater installs the app's archive, which Tauri makes beside the DMG.
[[ $sign_update == 0 || $platform != macos ]] || bundles=app,dmg
bundle_args=(--bundles "$bundles" --ci --verbose --no-binary-patching)
# macOS calls a downloaded app damaged if nothing seals its files. So there the bundle gets a signature,
# but one that names no publisher. Elsewhere `--no-sign` also leaves out the updater's signature.
bundle_env=()
if [[ $platform == macos ]]; then
  bundle_env=(${sign_env[@]+"${sign_env[@]}"})
else
  bundle_args+=(--no-sign)
fi
(
  cd "$repo"
  "$packaged_node" "$repo/node_modules/@tauri-apps/cli/tauri.js" build \
    "${tauri_args[@]}" \
    --ci \
    --no-sign \
    --no-bundle
  rm -rf -- "$bundle_dir"
  [[ $sign_update == 0 ]] || rm -rf -- "$macos_dir"
  env ${bundle_env[@]+"${bundle_env[@]}"} \
    "$packaged_node" "$repo/node_modules/@tauri-apps/cli/tauri.js" bundle \
    "${tauri_args[@]}" \
    "${bundle_args[@]}"
)

# Not in the folders below: Tauri keeps its tools there, and two of them are AppImages.
package_count=$(
  find "$bundle_dir" -maxdepth 1 -type f -iname "*.$extension" -print | wc -l |
    tr -d '[:space:]'
)
[[ $package_count == 1 ]] ||
  fail "Tauri produced $package_count $extension packages instead of one"
package_file=$(find "$bundle_dir" -maxdepth 1 -type f -iname "*.$extension" -print -quit)
mkdir -p -- "$output"
cp -- "$package_file" "$output/"
package="$output/$(basename -- "$package_file")"
if [[ $sign_update == 1 ]]; then
  updater_package=$package_file
  if [[ $platform == macos ]]; then
    updater_package=$(find "$macos_dir" -maxdepth 1 -type f -name '*.app.tar.gz' -print -quit 2>/dev/null || true)
    [[ -f $updater_package ]] || fail 'Tauri did not make the app archive that the updater installs'
    cp -- "$updater_package" "$output/"
  else
    # The signature records the version, which every installed app requires. Without a terminal and
    # without a password, the signer uses an empty password, as the bundler does.
    app_version=$("$packaged_node" -p 'require(process.argv[1]).version' "$repo/src-tauri/app/tauri.conf.json")
    env "${sign_env[@]}" "$packaged_node" "$repo/node_modules/@tauri-apps/cli/tauri.js" signer sign \
      --app-version "$app_version" "$updater_package" < /dev/null > /dev/null
  fi
  [[ -f $updater_package.sig ]] || fail 'Tauri did not sign the package for the updater'
  cp -- "$updater_package.sig" "$output/"
fi
node - "$package" "$output/package.sha256" <<'NODE'
const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const [input, output] = process.argv.slice(2);
const digest = createHash('sha256').update(readFileSync(input)).digest('hex');
writeFileSync(output, `${digest}  ${input.split(/[\\\\/]/).at(-1)}\n`);
process.stdout.write(digest);
NODE
printf '\nBuilt %s for %s in %s\n' "$bundle" "$target" "$output"
