#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() { printf '%s\n' "$1" >&2; exit 1; }

[[ $# == 2 ]] || fail 'Usage: package-windows-sidecar.sh <Windows Node ZIP> <new output directory>'
[[ $(uname -s) == MINGW* && $(uname -m) == x86_64 ]] || fail 'Use native Windows x64 Git Bash.'

archive=$(realpath -e -- "$(cygpath -u "$1")")
output=$(cygpath -u "$2")
parent=$(realpath -e -- "$(dirname -- "$output")")
[[ -d $parent ]] || fail 'The output parent must be an existing directory.'
target="$parent/$(basename -- "$output")"
[[ ! -e $target && ! -L $target ]] || fail 'The output directory must not already exist.'

repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
revision=$(git -C "$repo" rev-parse --verify HEAD)
scratch=$(mktemp -d -- "$parent/.factory-sidecar.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT

cp -- "$archive" "$scratch/node.zip"
read -r checksum _ < <(sha256sum --binary < "$scratch/node.zip")
[[ $checksum == e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f ]] ||
  fail 'The Windows Node archive does not match the pinned SHA-256.'

release=node-v24.22.3-win-x64
"$(cygpath -u "$SYSTEMROOT")/System32/tar.exe" -xf "$scratch/node.zip" -C "$scratch"
node_home="$scratch/$release"
export PATH="$node_home:$PATH"
[[ $(node -p '`${process.version}:${process.platform}:${process.arch}`') == 'v24.22.3:win32:x64' ]] ||
  fail 'The build did not resolve the pinned native Node runtime.'
node "$node_home/node_modules/npm/bin/npm-cli.js" install --prefix "$scratch/tools" \
  --no-package-lock --ignore-scripts --no-audit --no-fund npm@12.2.3
npm_cli="$scratch/tools/node_modules/npm/bin/npm-cli.js"
[[ $(node "$npm_cli" --version) == 12.2.3 ]] || fail 'The build did not resolve the pinned npm version.'
export RUSTUP_TOOLCHAIN=1.95.0
[[ $(rustc --version) =~ ^rustc\ 1\.95\.0\  ]] ||
  fail 'The build requires the pinned Rust 1.95.0 toolchain.'

build="$scratch/build"
staged="$scratch/runtime"
mkdir -- "$build" "$staged"
git -C "$repo" archive "$revision" -- .npmrc package.json package-lock.json src src-tauri \
  tsconfig.json tsconfig.base.json tsconfig.build.json vite.config.ts scripts/build-artifacts.sh \
  scripts/check-windows-resources.sh scripts/windows-package-smoke.sh | tar -xf - -C "$build"
(
  cd "$build"
  node "$npm_cli" ci --include=dev --ignore-scripts --strict-peer-deps --no-audit --no-fund
  BUILD_REVISION="$revision" node "$npm_cli" run build
  rm -- dist/server/identity/copilot-access.js dist/server/tasks/copilot-cloud-trial.js \
    dist/server/tasks/copilot-portal-trial.js dist/server/runs/proofs/prove-team-runs.js \
    dist/server/runs/proofs/proof-steps.js
  find dist -mindepth 1 \( -type d -o -type f \) -printf '%y ./%p\0' | sort -z > "$scratch/dist.paths"
  cp -R -- dist "$staged/"
  cp -- package.json package-lock.json "$staged/"
  cd "$staged"
  node "$npm_cli" ci --omit=dev --include=optional --ignore-scripts --strict-peer-deps --no-audit --no-fund
  rm -- package-lock.json
)
cp -- "$node_home/node.exe" "$staged/"
find "$staged/node_modules/better-sqlite3/prebuilds" -type f ! -name win32-x64.node -delete
(
  cd "$staged"
  find node_modules -mindepth 1 \( -type d -o -type f \) -printf '%y ./%p\0' |
    sort -z > "$scratch/modules.paths"
)
mkdir -- "$staged/licenses" "$staged/licenses/node"
cp -- "$node_home/LICENSE" "$staged/licenses/node/LICENSE"

while IFS= read -r -d '' license; do
  relative=${license#"$staged/"}
  mkdir -p -- "$staged/licenses/packages/$(dirname -- "$relative")"
  cp -- "$license" "$staged/licenses/packages/$relative"
done < <(find "$staged/node_modules" -type f \( -iname LICENSE -o -iname LICENSE.md -o -iname LICENSE.txt \) -print0)

while IFS= read -r package; do
  package=$(cygpath -u "$package")
  [[ $package != "$staged" ]] || continue
  relative=${package#"$staged/"}
  license_dir="$staged/licenses/packages/$relative"
  if ! find "$license_dir" -maxdepth 1 -type f -print -quit 2>/dev/null | grep -q .; then
    mkdir -p -- "$license_dir"
    PACKAGE_JSON="$package/package.json" NOTICE_PATH="$license_dir/LICENSE-NOTICE.txt" node \
      --input-type=module -e '
        import { readFileSync, writeFileSync } from "node:fs";
        const pkg = JSON.parse(readFileSync(process.env.PACKAGE_JSON, "utf8"));
        const name = typeof pkg.name === "string" ? pkg.name : "(unknown package)";
        const version = typeof pkg.version === "string" ? pkg.version : "(unknown version)";
        const license = typeof pkg.license === "string" ? pkg.license : "";
        if (!license) throw new Error(`Package ${name} does not declare a license.`);
        writeFileSync(process.env.NOTICE_PATH, `${name} ${version}\nSPDX-License-Identifier: ${license}\n`);
      '
  fi
done < <(node "$npm_cli" ls --prefix "$staged" --omit=dev --all --parseable)

(
  cd "$staged"
  find licenses -mindepth 1 \( -type d -o -type f \) -printf '%y ./%p\0' |
    sort -z > "$scratch/licenses.paths"
  : > resources.sha256
  expected=$(mktemp)
  {
    cat "$scratch/dist.paths" "$scratch/modules.paths" "$scratch/licenses.paths"
    printf 'd ./dist\\0'
    printf 'd ./licenses\\0'
    printf 'd ./node_modules\\0'
    printf 'f ./node.exe\\0'
    printf 'f ./package.json\\0'
  } > "$expected"
  sort -z "$expected" > resources.paths
  rm -- "$expected"
)
bash "$build/scripts/check-windows-resources.sh" "$staged" "$revision"
mkdir -p -- "$build/src-tauri/target"
rm -rf -- "$build/src-tauri/target/desktop-resources"
mv -- "$staged" "$build/src-tauri/target/desktop-resources"
(
  cd "$build"
  node "$npm_cli" exec -- tauri build --config src-tauri/app/tauri.conf.json \
    --config src-tauri/app/tauri.package.conf.json \
    --target x86_64-pc-windows-msvc --bundles nsis --ci --no-sign
)

artifacts="$build/src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis"
mapfile -d '' installers < <(find "$artifacts" -maxdepth 1 -type f -name '*.exe' -print0)
[[ ${#installers[@]} == 1 ]] || fail 'The Tauri build did not produce exactly one NSIS installer.'
mkdir -- "$scratch/output"
cp -- "${installers[0]}" "$scratch/output/Software-Factory-0.1.0-x64-setup.exe"
cp -- "$build/src-tauri/target/desktop-resources/resources.sha256" "$scratch/output/"
(cd "$scratch/output" && sha256sum --binary Software-Factory-0.1.0-x64-setup.exe > installer.sha256)

bash "$build/scripts/windows-package-smoke.sh" "$scratch/output/Software-Factory-0.1.0-x64-setup.exe"
mv -nT -- "$scratch/output" "$target"
[[ ! -e $scratch/output ]] || fail 'The output directory was created during packaging.'
printf 'Built Windows x64 installer for %s in %s\n' "$revision" "$target"
