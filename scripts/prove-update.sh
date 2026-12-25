#!/usr/bin/env bash
# The update gate of a release. It installs the old build of the product as an owner would, lets it update itself
# from a copy of the release's files on a loopback address, and reads what the app logged. Twice:
# first with a package that has one byte flipped, which the signature check must refuse and leave the app as it was,
# then with the real package, which must install, start as the new version and leave the data alone.
# Usage: bash scripts/prove-update.sh <target> <old-package-dir> <new-assets-dir>
#        bash scripts/prove-update.sh --check-log <updated|refused> <old-version> <new-version> <log-file> [--without-portal]
# The old package is built from the same commit with FACTORY_UPDATE_PROOF=1, at version 0.0.0. The assets are what
# `release-assets.sh stage` made for all three systems. Only the workflow may run this: the app takes the data folder
# of the one that is installed.
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'Update proof failed: %s\n' "$1" >&2
  exit 1
}

usage() {
  fail 'Usage: prove-update.sh <target> <old-package-dir> <new-assets-dir> | --check-log <updated|refused> <old-version> <new-version> <log-file> [--without-portal]'
}

# Succeeds if the log has each line, in this order, and says which one is missing if not.
expect_in_order() {
  local log=$1 missing
  shift
  # The lines go through the environment: macOS's awk refuses a newline in an `-v` value.
  missing=$(WANTED=$(printf '%s\n' "$@") awk '
    BEGIN { count = split(ENVIRON["WANTED"], want, "\n"); at = 1 }
    at <= count && index($0, want[at]) > 0 { at++ }
    END { if (at <= count) print want[at] }
  ' "$log")
  [[ -z $missing ]] || fail "The log has no \"$missing\" where it should be. The app's log follows.
$(cat -- "$log")"
}

# Fails if the log has a line with this text.
forbid() {
  local found
  found=$(grep -F -- "$2" "$1" | head -n 1 || true)
  [[ -z $found ]] || fail "The log has a line that must not be there: $found"
}

# What the log of one run of the old app has to say. The new version of a Mac can't get its portal to work,
# because the system asks for the keychain password after an update and nobody answers here, so on a Mac the
# check can stop at the start of the new version.
check_log() {
  local mode=${1:-} old=${2:-} new=${3:-} log=${4:-}
  [[ -n $old && -n $new && -f $log ]] || usage
  case $mode in
    updated)
      local -a wanted=("Software Factory $old started." 'The portal works.' "The update proof starts the update to $new."
        "The update to $new is installing." "Software Factory $new started.")
      [[ ${5:-} == --without-portal ]] || wanted+=('The portal works.')
      forbid "$log" "The update didn't"
      expect_in_order "$log" "${wanted[@]}"
      ;;
    refused)
      forbid "$log" 'is installing.'
      forbid "$log" "Software Factory $new started."
      expect_in_order "$log" "Software Factory $old started." 'The portal works.' "The update proof starts the update to $new." \
        "The update didn't download: Signature."
      ;;
    *) usage ;;
  esac
}

if [[ ${1:-} == --check-log ]]; then
  shift
  check_log "$@"
  exit 0
fi

[[ $# -eq 3 ]] || usage
[[ ${CI:-} == true ]] || fail 'Only the workflow may do this'
target=$1
[[ -d $2 && -d $3 ]] || fail "$2 and $3 must be folders"
old_packages=$(cd -- "$2" && pwd)
new_assets=$(cd -- "$3" && pwd)
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

# The app needs a keyring, and on Linux a screen.
if [[ ${FACTORY_PROVE_PREPARED:-} != 1 ]]; then
  export FACTORY_PROVE_PREPARED=1
  case "$(uname -s)" in
    Linux) exec bash "$scripts/desktop-test-linux-keyring.sh" xvfb-run --auto-servernum bash "$scripts/prove-update.sh" "$target" "$old_packages" "$new_assets" ;;
    Darwin) exec bash "$scripts/desktop-test-macos-keyring.sh" bash "$scripts/prove-update.sh" "$target" "$old_packages" "$new_assets" ;;
  esac
