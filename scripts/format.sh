#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

case "$*" in
    "") rust=(--all) js=--write cpp=(-i) ;;
    --check) rust=(--all --check) js=--check cpp=(--dry-run --Werror) ;;
    *) echo "Usage: $0 [--check]" >&2; exit 2 ;;
esac

cargo fmt "${rust[@]}"
prettier "$js" 'src/js/**/*.js' 'tests/*.mjs'
clang-format "${cpp[@]}" src/native/intl/icu4c/*.{cc,hpp}
