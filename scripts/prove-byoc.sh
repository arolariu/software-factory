#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd -- "$root"
manifest="$root/src-byoc/Cargo.toml"

usage() {
  cat <<'EOF'
Usage:
  scripts/prove-byoc.sh <byoc-proofs-args...>
  scripts/prove-byoc.sh --relay n0 [--relay-only] [--receipt <path>]
  scripts/prove-byoc.sh --relay-url <https://...> [--relay-only] [--receipt <path>]

Modes:
  Default:
    Forwards all arguments directly to `cargo run --locked --release -p byoc-proofs`.

  Opt-in remote relay smoke check (--relay / --relay-url):
    Runs an end-to-end two-endpoint iroh relay check (connect, 20 pings, 64 MiB echo,
    listener restart with the same key, and automatic reconnect) against n0's public
    relay or a self-hosted HTTPS iroh-relay URL.
EOF
}

relay_smoke_mode=0
relay_arg=""
relay_only=0
receipt_out=""

if [[ $# -gt 0 ]]; then
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    -*)
      for arg in "$@"; do
        case "$arg" in
          --relay | --relay-url)
            relay_smoke_mode=1
            break
            ;;
        esac
      done
      ;;
  esac
fi

if [[ "$relay_smoke_mode" -eq 0 ]]; then
  exec cargo run --quiet --locked --release --manifest-path "$manifest" -p byoc-proofs -- "$@"
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --relay)
      [[ $# -ge 2 ]] || { echo "Error: --relay requires a value (n0 or https://...)" >&2; exit 2; }
      relay_arg="$2"
      shift 2
      ;;
    --relay-url)
      [[ $# -ge 2 ]] || { echo "Error: --relay-url requires an https:// URL" >&2; exit 2; }
      relay_arg="$2"
      shift 2
      ;;
    --relay-only)
      relay_only=1
      shift
      ;;
    --receipt)
      [[ $# -ge 2 ]] || { echo "Error: --receipt requires a file path" >&2; exit 2; }
      receipt_out="$2"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown relay smoke option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$relay_arg" == "n0" ]]; then
  scenario="relay-n0"
elif [[ "$relay_arg" =~ ^https://[^[:space:]]+$ ]]; then
  scenario="relay-self-hosted"
else
  echo "Error: relay must be 'n0' or an https:// URL (got: '$relay_arg')" >&2
  exit 2
fi

cargo build --quiet --locked --release --manifest-path "$manifest" -p byoc-proofs
proofs_bin="$root/src-byoc/target/release/byoc-proofs"
case "$(uname -s)" in
  MINGW* | MSYS*)
    proofs_bin="${proofs_bin}.exe"
    ;;
esac

work_dir="$root/src-byoc/proofs/receipts/.relay-smoke-$$"
mkdir -p "$work_dir"
listen_pid=""
dial_pid=""

cleanup() {
  if [[ -n "$dial_pid" ]] && kill -0 "$dial_pid" 2>/dev/null; then
    kill "$dial_pid" 2>/dev/null || true
    wait "$dial_pid" 2>/dev/null || true
  fi
  if [[ -n "$listen_pid" ]] && kill -0 "$listen_pid" 2>/dev/null; then
    kill "$listen_pid" 2>/dev/null || true
    wait "$listen_pid" 2>/dev/null || true
  fi
  rm -rf "$work_dir"
}
trap cleanup EXIT

listen_receipt="$work_dir/listen-receipt.json"
dial_receipt="$work_dir/dial-receipt.json"
addr_file="${listen_receipt}.addr.json"
key_file="$work_dir/listener.key"
dial_log="$work_dir/dial.log"
listen_log="$work_dir/listen.log"

relay_flags=(--scenario "$scenario" --relay "$relay_arg")
if [[ "$relay_only" -eq 1 ]]; then
  relay_flags+=(--relay-only)
fi

echo "Starting BYOC remote relay smoke check (scenario=$scenario, relay=$relay_arg, relay_only=$relay_only)..."
"$proofs_bin" link-listen --receipt "$listen_receipt" --key-file "$key_file" "${relay_flags[@]}" >"$listen_log" 2>&1 &
listen_pid=$!

for _ in $(seq 1 60); do
  if [[ -s "$addr_file" ]]; then
    break
  fi
  if ! kill -0 "$listen_pid" 2>/dev/null; then
    echo "Error: link-listen exited before writing $addr_file" >&2
    cat "$listen_log" >&2
    exit 1
  fi
  sleep 0.5
done

if [[ ! -s "$addr_file" ]]; then
  echo "Error: timed out waiting for listener address at $addr_file" >&2
  cat "$listen_log" >&2
  exit 1
fi

"$proofs_bin" link-dial --receipt "$dial_receipt" --to "$addr_file" "${relay_flags[@]}" >"$dial_log" 2>&1 &
dial_pid=$!

restarted=0
for _ in $(seq 1 1200); do
  if grep -q "Now restart the listener:" "$dial_log" 2>/dev/null; then
    echo "Initial relay dial & throughput check passed; restarting listener with same key..."
    kill "$listen_pid" 2>/dev/null || true
    wait "$listen_pid" 2>/dev/null || true
    rm -f "$addr_file"
    sleep 1
    "$proofs_bin" link-listen --receipt "$listen_receipt" --key-file "$key_file" "${relay_flags[@]}" >>"$listen_log" 2>&1 &
    listen_pid=$!
    restarted=1
    break
  fi
  if ! kill -0 "$dial_pid" 2>/dev/null; then
    break
  fi
  sleep 0.5
done

dial_status=0
wait "$dial_pid" || dial_status=$?
dial_pid=""

listen_status=0
if [[ -n "$listen_pid" ]]; then
  if [[ "$restarted" -eq 0 || "$dial_status" -ne 0 ]]; then
    kill "$listen_pid" 2>/dev/null || true
  fi
  wait "$listen_pid" || listen_status=$?
  listen_pid=""
fi

cat "$dial_log"
if [[ "$dial_status" -ne 0 ]]; then
  echo "Error: link-dial failed with exit code $dial_status" >&2
  cat "$listen_log" >&2
  exit "$dial_status"
fi
if [[ "$restarted" -eq 1 && "$listen_status" -ne 0 ]]; then
  echo "Error: restarted link-listen failed with exit code $listen_status" >&2
  cat "$listen_log" >&2
  exit "$listen_status"
fi

if [[ -n "$receipt_out" ]]; then
  mkdir -p "$(dirname -- "$receipt_out")"
  cp "$dial_receipt" "$receipt_out"
  echo "Relay smoke receipt written to $receipt_out"
fi
echo "BYOC remote relay smoke check PASSED ($scenario)."

