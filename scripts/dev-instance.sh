#!/usr/bin/env bash
# Finds, stops and starts development copies of Software Factory. The skills in .github/skills use it.
set -euo pipefail
export LC_ALL=C

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

usage='Usage: dev-instance.sh status web|desktop | data web|desktop | stop web|desktop <pid> | start web|desktop'
repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
port=${PORT:-3000}
case "$(uname -s)" in
  MINGW* | MSYS*) platform=windows ;;
  Darwin) platform=macos ;;
  *) platform=linux ;;
esac

# Prints "pid<TAB>started<TAB>command" for every process, with forward slashes.
processes() {
  if [[ $platform == windows ]]; then
    # shellcheck disable=SC2016 # PowerShell expands these.
    powershell.exe -NoProfile -NonInteractive -Command '
      $ErrorActionPreference = "Stop"
      [Console]::OutputEncoding = [Text.Encoding]::UTF8
      Get-CimInstance Win32_Process | Where-Object { $_.Name -in "node.exe", "software-factory.exe" } | ForEach-Object {
        $command = if ($_.CommandLine) { $_.CommandLine } else { $_.ExecutablePath }
        "{0}`t{1:yyyy-MM-dd HH:mm}`t{2}" -f $_.ProcessId, $_.CreationDate, $command
      }' | tr -d '\r' | tr '\\' '/'
  else
    ps -axo pid=,lstart=,args= | awk '{
      command = $7; for (i = 8; i <= NF; i++) command = command " " $i
      printf "%s\t%s %s %s\t%s\n", $1, $3, $4, $5, command
    }'
  fi
}

# Prints "pid<TAB>port" for every port that a process listens on.
listeners() {
  if [[ $platform == windows ]]; then
    netstat -ano | tr -d '\r' | awk '$1 == "TCP" && $4 == "LISTENING" { n = split($2, a, ":"); print $5 "\t" a[n] }'
  elif command -v lsof >/dev/null; then
    lsof -nP -iTCP -sTCP:LISTEN -Fpn 2>/dev/null |
      awk '/^p/ { pid = substr($0, 2) } /^n/ { n = split($0, a, ":"); print pid "\t" a[n] }' || true
  else
    ss -Hltnp | awk '{ n = split($4, a, ":"); if (match($0, /pid=[0-9]+/)) print substr($0, RSTART + 4, RLENGTH - 4) "\t" a[n] }'
  fi | sort -u
}