fi

old_version=0.0.0
port=18765
base="http://127.0.0.1:$port"
case "$(uname -s):$target" in
  Linux:x86_64-unknown-linux-gnu)
    platform=linux arch=x64 extension=AppImage
    data=${XDG_DATA_HOME:-$HOME/.local/share}
    ;;
  MINGW*:x86_64-pc-windows-msvc | MSYS*:x86_64-pc-windows-msvc)
    platform=windows arch=x64 extension=exe
    data=$(cygpath -u "$LOCALAPPDATA")
    ;;
  Darwin:aarch64-apple-darwin)
    platform=macos arch=arm64 extension=app.tar.gz
    data="$HOME/Library/Application Support"
    ;;
  *) fail "$target can only be proved on its own system" ;;
esac
log="$data/dev.arolariu.softwarefactory/telemetry/desktop.log"
[[ ! -e $log ]] || fail "An app has run here before, see $log"

# The release's package for this system, and the version that it is.
package=
for candidate in "$new_assets"/software-factory_*_"${platform}_${arch}.${extension}"; do
  [[ -f $candidate ]] || continue
  [[ -z $package ]] || fail "There is more than one ${platform} package in $new_assets"
  package=$candidate
done
[[ -n $package ]] || fail "There is no ${platform} package in $new_assets"
package_name=${package##*/}
new_version=${package_name#software-factory_}
new_version=${new_version%%_*}

work=$(mktemp -d)
app=
server=
program=
stop_app() {
  [[ -z $app ]] || { kill "$app" 2> /dev/null || :; wait "$app" 2> /dev/null || :; }
  app=
}
stop_server() {
  [[ -z $server ]] || { kill "$server" 2> /dev/null || :; wait "$server" 2> /dev/null || :; }
  server=
}
finish() {
  local status=$?
  trap - EXIT
  stop_app
  stop_server
  if [[ $status != 0 ]]; then
    echo '--- the log of the app' >&2
    cat -- "$log" >&2 2> /dev/null || :
    echo '--- what the app printed' >&2
    cat -- "$work/app.out" >&2 2> /dev/null || :
  fi
  rm -rf -- "$work" 2> /dev/null || :
  exit "$status"
}
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Installs the old build where the owner's app would be, and replaceable by an update.
mkdir -- "$work/app"
case $platform in
  linux)
    old_package=$(find "$old_packages" -maxdepth 1 -type f -name '*.AppImage' -print -quit)
    [[ -n $old_package ]] || fail "There is no .AppImage in $old_packages"
    program="$work/app/Software Factory.AppImage"
    cp -- "$old_package" "$program"
    chmod +x -- "$program"
    # The runner has no FUSE. The AppImage still knows its own file, which is what an update replaces.
    export APPIMAGE_EXTRACT_AND_RUN=1
    ;;
  windows)
    rmdir -- "$work/app"
    bash "$scripts/unpack-desktop-package.sh" "$old_packages" "$work/app" > /dev/null
    program="$work/app/software-factory.exe"
    ;;
  macos)
    rmdir -- "$work/app"
    bash "$scripts/unpack-desktop-package.sh" "$old_packages" "$work/app" > /dev/null
    program="$work/app/Software Factory.app/Contents/MacOS/software-factory"
    ;;
esac
[[ -f $program ]] || fail 'The old app is not where it was installed'

