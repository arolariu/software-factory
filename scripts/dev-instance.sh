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
dev_id=dev.arolariu.softwarefactory.dev
desktop_lock=$repo/src-tauri/target/dev-start.lock
on_exit=:
case "$(uname -s)" in
  MINGW* | MSYS*) platform=windows ;;
  Darwin) platform=macos ;;
  *) platform=linux ;;
esac

# Prints the program that a process runs, or its working folder.
link_of() {
  local kind=$1 pid=$2
  if [[ $platform == linux ]]; then
    readlink "/proc/$pid/$kind"
  else
    [[ $kind == cwd ]] || kind=txt
    lsof -w -a -p "$pid" -d "$kind" -Fn | sed -n 's/^n//p' | head -n 1
  fi
}

# Prints "pid<TAB>started<TAB>program<TAB>command" for each process that could be ours, with forward slashes.
processes() {
  local all pid started command program
  if [[ $platform == windows ]]; then
    # shellcheck disable=SC2016 # PowerShell expands these.
    powershell.exe -NoProfile -NonInteractive -Command '
      $ErrorActionPreference = "Stop"
      [Console]::OutputEncoding = [Text.Encoding]::UTF8
      Get-CimInstance Win32_Process | Where-Object { $_.Name -in "node.exe", "software-factory.exe" -and $_.ExecutablePath } | ForEach-Object {
        $command = if ($_.CommandLine) { $_.CommandLine } else { $_.ExecutablePath }
        "{0}`t{1:yyyy-MM-dd HH:mm}`t{2}`t{3}" -f $_.ProcessId, $_.CreationDate, $_.ExecutablePath, $command
      }' | tr -d '\r' | tr '\\' '/'
    return
  fi
  all=$(ps -axo pid=,lstart=,args= | awk '{
    command = $7; for (i = 8; i <= NF; i++) command = command " " $i
    printf "%s\t%s %s %s\t%s\n", $1, $3, $4, $5, command
  }')
  [[ -n $all ]] || return 1
  while IFS=$'\t' read -r pid started command; do
    [[ $command == *dist/server/main.js* || $command == *software-factory* ]] || continue
    # A process that ended since, or that belongs to another user, is not ours to stop.
    program=$(link_of exe "$pid" 2>/dev/null) || continue
    printf '%s\t%s\t%s\t%s\n' "$pid" "$started" "${program% (deleted)}" "$command"
  done <<< "$all"
}

# Turns the output of lsof into "pid<TAB>port". It fails in the same way for an error and for no match.
lsof_listeners() {
  local found
  if ! found=$(lsof -w -nP -iTCP -sTCP:LISTEN -Fpn 2>&1) && [[ -n $found ]]; then fail "$found"; fi
  awk '/^p/ { pid = substr($0, 2) } /^n/ { n = split($0, a, ":"); print pid "\t" a[n] }' <<< "$found"
}

# Prints "pid<TAB>port" for every port that a process listens on. The pid is "?" if the system doesn't tell it.
listeners() {
  if [[ $platform == windows ]]; then
    # The state is a translated word, but only a listener has port 0 on the other side.
    netstat -ano | tr -d '\r' | awk '$1 == "TCP" && $3 ~ /:0$/ { n = split($2, a, ":"); print $5 "\t" a[n] }'
  elif [[ $platform == macos ]]; then
    # lsof shows only the processes of this user, netstat shows all ports.
    lsof_listeners && netstat -an -p tcp | awk '$6 == "LISTEN" { n = split($4, a, "."); print "?\t" a[n] }'
  elif command -v ss >/dev/null; then
    ss -Hltnp | awk '{
      n = split($4, a, ":")
      print (match($0, /pid=[0-9]+/) ? substr($0, RSTART + 4, RLENGTH - 4) : "?") "\t" a[n]
    }'
  elif command -v lsof >/dev/null; then
    lsof_listeners
  else
    fail 'Install ss or lsof, so that this script can see which ports are in use.'
  fi | sort -u
}

is_checkout() {
  grep -qs '"name": "software-factory"' "$1/package.json" && [[ -d $1/src-tauri ]]
}

