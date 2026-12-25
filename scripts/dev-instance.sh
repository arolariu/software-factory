#!/usr/bin/env bash
# Finds, stops and starts development copies of Software Factory. The skills in .github/skills use it.
set -euo pipefail
export LC_ALL=C

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

usage='Usage: dev-instance.sh status web|desktop | data web|desktop | stop web|desktop <pid> | start web|desktop'
port=${PORT:-3000}
dev_id=dev.arolariu.softwarefactory.dev
case "$(uname -s)" in
  MINGW* | MSYS*) platform=windows ;;
  Darwin) platform=macos ;;
  *) platform=linux ;;
esac

# Prints the one real path of a folder, with forward slashes.
real_path() {
  local path
  [[ $1 != - ]] || return 1 # To cd, that is the folder before.
  path=$(cd -- "$1" 2>/dev/null && pwd -P) || return 1
  if [[ $platform == windows ]]; then cygpath -m "$path"; else printf '%s\n' "$path"; fi
}

repo=$(real_path "$(dirname -- "${BASH_SOURCE[0]}")/..")
# What this checkout runs: the lock for its build output, and the data folder of each web copy.
own=src-tauri/target/dev
lock=$repo/$own/lock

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

# Prints "pid<TAB>started<TAB>program<TAB>folder<TAB>command" for each process that could be ours, with forward slashes. The
# folder is where it runs. Windows doesn't tell that, but the server's database library is always in its checkout. A "?" stands
# for what this user may not see, and "-" for a process without that library.
processes() {
  local all pid started command program folder
  if [[ $platform == windows ]]; then
    # shellcheck disable=SC2016 # PowerShell expands these.
    powershell.exe -NoProfile -NonInteractive -Command '
      $ErrorActionPreference = "Stop"
      [Console]::OutputEncoding = [Text.Encoding]::UTF8
      Get-CimInstance Win32_Process | Where-Object { $_.Name -eq "node.exe" -or ($_.Name -eq "software-factory.exe" -and $_.ExecutablePath) } | ForEach-Object {
        $program = if ($_.ExecutablePath) { $_.ExecutablePath } else { "?" }
        $command = if ($_.CommandLine) { $_.CommandLine } else { $program }
        $folder = "-"
        if ($command -match "dist[/\\]server[/\\]main\.js") {
          try {
            $library = (Get-Process -Id $_.ProcessId).Modules.FileName -match "[/\\]node_modules[/\\]better-sqlite3[/\\]" | Select-Object -First 1
            if ($library) { $folder = $library -replace "[/\\]node_modules[/\\]better-sqlite3[/\\].*", "" }
          } catch { $folder = "?" }
        }
        "{0}`t{1:yyyy-MM-dd HH:mm}`t{2}`t{3}`t{4}" -f $_.ProcessId, $_.CreationDate, $program, $folder, $command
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
    program=$(link_of exe "$pid" 2>/dev/null) || program='?'
    folder=$(link_of cwd "$pid" 2>/dev/null) || folder='?'
    program=${program% (deleted)}
    printf '%s\t%s\t%s\t%s\t%s\n' "$pid" "$started" "${program:-?}" "${folder:-?}" "$command"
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
  local all pid started program folder command checkout
  local server='^"?([^"]*/)?node(js)?(\.exe)?"? +"?(([^"]*)/)?dist/server/main\.js"? *$'
  local app='^(.+)/src-tauri/target/([^/]+/)?debug/software-factory(\.exe)?$'
  # An empty answer must mean that nothing runs, so a failed lookup ends the script.
  all=$(processes) || fail 'Could not list the running processes.'
  while IFS=$'\t' read -r pid started program folder command; do
    if [[ $1 == web ]]; then
      [[ $program =~ /node(js)?(\.exe)?$ && $command =~ $server ]] || continue
      checkout=${BASH_REMATCH[5]}
      # "npm start" gives a relative path.
      [[ $checkout =~ ^(/|[A-Za-z]:/) ]] || checkout=$folder/$checkout
    else
      [[ $program =~ $app ]] || continue
      checkout=${BASH_REMATCH[1]}
      # A new build can have replaced the file while the old one runs. Linux still has the old one.
      [[ $platform != linux ]] || program=/proc/$pid/exe
      grep -qsaF "$dev_id" "$program" || continue
    fi
    checkout=$(real_path "$checkout") && is_checkout "$checkout" || continue
    printf '%s\t%s\t%s\n' "$pid" "$started" "$checkout"
  done <<< "$all"
}

# Tells whether this checkout has a running copy of an app.
runs_here() {
  local found
  found=$(instances "$1") || exit 1
  grep -qixF -e "$repo" < <(cut -f 3 <<< "$found")
}

# Prints the first process that serves the files of this checkout, or that may do so. Unlike the list of what can be stopped,
# this takes a server with any options, and one that this user can't look into.
server_here() {
  local all pid started program folder command rest path checkout is_absolute is_unsure=''
  all=$(processes) || fail 'Could not list the running processes.'
  while IFS=$'\t' read -r pid started program folder command; do
    if [[ $command == '?' ]]; then
      # Windows hides everything about a process of an administrator, but not its ports.
      if is_factory "$pid"; then printf '%s' "$pid"; return; fi
      continue
    fi
    [[ $program == '?' || $program =~ /node(js)?(\.exe)?$ ]] || continue
    # A container has its own files.
    [[ $command =~ (^|[\ \"/])dist/server/main\.js\"?(\ |$) && $command != *' --container' ]] || continue
    rest=${command%%dist/server/main.js*}
    [[ ${rest##*[ \"]} =~ ^(/|[A-Za-z]:/) ]] && is_absolute=yes || is_absolute=''
    # Paths and options can have spaces, so try each place where the path can begin.
    checkout=''
    while true; do
      if [[ $rest =~ ^(/|[A-Za-z]:/) ]]; then path=$rest; else path=$folder/$rest; fi
      if [[ -f $path/dist/server/main.js ]]; then checkout=$path; break; fi
      [[ $rest == *[\ \"=]* ]] || break
      rest=${rest#*[ \"=]}
    done
    if [[ -z $checkout ]]; then
      # An absolute path that isn't there is no file of this checkout.
      [[ -z $is_absolute ]] || continue
      # On Windows, the folder is the checkout.
      checkout=$folder
      if [[ $folder == - ]]; then is_unsure=yes; fi
    fi
    [[ $checkout == '?' ]] || checkout=$(real_path "$checkout") || continue
    if [[ $checkout == '?' ]] || grep -qixF -e "$repo" <<< "$checkout"; then
      printf '%s' "$pid"
      return
    fi
  done <<< "$all"
  # A server on Windows shows its checkout only once it has loaded its library.
  if [[ -n $is_unsure && ${1:-} != again ]]; then
    sleep 3
    server_here again
  fi
}

# Tells whether a process answers like our server.
is_factory() {
  local listening ports number
  listening=$(listeners) || fail 'Could not list the ports in use.'
  ports=$(awk -F '\t' -v pid="$1" '$1 == pid { print $2 }' <<< "$listening")
  for number in $ports; do
    if [[ $(curl -fsS -m 3 "http://127.0.0.1:$number/api/build" 2>/dev/null) == *'"builtAt"'* ]]; then return 0; fi
  done
  return 1
}

# Tells whether a process is a start of this script. Its number can belong to another process by now.
is_start() {
  local command
  [[ $1 =~ ^[0-9]+$ ]] || return 1
  command=$({ cat "/proc/$1/cmdline" 2>/dev/null || ps -p "$1" -o args= 2>/dev/null; } | tr '\0' ' ') || return 1
  [[ $command == *dev-instance.sh\ start\ * ]]
}

# Prints the data folder that a web copy was started with. Only this script notes it.
data_of() {
  local starter='' folder=''
  { read -r starter && read -r folder; } 2>/dev/null < "$1/$own/web-$2" || true
  if is_start "$starter"; then printf '%s' "$folder"; else printf 'unknown'; fi
}

status() {
  local found listening holder pid started checkout ports
  found=$(instances "$1") || exit 1
  listening=$(listeners) || exit 1
  if [[ -z $found ]]; then
    printf 'No development copy of the %s app is running.\n' "$1"
  else
    while IFS=$'\t' read -r pid started checkout; do
      ports=$(awk -F '\t' -v pid="$pid" '$1 == pid { print $2 }' <<< "$listening" | paste -sd, -)
      printf 'Running: pid %s, started %s, port %s, checkout %s\n' "$pid" "$started" "${ports:-none}" "$checkout"
      [[ $1 == desktop ]] || printf '  Its data folder: %s\n' "$(data_of "$checkout" "${ports%%,*}")"
    done <<< "$found"
  fi
  if is_building; then
    printf 'Busy: another start is building in this checkout. Wait for its app before you build or start anything here.\n'
  fi
  [[ $1 == web ]] || return 0
  holder=$(awk -F '\t' -v port="$port" '$2 == port { print $1; exit }' <<< "$listening")
  if [[ -n $holder ]] && ! grep -qxF -e "$holder" < <(cut -f 1 <<< "$found"); then
    printf 'Port %s belongs to another program: pid %s. Do not stop it.\n' "$port" "${holder/\?/unknown}"
  fi
}

data_dir() {
  if [[ $1 == web ]]; then
    local folder=${FACTORY_DATA_DIR:-data}
    [[ $folder =~ ^(/|[A-Za-z]:) ]] || folder=$repo/$folder
    printf '%s' "$folder"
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

# Both builds replace files that another build or a web server of this checkout would use. So a start holds a lock. It counts
# until the app of that start runs, because status and start see the app itself from then on.
is_building() {
  local pid='' app=''
  { read -r pid && read -r app; } 2>/dev/null < "$lock/start" || true
  is_start "$pid" && ! runs_here "$app"
}

take_lock() {
  local busy="Another start is building in this checkout. If that is wrong, delete $repo/$own."
  mkdir -p "$repo/$own"
  # Only one start at a time may look at the lock and replace an old one.
  mkdir "$lock.guard" 2>/dev/null || fail "$busy"
  trap 'rmdir "$lock.guard"' EXIT
  if [[ -d $lock ]] && is_building; then fail "$busy"; fi
  rm -rf -- "$lock"
  mkdir "$lock"
  printf '%s\n%s\n' "$$" "$1" > "$lock/start"
  rmdir "$lock.guard"
  trap clean_up EXIT
}

# Removes only what this start made: another one can have taken over.
clean_up() {
  local file
  kill "$keeper" 2>/dev/null || true
  for file in "$lock/start" "$repo/$own/web-$port"; do
    if [[ $(head -n 1 "$file" 2>/dev/null) == "$$" ]]; then rm -f -- "$file"; fi
  done
}

# Records everything the code can emit: all three signals, every trace, and metrics each second, which is the shortest
# interval. Log events have no level to raise. An OTLP endpoint from the environment still works.
full_telemetry() {
  export OTEL_SDK_DISABLED=false OTEL_TRACES_SAMPLER=always_on OTEL_METRIC_EXPORT_INTERVAL=1000
  export OTEL_TRACES_EXPORTER=otlp OTEL_METRICS_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp
}

# The server keeps two files of 10 MB, which is minutes at this rate. This keeps the file that it rotated out, as a second
# name for the same data or as a copy, and deletes the oldest after 200 files, or 2 GB.
keep_rotated() {
  local folder=$1/history rotated=$1/otel.1.ndjson name
  local -a kept=("$1"/history/*.ndjson)
  last=${last:-${kept[${#kept[@]} - 1]}}
  [[ -f $rotated && ! $rotated -ef $last ]] && ! cmp -s "$rotated" "$last" || return 0
  (umask 077 && mkdir -p "$folder")
  name=$folder/$(date -u +%Y%m%dT%H%M%SZ).ndjson
  if ! ln "$rotated" "$name" 2>/dev/null; then
    # Without its name, a half copy is no part of the history.
    cp -p "$rotated" "$folder/copy" && mv "$folder/copy" "$name" || { rm -f -- "$folder/copy"; return 0; }
  fi
  last=$name
  kept=("$folder"/*.ndjson)
  while ((${#kept[@]} > 200)); do
    rm -f -- "${kept[0]}"
    kept=("${kept[@]:1}")
  done
}

# Runs the app until it ends, with its history kept beside it.
run_with_history() {
  local folder=$1 result=0
  shift
  # The first start of the server can rotate the last file of the run before.
  keep_rotated "$folder"
  # It ends with the script, also when that is killed.
  while sleep 1 && kill -0 "$$" 2>/dev/null; do keep_rotated "$folder"; done &
  keeper=$!
  "$@" || result=$?
  return "$result"
}

# The full path tells the next check which checkout this is. Everything on stdout is in the telemetry files too.
serve() {
  node "$repo/dist/server/main.js" >/dev/null
}

start() {
  local listening running server
  keeper='' last=''
  cd "$repo"
  if [[ $1 == web ]]; then
    listening=$(listeners) || exit 1
    if grep -q "	$port$" <<< "$listening"; then fail "Port $port is in use."; fi
  fi
  take_lock "$1"
  if [[ $1 == desktop ]]; then
    running=$(instances desktop) || exit 1
    [[ -z $running ]] || fail 'A development copy of the desktop app is running.'
  fi
  server=$(server_here) || exit 1
  [[ -z $server ]] ||
    fail "Process $server runs a web server from this checkout, or may do so. This build would replace its files."
  full_telemetry
  if [[ $1 == web ]]; then
    npm run build || fail 'The build failed.'
    printf '%s\n%s\n' "$$" "$(data_dir web)" > "$repo/$own/web-$port"
    run_with_history "$(data_dir web)/telemetry" serve
  else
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
