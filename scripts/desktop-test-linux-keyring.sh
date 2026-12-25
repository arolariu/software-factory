#!/usr/bin/env bash
# Runs a command in a D-Bus session of its own, with an unlocked keyring. Both are gone afterwards.
set -euo pipefail
export LC_ALL=C

[[ $(uname -s) == Linux && $# -gt 0 ]] ||
  { echo 'Usage, on Linux: desktop-test-linux-keyring.sh <command>' >&2; exit 1; }
if [[ ${1:-} != --in-session ]]; then
  exec dbus-run-session -- bash "${BASH_SOURCE[0]}" --in-session "$@"
fi
shift

scratch=$(mktemp -d "${RUNNER_TEMP:-/tmp}/desktop-keyring-test.XXXXXX")
# What the command started may still write there, and that mustn't fail a command that worked.
trap 'rm -rf -- "$scratch" || :' EXIT
export XDG_RUNTIME_DIR="$scratch/runtime" XDG_DATA_HOME="$scratch/data"
install -d -m 700 "$XDG_RUNTIME_DIR"
install -d "$XDG_DATA_HOME"

printf 'factory-ci-keyring\n' | gnome-keyring-daemon --login
eval "$(gnome-keyring-daemon --start --components=secrets)"
for ((attempt = 0; attempt < 100; attempt++)); do
  [[ -S $XDG_RUNTIME_DIR/keyring/control ]] && break
  sleep 0.05
done
[[ -S $XDG_RUNTIME_DIR/keyring/control ]] ||
  { echo 'The keyring did not start' >&2; exit 1; }

"$@"
