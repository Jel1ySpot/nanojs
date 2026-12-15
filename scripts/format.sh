#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

case "$*" in
    "") rust=(--all) js=--write ;;
    --check) rust=(--all --check) js=--check ;;
    *) echo "Usage: $0 [--check]" >&2; exit 2 ;;
esac

cargo fmt "${rust[@]}"
prettier "$js" 'src/js/**/*.js' 'tests/*.mjs'
