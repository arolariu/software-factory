#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

case "${1:-}" in
  podman|both) mode=$1 ;;
  *) printf 'Usage: bash scripts/container-smoke.sh {podman|both} <registry-npmrc> [--browser]\n' >&2; exit 2 ;;
esac
[[ $# -ge 2 && $# -le 3 && -f $2 && ( $# -eq 2 || $3 == --browser ) ]] || exit 2
npm_config=$2
browser=${3:-}

# Windows CLI clients need native paths; Linux container and VM arguments must remain untouched.
export MSYS2_ARG_CONV_EXCL='*'
native_path() {
  if command -v cygpath >/dev/null; then cygpath -am -- "$1"; else realpath -- "$1"; fi
}
vm_path() {
  local path
  path=$(native_path "$1")
  case "$path" in
    [A-Za-z]:/*) local drive=${path:0:1}; printf '/mnt/%s/%s\n' "${drive,,}" "${path:3}" ;;
    *) printf '%s\n' "$path" ;;
  esac
}
ssh_command() {
  local arg
  for arg; do printf "'%s' " "${arg//\'/\'\\\'\'}"; done
}

if command -v cygpath >/dev/null; then
  machine=$(command podman machine list --format '{{.Name}} {{.Running}}' |
    awk '$2=="true" && $1 ~ /\*$/ {sub(/\*$/, "", $1); print $1; exit}')
  [[ -n $machine ]] || { printf 'The default Podman machine is not running.\n' >&2; exit 1; }
  connection=$(command podman system connection list --format '{{.Name}} {{.URI}}' |
    awk -v name="$machine" '$1==name {print $2}')
  [[ $connection =~ ^ssh://user@127\.0\.0\.1:[0-9]+/run/user/1000/podman/podman\.sock$ ]] ||
    { printf 'The default Podman machine needs an explicit local rootless connection.\n' >&2; exit 1; }
  podman() { command podman --connection "$machine" "$@"; }
else
  podman() { env -u CONTAINER_HOST -u CONTAINER_CONNECTION podman --remote=false "$@"; }
fi

scratch=$(mktemp -d "$PWD/.smoke.XXXXXX")
token="sf-smoke-${scratch##*.}"
token=${token,,}
tag="localhost/software-factory:$token"
fixture=src/server/core/composition/portal.image.test.ts
podman_names=("$token" "$token-fail")
moby_names=("$token" "$token-job")
volumes=("$token-data" "$token-restore")
moby_loaded=false
podman_built=false
# Neither may reach the image. The build stops at the first and never receives the second.
stray_fixture="src/server/$token.txt"
secret_fixture="src/server/.env.$token"

moby() { rdctl shell curl -fsS --unix-socket /var/run/docker.sock "$@"; }
api() { local method=$1 path=$2; shift 2; moby -X "$method" "http://localhost$path" "$@"; }
create() {
  api POST "/containers/create?name=$1" -H 'Content-Type: application/json' --data-binary "$2" >/dev/null
  api POST "/containers/$1/start" >/dev/null
}
forget() { api DELETE "/containers/$1?force=true" >/dev/null; }
archive_config_id() {
  local archive=$1 config
  config=$(tar -xOf "$archive" manifest.json | sed -n 's/.*"Config":[[:space:]]*"\([^"]*\)".*/\1/p')
  [[ -n $config ]] || return 1
  tar -xOf "$archive" "$config" | sha256sum | cut -d ' ' -f 1
}

cleanup() {
  local name
  if $podman_built; then
    for name in "${podman_names[@]}"; do podman rm -f "$name" >/dev/null 2>&1 || :; done
    for name in "${volumes[@]}"; do podman volume rm "$name" >/dev/null 2>&1 || :; done
    podman rmi "$tag" >/dev/null 2>&1 || :
  fi
  if $moby_loaded; then
    for name in "${moby_names[@]}"; do forget "$name" 2>/dev/null || :; done
    for name in "${volumes[@]}"; do api DELETE "/volumes/$name" >/dev/null 2>&1 || :; done
    api DELETE "/images/$tag" >/dev/null 2>&1 || :
  fi
  rm -f -- "$scratch/build.log" "$scratch/image.tar" "$scratch/moby-image.tar" "$stray_fixture" "$secret_fixture"
  rmdir -- "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

build_image() {
  if command -v cygpath >/dev/null; then
    # Podman's Windows client expects the native OpenSSH executable, not the MSYS shim.
    local openssh remote
    openssh="$(cygpath -u "${SYSTEMROOT:-C:\\Windows}")/System32/OpenSSH"
    remote=$(ssh_command podman build --format docker --file Containerfile --tag "$tag" \
      --secret "id=npm_config,src=$(vm_path "$npm_config")" "$(vm_path "$PWD")")
    PATH="$openssh:$PATH" command podman machine ssh "$machine" "$remote"
  else
    podman build --format docker --file Containerfile --tag "$tag" \
      --secret "id=npm_config,src=$(native_path "$npm_config")" .
  fi
}

printf 'Local files must not be packaged.\n' > "$stray_fixture"
printf 'Secrets must not reach the build.\n' > "$secret_fixture"
printf 'Checking that the image build stops at a stray file.\n'
podman_built=true
if build_image > "$scratch/build.log" 2>&1 || ! grep -q "$stray_fixture isn't a file the build uses" "$scratch/build.log"; then
  tail -n 40 -- "$scratch/build.log" >&2
  printf 'The build should have stopped at %s.\n' "$stray_fixture" >&2
  exit 1
fi
rm -- "$stray_fixture"
# The same check passes with the secret still in place, so the secret stayed out.
build_image
podman image exists "$tag"

curl_as() {
  local host=$1; shift
  if [[ $engine == podman ]]; then curl -H "Host: $host" "$@"; else rdctl shell curl -H "Host: $host" "$@"; fi
}
curl_portal() { curl_as factory.test "$@"; }

portal() {
  local volume=$1 public_origin=${2:-https://factory.test}
  if [[ $engine == podman ]]; then
    podman run -d --name "$token" --read-only --cap-drop ALL --security-opt no-new-privileges \
      --stop-timeout 10 --env "FACTORY_PUBLIC_ORIGIN=$public_origin" -v "$volume:/data" -p '127.0.0.1::3000' "$tag" >/dev/null
    address=$(podman port "$token" 3000/tcp)
  else
    create "$token" "{\"Image\":\"$tag\",\"StopTimeout\":10,\"Env\":[\"FACTORY_PUBLIC_ORIGIN=$public_origin\"],\"HostConfig\":{
      \"ReadonlyRootfs\":true,\"CapDrop\":[\"ALL\"],\"SecurityOpt\":[\"no-new-privileges\"],
      \"Binds\":[\"$volume:/data\"],\"PortBindings\":{\"3000/tcp\":[{\"HostIp\":\"127.0.0.1\",\"HostPort\":\"\"}]}}}"
    address=127.0.0.1:$(api GET "/containers/$token/json" |
      sed -n 's/.*"HostPort":"\([0-9][0-9]*\)".*/\1/p')
  fi
  origin="http://$address"
  local attempt
  for ((attempt=0; attempt<40; attempt++)); do
    if curl_portal -fsS --max-time 2 "$origin/healthz" 2>/dev/null | grep -q '"status":"ok"'; then return; fi
    sleep .25
  done
  printf '%s did not reach readiness at %s\n' "$engine" "$origin" >&2
  return 1
}

stop_portal() {
  if [[ $engine == podman ]]; then
    podman stop -t 10 "$token" >/dev/null
    [[ $(podman inspect --format '{{.State.ExitCode}}' "$token") == 0 ]]
    podman rm "$token" >/dev/null
  else
    api POST "/containers/$token/stop?t=10" >/dev/null
    api POST "/containers/$token/wait" | grep -q '"StatusCode":0'
    forget "$token"
  fi
}

mount_job() {
  local volume=$1 operation=$2 other=${3:-} user=node
  local binds="\"$volume:/data\""
  local -a args=(-v "$volume:/data")
  if [[ -n $other ]]; then args+=(-v "$other:/backup"); binds+=",\"$other:/backup\""; fi
  local entry command call
  case "$operation" in
    prepare) user=0:0; entry=sh; command='chown 1000:1000 /data && chmod 700 /data'; call="[\"-ec\",\"$command\"]" ;;
    readonly) user=0:0; entry=chmod; command='/data/factory.sqlite'; call="[\"400\",\"$command\"]" ;;
    *) entry=node; command=/fixture.test.ts; call="[\"$command\",\"$operation\"]" ;;
  esac

  if [[ $engine == podman ]]; then
    case "$operation" in
      prepare) podman run --rm "${args[@]}" --user "$user" --entrypoint "$entry" "$tag" -ec "$command" ;;
      readonly) podman run --rm "${args[@]}" --user "$user" --entrypoint "$entry" "$tag" 400 "$command" ;;
      *) podman run --rm "${args[@]}" --mount "type=bind,source=$(native_path "$fixture"),target=$command,ro=true" \
        --entrypoint node "$tag" "$command" "$operation" ;;
    esac
  else
    if [[ $user == node ]]; then binds+=",\"$(vm_path "$fixture"):/fixture.test.ts:ro\""; fi
    create "$token-job" "{\"Image\":\"$tag\",\"User\":\"$user\",\"Entrypoint\":[\"$entry\"],\"Cmd\":$call,
      \"HostConfig\":{\"Binds\":[$binds]}}"
    api POST "/containers/$token-job/wait" | grep -q '"StatusCode":0'
    forget "$token-job"
  fi
}

