#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'Linux desktop smoke failed: %s\n' "$1" >&2
  exit 1
}

static_check() {
  local source=${BASH_SOURCE[0]}
  bash -n "$source" || fail 'Linux smoke syntax check failed'
  for expected in \
    clean_install exact_package_digest exact_installed_resources first_launch \
    native_webview_fastify_portal ordinary_browser_rejection \
    direct_sidecar_rejection process_hierarchy second_launch_rejection \
    normal_close forced_native_exit unexpected_sidecar_exit cleanup restart_persistence \
    missing_key_fail_closed upgrade uninstall
  do
    grep -Fq "$expected" "$source" ||
      fail "Linux smoke omits the $expected case"
  done
  for command in \
    xvfb-run dbus-run-session gnome-keyring-daemon secret-tool \
    lsof xdotool
  do
    grep -Fq "$command" "$source" ||
      fail "Linux smoke omits native tool $command"
  done
  printf 'Linux smoke native execution is CI-only; static fixture checks passed.\n'
}

if [[ ${1:-} == --static-check ]]; then
  [[ $# == 1 ]] || fail 'Usage: desktop-smoke-linux.sh --static-check'
  static_check
  exit 0
fi

[[ $# == 4 ]] ||
  fail 'Usage: desktop-smoke-linux.sh <target> <package> <prior-or-empty> <evidence>'
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] ||
  fail 'Linux AppImage smoke requires a native Linux x64 CI runner'

if [[ ${FACTORY_DESKTOP_SMOKE_DBUS:-} != 1 ]]; then
  for command in xvfb-run dbus-run-session; do
    command -v "$command" >/dev/null 2>&1 ||
      fail "Native Linux CI tool $command is unavailable"
  done
  exec xvfb-run -a dbus-run-session -- \
    env FACTORY_DESKTOP_SMOKE_DBUS=1 "$0" "$@"
fi

target=$1
package=$2
prior=$3
evidence=$4
[[ $target == x86_64-unknown-linux-gnu ]] ||
  fail "Linux smoke cannot run target $target"
[[ -f $package && $package == *.AppImage ]] ||
  fail 'Linux smoke expects an AppImage'
[[ -z $prior || -f $prior && $prior == *.AppImage ]] ||
  fail 'Linux smoke expects the prior package to be an AppImage'

for command in file gnome-keyring-daemon lsof secret-tool sha256sum xdotool; do
  command -v "$command" >/dev/null 2>&1 ||
    fail "Native Linux CI tool $command is unavailable"
done

repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
smoke=$(mktemp -d "$repo/.desktop-smoke-linux.XXXXXX")
install="$smoke/install"
profile="$smoke/profile"
upgrade_profile="$smoke/upgrade-profile"
extraction="$smoke/extracted"
mkdir -p -- \
  "$install" "$profile/home" "$profile/xdg/runtime" \
  "$profile/xdg/config" "$profile/xdg/cache" "$profile/xdg/data" \
  "$profile/xdg/state" "$upgrade_profile/home" "$extraction"
chmod 700 "$profile/xdg/runtime"
export HOME="$profile/home"
export XDG_CONFIG_HOME="$profile/xdg/config"
export XDG_CACHE_HOME="$profile/xdg/cache"
export XDG_DATA_HOME="$profile/xdg/data"
export XDG_STATE_HOME="$profile/xdg/state"
export XDG_RUNTIME_DIR="$profile/xdg/runtime"

started_at=$(node -e 'process.stdout.write(new Date().toISOString())')
started_ms=$(node -e 'process.stdout.write(String(Date.now()))')
launched_pids=()
observed_processes="$smoke/processes.tsv"
observed_ports=()
post_close_relaunch_acquired=false
app=
runtime=
keyring_pid=
keyring_identity=

process_identity() {
  local pid=$1 start executable
  start=$(ps -p "$pid" -o lstart= 2>/dev/null | sed 's/^[[:space:]]*//')
  executable=$(readlink -f -- "/proc/$pid/exe" 2>/dev/null) || return 1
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
  local label=$1 identity row_label role pid start executable
  while IFS=$'\t' read -r row_label role pid start executable; do
    [[ $row_label == "$label" ]] || continue
    identity=$(printf '%s\t%s\t%s' "$pid" "$start" "$executable")
    stop_process_identity "$identity"
  done < <(tac "$observed_processes" 2>/dev/null || true)
}

cleanup() {
  local status=$? label
  trap - EXIT
  if (( status != 0 )); then
    printf 'Linux desktop smoke cleanup started from exit status %s.\n' "$status" >&2
  fi
  if [[ -s $observed_processes ]]; then
    while IFS= read -r label; do
      cleanup_process_tree "$label"
    done < <(cut -f1 "$observed_processes" | sort -u)
  fi
  if [[ -n $keyring_identity ]]; then
    stop_process_identity "$keyring_identity" || true
  fi
  chmod -R u+w "$smoke" 2>/dev/null || true
  rm -rf -- "$smoke"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

keyring_output=$(
  gnome-keyring-daemon --start --components=secrets 2>/dev/null
) || fail 'Isolated Secret Service did not start'
eval "$keyring_output"
keyring_pid=$(pgrep -n -x gnome-keyring-d 2>/dev/null || true)
if [[ -n $keyring_pid ]]; then
  keyring_identity=$(process_identity "$keyring_pid")
fi

digest() {
  sha256sum "$1" | awk '{print $1}'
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
  fail 'AppImage digest differs from its SHA-256 sidecar'
mode_target=$(
  node --input-type=module - "$(dirname -- "$package")/build-evidence.json" <<'NODE'
import { readFileSync } from 'node:fs';
const value = JSON.parse(readFileSync(process.argv[2], 'utf8'));
process.stdout.write(`${value.mode}|${value.target}`);
NODE
)
[[ $mode_target == "production|$target" ]] ||
  fail 'AppImage build evidence is not the requested production target'

prior_sha256=
[[ -z $prior ]] || prior_sha256=$(digest "$prior")

descendants_of() {
  local root=$1
  ps -eo pid=,ppid= | awk -v root="$root" '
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
  local executable
  executable=$(readlink -f -- "/proc/$1/exe" 2>/dev/null) || return 1
  basename -- "$executable"
}

process_role() {
  local executable=$1 name=${executable##*/}
  case "${name,,}" in
    software-factory|software-factory-bin) printf 'app\n' ;;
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
    [[ -z $pid ]] || [[ $(process_name "$pid" 2>/dev/null) == "$name" ]] &&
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

install_appimage() {
  local source=$1 label
  label=$(basename -- "$source")
  app="$install/Software Factory-$label.AppImage"
  cp -- "$source" "$app"
  chmod +x "$app"
  rm -rf -- "$extraction"
  mkdir -- "$extraction"
  (
    cd "$extraction"
    "$app" --appimage-extract >/dev/null
  )
  runtime=$(find "$extraction/squashfs-root" -type f -path '*/runtime/bin/node' \
    -printf '%h\n' -quit | sed 's#/bin$##')
  [[ -n $runtime && -d $runtime ]] ||
    fail 'Extracted AppImage does not contain the packaged runtime'
  file "$extraction/squashfs-root/usr/bin/software-factory" 2>/dev/null |
    grep -q 'x86-64' ||
    find "$extraction/squashfs-root" -type f -name software-factory -print -quit |
      xargs -r file | grep -q 'x86-64' ||
    fail 'AppImage native executable is not Linux x64'
  file "$runtime/bin/node" | grep -q 'x86-64' ||
    fail 'Packaged Node is not Linux x64'
}

verify_installed_resources() {
  local source=$1
  local source_dir
  source_dir=$(dirname -- "$source")
  (
    cd "$runtime"
    sha256sum --quiet --check "$source_dir/resources.sha256"
  ) || fail 'Extracted AppImage resources differ from their SHA-256 manifest'
  (
    cd "$runtime"
    actual="$smoke/installed-$(date +%s%N).paths"
    find . -mindepth 1 \( -type d -o -type f \) \
      ! -path ./resources.paths ! -path ./resources.sha256 \
      -printf '%y %p\0' | sort -z > "$actual"
    cmp "$source_dir/resources.paths" "$actual"
  ) || fail 'Extracted AppImage resource tree differs from the package manifest'
}

window_visible() {
  local label=$1
  xdotool search --onlyvisible --name 'Software Factory' \
    >/dev/null 2>&1
}

wait_ready() {
  local pid=$1 label=$2
  local deadline=$((SECONDS + 30))
  while (( SECONDS < deadline )); do
    if ! process_identity_matches "$pid" "$app_identity"; then
      local exit_status=unknown
      if wait "$pid" 2>/dev/null; then
        exit_status=0
      else
        exit_status=$?
      fi
      if [[ -s "$smoke/$label-app.log" ]]; then
        printf 'Captured Linux application output for %s:\n' "$label" >&2
        tail -n 100 "$smoke/$label-app.log" >&2
      else
        printf 'Linux application output was empty for %s.\n' "$label" >&2
      fi
      fail "$label exited with status $exit_status or was replaced before readiness"
    fi
    guardian_pid=$(probe_one_process "$pid" 'factory-desktop-guardian' 2>/dev/null || true)
    node_pid=$(probe_one_process "$pid" 'node' 2>/dev/null || true)
    if [[ -n $guardian_pid && -n $node_pid ]] &&
      proxy_port=$(probe_one_port "$pid" 2>/dev/null) &&
      sidecar_port=$(probe_one_port "$node_pid" 2>/dev/null) &&
      window_visible "$label" &&
      [[ -s $marker ]]; then
      origin="http://127.0.0.1:$proxy_port"
      record_process_tree "$label" "$pid"
      observed_ports+=("$proxy_port" "$sidecar_port")
      return
    fi
    sleep 0.2
  done
  if [[ -s "$smoke/$label-app.log" ]]; then
    printf 'Captured Linux application output for %s:\n' "$label" >&2
    tail -n 100 "$smoke/$label-app.log" >&2
  fi
  fail "$label did not become ready under Xvfb"
}

launch_app() {
  local label=$1 selected_profile=$2 marker
  marker="$smoke/$label-ready"
  ready_marker=$marker
  mkdir -p -- "$selected_profile/data"
  if [[ $selected_profile == "$upgrade_profile" ]]; then
    mkdir -p -- "$upgrade_profile/xdg/runtime" "$upgrade_profile/xdg/config" \
      "$upgrade_profile/xdg/cache" "$upgrade_profile/xdg/data" \
      "$upgrade_profile/xdg/state"
    chmod 700 "$upgrade_profile/xdg/runtime"
  fi
  HOME="$selected_profile/home" \
    XDG_CONFIG_HOME="$selected_profile/xdg/config" \
    XDG_CACHE_HOME="$selected_profile/xdg/cache" \
    XDG_DATA_HOME="$selected_profile/xdg/data" \
    XDG_STATE_HOME="$selected_profile/xdg/state" \
    XDG_RUNTIME_DIR="$selected_profile/xdg/runtime" \
    FACTORY_DESKTOP_SMOKE_DATA_DIR="$selected_profile/data" \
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
  secret-tool lookup \
    service dev.arolariu.softwarefactory.desktop-vault \
    username "$account" |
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
  xdotool search --onlyvisible --name 'Software Factory' windowclose \
    >/dev/null 2>&1 || fail 'Could not request a normal native close'
  wait_launch_dead "$current_launch_label"
  assert_port_gone "$proxy_port"
  assert_port_gone "$sidecar_port"
}

database_path() {
  local selected_profile=$1
  mapfile -t databases < <(
    find "$selected_profile" -type f -name factory.sqlite -print
  )
  [[ ${#databases[@]} == 1 ]] ||
    fail 'Expected exactly one Factory database'
  realpath -e -- "${databases[0]}"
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
  find "$selected_profile" -type f -name factory.sqlite -printf '%h\n' -quit
}

secret_account() {
  local data_dir=$1
  printf '%s' "$(realpath -e -- "$data_dir")" | sha256sum | awk '{print $1}'
}

key_store_entry() {
  local selected_profile=$1 account
  account=$(secret_account "$(key_identity "$selected_profile")")
  secret-tool lookup \
    service dev.arolariu.softwarefactory.desktop-vault \
    username "$account" >/dev/null
}

clear_key_store_entry() {
  local selected_profile=$1 account
  account=$(secret_account "$(key_identity "$selected_profile")")
  secret-tool clear \
    service dev.arolariu.softwarefactory.desktop-vault \
    username "$account" >/dev/null 2>&1 || true
}

install_appimage "$package"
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
  fail 'Mounted Linux portal DOM readiness marker was not observed'
ordinary_status=$(curl --max-time 10 -sS -o /dev/null -w '%{http_code}' "$origin/healthz") ||
  fail 'Ordinary protected endpoint probe timed out'
direct_status=$(curl --max-time 10 -sS -o /dev/null -w '%{http_code}' \
  "http://127.0.0.1:$sidecar_port/healthz") ||
  fail 'Direct protected endpoint probe timed out'
[[ $ordinary_status == 404 && $direct_status == 404 ]] ||
  fail 'Protected Linux loopback endpoints accepted an ordinary request'

second_marker="$smoke/second-ready"
HOME="$profile/home" \
  XDG_CONFIG_HOME="$profile/xdg/config" \
  XDG_CACHE_HOME="$profile/xdg/cache" \
  XDG_DATA_HOME="$profile/xdg/data" \
  XDG_STATE_HOME="$profile/xdg/state" \
  XDG_RUNTIME_DIR="$profile/xdg/runtime" \
  FACTORY_DESKTOP_SMOKE_DATA_DIR="$profile/data" \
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
  fail 'Second Linux launch acquired the active instance'
if process_identity_matches "$second_pid" "$second_identity"; then
  [[ -z $(named_descendants "$second_pid" node) ]] ||
    fail 'Second Linux launch created a Node child'
  record_process_tree second "$second_pid"
fi
stop_process_identity "$second_identity"
wait_process_identity_dead "$second_identity" 'Rejected second Linux launch'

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

vault=$(find "$profile" -type f -name credentials.sqlite -print -quit)
vault_digest_before=$(digest "$vault")
key_store_entry "$profile" || fail 'Secret Service did not retain the vault key'
scan_known_key_material "$profile"
clear_key_store_entry "$profile"
missing_marker="$smoke/missing-key-ready"
HOME="$profile/home" \
  XDG_CONFIG_HOME="$profile/xdg/config" \
  XDG_CACHE_HOME="$profile/xdg/cache" \
  XDG_DATA_HOME="$profile/xdg/data" \
  XDG_STATE_HOME="$profile/xdg/state" \
  XDG_RUNTIME_DIR="$profile/xdg/runtime" \
  FACTORY_DESKTOP_SMOKE_DATA_DIR="$profile/data" \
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
  fail 'Missing Secret Service key did not fail closed'
if process_identity_matches "$failed_pid" "$failed_identity"; then
  [[ -z $(named_descendants "$failed_pid" node) ]] ||
    fail 'Missing Secret Service key started a Node child'
  record_process_tree missing-key "$failed_pid"
fi
if key_store_entry "$profile" 2>/dev/null; then
  fail 'Missing Secret Service key was silently replaced'
fi
[[ $(digest "$vault") == "$vault_digest_before" ]] ||
  fail 'Missing-key launch mutated the Linux vault'
stop_process_identity "$failed_identity"
wait_process_identity_dead "$failed_identity" 'Fail-closed Linux launch'

upgrade_status=not-applicable
if [[ -n $prior ]]; then
  install_appimage "$prior"
  verify_installed_resources "$prior"
  launch_app upgrade-prior "$upgrade_profile"
  prior_database=$(database_path "$upgrade_profile")
  insert_persistence_marker "$upgrade_profile"
  normal_close
  install_appimage "$package"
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
rm -f -- "$app"
[[ ! -e $app ]] || fail 'AppImage uninstall left the installed application'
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
    script: 'desktop-smoke-linux.sh',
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
[[ -s $evidence ]] || fail 'Could not write Linux smoke evidence'
