#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'Desktop release staging failed: %s\n' "$1" >&2
  exit 1
}

[[ $# == 3 ]] ||
  fail 'Usage: stage-desktop-release-assets.sh <artifacts> <output> <revision>'
artifacts=$1
output=$2
revision=$3
case "$output" in
  ''|/|.|..) fail "Unsafe staging output path: $output" ;;
esac
repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
rm -rf -- "$output"
mkdir -p -- "$output"
seen=0

stage_platform() {
  local directory=$1 target=$2 platform=$3 arch=$4 extension=$5
  local package
  package=$(
    find "$directory" -maxdepth 1 -type f -name "*.$extension" -print -quit
  )
  [[ -n $package && $(find "$directory" -maxdepth 1 -type f -name "*.$extension" | wc -l) == 1 ]] ||
    fail "Expected one .$extension package in $directory"
  node "$repo/scripts/desktop-release-evidence.mjs" verify \
    --target "$target" \
    --package "$package"
  package_sha256=$(sha256sum "$package" | awk '{print $1}')
  node --input-type=module - \
    "$directory/desktop-smoke.json" \
    "$directory/desktop-e2e.json" \
    "$target" \
    "$package_sha256" \
    "$revision" <<'NODE'
import { readFileSync } from 'node:fs';
const [
  evidencePath,
  e2ePath,
  target,
  packageSha256,
  revision,
] = process.argv.slice(2);
const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
const requiredCases = [
  'clean_install',
  'exact_package_digest',
  'exact_installed_resources',
  'first_launch',
  'native_webview_fastify_portal',
  'ordinary_browser_rejection',
  'direct_sidecar_rejection',
  'process_hierarchy',
  'second_launch_rejection',
  'normal_close',
  'forced_native_exit',
  'unexpected_sidecar_exit',
  'cleanup',
  'restart_persistence',
  'missing_key_fail_closed',
  'upgrade',
  'uninstall',
];
const caseNames = Object.keys(evidence.cases ?? {}).sort();
if (
  evidence.schemaVersion !== 2
  || evidence.kind !== 'desktop-smoke'
  || evidence.mode !== 'production'
  || evidence.target !== target
  || evidence.package?.sha256 !== packageSha256
  || caseNames.join('\0') !== requiredCases.sort().join('\0')
  || Object.values(evidence.cases ?? {}).some((entry) => (
    entry?.status !== 'pass'
    && !(entry?.status === 'not-applicable' && entry?.applicable === false)
  ))
) {
  throw new Error('Signed package does not have complete native smoke evidence');
}
const e2e = JSON.parse(readFileSync(e2ePath, 'utf8'));
const journeys = [
  'renders_the_packaged_Fastify_origin',
  'reaches_health_through_the_native_proxy',
  'keeps_the_channel_out_of_page_state',
  'reports_expected_api_errors',
  'rejects_native_capability_access',
  'supervises_guardian_and_node_children',
];
if (
  e2e.schemaVersion !== 1
  || e2e.kind !== 'desktop-e2e'
  || e2e.mode !== 'e2e'
  || e2e.target !== target
  || e2e.revision !== revision
  || e2e.status !== 'pass'
  || e2e.journeys?.length !== journeys.length
  || journeys.some((name, index) => (
    e2e.journeys[index]?.name !== name
    || e2e.journeys[index]?.status !== 'pass'
  ))
) {
  throw new Error('Signed package does not have complete installed-app E2E evidence');
}
NODE
  evidence_revision=$(
    node --input-type=module - "$directory/build-evidence.json" <<'NODE'
import { readFileSync } from 'node:fs';
process.stdout.write(JSON.parse(readFileSync(process.argv[2], 'utf8')).revision);
NODE
  )
  [[ $evidence_revision == "$revision" ]] ||
    fail "Package in $directory is not for revision $revision"
  cp -- "$package" "$output/"
  prefix="desktop-$platform-$arch"
  for name in \
    build-evidence.json \
    package.sha256 \
    resources.paths \
    resources.sha256 \
    runtime-manifest.json \
    desktop-smoke.json \
    desktop-e2e.json \
    release-signature.json
  do
    [[ -f $directory/$name ]] || fail "$directory is missing $name"
    cp -- "$directory/$name" "$output/$prefix-$name"
  done
  if [[ $platform == linux ]]; then
    [[ -f $package.asc ]] || fail "$package is missing its GPG signature"
    cp -- "$package.asc" "$output/"
    cp -- \
      "$directory/desktop-release-signing-public-key.asc" \
      "$output/desktop-release-signing-public-key.asc"
  fi
  seen=$((seen + 1))
}

for directory in "$artifacts"/release-*; do
  [[ -d $directory ]] || continue
  case "$(basename -- "$directory")" in
    release-linux)
      stage_platform "$directory" \
        x86_64-unknown-linux-gnu linux x64 AppImage
      ;;
    release-windows)
      stage_platform "$directory" \
        x86_64-pc-windows-msvc windows x64 msi
      ;;
    release-macos)
      stage_platform "$directory" \
        aarch64-apple-darwin macos arm64 dmg
      ;;
    *) fail "Unexpected release artifact directory $directory" ;;
  esac
done

[[ $seen == 3 ]] || fail "Expected three platform artifact sets, found $seen"
duplicate_names=$(
  find "$output" -maxdepth 1 -type f -printf '%f\n' |
    sort |
    uniq -d
)
[[ -z $duplicate_names ]] ||
  fail "Duplicate release asset names: $duplicate_names"
find "$output" -maxdepth 1 -type f -print -quit |
  grep -q . || fail 'No release assets were staged'
