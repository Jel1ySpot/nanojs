#!/usr/bin/env bash
set -euo pipefail
export PATH="$PWD/target/${PROFILE:-debug}:$PATH"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export NJX_CACHE_DIR="$tmp/cache" NJX_ROOT="$tmp/root" HOME="$tmp/home"
mkdir -p "$HOME" "$tmp/project/pkg" "$tmp/signatures"
cd "$tmp/project"
# Help and usage errors must not create a project or populate the cache.
njx --help | grep -q toolchain
njx build --help | grep -q -- '--profile'
if njx sync --unknown 2>err; then exit 1; fi
grep -q -- '--unknown' err
test ! -e nano.lock && test ! -e deps && test ! -e "$NJX_CACHE_DIR"
cat >nano.toml <<'TOML'
schema = 1
[tasks]
echo = "printf '%s'"
[bin]
local-cli = "./app.mjs"
[dependencies]
lib = {path = "pkg"}
TOML
cat >pkg/nano.toml <<'TOML'
schema = 1
[bin]
hello = "./cli.ts"
[exports]
"." = "./index.js"
"./err" = "./err.cjs"
"./throw" = "./throw.cjs"
[runtime]
features = ["node"]
TOML
echo 'export default 9' >pkg/asset.txt
echo 'export const value=42;export const unused="remove-me-by-tree-shaking"' >pkg/index.js
echo 'import {value} from "./index.js";console.log(value,process.argv[2])' >pkg/cli.ts
echo 'throw new Error("fixture")' >pkg/throw.cjs
echo 'module.exports = new Error().stack' >pkg/err.cjs
echo 'import {value} from "lib";console.log(value)' >app.mjs
test "$(njx task echo 'a b; exit 1')" = 'a b; exit 1'
test "$(njx bin local-cli)" = 42
asset=$(find "$NJX_CACHE_DIR/src" -name asset.txt)
# Git Bash translates command arguments, but paths written into JS are literal.
if command -v cygpath >/dev/null; then asset=$(cygpath -m "$asset"); fi
printf 'import value from "%s";console.log(value)\n' "$asset" >absolute.mjs
test "$(nanojs absolute.mjs)" = 9
test "$(njx bin hello world)" = '42 world'
test "$(njx bin hello --help)" = '42 --help'
test "$(njx task echo --help)" = '--help'
echo 'console.log(JSON.stringify(process.argv.slice(2)))' >args.mjs
test "$(njx args.mjs --help --frozen 'two words')" = '["--help","--frozen","two words"]'
test "$(njx run args.mjs --no-cooldown)" = '["--no-cooldown"]'
njx install lib
njx install .
test "$("$NJX_ROOT/bin/local-cli")" = 42
njx build app.mjs --bundle -o packed
test "$(./packed)" = 42
if grep -aq remove-me-by-tree-shaking packed; then exit 1; fi
grep -q 'runtime_features' nano.lock
cat >standard.mjs <<'JS'
import api, { compile } from "nanojs";
import { fs } from "nanojs:std";
console.log(api === globalThis.njs, fs === api.fs, compile("export default 1") instanceof Uint8Array);
JS
njx build standard.mjs --bundle -o standard
test "$(./standard)" = "true true true"
# Keep an ESM export so the bundled CommonJS module needs a local require.
echo 'module.exports = require("path").basename("dir/demo")' >dep.cjs
cat >interop.ts <<'TS'
import name from "./dep.cjs";
export const value: string = name;
console.log(value, typeof globalThis.require);
TS
njx build interop.ts --bundle -o interop
test "$(./interop)" = "demo undefined"
test "$(njx run interop.ts)" = "demo undefined"
echo 'import stack from "lib/err";console.log(stack)' >err.mjs
nanojs err.mjs >stack
grep -q 'path:.*err.cjs' stack
if grep -q "$NJX_CACHE_DIR" stack; then exit 1; fi
echo 'import "lib/throw"' >throw.mjs
if nanojs throw.mjs 2>error; then exit 1; fi
grep -q 'path:.*throw.cjs' error
if grep -q "$NJX_CACHE_DIR" error; then exit 1; fi
export NJX_SIGNATURE_DIR="$tmp/signatures"
python3 - <<'PY'
import hashlib,pathlib,struct,os
for f in pathlib.Path("deps/locked").glob("*.njc"):
    key=hashlib.sha256(f.read_bytes()).hexdigest()
    (pathlib.Path(os.environ["NJX_SIGNATURE_DIR"])/(key+".sig")).write_bytes(struct.pack("<HHI32s",1,0,3,b"k")+b"sig")