sha256_file() {
  node -e '
    const { createHash } = require("node:crypto");
    const { readFileSync } = require("node:fs");
    process.stdout.write(createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"));
  ' "$1"
}

# Serves the files of the release on the loopback address, from the first of the folders that has the file.
serve() {
  stop_server
  node - "$port" "$@" > "$work/server.out" 2>&1 <<'NODE' &
const http = require('node:http');
const { existsSync, statSync, createReadStream } = require('node:fs');
const { basename, join } = require('node:path');
const [port, ...folders] = process.argv.slice(2);
http.createServer((request, response) => {
  const name = basename(decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname));
  const file = folders.map((folder) => join(folder, name)).find((path) => existsSync(path) && statSync(path).isFile());
  if (file === undefined) {
    response.writeHead(404);
    response.end();
    return;
  }
  response.writeHead(200, { 'content-length': statSync(file).size, 'content-type': 'application/octet-stream' });
  createReadStream(file).pipe(response);
}).listen(Number(port), '127.0.0.1');
NODE
  server=$!
  local attempt
  for ((attempt = 0; attempt < 100; attempt++)); do
    if curl --silent --fail --output /dev/null "$base/latest.json"; then return 0; fi
    sleep 0.2
  done
  fail 'The loopback server did not start'
}

# The log of the run that is under way: what comes after the lines of the runs before it.
mark=0
await() {
  local mode=$1 seconds=$2 second
  shift 2
  for ((second = 0; second < seconds; second++)); do
    tail -n +"$((mark + 1))" "$log" > "$work/run.log" 2> /dev/null || :
    if (check_log "$mode" "$old_version" "$new_version" "$work/run.log" "$@") > /dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  tail -n +"$((mark + 1))" "$log" > "$work/run.log" 2> /dev/null || :
  check_log "$mode" "$old_version" "$new_version" "$work/run.log" "$@"
}

start_app() {
  FACTORY_PROOF_UPDATE=$new_version "$program" >> "$work/app.out" 2>&1 &
  app=$!
}

# The row that names this installation. An update must not make it a new one.
instance_row() {
  local db copy attempt row
  db=$(find "$data/dev.arolariu.softwarefactory" -type f -name factory.sqlite -print -quit 2> /dev/null || true)
  [[ -n $db ]] || fail "The app has no factory.sqlite under $data"
  copy="$work/db-copy"
  for ((attempt = 0; attempt < 5; attempt++)); do
    rm -rf -- "$copy"
    mkdir -- "$copy"
    cp -- "$db"* "$copy/"
    if row=$(node --no-warnings -e '
      const { DatabaseSync } = require("node:sqlite");
      const database = new DatabaseSync(process.argv[1], { readOnly: true });
      const row = database.prepare("SELECT instance_id, device_label FROM factory_instance WHERE singleton = 1").get();
      process.stdout.write(JSON.stringify(row ?? null));
    ' "$copy/factory.sqlite" 2> /dev/null) && [[ $row != null ]]; then
      printf '%s' "$row"
      return 0
    fi
    sleep 1
  done
  fail 'The app has no factory_instance row'
}

echo "Proving the update of $platform from $old_version to $new_version."
bash "$scripts/release-assets.sh" manifest "$new_version" "$new_assets" --base-url "$base"

echo '--- a package with one byte flipped must be refused'
mkdir -- "$work/bad"
node - "$package" "$work/bad/$package_name" <<'NODE'
const { readFileSync, writeFileSync } = require('node:fs');
const [input, output] = process.argv.slice(2);
const bytes = readFileSync(input);
bytes[Math.floor(bytes.length / 2)] ^= 0xff;
writeFileSync(output, bytes);
NODE
installed_before=$(sha256_file "$program")
serve "$work/bad" "$new_assets"
start_app
await refused 150
kill -0 "$app" 2> /dev/null || fail 'The app ended when the update was refused'
[[ $(sha256_file "$program") == "$installed_before" ]] || fail 'The refused update changed the installed app'
row_before=$(instance_row)
stop_app
stop_server
mark=$(($(wc -l < "$log")))

echo '--- the real package must install, and the new version must start'
serve "$new_assets"
start_app
without_portal=()
[[ $platform != macos ]] || without_portal=(--without-portal)
await updated 300 ${without_portal[@]+"${without_portal[@]}"}
[[ $(instance_row) == "$row_before" ]] || fail 'The update changed the factory_instance row'

printf 'The update of %s from %s to %s works.\n' "$platform" "$old_version" "$new_version"
