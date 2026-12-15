#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ESBUILD="${ESBUILD:-esbuild}"
NANOJS="${NANOJS:-$ROOT/target/debug/nanojs}"

if ! command -v "$ESBUILD" >/dev/null 2>&1; then
  echo "esbuild not found; set ESBUILD to the esbuild binary" >&2
  exit 77
fi
if [ ! -x "$NANOJS" ]; then
  echo "nanojs binary not found at $NANOJS; build it or set NANOJS" >&2
  exit 77
fi

NANOJS="$(realpath "$NANOJS")"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

"$ESBUILD" "$ROOT/fixtures/esbuild/esm/entry.mjs" \
  --bundle --platform=node --target=es2022 --format=esm \
  --outfile="$WORK/esm.mjs"
"$ESBUILD" "$ROOT/fixtures/esbuild/cjs/entry.cjs" \
  --bundle --platform=node --target=es2022 --format=cjs \
  --outfile="$WORK/cjs.cjs"
"$ESBUILD" "$ROOT/fixtures/esbuild/iife/entry.js" \
  --bundle --platform=node --target=es2022 --format=iife \
  --outfile="$WORK/iife.js"

ESM_OUT="$("$NANOJS" "$WORK/esm.mjs" "$WORK/esm.txt")"
CJS_OUT="$("$NANOJS" "$WORK/cjs.cjs" "$WORK/cjs.txt")"
IIFE_OUT="$("$NANOJS" --format esm "$WORK/iife.js")"

test "$ESM_OUT" = "esm bundle:esm:x=1&y=2 esm.txt" || {
  echo "unexpected ESM output: $ESM_OUT" >&2
  exit 1
}
test "$CJS_OUT" = "cjs cjs-bundle cjs.txt" || {
  echo "unexpected CJS output: $CJS_OUT" >&2
  exit 1
}
test "$IIFE_OUT" = "iife 2 example.com" || {
  echo "unexpected IIFE output: $IIFE_OUT" >&2
  exit 1
}

NJX="$(realpath "$(dirname "$NANOJS")/njx")"
check_compiled_entry() {
  local source="$1" expected="$2"
  shift 2
  local stem="${source%.*}"
  "$NANOJS" compile "$source"
  (cd "$WORK"; "$NJX" build "$(basename "$source")" -o "$stem")
  local actual
  actual="$("$NANOJS" run "$stem.njc" "$@")"
  test "$actual" = "$expected" || {
    echo "unexpected $stem.njc output: $actual" >&2
    exit 1
  }
  actual="$("$stem" "$@")"
  test "$actual" = "$expected" || {
    echo "unexpected $stem executable output: $actual" >&2
    exit 1
  }
}

check_compiled_entry "$WORK/esm.mjs" "$ESM_OUT" "$WORK/esm.txt"
check_compiled_entry "$WORK/cjs.cjs" "$CJS_OUT" "$WORK/cjs.txt"
check_compiled_entry "$WORK/iife.js" "$IIFE_OUT"

echo "esbuild acceptance ok"
