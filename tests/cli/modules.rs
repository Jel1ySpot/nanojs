use super::common::*;
#[cfg(feature = "node")]
use std::{fs, path::Path};

#[cfg(feature = "node")]
#[test]
fn nano_manifest_owns_the_module_scope() {
    let dir = TempDir::new("dual-manifest");
    dir.write(
        "nano.toml",
        r##"schema = 1
[package]
name = "app"
[imports]
"#local" = "./local.js"
[exports]
"." = "./local.js"
"##,
    );
    dir.write("local.js", "export default 42");
    dir.write("hijack.js", "throw Error('used shadowed package.json')");
    dir.write("nested/package.json", r#"{"type":"commonjs"}"#);
    dir.write("nested/item.js", "module.exports=1");
    let entry = dir.write(
        "index.js",
        r#"
import local from '#local';
import own from 'app';
import nested from './nested/item.js';
console.log(local+own+nested, this === undefined);
"#,
    );
    let cjs = dir.write("main.cjs", "console.log(require('#local').default)");
    for shadow in [
        r##"{"type":"commonjs","main":"hijack.js","imports":{"#local":"./hijack.js"}}"##,
        "{",
    ] {
        dir.write("package.json", shadow);
        for (path, want) in [
            (entry.as_path(), "85 true"),
            (dir.path(), "85 true"),
            (cjs.as_path(), "42"),
        ] {
            let out = run(path);
            assert!(out.status.success(), "{}", stderr(&out));
            assert_eq!(stdout(&out).trim(), want);
        }
    }
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn loader_thread_resolves_and_transforms_imports() {
    let dir = TempDir::new("loader-thread");
    let hook=dir.write("loader.mjs",r#"
import {URL} from 'node:url';import {isInternalThread,isMainThread} from 'node:worker_threads';
if(!isInternalThread||isMainThread)throw Error('wrong thread');
globalThis.hookInstalled=true;
export async function resolve(name,context,next){if(name==='virtual')return {url:new URL('./virtual.mjs',context.parentURL).href,shortCircuit:true};return next(name);}
export async function load(url,context,next){if(!url.endsWith('/virtual.mjs'))return next(url);await new Promise(r=>setTimeout(r,1));return {format:'module',source:'export const value=42;',shortCircuit:true};}
"#);
    let file=dir.write("entry.mjs",r#"import {value} from 'virtual';import {isInternalThread} from 'node:worker_threads';if(isInternalThread||globalThis.hookInstalled)throw Error('leaked');process.stdout.write(String(value));"#);
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--loader")
        .arg(hook)
        .arg(file)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out), "42");
}

#[cfg(feature = "node")]
#[test]
fn compiler_profiles_follow_source_changes_and_reject_corruption() {
    use std::process::Command;
    let dir = TempDir::new("compile-profile");
    let entry = dir.write("main.cjs", "process.stdout.write('original');");
    let root = dir.path().join("cache");
    let execute = || {
        let out = Command::new(env!("CARGO_BIN_EXE_nanojs"))
            .env_remove("NODE_DISABLE_COMPILE_CACHE")
            .env("NODE_COMPILE_CACHE", &root)
            .arg(&entry)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", stderr(&out));
        stdout(&out)
    };
    assert_eq!(execute(), "original");
    let version = fs::read_dir(&root).unwrap().next().unwrap().unwrap().path();
    let file = fs::read_dir(version)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let original = fs::read(&file).unwrap();
    assert!(!original.windows(8).any(|bytes| bytes == b"original"));
    fs::write(&file, b"invalid").unwrap();
    assert_eq!(execute(), "original");
    assert_eq!(fs::read(&file).unwrap(), original);
    fs::write(&entry, "process.stdout.write('modified');").unwrap();
    assert_eq!(execute(), "modified");
    assert_ne!(fs::read(&file).unwrap(), original);
}

#[cfg(feature = "node")]
#[test]
fn revoked_cache_permissions_discard_pending_profiles() {
    let dir = TempDir::new("cache-revoke");
    let entry = dir.write(
        "main.cjs",
        r#"
const m=require('node:module'), assert=require('node:assert/strict');
const directory=m.getCompileCacheDir();
assert.ok(directory);
process.permission.drop('fs.write');
m.flushCompileCache();
assert.equal(m.getCompileCacheDir(),undefined);
assert.deepEqual(require('node:fs').readdirSync(directory),[]);
"#,
    );
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .env_remove("NODE_DISABLE_COMPILE_CACHE")
        .env("NODE_COMPILE_CACHE", dir.path().join("cache"))
        .args(["--permission", "--allow-fs-read=*", "--allow-fs-write=*"])
        .arg(entry)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn ambiguous_script_scope_and_cache_permissions() {
    let dir = TempDir::new("script-scope");
    let entry = dir.write(
        "entry.js",
        "process.stdout.write(typeof module+' '+typeof __filename)",
    );
    assert_eq!(stdout(&run(&entry)).trim(), "object string");
    dir.write("package.json", r#"{"type":"module"}"#);
    assert_eq!(stdout(&run(&entry)).trim(), "undefined undefined");
    let denied = dir.write("denied.cjs", r#"
const m=require('node:module'), assert=require('node:assert/strict');
assert.throws(()=>m.enableCompileCache(null),{code:'ERR_INVALID_ARG_TYPE',message:'cacheDir should be a string'});
const result=m.enableCompileCache(__dirname+'/denied');
assert.equal(result.status,m.constants.compileCacheStatus.FAILED);
assert.match(result.message,/write permission/);
assert.equal(m.getCompileCacheDir(),undefined);
"#);
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .env_remove("NODE_DISABLE_COMPILE_CACHE")
        .arg("--permission")
        .arg(denied)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    assert!(!dir.path().join("denied").exists());
}

#[cfg(feature = "node")]
#[test]
fn exact_permission_allows_extension_resolution_without_package_access() {
    let dir = TempDir::new("restricted-require");
    let dep = dir.write("value.js", "module.exports = 42;");
    dir.write("other.js", "throw Error('unreachable');");
    let entry = dir.write(
        "entry.cjs",
        r#"
const assert=require('node:assert/strict');
assert.equal(require('./value'),42);
assert.throws(()=>require('./other'), {code:'ERR_ACCESS_DENIED'});
"#,
    );
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--permission")
        .arg(format!("--allow-fs-read={}", dep.display()))
        .arg(entry)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn require_sync_esm_graph() {
    let dir = TempDir::new("require-sync");
    dir.write("value.mjs", "export const value=42;");
    dir.write("async.mjs", "globalThis.evaluated=true;await 1;");
    dir.write("graph.mjs", "import './async.mjs';");
    let entry=dir.write("entry.cjs",r#"
const assert=require('assert/strict');let tick=false;Promise.resolve().then(()=>tick=true);
const first=require('./value.mjs');assert.equal(first.value,42);assert.equal(first,require('./value.mjs'));
assert.throws(()=>require('./graph.mjs'),{code:'ERR_REQUIRE_ASYNC_MODULE'});assert.equal(globalThis.evaluated,undefined);assert.equal(tick,false);
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn esm_json_import_and_directory() {
    let dir = TempDir::new("json-module");
    dir.write("data.json", r#"{"answer":42,"__proto__":true}"#);
    let entry=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
import data from './data.json' with {type:'json'};
assert.equal(data.answer,42);
assert.equal(data.__proto__,true);
assert.equal(import.meta.filename,process.getBuiltinModule('path').join(import.meta.dirname,'entry.mjs'));
assert.equal(import.meta.resolve('fs'),'node:fs');
assert.equal(import.meta.resolve('./entry.mjs'),import.meta.url);
import * as empty from 'data:text/javascript,';
assert.deepEqual(Object.keys(empty),[]);
assert.equal(await import('data:text/javascript,'), empty);
await import('data:text/javascript,globalThis.sideEffect%3D42%3B#file.cjs');
assert.equal(globalThis.sideEffect,42);
assert.equal((await import('data:text/javascript,export%20default%2042')).default,42);
await assert.rejects(import('./'),{code:'ERR_UNSUPPORTED_DIR_IMPORT'});
const sea=await import('node:sea');
assert.equal(sea.isSea(),false);
assert.throws(()=>sea.getAsset(1),{code:'ERR_INVALID_ARG_TYPE'});
assert.throws(()=>sea.getAssetKeys(),{code:'ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION'});
assert.equal(typeof globalThis.console==='object' ? globalThis.console===process.getBuiltinModule('console') : true,true);
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn cjs_preserves_thrown_values_and_rejects_truncated_addons() {
    let dir = TempDir::new("cjs-errors");
    dir.write("tiny.node", "short");
    dir.write("throw.cjs", "throw globalThis.reason;");
    let entry = dir.write("entry.cjs", r#"
const assert = require('node:assert/strict');
for (const reason of [new Error('untouched'), 42]) {
    globalThis.reason = reason;
    let caught;
    try { require('./throw.cjs'); } catch (error) { caught = error; }
    assert.equal(caught, reason);
    if (reason instanceof Error) assert.equal(reason.message,'untouched');
}
assert.throws(() => require('./tiny.node'), { code: 'ERR_DLOPEN_FAILED', message: /file too short/ });
assert.throws(() => require(false), {message:'The "id" argument must be of type string. Received type boolean (false)'});
assert.throws(() => require.resolve(null), {message:'The "request" argument must be of type string. Received null'});
assert.throws(() => process.setUncaughtExceptionCaptureCallback(42), {
    message:'The "fn" argument must be of type function or null. Received type number (42)',
});
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[test]
fn cjs_shebang_in_entry_and_required_module() {
    let dir = TempDir::new("cjs-shebang");
    dir.write("dep.cjs", "#!/usr/bin/node\r\nmodule.exports = 42;");
    dir.write("empty.cjs", "#!/usr/bin/env node");
    let entry = dir.write(
        "entry.cjs",
        "#!/usr/bin/env node\n'use strict';\nrequire('./empty.cjs');\nif (require('./dep.cjs') !== 42) throw Error('bad export');",
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[test]
fn cjs_bare_names_do_not_resolve_to_entry_or_siblings() {
    let dir = TempDir::new("cjs-bare");
    dir.write("dep.js", "module.exports = 42;");
    let entry = dir.write(
        "esprima.cjs",
        r#"
for (const name of ["esprima", "dep"]) {
    for (const lookup of [require, require.resolve]) {
        try {
            lookup(name);
            throw new Error("unexpected local match: " + name);
        } catch (error) {
            if (error.code !== "MODULE_NOT_FOUND") throw error;
        }
    }
}
if (require("./dep") !== 42) throw new Error("relative lookup failed");
if (require(__filename) !== module.exports) throw new Error("entry cache missed");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[test]
fn cjs_wrapper_relative_require_and_filename() {
    let dir = TempDir::new("cjs");
    dir.write("dep.cjs", "exports.value = 41;\n");
    let entry = dir.write(
        "entry.cjs",
        r#"
const dep = require("./dep.cjs");
if (dep.value !== 41) throw new Error("require failed");
if (!__filename.endsWith("entry.cjs")) throw new Error("filename: " + __filename);
if (!__dirname.endsWith("cjs") && !__dirname.includes("cjs-")) throw new Error("dirname: " + __dirname);
const again = require("./dep.cjs");
if (again !== dep) throw new Error("cjs cache missed");
module.exports = { ok: true };
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));

    let unknown = dir.write("unknown.cjs", "require('definitely-missing');\n");
    let output = run(&unknown);
    assert!(!output.status.success());
    assert!(
        stderr(&output).contains("Cannot find module"),
        "stderr: {}",
        stderr(&output)
    );
}

#[cfg(feature = "node")]
#[test]
fn mapped_packages_follow_importer_scope() {
    let dir = TempDir::new("package-map");
    let map=dir.write("map.json",r#"{"packages":{"app":{"url":"./app","dependencies":{"dep":"lib"}},"lib":{"url":"./lib"}}}"#);
    dir.write(
        "lib/package.json",
        r#"{"type":"module","exports":{"./*":"./*.js"}}"#,
    );
    dir.write("lib/n.js", "export default 42");
    let entry = dir.write(
        "app/entry.cjs",
        "require('node:console').log(require('dep/n').default)",
    );
    let result = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--experimental-package-map")
        .arg(map)
        .arg(entry)
        .output()
        .unwrap();
    assert!(result.status.success(), "{}", stderr(&result));
    assert_eq!(stdout(&result), "42\n");
}

#[cfg(feature = "node")]
#[test]
fn module_packages_and_extension_selection() {
    let dir = TempDir::new("resolve-package");
    dir.write(
        "node_modules/dual/package.json",
        r#"{"exports":{".":{"import":"./import.mjs","require":"./require.cjs"}}}"#,
    );
    dir.write("node_modules/dual/import.mjs", "export default 'esm'");
    dir.write("node_modules/dual/require.cjs", "module.exports='cjs'");
    dir.write("other/extra.custom", "payload");
    let entry = dir.write(
        "main.mjs",
        r#"
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import value from 'dual';
const require=createRequire(import.meta.url);
assert.equal(value,'esm');
assert.equal(require('dual'),'cjs');
assert.throws(()=>require('dual/private'),{code:'ERR_PACKAGE_PATH_NOT_EXPORTED'});
assert.throws(()=>require.resolve('dual',{paths:[]}),{code:'MODULE_NOT_FOUND'});
require.extensions['.custom']=(mod,file)=>{mod.exports=require('fs').readFileSync(file,'utf8')};
const file=require.resolve('./extra',{paths:[import.meta.dirname+'/other']});
assert.equal(require(file),'payload');
const original=require('node:fs');
require.cache.fs={exports:'override'};
assert.equal(require('fs'),'override');
assert.equal(require('node:fs'),original);
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn node_module_create_require_shared_cache_and_introspection() {
    let dir = TempDir::new("node-module");
    let special = dir.path().join("module #% ü");
    fs::create_dir_all(&special).expect("create special directory");
    let dep = dir.write(
        "module #% ü/dep.cjs",
        "module.exports = { value: 41, nested: require('./nested.cjs') };\n",
    );
    dir.write(
        "module #% ü/nested.cjs",
        "module.exports = { loaded: true };\n",
    );
    dir.write("module #% ü/data.json", "{\"answer\":42}\n");
    let dir_with_slash = format!("{}/", special.display());
    let source = r#"
import moduleDefault, { createRequire, builtinModules, isBuiltin } from "node:module";
import * as moduleNamespace from "node:module";

if (moduleNamespace.default !== moduleDefault) throw new Error("default export identity");
if (moduleNamespace.createRequire !== createRequire) throw new Error("named export identity");

const require = createRequire(import.meta.url);
const cjsModule = require("node:module");
if (cjsModule !== moduleDefault) throw new Error("CJS require identity");
if (require("module") !== moduleDefault) throw new Error("bare module identity");
if (createRequire !== moduleDefault.createRequire) throw new Error("module.createRequire identity");

const dep = require("./dep.cjs");
if (dep.value !== 41 || dep.nested.loaded !== true) throw new Error("relative CJS require");
if (require("./dep.cjs") !== dep) throw new Error("require cache identity");
const data = require("./data.json");
if (data.answer !== 42 || require("./data.json") !== data) throw new Error("JSON require");
const resolved = require.resolve("./dep.cjs");
if (require("node:path").basename(resolved) !== "dep.cjs" || !require.cache[resolved]) throw new Error("require.resolve/cache");
if (require.resolve("node:path") !== "node:path") throw new Error("builtin resolve");
if (require("path/posix") !== require("node:path").posix) throw new Error("builtin alias");

const absoluteRequire = createRequire(__DEP__);
if (absoluteRequire("./dep.cjs") !== dep) throw new Error("absolute path base");
const directoryRequire = createRequire(__DIR_SLASH__);
if (directoryRequire("./dep.cjs") !== dep) throw new Error("trailing slash base");

function errorCode(callback) {
    try {
        callback();
    } catch (error) {
        if (error instanceof TypeError && typeof error.code === "string") return error.code;
    }
    return null;
}

const codes = [
    errorCode(() => createRequire("relative.cjs")),
    errorCode(() => createRequire("http://example.com/x")),
    errorCode(() => createRequire("file://example.com/tmp/x")),
    errorCode(() => createRequire("file:///tmp/a%2Fb.js")),
    errorCode(() => createRequire(42)),
    errorCode(() => createRequire(null)),
];
if (!codes.every((code, i) => code === (i === 2 && process.platform === "win32" ? null : "ERR_INVALID_ARG_VALUE"))) throw new Error("createRequire validation: "+codes);

const fsPromises = builtinModules.includes("fs/promises");
if (isBuiltin("fs/promises") !== fsPromises) throw new Error("fs/promises introspection");
const timersEnabled = builtinModules.includes("timers");
if (isBuiltin("timers") !== timersEnabled) throw new Error("timers introspection");
if (!builtinModules.includes("module") || !builtinModules.includes("path/posix")) {
    throw new Error("builtinModules contents: " + builtinModules.join(","));
}
if (!isBuiltin("node:module") || !isBuiltin("path/posix") || !isBuiltin("node:path")) {
    throw new Error("isBuiltin aliases");
}
for (const bad of ["definitely-not-builtin", 123, null, undefined]) {
    if (isBuiltin(bad)) throw new Error("isBuiltin false positive: " + String(bad));
}
for (const name of builtinModules) {
    if (typeof name !== "string") throw new Error("bad name: " + name);
    if (name.startsWith("node:") && !["node:test", "node:test/reporters", "node:sqlite", "node:sea"].includes(name)) {
        throw new Error("unexpected prefix-only builtin: " + name);
    }
    const value = require(name);
    if (!value) throw new Error("unloadable builtin: " + name);
    const ns = await import(name);
    const id = name === "nanojs" ? "nanojs:std" : name.startsWith("node:") ? name : "node:" + name;
    if (import.meta.resolve(name) !== id) throw new Error("incorrect builtin URL: " + name);
    if (ns.default !== value || ns !== await import(id) || require(id) !== value) {
        throw new Error("inconsistent builtin identity: " + name);
    }
    if (!isBuiltin(name)) throw new Error("unregistered builtin: " + name);
}
for (const bare of ["test", "test/reporters", "sqlite", "sea"]) {
    if (builtinModules.includes(bare) || isBuiltin(bare)) {
        throw new Error("prefix-only builtin exposed as bare name: " + bare);
    }
}
if (!builtinModules.includes("node:test") || !builtinModules.includes("node:sqlite")) {
    throw new Error("builtinModules missing prefix-only names");
}

process.stdout.write("module-ok\n");
"#
    .replace("__DEP__", &js_path(&dep))
    .replace("__DIR_SLASH__", &js_path(Path::new(&dir_with_slash)));
    let entry = dir.write("module #% ü/entry.mjs", &source);
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "module-ok");

    let cjs = dir.write(
        "module #% ü/entry.cjs",
        r#"
const moduleA = require("module");
const moduleB = require("node:module");
if (moduleA !== moduleB) throw new Error("CJS module identity");
const requireFromFile = moduleA.createRequire(__filename);
if (requireFromFile("./dep.cjs").value !== 41) throw new Error("CJS createRequire");
if (!moduleA.builtinModules.includes("module")) throw new Error("CJS builtinModules");
process.stdout.write("cjs-module-ok\n");
"#,
    );
    let output = run(&cjs);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "cjs-module-ok");
}

#[cfg(all(feature = "node", feature = "winter-tc"))]
#[test]
fn node_module_create_require_file_urls() {
    let dir = TempDir::new("node-module-url");
    dir.write("dep.cjs", "module.exports = { value: 41 };\n");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { createRequire } from "node:module";

const url = new URL("./dep.cjs", import.meta.url);
const fromUrl = createRequire(url);
const fromHref = createRequire(url.href);
const dep = fromUrl("./dep.cjs");
if (dep.value !== 41 || dep !== fromHref("./dep.cjs")) throw new Error("file URL require");
const directoryUrl = new URL("./", import.meta.url);
const fromDirectoryUrl = createRequire(directoryUrl);
if (fromDirectoryUrl("./dep.cjs") !== dep) throw new Error("directory file URL require");

function errorCode(callback) {
    try {
        callback();
    } catch (error) {
        if (error instanceof TypeError && typeof error.code === "string") return error.code;
    }
    return null;
}

const codes = [
    errorCode(() => createRequire("https://example.com/x")),
    errorCode(() => createRequire(new URL("https://example.com/x"))),
    errorCode(() => createRequire("file://example.com/tmp/x")),
    errorCode(() => createRequire("file:///tmp/a%2Fb.js")),
    errorCode(() => createRequire("file:///tmp/a%5Cb.js")),
    errorCode(() => createRequire("file:///tmp/a%00b.js")),
    errorCode(() => createRequire("./x")),
    errorCode(() => createRequire(42)),
];
const invalid = "ERR_INVALID_ARG_VALUE";
const windows = process.platform === "win32";
const expected = [invalid, invalid, windows ? null : invalid, invalid, windows ? invalid : null, windows ? invalid : null, invalid, invalid];
if (codes.join() !== expected.join()) throw new Error("createRequire URL handling: "+codes);

process.stdout.write("module-url-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "module-url-ok");
}

#[cfg(all(feature = "node", feature = "winter-tc"))]
#[test]
fn import_meta_url_tracks_entry_nested_and_dynamic_modules() {
    let dir = TempDir::new("import-meta");
    let special = dir.path().join("meta #% ü");
    fs::create_dir_all(&special).expect("create special directory");
    let child = dir.write(
        "meta #% ü/nested/child.mjs",
        r#"
import { fileURLToPath } from 'node:url';
const decoded = fileURLToPath(import.meta.url);
if (import.meta.main !== false) throw new Error('static import marked main');
if (typeof import.meta.url !== "string" || !import.meta.url.startsWith("file://")) {
    throw new Error("child import.meta.url type");
}
if (decoded !== process.argv[2]) {
    throw new Error("child import.meta.url: " + decoded + " != " + process.argv[2]);
}
export const value = 7;
"#,
    );
    let dynamic = dir.write(
        "meta #% ü/dyn.mjs",
        r#"
import { fileURLToPath } from 'node:url';
const decoded = fileURLToPath(import.meta.url);
if (import.meta.main !== false) throw new Error('dynamic import marked main');
if (decoded !== process.argv[3]) {
    throw new Error("dynamic import.meta.url: " + decoded + " != " + process.argv[3]);
}
export const value = 8;
"#,
    );
    let entry = dir.write(
        "meta #% ü/entry.mjs",
        r#"
import { value } from "./nested/child.mjs";

if (import.meta.main !== true) throw new Error('entry not marked main');
import { fileURLToPath } from 'node:url';
const decoded = fileURLToPath(import.meta.url);
if (decoded !== process.argv[4]) {
    throw new Error("entry import.meta.url: " + decoded + " != " + process.argv[4]);
}
const module = await import("./dyn.mjs");
if (value !== 7 || module.value !== 8) throw new Error("module values");
process.stdout.write("meta-ok\n");
"#,
    );
    let child = dunce::canonicalize(&child).expect("canonical child");
    let dynamic = dunce::canonicalize(&dynamic).expect("canonical dynamic");
    let entry = dunce::canonicalize(&entry).expect("canonical entry");
    let output = run_with(
        &entry,
        &[
            child.to_string_lossy().as_ref(),
            dynamic.to_string_lossy().as_ref(),
            entry.to_string_lossy().as_ref(),
        ],
    );
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "meta-ok");
}

#[cfg(all(feature = "node", unix))]
#[test]
fn cjs_symlink_and_import_share_one_module() {
    let dir = TempDir::new("symlink-cache");
    dir.write("target.cjs", "module.exports = {};");
    std::os::unix::fs::symlink("target.cjs", dir.path().join("alias.cjs")).unwrap();
    let entry = dir.write(
        "entry.mjs",
        r#"
import value from "./alias.cjs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
if (value !== require("./alias.cjs") || value !== require("./target.cjs")) throw new Error("cache");
if (require.resolve("./alias.cjs") !== require.resolve("./target.cjs")) throw new Error("resolve");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn esm_url_identity() {
    let dir = TempDir::new("esm-url");
    dir.write("dep.mjs", "export default 42;");
    dir.write(
        "a b.mjs",
        "import n from './dep.mjs'; export {n}; export const meta=import.meta;",
    );
    let entry = dir.write(
        "main.mjs",
        r#"
import assert from 'node:assert/strict';
import {URL,pathToFileURL} from 'node:url';
const a=await import('./a%20b.mjs?v=1#x');
const url=new URL('./a%20b.mjs?v=1#x',import.meta.url);
assert.equal(a,await import(url.href));
assert.equal(a.meta.url,url.href);
assert.equal(a.n,42);
assert.equal(a.meta.resolve('./dep.mjs'),new URL('./dep.mjs',url).href);
assert.equal(pathToFileURL(a.meta.filename).href,url.href.split('?')[0]);
assert.notEqual(a,await import('./a%20b.mjs?v=2#x'));
assert.notEqual(a,await import('./a%20b.mjs?v=1#y'));
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn package_conditions_and_external_imports() {
    let dir = TempDir::new("esm-conditions");
    dir.write(
        "package.json",
        r##"{"imports":{"#p":"node:path","#dep":"pkg"}}"##,
    );
    dir.write(
        "node_modules/pkg/package.json",
        r#"{"exports":{"custom":"./other.cjs","default":"./default.cjs"}}"#,
    );
    dir.write("node_modules/pkg/other.cjs", "module.exports=42;");
    dir.write("node_modules/pkg/default.cjs", "module.exports=7;");
    let entry=dir.write("main.mjs",r#"
import assert from 'node:assert/strict';
import {URL} from 'node:url';
import path from '#p';
import value from '#dep';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
assert.equal(value,42);
assert.equal(require('#dep'),42);
assert.equal(require('#p'),path);
assert.equal(import.meta.resolve('#p'),'node:path');
assert.equal(import.meta.resolve('./x',new URL('./a/b',import.meta.url)),new URL('./a/x',import.meta.url).href);
assert.equal(import.meta.resolve(import.meta.filename),import.meta.url);
"#);
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args(["--conditions=no", "-C", "custom"])
        .arg(entry)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn package_formats_and_recursive_exports() {
    let dir = TempDir::new("package-exports");
    dir.write("base.cjs",r#"exports["a"]=1;Object.defineProperty(module.exports,"b",{value:2});Object.assign(exports,{c:3});"#);
    dir.write("middle.cjs","function __exportStar(m,o){Object.defineProperties(o,Object.getOwnPropertyDescriptors(m))} __exportStar(require('./base.cjs'),exports);");
    dir.write("edge.cjs", "module.exports=require('./middle.cjs');");
    dir.write("esm/package.json", r#"{"type":"module"}"#);
    dir.write("esm/side.js", "globalThis.esmTop=this;");
    dir.write("cjs/package.json", r#"{"type":"commonjs"}"#);
    dir.write("cjs/side.js", "globalThis.cjsTop=this;");
    dir.write("auto.js", "export const test=4");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import {a,b,c} from './edge.cjs';
import './esm/side.js';
import obj from './cjs/side.js';
import {createRequire} from 'node:module';
assert.deepEqual([a,b,c],[1,2,3]);
assert.equal(globalThis.esmTop,undefined);
assert.equal(globalThis.cjsTop,obj);
assert.equal(createRequire(import.meta.url)('./auto.js').test,4);
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn sync_esm_hooks_and_formats() {
    let dir = TempDir::new("sync-esm-hooks");
    dir.write("base.mjs", "export default 1;");
    let entry=dir.write("entry.mjs",r#"
import {registerHooks} from 'node:module';
import assert from 'node:assert/strict';
import {URL} from 'node:url';
const hook=registerHooks({
 resolve(id,ctx,next){return id==='v'?{shortCircuit:true,url:new URL('./virtual.cjs',ctx.parentURL).href}:next(id)},
 load(url,ctx,next){
 if(url.endsWith('/virtual.cjs'))return {shortCircuit:true,format:'commonjs',source:'exports.n=42'};
 return {...next(url),source:'export default 2;'};
 }});
assert.equal((await import('v')).n,42);
assert.equal((await import('./base.mjs')).default,2);
hook.deregister();
assert.equal((await import('./base.mjs?new')).default,1);
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn dynamic_offthread_registration() {
    let dir = TempDir::new("async-register");
    dir.write("hooks.mjs",r#"
import {URL} from 'node:url';import {isInternalThread} from 'node:worker_threads';
let n;
export function initialize(data){if (!isInternalThread)throw Error('wrong thread');n=data.n;}
export function resolve(id,ctx,next){return id==='demo'?{shortCircuit:true,url:new URL('./v.cjs',ctx.parentURL).href}:next(id)}
export function load(url,ctx,next){return url.endsWith('/v.cjs')?{format:'commonjs',source:'exports.answer='+n,shortCircuit:true}:next(url)}
"#);
    let entry = dir.write(
        "entry.mjs",
        r#"
import {register} from 'node:module';
register('./hooks.mjs',import.meta.url,{data:{n:42}});
if((await import('demo')).answer!==42)throw Error('bad module');
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn hook_formats_and_cjs_detection() {
    let dir = TempDir::new("hook-formats");
    dir.write(
        "arrow.js",
        "module.exports=async()=>await Promise.resolve(17)",
    );
    dir.write("sloppy.js", "var await=8; module.exports=await+1");
    dir.write(
        "dead.cjs",
        "if(false)module.exports=require('#missing');exports.ok=1;",
    );
    dir.write("forced.cjs", "export default 12;");
    dir.write("replace.cjs", "throw Error('original')");
    dir.write("plain.mjs", "export default 77");
    dir.write("format.txt", "exports.n=42");
    dir.write("package.json", r##"{"imports":{"#ext":"outer"}}"##);
    dir.write("node_modules/outer/index.js", "module.exports=42;");
    dir.write("nested/node_modules/outer/index.js", "module.exports=12;");
    dir.write("nested/test.cjs", "module.exports=require('#ext');");
    let file=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
import {registerHooks,createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const require=createRequire(import.meta.url);
assert.equal(await require('./arrow.js')(),17);
assert.equal((await import('./sloppy.js')).default,9);
assert.equal((await import('./dead.cjs')).ok,1);
assert.equal(require('./nested/test.cjs'),42);
const order=[];
const a=registerHooks({resolve(s,c,next){order.push('a');return next(s)},load(u,c,next){
 if(u.endsWith('/replace.cjs'))return {format:'module',shortCircuit:true,source:'export const answer=42'};
 if(u.endsWith('/forced.cjs'))return {format:'module',shortCircuit:true};
 if(u.endsWith('/format.txt'))return {format:'commonjs',shortCircuit:true};
 if(u.startsWith('virtual:'))return {format:'commonjs',shortCircuit:true,source:'exports.n=99'};
 if(u.includes('virtual.cjs?'))return {format:'commonjs',shortCircuit:true,source:'exports.n='+u.split('?')[1]};
 return next(u);
}});
const b=registerHooks({resolve(s,c,next){order.push('b');return next(s)}});
assert.equal(require('./replace.cjs').answer,42);
assert.deepEqual(order,['b','a']);
assert.equal(require('./forced.cjs').default,12);
assert.equal(require('./plain.mjs').default,77);
assert.equal((await import('./format.txt')).n,42);
assert.equal((await import('virtual:item')).n,99);
for(const n of [1,2])assert.equal((await import('./virtual.cjs?'+n)).n,n);
const absolute=require.resolve('./plain.mjs');
assert.equal(import.meta.resolve(absolute+'?a#b'),pathToFileURL(absolute).href+'?a#b');
b.deregister();a.deregister();
"#);
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
}
#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn nested_loader_chains_and_attributes() {
    let dir = TempDir::new("nested-loaders");
    dir.write("loader.mjs",r#"
export function resolve(s,c,next){
 if(s==='target' && c.importAttributes.type==='json' && c.conditions.includes('outer'))return {url:'virtual:json',shortCircuit:true};
 return next(s)
}
export function load(u,c,next){
 if(u==='virtual:json' && c.importAttributes.type==='json')return {format:'json',source:'{"ok":23}',shortCircuit:true};
 return next(u);
}"#);
    let file = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import {register,registerHooks} from 'node:module';
let calls=0;
for(const data of [NaN,{toJSON(){calls++;return 1}},{get x(){calls++;return 2}}]){
 assert.throws(()=>register('./loader.mjs',import.meta.url,{data}),{code:'ERR_NANOJS_UNSUPPORTED'});
}
assert.equal(calls,0);
register('./loader.mjs',import.meta.url);
registerHooks({
 resolve(s,c,next){return next(s,{conditions:[...c.conditions,'outer']})},
 load(u,c,next){const result=next(u);assert.equal(result.format,'json');return result}
});
assert.equal((await import('target',{with:{type:'json'}})).default.ok,23);
"#,
    );
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn optional_reexports_respect_permissions_without_link_failure() {
    let dir = TempDir::new("optional-reexports");
    dir.write("private.cjs", "exports.secret=1;");
    let wrapper = dir.write(
        "wrapper.cjs",
        "if(false)module.exports=require('./private.cjs');exports.answer=42;",
    );
    let file = dir.write(
        "entry.mjs",
        r#"
import {answer} from './wrapper.cjs';
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
assert.equal(answer,42);
assert.throws(()=>createRequire(import.meta.url)('./private.cjs'),{code:'ERR_ACCESS_DENIED'});
"#,
    );
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--permission")
        .arg(format!("--allow-fs-read={}", wrapper.display()))
        .arg(file)
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
}
