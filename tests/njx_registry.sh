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
for version in 1.0.0 1.1.0 1.2.0; do
    cat > nano.toml <<TOML
schema = 1
retract = [{version = "1.0.0", reason = "withdrawn"}]
[package]
name = "git:example.org/team/pkg.git"
version = "$version"
[exports]
"." = "./index.ts"
TOML
    echo "export default '$version'" > index.ts
    echo 'should never be compiled' > unused.js
    export NJX_PUBLISHED_AT=2020-01-01T00:00:00Z
    if [[ $version == 1.1.0 ]]; then
        NJX_PUBLISHED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    fi
    njx pack
    cp "pkg-$version.njp" "$mirror/$version.njp"
    cp nano-release.json "$mirror/$version.json"
    echo "$version" >> "$mirror/list"
    njx pack
    cmp "pkg-$version.njp" "$mirror/$version.njp"
done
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
grep -q 'GET .*/1.2.0.intoto.jsonl HTTP/.* 404' "$work/http.log"
echo 'njx registry passed'
