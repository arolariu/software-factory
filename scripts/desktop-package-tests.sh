#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'Desktop package tests failed: %s\n' "$1" >&2
  exit 1
}

repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
cd "$repo"
scratch=$(mktemp -d "$PWD/.desktop-package-tests.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
revision=$(git rev-parse HEAD)
manifest=scripts/desktop-targets.json
runtime_tool=scripts/desktop-resource-manifest.mjs
checker=scripts/check-desktop-resources.sh

case "$(uname -s):$(uname -m)" in
  Linux:x86_64) target=x86_64-unknown-linux-gnu ;;
  MINGW*:x86_64) target=x86_64-pc-windows-msvc ;;
  Darwin:arm64) target=aarch64-apple-darwin ;;
  *) fail 'tests require Linux x64, Windows x64 or macOS arm64' ;;
esac

IFS='|' read -r node_executable sqlite_prebuild copilot_package bundle < <(
  node --input-type=module - "$manifest" "$target" <<'NODE'
import { readFileSync } from 'node:fs';
const [path, target] = process.argv.slice(2);
const row = JSON.parse(readFileSync(path, 'utf8')).find(
  (candidate) => candidate.target === target,
);
if (!row) throw new Error(`Missing ${target}`);
process.stdout.write(
  `${[row.nodeExecutable, row.sqlitePrebuild, row.copilotPackage, row.bundle].join('|')}\n`,
);
NODE
)

runtime="$scratch/runtime"
mkdir -p -- \
  "$runtime/dist/web/assets" \
  "$runtime/dist/server/management" \
  "$runtime/dist/server/persistence" \
  "$runtime/licenses/node" \
  "$runtime/licenses/packages" \
  "$runtime/node_modules/better-sqlite3/prebuilds" \
  "$runtime/node_modules/@github/copilot-sdk" \
  "$runtime/node_modules/@github/${copilot_package#@github/}"

