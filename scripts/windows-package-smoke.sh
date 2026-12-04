#!/usr/bin/env bash
set -euo pipefail

fail() { printf 'Windows package smoke failed: %s\n' "$1" >&2; exit 1; }

[[ $# == 1 ]] || fail 'Usage: windows-package-smoke.sh <NSIS installer>'
[[ $(uname -s) == MINGW* && $(uname -m) == x86_64 ]] || fail 'Use native Windows x64 Git Bash.'
installer=$(realpath -e -- "$(cygpath -u "$1")")
[[ $installer == *.exe ]] || fail 'expected an NSIS executable'

smoke=$(mktemp -d -- "${TMPDIR:-/tmp}/factory-package-smoke.XXXXXX")
install="$smoke/install"
trap 'rm -rf -- "$smoke"' EXIT
install_windows=$(cygpath -w "$install")
"$installer" /S "/D=$install_windows"
[[ -d $install ]] || fail 'installer did not create the per-user target'

runtime=$(find "$install" -type f -name node.exe -printf '%h\n' -quit)
[[ -n $runtime ]] || fail 'installed runtime does not contain node.exe'
for required in \
  dist/build.json dist/server/management/desktop-sidecar.js \
  node_modules/better-sqlite3/prebuilds/win32-x64.node licenses/node/LICENSE \
  resources.paths resources.sha256
do
  [[ -e $runtime/$required ]] || fail "missing installed $required"
done
(cd "$runtime" && sha256sum --check resources.sha256 >/dev/null)
(
  cd "$runtime"
  actual=$(mktemp)
  find . -mindepth 1 \( -type d -o -type f \) ! -path ./resources.paths ! -path ./resources.sha256 \
    -printf '%y %p\0' | sort -z > "$actual"
  cmp -- resources.paths "$actual" 2>/dev/null ||
    {
      rm -- "$actual"
      exit 1
    }
  rm -- "$actual"
) || fail 'installed resource tree differs from recursive manifest'

(
  cd "$runtime"
  ./node.exe --input-type=module -e '
    import { openDatabase } from "./dist/server/persistence/open.js";
    import { migrate, hasCurrentSchema } from "./dist/server/persistence/migrations.js";
    import { openCredentialVault } from "./dist/server/identity/credentials.js";
    const app = openDatabase("./package-smoke.sqlite");
    try { migrate(app); if (!hasCurrentSchema(app)) throw new Error("missing schema"); }
    finally { app.close(); }
    const vault = openCredentialVault("./package-credentials.sqlite", Buffer.alloc(32, 3));
    vault.close();
  '
)
app=$(find "$install" -type f -iname software-factory.exe -print -quit)
[[ -n $app ]] || fail 'installed Tauri executable is missing'
marker="$smoke/ready"
marker_windows=$(cygpath -w "$marker")
FACTORY_DESKTOP_SMOKE_READY_FILE="$marker_windows" "$app" &
app_pid=$!
deadline=$((SECONDS + 15))
while (( SECONDS < deadline )); do
  if [[ -f $marker ]]; then
    kill -0 "$app_pid" 2>/dev/null ||
      fail 'installed Tauri application exited after readiness'
    break
  fi
  kill -0 "$app_pid" 2>/dev/null ||
    fail 'installed Tauri application exited before readiness'
  sleep 0.1
done
[[ -f $marker ]] || {
  taskkill.exe //PID "$app_pid" //T //F >/dev/null 2>&1 || true
  fail 'installed Tauri application did not report readiness'
}
taskkill.exe //PID "$app_pid" //T //F >/dev/null 2>&1 || true
wait "$app_pid" 2>/dev/null || true
find "$smoke" -type f \( -name '*.sqlite*' -o -name '*.key' -o -name '*.pfx' \) -delete
printf 'Windows package smoke passed for %s\n' "$installer"
