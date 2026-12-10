#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd -- "$root"
manifest="$root/src-byoc/Cargo.toml"
cargo fmt --manifest-path "$manifest" --all -- --check
cargo clippy --manifest-path "$manifest" --workspace --all-targets --locked -- -D warnings
cargo test --manifest-path "$manifest" --workspace --locked "$@"

cargo build --manifest-path "$manifest" --bin factory-gateway --locked
gateway_bin="$root/src-byoc/target/debug/factory-gateway"
case "$(uname -s)" in
  MINGW* | MSYS*)
    gateway_bin="${gateway_bin}.exe"
    [[ -f "$gateway_bin" ]]
    gateway_bin="$(cygpath -w "$gateway_bin")"
    ;;
  *)
    [[ -x "$gateway_bin" ]]
    ;;
esac
FACTORY_GATEWAY_BIN="$gateway_bin" npx vitest run src/server/byoc/gateway-supervisor.test.ts
