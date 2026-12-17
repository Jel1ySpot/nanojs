#!/usr/bin/env bash
set -euo pipefail
export PATH="$PWD/target/${PROFILE:-debug}:$PATH"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export NJX_CACHE_DIR="$tmp/cache"
mkdir -p "$tmp/project/packages/"{app,utils,private}
cd "$tmp/project"
cat >nano.toml <<'TOML'
schema = 1
[workspace]
members = ["packages/*"]
[dependencies]
private = "workspace:*"
TOML
cat >packages/app/nano.toml <<'TOML'
schema = 1
[package]
name = "app"
[dependencies]
alias = { workspace = "utils", version = "^1.0" }
TOML
cat >packages/utils/nano.toml <<'TOML'
schema = 1
[package]
name = "utils"
version = "1.2.0"
[exports]
"." = "./index.js"
TOML
echo 'export const value=42' >packages/utils/index.js
echo '{"name":"private","main":"index.js"}' >packages/private/package.json
echo 'module.exports = 7' >packages/private/index.js
echo 'import {value} from "alias";console.log(value)' >packages/app/main.mjs
echo 'import "private"' >packages/app/ghost.mjs
njx sync
njx sync --frozen
test "$(nanojs packages/app/main.mjs)" = 42
test "$(njx run packages/app/main.mjs)" = 42
if nanojs packages/app/ghost.mjs 2>err; then exit 1; fi
grep -q MODULE_NOT_FOUND err
(cd packages/app && njx sync --frozen && test ! -e nano.lock && njx build main.mjs -o "$tmp/standalone")
test "$("$tmp/standalone")" = 42
# Git Bash exposes an MSYS /proc tree that native Windows programs cannot read.
if [[ $(uname -s) == Linux && -r /proc/self/maps ]]; then
    echo 'import "alias";import fs from "node:fs";console.log(fs.readFileSync("/proc/self/maps","utf8").includes(".njc"))' >packages/app/maps.mjs
    test "$(nanojs packages/app/maps.mjs)" = true
fi
echo 'export const value=8' >packages/utils/index.js
if njx sync --frozen 2>err; then exit 1;fi
njx sync
test "$(nanojs packages/app/main.mjs)" = 8
sed -i 's/1.2.0/2.0.0/' packages/utils/nano.toml
if njx sync 2>err; then exit 1;fi
grep -q 'violates' err
echo "njx workspace passed"
