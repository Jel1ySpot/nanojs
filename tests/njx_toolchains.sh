#!/usr/bin/env bash
# With NJX_TOOL_FIXTURE set, exercise pre-fetched caches without network.
set -euo pipefail
njx="$PWD/target/${PROFILE:-debug}/njx"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export NJX_CACHE_DIR="$tmp/cache"
unset TSC ESBUILD NANOJS
if [[ -n ${NJX_TOOL_FIXTURE:-} ]]; then
    mkdir -p "$NJX_CACHE_DIR"
    cp -R "$NJX_TOOL_FIXTURE/toolchains" "$NJX_CACHE_DIR/"
fi
cd "$tmp"
"$njx" toolchain install esbuild tsgo
export NJX_PROXY=http://127.0.0.1:1
"$njx" toolchain list >tools
mkdir "$tmp/home"
export HOME="$tmp/home" NJX_ROOT="$tmp/tools-root" SHELL=/bin/bash
"$njx" setup
"$njx" setup
test "$(grep -c 'export PATH' "$HOME/.bashrc")" = 1
for tool in nanojs njx esbuild tsgo; do test -x "$NJX_ROOT/bin/$tool"; done
grep -q '/tsgo-' tools
grep -q '/esbuild-' tools
echo 'const answer: number = 42; console.log(answer)' >main.ts
"$njx" check main.ts
# Hide any global esbuild so only the managed cache is usable.
test "$(PATH=/nonexistent "$njx" run main.ts)" = 42
echo 'const bad: number = "x"' >bad.ts
if "$njx" check bad.ts >result 2>&1; then exit 1; fi
grep -q TS2322 result
echo corrupt >> "$NJX_CACHE_DIR"/toolchains/esbuild-*/bin/esbuild
if PATH=/nonexistent "$njx" run main.ts 2>err; then exit 1; fi
grep -q 'corrupt cached esbuild' err
echo 'njx toolchains passed'
