"""Offline package.json integration checks. Run after cargo build."""
import json
import os
from pathlib import Path
import subprocess
import tempfile

BIN = Path(__file__).resolve().parents[1] / "target" / os.getenv("PROFILE", "debug")
EXE = ".exe" if os.name == "nt" else ""


def check(root):
    env = dict(os.environ, NANOJS=str(BIN / ("nanojs" + EXE)),
               NJX_CACHE_DIR=str(root.parent / "cache"), NJX_ROOT=str(root.parent/"tools"),
               NANOJS_EXTRACT_DIR=str(root.parent / "extract"),
               PATH=str(BIN) + os.pathsep + os.environ["PATH"])
    env.pop("NODE_OPTIONS", None)

    def write(path, data):
        file = root / path
        file.parent.mkdir(exist_ok=True, parents=True)
        file.write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf8")

    def run(*args, cwd=root, status=0, options=None):
        program = BIN / (args[0] + EXE) if args[0] in ("nanojs", "njx") else args[0]
        result = subprocess.run([program, *args[1:]], cwd=cwd, env=env | (options or {}),
                                capture_output=True, text=True, timeout=90)
        assert result.returncode == status, (args, result.returncode, result.stdout, result.stderr)
        return result.stdout.strip()

    manifest = {
        "name": "root", "version": "1.0.0", "type": "module",
        "workspaces": {"packages": ["./packages/*/", "!./packages/ignored/"]},
        "dependencies": {"dual": "workspace:^", "alias": "workspace:dual@~1.0.0"},
        "overrides": {"leaf": "^2"},
        "exports": {".": {"custom": "./custom.cjs", "default": "./default.cjs"}},
        "imports": {"#pkg": "dual", "#path": "node:path",
                    "#flavor": {"custom": "./flavor.cjs", "default": "./default.cjs"},
                    "#unknown_node_builtin": "node:missing-xyz"},
        "bin": {"sample": "./tool.cjs"},
        "scripts": {k: "nanojs task.cjs" for k in ("precheck", "check", "postcheck")},
    }
    write("package.json", "\ufeff" + json.dumps(manifest))
    write("packages/ignored/package.json", "{")
    write("packages/no-script/package.json", {"name": "no-script"})
    write("flavor.cjs", "module.exports = require('./flavor-value.cjs')")
    write("flavor-value.cjs", "module.exports='custom'")
    write("packages/dual/package.json", {
        "name": "dual", "version": "1.0.1", "type": "module",
        "dependencies": {"leaf": "^1", "other": "workspace:leaf@^1", "regular": "workspace:leaf@^2"},
        "optionalDependencies": {"other": "workspace:leaf@^2"},
        "devDependencies": {"other": "workspace:missing@*", "regular": "workspace:missing@*"},
        "bundleDependencies": True, "bundledDependencies": [],
        "exports": {".": {"custom": "./custom.cjs", "import": "./import.js",
                           "require": "./require.cjs", "default": "./default.cjs"},
                    "./*": "./*.cjs", "./secret/*": None},
        "imports": {"#leaf": "leaf", "#builtin": "node:path", "#*": "./*.cjs"},
        "scripts": {"check": "nanojs task.cjs", "unused": False},
    })
    write("packages/leaf/package.json", {
        "name": "leaf", "version": "v2.0.1", "main": "./index.cjs",
        "scripts": {"check": "nanojs task.cjs"},
    })
    write("packages/leaf/index.cjs", "module.exports = 42")
    write("packages/dual/import.js", """
import value from '#leaf';
import path from '#builtin';
import self from 'dual/require';
import num from '#require';
export default [value,path.sep.length,self,num].join(':');
""")
    for name in ("custom", "default", "require"):
        for prefix in ("", "packages/dual/"):
            write(prefix + name + ".cjs", f"module.exports='{name}'")
    write("main.mjs", """
import {createRequire,findPackageJSON} from 'node:module';
import assert from 'node:assert/strict';
import path from '#path';
import value from '#pkg';
import self from 'root';
import flavor from '#flavor';
assert.equal(flavor,self);
const require=createRequire(import.meta.url);
assert.equal(require('#path'),path);
assert.equal(findPackageJSON('#pkg',import.meta.url),findPackageJSON('dual/require',import.meta.url));
assert.throws(()=>require('dual/secret/no'),{code:'ERR_PACKAGE_PATH_NOT_EXPORTED'});
assert.throws(()=>require('leaf'),{code:'MODULE_NOT_FOUND'});
console.log(value,require('alias'),self);
""")
    write("worker.cjs", "require('worker_threads').parentPort.postMessage(require('dual'))")
    write("parent.cjs", """
new (require('worker_threads').Worker)(require.resolve('./worker.cjs'),
    {execArgv:['-C','custom']}).on('message',v=>console.log(v));
""")
    write("tool.cjs", "console.log(require('dual'))")
    for prefix in ("", "packages/dual/", "packages/leaf/"):
        write(prefix + "task.cjs", """
const e=process.env;
if(e.NODE_RUN_SCRIPT_NAME){
  if(e.NODE_RUN_PACKAGE_JSON_PATH!==__dirname+require('path').sep+'package.json')throw Error('path');
  console.log(JSON.stringify(process.argv.slice(2)));
  process.exitCode=7;
}else{
  if(!e.npm_lifecycle_script || !e.INIT_CWD || !e.npm_package_json || !e.npm_package_version)throw Error('env');
  console.log(e.npm_package_name+' '+e.npm_lifecycle_event);
}
""")
    run("njx", "sync")
    run("njx", "sync", "--frozen")
    expected = "42:1:require:require require default"
    assert run("nanojs", "main.mjs") == expected
    assert run("njx", "run", "main.mjs") == expected
    assert run("nanojs", "-C", "custom", "main.mjs") == "custom custom custom"
    assert run("nanojs", "main.mjs", options={"NODE_OPTIONS": "--conditions=custom"}) == "custom custom custom"
    assert run("nanojs", "parent.cjs") == "custom"
    write("inherited.cjs", """
const { Worker } = require("worker_threads");
new Worker(require.resolve('./worker.cjs'), {execArgv: []}).on('message', v=>console.log(v));
""")
    assert run("nanojs", "inherited.cjs", options={"NODE_OPTIONS": "-C custom"}) == "custom"
    assert run("njx", "task", "check").splitlines() == ["root precheck", "root check", "root postcheck"]
    assert run("njx", "task", "--workspace", "leaf", "check") == "leaf check"
    assert run("njx", "task", "--workspaces", "check").splitlines() == ["leaf check", "dual check"]
    args = ["two words", "x&y", "a'b", "%PATH%", "a!b", "", 'a"b', "end\\"]
    assert json.loads(run("nanojs", "--run", "check", "--", *args, cwd=root/"packages", status=7)) == args
    run("njx", "add", "-D", "leaf@workspace:~")
    updated = json.loads((root / "package.json").read_text())
    assert list(updated) == [*manifest, "devDependencies"]
    assert updated["devDependencies"]["leaf"] == "workspace:~"
    run("njx", "remove", "leaf")
    assert not (root / "nano.toml").exists()
    assert run("njx", "bin", "sample") == "require"
    run("njx", "install", ".")
    assert run(root.parent / "tools" / "bin" / ("sample" + EXE)) == "require"
    app = root.parent / ("app" + EXE)
    run("njx", "build", "main.mjs", "-o", app)
    assert run(app) == expected
    assert run(app, "-C", "custom") == "custom custom custom"
    assert run(app, "--conditions=custom") == "custom custom custom"
    assert run(app, "--", "-C", "custom") == expected
    assert run(app, options={"NODE_OPTIONS": "-C custom"}) == "custom custom custom"
    write("argv.cjs", """
console.log(JSON.stringify([process.argv.slice(2), require('dual')]))
""")
    app = root.parent / ("argv" + EXE)
    run("njx", "build", "argv.cjs", "-o", app)
    for args in [["--"], ["--", "-C", "custom"], ["-Config", "--"], ["-Ccustom"], ["-C=custom"], ["x", "--conditions=custom"]]:
        assert json.loads(run(app, *args)) == [args, "require"]
    assert json.loads(run(app, "-C", "custom", "--", "ok")) == [["--", "ok"], "custom"]
    assert json.loads(run(app, "--conditions", "other", "-Cool",
                          options={"NODE_OPTIONS": "--conditions=custom"})) == [["-Cool"], "custom"]
    write("errors.cjs", """
const assert = require('node:assert/strict');
assert.throws(()=>require('#unknown_node_builtin'), {code:'ERR_UNKNOWN_BUILTIN_MODULE'});
for (const key of ['#', '#/x'])
    assert.throws(()=>require(key), {code:'ERR_INVALID_MODULE_SPECIFIER'});
assert.throws(()=>require.resolve('dual',{paths:[]}), {code:'MODULE_NOT_FOUND'});
assert.throws(()=>require.resolve('dual',{paths:'bad'}), {code:'ERR_INVALID_ARG_VALUE'});
""")
    run("nanojs", "errors.cjs")
    assert not list(root.rglob("node_modules"))
    write("alt/node_modules/dual/index.js", "module.exports = 'local'")
    write("paths.cjs", """
const path=require('path');
const root=path.join(__dirname,'alt');
require('assert/strict').equal(require.resolve('dual',{paths:[root]}),
    path.join(root,'node_modules','dual','index.js'));
""")
    run("nanojs", "paths.cjs")
    manifest["workspaces"] = ["packages/*", "!packages/ignored"]
    manifest["optionalDependencies"] = {"leaf": "^2"}
    write("package.json", "\ufeff" + json.dumps(manifest))
    run("njx", "remove", "leaf")
    assert "leaf" not in json.loads((root / "package.json").read_text())["optionalDependencies"]
    for flags, dest in [([], "dependencies"), (["-D"], "devDependencies")]:
        write("package.json", {**manifest, "optionalDependencies": {"leaf": "^1", "keep": "workspace:leaf@^2"}})
        run("njx", "add", *flags, "leaf@^2")
        updated = json.loads((root / "package.json").read_text())
        assert updated[dest]["leaf"] == "^2"
        assert updated["optionalDependencies"] == {"keep": "workspace:leaf@^2"}
        run("njx", "sync", "--frozen")
        run("njx", "remove", "leaf", "keep")
    run("njx", "add", "--alias", "local", "leaf@workspace:^")
    assert json.loads((root/"package.json").read_text())["dependencies"]["local"] == "workspace:leaf@^"
    run("njx", "remove", "local")
    run("njx", "add", "leaf@^2")
    assert json.loads((root/"package.json").read_text())["dependencies"]["leaf"] == "^2"
    run("njx", "remove", "leaf")
    write("packages/scoped/package.json", {"name":"@demo/member", "version":"1.0.0"})
    run("njx", "add", "--alias", "scoped", "@demo/member@workspace:^")
    run("njx", "add", "--alias", "target", "foo@workspace:@demo/member")
    run("njx", "add", "-D", "--alias", "scoped", "@demo/member@workspace:~")
    edited = json.loads((root/"package.json").read_text())
    assert "scoped" not in edited["dependencies"]
    assert edited["devDependencies"]["scoped"] == "workspace:@demo/member@~"
    assert edited["dependencies"]["target"] == "workspace:@demo/member@*"
    run("njx", "sync")
    run("njx", "add", "--alias", "invalid", "@workspace:^", status=1)
    assert json.loads((root/"package.json").read_text()) == edited
    # Bare package entry points retain legacy main lookup for both loaders.
    write("package.json", {"workspaces": ["legacy/*"], "dependencies": {
        name: "workspace:*" for name in ("extension", "directory", "dot", "plain")
    }})
    for name, main, entry in [("extension", "lib", "lib.js"),
                              ("directory", "./lib/", "lib/index.js"),
                              ("dot", ".", "index.js"),
                              ("plain", "entry", "entry")]:
        write(f"legacy/{name}/package.json", {"name": name, "main": main,
              "imports": {"#builtin": "path", "#dir": "./ordinary.js/", "#unknown_node_builtin": "node:missing-xyz"}})
        write(f"legacy/{name}/{entry}", """
const path=require('#builtin');
const assert=require('node:assert/strict');
assert.equal(path,require('node:path'));
assert.throws(()=>require('#dir'),{code:'MODULE_NOT_FOUND'});
assert.throws(()=>require('#unknown_node_builtin'),{code:'ERR_UNKNOWN_BUILTIN_MODULE'});
module.exports=path.basename('/a/ok');
""")
        write(f"legacy/{name}/ordinary.js", "module.exports='file'")
    (root / "legacy/dot/not-text.js").write_bytes(b"\xff\xff")
    write("legacy/dot/bom.json", '\ufeff{"n":42}')
    for ext in ("ts", "tsx", "mts", "jsx"):
        write("legacy/dot/broken." + ext, "const = ;")
        (root / ("legacy/dot/invalid." + ext)).write_bytes(b"\xff\xff")
    for file in ["README", "LICENSE", ".eslintrc", ".json"]:
        write("legacy/dot/" + file, "ordinary text")
    write("legacy/dot/esm.mjs", "export default 'esm'")
    write("legacy/dot/check.mjs", "import path from '#builtin'; export default path.basename('/a/ok')")
    write("legacy/dot/sub.js", "module.exports=require('./ordinary.js/')")
    write("legacy-check.mjs", """
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
for (const name of ['extension','directory','dot','plain']) {
    assert.equal((await import(name)).default,'ok');
    assert.equal(require(name),'ok');
}
assert.equal((await import('dot/check.mjs')).default,'ok');
for(const id of ['dot/ordinary.js/','dot/esm','dot/sub.js'])
    assert.throws(()=>require(id),{code:'MODULE_NOT_FOUND'});
assert.equal(require('dot/bom.json').n,42);
assert.equal((await import('dot/bom.json',{with:{type:'json'}})).default.n,42);
for(const ext of ['ts','tsx','mts','jsx']){
    for(const base of ['broken','invalid']){
        const id='dot/'+base+'.'+ext;
        assert.throws(()=>require(id),SyntaxError);
        await assert.rejects(import(id),SyntaxError);
    }
}
assert.throws(()=>require('dot/not-text.js'),SyntaxError);
await assert.rejects(import('dot/not-text.js'),SyntaxError);
await assert.rejects(import('dot/ordinary.js/'),{code:'ERR_MODULE_NOT_FOUND'});
await assert.rejects(import('extension/lib'),{code:'ERR_MODULE_NOT_FOUND'});
await assert.rejects(import('directory/lib/'),{code:'ERR_UNSUPPORTED_DIR_IMPORT'});
""")
    run("njx", "sync")
    run("nanojs", "legacy-check.mjs")
    write("workspace/package.json", {
        "workspaces": ["members/*"],
        "dependencies": {"provider": "workspace:*", "peer": "^2"},
        "overrides": {"provider@^1": {"peer": "$peer", "nested": {"peer": "^2"}}},
    })
    write("workspace/members/provider/package.json", {
        "name": "provider", "version": "v1.0.1", "peerDependencies": {"peer": "^1"},
        "dependencies": {"nested": {"path":"../../nested"}}, "exports": {"./*": "./bin/*"},
    })
    write("workspace/members/provider/bin/run", "module.exports=require('peer')+require('nested')")
    write("workspace/members/peer/package.json", {"name": "peer", "version": "2.0.1"})
    write("workspace/members/peer/index.js", "module.exports=21")
    write("workspace/nested/package.json", {
        "name": "nested", "peerDependencies": {"peer": "^1"},
    })
    write("workspace/nested/index.js", "module.exports=require('peer')")
    write("workspace/index.mjs", "import n from 'provider/run'; console.log(n)")
    run("njx", "sync", cwd=root/"workspace")
    assert run("nanojs", "index.mjs", cwd=root/"workspace") == "42"
    # A bare parent selector and a workspace reference require no version
    # metadata on the selector and must never send "workspace:*" to semver.
    write("workspace/package.json", {
        "workspaces": ["members/*"],
        "dependencies": {"provider": "workspace:*", "peer": "workspace:*"},
        "overrides": {"provider": {"peer": "$peer"}},
    })
    run("njx", "sync", cwd=root/"workspace")
    assert run("nanojs", "index.mjs", cwd=root/"workspace") == "42"
    # A workspace locator selects a member. Only its range participates in peer checks.
    for target in ["workspace:*", "workspace:^", "workspace:~", "workspace:peer@^2"]:
        write("workspace/package.json", {
            "workspaces": ["members/*"],
            "dependencies": {"provider": "workspace:*", "peer": target},
            "peerDependencies": {"peer": "^2"},
            "overrides": {"peer": "^1", "provider@^1": {"peer": "$peer"}},
        })
        run("njx", "sync", cwd=root/"workspace")
        assert run("nanojs", "index.mjs", cwd=root/"workspace") == "42"
    write("workspace/package.json", {
        "workspaces": ["members/*"],
        "dependencies": {"provider": "workspace:*", "local": "workspace:peer@~2"},
        "overrides": {"provider@^1": {"peer": "$local"}},
    })
    run("njx", "sync", cwd=root/"workspace")
    assert run("nanojs", "index.mjs", cwd=root/"workspace") == "42"

    # A leaf selector sees the request before selecting the installed package.
    write("qualified/package.json", {
        "workspaces": ["members/*"],
        "dependencies": {"consumer": "workspace:*", "foo": "^2"},
        "overrides": {"foo@^1": "^2", "foo@^3": "^4"},
    })
    write("qualified/members/foo/package.json", {"name": "foo", "version": "2.1.0"})
    write("qualified/members/foo/index.js", "module.exports=21")
    write("qualified/members/consumer/package.json", {
        "name": "consumer", "dependencies": {"foo": "~1.2", "plugin": "workspace:*"},
        "scripts": {"check": "echo consumer"},
    })
    write("qualified/members/consumer/index.js", "module.exports=require('foo')+require('plugin')")
    write("qualified/members/plugin/package.json", {"name": "plugin", "peerDependencies": {"foo": "^1"}})
    write("qualified/members/plugin/index.js", "module.exports=require('foo')")
    write("qualified/index.cjs", "console.log(require('consumer'))")
    run("njx", "sync", cwd=root/"qualified")
    run("njx", "sync", "--frozen", cwd=root/"qualified")
    assert run("nanojs", "index.cjs", cwd=root/"qualified") == "42"
    assert run("njx", "task", "--workspaces", "check", cwd=root/"qualified") == "consumer"

    # Re-entering a package through a different override scope needs its own routes.
    write("cycle/package.json", {
        "workspaces": ["members/*"], "dependencies": {"a": "workspace:*"},
        "overrides": {"b": {"a": {"leaf": "workspace:two@*"}}},
    })
    for name in ["one", "two"]:
        write(f"cycle/members/{name}/package.json", {"name": name})
        write(f"cycle/members/{name}/index.js", f"module.exports='{name}'")
    write("cycle/members/a/package.json", {
        "name": "a", "dependencies": {"b": "workspace:*", "leaf": "workspace:one@*"},
    })
    write("cycle/members/b/package.json", {"name": "b", "dependencies": {"a": "workspace:*"}})
    write("cycle/members/a/index.js", "exports.id=require('leaf'); exports.next=()=>require('b').next()")
    write("cycle/members/b/index.js", "exports.next=()=>require('a')")
    write("cycle/index.cjs", "const a=require('a'); console.log(a.id,a.next().id,a.next().next().id)")
    run("njx", "sync", cwd=root/"cycle")
    assert run("nanojs", "index.cjs", cwd=root/"cycle") == "one two two"
    write("nano.toml", 'schema=1\n[tasks]\ncheck="echo nano"\n')
    write("package.json", "{")
    assert run("njx", "task", "check") == "nano"
    run("njx", "sync")
    write("nano.toml", 'schema=1\n[workspace]\nmembers=["./legacy/*/"]\n[dependencies]\nlocal="workspace:dot@*"\n')
    for flag, group in [(["-D"], "dev-dependencies"), ([], "dependencies")]:
        run("njx", "add", *flag, "--alias", "local", "dot@workspace:^")
        text = (root / "nano.toml").read_text()
        assert text.count("local =") == 1
        assert f'[{group}]\nlocal = "workspace:dot@^"' in text
        assert (root / "package.json").read_text() == "{"
    for flags, dest in [(["-D"], "dev-dependencies"), ([], "dependencies")]:
        write("nano.toml", 'schema=1\n[workspace]\nmembers=["legacy/*"]\n[optional-dependencies]\nlocal="workspace:missing@*"\n')
        run("njx", "add", *flags, "--alias", "local", "dot@workspace:^")
        text = (root / "nano.toml").read_text()
        assert text.count("local =") == 1 and f'[{dest}]\nlocal = "workspace:dot@^"' in text
    write("nano-entry.js", "import value from 'local'; console.log(value)")
    assert run("njx", "run", "nano-entry.js") == "ok"
    assert run("nanojs", "nano-entry.js") == "ok"
    # nano.toml establishes a scope without forcing an untyped .js into ESM.
    write("legacy-value.js", "module.exports = 42")
    write("common.js", "console.log(require('./legacy-value.js'))")
    assert run("nanojs", "common.js") == "42"
    assert run("njx", "run", "common.js") == "42"
    run("nanojs", "compile", "common.js")
    assert run("nanojs", "common.njc") == "42"
    app = root.parent / ("common" + EXE)
    run("njx", "build", "common.js", "-o", app)
    assert run(app) == "42"
    write("unrelated/package.json", "{")
    write("unrelated/project/package.json", {"name":"independent"})
    run("njx","sync",cwd=root/"unrelated/project")
    write("directory.js", "throw Error('escaped entry')")
    write("directory/index.js", "console.log('inside')")
    for main in ["", False]:
        write("directory/package.json", {"main": main})
        assert run("nanojs", "directory") == "inside"


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        check(Path(tmp) / "project")
    print("njx package.json passed")
