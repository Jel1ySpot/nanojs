#!/usr/bin/env bash
# Exercise the Git Release protocol through a static loopback mirror.
set -euo pipefail
export PATH="$PWD/target/${PROFILE:-debug}:$PATH"
work=$(mktemp -d)
trap 'if [[ -n ${server:-} ]]; then kill "$server" || true; fi; rm -rf "$work"' EXIT
export NJX_CACHE_DIR="$work/cache"
mirror="$work/mirror/git/example.org/team/pkg.git/@v"
mkdir -p "$mirror" "$work/author" "$work/client"
cd "$work/author"
mkdir src
echo 'export const x = 1' >src/foo.ts
chmod +x src/foo.ts
git init -q
git add src/foo.ts
git -c user.name=fixture -c user.email=fixture@example.org commit -qm fixture
unset GITHUB_SHA
for version in 1.0.0 1.1.0 1.2.0; do
    cat > nano.toml <<TOML
schema = 1
retract = [{version = "1.0.0", reason = "withdrawn"}]
[package]
name = "git:example.org/team/pkg.git"
version = "$version"
[exports]
"." = "./index.ts"
"./*" = "./src/*.ts"
TOML
    echo "export default '$version'" > index.ts
    echo 'should never be compiled' > unused.js
    export NJX_PUBLISHED_AT=2020-01-01T00:00:00Z
    if [[ $version == 1.1.0 ]]; then
        NJX_PUBLISHED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    fi
    njx pack
    grep -q "$(git rev-parse HEAD)" nano-release.json
    tar xOf "pkg-$version.njp" nano.toml | grep -Fq './foo'
    tar tvf "pkg-$version.njp" | grep -q '^-rwxr-xr-x.*src/foo.ts'
    tar tf "pkg-$version.njp" | grep -qx index.d.ts
    cp "pkg-$version.njp" "$mirror/$version.njp"
    cp nano-release.json "$mirror/$version.json"
    echo "$version" >> "$mirror/list"
    njx pack
    cmp "pkg-$version.njp" "$mirror/$version.njp"
done
# An incompatible newer candidate should be rejected without fetching its archive.
echo 1.3.0 >> "$mirror/list"
python3 - "$mirror" <<'PYMETA'
import json, pathlib, sys
root = pathlib.Path(sys.argv[1])
doc = json.loads((root / "1.2.0.json").read_text())
doc.update(version="1.3.0", runtime={"nanojs": ">=999.0.0"})
(root / "1.3.0.json").write_text(json.dumps(doc))
PYMETA
cd "$work/mirror"
python3 - "$work/port" 2>"$work/http.log" <<'PY' &
import http.server, pathlib, sys
with http.server.HTTPServer(('127.0.0.1', 0), http.server.SimpleHTTPRequestHandler) as server:
    pathlib.Path(sys.argv[1]).write_text(str(server.server_port))
    server.serve_forever()
PY
server=$!
cd "$work/client"
for i in {1..100}; do [[ -s "$work/port" ]] && break; sleep 0.05; done
export NJX_PROXY="http://127.0.0.1:$(cat "$work/port")"
cat > nano.toml <<'TOML'
schema = 1
[security]
cooldown = "72h"
[dependencies]
pkg = { git = "example.org/team/pkg.git", version = "^1" }
TOML
echo 'import v from "pkg"; console.log(v)' > main.mjs
njx sync
test "$(nanojs main.mjs)" = 1.2.0
njx sync --frozen
mkdir "$work/tag"
(
    cd "$work/tag"
    sed 's/version = "\^1"/tag = "1.1.0"/' ../client/nano.toml > nano.toml
    njx sync
    grep -q 'tag = "1.1.0"' nano.lock
)
sed -i 's/1\.0\.0/1.2.0/g' "$mirror/1.3.0.json"
njx sync 2>err
grep -q retracted err
njx sync --frozen 2>err
grep -q retracted err
if grep -q '/1.3.0.njp' "$work/http.log"; then exit 1; fi
mv "$NJX_CACHE_DIR" "$work/previous"
echo broken >> "$mirror/1.2.0.njp"
if njx sync --frozen 2>err; then exit 1; fi
grep -q 'integrity mismatch' err
# Requiring provenance must also block reuse of a previously unsigned lock.
mv "$NJX_CACHE_DIR" "$work/bad"
mv "$work/previous" "$NJX_CACHE_DIR"
sed -i '/cooldown =/a require_attestation = true' nano.toml
if njx sync 2>err; then exit 1; fi
grep -q '404' err
grep -q 'GET .*/1.3.0.intoto.jsonl HTTP/.* 404' "$work/http.log"
# An npm package can reference a single shared dependency of its children.
# A conflicting pair of versions must stay isolated.
mkdir "$work/npm-client"
cd "$work/npm-client"
python3 - "$work/mirror/npm" <<'PYREG'
import base64, hashlib, io, json, pathlib, sys, tarfile
root = pathlib.Path(sys.argv[1])
def package(name, versions):
    directory = root / name / "-"
    directory.mkdir(parents=True)
    metadata = {}
    for version, (deps, code) in versions.items():
        manifest = dict(name=name, version=version, dependencies=deps)
        path = directory / f"{name}-{version}.tgz"
        with tarfile.open(path, "w:gz") as tar:
            for filename, text in [("package.json", json.dumps(manifest)), ("index.js", code)]:
                data = text.encode()
                info = tarfile.TarInfo("package/" + filename)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        integrity = "sha512-" + base64.b64encode(hashlib.sha512(path.read_bytes()).digest()).decode()
        metadata[version] = dict(manifest, dist=dict(integrity=integrity))
    (directory.parent / "index.html").write_text(json.dumps(dict(versions=metadata)))
package("leaf", {"1.0.0": ({}, "module.exports=42"), "1.0.9": ({}, "module.exports=9"),
                 "1.0.10": ({}, "module.exports=10"), "2.0.0": ({}, "module.exports=24")})
package("ranged", {"1.0.0": ({}, "module.exports=0"),
                   "1.2.0": ({"leaf":"~1.0.0"}, 'module.exports=require("leaf")'),
                   "1.3.0-beta.1": ({}, "module.exports=13"), "2.0.0": ({}, "module.exports=20")})
package("left", {"1.0.0": ({"leaf":"1.0.0"}, "")})
package("right", {"1.0.0": ({"leaf":"2.0.0"}, "")})
package("client", {"1.0.0": ({"left":"1.0.0"}, 'module.exports=require("leaf")')})
package("ambiguous", {"1.0.0": ({"left":"1.0.0","right":"1.0.0"}, 'module.exports=require("leaf")')})
PYREG
njx init
njx add npm:client@1.0.0 npm:ambiguous@1.0.0
echo 'console.log(require("npm:client"))' >main.cjs
test "$(nanojs main.cjs)" = 42
echo 'require("npm:ambiguous")' >bad.cjs
if nanojs bad.cjs 2>err; then exit 1; fi
grep -q MODULE_NOT_FOUND err
# Both the root package.json and its npm dependencies pick the highest match.
mkdir "$work/ranges"
cd "$work/ranges"
echo '{"dependencies":{"ranged":"^1.0.0"}}' >package.json
echo 'console.log(require("ranged"))' >main.cjs
njx sync
test "$(nanojs main.cjs)" = 10
njx sync --frozen
echo 'njx registry passed'
