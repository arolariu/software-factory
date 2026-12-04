#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() { printf 'Invalid Windows resources: %s\n' "$1" >&2; exit 1; }

[[ $# == 2 ]] || fail 'Usage: check-windows-resources.sh <runtime directory> <revision>'
root=$(realpath -e -- "$1")
revision=$2
[[ $revision =~ ^[0-9a-f]{40}$ ]] || fail 'revision'

mapfile -t top < <(find "$root" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort)
expected=(dist licenses node.exe node_modules package.json resources.paths resources.sha256)
[[ ${#top[@]} == ${#expected[@]} ]] || fail 'unexpected top-level entries'
for index in "${!expected[@]}"; do
  [[ ${top[$index]} == "${expected[$index]}" ]] || fail "top-level entry ${top[$index]}"
done

for required in \
  dist/build.json dist/web/index.html dist/web/assets \
  dist/server/management/desktop-sidecar.js \
  dist/server/persistence/001-foundation.sql dist/server/persistence/002-identity.sql \
  dist/server/persistence/003-repository-sync.sql dist/server/persistence/004-management.sql \
  dist/server/persistence/005-management-authorization.sql \
  dist/server/persistence/006-task-observations.sql \
  dist/server/persistence/007-supervised-starts.sql \
  dist/server/persistence/008-task-controls.sql dist/server/persistence/009-task-sdk-usage.sql \
  dist/server/persistence/010-task-start-options.sql dist/server/persistence/011-team-runs.sql \
  dist/server/persistence/012-capability-stores.sql \
  licenses/node/LICENSE node.exe node_modules/better-sqlite3/prebuilds/win32-x64.node package.json
do
  [[ -e $root/$required ]] || fail "missing $required"
done
[[ -s $root/dist/web/index.html ]] || fail 'empty portal index'
find "$root/dist/web/assets" -type f -print -quit | grep -q . || fail 'empty portal assets'
[[ $(find "$root/node_modules" -type f -iname '*.node' | wc -l) -gt 0 ]] || fail 'missing native modules'
[[ $(find "$root/node_modules/better-sqlite3/prebuilds" -maxdepth 1 -type f | wc -l) == 1 ]] ||
  fail 'unexpected better-sqlite3 prebuilds'
if find "$root/node_modules" -type f -name '*.node' -printf '%P\n' |
  grep -Eq 'linux|darwin|arm64|musl'; then
  fail 'unexpected non-Windows native module'
fi
copilot_root="$root/node_modules/@github/copilot-sdk-win32-x64"
for executable in \
  prebuilds/win32-x64/copilot-runtime.exe plugins/computer-use/computer-use-mcp.exe \
  plugins/computer-use/CopilotComputerUse.exe ripgrep/bin/win32-x64/rg.exe \
  tgrep/bin/win32-x64/tgrep.exe
do
  [[ -f $copilot_root/$executable ]] || fail "missing Copilot executable $executable"
done
while IFS= read -r -d '' executable; do
  relative=${executable#"$root/"}
  case "$relative" in
    node.exe | \
    node_modules/@github/copilot-sdk-win32-x64/prebuilds/win32-x64/copilot-runtime.exe | \
    node_modules/@github/copilot-sdk-win32-x64/plugins/computer-use/computer-use-mcp.exe | \
    node_modules/@github/copilot-sdk-win32-x64/plugins/computer-use/CopilotComputerUse.exe | \
    node_modules/@github/copilot-sdk-win32-x64/ripgrep/bin/win32-x64/rg.exe | \
    node_modules/@github/copilot-sdk-win32-x64/tgrep/bin/win32-x64/tgrep.exe) ;;
    *) fail "unexpected executable $relative" ;;
  esac
done < <(find "$root" -type f -iname '*.exe' -print0)
[[ $(cd "$root" && ./node.exe -p '`${process.version}:${process.platform}:${process.arch}`') \
  == 'v24.22.3:win32:x64' ]] || fail 'wrong packaged Node runtime'
[[ -s $root/resources.paths ]] || fail 'missing recursive resource manifest'

forbidden=$(find "$root" -type f \( -name '*.map' -o -name '.env' -o -name '.env.*' -o -name '*.sqlite' \
  -o -name '*.sqlite-*' -o -name '*.key' -o -name '*.pfx' -o -name '*.p12' \) -print -quit)
[[ -z $forbidden ]] || fail "forbidden file ${forbidden#"$root/"}"
if grep -RIlE --exclude=resources.sha256 --exclude=resources.paths \
  '(-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----|gh[opusr]_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})' \
  "$root" | grep -q .; then
  fail 'credential-like content'
fi
grep -Eq '"revision":"[0-9a-f]{40}"' "$root/dist/build.json" || fail 'missing build revision'
grep -Fq "\"revision\":\"$revision\"" "$root/dist/build.json" || fail 'wrong build revision'

(
  cd "$root"
  ./node.exe --input-type=module -e '
    import { openDatabase } from "./dist/server/persistence/open.js";
    import { hasCurrentSchema, migrate } from "./dist/server/persistence/migrations.js";
    import { openCredentialVault } from "./dist/server/identity/credentials.js";
    const factory = openDatabase("./factory-smoke.sqlite");
    try {
      migrate(factory);
      if (!hasCurrentSchema(factory)) throw new Error("Missing Factory schema.");
    } finally { factory.close(); }
    const credentials = openCredentialVault("./credentials-smoke.sqlite", Buffer.alloc(32, 7));
    credentials.close();
  '
  rm -- factory-smoke.sqlite factory-smoke.sqlite-wal factory-smoke.sqlite-shm \
    credentials-smoke.sqlite credentials-smoke.sqlite-wal credentials-smoke.sqlite-shm 2>/dev/null || true
  actual=$(mktemp)
  find . -mindepth 1 \( -type d -o -type f \) ! -path ./resources.paths ! -path ./resources.sha256 \
    -printf '%y %p\0' | sort -z > "$actual"
  cmp -- resources.paths "$actual" || fail 'resource tree differs from recursive manifest'
  rm -- "$actual"
  find . -type f ! -name resources.sha256 -print0 | sort -z | xargs -0 sha256sum --binary > resources.sha256
)
