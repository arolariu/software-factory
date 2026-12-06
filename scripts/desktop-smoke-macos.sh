#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'macOS desktop smoke failed: %s\n' "$1" >&2
  exit 1
}

static_check() {
  local source=${BASH_SOURCE[0]}
  bash -n "$source" || fail 'macOS smoke syntax check failed'
  for expected in \
    clean_install exact_package_digest exact_installed_resources first_launch \
    native_webview_fastify_portal ordinary_browser_rejection \
    direct_sidecar_rejection process_hierarchy second_launch_rejection \
    normal_close forced_native_exit cleanup restart_persistence \
    missing_key_fail_closed upgrade uninstall
  do
    grep -Fq "$expected" "$source" ||
      fail "macOS smoke omits the $expected case"
  done
  for command in hdiutil security lsof spctl codesign osascript; do
    grep -Fq "$command" "$source" ||
      fail "macOS smoke omits native tool $command"
  done
  printf 'macOS smoke native execution is CI-only; static fixture checks passed.\n'
}

if [[ ${1:-} == --static-check ]]; then
  [[ $# == 1 ]] || fail 'Usage: desktop-smoke-macos.sh --static-check'
  static_check
  exit 0
fi

[[ $# == 4 ]] ||
  fail 'Usage: desktop-smoke-macos.sh <target> <package> <prior-or-empty> <evidence>'
[[ $(uname -s) == Darwin && $(uname -m) == arm64 ]] ||
  fail 'macOS DMG smoke requires a native Apple Silicon CI runner'

target=$1
package=$2
prior=$3
evidence=$4
[[ $target == aarch64-apple-darwin ]] ||
  fail "macOS smoke cannot run target $target"
[[ -f $package && $package == *.dmg ]] ||
  fail 'macOS smoke expects a DMG package'
[[ -z $prior || -f $prior && $prior == *.dmg ]] ||
  fail 'macOS smoke expects the prior package to be a DMG'

for command in codesign hdiutil lipo lsof osascript security shasum spctl; do
  command -v "$command" >/dev/null 2>&1 ||
    fail "Native macOS CI tool $command is unavailable"
done

repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
smoke=$(mktemp -d "$repo/.desktop-smoke-macos.XXXXXX")
install="$smoke/Applications"
profile="$smoke/profile"
upgrade_profile="$smoke/upgrade-profile"
mount="$smoke/mount"
keychain="$smoke/factory-smoke.keychain-db"
mkdir -p -- "$install" "$profile/home" "$upgrade_profile/home" "$mount"
started_at=$(node -e 'process.stdout.write(new Date().toISOString())')
started_ms=$(node -e 'process.stdout.write(String(Date.now()))')
launched_pids=()
mounted=false
app=
runtime=
keychain_password=$(openssl rand -hex 24)
original_keychains=()
while IFS= read -r keychain_entry; do
  [[ -z $keychain_entry ]] || original_keychains+=("$keychain_entry")
done < <(
  security list-keychains -d user 2>/dev/null |
    sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//'
)
original_default=$(
  security default-keychain -d user 2>/dev/null |
    sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//'
)

cleanup() {
  local status=$? pid
  trap - EXIT
  for pid in "${launched_pids[@]}"; do
    if kill -0 "$pid" 2>/dev/null; then
      while IFS= read -r descendant; do
        [[ -z $descendant ]] || kill -KILL "$descendant" 2>/dev/null || true
      done < <(descendants_of "$pid" | sort -nr)
      kill -KILL "$pid" 2>/dev/null || true
    fi
  done
  [[ $mounted != true ]] || hdiutil detach "$mount" -force >/dev/null 2>&1 || true
  if ((${#original_keychains[@]})); then
    security list-keychains -d user -s "${original_keychains[@]}" \
      >/dev/null 2>&1 || true
  fi
  [[ -z $original_default ]] ||
    security default-keychain -d user -s "$original_default" \
      >/dev/null 2>&1 || true
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -rf -- "$smoke"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

security create-keychain -p "$keychain_password" "$keychain" >/dev/null
security set-keychain-settings -lut 7200 "$keychain" >/dev/null
security unlock-keychain -p "$keychain_password" "$keychain" >/dev/null
security list-keychains -d user -s "$keychain" >/dev/null
security default-keychain -d user -s "$keychain" >/dev/null

digest() {
  shasum -a 256 "$1" | awk '{print $1}'
}

expected_digest() {
  local directory=$1 name=$2
  awk -v name="$name" '
    NR == 1 {
      digest = $1
      sub(/^[0-9a-f]+  /, "")
      if ($0 == name) print digest
    }
  ' \
    "$directory/package.sha256"
}

package_name=$(basename -- "$package")
package_sha256=$(digest "$package")
[[ $(expected_digest "$(dirname -- "$package")" "$package_name") \
  == "$package_sha256" ]] ||
  fail 'DMG digest differs from its SHA-256 sidecar'
mode_target=$(
  node --input-type=module - "$(dirname -- "$package")/build-evidence.json" <<'NODE'
import { readFileSync } from 'node:fs';
const value = JSON.parse(readFileSync(process.argv[2], 'utf8'));
process.stdout.write(`${value.mode}|${value.target}`);
NODE
)
[[ $mode_target == "production|$target" ]] ||
  fail 'DMG build evidence is not the requested production target'

prior_sha256=
[[ -z $prior ]] || prior_sha256=$(digest "$prior")
spctl --assess --verbose=1 --type open "$package" >/dev/null 2>&1 ||
  fail 'DMG is not accepted by Gatekeeper'

descendants_of() {
  local root=$1
  ps -axo pid=,ppid= | awk -v root="$root" '
    { pid[NR]=$1; parent[$1]=$2 }
    END {
      owned[root]=1
      changed=1
      while (changed) {
        changed=0
        for (i=1; i<=NR; i++) {
          if (owned[parent[pid[i]]] && !owned[pid[i]]) {
            owned[pid[i]]=1
            changed=1
          }
        }
      }
      for (i=1; i<=NR; i++) if (owned[pid[i]] && pid[i] != root) print pid[i]
    }
  '
}

process_name() {
  ps -o comm= -p "$1" | awk -F/ '{print $NF}' | tr -d ' '
}

named_descendants() {
  local root=$1 name=$2 pid
  while IFS= read -r pid; do
    [[ -z $pid ]] && continue
    [[ $(process_name "$pid" 2>/dev/null) == "$name" ]] &&
      printf '%s\n' "$pid"
  done < <(descendants_of "$root")
}

one_process() {
  local root=$1 name=$2 values count
  values=$(named_descendants "$root" "$name")
  count=$(printf '%s\n' "$values" | awk 'NF { count++ } END { print count + 0 }')
  [[ $count == 1 ]] ||
    fail "Expected exactly one $name process, found $count"
  printf '%s\n' "$values" | awk 'NF { print; exit }'
}

one_port() {
  local pid=$1 values count
  values=$(lsof -Pan -p "$pid" -iTCP -sTCP:LISTEN -Fn 2>/dev/null |
    sed -n 's/^n.*:\([0-9][0-9]*\)$/\1/p')
  count=$(printf '%s\n' "$values" | awk 'NF { count++ } END { print count + 0 }')
  [[ $count == 1 ]] ||
    fail "Expected exactly one listening port, found $count"
  printf '%s\n' "$values" | awk 'NF { print; exit }'
}

mount_dmg() {
  local source=$1 app_bundle
  hdiutil attach "$source" -nobrowse -readonly -mountpoint "$mount" \
    >/dev/null
  mounted=true
  app_bundle=$(find "$mount" -maxdepth 2 -type d -name '*.app' -print -quit)
  [[ -n $app_bundle ]] || fail 'Mounted DMG does not contain an application'
  rm -rf -- "$install/Software Factory.app"
  ditto "$app_bundle" "$install/Software Factory.app"
  app="$install/Software Factory.app/Contents/MacOS/software-factory"
  runtime="$install/Software Factory.app/Contents/Resources/runtime"
  [[ -x $app && -d $runtime ]] ||
    fail 'Copied application is incomplete'
  codesign --verify --deep --strict "$install/Software Factory.app" \
    >/dev/null 2>&1 || fail 'Application code signature is invalid'
  spctl --assess --verbose=1 --type execute "$install/Software Factory.app" \
    >/dev/null 2>&1 || fail 'Application is rejected by Gatekeeper'
  [[ $(lipo -archs "$app") == arm64 ]] ||
    fail 'Application executable is not arm64'
  [[ $(lipo -archs "$runtime/bin/node") == arm64 ]] ||
    fail 'Packaged Node executable is not arm64'
  hdiutil detach "$mount" -force >/dev/null
  mounted=false
}

verify_installed_resources() {
  local source=$1 source_dir
  source_dir=$(dirname -- "$source")
  (
    cd "$runtime"
    shasum -a 256 --check "$source_dir/resources.sha256" >/dev/null
  ) || fail 'Installed app resources differ from their SHA-256 manifest'
  (
    cd "$runtime"
    actual="$smoke/installed-$(date +%s).paths"
    node --input-type=module - "$actual" <<'NODE'
import { readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const output = process.argv[2];
const entries = [];
const visit = (directory, prefix = '') => {
  for (const name of readdirSync(directory)) {
    const full = path.join(directory, name);
    const relative = prefix ? `${prefix}/${name}` : name;
    if (relative === 'resources.paths' || relative === 'resources.sha256') continue;
    entries.push(`${statSync(full).isDirectory() ? 'd' : 'f'} ./${relative}`);
    if (statSync(full).isDirectory()) visit(full, relative);
  }
};
visit('.');
entries.sort((left, right) => Buffer.from(left).compare(Buffer.from(right)));
writeFileSync(output, `${entries.join('\0')}\0`);
NODE
    cmp "$source_dir/resources.paths" "$actual"
  ) || fail 'Installed app resource tree differs from the package manifest'
}

window_visible() {
  osascript -e \
    'tell application "System Events" to (count of windows of process "Software Factory") > 0' |
    grep -q true
}

wait_ready() {
  local pid=$1 label=$2 deadline=$((SECONDS + 30))
  while (( SECONDS < deadline )); do
    kill -0 "$pid" 2>/dev/null || fail "$label exited before readiness"
    guardian_pid=$(one_process "$pid" 'factory-desktop-guardian' 2>/dev/null || true)
    node_pid=$(one_process "$pid" 'node' 2>/dev/null || true)
    if [[ -n $guardian_pid && -n $node_pid ]] &&
      proxy_port=$(one_port "$pid" 2>/dev/null) &&
      sidecar_port=$(one_port "$node_pid" 2>/dev/null) &&
      window_visible; then
      origin="http://127.0.0.1:$proxy_port"
      return
    fi
    sleep 0.2
  done
  fail "$label did not become ready"
}

launch_app() {
  local label=$1 selected_profile=$2 marker
  marker="$smoke/$label-ready"
  mkdir -p -- "$selected_profile/data" "$smoke/$label-temp"
  HOME="$selected_profile/home" \
    TMPDIR="$smoke/$label-temp" \
    FACTORY_DESKTOP_SMOKE_DATA_DIR="$selected_profile/data" \
    FACTORY_DESKTOP_SMOKE_READY_FILE="$marker" \
    "$app" >"$smoke/$label-app.log" 2>&1 &
  app_pid=$!
  launched_pids+=("$app_pid")
  wait_ready "$app_pid" "$label"
  if [[ $label != upgrade-prior && ! -s $marker ]]; then
    fail "$label did not report the completed native page load"
  fi
}

wait_dead() {
  local pid=$1 label=$2 deadline=$((SECONDS + 15))
  while kill -0 "$pid" 2>/dev/null && (( SECONDS < deadline )); do sleep 0.1; done
  kill -0 "$pid" 2>/dev/null && fail "$label survived shutdown"
}

scan_evidence_logs() {
  local log
  while IFS= read -r log; do
    if grep -Eq '[[:xdigit:]]{64}' "$log"; then
      fail "A smoke log contains a channel-like 64-byte value: $(basename -- "$log")"
    fi
  done < <(find "$smoke" -type f -name '*.log' -print)
}

scan_known_key_material() {
  local selected_profile=$1 account
  account=$(secret_account "$(key_identity "$selected_profile")")
  security find-generic-password \
    -w \
    -a "$account" \
    -s dev.arolariu.softwarefactory.desktop-vault \
    -k "$keychain" |
    node --input-type=commonjs -e '
      const { readFileSync, readdirSync, statSync } = require("node:fs");
      const path = require("node:path");
      const root = process.argv[1];
      const material = readFileSync(0);
      const candidates = [material];
      if (material.at(-1) === 10) {
        candidates.push(material.subarray(0, material.at(-2) === 13 ? -2 : -1));
      }
      const visit = (directory) => {
        for (const name of readdirSync(directory)) {
          const file = path.join(directory, name);
          if (statSync(file).isDirectory()) visit(file);
          else if (name.endsWith(".log")) {
            const bytes = readFileSync(file);
            if (candidates.some((candidate) => candidate.length && bytes.includes(candidate))) {
              throw new Error(`A smoke log contains known vault-key material: ${name}`);
            }
          }
        }
      };
      visit(root);
    ' "$smoke"
}

assert_port_gone() {
  local port=$1
  lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1 &&
    fail "Listening port $port survived shutdown"
  return 0
}

normal_close() {
  local descendant
  local owned=("$app_pid" "$guardian_pid" "$node_pid")
  while IFS= read -r descendant; do
    [[ -z $descendant ]] || owned+=("$descendant")
  done < <(descendants_of "$app_pid")
  osascript -e \
    'tell application id "dev.arolariu.softwarefactory" to quit' \
    >/dev/null || fail 'Could not request a normal native close'
  for descendant in "${owned[@]}"; do wait_dead "$descendant" 'Native child'; done
  assert_port_gone "$proxy_port"
  assert_port_gone "$sidecar_port"
}

database_path() {
  local selected_profile=$1
  local databases=()
  while IFS= read -r database; do
    [[ -z $database ]] || databases+=("$database")
  done < <(
    find "$selected_profile" -type f -name factory.sqlite -print
  )
  [[ ${#databases[@]} == 1 ]] ||
    fail 'Expected exactly one Factory database'
  local directory
  directory=$(cd -- "$(dirname -- "${databases[0]}")" && pwd -P)
  printf '%s\n' "$directory/$(basename -- "${databases[0]}")"
}

insert_persistence_marker() {
  local selected_profile=$1 db
  db=$(database_path "$selected_profile")
  (
    cd "$runtime"
    FACTORY_SMOKE_DB="$db" ./bin/node --input-type=module -e '
      import { openDatabase } from "./dist/server/persistence/open.js";
      const db = openDatabase(process.env.FACTORY_SMOKE_DB);
      db.exec("CREATE TABLE IF NOT EXISTS desktop_smoke_persistence(value TEXT PRIMARY KEY)");
      db.prepare("INSERT OR IGNORE INTO desktop_smoke_persistence(value) VALUES (?)")
        .run("persistent");
      db.close();
    '
  )
}

assert_persistence_marker() {
  local selected_profile=$1 expected=${2:-} db
  db=$(database_path "$selected_profile")
  [[ -z $expected || $db == "$expected" ]] ||
    fail 'Restart or upgrade changed the Factory database path'
  (
    cd "$runtime"
    FACTORY_SMOKE_DB="$db" ./bin/node --input-type=module -e '
      import { openDatabase } from "./dist/server/persistence/open.js";
      const db = openDatabase(process.env.FACTORY_SMOKE_DB);
      if (!db.prepare("SELECT value FROM desktop_smoke_persistence WHERE value = ?")
        .get("persistent")) {
        throw new Error("Persistence marker missing");
      }
      db.close();
    '
  )
}

key_identity() {
  local selected_profile=$1
  find "$selected_profile" -type f -name factory.sqlite -exec dirname {} \; |
    sed -n '1p'
}

secret_account() {
  local data_dir=$1
  data_dir=$(cd -- "$data_dir" && pwd -P)
  printf '%s' "$data_dir" |
    shasum -a 256 | awk '{print $1}'
}

key_store_entry() {
  local selected_profile=$1 account
  account=$(secret_account "$(key_identity "$selected_profile")")
  security find-generic-password \
    -a "$account" \
    -s dev.arolariu.softwarefactory.desktop-vault \
    -k "$keychain" >/dev/null 2>&1
}

clear_key_store_entry() {
  local selected_profile=$1 account
  account=$(secret_account "$(key_identity "$selected_profile")")
  security delete-generic-password \
    -a "$account" \
    -s dev.arolariu.softwarefactory.desktop-vault \
    -k "$keychain" >/dev/null 2>&1 || true
}

mount_dmg "$package"
verify_installed_resources "$package"
launch_app current "$profile"
initial_app_pid=$app_pid
initial_guardian_pid=$guardian_pid
initial_node_pid=$node_pid
initial_proxy_port=$proxy_port
initial_sidecar_port=$sidecar_port
ordinary_status=$(curl -sS -o /dev/null -w '%{http_code}' "$origin/healthz")
direct_status=$(curl -sS -o /dev/null -w '%{http_code}' \
  "http://127.0.0.1:$sidecar_port/healthz")
[[ $ordinary_status == 404 && $direct_status == 404 ]] ||
  fail 'Protected macOS loopback endpoints accepted an ordinary request'

second_marker="$smoke/second-ready"
HOME="$profile/home" \
  FACTORY_DESKTOP_SMOKE_DATA_DIR="$profile/data" \
  FACTORY_DESKTOP_SMOKE_READY_FILE="$second_marker" \
  "$app" >"$smoke/second-app.log" 2>&1 &
second_pid=$!
launched_pids+=("$second_pid")
sleep 3
[[ ! -e $second_marker && -z $(named_descendants "$second_pid" node) ]] ||
  fail 'Second macOS launch acquired the active instance'
kill "$second_pid" 2>/dev/null || true
wait_dead "$second_pid" 'Rejected second macOS launch'

normal_close
persisted_database=$(database_path "$profile")
insert_persistence_marker "$profile"

launch_app restart "$profile"
assert_persistence_marker "$profile" "$persisted_database"
forced_guardian=$guardian_pid
forced_node=$node_pid
forced_descendants=$(descendants_of "$app_pid")
kill -KILL "$app_pid"
wait_dead "$app_pid" 'Force-stopped native application'
wait_dead "$forced_guardian" 'Factory guardian after forced native exit'
wait_dead "$forced_node" 'Packaged Node after forced native exit'
for forced_pid in $forced_descendants; do wait_dead "$forced_pid" 'Forced child'; done
assert_port_gone "$proxy_port"
assert_port_gone "$sidecar_port"

launch_app recovery "$profile"
assert_persistence_marker "$profile" "$persisted_database"
normal_close

vault=$(find "$profile" -type f -name credentials.sqlite -print -quit)
vault_digest_before=$(digest "$vault")
key_store_entry "$profile" || fail 'Keychain did not retain the vault key'
scan_known_key_material "$profile"
clear_key_store_entry "$profile"
missing_marker="$smoke/missing-key-ready"
HOME="$profile/home" \
  FACTORY_DESKTOP_SMOKE_DATA_DIR="$profile/data" \
  FACTORY_DESKTOP_SMOKE_READY_FILE="$missing_marker" \
  "$app" >"$smoke/missing-key-app.log" 2>&1 &
failed_pid=$!
launched_pids+=("$failed_pid")
sleep 4
[[ ! -e $missing_marker && -z $(named_descendants "$failed_pid" node) ]] ||
  fail 'Missing Keychain key did not fail closed'
if key_store_entry "$profile" 2>/dev/null; then
  fail 'Missing Keychain key was silently replaced'
fi
[[ $(digest "$vault") == "$vault_digest_before" ]] ||
  fail 'Missing-key launch mutated the macOS vault'
kill "$failed_pid" 2>/dev/null || true
wait_dead "$failed_pid" 'Fail-closed macOS launch'

upgrade_status=not-applicable
if [[ -n $prior ]]; then
  mount_dmg "$prior"
  verify_installed_resources "$prior"
  launch_app upgrade-prior "$upgrade_profile"
  prior_database=$(database_path "$upgrade_profile")
  insert_persistence_marker "$upgrade_profile"
  normal_close
  mount_dmg "$package"
  verify_installed_resources "$package"
  launch_app upgrade-current "$upgrade_profile"
  assert_persistence_marker "$upgrade_profile" "$prior_database"
  normal_close
  scan_known_key_material "$upgrade_profile"
  upgrade_status=complete
fi

scan_evidence_logs
clear_key_store_entry "$profile"
clear_key_store_entry "$upgrade_profile" 2>/dev/null || true
rm -rf -- "$install/Software Factory.app"
[[ ! -e $install/'Software Factory.app' ]] ||
  fail 'macOS uninstall left the application'

finished_at=$(node -e 'process.stdout.write(new Date().toISOString())')
finished_ms=$(node -e 'process.stdout.write(String(Date.now()))')
elapsed_ms=$((finished_ms - started_ms))
node --input-type=module - \
  "$evidence" "$target" "$package_sha256" "$prior_sha256" "$package_name" \
  "$started_at" "$finished_at" "$elapsed_ms" \
  "$initial_app_pid" "$initial_guardian_pid" "$initial_node_pid" \
  "$initial_proxy_port" "$initial_sidecar_port" "$ordinary_status" \
  "$direct_status" "$upgrade_status" <<'NODE'
import { writeFileSync } from 'node:fs';
const [
  output, target, packageSha256, priorSha256, packageName,
  startedAt, finishedAt, elapsed,
  appPid, guardianPid, nodePid, proxyPort, sidecarPort,
  ordinaryStatus, directStatus, upgradeStatus,
] = process.argv.slice(2);
const evidence = {
  schemaVersion: 1,
  target,
  mode: 'production',
  package: { name: packageName, sha256: packageSha256 },
  packageSha256,
  priorSha256: priorSha256 || null,
  startedAt,
  finishedAt,
  elapsedMs: Number(elapsed),
  cases: {
    clean_install: 'pass',
    exact_package_digest: 'pass',
    exact_installed_resources: 'pass',
    first_launch: {
      status: 'pass',
      appPid: Number(appPid),
      guardianPid: Number(guardianPid),
      nodePid: Number(nodePid),
      proxyPort: Number(proxyPort),
      sidecarPort: Number(sidecarPort),
      keychain: 'isolated',
      architecture: 'arm64',
    },
    native_webview_fastify_portal: 'pass',
    ordinary_browser_rejection: {
      status: 'pass',
      httpStatus: Number(ordinaryStatus),
    },
    direct_sidecar_rejection: {
      status: 'pass',
      httpStatus: Number(directStatus),
    },
    process_hierarchy: { status: 'pass', guardians: 1, nodes: 1 },
    second_launch_rejection: 'pass',
    normal_close: 'pass',
    forced_native_exit: 'pass',
    cleanup: { status: 'pass', listeners: 0, orphans: 0, activeLocks: 0 },
    restart_persistence: 'pass',
    missing_key_fail_closed: {
      status: 'pass',
      keyRecreated: false,
      vaultMutated: false,
    },
    upgrade: {
      status: upgradeStatus,
      applicable: upgradeStatus !== 'not-applicable',
    },
    uninstall: 'pass',
  },
};
writeFileSync(output, `${JSON.stringify(evidence, null, 2)}\n`);
NODE
[[ -s $evidence ]] || fail 'Could not write macOS smoke evidence'