expect_bad_storage() {
  local name="$token-fail" volume=${1:-} options='{}' state attempt
  if [[ $engine == podman ]]; then
    local -a args=(--env FACTORY_PUBLIC_ORIGIN=https://factory.test --env FACTORY_DATA_DIR=/tmp)
    if [[ -n $volume ]]; then args=(--env FACTORY_PUBLIC_ORIGIN=https://factory.test -v "$volume:/data"); fi
    podman run -d --name "$name" "${args[@]}" "$tag" >/dev/null
  else
    name=$token-job
    if [[ -n $volume ]]; then options="{\"Env\":[\"FACTORY_PUBLIC_ORIGIN=https://factory.test\"],\"HostConfig\":{\"Binds\":[\"$volume:/data\"]}}"
    else options='{"Env":["FACTORY_PUBLIC_ORIGIN=https://factory.test","FACTORY_DATA_DIR=/tmp"]}'; fi
    create "$name" "{\"Image\":\"$tag\",${options:1}"
  fi
  for ((attempt=0; attempt<20; attempt++)); do
    if [[ $engine == podman ]]; then
      state=$(podman inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$name")
      if [[ $state == 'exited 1' ]]; then podman rm "$name" >/dev/null; return; fi
    elif api GET "/containers/$name/json" | grep -q '"Status":"exited","Running":false.*"ExitCode":1,'; then
      forget "$name"
      return
    fi
    sleep .25
  done
  printf '%s accepted unusable storage or exited unexpectedly\n' "$engine" >&2
  return 1
}

verify_engine() {
  local data=${volumes[0]} restored=${volumes[1]} volume path code html scripts bytes null_device=/dev/null
  if [[ $engine == podman ]] && command -v cygpath >/dev/null; then null_device=NUL; fi
  for volume in "$data" "$restored"; do
    if [[ $engine == podman ]]; then podman volume create "$volume" >/dev/null
    else api POST /volumes/create -H 'Content-Type: application/json' --data-binary "{\"Name\":\"$volume\"}" >/dev/null; fi
    mount_job "$volume" prepare
  done
  expect_bad_storage
  portal "$data"
  html=$(curl_portal -fsS -H 'Accept: text/html' "$origin/issues")
  # Check both Kit's entry modules and the chunks it preloads.
  if ! scripts=$(grep -oE '/assets/immutable/[a-zA-Z0-9._/-]+\.js' <<< "$html" | sort -u) ||
      ! grep -q '^/assets/immutable/entry/' <<< "$scripts"; then
    printf '%s served no portal entry scripts.\n' "$engine" >&2
    return 1
  fi
  while IFS= read -r path; do
    bytes=$(curl_portal -fsS -o "$null_device" -w '%{size_download}' "$origin$path")
    [[ $bytes -gt 0 ]] || { printf '%s served an empty script at %s.\n' "$engine" "$path" >&2; return 1; }
  done <<< "$scripts"
  for path in /issues/brainstorming /issues/brainstorming/example.1; do
    [[ $(curl_portal -fsS -H 'Accept: text/html' "$origin$path") == "$html" ]] ||
      { printf '%s did not serve the portal for %s.\n' "$engine" "$path" >&2; return 1; }
  done
  curl_portal -fsS "$origin/api/build" | grep -q '"revision":null,"builtAt":null,"runUrl":null'
  [[ $(curl_as other.test -sS -o "$null_device" -w '%{http_code}' "$origin/api/build") == 421 ]] ||
    { printf '%s answered for another host name.\n' "$engine" >&2; return 1; }
  for path in /api/missing /auth/github/missing /assets/missing.js; do
    code=$(curl_portal -sS -o "$null_device" -w '%{http_code}' -H 'Accept: text/html' "$origin$path")
    [[ $code == 404 ]]
  done
  if [[ $engine == podman ]]; then
    podman exec "$token" sh -ec 'test "$(id -u)" != 0 && test ! -e /app/src && test ! -e /app/.npmrc &&
      timeout 2 bash /app/healthcheck.sh &&
      test -s /etc/ssl/certs/ca-certificates.crt && test -e "/usr/lib/$(uname -m)-linux-gnu/libssl.so.3" &&
      test -e "/usr/lib/$(uname -m)-linux-gnu/libcrypto.so.3"'
    if [[ $browser == --browser ]]; then
      # Chromium opens the published port, so that has to be the public address.
      stop_portal
      portal "$data" http://127.0.0.1
      FACTORY_SMOKE_URL=$origin npm run test:browser
    fi
  fi
  stop_portal
  mount_job "$data" seed
  portal "$data"
  mount_job "$data" check
  mount_job "$data" backup "$restored"
  stop_portal
  portal "$restored"
  mount_job "$restored" check
  stop_portal
  mount_job "$restored" readonly
  expect_bad_storage "$restored"
  printf '%s smoke passed: readiness, route boundaries, Copilot runtime TLS prerequisites, shutdown, replacement, and SQLite online backup/restore.\n' "$engine"
}

engine=podman
verify_engine
if [[ $mode == both ]]; then
  [[ $(api GET /_ping) == OK ]]
  podman save --format docker-archive --output "$(native_path "$scratch")/image.tar" "$tag"
  archive_id=$(archive_config_id "$scratch/image.tar")
  origin_id=$(podman image inspect --format '{{.Id}}' "$tag")
  [[ ${origin_id#sha256:} == "$archive_id" ]] || { printf 'Archive config differs from the built image.\n' >&2; exit 1; }
  moby_loaded=true
  api POST '/images/load?quiet=true' -H 'Content-Type: application/x-tar' \
    --data-binary "@$(vm_path "$scratch/image.tar")" >/dev/null
  # Engine IDs differ; the exported config includes both runtime settings and root filesystem digests.
  api GET "/images/$tag/get" -o "$(vm_path "$scratch/moby-image.tar")"
  [[ $(archive_config_id "$scratch/moby-image.tar") == "$archive_id" ]] ||
    { printf 'Rancher imported a different image config or root filesystem.\n' >&2; exit 1; }
  engine=rancher-moby
  verify_engine
fi
