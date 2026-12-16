#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd -- "$root"
manifest="$root/src-byoc/Cargo.toml"
cargo fmt --manifest-path "$manifest" --all -- --check
cargo clippy --manifest-path "$manifest" --workspace --all-targets --locked -- -D warnings
cargo test --manifest-path "$manifest" --workspace --locked "$@"

cargo build --manifest-path "$manifest" --bin factory-gateway --bin factory-runner --locked
gateway_bin="$root/src-byoc/target/debug/factory-gateway"
runner_bin="$root/src-byoc/target/debug/factory-runner"
case "$(uname -s)" in
  MINGW* | MSYS*)
    gateway_bin="${gateway_bin}.exe"
    runner_bin="${runner_bin}.exe"
    [[ -f "$gateway_bin" ]]
    [[ -f "$runner_bin" ]]
    gateway_bin="$(cygpath -w "$gateway_bin")"
    runner_bin="$(cygpath -w "$runner_bin")"
    ;;
  *)
    [[ -x "$gateway_bin" ]]
    [[ -x "$runner_bin" ]]
    ;;
esac
FACTORY_GATEWAY_BIN="$gateway_bin" FACTORY_RUNNER_BIN="$runner_bin" npx vitest run src/server/slices/runners/gateway-supervisor.test.ts src/server/slices/runners/runner-e2e.test.ts