# Prints the processes of one kind. The server's operator commands, such as setup-code, are no servers.
# Only a debug build of the app is a development copy: any other one uses the installed app's data.
instances() {
  local all pattern head=$'^[0-9]+\t[^\t]+\t"?([^"]*/)?'
  case $1 in
    web) pattern="${head}node(\\.exe)?\"? +\"?([^\"]*/)?dist/server/main\\.js\"?( --container)? *\$" ;;
    desktop) pattern="${head}src-tauri/target/([^/]+/)?debug/software-factory(\\.exe)?\"?( |\$)" ;;
    *) fail "$usage" ;;
  esac
  # An empty answer must mean that nothing runs, so a failed lookup ends the script.
  all=$(processes) && [[ -n $all || $platform == windows ]] || fail 'Could not list the running processes.'
  grep -E -- "$pattern" <<< "$all" || [[ $? == 1 ]]
}
checkout_of() {
  local path=${1#\"}
  if [[ $path =~ ^(.*)/src-tauri/target/ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  elif [[ $1 =~ [\"\ ]((/|[A-Za-z]:/)[^\"]*)/dist/server/main\.js ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  else
    printf 'unknown'
  fi
}

status() {
  local found holder pid started command ports
  found=$(instances "$1")
  local listening
  listening=$(listeners)
  if [[ -z $found ]]; then
    printf 'No development copy of the %s app is running.\n' "$1"
  else
    while IFS=$'\t' read -r pid started command; do
      ports=$(awk -F '\t' -v pid="$pid" '$1 == pid { print $2 }' <<< "$listening" | paste -sd, -)
      printf 'Running: pid %s, started %s, port %s, checkout %s\n' \
        "$pid" "$started" "${ports:-none}" "$(checkout_of "$command")"
    done <<< "$found"
  fi
  [[ $1 == web ]] || return 0
  holder=$(awk -F '\t' -v port="$port" '$2 == port { print $1 }' <<< "$listening" | head -n 1)
  if [[ -n $holder ]] && ! grep -q "^$holder	" <<< "$found"; then
    printf 'Port %s belongs to another program: pid %s. Do not stop it.\n' "$port" "$holder"
  fi
}

data_dir() {
  local id=dev.arolariu.softwarefactory.dev
  if [[ $1 == web ]]; then
    printf '%s' "${FACTORY_DATA_DIR:-$repo/data}"
  elif [[ $platform == windows ]]; then
    printf '%s' "$(cygpath -m "$LOCALAPPDATA")/$id"
  elif [[ $platform == macos ]]; then
    printf '%s' "$HOME/Library/Application Support/$id"
  else
    printf '%s' "${XDG_DATA_HOME:-$HOME/.local/share}/$id"
  fi
}

# Compares the database with the schema in the source, so this works before a build.
data() {
  [[ $1 == web || $1 == desktop ]] || fail "$usage"
  (
    cd "$repo"
    node --import ./scripts/ts-loader.mjs --input-type=module - "$(data_dir "$1")" <<'NODE'
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import SQLite from 'better-sqlite3';
import { SCHEMA_VERSION } from './src/server/core/persistence/migrations.ts';

const folder = resolve(process.argv[2]);
const file = join(folder, 'factory.sqlite');
console.log(`Data folder: ${folder}`);
if (!existsSync(file)) {
  console.log('Empty: the app starts with setup.');
} else {
  const db = new SQLite(file, { readonly: true, fileMustExist: true });
  const version = db.pragma('user_version', { simple: true });
  db.close();
  if (version === SCHEMA_VERSION) console.log(`Current: v${version}. Starting changes nothing.`);
  else if (version > SCHEMA_VERSION) console.log(`Too new: the database is v${version}, this checkout knows v${SCHEMA_VERSION}. The app will not start.`);
  else console.log(`Upgrade: starting takes the database from v${version} to v${SCHEMA_VERSION}. Older builds can't open it afterwards.`);
}
NODE
  )
  printf 'Telemetry: %s/telemetry\n' "$(data_dir "$1")"
}

stop() {
  local pid=$2
  local found
  found=$(instances "$1")
  grep -q "^$pid	" <<< "$found" || fail "Process $pid is no development copy of the $1 app. Nothing was stopped."
  if [[ $platform == windows ]]; then
    MSYS_NO_PATHCONV=1 taskkill.exe /PID "$pid" /T /F >/dev/null
  else
    kill -TERM "$pid"
  fi
  for _ in {1..40}; do
    found=$(instances "$1")
    if ! grep -q "^$pid	" <<< "$found"; then
      printf 'Stopped process %s.\n' "$pid"
      return
    fi
    sleep 0.5
  done
  fail "Process $pid is still running after 20 seconds."
}

# Records everything the code can emit: all three signals, every trace, and metrics each second, which is the shortest
# interval. Log events have no level to raise. An OTLP endpoint from the environment still works.
full_telemetry() {
  export OTEL_SDK_DISABLED=false OTEL_TRACES_SAMPLER=always_on OTEL_METRIC_EXPORT_INTERVAL=1000
  export OTEL_TRACES_EXPORTER=otlp OTEL_METRICS_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp
}

# The server keeps two files of 10 MB, which is minutes at this rate. This keeps each file that it rotates out, as a second
# name for the same data, and deletes the oldest after 200 files, or 2 GB.
keep_telemetry() {
  local folder=$1 rotated=$1/otel.1.ndjson newest name
  local -a kept
  while sleep 5; do
    kept=("$folder"/history/*.ndjson)
    newest=${kept[${#kept[@]} - 1]}
    if [[ -f $rotated && ! $rotated -ef $newest ]]; then
      (umask 077 && mkdir -p "$folder/history")
      name="$folder/history/$(date -u +%Y%m%dT%H%M%SZ).ndjson"
      ln "$rotated" "$name" 2>/dev/null || cp -p "$rotated" "$name" || true
      while ((${#kept[@]} >= 200)); do
        rm -f -- "${kept[0]}"
        kept=("${kept[@]:1}")
      done
    fi
  done
}

# Runs the app until it ends, with its history kept beside it.
run_with_history() {
  local keeper result=0
  keep_telemetry "$1" &
  keeper=$!
  shift
  # shellcheck disable=SC2064 # The process is known now.
  trap "kill $keeper 2>/dev/null || true" EXIT
  "$@" || result=$?
  kill "$keeper" 2>/dev/null || true
  return "$result"
}

# The full path tells the next check which checkout this is. Everything on stdout is in the telemetry files too.
serve() {
  node "$repo/dist/server/main.js" >/dev/null
}

start() {
  local listening
  if [[ $1 == web ]]; then
    [[ -f $repo/dist/server/main.js ]] || fail 'There is no build. Run "npm run build" first.'
    listening=$(listeners)
    if grep -q "	$port$" <<< "$listening"; then fail "Port $port is in use."; fi
    full_telemetry
    run_with_history "$(data_dir web)/telemetry" serve
  else
    [[ -z $(instances desktop) ]] || fail 'A development copy of the desktop app is running.'
    full_telemetry
    cd "$repo"
    run_with_history "$(data_dir desktop)/telemetry" npm run desktop:dev
  fi
}
case "$#:${1:-}:${2:-}" in
  2:status:web | 2:status:desktop) status "$2" ;;
  2:data:web | 2:data:desktop) data "$2" ;;
  3:stop:web | 3:stop:desktop) stop "$2" "$3" ;;
  2:start:web | 2:start:desktop) start "$2" ;;
  *) fail "$usage" ;;
esac
