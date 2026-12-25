#!/usr/bin/env bash
# Starts an unpacked desktop package as its owner would, and waits until the portal works in its window.
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'Starting the desktop package failed: %s\n' "$1" >&2
  exit 1
}

[[ $# -ge 1 && -d $1 ]] || fail 'Usage: desktop-start-package.sh <folder with the unpacked package>'
# It takes the same data folder as the owner's own app.
[[ ${CI:-} == true ]] || fail 'Only the workflow may do this'

# The app needs a keyring, and on Linux a screen.
if [[ ${2:-} != --prepared ]]; then
  scripts=$(dirname -- "${BASH_SOURCE[0]}")
  prepared=(bash "${BASH_SOURCE[0]}" "$(cd -- "$1" && pwd)" --prepared)
  case "$(uname -s)" in
    Linux) exec bash "$scripts/desktop-test-linux-keyring.sh" xvfb-run --auto-servernum "${prepared[@]}" ;;
    Darwin) exec bash "$scripts/desktop-test-macos-keyring.sh" "${prepared[@]}" ;;
  esac
fi

case "$(uname -s)" in
  Linux)
    program="$1/squashfs-root/AppRun"
    data=${XDG_DATA_HOME:-$HOME/.local/share}
    ;;
  Darwin)
    # Otherwise macOS would call a downloaded copy damaged. This one never gets the mark of a download.
    codesign --verify --deep --strict "$1/Software Factory.app" ||
      fail "The app's signature doesn't cover all of it"
    program="$1/Software Factory.app/Contents/MacOS/software-factory"
    data="$HOME/Library/Application Support"
    ;;
  MINGW* | MSYS*)
    program="$1/software-factory.exe"
    data=$(cygpath -u "$LOCALAPPDATA")
    ;;
  *) fail 'This host has no desktop package' ;;
esac
log="$data/dev.arolariu.softwarefactory/telemetry/desktop.log"
[[ ! -e $log ]] || fail "An app has run here before, see $log"

output=$(mktemp)
"$program" >"$output" 2>&1 &
app=$!
trap 'kill "$app" 2>/dev/null || :; wait "$app" 2>/dev/null || :; rm -f -- "$output"' EXIT
for ((second = 0; second < 90; second++)); do
  if grep -qF 'The portal works.' "$log" 2>/dev/null; then
    cat -- "$log"
    exit 0
  fi
  kill -0 "$app" 2>/dev/null || break
  sleep 1
done
# Without a log, only its output can say why.
cat -- "$log" "$output" >&2 || :
fail "The portal didn't work within $second seconds"
