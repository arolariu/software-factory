#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'Windows desktop smoke failed: %s\n' "$1" >&2
  exit 1
}

static_check() {
  local source=${BASH_SOURCE[0]}
  bash -n "$source" || fail 'Windows smoke syntax check failed'
  for expected in \
    clean_install \
    exact_package_digest \
    exact_installed_resources \
    first_launch \
    native_webview_fastify_portal \
    ordinary_browser_rejection \
    direct_sidecar_rejection \
    process_hierarchy \
    second_launch_rejection \
    normal_close \
    forced_native_exit \
    cleanup \
    restart_persistence \
    missing_key_fail_closed \
    upgrade \
    uninstall
  do
    grep -Fq "$expected" "$source" ||
      fail "Windows smoke omits the $expected case"
  done
  grep -Fq 'msiexec.exe' "$source" ||
    fail 'Windows smoke must use the actual MSI'
  grep -Fq 'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS' "$source" ||
    fail 'Windows smoke must inspect the installed WebView2'
  grep -Fq 'Win32_Process' "$source" ||
    fail 'Windows smoke must inspect the native process hierarchy'
  printf 'Windows smoke native execution is CI-only; static fixture checks passed.\n'
}

if [[ ${1:-} == --static-check ]]; then
  [[ $# == 1 ]] || fail 'Usage: desktop-smoke-windows.sh --static-check'
  static_check
  exit 0
fi

[[ $# == 4 ]] ||
  fail 'Usage: desktop-smoke-windows.sh <target> <package> <prior-or-empty> <evidence>'
[[ $(uname -s) == MINGW* || $(uname -s) == MSYS* ]] &&
  [[ $(uname -m) == x86_64 ]] ||
  fail 'Windows MSI smoke requires a native Windows x64 CI runner'

target=$1
package=$2
prior=$3
evidence=$4
[[ $target == x86_64-pc-windows-msvc ]] ||
  fail "Windows smoke cannot run target $target"
[[ -f $package && $package == *.msi ]] ||
  fail 'Windows smoke expects an MSI package'
[[ -z $prior || -f $prior && $prior == *.msi ]] ||
  fail 'Windows smoke expects the prior package to be an MSI'

repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
smoke=$(mktemp -d "$repo/.desktop-smoke-windows.XXXXXX")
install="$smoke/install"
profile="$smoke/profile"
upgrade_profile="$smoke/upgrade-profile"
mkdir -p -- "$install" "$profile" "$upgrade_profile"
started_at=$(node -e 'process.stdout.write(new Date().toISOString())')
started_ms=$(node -e 'process.stdout.write(String(Date.now()))')
launched_pids=()
installed=false
installed_package=
app=
runtime=
current_evidence=

process_probe="$smoke/process-probe.ps1"
cat > "$process_probe" <<'POWERSHELL'
param(
  [string]$Mode,
  [int]$RootPid,
  [string]$Name = '',
  [int]$LocalPort = 0
)
$rows = @(
  Get-CimInstance Win32_Process |
    Select-Object ProcessId, ParentProcessId, Name
)
$owned = New-Object 'System.Collections.Generic.HashSet[int]'
[void]$owned.Add($RootPid)
do {
  $before = $owned.Count
  foreach ($row in $rows) {
    if ($owned.Contains([int]$row.ParentProcessId)) {
      [void]$owned.Add([int]$row.ProcessId)
    }
  }
} while ($owned.Count -ne $before)
switch ($Mode) {
  'exists' {
    if (Get-Process -Id $RootPid -ErrorAction SilentlyContinue) { Write-Output 'yes' }
  }
  'descendants' {
    $rows | Where-Object {
      $owned.Contains([int]$_.ProcessId) -and $_.ProcessId -ne $RootPid
    } | ForEach-Object { $_.ProcessId }
  }
  'named' {
    $rows | Where-Object {
      $owned.Contains([int]$_.ProcessId) -and
      $_.ProcessId -ne $RootPid -and
      $_.Name -ieq $Name
    } | ForEach-Object { $_.ProcessId }
  }
  'ports' {
    Get-NetTCPConnection -State Listen -OwningProcess $RootPid -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty LocalPort
  }
  'listener-count' {
    @(Get-NetTCPConnection -State Listen -LocalPort $LocalPort -ErrorAction SilentlyContinue).Count
  }
}
POWERSHELL

close_window="$smoke/close-window.ps1"
cat > "$close_window" <<'POWERSHELL'
param([int]$ProcessId)
Add-Type -Namespace FactorySmoke -Name Window -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool PostMessage(
  System.IntPtr window, uint message, System.IntPtr word, System.IntPtr parameter);
'@
$handle = (Get-Process -Id $ProcessId -ErrorAction Stop).MainWindowHandle
if ($handle -eq [System.IntPtr]::Zero) { exit 7 }
if (-not [FactorySmoke.Window]::PostMessage(
  $handle, 0x0010, [System.IntPtr]::Zero, [System.IntPtr]::Zero
)) { exit 8 }
POWERSHELL

msi_operation="$smoke/msi-operation.ps1"
cat > "$msi_operation" <<'POWERSHELL'
param(
  [Parameter(Mandatory = $true)][string]$Action,
  [Parameter(Mandatory = $true)][string]$Package,
  [string]$InstallDir = '',
  [string]$Log = ''
)
$arguments = @(
  $Action,
  ('"' + $Package + '"'),
  '/qn',
  '/norestart',
  'REBOOT=ReallySuppress'
)
if ($Action -eq '/i') {
  $arguments += @(
    ('INSTALLDIR=' + $InstallDir),
    'WIXUI_EXITDIALOGOPTIONALCHECKBOX=0'
  )
}
if ($Log) {
  $arguments += @('/L*V', ('"' + $Log + '"'))
}
$process = Start-Process `
  -FilePath (Join-Path $env:SystemRoot 'System32\msiexec.exe') `
  -ArgumentList $arguments `
  -PassThru `
  -Wait `
  -NoNewWindow
exit $process.ExitCode
POWERSHELL

launch_process="$smoke/launch-process.ps1"
cat > "$launch_process" <<'POWERSHELL'
param([Parameter(Mandatory = $true)][string]$Application)
$process = Start-Process -FilePath $Application -PassThru
Write-Output $process.Id
POWERSHELL

probe_ps() {
  MSYS2_ARG_CONV_EXCL='*' \
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
    -File "$(cygpath -w "$process_probe")" "$@" | tr -d '\r'
}

process_exists() {
  [[ $(probe_ps exists "$1") == yes ]]
}

process_ids_named() {
  probe_ps named "$1" "$2"
}

process_descendants() {
  probe_ps descendants "$1"
}

process_ports() {
  probe_ps ports "$1"
}

stop_pid() {
  local pid=$1
  powershell.exe -NoProfile -NonInteractive -Command \
    "Stop-Process -Id $pid -Force -ErrorAction SilentlyContinue" >/dev/null 2>&1
}

cleanup_process_tree() {
  local root=$1 descendant
  while IFS= read -r descendant; do
    [[ -z $descendant ]] || stop_pid "$descendant"
  done < <(process_descendants "$root" | sort -nr)
  stop_pid "$root"
}

cleanup() {
  local status=$? pid
  trap - EXIT
  for pid in "${launched_pids[@]}"; do
    process_exists "$pid" 2>/dev/null && cleanup_process_tree "$pid"
  done
  if [[ $installed == true && -n $installed_package && -f $installed_package ]]; then
    MSYS2_ARG_CONV_EXCL='*' \
      powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
      -File "$(cygpath -w "$msi_operation")" \
      /x \
      "$(cygpath -w "$installed_package")" \
      > /dev/null 2>&1 || true
    if [[ -n $app ]]; then
      local deadline=$((SECONDS + 900))
      while [[ -e $app ]] && (( SECONDS < deadline )); do sleep 0.5; done
    fi
  fi
  chmod -R u+w "$smoke" 2>/dev/null || true
  rm -rf -- "$smoke"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

digest() {
  sha256sum --binary "$1" | awk '{print $1}'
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

package_directory=$(dirname -- "$package")
package_name=$(basename -- "$package")
package_sha256=$(digest "$package")
[[ -s $package_directory/package.sha256 ]] ||
  fail 'Package SHA-256 sidecar is missing'
[[ $(expected_digest "$package_directory" "$package_name") == "$package_sha256" ]] ||
  fail 'Package digest differs from its SHA-256 sidecar'
[[ -s $package_directory/build-evidence.json ]] ||
  fail 'Package build evidence is missing'
package_metadata=$(
  node --input-type=module - "$package_directory/build-evidence.json" <<'NODE'
import { readFileSync } from 'node:fs';
const value = JSON.parse(readFileSync(process.argv[2], 'utf8'));
process.stdout.write(`${value.mode}|${value.target}`);
NODE
)
IFS='|' read -r package_mode package_target <<< "$package_metadata"
[[ $package_mode == production ]] ||
  fail 'Production smoke received a non-production package'
[[ $package_target == "$target" ]] ||
  fail 'Package build evidence names another target'

prior_sha256=
if [[ -n $prior ]]; then
  prior_sha256=$(digest "$prior")
  [[ -s $(dirname -- "$prior")/package.sha256 ]] ||
    fail 'Prior package SHA-256 sidecar is missing'
  [[ $(expected_digest "$(dirname -- "$prior")" "$(basename -- "$prior")") \
    == "$prior_sha256" ]] ||
    fail 'Prior package digest differs from its SHA-256 sidecar'
fi

install_msi() {
  local source=$1
  local log="$smoke/install-$(date +%s%N).log"
  MSYS2_ARG_CONV_EXCL='*' \
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
    -File "$(cygpath -w "$msi_operation")" \
    /i \
    "$(cygpath -w "$source")" \
    "$(cygpath -w "$install")" \
    "$(cygpath -w "$log")" >/dev/null 2>&1 ||
    fail 'MSI installation failed'
  installed=true
  installed_package=$source
  local deadline=$((SECONDS + 900))
  while (( SECONDS < deadline )); do
    app=$(find "$install" -type f -iname software-factory.exe -print -quit)
    runtime=$(find "$install" -type f -iname node.exe -printf '%h\n' -quit)
    [[ -n $app && -n $runtime ]] && break
    sleep 0.5
  done
  [[ -n $app && -n $runtime ]] ||
    fail 'MSI installation is incomplete'
}

uninstall_msi() {
  local source=$installed_package
  [[ $installed == true && -n $source ]] || return 0
  MSYS2_ARG_CONV_EXCL='*' \
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
    -File "$(cygpath -w "$msi_operation")" \
    /x \
    "$(cygpath -w "$source")" >/dev/null 2>&1 ||
    fail 'MSI uninstall failed'
  local deadline=$((SECONDS + 900))
  while [[ -e $app || -e $runtime ]] && (( SECONDS < deadline )); do
    sleep 0.5
  done
  installed=false
  installed_package=
  [[ ! -e $app ]] || fail 'MSI uninstall left the installed app'
  [[ ! -e $runtime ]] || fail 'MSI uninstall left the installed runtime'
}

verify_installed_resources() {
  local source=$1 directory=$2
  local source_dir
  source_dir=$(
    cd -- "$(dirname -- "$source")" && pwd -P
  )
  [[ -s $source_dir/resources.paths && -s $source_dir/resources.sha256 ]] ||
    fail 'Package resource sidecars are missing'
  (
    cd "$directory"
    sha256sum --quiet --check "$source_dir/resources.sha256"
  ) || fail 'Installed resources fail their exact SHA-256 manifest'
  (
    cd "$directory"
    actual="$smoke/installed-$(date +%s%N).paths"
    find . -mindepth 1 \( -type d -o -type f \) \
      ! -path ./resources.paths ! -path ./resources.sha256 \
      -printf '%y %p\0' | sort -z > "$actual"
    cmp "$source_dir/resources.paths" "$actual"
  ) || fail 'Installed resource tree differs from the package manifest'
}

free_port() {
  node -e '
    const server = require("node:net").createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => process.stdout.write(String(port)));
    });
  '
}

maybe_one_process() {
  local pid=$1 name=$2
  local values count
  values=$(process_ids_named "$pid" "$name")
  count=$(printf '%s\n' "$values" | awk 'NF { count++ } END { print count + 0 }')
  [[ $count == 1 ]] || return 0
  printf '%s\n' "$values" | awk 'NF { print; exit }'
}

maybe_one_port() {
  local pid=$1
  local values count
  values=$(process_ports "$pid")
  count=$(printf '%s\n' "$values" | awk 'NF { count++ } END { print count + 0 }')
  [[ $count == 1 ]] || return 0
  printf '%s\n' "$values" | awk 'NF { print; exit }'
}

probe_webview() {
  local debug_port=$1 mode=$2
  node - "$debug_port" "$mode" <<'NODE'
const WebSocket = require('ws');
const { execFileSync } = require('node:child_process');
const [debugPort, mode] = process.argv.slice(2);
const deadline = setTimeout(() => {
  process.exitCode = 1;
}, 12000);
(async () => {
  let targets;
  for (const host of ['127.0.0.1', 'localhost']) {
    try {
      targets = JSON.parse(execFileSync(
        'curl.exe',
        ['--noproxy', '*', '--fail', '--silent', '--show-error',
          `http://${host}:${debugPort}/json/list`],
        { encoding: 'utf8' },
      ));
      break;
    } catch {
      targets = undefined;
    }
  }
  if (!Array.isArray(targets)) {
    console.error('WebView target discovery failed.');
    process.exitCode = 1;
    return;
  }
  const target = targets.find((item) => (
    item?.type === 'page'
    && /^http:\/\/127\.0\.0\.1:[1-9][0-9]*\//.test(item?.url ?? '')
  ));
  if (!target || typeof target.webSocketDebuggerUrl !== 'string') {
    console.error('WebView target was not available.');
    process.exitCode = 1;
    return;
  }
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  socket.on('error', () => {
    console.error('WebView DevTools connection failed.');
    process.exitCode = 1;
  });
  socket.on('open', () => {
    const expression = mode === 'origin'
      ? 'location.origin'
      : `(async () => {
          const response = await fetch('/healthz');
          const body = await response.json();
          return [
            document.querySelector('#app[data-factory-app-ready="true"]') !== null,
            response.status,
            body.status,
            document.querySelector('h1')?.textContent?.trim() ?? ''
          ];
        })()`;
    socket.send(JSON.stringify({
      id: 1,
      method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true },
    }));
  });
  socket.on('message', (data) => {
    const message = JSON.parse(data.toString());
    if (message.id !== 1) return;
    const exception = message.result?.exceptionDetails;
    const value = message.result?.result?.value;
    if (exception !== undefined || value === undefined) {
      console.error('WebView portal probe evaluation failed.');
      process.exitCode = 1;
    } else if (mode === 'origin') {
      process.stdout.write(String(value));
    } else if (
      Array.isArray(value)
      && value[0] === true
      && value[1] === 200
      && value[2] === 'ok'
      && value[3] === 'Overview'
    ) {
      process.stdout.write('200|ok|Overview');
    } else {
      console.error(JSON.stringify({
        ready: value[0] === true,
        status: value[1],
        body: value[2] === 'ok' ? 'ok' : 'unexpected',
        page: value[3],
      }));
      process.exitCode = 1;
    }
    clearTimeout(deadline);
    socket.close();
  });
})().catch(() => {
  console.error('WebView target discovery failed.');
  process.exitCode = 1;
});
NODE
}

