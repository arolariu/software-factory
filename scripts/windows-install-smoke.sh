#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() { printf 'Windows install smoke failed: %s\n' "$1" >&2; exit 1; }

[[ $# == 1 || $# == 2 ]] ||
  fail 'Usage: windows-install-smoke.sh <current NSIS installer> [prior NSIS installer]'
[[ $(uname -s) == MINGW* && $(uname -m) == x86_64 ]] ||
  fail 'Use native Windows x64 Git Bash.'

installer=$(realpath -e -- "$(cygpath -u "$1")")
prior=${2:+$(realpath -e -- "$(cygpath -u "$2")")}
[[ $installer == *.exe && ( -z $prior || $prior == *.exe ) ]] ||
  fail 'expected NSIS executable inputs'

smoke=$(mktemp -d -- "$PWD/.desktop-install-smoke.XXXXXX")
app_pid=
launched_pids=()
cleanup() {
  for pid in "${launched_pids[@]}"; do
    taskkill.exe //PID "$pid" //T //F >/dev/null 2>&1 || true
  done
  rm -rf -- "$smoke"
}
trap cleanup EXIT

digest() { sha256sum --binary "$1" | awk '{print $1}'; }
current_digest=$(digest "$installer")
prior_digest=
[[ -z $prior ]] || prior_digest=$(digest "$prior")

ps_query() {
  powershell.exe -NoProfile -NonInteractive -Command "$1" |
    tr -d '\r'
}

children() {
  ps_query "Get-CimInstance Win32_Process -Filter 'ParentProcessId=$1' | Where-Object Name -eq 'node.exe' | Select-Object -ExpandProperty ProcessId"
}

children_count() {
  children "$1" | awk 'NF { count++ } END { print count + 0 }'
}

owned_ports() {
  ps_query "Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object OwningProcess -eq $1 | Select-Object -ExpandProperty LocalPort"
}

normal_close() {
  local pid=$1
  kill -0 "$pid" 2>/dev/null || fail "application $pid exited before normal close"
  ps_query "Add-Type -Namespace Smoke -Name Window -MemberDefinition '[DllImport(\\\"user32.dll\\\")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);'; [Smoke.Window]::PostMessage((Get-Process -Id $pid).MainWindowHandle, 16, [IntPtr]::Zero, [IntPtr]::Zero)" >/dev/null
  local deadline=$((SECONDS + 10))
  while kill -0 "$pid" 2>/dev/null && (( SECONDS < deadline )); do sleep 0.1; done
  kill -0 "$pid" 2>/dev/null && fail "application $pid did not close normally"
}

wait_ready() {
  local pid=$1 marker=$2
  local deadline=$((SECONDS + 20))
  while (( SECONDS < deadline )); do
    if [[ -s $marker ]]; then
      kill -0 "$pid" 2>/dev/null || fail 'application exited after readiness'
      return
    fi
    kill -0 "$pid" 2>/dev/null || fail 'application exited before readiness'
    sleep 0.1
  done
  fail 'application did not report readiness'
}

launch_app() {
  local name=$1 data=$2 marker_kind=${3:-current}
  local marker="$smoke/$name-ready"
  app_pid=
  FACTORY_DESKTOP_SMOKE_READY_FILE="$(cygpath -w "$marker")" \
    LOCALAPPDATA="$(cygpath -w "$data")" \
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9229' \
    "$app" &
  app_pid=$!
  launched_pids+=("$app_pid")
  wait_ready "$app_pid" "$marker"
  origin=$(tr -d '\r\n' < "$marker")
  if [[ $marker_kind == prior && $origin == ready ]]; then
    origin=
  else
    [[ $origin =~ ^http://127\.0\.0\.1:([0-9]+)/$ ]] ||
      fail 'readiness did not report a loopback origin'
    port=${BASH_REMATCH[1]}
    (( 10#$port >= 1 && 10#$port <= 65535 )) ||
      fail 'readiness reported an invalid loopback port'
  fi
  [[ $(children_count "$app_pid") == 1 ]] || fail 'readiness did not create exactly one owned Node process'
}

assert_ordinary_browser_rejected() {
  local origin=$1
  local status
  status=$(curl.exe -sS -o NUL -w '%{http_code}' "$origin/healthz") || fail 'proxy probe failed'
  [[ $status == 404 ]] || fail "ordinary browser reached health endpoint with $status"
  status=$(curl.exe -sS -o NUL -w '%{http_code}' "$origin/api/setup/status") ||
    fail 'proxy setup probe failed'
  [[ $status == 404 ]] || fail "ordinary browser reached setup endpoint with $status"
}

inspect_webview() {
  local deadline=$((SECONDS + 10)) target
  while (( SECONDS < deadline )); do
    target=$(curl.exe -fsS http://127.0.0.1:9229/json/list 2>/dev/null || true)
    if [[ $target == *"$origin"* && $target == *"Software Factory"* ]]; then return; fi
    sleep 0.2
  done
  fail 'WebView2 did not open the Factory proxy origin'
}

insert_persistence_marker() {
  local runtime=$1 data=$2
  local factory_db
  factory_db=$(find "$data" -name factory.sqlite -print -quit)
  [[ -n $factory_db ]] || fail 'Factory database was not created'
  (
    cd "$runtime"
    FACTORY_SMOKE_DB="$(cygpath -w "$factory_db")" ./node.exe --input-type=module -e '
      import { openDatabase } from "./dist/server/persistence/open.js";
      const db = openDatabase(process.env.FACTORY_SMOKE_DB);
      db.prepare("INSERT INTO users(id) VALUES (?) ON CONFLICT(id) DO NOTHING").run("desktop-smoke-persistence");
      db.close();
    '
  )
}

assert_persistence_marker() {
  local runtime=$1 data=$2 expected_path=${3:-} factory_db
  mapfile -t databases < <(find "$data" -name factory.sqlite -print)
  [[ ${#databases[@]} == 1 ]] || fail 'expected exactly one Factory database'
  factory_db=${databases[0]}
  if [[ -n $expected_path ]]; then
    [[ $(realpath -e -- "$factory_db") == $(realpath -e -- "$expected_path") ]] ||
      fail 'upgraded application did not reuse the prior database path'
  fi
  [[ -n $factory_db ]] || fail 'Factory database disappeared'
  (
    cd "$runtime"
    FACTORY_SMOKE_DB="$(cygpath -w "$factory_db")" ./node.exe --input-type=module -e '
      import { openDatabase } from "./dist/server/persistence/open.js";
      const db = openDatabase(process.env.FACTORY_SMOKE_DB);
      const row = db.prepare("SELECT id FROM users WHERE id = ?").get("desktop-smoke-persistence");
      db.close();
      if (!row) throw new Error("persistence marker missing");
    '
  )
}

install_and_find() {
  local source=$1 install=$2
  "$source" /S "/D=$(cygpath -w "$install")"
  app=$(find "$install" -type f -iname software-factory.exe -print -quit)
  runtime=$(find "$install" -type f -name node.exe -printf '%h\n' -quit)
  [[ -n $app && -n $runtime ]] || fail 'NSIS install is incomplete'
}

clean="$smoke/clean"
data="$smoke/data"
mkdir -p -- "$data"
LOCALAPPDATA="$(cygpath -w "$smoke/package-data")" \
  bash scripts/windows-package-smoke.sh "$installer"
install_and_find "$installer" "$smoke/current-install"
launch_app clean "$data"
assert_ordinary_browser_rejected "$origin"
inspect_webview
node_pid=$(children "$app_pid")
node_port=$(owned_ports "$node_pid" | head -n 1)
[[ -n $node_port ]] || fail 'sidecar did not listen on loopback'
direct_status=$(curl.exe -sS -o NUL -w '%{http_code}' "http://127.0.0.1:$node_port/healthz") ||
  fail 'direct sidecar probe failed'
[[ $direct_status == 404 ]] || fail "direct browser reached sidecar with $direct_status"
second_marker="$smoke/second-ready"
LOCALAPPDATA="$(cygpath -w "$data")" \
  FACTORY_DESKTOP_SMOKE_READY_FILE="$(cygpath -w "$second_marker")" "$app" &
second_pid=$!
launched_pids+=("$second_pid")
sleep 3
[[ ! -e $second_marker ]] || fail 'second launch unexpectedly reported readiness'
[[ $(children_count "$second_pid") == 0 ]] || fail 'second launch created another Node process'
kill -0 "$second_pid" 2>/dev/null || fail 'second launch exited before its startup failure was shown'
taskkill.exe //PID "$second_pid" //T //F >/dev/null 2>&1 || true
wait "$second_pid" 2>/dev/null || true
insert_persistence_marker "$runtime" "$data"
normal_close "$app_pid"
kill -0 "$node_pid" 2>/dev/null && fail 'Node survived normal close'

launch_app repeat "$data"
assert_persistence_marker "$runtime" "$data"
repeat_node=$(children "$app_pid")
[[ -n $repeat_node ]] || fail 'relaunch did not own a Node process'
taskkill.exe //PID "$app_pid" //F >/dev/null
wait "$app_pid" 2>/dev/null || true
app_pid=
for _ in {1..50}; do
  kill -0 "$repeat_node" 2>/dev/null || break
  sleep 0.1
done
kill -0 "$repeat_node" 2>/dev/null && fail 'Node survived forced Tauri exit'

launch_app recovery "$data"
assert_persistence_marker "$runtime" "$data"
normal_close "$app_pid"
key=$(find "$data" -name desktop-vault.key.dpapi -print -quit)
vault=$(find "$data" -name credentials.sqlite -print -quit)
[[ -n $key && -n $vault ]] || fail 'desktop key or vault is missing'
vault_before=$(sha256sum --binary "$vault" | awk '{print $1}')
rm -- "$key"
failure_marker="$smoke/missing-key-ready"
FACTORY_DESKTOP_SMOKE_READY_FILE="$(cygpath -w "$failure_marker")" \
  LOCALAPPDATA="$(cygpath -w "$data")" "$app" &
failed_pid=$!
launched_pids+=("$failed_pid")
sleep 3
[[ ! -e $failure_marker ]] || fail 'missing-key launch reported readiness'
kill -0 "$failed_pid" 2>/dev/null || fail 'missing-key launch exited instead of showing failure'
[[ ! -e $key ]] || fail 'missing vault key was silently replaced'
[[ $(sha256sum --binary "$vault" | awk '{print $1}') == "$vault_before" ]] ||
  fail 'vault changed during missing-key failure'
taskkill.exe //PID "$failed_pid" //T //F >/dev/null 2>&1 || true

if [[ -n $prior ]]; then
  upgrade_data="$smoke/upgrade-data"
  mkdir -p -- "$upgrade_data"
  upgrade_target="$smoke/upgrade-install"
  install_and_find "$prior" "$upgrade_target"
  launch_app prior "$upgrade_data" prior
  insert_persistence_marker "$runtime" "$upgrade_data"
  mapfile -t prior_databases < <(find "$upgrade_data" -name factory.sqlite -print)
  [[ ${#prior_databases[@]} == 1 ]] || fail 'prior install did not create exactly one database'
  prior_database=$(realpath -e -- "${prior_databases[0]}")
  normal_close "$app_pid"
  install_and_find "$installer" "$upgrade_target"
  launch_app upgraded "$upgrade_data"
  assert_persistence_marker "$runtime" "$upgrade_data" "$prior_database"
  normal_close "$app_pid"
fi

prior_json=null
[[ -z $prior_digest ]] || prior_json="\"$prior_digest\""
printf '{"installerSha256":"%s","priorSha256":%s,"cases":["clean-install","webview","browser-rejection","second-launch","relaunch","forced-exit","missing-key","upgrade-%s"]}\n' \
  "$current_digest" "$prior_json" \
  "$([[ -n $prior ]] && printf complete || printf not_supplied)"
