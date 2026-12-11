#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() {
  printf 'BYOC runner packaging failed: %s\n' "$1" >&2
  exit 1
}

repo=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)

native_target() {
  case "$(uname -s):$(uname -m)" in
    Linux:x86_64) printf '%s' x86_64-unknown-linux-gnu ;;
    MINGW*:x86_64 | MSYS*:x86_64 | CYGWIN*:x86_64) printf '%s' x86_64-pc-windows-msvc ;;
    Darwin:arm64) printf '%s' aarch64-apple-darwin ;;
    *) fail 'This host is not one of the supported BYOC runner build targets' ;;
  esac
}

case $# in
  0)
    target=$(native_target)
    output="$repo/src-byoc/target/release-package"
    ;;
  1)
    target=$1
    output="$repo/src-byoc/target/release-package"
    ;;
  2)
    target=$1
    output=$2
    ;;
  *)
    fail 'Usage: package-byoc-runner.sh [target] [output-dir]'
    ;;
esac

case "$target" in
  x86_64-unknown-linux-gnu)
    expected_host=Linux
    expected_arch=x86_64
    archive_ext=tar.gz
    ;;
  x86_64-pc-windows-msvc)
    expected_host=Windows
    expected_arch=x86_64
    archive_ext=zip
    ;;
  aarch64-apple-darwin)
    expected_host=Darwin
    expected_arch=arm64
    archive_ext=tar.gz
    ;;
  *)
    fail "Unsupported BYOC runner target $target"
    ;;
esac

host=$(uname -s)
arch=$(uname -m)
if [[ $expected_host == Windows && $host != MINGW* && $host != MSYS* && $host != CYGWIN* ]] ||
  [[ $expected_host != Windows && $host != "$expected_host" ]] ||
  [[ $arch != "$expected_arch" ]]; then
  fail "Target $target must be built on its matching native host (detected $host:$arch)"
fi

