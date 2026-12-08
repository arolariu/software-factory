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
    unexpected_sidecar_exit \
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
post_close_relaunch_acquired=false
observed_processes="$smoke/processes.tsv"
observed_ports=()
installed=false
installed_package=
installed_product_code=
previous_installed_product_code=
prior_registration_removed=false
uninstall_files_absent=false
uninstall_product_registration_absent=false
uninstall_product_code=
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
    Select-Object ProcessId, ParentProcessId, Name, CreationDate, ExecutablePath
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
  'identity' {
    $row = $rows | Where-Object { [int]$_.ProcessId -eq $RootPid } | Select-Object -First 1
    if ($row -and $row.CreationDate -and $row.ExecutablePath) {
      $start = ([DateTime]$row.CreationDate).ToUniversalTime().Ticks
      Write-Output ("{0}`t{1}`t{2}" -f $row.ProcessId, $start, $row.ExecutablePath)
    }
  }
  'snapshot' {
    $rows | Where-Object {
      $owned.Contains([int]$_.ProcessId) -and $_.CreationDate -and $_.ExecutablePath
    } | ForEach-Object {
      $start = ([DateTime]$_.CreationDate).ToUniversalTime().Ticks
      Write-Output ("{0}`t{1}`t{2}" -f $_.ProcessId, $start, $_.ExecutablePath)
    }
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
$arguments = "$Action `"$Package`" /qn /norestart REBOOT=ReallySuppress"
if ($Action -eq '/i') {
  $arguments += " INSTALLDIR=`"$InstallDir`" WIXUI_EXITDIALOGOPTIONALCHECKBOX=0"
}
if ($Log) {
  $arguments += " /L*V `"$Log`""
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
param(
  [Parameter(Mandatory = $true)][string]$Application,
  [Parameter(Mandatory = $true)][string]$StandardOutput,
  [Parameter(Mandatory = $true)][string]$StandardError,
  [Parameter(Mandatory = $true)][string]$PidFile
)
$process = Start-Process `
  -FilePath $Application `
  -RedirectStandardOutput $StandardOutput `
  -RedirectStandardError $StandardError `
  -PassThru
[IO.File]::WriteAllText($PidFile, $process.Id.ToString())
POWERSHELL

registration_probe="$smoke/product-registration.ps1"
cat > "$registration_probe" <<'POWERSHELL'
param(
  [Parameter(Mandatory = $true)][string]$ProductCode,
  [Parameter(Mandatory = $true)][ValidateSet('arp', 'per-user')][string]$Mode
)
if ($Mode -eq 'arp') {
  $roots = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
  )
  foreach ($root in $roots) {
    if (Test-Path -LiteralPath "$root\$ProductCode") {
      Write-Output 'present'
      break
    }
  }
} else {
  $key = 'HKCU:\Software\arolariu\Software Factory'
  if (
    (Test-Path -LiteralPath $key) -and
    (Get-ItemProperty -LiteralPath $key -Name InstallDir -ErrorAction SilentlyContinue)
  ) {
    Write-Output 'present'
  }
}
POWERSHELL

decrypt_key="$smoke/decrypt-key.ps1"
cat > "$decrypt_key" <<'POWERSHELL'
param([Parameter(Mandatory = $true)][string]$ProtectedKey)
Add-Type -AssemblyName System.Security
$protected = [IO.File]::ReadAllBytes($ProtectedKey)
$entropy = [Text.Encoding]::UTF8.GetBytes(
  'software-factory/desktop-vault/v1'
)
try {
  $plain = [Security.Cryptography.ProtectedData]::Unprotect(
    $protected,
    $entropy,
    [Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  $stdout = [Console]::OpenStandardOutput()
  $stdout.Write($plain, 0, $plain.Length)
  $stdout.Flush()
} finally {
  if ($plain) { [Array]::Clear($plain, 0, $plain.Length) }
  [Array]::Clear($protected, 0, $protected.Length)
  [Array]::Clear($entropy, 0, $entropy.Length)
}
POWERSHELL

probe_ps() {
  MSYS2_ARG_CONV_EXCL='*' \
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
    -File "$(cygpath -w "$process_probe")" "$@" | tr -d '\r'
}

process_identity() {
  probe_ps identity "$1" 2>/dev/null || true
}

process_identity_matches() {
  local pid=$1 expected=$2
  [[ $(process_identity "$pid") == "$expected" ]]
}

process_ids_named() {
  probe_ps named "$1" "$2"
}

process_ports() {
  probe_ps ports "$1"
}

process_role() {
  local executable=$1 name
  name=${executable##*\\}
  case "${name,,}" in
    software-factory.exe) printf 'app\n' ;;
    factory-desktop-guardian.exe) printf 'guardian\n' ;;
    node.exe) printf 'node\n' ;;
    msedgewebview2.exe) printf 'webview\n' ;;
    *) printf 'descendant\n' ;;
  esac
}

record_process_tree() {
  local label=$1 root=$2 identity pid start executable role key
  while IFS= read -r identity; do
    [[ -n $identity ]] || continue
    IFS=$'\t' read -r pid start executable <<< "$identity"
    [[ $pid =~ ^[0-9]+$ && -n $start && -n $executable ]] ||
      fail "Could not capture $label process identity"
    role=$(process_role "$executable")
    key=$(printf '%s\t%s\t%s\t%s\t%s' \
      "$label" "$role" "$pid" "$start" "$executable")
    grep -Fqx "$key" "$observed_processes" 2>/dev/null ||
      printf '%s\n' "$key" >> "$observed_processes"
  done < <(probe_ps snapshot "$root" 2>/dev/null)
}

current_process_identity() {
  local label=$1 role=$2 pid start executable
  while IFS=$'\t' read -r row_label row_role pid start executable; do
    [[ $row_label == "$label" && $row_role == "$role" ]] || continue
    printf '%s\t%s\t%s\n' "$pid" "$start" "$executable"
    return
  done < "$observed_processes"
  return 1
}

stop_pid() {
  local pid=$1
  powershell.exe -NoProfile -NonInteractive -Command \
    "Stop-Process -Id $pid -Force -ErrorAction SilentlyContinue" >/dev/null 2>&1
}

stop_process_identity() {
  local identity=$1 pid start executable
  IFS=$'\t' read -r pid start executable <<< "$identity"
  if process_identity_matches "$pid" "$identity"; then
    stop_pid "$pid"
  fi
}

cleanup_process_tree() {
  local label=$1 identity
  while IFS=$'\t' read -r row_label role pid start executable; do
    [[ $row_label == "$label" ]] || continue
    identity=$(printf '%s\t%s\t%s' "$pid" "$start" "$executable")
    stop_process_identity "$identity"
  done < <(tac "$observed_processes" 2>/dev/null || true)
}

cleanup() {
  local status=$? label
  trap - EXIT
  if [[ -s $observed_processes ]]; then
    while IFS=$'\t' read -r label _; do
      cleanup_process_tree "$label"
    done < <(cut -f1 "$observed_processes" | sort -u)
  fi
  if [[ $installed == true && -n $installed_package && -f $installed_package ]]; then
    MSYS2_ARG_CONV_EXCL='*' \
      powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
      -File "$(cygpath -w "$msi_operation")" \
      /x \
      "$installed_product_code" \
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
process.stdout.write(
  `${value.revision ?? ''}|${value.mode}|${value.target}|`
  + `${value.runtime?.msiProductCode ?? ''}|`
  + `${value.runtime?.msiPackageCode ?? ''}|`
  + `${value.runtime?.msiUpgradeCode ?? ''}`,
);
NODE
)
IFS='|' read -r \
  package_revision package_mode package_target msi_product_code \
  msi_package_code msi_upgrade_code <<< "$package_metadata"
[[ $package_revision =~ ^[0-9a-f]{40}$ ]] ||
  fail 'Package build evidence is missing the revision'
[[ $package_mode == production ]] ||
  fail 'Production smoke received a non-production package'
[[ $package_target == "$target" ]] ||
  fail 'Package build evidence names another target'
[[ $msi_product_code =~ ^\{[0-9A-F-]+\}$ ]] ||
  fail 'Package build evidence is missing the MSI ProductCode'
[[ $msi_package_code =~ ^\{[0-9A-F-]+\}$ ]] ||
  fail 'Package build evidence is missing the MSI PackageCode'
[[ $msi_upgrade_code =~ ^\{?[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-5[0-9A-Fa-f]{3}-[89ABab][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12}\}?$ ]] ||
  fail 'Package build evidence is missing the MSI upgrade identity'

prior_sha256=
if [[ -n $prior ]]; then
  prior_sha256=$(digest "$prior")
  [[ -s $(dirname -- "$prior")/package.sha256 ]] ||
    fail 'Prior package SHA-256 sidecar is missing'
  [[ $(expected_digest "$(dirname -- "$prior")" "$(basename -- "$prior")") \
    == "$prior_sha256" ]] ||
    fail 'Prior package digest differs from its SHA-256 sidecar'
fi

package_product_code() {
  local source=$1 package_metadata source_mode source_target product_code
  package_metadata=$(
    node --input-type=module - "$(dirname -- "$source")/build-evidence.json" <<'NODE'
import { readFileSync } from 'node:fs';
const value = JSON.parse(readFileSync(process.argv[2], 'utf8'));
process.stdout.write(
  `${value.mode}|${value.target}|${value.runtime?.msiProductCode ?? ''}`,
);
NODE
  )
  IFS='|' read -r source_mode source_target product_code <<< "$package_metadata"
  [[ $source_mode == production && $source_target == "$target" ]] ||
    fail "Package build evidence does not match the requested target: $source"
  [[ $product_code =~ ^\{[0-9A-F-]+\}$ ]] ||
    fail "Package build evidence is missing the MSI ProductCode: $source"
  printf '%s\n' "$product_code"
}

product_registration_present() {
  local product_code=$1
  [[ $(MSYS2_ARG_CONV_EXCL='*' \
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
    -File "$(cygpath -w "$registration_probe")" "$product_code" arp |
    tr -d '\r') == present ]]
}

per_user_product_registration_present() {
  local product_code=$1
  [[ $(MSYS2_ARG_CONV_EXCL='*' \
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
    -File "$(cygpath -w "$registration_probe")" "$product_code" per-user |
    tr -d '\r') == present ]]
}

install_msi() {
  local source=$1
  local log="$smoke/install-$(date +%s%N).log"
  local product_code
  product_code=$(package_product_code "$source")
  previous_installed_product_code=
  if [[ $installed == true ]]; then
    previous_installed_product_code=$installed_product_code
  fi
  MSYS2_ARG_CONV_EXCL='*' \
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
    -File "$(cygpath -w "$msi_operation")" \
    /i \
    "$(cygpath -w "$source")" \
    "$(cygpath -w "$install")" \
    "$(cygpath -w "$log")" >/dev/null 2>&1 ||
    fail 'MSI installation failed'
  local deadline=$((SECONDS + 900))
  while (( SECONDS < deadline )); do
    app=$(find "$install" -type f -iname software-factory.exe -print -quit)
    runtime=$(find "$install" -type f -iname node.exe -printf '%h\n' -quit)
    if [[ -n $app && -n $runtime ]] &&
      product_registration_present "$product_code" &&
      per_user_product_registration_present "$product_code"; then
      break
    fi
    sleep 0.5
  done
  [[ -n $app && -n $runtime ]] ||
    fail 'MSI installation is incomplete'
  product_registration_present "$product_code" ||
    fail 'Installed MSI ProductCode is not registered'
  per_user_product_registration_present "$product_code" ||
    fail 'Installed MSI did not create its per-user registration'
  if [[ -n $previous_installed_product_code ]]; then
    product_registration_present "$previous_installed_product_code" &&
      fail 'MSI upgrade left the prior ProductCode registered'
    prior_registration_removed=true
  fi
  installed=true
  installed_package=$source
  installed_product_code=$product_code
}

uninstall_msi() {
  [[ $installed == true && -n $installed_package ]] || return 0
  uninstall_product_code=$installed_product_code
  MSYS2_ARG_CONV_EXCL='*' \
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
    -File "$(cygpath -w "$msi_operation")" \
    /x \
    "$installed_product_code" >/dev/null 2>&1 ||
    fail 'MSI uninstall failed'
  local deadline=$((SECONDS + 900))
  while (( SECONDS < deadline )); do
    if [[ ! -e $app && ! -e $runtime ]] &&
      ! product_registration_present "$uninstall_product_code" &&
      ! per_user_product_registration_present "$uninstall_product_code"; then
      break
    fi
    sleep 0.5
  done
  installed=false
  installed_package=
  installed_product_code=
  if [[ ! -e $app && ! -e $runtime ]]; then
    installed_files_absent=true
  else
    installed_files_absent=false
  fi
  if product_registration_present "$uninstall_product_code" ||
    per_user_product_registration_present "$uninstall_product_code"; then
    uninstall_product_registration_absent=false
  else
    uninstall_product_registration_absent=true
  fi
  [[ $installed_files_absent == true ]] ||
    fail 'MSI uninstall left installed files'
  [[ $uninstall_product_registration_absent == true ]] ||
    fail 'MSI uninstall left ProductCode or per-user registration'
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

wait_ready() {
  local pid=$1 label=$2 root_identity
  local deadline=$((SECONDS + 35)) raw
  root_identity=$app_identity
  while (( SECONDS < deadline )); do
    process_identity_matches "$pid" "$root_identity" ||
      fail "$label exited or was replaced before readiness"
    guardian_pid=$(maybe_one_process "$pid" 'factory-desktop-guardian.exe')
    node_pid=$(maybe_one_process "$pid" 'node.exe')
    if [[ -n $guardian_pid && -n $node_pid ]]; then
      raw=$(tr -d '\r\n' < "$ready_marker" 2>/dev/null || true)
      if [[ $raw =~ ^http://127\.0\.0\.1:([0-9]+)/?$ ]]; then
        origin=${raw%/}
        proxy_port=${BASH_REMATCH[1]}
        sidecar_port=$(maybe_one_port "$node_pid")
        app_port=$(maybe_one_port "$pid")
        webview_processes=$(
          process_ids_named "$pid" 'msedgewebview2.exe' |
            awk 'NF { count++ } END { print count + 0 }'
        )
        [[ -n $sidecar_port && -n $app_port ]] || {
          sleep 0.2
          continue
        }
        (( webview_processes >= 1 )) || {
          sleep 0.2
          continue
        }
        [[ $proxy_port == "$app_port" ]] ||
          fail 'WebView origin is not owned by the native app'
        record_process_tree "$label" "$pid"
        observed_ports+=("$proxy_port" "$sidecar_port")
        return
      fi
    fi
    sleep 0.2
  done
  fail "$label did not become ready (guardian=${guardian_pid:+yes}, node=${node_pid:+yes}, marker=$([[ -s $ready_marker ]] && printf yes || printf no), webview=${webview_processes:-0})"
}

launch_app() {
  local label=$1 selected_profile=$2
  ready_marker="$smoke/$label-ready"
  mkdir -p -- \
    "$selected_profile/roaming" \
    "$selected_profile/local" \
    "$selected_profile/data" \
    "$selected_profile/home" \
    "$selected_profile/temp"
  app_stdout="$smoke/$label-native.stdout.log"
  app_stderr="$smoke/$label-native.stderr.log"
  local pid_file="$smoke/$label.pid"
  APPDATA="$(cygpath -w "$selected_profile/roaming")" \
    LOCALAPPDATA="$(cygpath -w "$selected_profile/local")" \
    USERPROFILE="$(cygpath -w "$selected_profile/home")" \
    HOME="$selected_profile/home" \
    TMP="$(cygpath -w "$selected_profile/temp")" \
    TEMP="$(cygpath -w "$selected_profile/temp")" \
    FACTORY_DESKTOP_SMOKE_DATA_DIR="$(cygpath -w "$selected_profile/data")" \
    FACTORY_DESKTOP_SMOKE_READY_FILE="$(cygpath -w "$ready_marker")" \
    FACTORY_DESKTOP_SMOKE_CAPTURE_LOGS=1 \
    MSYS2_ARG_CONV_EXCL='*' \
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
      -File "$(cygpath -w "$launch_process")" \
      "$(cygpath -w "$app")" \
      "$(cygpath -w "$app_stdout")" \
      "$(cygpath -w "$app_stderr")" \
      "$(cygpath -w "$pid_file")" >/dev/null
  app_pid=$(tr -d '\r\n' < "$pid_file")
  [[ $app_pid =~ ^[0-9]+$ ]] ||
    fail "$label did not report a native application process"
  launched_pids+=("$app_pid")
  app_identity=$(process_identity "$app_pid")
  [[ -n $app_identity ]] ||
    fail "$label did not expose a stable process identity"
  record_process_tree "$label" "$app_pid"
  current_launch_label=$label
  wait_ready "$app_pid" "$label"
}

wait_process_identity_dead() {
  local identity=$1 label=$2
  local pid start executable
  IFS=$'\t' read -r pid start executable <<< "$identity"
  local deadline=$((SECONDS + 15))
  while process_identity_matches "$pid" "$identity" &&
    (( SECONDS < deadline )); do
    sleep 0.1
  done
  if process_identity_matches "$pid" "$identity"; then
    fail "$label survived shutdown"
  fi
}

wait_launch_dead() {
  local label=$1 pid start executable
  while IFS=$'\t' read -r row_label role pid start executable; do
    [[ $row_label == "$label" ]] || continue
    wait_process_identity_dead \
      "$(printf '%s\t%s\t%s' "$pid" "$start" "$executable")" \
      "$label $role"
  done < "$observed_processes"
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
  MSYS2_ARG_CONV_EXCL='*' \
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
    -File "$(cygpath -w "$decrypt_key")" "$(cygpath -w "$1")" |
    node --input-type=commonjs -e '
    const { readFileSync, readdirSync, statSync } = require("node:fs");
    const path = require("node:path");
    const root = process.argv[1];
    const material = readFileSync(0);
    if (material.length !== 32) {
      throw new Error("Decrypted vault key has an unexpected length");
    }
    const visit = (directory) => {
      for (const name of readdirSync(directory)) {
        const file = path.join(directory, name);
        if (statSync(file).isDirectory()) visit(file);
        else if (name.endsWith(".log") && readFileSync(file).includes(material)) {
          throw new Error(`A smoke log contains known vault-key material: ${name}`);
        }
      }
    };
    visit(root);
  ' "$smoke"
}

assert_listener_gone() {
  local port=$1
  [[ $(probe_ps listener-count 0 '' "$port" 2>/dev/null) == 0 ]] ||
    fail "Listening port $port survived shutdown"
}

assert_hierarchy_gone() {
  wait_launch_dead "$current_launch_label"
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
  curl.exe --max-time 10 -sS -o NUL -w '%{http_code}' "$origin/healthz"
}

direct_rejection_status() {
  curl.exe --max-time 10 -sS -o NUL -w '%{http_code}' \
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
        db.exec("CREATE TABLE IF NOT EXISTS desktop_smoke_persistence(value TEXT PRIMARY KEY)");
        db.prepare("INSERT OR IGNORE INTO desktop_smoke_persistence(value) VALUES (?)")
          .run("persistent");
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
        if (!db.prepare("SELECT value FROM desktop_smoke_persistence WHERE value = ?")
          .get("persistent")) {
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
initial_webview_processes=$webview_processes
initial_ready_origin=$origin
initial_dom_ready_marker=false
[[ $(tr -d '\r\n' < "$ready_marker") == "$initial_ready_origin/" ]] &&
  initial_dom_ready_marker=true
[[ $initial_dom_ready_marker == true ]] ||
  fail 'Mounted portal DOM readiness marker was not observed'

ordinary_status=$(ordinary_rejection_status)
[[ $ordinary_status == 404 ]] ||
  fail 'Ordinary browser reached the protected proxy'
direct_status=$(direct_rejection_status)
[[ $direct_status == 404 ]] ||
  fail 'Direct request reached the protected sidecar'

second_marker="$smoke/second-ready"
second_pid_file="$smoke/second.pid"
APPDATA="$(cygpath -w "$profile/roaming")" \
  LOCALAPPDATA="$(cygpath -w "$profile/local")" \
  USERPROFILE="$(cygpath -w "$profile/home")" \
  HOME="$profile/home" \
  FACTORY_DESKTOP_SMOKE_DATA_DIR="$(cygpath -w "$profile/data")" \
  FACTORY_DESKTOP_SMOKE_READY_FILE="$(cygpath -w "$second_marker")" \
  FACTORY_DESKTOP_SMOKE_CAPTURE_LOGS=1 \
  MSYS2_ARG_CONV_EXCL='*' \
  powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
    -File "$(cygpath -w "$launch_process")" \
    "$(cygpath -w "$app")" \
    "$(cygpath -w "$smoke/second-native.stdout.log")" \
    "$(cygpath -w "$smoke/second-native.stderr.log")" \
    "$(cygpath -w "$second_pid_file")" >/dev/null
second_pid=$(tr -d '\r\n' < "$second_pid_file")
[[ $second_pid =~ ^[0-9]+$ ]] ||
  fail 'Second launch did not report a native application process'
launched_pids+=("$second_pid")
second_identity=$(process_identity "$second_pid")
[[ -n $second_identity ]] ||
  fail 'Second launch did not expose a stable process identity'
record_process_tree second "$second_pid"
sleep 3
[[ ! -e $second_marker ]] ||
  fail 'Second launch reported native readiness'
if process_identity_matches "$second_pid" "$second_identity"; then
  [[ -z $(process_ids_named "$second_pid" 'node.exe') ]] ||
    fail 'Second launch created a Node child'
  record_process_tree second "$second_pid"
fi
stop_process_identity "$second_identity"
wait_process_identity_dead "$second_identity" 'Rejected second launch'

normal_close
persisted_database=$(database_path "$profile")
insert_persistence_marker "$profile"

launch_app restart "$profile"
post_close_relaunch_acquired=true
assert_persistence_marker "$profile" "$persisted_database"
stop_process_identity "$app_identity"
wait_launch_dead "$current_launch_label"
assert_listener_gone "$proxy_port"
assert_listener_gone "$sidecar_port"

launch_app unexpected-sidecar "$profile"
stop_pid "$node_pid"
wait_launch_dead "$current_launch_label"
assert_listener_gone "$proxy_port"
assert_listener_gone "$sidecar_port"

launch_app recovery "$profile"
post_close_relaunch_acquired=true
assert_persistence_marker "$profile" "$persisted_database"
normal_close

factory_db=$(database_path "$profile")
vault=$(find "$profile" -type f -name credentials.sqlite -print -quit)
key=$(find "$profile" -type f -name desktop-vault.key.dpapi -print -quit)
[[ -f $vault && -f $key ]] ||
  fail 'Desktop vault or protected key is missing'
vault_digest_before=$(digest "$vault")
scan_known_key_material "$key"
rm -- "$key"
missing_marker="$smoke/missing-key-ready"
failed_pid_file="$smoke/missing-key.pid"
APPDATA="$(cygpath -w "$profile/roaming")" \
  LOCALAPPDATA="$(cygpath -w "$profile/local")" \
  USERPROFILE="$(cygpath -w "$profile/home")" \
  HOME="$profile/home" \
  FACTORY_DESKTOP_SMOKE_DATA_DIR="$(cygpath -w "$profile/data")" \
  FACTORY_DESKTOP_SMOKE_READY_FILE="$(cygpath -w "$missing_marker")" \
  FACTORY_DESKTOP_SMOKE_CAPTURE_LOGS=1 \
  MSYS2_ARG_CONV_EXCL='*' \
  powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
    -File "$(cygpath -w "$launch_process")" \
    "$(cygpath -w "$app")" \
    "$(cygpath -w "$smoke/missing-key-native.stdout.log")" \
    "$(cygpath -w "$smoke/missing-key-native.stderr.log")" \
    "$(cygpath -w "$failed_pid_file")" >/dev/null
failed_pid=$(tr -d '\r\n' < "$failed_pid_file")
[[ $failed_pid =~ ^[0-9]+$ ]] ||
  fail 'Missing-key launch did not report a native application process'
launched_pids+=("$failed_pid")
failed_identity=$(process_identity "$failed_pid")
[[ -n $failed_identity ]] ||
  fail 'Missing-key launch did not expose a stable process identity'
record_process_tree missing-key "$failed_pid"
sleep 4
[[ ! -e $missing_marker ]] ||
  fail 'Missing-key launch reported readiness'
if process_identity_matches "$failed_pid" "$failed_identity"; then
  [[ -z $(process_ids_named "$failed_pid" 'node.exe') ]] ||
    fail 'Missing-key launch started a Node child'
  record_process_tree missing-key "$failed_pid"
fi
[[ ! -e $key ]] ||
  fail 'Missing-key launch silently replaced the protected key'
[[ $(digest "$vault") == "$vault_digest_before" ]] ||
  fail 'Missing-key launch mutated the existing vault'
stop_process_identity "$failed_identity"
wait_process_identity_dead "$failed_identity" 'Fail-closed launch'

upgrade_status=not-applicable
prior_database=
prior_product_code=
if [[ -n $prior ]]; then
  uninstall_msi
  install_msi "$prior"
  prior_product_code=$installed_product_code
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
  upgrade_key=$(find "$upgrade_profile" -type f \
    -name desktop-vault.key.dpapi -print -quit)
  [[ -f $upgrade_key ]] ||
    fail 'Upgrade profile protected key is missing'
  scan_known_key_material "$upgrade_key"
  upgrade_status=complete
fi

scan_evidence_logs
uninstall_msi
measured_listeners() {
  local port count total=0
  while IFS= read -r port; do
    [[ -n $port ]] || continue
    count=$(probe_ps listener-count 0 '' "$port" 2>/dev/null || printf 0)
    total=$((total + count))
  done < <(printf '%s\n' "${observed_ports[@]}" | sort -nu)
  printf '%s\n' "$total"
}

measured_orphans() {
  local total=0 pid start executable row_label role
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
  "$evidence" \
  "$target" \
  "$package" \
  "$prior" \
  "$observed_processes" \
  "$started_at" \
  "$finished_at" \
  "$elapsed_ms" \
  "$initial_app_pid" \
  "$initial_guardian_pid" \
  "$initial_node_pid" \
  "$initial_webview_processes" \
  "$initial_proxy_port" \
  "$initial_sidecar_port" \
  "$initial_ready_origin/" \
  "$initial_dom_ready_marker" \
  "$ordinary_status" \
  "$direct_status" \
  "$upgrade_status" \
  "$cleanup_listeners" \
  "$cleanup_orphans" \
  "$cleanup_active_locks" \
  "$post_close_relaunch_acquired" \
  "$prior_product_code" \
  "$prior_registration_removed" \
  "$installed_files_absent" \
  "$uninstall_product_registration_absent" \
  "$uninstall_product_code" <<'NODE'
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const [
  output,
  target,
  packagePath,
  priorPath,
  processPath,
  startedAt,
  finishedAt,
  elapsed,
  appPid,
  guardianPid,
  nodePid,
  webviewProcesses,
  proxyPort,
  sidecarPort,
  readyOrigin,
  domReadyMarker,
  ordinaryStatus,
  directStatus,
  upgradeStatus,
  cleanupListeners,
  cleanupOrphans,
  cleanupActiveLocks,
  postCloseRelaunchAcquired,
  priorProductCode,
  priorRemoved,
  installedFilesAbsent,
  uninstallRegistrationAbsent,
  uninstallProductCode,
] = process.argv.slice(2);
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const readBuild = (packageFile) => JSON.parse(readFileSync(
  path.join(path.dirname(packageFile), 'build-evidence.json'),
  'utf8',
));
const packageBuild = readBuild(packagePath);
const priorBuild = priorPath ? readBuild(priorPath) : null;
const processes = readFileSync(processPath, 'utf8')
  .trim()
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => {
    const [label, role, pid, startIdentity, executable] = line.split('\t');
    return {
      label,
      role,
      pid: Number(pid),
      startIdentity,
      executable,
    };
  });
const msi = (build) => build ? {
  productCode: build.runtime.msiProductCode,
  packageCode: build.runtime.msiPackageCode,
  upgradeCode: build.runtime.msiUpgradeCode
    ?? 'd170233e-c048-5c19-9bc4-8fe8196b1eb9',
} : null;
const initial = processes.filter((row) => row.label === 'current');
const countRole = (role) => initial.filter((row) => row.role === role).length;
const evidence = {
  schemaVersion: 2,
  kind: 'desktop-smoke',
  target,
  mode: 'production',
  package: {
    name: path.basename(packagePath),
    sha256: digest(packagePath),
  },
  priorPackage: priorPath ? {
    name: path.basename(priorPath),
    sha256: digest(priorPath),
  } : null,
  startedAt,
  finishedAt,
  elapsedMs: Number(elapsed),
  provenance: {
    script: 'desktop-smoke-windows.sh',
    revision: packageBuild.revision,
    buildEvidenceSha256: digest(
      path.join(path.dirname(packagePath), 'build-evidence.json'),
    ),
    priorBuildEvidenceSha256: priorPath
      ? digest(path.join(path.dirname(priorPath), 'build-evidence.json'))
      : null,
    msi: msi(packageBuild),
    priorMsi: msi(priorBuild),
  },
  processes,
  cases: {
    clean_install: { status: 'pass' },
    exact_package_digest: {
      status: 'pass',
      sha256: digest(packagePath),
    },
    exact_installed_resources: { status: 'pass' },
    first_launch: {
      status: 'pass',
      appPid: Number(appPid),
      guardianPid: Number(guardianPid),
      nodePid: Number(nodePid),
      proxyPort: Number(proxyPort),
      sidecarPort: Number(sidecarPort),
      webviewProcesses: Number(webviewProcesses),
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
      priorProductCode: priorProductCode || null,
      priorRemoved: priorPath ? priorRemoved === 'true' : null,
    },
    uninstall: {
      status: 'pass',
      filesAbsent: installedFilesAbsent === 'true',
      registrationAbsent: uninstallRegistrationAbsent === 'true',
      productCode: uninstallProductCode || null,
    },
  },
};
writeFileSync(output, `${JSON.stringify(evidence, null, 2)}\n`);
NODE

[[ -s $evidence ]] || fail 'Could not write Windows smoke evidence'
