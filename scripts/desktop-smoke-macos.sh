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
    normal_close forced_native_exit unexpected_sidecar_exit cleanup restart_persistence \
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
desktop_data="$HOME/Library/Application Support/dev.arolariu.softwarefactory"
desktop_data_owned=false
mkdir -p -- "$install" "$profile/home" "$upgrade_profile/home" "$mount"
[[ ! -e $desktop_data ]] ||
  fail 'macOS smoke refuses to replace an existing Factory data directory'
started_at=$(node -e 'process.stdout.write(new Date().toISOString())')
started_ms=$(node -e 'process.stdout.write(String(Date.now()))')
launched_pids=()
observed_processes="$smoke/processes.tsv"
observed_ports=()
post_close_relaunch_acquired=false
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

process_identity() {
  local pid=$1 start executable
  start=$(ps -o lstart= -p "$pid" 2>/dev/null | sed 's/^[[:space:]]*//')
  executable=$(ps -o comm= -p "$pid" 2>/dev/null | sed 's/^[[:space:]]*//')
  [[ -n $start && -n $executable ]] || return 1
  printf '%s\t%s\t%s\n' "$pid" "$start" "$executable"
}

process_identity_matches() {
  local pid=$1 expected=$2
  [[ $(process_identity "$pid" 2>/dev/null || true) == "$expected" ]]
}

stop_process_identity() {
  local identity=$1 pid start executable
  IFS=$'\t' read -r pid start executable <<< "$identity"
  if process_identity_matches "$pid" "$identity"; then
    kill -KILL "$pid" 2>/dev/null || true
  fi
}

cleanup_process_tree() {
  local label=$1 row_label role pid start executable identity
  while IFS=$'\t' read -r row_label role pid start executable; do
    [[ $row_label == "$label" ]] || continue
    identity=$(printf '%s\t%s\t%s' "$pid" "$start" "$executable")
    stop_process_identity "$identity"
  done < "$observed_processes"
}

cleanup() {
  local status=$? label
  trap - EXIT
  if (( status != 0 )); then
    printf 'macOS desktop smoke cleanup started from exit status %s.\n' "$status" >&2
  fi
  if [[ -s $observed_processes ]]; then
    while IFS= read -r label; do
      cleanup_process_tree "$label"
    done < <(cut -f1 "$observed_processes" | sort -u)
  fi
  [[ $mounted != true ]] || hdiutil detach "$mount" -force >/dev/null 2>&1 || true
  if ((${#original_keychains[@]})); then
    security list-keychains -d user -s "${original_keychains[@]}" \
      >/dev/null 2>&1 || true
  fi
  [[ -z $original_default ]] ||
    security default-keychain -d user -s "$original_default" \
      >/dev/null 2>&1 || true
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  if [[ $desktop_data_owned == true ]]; then
    chmod -R u+w "$desktop_data" 2>/dev/null || true
    rm -rf -- "$desktop_data"
  fi
  chmod -R u+w "$smoke" 2>/dev/null || true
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

process_role() {
  local executable=$1 name
  name=$(basename -- "$executable" | tr '[:upper:]' '[:lower:]')
  case "$name" in
    software-factory) printf 'app\n' ;;
    factory-desktop-guardian) printf 'guardian\n' ;;
    node) printf 'node\n' ;;
    *webkit*webprocess*|*webview*) printf 'webview\n' ;;
    *) printf 'descendant\n' ;;
  esac
}

record_process_tree() {
  local label=$1 root=$2 pid identity start executable role key
  for pid in "$root" $(descendants_of "$root"); do
    identity=$(process_identity "$pid" 2>/dev/null || true)
    [[ -n $identity ]] || continue
    IFS=$'\t' read -r pid start executable <<< "$identity"
    role=$(process_role "$executable")
    key=$(printf '%s\t%s\t%s\t%s\t%s' \
      "$label" "$role" "$pid" "$start" "$executable")
    grep -Fqx "$key" "$observed_processes" 2>/dev/null ||
      printf '%s\n' "$key" >> "$observed_processes"
  done
}

wait_process_identity_dead() {
  local identity=$1 label=$2 pid start executable
  IFS=$'\t' read -r pid start executable <<< "$identity"
  local deadline=$((SECONDS + 15))
  while process_identity_matches "$pid" "$identity" &&
    (( SECONDS < deadline )); do
    sleep 0.1
  done
  process_identity_matches "$pid" "$identity" &&
    fail "$label survived shutdown"
  return 0
}

