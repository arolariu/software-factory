#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'Desktop packaging failed: %s\n' "$1" >&2
  exit 1
}

mode=production
if [[ ${1:-} == --e2e ]]; then
  mode=e2e
  shift
fi
[[ $# == 2 ]] ||
  fail 'Usage: package-desktop-sidecar.sh [--e2e] <target> <new-output-directory>'

target=$1
repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
node_version=24.22.3
npm_version=12.2.3
rust_toolchain=1.95.0
revision=$(git -C "$repo" rev-parse --verify HEAD)
[[ $revision =~ ^[0-9a-f]{40}$ ]] || fail 'HEAD is not a full Git revision'

packaging_inputs=(
  .cargo
  .containerignore
  .gitattributes
  .npmrc
  package.json
  package-lock.json
  scripts
  src
  src-tauri
  tsconfig.base.json
  tsconfig.build.json
  tsconfig.json
  tsconfig.test.json
  tsconfig.web.json
  vite.config.ts
  vite.desktop-e2e.config.ts
)
dirty_inputs=$(
  git -C "$repo" status --short --untracked-files=no -- "${packaging_inputs[@]}"
)
[[ -z $dirty_inputs ]] || {
  printf 'Desktop packaging failed: tracked packaging inputs are not clean at HEAD:\n%s\n' \
    "$dirty_inputs" >&2
  exit 1
}

unix_path() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -u "$1"
  else
    printf '%s\n' "$1"
  fi
}

rustc_binary=$(
  unix_path "$(rustup which --toolchain "$rust_toolchain" rustc)"
)
cargo_binary=$(
  unix_path "$(rustup which --toolchain "$rust_toolchain" cargo)"
)
[[ -f $rustc_binary && -f $cargo_binary ]] ||
  fail "The host does not contain the pinned Rust $rust_toolchain tools"
if [[ -n ${CARGO_HOME:-} ]]; then
  host_cargo_home=$(unix_path "$CARGO_HOME")
elif [[ -n ${USERPROFILE:-} ]]; then
  host_cargo_home=$(unix_path "$USERPROFILE/.cargo")
elif [[ -n ${HOME:-} ]]; then
  host_cargo_home="$HOME/.cargo"
else
  fail 'Cannot determine the host Cargo cache'
fi

output=$(unix_path "$2")
parent=$(dirname -- "$output")
[[ -d $parent ]] || fail 'The output parent must be an existing directory'
parent=$(cd -- "$parent" && pwd -P)
output="$parent/$(basename -- "$output")"

commit_epoch=$(git -C "$repo" show -s --format=%ct "$revision")
[[ $commit_epoch =~ ^[0-9]+$ ]] || fail 'Cannot determine the source commit timestamp'
built_at=$(node -e \
  'process.stdout.write(new Date(Number(process.argv[1]) * 1000).toISOString())' \
  "$commit_epoch")

scratch=$(mktemp -d "$repo/.factory-desktop-package.XXXXXX")
build="$scratch/build"
mkdir -- "$build"
git -C "$repo" archive --format=tar "$revision" | tar -xf - -C "$build"
manifest_tool="$build/scripts/desktop-resource-manifest.mjs"
checker="$build/scripts/check-desktop-resources.sh"

reservation_token=
cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n ${reservation_token:-} ]]; then
    node "$manifest_tool" cleanup-output \
      --output "$output" \
      --token "$reservation_token" || true
  fi
  chmod -R u+w "$scratch" 2>/dev/null || true
  rm -rf -- "$scratch"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

reservation_token=$(
  node "$manifest_tool" reserve-output --output "$output"
)

selected=$(
  node "$manifest_tool" target --target "$target" |
    node -e '
      let source = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => { source += chunk; });
      process.stdin.on("end", () => {
        const row = JSON.parse(source);
        for (const field of [
          "archive", "sha256", "nodeExecutable", "sqlitePrebuild",
          "copilotPackage", "koffiPackage", "bundle", "platform", "arch", "guardian"
        ]) process.stdout.write(row[field] + (field === "guardian" ? "" : "|"));
      });
    '
)
[[ -n $selected ]] || fail "Unknown desktop target $target"
IFS='|' read -r \
  archive archive_sha256 node_executable sqlite_prebuild copilot_package \
  koffi_package bundle node_platform node_arch guardian <<< "$selected"