PY
njx sync --frozen
grep -aq NJSSIG deps/locked/*.njc
test "$(nanojs app.mjs)" = 42
python3 - <<'PY'
import json,pathlib,hashlib
root=pathlib.Path("deps/locked")
idx=root/"index.njl"
doc=json.loads(idx.read_bytes())
for k,m in doc["packages"].items():
    path=root/k
    data=path.read_bytes()
    assert data[-16:-10]==b"NJSSIG"
    data=data[:-1]+b"x"
    path.write_bytes(data)
    m["sha256"]=hashlib.sha256(data).hexdigest()
idx.write_text(json.dumps(doc))
PY
if nanojs app.mjs 2>error; then exit 1; fi
grep -q ERR_INVALID_NJC error
mv pkg ../gone
mv "$NJX_CACHE_DIR" ../offline
test "$("$NJX_ROOT/bin/hello" again)" = '42 again'
python3 - <<'PY'
import subprocess,struct
requests=[(0,b"export default 1"),(1,b"const ="),(1,b"module.exports=1")]
data=b"".join(struct.pack("<BI",tag,len(src))+src for tag,src in requests)
out=subprocess.check_output(["nanojs","compile","--stdio"],input=data)
for i in range(3):
    tag,n=struct.unpack("<BI",out[:5])
    assert tag==(i==1) and n>0
    if not tag: assert out[5:11]==b"NJSQBC"
    out=out[5+n:]
assert not out
PY
# A package bin may import the parent package directory.
mkdir -p cli/bin
echo '{"name":"tool","bin":"bin/tool.js","main":"index.js"}' >cli/package.json
echo 'module.exports = 17' >cli/index.js
echo 'console.log(require("../"))' >cli/bin/tool.js
njx install ./cli
test "$("$NJX_ROOT/bin/tool")" = 17

# Resolve required peers and pure JS optional dependencies through local replacements.
mkdir -p peers/{host,peer,extra}
cd peers
cat >nano.toml <<'TOML'
schema=1
[dependencies]
host={path="host"}
[replace]
"npm:peer"={path="peer"}
"npm:extra"={path="extra"}
TOML
echo '{"peerDependencies":{"peer":"^1"},"optionalDependencies":{"extra":"*"}}' >host/package.json
echo 'module.exports=require("peer")+require("extra")' >host/index.js
echo '{}' >peer/package.json
echo '{}' >extra/package.json
echo 'module.exports=11' >peer/index.js
echo 'module.exports=12' >extra/index.js
echo 'console.log(require("host"))' >main.cjs
njx sync
njx sync --frozen
test "$(nanojs main.cjs)" = 23

# Resolve an unpublished commit using an isolated local Git transport.
cd "$tmp"
mkdir -p origin client
cd origin
git init -q
echo '{"main":"index.js"}' >package.json
echo 'module.exports=5' >index.js
git add .
GIT_COMMITTER_DATE=2026-12-14T22:30:00Z git -c user.name=fixture -c user.email=fixture@example.org commit -qm initial
sha=$(git rev-parse HEAD)
export GIT_CONFIG_GLOBAL="$HOME/.gitconfig"
git config --global url."file://$PWD".insteadOf https://example.org/demo.git
cd ../client
njx init
echo "demo={git=\"example.org/demo.git\",version=\"0.0.0-20261214223000-${sha:0:12}\"}" >>nano.toml
njx sync
grep -q "$sha" nano.lock
njx sync --frozen
sed -i 's/223000/223001/' nano.toml
if njx sync 2>err; then exit 1; fi
grep -q 'timestamp mismatch' err

# An untyped npm package can ship CommonJS and ESM side by side.
cd "$tmp"
mkdir -p mixed/lib
cd mixed
echo 'schema=1
[dependencies]
lib={path="lib"}' >nano.toml
echo '{"name":"@example/mixed","exports":{".":"./index.js","./*":"./*"},"imports":{"#value":{"import":"./value.js","require":"./value.cjs"}}}' >lib/package.json
echo 'module.exports=require("#value")' >lib/index.js
echo 'module.exports=12' >lib/value.cjs
echo 'module.exports=require("./named.cjs")' >lib/reexport.cjs
echo 'exports.answer=42' >lib/named.cjs
echo 'import {' >lib/broken.mjs
echo 'import {' >lib/broken.cjs
touch lib/native.node
echo 'export default 30' >lib/value.js
echo 'export {default} from "#value"' >lib/self.js
echo 'export {default} from "@example/mixed/self.js"' >lib/module.js
cat >app.mjs <<'JS'
import x from "lib/module.js";
import y from "lib";
import { answer } from "lib/reexport.cjs";
if (answer !== 42) throw Error("missing re-export");
console.log(x+y);
JS
njx sync
test "$(nanojs app.mjs)" = 42
echo 'import "lib/broken.mjs"' >bad.mjs
if nanojs bad.mjs 2>err; then exit 1; fi
grep -q 'broken.mjs' err
cat >errors.cjs <<'JS'
const assert = require("node:assert/strict");
for (let attempt = 0; attempt < 2; attempt++) {
    assert.throws(() => require("lib/broken.cjs"), SyntaxError);
    assert.throws(() => require("lib/native.node"), {code: "ERR_DLOPEN_FAILED"});
}
JS
nanojs errors.cjs

# A plugin can reference its host through a peer while the host imports the plugin.
cd "$tmp"
export NJX_PROXY=http://127.0.0.1:1
mkdir -p cycle/{host,plugin}
cd cycle
cat >nano.toml <<'TOML'
schema=1
[dependencies]
host={path="host"}
plugin={path="plugin"}
TOML
echo '{"peerDependencies":{"plugin":"*"},"peerDependenciesMeta":{"plugin":{"optional":true}}}' >host/package.json
echo '{"peerDependencies":{"host":"*"}}' >plugin/package.json
echo 'exports.x=42; exports.y=require("plugin").y' >host/index.js
echo 'exports.y=require("host").x' >plugin/index.js
echo 'console.log(require("host").y)' >main.cjs
njx sync
njx sync --frozen
test "$(nanojs main.cjs)" = 42
# The same transitive plugin can have different peer providers in each branch.
# Resolve by the import key, even when the provider sorts after its consumer.
cd "$tmp"
mkdir -p contexts/{a,b,c,bridge,plugin,one,two}
cd contexts
cat >nano.toml <<'TOML'
schema=1
[dependencies]
a={path="a"}
b={path="b"}
c={path="c"}
TOML
for app in a b c; do
    version=one
    if [[ $app == b ]]; then version=two; fi
    printf '{"name":"%s","dependencies":{"bridge":{"path":"../bridge"},"host":{"path":"../%s"}}}\n' \
        "$app" "$version" >"$app/package.json"
    echo 'const plugin=require("bridge"); module.exports=plugin.host===require("host") && plugin' >"$app/index.js"
done
echo '{"dependencies":{"plugin":{"path":"../plugin"}}}' >bridge/package.json
echo 'module.exports=require("plugin")' >bridge/index.js
echo '{"name":"plugin","peerDependencies":{"host":"^1 || ^2","missing":"*"},"peerDependenciesMeta":{"missing":{"optional":true}}}' >plugin/package.json
echo 'exports.host=require("host")' >plugin/index.js
echo '{"version":"1.0.0"}' >one/package.json
echo 'exports.value=1' >one/index.js
echo '{"version":"2.0.0"}' >two/package.json
echo 'exports.value=2' >two/index.js
cat >main.mjs <<'JS'
import a from "a";
import b from "b";
import c from "c";
if (a !== c) throw Error("matching peer bindings should share an instance");
console.log(a.host.value, b.host.value);
JS
njx sync
njx sync --frozen
test "$(nanojs main.mjs)" = "1 2"
njx build main.mjs -o standalone
test "$(./standalone)" = "1 2"
njx build main.mjs --bundle -o bundled
test "$(./bundled)" = "1 2"
# Separate instances also need their own disk assets at runtime.
echo asset >plugin/message.txt
echo 'exports.asset=require("node:fs").readFileSync(__dirname+"/message.txt","utf8").trim()' >>plugin/index.js
echo 'import a from "a"; import b from "b"; console.log(a.asset,b.asset)' >assets.mjs
njx sync
test "$(nanojs assets.mjs)" = "asset asset"
njx build assets.mjs -o with-assets
test "$(./with-assets)" = "asset asset"
sed -i 's/\^1 || \^2/^1/' plugin/package.json
if njx sync 2>err; then exit 1; fi
grep -q 'peer.*host.*2.0.0' err
echo 'njx commands passed'