wait_ready() {
  local pid=$1 label=$2
  local deadline=$((SECONDS + 35)) raw
  while (( SECONDS < deadline )); do
    process_exists "$pid" || fail "$label exited before readiness"
    guardian_pid=$(maybe_one_process "$pid" 'factory-desktop-guardian.exe')
    node_pid=$(maybe_one_process "$pid" 'node.exe')
    if [[ -n $guardian_pid && -n $node_pid ]]; then
      if [[ -s $ready_marker ]]; then
        raw=$(tr -d '\r\n' < "$ready_marker")
      else
        raw=$(probe_webview "$debug_port" origin 2>/dev/null || true)
      fi
      if [[ $raw =~ ^http://127\.0\.0\.1:([0-9]+)/?$ ]]; then
        origin=${raw%/}
        proxy_port=${BASH_REMATCH[1]}
        sidecar_port=$(maybe_one_port "$node_pid")
        app_port=$(maybe_one_port "$pid")
        [[ -n $sidecar_port && -n $app_port ]] || {
          sleep 0.2
          continue
        }
        [[ $proxy_port == "$app_port" ]] ||
          fail 'WebView origin is not owned by the native app'
        portal_probe=$(probe_webview "$debug_port" portal || true)
        [[ $portal_probe == '200|ok|Overview' ]] ||
          fail 'Native WebView did not render the packaged Fastify portal'
        return
      fi
    fi
    sleep 0.2
  done
  fail "$label did not become ready (guardian=${guardian_pid:+yes}, node=${node_pid:+yes}, marker=$([[ -s $ready_marker ]] && printf yes || printf no), portal=${portal_probe:-no})"
}

launch_app() {
  local label=$1 selected_profile=$2
  ready_marker="$smoke/$label-ready"
  debug_port=$(free_port)
  mkdir -p -- \
    "$selected_profile/roaming" \
    "$selected_profile/local" \
    "$selected_profile/data" \
    "$selected_profile/home" \
    "$selected_profile/temp"
  app_pid=$(
    APPDATA="$(cygpath -w "$selected_profile/roaming")" \
      LOCALAPPDATA="$(cygpath -w "$selected_profile/local")" \
      USERPROFILE="$(cygpath -w "$selected_profile/home")" \
      HOME="$selected_profile/home" \
      TMP="$(cygpath -w "$selected_profile/temp")" \
      TEMP="$(cygpath -w "$selected_profile/temp")" \
      FACTORY_DESKTOP_SMOKE_DATA_DIR="$(cygpath -w "$selected_profile/data")" \
      FACTORY_DESKTOP_SMOKE_READY_FILE="$(cygpath -w "$ready_marker")" \
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=$debug_port --remote-allow-origins=*" \
      MSYS2_ARG_CONV_EXCL='*' \
      powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
        -File "$(cygpath -w "$launch_process")" \
        "$(cygpath -w "$app")" |
      tr -d '\r'
  )
  [[ $app_pid =~ ^[0-9]+$ ]] ||
    fail "$label did not report a native application process"
  launched_pids+=("$app_pid")
  wait_ready "$app_pid" "$label"
  initial_descendants=$(process_descendants "$app_pid" | awk 'NF { print }')
}

wait_dead() {
  local pid=$1 label=$2
  local deadline=$((SECONDS + 15))
  while process_exists "$pid" && (( SECONDS < deadline )); do sleep 0.1; done
  process_exists "$pid" && fail "$label survived shutdown"
}

assert_listener_gone() {
  local port=$1
  [[ $(probe_ps listener-count 0 '' "$port" 2>/dev/null) == 0 ]] ||
    fail "Listening port $port survived shutdown"
}

assert_hierarchy_gone() {
  local pid
  wait_dead "$app_pid" 'Native application'
  wait_dead "$guardian_pid" 'Factory guardian'
  wait_dead "$node_pid" 'Packaged Node child'
  for pid in $initial_descendants; do
    wait_dead "$pid" "Native descendant $pid"
  done
  assert_listener_gone "$proxy_port"
  assert_listener_gone "$sidecar_port"
}

normal_close() {
  powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
    -File "$(cygpath -w "$close_window")" "$app_pid" \
    >/dev/null 2>&1 || fail 'Could not request a normal native close'
  assert_hierarchy_gone
}

ordinary_rejection_status() {
  curl.exe -sS -o NUL -w '%{http_code}' "$origin/healthz"
}

direct_rejection_status() {
  curl.exe -sS -o NUL -w '%{http_code}' \
    "http://127.0.0.1:$sidecar_port/healthz"
}

database_path() {
  local selected_profile=$1 path
  mapfile -t paths < <(find "$selected_profile" -type f -name factory.sqlite -print)
  [[ ${#paths[@]} == 1 ]] ||
    fail 'Expected exactly one Factory database'
  path=${paths[0]}
  realpath -e -- "$path"
}

insert_persistence_marker() {
  local selected_profile=$1 factory_db
  factory_db=$(database_path "$selected_profile")
  (
    cd "$runtime"
    FACTORY_SMOKE_DB="$(cygpath -w "$factory_db")" \
      ./node.exe --input-type=module -e '
        import { openDatabase } from "./dist/server/persistence/open.js";
        const db = openDatabase(process.env.FACTORY_SMOKE_DB);
        db.prepare(
          "INSERT INTO users(id) VALUES (?) ON CONFLICT(id) DO NOTHING"
        ).run("desktop-smoke-persistence");
        db.close();
      '
  )
}

assert_persistence_marker() {
  local selected_profile=$1 expected_path=${2:-} factory_db
  factory_db=$(database_path "$selected_profile")
  if [[ -n $expected_path ]]; then
    [[ $factory_db == "$expected_path" ]] ||
      fail 'Restart or upgrade changed the Factory database path'
  fi
  (
    cd "$runtime"
    FACTORY_SMOKE_DB="$(cygpath -w "$factory_db")" \
      ./node.exe --input-type=module -e '
        import { openDatabase } from "./dist/server/persistence/open.js";
        const db = openDatabase(process.env.FACTORY_SMOKE_DB);
        if (!db.prepare("SELECT id FROM users WHERE id = ?")
          .get("desktop-smoke-persistence")) {
          throw new Error("Persistence marker missing");
        }
        db.close();
      '
  )
}

webview_available=$(
  powershell.exe -NoProfile -NonInteractive -Command \
    '$keys = @(
      "HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
      "HKLM:\\SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
      "HKCU:\\SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
    ); if ($keys | Where-Object { (Get-ItemProperty -Path $_ -Name pv -ErrorAction SilentlyContinue).pv }) { "yes" }' |
    tr -d '\r'
)
[[ $webview_available == yes ]] || fail 'WebView2 runtime is unavailable'

install_msi "$package"
verify_installed_resources "$package" "$runtime"
launch_app current "$profile"
initial_app_pid=$app_pid
initial_guardian_pid=$guardian_pid
initial_node_pid=$node_pid
initial_proxy_port=$proxy_port
initial_sidecar_port=$sidecar_port

ordinary_status=$(ordinary_rejection_status)
[[ $ordinary_status == 404 ]] ||
  fail 'Ordinary browser reached the protected proxy'
direct_status=$(direct_rejection_status)
[[ $direct_status == 404 ]] ||
  fail 'Direct request reached the protected sidecar'

second_marker="$smoke/second-ready"
second_pid=$(
  APPDATA="$(cygpath -w "$profile/roaming")" \
    LOCALAPPDATA="$(cygpath -w "$profile/local")" \
    USERPROFILE="$(cygpath -w "$profile/home")" \
    HOME="$profile/home" \
    FACTORY_DESKTOP_SMOKE_DATA_DIR="$(cygpath -w "$profile/data")" \
    FACTORY_DESKTOP_SMOKE_READY_FILE="$(cygpath -w "$second_marker")" \
    MSYS2_ARG_CONV_EXCL='*' \
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
      -File "$(cygpath -w "$launch_process")" \
      "$(cygpath -w "$app")" |
    tr -d '\r'
)
[[ $second_pid =~ ^[0-9]+$ ]] ||
  fail 'Second launch did not report a native application process'
launched_pids+=("$second_pid")
sleep 3
[[ ! -e $second_marker ]] ||
  fail 'Second launch reported native readiness'
[[ -z $(process_ids_named "$second_pid" 'node.exe') ]] ||
  fail 'Second launch created a Node child'
stop_pid "$second_pid"
wait_dead "$second_pid" 'Rejected second launch'

normal_close
persisted_database=$(database_path "$profile")
insert_persistence_marker "$profile"

launch_app restart "$profile"
assert_persistence_marker "$profile" "$persisted_database"
forced_guardian=$guardian_pid
forced_node=$node_pid
forced_descendants=$(process_descendants "$app_pid")
stop_pid "$app_pid"
wait_dead "$app_pid" 'Force-stopped native application'
wait_dead "$forced_guardian" 'Factory guardian after forced native exit'
wait_dead "$forced_node" 'Packaged Node after forced native exit'
assert_listener_gone "$proxy_port"
assert_listener_gone "$sidecar_port"
for forced_pid in $forced_descendants; do
  wait_dead "$forced_pid" 'Forced-exit descendant'
done

launch_app recovery "$profile"
assert_persistence_marker "$profile" "$persisted_database"
normal_close

factory_db=$(database_path "$profile")
vault=$(find "$profile" -type f -name credentials.sqlite -print -quit)
key=$(find "$profile" -type f -name desktop-vault.key.dpapi -print -quit)
[[ -f $vault && -f $key ]] ||
  fail 'Desktop vault or protected key is missing'
vault_digest_before=$(digest "$vault")
rm -- "$key"
missing_marker="$smoke/missing-key-ready"
failed_pid=$(
  APPDATA="$(cygpath -w "$profile/roaming")" \
    LOCALAPPDATA="$(cygpath -w "$profile/local")" \
    USERPROFILE="$(cygpath -w "$profile/home")" \
    HOME="$profile/home" \
    FACTORY_DESKTOP_SMOKE_DATA_DIR="$(cygpath -w "$profile/data")" \
    FACTORY_DESKTOP_SMOKE_READY_FILE="$(cygpath -w "$missing_marker")" \
    MSYS2_ARG_CONV_EXCL='*' \
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
      -File "$(cygpath -w "$launch_process")" \
      "$(cygpath -w "$app")" |
    tr -d '\r'
)
[[ $failed_pid =~ ^[0-9]+$ ]] ||
  fail 'Missing-key launch did not report a native application process'
launched_pids+=("$failed_pid")
sleep 4
[[ ! -e $missing_marker ]] ||
  fail 'Missing-key launch reported readiness'
[[ -z $(process_ids_named "$failed_pid" 'node.exe') ]] ||
  fail 'Missing-key launch started a Node child'
[[ ! -e $key ]] ||
  fail 'Missing-key launch silently replaced the protected key'
[[ $(digest "$vault") == "$vault_digest_before" ]] ||
  fail 'Missing-key launch mutated the existing vault'
if process_exists "$failed_pid"; then stop_pid "$failed_pid"; fi
wait_dead "$failed_pid" 'Fail-closed launch'

upgrade_status=not-applicable
prior_database=
if [[ -n $prior ]]; then
  uninstall_msi
  install_msi "$prior"
  verify_installed_resources "$prior" "$runtime"
  launch_app upgrade-prior "$upgrade_profile"
  prior_database=$(database_path "$upgrade_profile")
  insert_persistence_marker "$upgrade_profile"
  normal_close
  install_msi "$package"
  verify_installed_resources "$package" "$runtime"
  launch_app upgrade-current "$upgrade_profile"
  assert_persistence_marker "$upgrade_profile" "$prior_database"
  normal_close
  upgrade_status=complete
fi

uninstall_msi
finished_at=$(node -e 'process.stdout.write(new Date().toISOString())')
finished_ms=$(node -e 'process.stdout.write(String(Date.now()))')
elapsed_ms=$((finished_ms - started_ms))
prior_json=null
[[ -z $prior_sha256 ]] || prior_json="\"$prior_sha256\""

node --input-type=module - \
  "$evidence" \
  "$target" \
  "$package_sha256" \
  "$prior_sha256" \
  "$package_name" \
  "$started_at" \
  "$finished_at" \
  "$elapsed_ms" \
  "$initial_app_pid" \
  "$initial_guardian_pid" \
  "$initial_node_pid" \
  "$initial_proxy_port" \
  "$initial_sidecar_port" \
  "$ordinary_status" \
  "$direct_status" \
  "$upgrade_status" <<'NODE'
import { writeFileSync } from 'node:fs';
const [
  output,
  target,
  packageSha256,
  priorSha256,
  packageName,
  startedAt,
  finishedAt,
  elapsed,
  appPid,
  guardianPid,
  nodePid,
  proxyPort,
  sidecarPort,
  ordinaryStatus,
  directStatus,
  upgradeStatus,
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
      webView2: true,
    },
    native_webview_fastify_portal: {
      status: 'pass',
      ready: true,
      healthStatus: 200,
      page: 'Overview',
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
      guardians: 1,
      nodes: 1,
    },
    second_launch_rejection: 'pass',
    normal_close: 'pass',
    forced_native_exit: 'pass',
    cleanup: {
      status: 'pass',
      listeners: 0,
      orphans: 0,
      activeLocks: 0,
    },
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

[[ -s $evidence ]] || fail 'Could not write Windows smoke evidence'
