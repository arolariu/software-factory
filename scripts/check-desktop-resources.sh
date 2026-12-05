#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

[[ $# == 3 ]] ||
  {
    printf 'Usage: check-desktop-resources.sh <runtime directory> <target> <revision>\n' >&2
    exit 2
  }

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
exec node "$script_dir/desktop-resource-manifest.mjs" check \
  --root "$1" \
  --target "$2" \
  --revision "$3"
