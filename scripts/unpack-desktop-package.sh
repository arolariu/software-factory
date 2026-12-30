#!/usr/bin/env bash
# Unpacks a finished desktop package as its owner would, and prints the folder of its server.
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'Unpacking the desktop package failed: %s\n' "$1" >&2
  exit 1
}

[[ $# == 2 ]] || fail 'Usage: unpack-desktop-package.sh <folder with the package> <new folder>'
mkdir -- "$2"
packages=$(cd -- "$1" && pwd)
unpacked=$(cd -- "$2" && pwd)
node_executable=bin/node

find_package() {
  local package
  package=$(find "$packages" -maxdepth 1 -type f -iname "*.$1" -print -quit)
  [[ -n $package ]] || fail "There is no .$1 in $packages"
  printf '%s' "$package"
}

case "$(uname -s)" in
  Linux)
    package=$(find_package AppImage)
    chmod +x -- "$package"
    (cd "$unpacked" && "$package" --appimage-extract >/dev/null)
    ;;
  Darwin)
    package=$(find_package dmg)
    volume=$(mktemp -d "${TMPDIR:-/tmp}/desktop-package.XXXXXX")
    hdiutil attach -quiet -nobrowse -readonly -mountpoint "$volume" "$package"
    cp -R -- "$volume"/*.app "$unpacked/"
    # Something else can still be looking at it, such as Spotlight.
    hdiutil detach -quiet "$volume" || hdiutil detach -quiet -force "$volume"
    ;;
  MINGW* | MSYS*)
    node_executable=node.exe
    # This installs the app for real, in place of the owner's own.
    [[ ${CI:-} == true ]] || fail 'On Windows, only the workflow may do this'
    package=$(find_package exe)
    # An older version is there already. What only that one had has to go.
    mkdir -- "$unpacked/runtime"
    printf '{}' > "$unpacked/runtime/runtime.json"
    printf '' > "$unpacked/runtime/older.js"
    MSYS2_ARG_CONV_EXCL='*' "$package" /S "/D=$(cygpath -w "$unpacked")"
    [[ ! -e $unpacked/runtime/older.js ]] ||
      fail 'The installer leaves files of an older version behind'
    ;;
  *) fail 'This host has no desktop package' ;;
esac

runtime=$(find "$unpacked" -type f -name runtime.json -print -quit)
[[ -s $runtime ]] || fail 'The package has no server'
runtime=$(dirname -- "$runtime")
# Exercise the installed runtime, not the pre-bundle stage. Stdout is the
# single path consumed by the supervisor checks.
scripts=$(dirname -- "${BASH_SOURCE[0]}")
"$runtime/$node_executable" --version >/dev/null || fail 'The unpacked Node runtime could not start'
"$runtime/$node_executable" "$scripts/verify-parser-runtime.mjs" "$runtime/dist" ||
  fail 'The unpacked parser runtime is missing or includes development assets'
"$runtime/$node_executable" "$scripts/smoke-embedding.mjs" \
  "$runtime/dist/server/core/composition/embeddings.js" "$runtime" >&2 ||
  fail 'The unpacked offline encoder failed'
if command -v cygpath >/dev/null; then
  runtime=$(cygpath -m "$runtime")
fi
printf '%s\n' "$runtime"