# Prints "pid<TAB>started<TAB>checkout" for the development copies of one app. Only these can be stopped, so anything that
# isn't surely one is left out: other programs, containers, operator commands such as setup-code, and builds of the desktop
# app that use the installed app's data.
instances() {
  local all listening pid started program command checkout port answer
  local server='^"?([^"]*/)?node(js)?(\.exe)?"? +"?(([^"]*)/)?dist/server/main\.js"? *$'
  local app='^(.+)/src-tauri/target/([^/]+/)?debug/software-factory(\.exe)?$'
  # An empty answer must mean that nothing runs, so a failed lookup ends the script.
  all=$(processes) || fail 'Could not list the running processes.'
  listening=$(listeners) || fail 'Could not list the ports in use.'
  while IFS=$'\t' read -r pid started program command; do
    if [[ $1 == web ]]; then
      [[ $program =~ /node(js)?(\.exe)?$ && $command =~ $server ]] || continue
      checkout=${BASH_REMATCH[5]}
      if [[ ! $checkout =~ ^(/|[A-Za-z]:/) ]]; then
        # "npm start" gives a relative path.
        if [[ $platform != windows ]]; then
          checkout=$(link_of cwd "$pid" 2>/dev/null)/$checkout || continue
          checkout=${checkout%/} checkout=${checkout%/.}
        else
          # Windows doesn't tell the working folder, so ask the server what it is.
          port=$(awk -F '\t' -v pid="$pid" '$1 == pid { print $2; exit }' <<< "$listening")
          [[ -n $port ]] && answer=$(curl -fsS -m 5 "http://127.0.0.1:$port/api/build" 2>/dev/null) &&
            [[ $answer == *'"builtAt"'* ]] || continue
          checkout=unknown
        fi
      fi
    else
      [[ $program =~ $app ]] || continue
      checkout=${BASH_REMATCH[1]}
      grep -qsaF "$dev_id" "$program" || continue
    fi
    [[ $checkout == unknown ]] || is_checkout "$checkout" || continue
    printf '%s\t%s\t%s\n' "$pid" "$started" "$checkout"
  done <<< "$all"
}

status() {
  local found listening holder pid started checkout ports apps
  found=$(instances "$1") || exit 1
  listening=$(listeners) || exit 1
  if [[ -z $found ]]; then
    printf 'No development copy of the %s app is running.\n' "$1"
  else
    while IFS=$'\t' read -r pid started checkout; do
      ports=$(awk -F '\t' -v pid="$pid" '$1 == pid { print $2 }' <<< "$listening" | paste -sd, -)
      printf 'Running: pid %s, started %s, port %s, checkout %s\n' "$pid" "$started" "${ports:-none}" "$checkout"
    done <<< "$found"
  fi
  if desktop_start_is_active; then
    apps=$(instances desktop) || exit 1
    grep -qixF -e "$repo" < <(cut -f 3 <<< "$apps") ||
      printf 'Busy: "start desktop" is building in this checkout. Wait for its app before you build or start anything here.\n'
  fi
  [[ $1 == web ]] || return 0
  holder=$(awk -F '\t' -v port="$port" '$2 == port { print $1; exit }' <<< "$listening")
  if [[ -n $holder ]] && ! grep -qxF -e "$holder" < <(cut -f 1 <<< "$found"); then
    printf 'Port %s belongs to another program: pid %s. Do not stop it.\n' "$port" "${holder/\?/unknown}"
  fi
}
data_dir() {
  if [[ $1 == web ]]; then
    printf '%s' "${FACTORY_DATA_DIR:-$repo/data}"
  elif [[ $platform == windows ]]; then
    printf '%s' "$(cygpath -m "$LOCALAPPDATA")/$dev_id"
  elif [[ $platform == macos ]]; then
    printf '%s' "$HOME/Library/Application Support/$dev_id"
  else
    printf '%s' "${XDG_DATA_HOME:-$HOME/.local/share}/$dev_id"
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
import {
  assertUpgradable, DatabaseTooNewError, OLDEST_UPGRADABLE_VERSION, SCHEMA_VERSION, UpgradeTooOldError,
} from './src/server/core/persistence/migrations.ts';

const folder = resolve(process.argv[2]);
const file = join(folder, 'factory.sqlite');
console.log(`Data folder: ${folder}`);
const db = existsSync(file) ? new SQLite(file, { readonly: true, fileMustExist: true }) : undefined;
const version = db?.pragma('user_version', { simple: true }) ?? 0;
try {
  if (db) assertUpgradable(db);
  if (version === 0) console.log('Empty: the app starts with setup.');
  else if (version === SCHEMA_VERSION) console.log(`Current: v${version}. Starting changes nothing.`);
  else console.log(`Upgrade: starting takes the database from v${version} to v${SCHEMA_VERSION}. Older builds can't open it afterwards.`);
} catch (error) {
  if (error instanceof DatabaseTooNewError) {
    console.log(`Can't open: the database is v${version}, this checkout knows v${SCHEMA_VERSION}. The app will not start.`);
  } else if (error instanceof UpgradeTooOldError) {
    console.log(`Can't open: the database is v${version}, this checkout upgrades only v${OLDEST_UPGRADABLE_VERSION} and later. The app will not start.`);
  } else throw error;
} finally {
  db?.close();
}
NODE
  )
  printf 'Telemetry: %s/telemetry\n' "$(data_dir "$1")"
}