cp -- src/server/persistence/*.sql "$runtime/dist/server/persistence/"
printf '<!doctype html><main>factory</main>\n' > "$runtime/dist/web/index.html"
printf 'globalThis.packageTest = true;\n' > "$runtime/dist/web/assets/app.js"
printf 'export async function runDesktopSidecar() {}\n' \
  > "$runtime/dist/server/management/desktop-sidecar.js"
printf 'export {};\n' > "$runtime/dist/server/main.js"
printf 'export {};\n' > "$runtime/dist/server/persistence/open.js"
printf 'export {};\n' > "$runtime/dist/server/persistence/migrations.js"
printf '{"revision":"%s","builtAt":"2026-01-02T03:04:05.000Z","runUrl":null}\n' \
  "$revision" > "$runtime/dist/build.json"
printf 'Node test license\n' > "$runtime/licenses/node/LICENSE"

cat > "$runtime/package.json" <<'JSON'
{
  "name": "software-factory",
  "version": "0.1.0",
  "type": "module",
  "dependencies": {
    "@github/copilot-sdk": "1.0.34",
    "better-sqlite3": "13.2.0"
  },
  "devDependencies": {
    "dompurify": "3.4.18",
    "vitest": "5.1.1"
  }
}
JSON
cat > "$runtime/node_modules/better-sqlite3/package.json" <<'JSON'
{"name":"better-sqlite3","version":"13.2.0","license":"MIT"}
JSON
printf "const redacted = { password: 'secret123' };\\nconst help = { password: 'password for user, if required' };\\n" \
  > "$runtime/node_modules/better-sqlite3/README.md"
mkdir -p -- "$runtime/node_modules/dompurify"
cat > "$runtime/node_modules/@github/copilot-sdk/package.json" <<JSON
{"name":"@github/copilot-sdk","version":"1.0.34","license":"MIT","dependencies":{"dompurify":"3.4.18"},"optionalDependencies":{"$copilot_package":"1.0.34"}}
JSON
cat > "$runtime/node_modules/dompurify/package.json" <<'JSON'
{"name":"dompurify","version":"3.4.18","license":"MPL-2.0"}
JSON
mkdir -p -- \
  "$runtime/licenses/packages/node_modules/better-sqlite3" \
  "$runtime/licenses/packages/node_modules/@github/copilot-sdk" \
  "$runtime/licenses/packages/node_modules/dompurify" \
  "$runtime/licenses/packages/node_modules/@github/${copilot_package#@github/}"
printf 'MIT\n' > "$runtime/licenses/packages/node_modules/better-sqlite3/LICENSE"
printf 'MIT\n' > "$runtime/licenses/packages/node_modules/@github/copilot-sdk/LICENSE"
printf 'MPL-2.0\n' > "$runtime/licenses/packages/node_modules/dompurify/LICENSE"
printf 'MIT\n' \
  > "$runtime/licenses/packages/node_modules/@github/${copilot_package#@github/}/LICENSE"

case "$target" in
  x86_64-pc-windows-msvc)
    platform=win32
    arch=x64
    guardian=factory-desktop-guardian.exe
    copilot_executables=(
      'prebuilds/win32-x64/copilot-runtime.exe'
      'plugins/computer-use/computer-use-mcp.exe'
      'plugins/computer-use/CopilotComputerUse.exe'
      'ripgrep/bin/win32-x64/rg.exe'
      'tgrep/bin/win32-x64/tgrep.exe'
    )
    copilot_os=win32
    ;;
  x86_64-unknown-linux-gnu)
    platform=linux
    arch=x64
    guardian=factory-desktop-guardian
    copilot_executables=(
      'prebuilds/linux-x64/copilot-runtime'
      'ripgrep/bin/linux-x64/rg'
      'tgrep/bin/linux-x64/tgrep'
    )
    copilot_os=linux
    ;;
  aarch64-apple-darwin)
    platform=darwin
    arch=arm64
    guardian=factory-desktop-guardian
    copilot_executables=(
      'prebuilds/darwin-arm64/copilot-runtime'
      'plugins/computer-use/computer-use-mcp'
      'plugins/computer-use/Copilot Computer Use.app/Contents/MacOS/Copilot Computer Use'
      'ripgrep/bin/darwin-arm64/rg'
      'tgrep/bin/darwin-arm64/tgrep'
    )
    copilot_os=darwin
    ;;
esac
cat > "$runtime/node_modules/@github/${copilot_package#@github/}/package.json" <<JSON
{"name":"$copilot_package","version":"1.0.34","license":"MIT","os":["$copilot_os"],"cpu":["$arch"]}
JSON

cat > "$scratch/fixture.rs" <<RUST
fn main() {
    print!("v24.22.3:$platform:$arch");
}
RUST
cat > "$scratch/wrong-node.rs" <<RUST
fn main() {
    print!("v24.22.3:wrong-platform:$arch");
}
RUST
fake_executable="$scratch/fake-executable"
wrong_node="$scratch/wrong-node"
if [[ $target == x86_64-pc-windows-msvc ]]; then
  fake_executable+=.exe
  wrong_node+=.exe
fi
rustc "$scratch/fixture.rs" -o "$fake_executable"
rustc "$scratch/wrong-node.rs" -o "$wrong_node"

mkdir -p -- "$(dirname -- "$runtime/$node_executable")"
cp -- "$fake_executable" "$runtime/$node_executable"
chmod +x "$runtime/$node_executable" 2>/dev/null || true
cp -- "$fake_executable" "$runtime/$guardian"
chmod +x "$runtime/$guardian" 2>/dev/null || true
cp -- "$fake_executable" "$runtime/node_modules/better-sqlite3/prebuilds/$sqlite_prebuild"
for executable in "${copilot_executables[@]}"; do
  mkdir -p -- "$(dirname -- "$runtime/node_modules/@github/${copilot_package#@github/}/$executable")"
  cp -- "$fake_executable" \
    "$runtime/node_modules/@github/${copilot_package#@github/}/$executable"
  chmod +x \
    "$runtime/node_modules/@github/${copilot_package#@github/}/$executable" \
    2>/dev/null || true
done

create_manifest() {
  node "$runtime_tool" create \
    --root "$1" \
    --target "$target" \
    --revision "$revision" \
    --built-at '2026-01-02T03:04:05.000Z'
}

assert_rejects() {
  local name=$1 expected=$2
  shift 2
  if "$@" > "$scratch/$name.log" 2>&1; then
    fail "$name was accepted"
  fi
  if ! grep -Fq "$expected" "$scratch/$name.log"; then
    cat "$scratch/$name.log" >&2
    fail "$name did not report: $expected (see $scratch/$name.log)"
  fi
}

[[ ! -e scripts/package-windows-sidecar.sh ]] ||
  fail 'obsolete Windows packager remains'
[[ ! -e scripts/check-windows-resources.sh ]] ||
  fail 'obsolete Windows resource checker remains'
bash -n scripts/package-desktop-sidecar.sh
bash -n "$checker"
grep -Fq 'export PATH="$(dirname -- "$packaged_node"):$PATH"' \
  scripts/package-desktop-sidecar.sh ||
  fail 'packager does not put the pinned Node on PATH'
grep -Fq 'NPM_CONFIG_USERCONFIG=' scripts/package-desktop-sidecar.sh ||
  fail 'packager does not isolate npm user configuration'
first_product_code=$(
  node "$runtime_tool" msi-product-code --revision "$revision"
)
second_product_code=$(
  node "$runtime_tool" msi-product-code --revision "$revision"
)
first_package_code=$(
  node "$runtime_tool" msi-package-code --revision "$revision"
)
[[ $first_product_code == "$second_product_code" &&
   $first_product_code =~ ^\{[0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}\}$ ]] ||
  fail 'MSI product code is not deterministic UUID-shaped'
grep -Fq 'Id="__FACTORY_PRODUCT_CODE__"' \
  src-tauri/app/windows/msi-per-user.wxs ||
  fail 'WiX template does not use the deterministic product-code placeholder'
grep -Fq 'Id="__FACTORY_PACKAGE_CODE__"' \
  src-tauri/app/windows/msi-per-user.wxs ||
  fail 'WiX template does not use the deterministic package-code placeholder'
grep -Fq 'msi-product-code --revision' scripts/package-desktop-sidecar.sh ||
  fail 'packager does not derive the MSI product code'
grep -Fq 'wix-resources' scripts/package-desktop-sidecar.sh ||
  fail 'packager does not replace random Tauri resource IDs'
cp src-tauri/app/windows/msi-per-user.wxs "$scratch/prepared.wxs"
node "$runtime_tool" prepare-wix-template \
  --input "$scratch/prepared.wxs" \
  --product-code "$first_product_code" \
  --package-code "$first_package_code"
grep -Fq "Id=\"$first_product_code\"" "$scratch/prepared.wxs" ||
  fail 'WiX product code was not applied'
if grep -Fq '{{resources}}' "$scratch/prepared.wxs" ||
  grep -Fq 'resource_file_ids' "$scratch/prepared.wxs"; then
  fail 'WiX default random resource generation was not removed'
fi
grep -Fq "Package Id=\"$first_package_code\"" "$scratch/prepared.wxs" ||
  fail 'WiX package code was not applied'
if [[ $target == x86_64-pc-windows-msvc ]]; then
  grep -Fq -- '-C link-arg=/Brepro' scripts/package-desktop-sidecar.sh ||
    fail 'Windows Rust linking is not reproducible'
  grep -Fq 'summary.Property(12)' scripts/package-desktop-sidecar.sh ||
    fail 'MSI summary timestamps are not normalized'
  grep -Fq 'normalize-msi-compound' scripts/package-desktop-sidecar.sh ||
    fail 'MSI compound-file timestamps are not normalized'
fi
grep -Fq 'normalize-mtimes' scripts/package-desktop-sidecar.sh ||
  fail 'packager does not normalize resource file times'
grep -Fq -- '--no-bundle' scripts/package-desktop-sidecar.sh ||
  fail 'packager does not normalize the native executable before bundling'
grep -Fq 'node_modules/@tauri-apps/cli/tauri.js bundle' \
  scripts/package-desktop-sidecar.sh ||
  fail 'Tauri bundle runs without a bundle-only build step'
grep -Fq -- '--no-binary-patching' scripts/package-desktop-sidecar.sh ||
  fail 'Tauri can change executable metadata during bundling'
grep -Fq 'cp -- package.json package-lock.json "$stage/"' \
  scripts/package-desktop-sidecar.sh ||
  fail 'packager does not stage the production lockfile for npm ci'
grep -Fq 'find "$stage/node_modules" -depth -type d -name .bin' \
  scripts/package-desktop-sidecar.sh ||
  fail 'packager does not prune nested npm binary links'
grep -Fq -- "-name '*.test.*'" scripts/package-desktop-sidecar.sh ||
  fail 'packager does not prune package test declarations'
if grep -Eq 'mapfile|readarray|-maxdepth|-mindepth' \
  scripts/package-desktop-sidecar.sh; then
  fail 'packager requires GNU-only Bash or find features'
fi
grep -Fq 'mktemp -d "$repo/.factory-desktop-package.XXXXXX"' \
  scripts/package-desktop-sidecar.sh ||
  fail 'packager scratch path is not bounded for Windows WiX'
grep -Fq 'find "$stage" -depth -type d -empty -delete' \
  scripts/package-desktop-sidecar.sh ||
  fail 'packager does not remove non-portable empty resource directories'
if [[ $target == x86_64-pc-windows-msvc ]]; then
  grep -Fq 'System32/tar.exe' scripts/package-desktop-sidecar.sh ||
    fail 'packager does not use native Windows ZIP extraction'
fi
node "$runtime_tool" validate-icons --app src-tauri/app
node "$runtime_tool" validate-targets
[[ -s src-tauri/app/windows/LICENSE-tauri-bundler-MIT.md ]] ||
  fail 'derived WiX template license notice is missing'

node --input-type=module - <<'NODE'
import { readFileSync } from 'node:fs';
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const base = read('src-tauri/app/tauri.conf.json');
const windows = read('src-tauri/app/tauri.windows.conf.json');
const macos = read('src-tauri/app/tauri.macos.conf.json');
const linux = read('src-tauri/app/tauri.linux.conf.json');
if (JSON.stringify(base.bundle.icon) !== JSON.stringify([
  'icons/32x32.png',
  'icons/128x128.png',
  'icons/128x128@2x.png',
  'icons/icon.icns',
  'icons/icon.ico',
])) throw new Error('Tauri icon set is incomplete');
if (JSON.stringify(linux.bundle.targets) !== JSON.stringify(['appimage'])) {
  throw new Error('Linux bundle target changed');
}
if (JSON.stringify(windows.bundle.targets) !== JSON.stringify(['msi'])) {
  throw new Error('Windows bundle target changed');
}
if (windows.bundle.windows?.wix?.upgradeCode !== 'd170233e-c048-5c19-9bc4-8fe8196b1eb9') {
  throw new Error('Windows MSI upgrade code is not stable');
}
if (!windows.bundle.windows?.wix?.template?.includes('per-user')) {
  throw new Error('Windows MSI is not explicitly per-user');
}
if (JSON.stringify(macos.bundle.targets) !== JSON.stringify(['dmg'])) {
  throw new Error('macOS bundle target changed');
}
if (macos.bundle.macOS?.hardenedRuntime !== true
  || macos.bundle.macOS?.minimumSystemVersion !== '11') {
  throw new Error('macOS security or minimum version changed');
}
NODE

create_manifest "$runtime"
bash "$checker" "$runtime" "$target" "$revision"
node "$runtime_tool" normalize-mtimes \
  --root "$runtime" \
  --epoch 1767527045
node "$runtime_tool" normalize-mtimes \
  --root "$runtime/$node_executable" \
  --epoch 1767527045
node --input-type=module - "$scratch/synthetic.msi" <<'NODE'
import { writeFileSync } from 'node:fs';
const bytes = Buffer.alloc(1536, 0xff);
const magic = Buffer.from('D0CF11E0A1B11AE1', 'hex');
magic.copy(bytes);
bytes.writeUInt16LE(0x003e, 24);
bytes.writeUInt16LE(0x0003, 26);
bytes.writeUInt16LE(0xfffe, 28);
bytes.writeUInt16LE(9, 30);
bytes.writeUInt16LE(6, 32);
bytes.writeUInt32LE(1, 44);
bytes.writeUInt32LE(1, 48);
bytes.writeUInt32LE(0, 76);
bytes.writeUInt32LE(0xFFFFFFFD, 512);
bytes.writeUInt32LE(0xFFFFFFFE, 516);
const name = 'Root Entry';
let offset = 1024;
for (let index = 0; index < name.length; index += 1) {
  bytes.writeUInt16LE(name.charCodeAt(index), offset + (index * 2));
}
bytes.writeUInt16LE((name.length + 1) * 2, offset + 64);
bytes[offset + 66] = 5;
bytes[offset + 67] = 0;
bytes.writeUInt32LE(0xFFFFFFFE, offset + 116);
bytes.writeBigUInt64LE(1n, offset + 100);
bytes.writeBigUInt64LE(2n, offset + 108);
writeFileSync(process.argv[2], bytes);
NODE
node "$runtime_tool" normalize-msi-compound \
  --input "$scratch/synthetic.msi" \
  --epoch 1767527045
node --input-type=module - "$scratch/synthetic.msi" <<'NODE'
import { readFileSync } from 'node:fs';
const bytes = readFileSync(process.argv[2]);
const expected = 1767527045n * 10_000_000n + 116444736000000000n;
if (bytes.readBigUInt64LE(1024 + 100) !== expected
  || bytes.readBigUInt64LE(1024 + 108) !== expected) {
  throw new Error('compound timestamps were not normalized');
}
NODE
node --input-type=module - "$runtime" <<'NODE'
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
const root = process.argv[2];
const visit = (directory) => {
  for (const name of readdirSync(directory)) {
    const full = join(directory, name);
    if (statSync(full).isDirectory()) visit(full);
    else if (Math.floor(statSync(full).mtimeMs / 1000) !== 1767527045) {
      throw new Error(`mtime was not normalized for ${full}`);
    }
  }
};
visit(root);
NODE
node "$runtime_tool" wix-resources \
  --root "$runtime" \
  --output "$scratch/resources-a.wxs"
node "$runtime_tool" wix-resources \
  --root "$runtime" \
  --output "$scratch/resources-b.wxs"
cmp "$scratch/resources-a.wxs" "$scratch/resources-b.wxs" ||
  fail 'generated WiX resource fragments are not deterministic'
grep -Fq 'ComponentGroup Id="FactoryDesktopResources"' \
  "$scratch/resources-a.wxs" ||
  fail 'generated WiX resource fragment is incomplete'
if grep -Fq 'Source="../../target/' "$scratch/resources-a.wxs"; then
  fail 'generated WiX sources depend on Candle working directory'
fi

case_dir="$scratch/cases"
mkdir -- "$case_dir"
reset_case() {
  local name=$1
  rm -rf -- "$case_dir/$name"
  cp -a -- "$runtime" "$case_dir/$name"
  printf '%s\n' "$case_dir/$name"
}

case_root=$(reset_case missing-index)
rm -- "$case_root/dist/web/index.html"
assert_rejects missing-index 'missing dist/web/index.html' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case wrong-node)
cp -- "$wrong_node" "$case_root/$node_executable"
assert_rejects wrong-node 'packaged Node runtime' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case wrong-sqlite)
rm -- "$case_root/node_modules/better-sqlite3/prebuilds/$sqlite_prebuild"
printf 'wrong' > "$case_root/node_modules/better-sqlite3/prebuilds/wrong.node"
assert_rejects wrong-sqlite 'better-sqlite3 prebuild' \
  bash "$checker" "$case_root" "$target" "$revision"

for forbidden in \
  '.env' \
  'data.sqlite' \
  'credentials.sqlite-wal' \
  'private.key' \
  'certificate.pfx' \
  'signing.p12' \
  'web/app.js.map'
do
  case_name="forbidden-$(printf '%s' "$forbidden" | tr '/.' '--')"
  case_root=$(reset_case "$case_name")
  mkdir -p -- "$(dirname -- "$case_root/$forbidden")"
  printf 'forbidden\n' > "$case_root/$forbidden"
  assert_rejects "$case_name" 'forbidden resource' \
    bash "$checker" "$case_root" "$target" "$revision"
done

case_root=$(reset_case development-dependency)
mkdir -p -- "$case_root/node_modules/vitest"
printf '{"name":"vitest","version":"5.1.1","license":"MIT"}\n' \
  > "$case_root/node_modules/vitest/package.json"
assert_rejects development-dependency 'development dependency' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case other-copilot)
mkdir -p -- "$case_root/node_modules/@github/copilot-sdk-other-platform"
printf '{"name":"@github/copilot-sdk-other-platform","version":"1.0.34","license":"MIT"}\n' \
  > "$case_root/node_modules/@github/copilot-sdk-other-platform/package.json"
assert_rejects other-copilot 'Copilot SDK package' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case missing-guardian)
rm -- "$case_root/$guardian"
assert_rejects missing-guardian 'factory-desktop-guardian' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case changed-resource)
printf '\nchanged\n' >> "$case_root/dist/web/index.html"
assert_rejects changed-resource 'resource hash mismatch' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case undeclared-executable)
rogue="$case_root/rogue"
[[ $target != x86_64-pc-windows-msvc ]] || rogue+=.exe
cp -- "$fake_executable" "$rogue"
chmod +x "$rogue" 2>/dev/null || true
assert_rejects undeclared-executable 'undeclared executable' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case secret)
printf 'ghp_abcdefghijklmnopqrstuvwxyz1234567890\n' > "$case_root/token.txt"
assert_rejects secret 'credential-like content' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case empty-directory)
mkdir -- "$case_root/empty-directory"
assert_rejects empty-directory 'empty resource directory' \
  bash "$checker" "$case_root" "$target" "$revision"

case_root=$(reset_case wrong-revision)
printf '{"revision":"%040d","builtAt":"2026-01-02T03:04:05.000Z","runUrl":null}\n' 0 \
  > "$case_root/dist/build.json"
assert_rejects wrong-revision 'build revision' \
  bash "$checker" "$case_root" "$target" "$revision"

grep -Fq '!scripts/package-desktop-sidecar.sh' .containerignore ||
  fail '.containerignore omits the desktop packager'
grep -Fq '!scripts/check-desktop-resources.sh' .containerignore ||
  fail '.containerignore omits the resource checker'
grep -Fq '!scripts/desktop-resource-manifest.mjs' .containerignore ||
  fail '.containerignore omits the resource manifest tool'

printf 'Desktop package contract tests passed for %s (%s).\n' "$target" "$bundle"
