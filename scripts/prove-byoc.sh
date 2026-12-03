#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd -- "$root"
exec cargo run --quiet --locked --release --manifest-path "$root/src-byoc/Cargo.toml" -p byoc-proofs -- "$@"
