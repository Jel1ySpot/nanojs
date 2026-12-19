"""Exercise loader hooks against an offline, locked workspace dependency."""
import json
import os
from pathlib import Path
import subprocess
import tempfile

BIN = Path(__file__).resolve().parents[1] / "target" / os.getenv("PROFILE", "debug")
EXE = ".exe" if os.name == "nt" else ""


def check(root):
    env = dict(os.environ, NJX_CACHE_DIR=str(root.parent / "cache"),
               NJX_ROOT=str(root.parent / "tools"), NANOJS_EXTRACT_DIR=str(root.parent / "extract"))
    env.pop("NODE_OPTIONS", None)
    nanojs = os.getenv("NANOJS", str(BIN / ("nanojs" + EXE)))
    env["NANOJS"] = nanojs
    pkg = root / "packages" / "locked"
    pkg.mkdir(parents=True)
    (root / "package.json").write_text(json.dumps({
        "name": "root", "version": "1.0.0", "workspaces": ["packages/*"],
        "dependencies": {"locked": "workspace:*"},
    }))
    (pkg / "package.json").write_text(json.dumps({
        "name": "locked", "version": "1.0.0",
        "exports": {".": "./entry.mjs", "./value": "./value.cjs", "./format": "./format.cjs"},
    }))
    (pkg / "value.cjs").write_text("exports.answer=42;")
    (pkg / "format.cjs").write_text("globalThis.archiveRuns=(globalThis.archiveRuns||0)+1;")
    (pkg / "entry.mjs").write_text("export default import.meta.url;")
    (root / "facade.cjs").write_text("module.exports=require('locked/value')")
    (root / "hooks.mjs").write_text("""
import value from 'locked/value';
export function resolve(name, context, next) {
    if (name === 'from-loader') return {url:'virtual:' + value.answer, shortCircuit:true};
    return next(name);
}
export function load(url, context, next) {
    if (url === 'virtual:42') return {format:'module',source:'export default 42',shortCircuit:true};
    return next(url);
}
""")
    (root / "main.mjs").write_text("""
import assert from 'node:assert/strict';
import { register, registerHooks, createRequire } from 'node:module';
import { answer } from './facade.cjs';
import file from 'locked';
assert.equal(answer,42);
assert.equal((await import(file+'?v=1#one')).default,file+'?v=1#one');
if (process.argv[2] === 'register') register('./hooks.mjs', import.meta.url);
assert.equal((await import('from-loader')).default,42);
assert.equal((await import(file+'?v=2')).default,file+'?v=2');
const require=createRequire(import.meta.url);
let matches=0;
const sync=registerHooks({
    resolve(s,c,n) { if(s==='locked/value') matches++; return n(s); },
    load(u,c,n) {
        if(u.endsWith('/format.cjs'))return {format:'module',shortCircuit:true};
        return n(u);
    }
});
assert.equal(require('locked/value').answer,42);
assert.equal(matches,1);
const ns=await import('locked/format');
assert.equal(Object.hasOwn(ns,'default'),false);
assert.equal(globalThis.archiveRuns,1);
sync.deregister();
""")
    for command in ([BIN / ("njx" + EXE), "sync"],
                    [nanojs, "main.mjs", "register"],
                    [nanojs, "--loader", "./hooks.mjs", "main.mjs"]):
        subprocess.run(command, cwd=root, env=env, check=True, timeout=60)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        check(Path(tmp) / "project")