msi_product_code=null
msi_package_code=null
msi_upgrade_code=null
if [[ $bundle == msi ]]; then
  msi_product_code=$(
    node "$manifest_tool" msi-product-code --revision "$revision" --mode "$mode"
  )
  msi_package_code=$(
    node "$manifest_tool" msi-package-code --revision "$revision" --mode "$mode"
  )
  msi_upgrade_code=$(node "$manifest_tool" msi-upgrade-code --mode "$mode")
fi

case "$target:$(uname -s):$(uname -m)" in
  x86_64-unknown-linux-gnu:Linux:x86_64) ;;
  x86_64-pc-windows-msvc:MINGW*:x86_64 | x86_64-pc-windows-msvc:MSYS*:x86_64) ;;
  aarch64-apple-darwin:Darwin:arm64) ;;
  *)
    fail "Target $target must be built on its matching native host"
    ;;
esac

touch "$scratch/npm-user.npmrc"
download="$scratch/$archive"
node_url="https://nodejs.org/dist/v$node_version/$archive"
curl --fail --location --retry 3 --show-error --silent "$node_url" --output "$download"

sha256_file() {
  node -e '
    const { createHash } = require("node:crypto");
    const { readFileSync } = require("node:fs");
    process.stdout.write(createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"));
  ' "$1"
}

[[ $(sha256_file "$download") == "$archive_sha256" ]] ||
  fail "Node archive $archive does not match its pinned SHA-256"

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
[[ -d $node_home ]] || fail "The Node archive did not contain $release"
packaged_node="$node_home/$node_executable"
[[ -f $packaged_node ]] || fail "The Node archive is missing $node_executable"
[[ $("$packaged_node" -p '`${process.version}:${process.platform}:${process.arch}`') \
  == "v$node_version:$node_platform:$node_arch" ]] ||
  fail 'The downloaded Node runtime does not match the target'
export PATH="$(dirname -- "$packaged_node"):$PATH"

bundled_npm=
for candidate in \
  "$node_home/node_modules/npm/bin/npm-cli.js" \
  "$node_home/lib/node_modules/npm/bin/npm-cli.js"
do
  if [[ -f $candidate ]]; then bundled_npm=$candidate; break; fi
done
[[ -n $bundled_npm ]] || fail 'The downloaded Node archive does not contain npm'

run_clean() {
  local cwd=$1
  shift
  node "$manifest_tool" run-clean \
    --epoch "$commit_epoch" \
    --revision "$revision" \
    --built-at "$built_at" \
    --scratch "$scratch" \
    --build "$build" \
    --target "$target" \
    --cwd "$cwd" \
    --npm-user-config "$scratch/npm-user.npmrc" \
    --npm-cache "$scratch/npm-cache" \
    --rustc "$rustc_binary" \
    --cargo "$cargo_binary" \
    -- "$@"
}

run_clean "$scratch" "$packaged_node" "$bundled_npm" install \
  --prefix "$scratch/tools" \
  --no-package-lock --ignore-scripts --no-audit --no-fund "npm@$npm_version"
npm_cli="$scratch/tools/node_modules/npm/bin/npm-cli.js"
[[ $("$packaged_node" "$npm_cli" --version) == "$npm_version" ]] ||
  fail "The build did not resolve npm $npm_version"

stage="$scratch/runtime"
mkdir -- "$stage"
if [[ $bundle == msi ]]; then
  node "$manifest_tool" prepare-wix-template \
    --input "$build/src-tauri/app/windows/msi-per-user.wxs" \
    --product-code "$msi_product_code" \
    --package-code "$msi_package_code"
fi
node "$manifest_tool" normalize-mtimes \
  --root "$build" \
  --epoch "$commit_epoch"

cargo_vendor="$scratch/cargo-vendor"
node "$manifest_tool" vendor-cargo \
  --lock "$build/src-tauri/Cargo.lock" \
  --cache "$host_cargo_home" \
  --output "$cargo_vendor"
node "$manifest_tool" normalize-mtimes \
  --root "$cargo_vendor" \
  --epoch "$commit_epoch"
node --input-type=module - \
  "$build/.cargo/config.toml" \
  "$cargo_vendor" <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const [configPath, vendorPath] = process.argv.slice(2);
const source = readFileSync(configPath, 'utf8');
writeFileSync(
  configPath,
  `${source.trimEnd()}\n\n`
    + '[source.crates-io]\n'
    + 'replace-with = "factory-vendor"\n\n'
    + '[source.factory-vendor]\n'
    + `directory = ${JSON.stringify(path.resolve(vendorPath).replaceAll('\\\\', '/'))}\n`,
);
NODE
node "$manifest_tool" normalize-mtimes \
  --root "$build/.cargo/config.toml" \
  --epoch "$commit_epoch"

[[ $(run_clean "$build" "$rustc_binary" --version) =~ ^rustc\ 1\.95\.0\  ]] ||
  fail "The build requires Rust $rust_toolchain"
[[ $(run_clean "$build" "$cargo_binary" --version) =~ ^cargo\ 1\.95\.0\  ]] ||
  fail "The build requires Cargo $rust_toolchain"
target_libdir=$(
  run_clean "$build" "$rustc_binary" \
    --print target-libdir --target "$target"
)
target_libdir=$(unix_path "$target_libdir")
[[ -d $target_libdir ]] ||
  fail "Rust target $target is not installed"

(
  cd "$build"
  run_clean "$build" "$packaged_node" "$npm_cli" ci \
    --include=dev --include=optional --ignore-scripts --strict-peer-deps \
    --no-audit --no-fund
  if [[ $mode == e2e ]]; then
    run_clean "$build" "$packaged_node" \
      node_modules/vite/bin/vite.js build \
      --config vite.desktop-e2e.config.ts
    run_clean "$build" "$packaged_node" \
      node_modules/typescript/bin/tsc -p tsconfig.build.json
    run_clean "$build" bash scripts/build-artifacts.sh
  else
    run_clean "$build" "$packaged_node" "$npm_cli" run build
  fi

  if [[ $mode == production ]] &&
    grep -RqiE 'wdioTauri|@wdio/tauri-plugin|__wdio_' dist/web; then
    fail 'The production portal contains WebdriverIO E2E markers'
  fi
  if [[ $mode == e2e ]] &&
    ! grep -RqiE 'wdioTauri|__wdio_' dist/web; then
    fail 'The E2E portal is missing the WebdriverIO frontend plugin'
  fi

  rm -f -- \
    dist/server/identity/copilot-access.js \
    dist/server/tasks/copilot-cloud-trial.js \
    dist/server/tasks/copilot-portal-trial.js \
    dist/server/runs/proofs/prove-team-runs.js \
    dist/server/runs/proofs/proof-steps.js
  [[ -f dist/server/main.js && -f dist/server/management/desktop-sidecar.js ]] ||
    fail 'The product build omitted the desktop runtime'

  cp -R -- dist "$stage/"
  cp -- package.json package-lock.json "$stage/"
  run_clean "$stage" "$packaged_node" "$npm_cli" ci \
    --omit=dev --include=optional --ignore-scripts --strict-peer-deps \
    --no-audit --no-fund
  rm -f -- "$stage/package-lock.json" "$stage/node_modules/.package-lock.json"
)

find "$stage/node_modules" -depth -type d -name .bin -exec rm -rf -- {} +
find "$stage/node_modules" -type f -name .package-lock.json -delete

copilot_platform_package=${copilot_package#@github/}
for copilot_platform_directory in \
  "$stage/node_modules/@github"/copilot-sdk-*; do
  [[ -d $copilot_platform_directory ]] || continue
  [[ $(basename -- "$copilot_platform_directory") == "$copilot_platform_package" ]] ||
    rm -rf -- "$copilot_platform_directory"
done
[[ -d $stage/node_modules/@github/$copilot_platform_package ]] ||
  fail "Missing target Copilot SDK package $copilot_package"

rm -rf -- \
  "$stage/node_modules/better-sqlite3/deps" \
  "$stage/node_modules/better-sqlite3/src"
rm -f -- "$stage/node_modules/better-sqlite3/binding.gyp"

koffi_target_directory="${node_platform}_${node_arch}"
koffi_directory="$stage/node_modules/$koffi_package"
[[ -d $koffi_directory/$koffi_target_directory ]] ||
  fail "Missing Koffi target ABI $koffi_target_directory"
for koffi_abi_directory in "$koffi_directory"/*; do
  [[ -d $koffi_abi_directory ]] || continue
  [[ $(basename -- "$koffi_abi_directory") == "$koffi_target_directory" ]] ||
    rm -rf -- "$koffi_abi_directory"
done

find "$stage/node_modules" -type f -exec chmod a-x {} +
node "$manifest_tool" target --target "$target" |
  node -e '
    let source = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { source += chunk; });
    process.stdin.on("end", () => {
      const row = JSON.parse(source);
      process.stdout.write(`${row.copilotExecutables.join("\n")}\n`);
    });
  ' > "$scratch/copilot-executables"
while IFS= read -r copilot_executable; do
  [[ -n $copilot_executable ]] || continue
  chmod a+x "$stage/node_modules/$copilot_package/$copilot_executable"
done < "$scratch/copilot-executables"

prebuilds="$stage/node_modules/better-sqlite3/prebuilds"
[[ -d $prebuilds ]] || fail 'better-sqlite3 prebuilds were not installed'
find "$prebuilds" -type f ! -name "$sqlite_prebuild" -delete
[[ $(find "$prebuilds" -type f | wc -l) -eq 1 ]] ||
  fail "better-sqlite3 does not contain exactly $sqlite_prebuild"

find "$stage/node_modules" -type f -name '*.map' -delete
find "$stage/node_modules" -depth \
  \( -name .github -o -name .git -o -name .cache -o -name .direnv \
     -o -name .idea -o -name .vscode -o -name coverage \
     -o -name test -o -name tests -o -name __tests__ \
     -o -name fixture -o -name fixtures -o -name benchmark \
     -o -name benchmarks -o -name doc -o -name docs \
     -o -name documentation -o -name example -o -name examples \
     -o -name proof -o -name proofs \) \
  -type d -exec rm -rf -- {} +
find "$stage/node_modules" -type f \
  \( -name '.npmignore' -o -name '.gitignore' -o -name '.yarnrc*' \
     -o -name '*.test.*' -o -name '*.spec.*' -o -name '*.tst.*' \) \
  -delete
find "$stage/node_modules" -type f \
  \( -iname '*.md' -o -iname '*.mdx' -o -iname '*.rst' \) \
  ! -iname 'LICENSE*' ! -iname 'COPYING*' ! -iname 'NOTICE*' \
  -delete

mkdir -p -- "$stage/licenses/node" "$stage/licenses/packages"
cp -- "$node_home/LICENSE" "$stage/licenses/node/LICENSE"
node "$manifest_tool" collect-licenses --root "$stage"

(
  run_clean "$build" "$cargo_binary" build --locked --offline \
    --manifest-path src-tauri/Cargo.toml \
    --release --target "$target" \
    --bin factory-desktop-guardian
)
guardian_output="$build/src-tauri/target/$target/release/$guardian"
[[ -f $guardian_output ]] || fail "Cargo did not produce $guardian"
cp -- "$guardian_output" "$stage/$guardian"

node_dir=$(dirname -- "$node_executable")
mkdir -p -- "$stage/$node_dir"
cp -- "$packaged_node" "$stage/$node_executable"
chmod +x "$stage/$node_executable" "$stage/$guardian" 2>/dev/null || true
find "$stage" -depth -type d -empty -delete

node "$manifest_tool" create \
  --root "$stage" \
  --target "$target" \
  --revision "$revision" \
  --built-at "$built_at" \
  --lock "$build/package-lock.json"
node "$manifest_tool" normalize-mtimes \
  --root "$stage" \
  --epoch "$commit_epoch"
bash "$checker" "$stage" "$target" "$revision"

rm -rf -- "$build/src-tauri/target/desktop-resources"
mkdir -p -- "$build/src-tauri/target"
mv -- "$stage" "$build/src-tauri/target/desktop-resources"
resources="$build/src-tauri/target/desktop-resources"
node "$manifest_tool" freeze-stage --root "$resources"
bash "$checker" "$resources" "$target" "$revision"
resources_fingerprint=$(
  node "$manifest_tool" stage-fingerprint --root "$resources"
)
generated_windows_config=
if [[ $bundle == msi ]]; then
  node "$manifest_tool" wix-resources \
    --root "$resources" \
    --output "$build/src-tauri/app/windows/msi-resources.wxs"
  generated_windows_config="$build/src-tauri/app/tauri.windows.resources.conf.json"
  node --input-type=module - \
    "$generated_windows_config" \
    "$msi_upgrade_code" <<'NODE'
import { writeFileSync } from 'node:fs';
const [output, upgradeCode] = process.argv.slice(2);
writeFileSync(output, `${JSON.stringify({
  bundle: {
    windows: {
      wix: {
        upgradeCode,
        fragmentPaths: ['./windows/msi-resources.wxs'],
        componentGroupRefs: ['FactoryDesktopResources'],
      },
    },
  },
}, null, 2)}\n`);
NODE
fi

case "$bundle" in
  appimage) extension=AppImage ;;
  msi) extension=msi ;;
  dmg) extension=dmg ;;
  *) fail "Unsupported bundle $bundle" ;;
esac
case "$bundle" in
  appimage) platform=linux ;;
  msi) platform=windows ;;
  dmg) platform=macos ;;
  *) fail "Unsupported bundle $bundle" ;;
esac
platform_config="$build/src-tauri/app/tauri.$platform.conf.json"
tauri_config_args=(
  --config src-tauri/app/tauri.conf.json
  --config src-tauri/app/tauri.package.conf.json
  --config "$platform_config"
)
if [[ -n $generated_windows_config ]]; then
  tauri_config_args+=(--config "$generated_windows_config")
fi
if [[ $mode == e2e ]]; then
  tauri_config_args+=(
    --config src-tauri/app/tauri.e2e.conf.json
    --features desktop-e2e
  )
fi

(
  run_clean "$build" "$packaged_node" node_modules/@tauri-apps/cli/tauri.js build \
    "${tauri_config_args[@]}" \
    --target "$target" \
    --ci \
    --no-sign \
    --no-bundle
)
tauri_executable="$build/src-tauri/target/$target/release/software-factory"
if [[ $bundle == msi ]]; then tauri_executable+=.exe; fi
node "$manifest_tool" normalize-mtimes \
  --root "$tauri_executable" \
  --epoch "$commit_epoch"
bash "$checker" "$resources" "$target" "$revision"
node "$manifest_tool" verify-stage \
  --root "$resources" \
  --fingerprint "$resources_fingerprint"

(
  run_clean "$build" "$packaged_node" node_modules/@tauri-apps/cli/tauri.js bundle \
    "${tauri_config_args[@]}" \
    --target "$target" \
    --bundles "$bundle" \
    --ci \
    --verbose \
    --no-sign \
    --no-binary-patching
)
bash "$checker" "$resources" "$target" "$revision"
node "$manifest_tool" verify-stage \
  --root "$resources" \
  --fingerprint "$resources_fingerprint"

bundle_directory="$build/src-tauri/target/$target/release/bundle/$bundle"
package_count=$(
  find "$bundle_directory" -type f -iname "*.$extension" -print | wc -l
)
[[ $package_count -eq 1 ]] ||
  fail "Tauri produced $package_count $extension packages instead of one"
package=$(find "$bundle_directory" -type f -iname "*.$extension" -print | sed -n '1p')
if find "$bundle_directory" -type f -iname '*.exe' -print | grep -q .; then
  fail 'Tauri produced an executable installer'
fi
package_name=$(basename -- "$package")
output_package_name=$package_name
if [[ $mode == e2e ]]; then
  output_package_name="${package_name%."$extension"}-desktop-e2e.$extension"
fi
if [[ $bundle == msi ]]; then
  normalize_summary="$scratch/normalize-msi-summary.vbs"
  cat > "$normalize_summary" <<'VBScript'
Option Explicit
Dim installer, database, summary, epoch, value
Set installer = CreateObject("WindowsInstaller.Installer")
Set database = installer.OpenDatabase(WScript.Arguments(0), 2)
Set summary = database.SummaryInformation(2)
epoch = DateSerial(1970, 1, 1) + TimeSerial(0, 0, 0)
value = DateAdd("s", CDbl(WScript.Arguments(1)), epoch)
summary.Property(12) = value
summary.Property(13) = value
summary.Persist
VBScript
  cscript_path="$(cygpath -u "${SYSTEMROOT:-C:\\Windows}")/System32/cscript.exe"
  [[ -x $cscript_path ]] || fail 'Windows cscript.exe is required for MSI normalization'
  "$cscript_path" //nologo \
    "$(cygpath -w "$normalize_summary")" \
    "$(cygpath -w "$package")" \
    "$commit_epoch"
fi
node "$manifest_tool" normalize-bundle \
  --input "$package" \
  --format "$bundle" \
  --epoch "$commit_epoch"

package_output="$scratch/output"
mkdir -- "$package_output"
cp -- "$package" "$package_output/$output_package_name"
cp -- "$resources/runtime-manifest.json" "$package_output/"
cp -- "$resources/resources.paths" "$package_output/"
cp -- "$resources/resources.sha256" "$package_output/"
package_sha256=$(sha256_file "$package_output/$output_package_name")
printf '%s  %s\n' "$package_sha256" "$output_package_name" \
  > "$package_output/package.sha256"

node --input-type=module - \
  "$package_output/build-evidence.json" \
  "$package_output/$output_package_name" \
  "$package_sha256" \
  "$mode" \
  "$target" \
  "$bundle" \
  "$revision" \
  "$built_at" \
  "$archive" \
  "$archive_sha256" \
  "$sqlite_prebuild" \
  "$copilot_package" \
  "$msi_product_code" \
  "$msi_package_code" \
  "$msi_upgrade_code" \
  "$resources/runtime-manifest.json" \
  "$resources/resources.sha256" \
  "$resources_fingerprint" <<'NODE'
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
const [
  evidencePath,
  packagePath,
  packageSha256,
  mode,
  target,
  bundle,
  revision,
  builtAt,
  nodeArchive,
  nodeArchiveSha256,
  sqlitePrebuild,
  copilotPackage,
  msiProductCode,
  msiPackageCode,
  msiUpgradeCode,
  runtimeManifestPath,
  resourcesSha256Path,
  resourcesFingerprint,
] = process.argv.slice(2);
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const runtimeManifest = JSON.parse(readFileSync(runtimeManifestPath, 'utf8'));
const evidence = {
  schemaVersion: 1,
  mode,
  target,
  bundle,
  revision,
  builtAt,
  source: 'committed-git-archive',
  node: {
    version: '24.22.3',
    archive: nodeArchive,
    archiveSha256: nodeArchiveSha256,
  },
  npm: { version: '12.2.3' },
  rust: { toolchain: '1.95.0', locked: true },
  runtime: {
    manifestSha256: digest(runtimeManifestPath),
    resourcesSha256: digest(resourcesSha256Path),
    stageFingerprint: resourcesFingerprint,
    sqlitePrebuild,
    copilotPackage,
    msiProductCode: msiProductCode === 'null' ? null : msiProductCode,
    msiPackageCode: msiPackageCode === 'null' ? null : msiPackageCode,
    msiUpgradeCode: msiUpgradeCode === 'null' ? null : msiUpgradeCode,
    manifest: runtimeManifest,
  },
  package: {
    name: packagePath.split(/[\\/]/).at(-1),
    bytes: statSync(packagePath).size,
    sha256: packageSha256,
  },
  commands: {
    package: mode === 'e2e'
      ? `bash scripts/package-desktop-sidecar.sh --e2e ${target} <new-output-directory>`
      : `bash scripts/package-desktop-sidecar.sh ${target} <new-output-directory>`,
    guardian: `cargo build --locked --release --target ${target} --bin factory-desktop-guardian`,
    tauri: mode === 'e2e'
      ? `tauri build --bundles ${bundle} --target ${target} --features desktop-e2e --no-sign`
      : `tauri build --bundles ${bundle} --target ${target} --no-sign`,
  },
};
writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
NODE

node "$manifest_tool" publish-output \
  --source "$package_output" \
  --output "$output" \
  --token "$reservation_token"
reservation_token=
printf 'Built %s %s package for %s in %s (%s)\n' \
  "$bundle" "$mode" "$revision" "$output" "$package_sha256"
