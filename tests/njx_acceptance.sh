#!/usr/bin/env bash
# Offline integration checks. Run after cargo build with the default features.
set -euo pipefail
export PATH="$PWD/target/${PROFILE:-debug}:$PATH"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export NJX_CACHE_DIR="$work/cache" NANOJS_EXTRACT_DIR="$work/extract"
mkdir -p "$work/project/"{pkg,other,src,public}
cd "$work/project"
njx init
cat >> nano.toml <<'TOML'
p = { path = "pkg" }
hidden = { path = "other" }
TOML
cat > pkg/nano.toml <<'TOML'
schema = 1
[exports]
"." = "./index.ts"
"./common" = "./common.cjs"
"./ghost" = "./ghost.js"
[assets]
embed = ["data.txt"]
TOML
echo 'export default 42' > pkg/value.js
echo 'import x from "./value.js"; export const value: number = x + import.meta.asset("data.txt")[0]' > pkg/index.ts
echo 'import "hidden"' > pkg/ghost.js
echo A > pkg/data.txt
echo 'module.exports = [require("./config.json").ok, __filename]' > pkg/common.cjs
echo '{"ok":true}' > pkg/config.json
echo '{"main":"index.js"}' > other/package.json
echo 'module.exports = 1' > other/index.js
echo 'import {value} from "p"; import c from "p/common"; console.log(value, c[0], c[1].replaceAll("\\", "/").endsWith("/common.cjs"))' > src/app.mjs
echo 'console.log(require("p/common")[0])' > src/main.cjs
echo 'import "p/ghost"' > ghost.mjs
echo 'import "p/value"' > private.mjs
njx sync
njx sync --frozen
test "$(nanojs src/app.mjs)" = "107 true true"
test "$(nanojs src/main.cjs)" = true
if nanojs ghost.mjs 2> err; then exit 1; fi
grep -q MODULE_NOT_FOUND err
if nanojs private.mjs 2> err; then exit 1; fi
grep -q ERR_PACKAGE_PATH_NOT_EXPORTED err
njx build src/app.mjs -o "$work/app"
echo hello > public/hello.txt
echo 'import fs from "node:fs";console.log(fs.readFileSync(new URL("./public/hello.txt",import.meta.url),"utf8").trim())' > disk.mjs
njx build disk.mjs --include 'public/**' -o "$work/disk"
echo bad >> pkg/value.js
if njx sync --frozen 2> err; then exit 1; fi
for archive in deps/locked/*.njc; do
    mv "$archive" "$archive.orig"
    head -c 119 "$archive.orig" > "$archive"
done
if nanojs src/app.mjs 2> err; then exit 1; fi
grep -q ERR_INVALID_NJC err
cd "$work"
mv project moved
mv cache offline
test "$(./app)" = "107 true true"
test ! -e extract
test "$(./disk)" = hello
test "$(./disk)" = hello
mkdir "$work/fallback"
fallback="$work/fallback/nanojs-$(id -u)"
if command -v cygpath >/dev/null; then
    fallback="$work/fallback/nanojs"
fi
test "$(env -u HOME -u XDG_CACHE_HOME -u NANOJS_EXTRACT_DIR TMPDIR="$work/fallback" TMP="$work/fallback" TEMP="$work/fallback" ./disk)" = hello
find "$fallback" -name .ready | grep -Eq '/[0-9a-f]{16}/\.ready$'
mkdir scripts
cd scripts
cat > monitor.ts <<'TS'
#!/usr/bin/env njx
/* --- nano
features = ["node"]
--- */
const n: number = 17
console.log(n)
TS
njx lock monitor.ts
chmod +x monitor.ts
test "$(./monitor.ts)" = 17
njx eject monitor.ts
test -e nano.lock
test -e nano.toml
test "$(njx run monitor.ts)" = 17
echo "njx acceptance passed"