stop() {
  local pid=$2
  local found
  [[ $pid =~ ^[0-9]+$ ]] || fail "$usage"
  found=$(instances "$1") || exit 1
  grep -q "^$pid	" <<< "$found" || fail "Process $pid is no development copy of the $1 app. Nothing was stopped."
  if [[ $platform == windows ]]; then
    MSYS_NO_PATHCONV=1 taskkill.exe /PID "$pid" /T /F >/dev/null
  else
    kill -TERM "$pid"
  fi
  for _ in {1..40}; do
    found=$(instances "$1") || exit 1
    if ! grep -q "^$pid	" <<< "$found"; then
      printf 'Stopped process %s.\n' "$pid"
      return
    fi
    sleep 0.5
  done
  fail "Process $pid is still running after 20 seconds."
}

# The build of the desktop app replaces files that a second build or a web server of this checkout would use. So its start
# holds a lock, which counts only while the process that took it is alive.
desktop_start_is_active() {
  local pid command
  pid=$(cat "$desktop_lock/pid" 2>/dev/null) || return 1
  command=$({ cat "/proc/$pid/cmdline" 2>/dev/null || ps -p "$pid" -o args= 2>/dev/null; } | tr '\0' ' ') || return 1
  [[ $command == *dev-instance.sh* ]]
}

lock_desktop_start() {
  mkdir -p "${desktop_lock%/*}"
  if ! mkdir "$desktop_lock" 2>/dev/null; then
    if [[ ! -f $desktop_lock/pid ]] || desktop_start_is_active; then
      fail "Another \"start desktop\" is at work in this checkout. If that is wrong, delete $desktop_lock."
    fi
    rm -rf -- "$desktop_lock"
    mkdir "$desktop_lock" || fail 'Another "start desktop" has just begun in this checkout.'
  fi
  printf '%s' "$$" > "$desktop_lock/pid"
}

unlock_desktop_start() {
  rm -rf -- "$desktop_lock"
}

# Records everything the code can emit: all three signals, every trace, and metrics each second, which is the shortest
# interval. Log events have no level to raise. An OTLP endpoint from the environment still works.
full_telemetry() {
  export OTEL_SDK_DISABLED=false OTEL_TRACES_SAMPLER=always_on OTEL_METRIC_EXPORT_INTERVAL=1000
  export OTEL_TRACES_EXPORTER=otlp OTEL_METRICS_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp
}

# The server keeps two files of 10 MB, which is minutes at this rate. This keeps each file that it rotates out, as a second
# name for the same data or as a copy, and deletes the oldest after 200 files, or 2 GB.
keep_telemetry() {
  local folder=$1 rotated=$1/otel.1.ndjson newest name
  local -a kept
  while sleep 1; do
    kept=("$folder"/history/*.ndjson)
    newest=${kept[${#kept[@]} - 1]}
    if [[ -f $rotated && ! $rotated -ef $newest ]] && ! cmp -s "$rotated" "$newest"; then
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
  trap "kill $keeper 2>/dev/null || true; $on_exit" EXIT
  "$@" || result=$?
  return "$result"
}

# The full path tells the next check which checkout this is. Everything on stdout is in the telemetry files too.
serve() {
  node "$repo/dist/server/main.js" >/dev/null
}

start() {
  local listening running
  if [[ $1 == web ]]; then
    [[ -f $repo/dist/server/main.js ]] || fail 'There is no build. Run "npm run build" first.'
    listening=$(listeners) || exit 1
    if grep -q "	$port$" <<< "$listening"; then fail "Port $port is in use."; fi
    full_telemetry
    run_with_history "$(data_dir web)/telemetry" serve
  else
    running=$(instances desktop) || exit 1
    [[ -z $running ]] || fail 'A development copy of the desktop app is running.'
    running=$(instances web) || exit 1
    if grep -qixF -e "$repo" -e unknown < <(cut -f 3 <<< "$running"); then
      fail 'A web server runs from this checkout. This build would delete its files.'
    fi
    lock_desktop_start
    on_exit=unlock_desktop_start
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