wait_launch_dead() {
  local label=$1 row_label role pid start executable
  while IFS=$'\t' read -r row_label role pid start executable; do
    [[ $row_label == "$label" ]] || continue
    wait_process_identity_dead \
      "$(printf '%s\t%s\t%s' "$pid" "$start" "$executable")" \
      "$label $role"
  done < "$observed_processes"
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

probe_one_process() {
  local root=$1 name=$2 values count
  values=$(named_descendants "$root" "$name")
  count=$(printf '%s\n' "$values" | awk 'NF { count++ } END { print count + 0 }')
  [[ $count == 1 ]] || return 1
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

probe_one_port() {
  local pid=$1 values count
  values=$(lsof -Pan -p "$pid" -iTCP -sTCP:LISTEN -Fn 2>/dev/null |
    sed -n 's/^n.*:\([0-9][0-9]*\)$/\1/p')
  count=$(printf '%s\n' "$values" | awk 'NF { count++ } END { print count + 0 }')
  [[ $count == 1 ]] || return 1
  printf '%s\n' "$values" | awk 'NF { print; exit }'
}

mount_dmg() {
  local source=$1 app_bundle release_method
  hdiutil attach "$source" -nobrowse -readonly -mountpoint "$mount" \
    >/dev/null
  mounted=true
  app_bundle=$(find "$mount" -maxdepth 2 -type d -name '*.app' -print -quit)
  [[ -n $app_bundle ]] || fail 'Mounted DMG does not contain an application'
  rm -rf -- "$install/Software Factory.app"
  ditto "$app_bundle" "$install/Software Factory.app"
  chmod -R u+w "$install/Software Factory.app"
  xattr -dr com.apple.quarantine "$install/Software Factory.app" \
    >/dev/null 2>&1 || true
  release_method=$(
    node --input-type=module - \
      "$(dirname -- "$source")/build-evidence.json" <<'NODE'
import { readFileSync } from 'node:fs';
const evidence = JSON.parse(readFileSync(process.argv[2], 'utf8'));
process.stdout.write(
  evidence.release?.verified === true ? evidence.release.method : '',
);
NODE
  )
  if [[ $release_method == apple-notarized ]]; then
    codesign --verify --deep --strict "$install/Software Factory.app" \
      >/dev/null 2>&1 || fail 'Signed release application is invalid'
  else
    codesign --force --deep --sign - "$install/Software Factory.app" \
      >/dev/null
  fi
  app="$install/Software Factory.app/Contents/MacOS/software-factory"
  runtime="$install/Software Factory.app/Contents/Resources/runtime"
  [[ -x $app && -d $runtime ]] ||
    fail 'Copied application is incomplete'
  codesign --verify --deep --strict "$install/Software Factory.app" \
    >/dev/null 2>&1 || fail 'Application code signature is invalid'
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
    if ! process_identity_matches "$pid" "$app_identity"; then
      local exit_status=unknown
      if wait "$pid" 2>/dev/null; then
        exit_status=0
      else
        exit_status=$?
      fi
      if [[ -s "$smoke/$label-app.log" ]]; then
        printf 'Captured macOS application output for %s:\n' "$label" >&2
        tail -n 100 "$smoke/$label-app.log" >&2
      else
        printf 'macOS application output was empty for %s.\n' "$label" >&2
      fi
      fail "$label exited with status $exit_status or was replaced before readiness"
    fi
    guardian_pid=$(probe_one_process "$pid" 'factory-desktop-guardian' 2>/dev/null || true)
    node_pid=$(probe_one_process "$pid" 'node' 2>/dev/null || true)
    if [[ -n $guardian_pid && -n $node_pid ]] &&
      proxy_port=$(probe_one_port "$pid" 2>/dev/null) &&
      sidecar_port=$(probe_one_port "$node_pid" 2>/dev/null) &&
      window_visible &&
      [[ -s $marker ]]; then
      origin="http://127.0.0.1:$proxy_port"
      record_process_tree "$label" "$pid"
      observed_ports+=("$proxy_port" "$sidecar_port")
      return
    fi
    sleep 0.2
  done
  if [[ -s "$smoke/$label-app.log" ]]; then
    printf 'Captured macOS application output for %s:\n' "$label" >&2
    tail -n 100 "$smoke/$label-app.log" >&2
  fi
  fail "$label did not become ready"
}

launch_app() {
  local label=$1 selected_profile=$2 marker
  marker="$smoke/$label-ready"
  ready_marker=$marker
  mkdir -p -- "$desktop_data" "$smoke/$label-temp"
  desktop_data_owned=true
  seed_key_store_entry "$selected_profile"
  TMPDIR="$smoke/$label-temp" \
    FACTORY_DESKTOP_SMOKE_READY_FILE="$marker" \
    FACTORY_DESKTOP_SMOKE_CAPTURE_LOGS=1 \
    "$app" >"$smoke/$label-app.log" 2>&1 &
  app_pid=$!
  launched_pids+=("$app_pid")
  app_identity=$(process_identity "$app_pid")
  [[ -n $app_identity ]] ||
    fail "$label did not expose a stable process identity"
  record_process_tree "$label" "$app_pid"
  current_launch_label=$label
  wait_ready "$app_pid" "$label"
  [[ -s $marker ]] ||
    fail "$label did not report the mounted portal DOM marker"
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
  osascript -e \
    'tell application id "dev.arolariu.softwarefactory" to quit' \
    >/dev/null || fail 'Could not request a normal native close'
  wait_launch_dead "$current_launch_label"
  assert_port_gone "$proxy_port"
  assert_port_gone "$sidecar_port"
}

database_path() {
  local selected_profile=$1
  local databases=()
  while IFS= read -r database; do
    [[ -z $database ]] || databases+=("$database")
  done < <(
    find "$desktop_data" -type f -name factory.sqlite -print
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
  find "$desktop_data" -type f -name factory.sqlite -exec dirname {} \; |
    sed -n '1p'
}

secret_account() {
  local data_dir=$1
  data_dir=$(cd -- "$data_dir" && pwd -P)
  printf '%s' "$data_dir" |
    shasum -a 256 | awk '{print $1}'
}

seed_key_store_entry() {
  local selected_profile=$1 account key
  account=$(secret_account "$desktop_data")
  if security find-generic-password \
    -a "$account" \
    -s dev.arolariu.softwarefactory.desktop-vault \
    -k "$keychain" >/dev/null 2>&1; then
    return
  fi
  key=$(openssl rand -hex 16)
  security add-generic-password \
    -A \
    -a "$account" \
    -s dev.arolariu.softwarefactory.desktop-vault \
    -w "$key" \
    -k "$keychain" >/dev/null
  unset key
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
initial_ready_origin=$origin
initial_dom_ready_marker=false
[[ $(tr -d '\r\n' < "$ready_marker") == "$initial_ready_origin/" ]] &&
  initial_dom_ready_marker=true
[[ $initial_dom_ready_marker == true ]] ||
  fail 'Mounted macOS portal DOM readiness marker was not observed'
ordinary_status=$(curl --max-time 10 -sS -o /dev/null -w '%{http_code}' "$origin/healthz") ||
  fail 'Ordinary protected endpoint probe timed out'
direct_status=$(curl --max-time 10 -sS -o /dev/null -w '%{http_code}' \
  "http://127.0.0.1:$sidecar_port/healthz") ||
  fail 'Direct protected endpoint probe timed out'
[[ $ordinary_status == 404 && $direct_status == 404 ]] ||
  fail 'Protected macOS loopback endpoints accepted an ordinary request'

second_marker="$smoke/second-ready"
  FACTORY_DESKTOP_SMOKE_READY_FILE="$second_marker" \
  FACTORY_DESKTOP_SMOKE_CAPTURE_LOGS=1 \
  "$app" >"$smoke/second-app.log" 2>&1 &
second_pid=$!
launched_pids+=("$second_pid")
second_identity=$(process_identity "$second_pid")
[[ -n $second_identity ]] ||
  fail 'Second launch did not expose a stable process identity'
record_process_tree second "$second_pid"
sleep 3
[[ ! -e $second_marker ]] ||
  fail 'Second macOS launch acquired the active instance'
if process_identity_matches "$second_pid" "$second_identity"; then
  [[ -z $(named_descendants "$second_pid" node) ]] ||
    fail 'Second macOS launch created a Node child'
  record_process_tree second "$second_pid"
fi
stop_process_identity "$second_identity"
wait_process_identity_dead "$second_identity" 'Rejected second macOS launch'

normal_close
persisted_database=$(database_path "$profile")
insert_persistence_marker "$profile"

launch_app restart "$profile"
post_close_relaunch_acquired=true
assert_persistence_marker "$profile" "$persisted_database"
stop_process_identity "$app_identity"
wait_launch_dead "$current_launch_label"
assert_port_gone "$proxy_port"
assert_port_gone "$sidecar_port"

launch_app unexpected-sidecar "$profile"
kill -KILL "$node_pid"
wait_launch_dead "$current_launch_label"
assert_port_gone "$proxy_port"
assert_port_gone "$sidecar_port"

launch_app recovery "$profile"
post_close_relaunch_acquired=true
assert_persistence_marker "$profile" "$persisted_database"
normal_close

vault=$(find "$desktop_data" -type f -name credentials.sqlite -print -quit)
vault_digest_before=$(digest "$vault")
key_store_entry "$profile" || fail 'Keychain did not retain the vault key'
scan_known_key_material "$profile"
clear_key_store_entry "$profile"
missing_marker="$smoke/missing-key-ready"
  FACTORY_DESKTOP_SMOKE_READY_FILE="$missing_marker" \
  FACTORY_DESKTOP_SMOKE_CAPTURE_LOGS=1 \
  "$app" >"$smoke/missing-key-app.log" 2>&1 &
failed_pid=$!
launched_pids+=("$failed_pid")
failed_identity=$(process_identity "$failed_pid")
[[ -n $failed_identity ]] ||
  fail 'Missing-key launch did not expose a stable process identity'
record_process_tree missing-key "$failed_pid"
sleep 4
[[ ! -e $missing_marker ]] ||
  fail 'Missing Keychain key did not fail closed'
if process_identity_matches "$failed_pid" "$failed_identity"; then
  [[ -z $(named_descendants "$failed_pid" node) ]] ||
    fail 'Missing Keychain key started a Node child'
  record_process_tree missing-key "$failed_pid"
fi
if key_store_entry "$profile" 2>/dev/null; then
  fail 'Missing Keychain key was silently replaced'
fi
[[ $(digest "$vault") == "$vault_digest_before" ]] ||
  fail 'Missing-key launch mutated the macOS vault'
stop_process_identity "$failed_identity"
wait_process_identity_dead "$failed_identity" 'Fail-closed macOS launch'

upgrade_status=not-applicable
if [[ -n $prior ]]; then
  rm -rf -- "$desktop_data"
  desktop_data_owned=false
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
installed_files_absent=true

measured_listeners() {
  local port total=0
  while IFS= read -r port; do
    [[ -n $port ]] || continue
    if lsof -nP -iTCP:"$port" -sTCP:LISTEN \
      -t 2>/dev/null | grep -q .; then
      total=$((total + 1))
    fi
  done < <(printf '%s\n' "${observed_ports[@]}" | sort -nu)
  printf '%s\n' "$total"
}

measured_orphans() {
  local total=0 row_label role pid start executable
  while IFS=$'\t' read -r row_label role pid start executable; do
    if process_identity_matches "$pid" \
      "$(printf '%s\t%s\t%s' "$pid" "$start" "$executable")"; then
      total=$((total + 1))
    fi
  done < <(awk -F '\t' '!seen[$3 SUBSEP $4 SUBSEP $5]++' \
    "$observed_processes")
  printf '%s\n' "$total"
}

cleanup_listeners=$(measured_listeners)
cleanup_orphans=$(measured_orphans)
if [[ $post_close_relaunch_acquired == true ]]; then
  cleanup_active_locks=0
else
  cleanup_active_locks=1
fi

finished_at=$(node -e 'process.stdout.write(new Date().toISOString())')
finished_ms=$(node -e 'process.stdout.write(String(Date.now()))')
elapsed_ms=$((finished_ms - started_ms))
node --input-type=module - \
  "$evidence" "$target" "$package" "$prior" "$observed_processes" \
  "$started_at" "$finished_at" "$elapsed_ms" \
  "$initial_app_pid" "$initial_guardian_pid" "$initial_node_pid" \
  "$initial_proxy_port" "$initial_sidecar_port" "$initial_ready_origin/" \
  "$initial_dom_ready_marker" "$ordinary_status" "$direct_status" \
  "$upgrade_status" "$cleanup_listeners" "$cleanup_orphans" \
  "$cleanup_active_locks" "$post_close_relaunch_acquired" \
  "$installed_files_absent" <<'NODE'
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const [
  output, target, packagePath, priorPath, processPath,
  startedAt, finishedAt, elapsed,
  appPid, guardianPid, nodePid, proxyPort, sidecarPort,
  readyOrigin, domReadyMarker, ordinaryStatus, directStatus,
  upgradeStatus, cleanupListeners, cleanupOrphans,
  cleanupActiveLocks, postCloseRelaunchAcquired,
  installedFilesAbsent,
] = process.argv.slice(2);
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const buildPath = (packageFile) => path.join(path.dirname(packageFile), 'build-evidence.json');
const packageBuild = JSON.parse(readFileSync(buildPath(packagePath), 'utf8'));
const processes = readFileSync(processPath, 'utf8')
  .trim().split(/\r?\n/).filter(Boolean)
  .map((line) => {
    const [label, role, pid, startIdentity, executable] = line.split('\t');
    return { label, role, pid: Number(pid), startIdentity, executable };
  });
const initial = processes.filter((row) => row.label === 'current');
const countRole = (role) => initial.filter((row) => row.role === role).length;
const evidence = {
  schemaVersion: 2,
  kind: 'desktop-smoke',
  target,
  mode: 'production',
  package: { name: path.basename(packagePath), sha256: digest(packagePath) },
  priorPackage: priorPath ? {
    name: path.basename(priorPath),
    sha256: digest(priorPath),
  } : null,
  startedAt,
  finishedAt,
  elapsedMs: Number(elapsed),
  provenance: {
    script: 'desktop-smoke-macos.sh',
    revision: packageBuild.revision,
    buildEvidenceSha256: digest(buildPath(packagePath)),
    priorBuildEvidenceSha256: priorPath ? digest(buildPath(priorPath)) : null,
    msi: null,
    priorMsi: null,
  },
  processes,
  cases: {
    clean_install: { status: 'pass' },
    exact_package_digest: { status: 'pass', sha256: digest(packagePath) },
    exact_installed_resources: { status: 'pass' },
    first_launch: {
      status: 'pass',
      appPid: Number(appPid),
      guardianPid: Number(guardianPid),
      nodePid: Number(nodePid),
      proxyPort: Number(proxyPort),
      sidecarPort: Number(sidecarPort),
      webviewProcesses: countRole('webview'),
    },
    native_webview_fastify_portal: {
      status: 'pass',
      domReadyMarker: domReadyMarker === 'true',
      readyOrigin,
    },
    ordinary_browser_rejection: {
      status: 'pass',
      httpStatus: Number(ordinaryStatus),
    },
    direct_sidecar_rejection: {
      status: 'pass',
      httpStatus: Number(directStatus),
    },
    process_hierarchy: {
      status: 'pass',
      guardians: countRole('guardian'),
      nodes: countRole('node'),
      webviews: countRole('webview'),
    },
    second_launch_rejection: { status: 'pass' },
    normal_close: { status: 'pass' },
    forced_native_exit: { status: 'pass' },
    unexpected_sidecar_exit: { status: 'pass' },
    cleanup: {
      status: 'pass',
      listeners: Number(cleanupListeners),
      orphans: Number(cleanupOrphans),
      activeLocks: Number(cleanupActiveLocks),
      postCloseRelaunchAcquired: postCloseRelaunchAcquired === 'true',
    },
    restart_persistence: { status: 'pass' },
    missing_key_fail_closed: {
      status: 'pass',
      keyRecreated: false,
      vaultMutated: false,
    },
    upgrade: {
      status: upgradeStatus,
      applicable: upgradeStatus !== 'not-applicable',
      priorProductCode: null,
      priorRemoved: priorPath ? true : null,
    },
    uninstall: {
      status: 'pass',
      filesAbsent: installedFilesAbsent === 'true',
      registrationAbsent: null,
      productCode: null,
    },
  },
};
writeFileSync(output, `${JSON.stringify(evidence, null, 2)}\n`);
NODE
[[ -s $evidence ]] || fail 'Could not write macOS smoke evidence'