version=$(
  awk '
    /^\[package\]/ { in_pkg = 1; next }
    /^\[/ { in_pkg = 0 }
    in_pkg && /^[[:space:]]*version[[:space:]]*=/ {
      sub(/^[^"]*"/, "")
      sub(/".*$/, "")
      print
      exit
    }
  ' "$repo/src-byoc/runner/Cargo.toml" | tr -d '\r'
)
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]] ||
  fail "Could not parse a valid semver version from src-byoc/runner/Cargo.toml (got '$version')"

rust_toolchain=1.95.0
rustc_binary=$(rustup which --toolchain "$rust_toolchain" rustc) ||
  fail "Pinned Rust toolchain $rust_toolchain is not installed (run: rustup toolchain install $rust_toolchain)"
cargo_binary=$(rustup which --toolchain "$rust_toolchain" cargo) ||
  fail "Pinned Cargo for toolchain $rust_toolchain is not available"
export RUSTC=$rustc_binary
export CARGO=$cargo_binary

build_bins=(--bin factory-runner)
if [[ $target == x86_64-pc-windows-msvc ]]; then
  build_bins+=(--bin factory-runnerw)
fi

"$cargo_binary" build \
  --release \
  --locked \
  --manifest-path "$repo/src-byoc/Cargo.toml" \
  --target "$target" \
  "${build_bins[@]}"

release_dir="$repo/src-byoc/target/$target/release"
mkdir -p -- "$repo/src-byoc/target"
scratch=$(mktemp -d "$repo/src-byoc/target/.package-byoc-runner.XXXXXX")
cleanup() {
  local status=$?
  trap - EXIT
  chmod -R u+w "$scratch" 2>/dev/null || true
  rm -rf -- "$scratch"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

stage_dir="$scratch/stage"
mkdir -p -- "$stage_dir"

if [[ $target == x86_64-pc-windows-msvc ]]; then
  [[ -f $release_dir/factory-runner.exe ]] || fail 'Missing release binary factory-runner.exe'
  [[ -f $release_dir/factory-runnerw.exe ]] || fail 'Missing release binary factory-runnerw.exe'
  cp -- "$release_dir/factory-runner.exe" "$stage_dir/factory-runner.exe"
  cp -- "$release_dir/factory-runnerw.exe" "$stage_dir/factory-runnerw.exe"
  stage_entries=(factory-runner.exe factory-runnerw.exe README.txt)
else
  [[ -f $release_dir/factory-runner ]] || fail 'Missing release binary factory-runner'
  cp -- "$release_dir/factory-runner" "$stage_dir/factory-runner"
  chmod 755 "$stage_dir/factory-runner"
  stage_entries=(factory-runner README.txt)
fi

cat > "$stage_dir/README.txt" <<EOF
Software Factory BYOC Runner v$version ($target)
================================================

Software Factory Runner executes Bring-Your-Own-Compute (BYOC) sessions on your
own workstation or server and connects to your Software Factory gateway over an
authenticated runner link (iroh).

Desktop quick start (embedded loopback UI)
------------------------------------------
- Windows: double-click factory-runnerw.exe (no console window) or run:
    factory-runner.exe ui
- macOS / Linux desktop: run:
    ./factory-runner ui

Your browser opens a local-only (127.0.0.1) control panel where you can:
1. Run Host Readiness checks (Doctor) and build the session image.
2. Paste a pairing ticket from Software Factory (Settings > Runners).
3. Enable the per-user background service so the runner starts on login/wake.

Headless server & CLI quick start
---------------------------------
All operations work from the CLI with zero GUI dependencies:

  factory-runner doctor --build
  printf '%s\n' "\$PAIRING_TICKET" | factory-runner pair --ticket-stdin [--name <runner-name>]
  factory-runner config show
  factory-runner config set --capacity <N|auto>
  factory-runner status
  factory-runner service install
  factory-runner unpair

On Linux servers, \`service install\` configures a per-user systemd unit
(~/.config/systemd/user/factory-runner.service) and checks lingering via
\`loginctl\`. When permitted, it runs \`loginctl enable-linger "\$USER"\` so user
services survive logout and start at boot; this is an account-wide setting that
persists after \`factory-runner service uninstall\` (disable it later with
\`loginctl disable-linger "\$USER"\`). If automatic enabling is denied, an
administrator can enable lingering manually:
  sudo loginctl enable-linger "\$USER"

In minimal containers or environments without systemd --user, run the worker
directly under your process supervisor:
  factory-runner run

To use the embedded UI over SSH port forwarding:
  factory-runner ui --no-open

Security & unsigned build notice
--------------------------------
- Verify the archive against its accompanying .sha256 file before running.
- Windows and macOS releases are currently unsigned development builds.
  Windows SmartScreen or macOS Gatekeeper may warn on first launch.
- The runner Ed25519 private key is stored in Windows Credential Manager on
  Windows, Secret Service (or a 0600 file on headless hosts) on Linux, and a
  0600 key file in the runner data directory on unsigned macOS builds.
EOF

mkdir -p -- "$output"
output=$(cd -- "$output" && pwd)
archive_name="factory-runner-$version-$target.$archive_ext"
archive_path="$output/$archive_name"
sha256_path="$archive_path.sha256"
rm -f -- "$archive_path" "$sha256_path"

if [[ $archive_ext == zip ]]; then
  win_tar="$(cygpath -u "${SYSTEMROOT:-C:\\Windows}")/System32/tar.exe"
  if [[ -x $win_tar ]]; then
    win_archive=$(cygpath -w "$archive_path")
    win_stage=$(cygpath -w "$stage_dir")
    "$win_tar" -a -cf "$win_archive" -C "$win_stage" "${stage_entries[@]}"
  elif command -v zip >/dev/null 2>&1; then
    (
      cd "$stage_dir"
      zip -q "$archive_path" "${stage_entries[@]}"
    )
  else
    fail 'Windows System32/tar.exe or zip is required to create the .zip archive'
  fi
else
  COPYFILE_DISABLE=1 tar -czf "$archive_path" -C "$stage_dir" "${stage_entries[@]}"
fi

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$1" | awk '{print $1}'
  else
    fail 'Neither sha256sum nor shasum is available to compute SHA-256'
  fi
}

digest=$(sha256_file "$archive_path")
printf '%s  %s\n' "$digest" "$archive_name" > "$sha256_path"

printf 'Packaged %s\n' "$archive_path"
printf 'SHA-256  %s  %s\n' "$digest" "$archive_name"
