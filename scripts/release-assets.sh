#!/usr/bin/env bash
# Prepares the files of a release: names each system's package after the release, then writes the update file and the checksums.
# Usage: bash scripts/release-assets.sh stage <version> <target> <package-dir> <out-dir>
#        bash scripts/release-assets.sh manifest <version> <assets-dir> [--base-url <url>]
# The version is three numbers, like 0.4.0, without a leading v.
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'Release assets failed: %s\n' "$1" >&2
  exit 1
}

usage() {
  fail 'Usage: release-assets.sh stage <version> <target> <package-dir> <out-dir> | manifest <version> <assets-dir> [--base-url <url>]'
}

check_version() {
  [[ $1 =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] ||
    fail "The version must be three numbers like 0.4.0, without a leading v or a suffix (got '$1')."
}

targets='x86_64-unknown-linux-gnu x86_64-pc-windows-msvc aarch64-apple-darwin'

# Sets the names that a target's package has in a release, and the key that the update file files it under.
names_of() {
  case $1 in
    x86_64-unknown-linux-gnu) platform=linux arch=x64 key=linux-x86_64 extension=AppImage ;;
    x86_64-pc-windows-msvc) platform=windows arch=x64 key=windows-x86_64 extension=exe ;;
    aarch64-apple-darwin) platform=macos arch=arm64 key=darwin-aarch64 extension=app.tar.gz ;;
    *) fail "Unknown desktop target $1" ;;
  esac
}

# Sets `picked` to the one file in a folder that ends in `.<extension>`.
pick() {
  picked=
  local count=0 file
  for file in "$1"/*."$2"; do
    [[ -f $file ]] || continue
    picked=$file
    count=$((count + 1))
  done
  [[ $count == 1 ]] || fail "Expected one .$2 package in $1 and found $count."
}

stage() {
  [[ $# -eq 4 ]] || usage
  local version=$1 target=$2 from=$3 to=$4
  check_version "$version"
  names_of "$target"
  local name="software-factory_${version}_${platform}_${arch}"

  pick "$from" "$extension"
  local package=$picked
  [[ -s $package.sig ]] ||
    fail "${package##*/} has no signature. Package it with FACTORY_SIGN_UPDATE=1 so that Tauri writes ${package##*/}.sig."
  # The app refuses a signature that doesn't say which version it was made for, so every release would be refused.
  node - "$package.sig" "$version" <<'NODE' || exit 1
const { readFileSync } = require('node:fs');
const [file, version] = process.argv.slice(2);
const text = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64').toString('utf8');
const comment = text.split('\n').find((line) => line.startsWith('trusted comment: ')) ?? '';
const field = comment.split('\t').find((part) => part.startsWith('version:'));
const signed = field === undefined ? null : field.slice('version:'.length).replace(/^v/, '');
if (signed !== version) {
  const name = file.split(/[\\/]/).at(-1);
  const said = signed === null ? 'no version' : `version ${signed}`;
  process.stderr.write(`Release assets failed: ${name} is not signed for version ${version}, it records ${said}. The Tauri CLI has to record the version, or every installed app refuses the update.\n`);
  process.exit(1);
}
NODE
  # The DMG is for a first install by hand. The updater installs the app archive.
  local dmg=
  if [[ $platform == macos ]]; then
    pick "$from" dmg
    dmg=$picked
  fi

  mkdir -p -- "$to"
  cp -- "$package" "$to/$name.$extension"
  cp -- "$package.sig" "$to/$name.$extension.sig"
  if [[ -n $dmg ]]; then cp -- "$dmg" "$to/$name.dmg"; fi
}

manifest() {
  [[ $# -ge 2 ]] || usage
  local version=$1 dir=$2
  shift 2
  local base="https://github.com/arolariu/software-factory/releases/download/v$version"
  if [[ $# -gt 0 ]]; then
    [[ $# -eq 2 && $1 == --base-url && -n $2 ]] || usage
    base=${2%/}
  fi
  check_version "$version"
  [[ -d $dir ]] || fail "$dir is not a folder."

  local entries= target
  for target in $targets; do
    names_of "$target"
    entries="$entries ${key}=software-factory_${version}_${platform}_${arch}.${extension}"
  done

  # Nothing is written unless every system has a package and a signature: the updater rejects a file with a bad entry.
  node - "$dir" "$version" "$base" $entries <<'NODE'
const { createHash } = require('node:crypto');
const { existsSync, readFileSync, readdirSync, statSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const [dir, version, base, ...entries] = process.argv.slice(2);
const refuse = (message) => {
  process.stderr.write(`Release assets failed: ${message}\n`);
  process.exit(1);
};
const platforms = {};
for (const entry of entries) {
  const [key, file] = entry.split('=');
  if (!existsSync(join(dir, file))) refuse(`${file} is missing from ${dir}.`);
  if (!existsSync(join(dir, `${file}.sig`))) refuse(`${file}.sig is missing from ${dir}.`);
  const signature = readFileSync(join(dir, `${file}.sig`), 'utf8').trim();
  if (signature === '') refuse(`${file}.sig is empty.`);
  platforms[key] = { signature, url: `${base}/${file}` };
}
const latest = { version, pub_date: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), platforms };
const sums = readdirSync(dir)
  .filter((name) => name !== 'latest.json' && name !== 'SHA256SUMS' && statSync(join(dir, name)).isFile())
  .sort()
  .map((name) => `${createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')}  ${name}`);
writeFileSync(join(dir, 'SHA256SUMS'), `${sums.join('\n')}\n`);
writeFileSync(join(dir, 'latest.json'), `${JSON.stringify(latest, null, 2)}\n`);
NODE
}

case ${1:-} in
  stage) shift; stage "$@" ;;
  manifest) shift; manifest "$@" ;;
  *) usage ;;
esac
