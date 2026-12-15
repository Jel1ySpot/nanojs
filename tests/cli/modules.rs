use super::common::*;
#[cfg(feature = "node")]
use std::{fs, path::Path};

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
assert.equal(import.meta.filename,import.meta.dirname+'/entry.mjs');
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
if (!resolved.endsWith("/dep.cjs") || !require.cache[resolved]) throw new Error("require.resolve/cache");
if (require.resolve("node:path") !== "node:path") throw new Error("builtin resolve");
if (require("path/posix") !== require("node:path")) throw new Error("builtin alias");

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
if (codes[0] !== "ERR_INVALID_ARG_VALUE") throw new Error("relative path code: " + codes[0]);
if (codes[1] !== "ERR_INVALID_ARG_TYPE") throw new Error("non-file URL code: " + codes[1]);
if (codes[2] !== "ERR_INVALID_FILE_URL_HOST") throw new Error("host code: " + codes[2]);
if (codes[3] !== "ERR_INVALID_FILE_URL_PATH") throw new Error("separator code: " + codes[3]);
if (codes[4] !== "ERR_INVALID_ARG_TYPE" || codes[5] !== "ERR_INVALID_ARG_TYPE") {
    throw new Error("type code: " + codes[4] + "," + codes[5]);
}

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
for (const bad of ["node:sea", "definitely-not-builtin", 123, null, undefined]) {
    if (isBuiltin(bad)) throw new Error("isBuiltin false positive: " + String(bad));
}
for (const name of builtinModules) {
    if (typeof name !== "string") throw new Error("bad name: " + name);
    if (name.startsWith("node:") && !["node:test", "node:test/reporters", "node:sqlite"].includes(name)) {
        throw new Error("unexpected prefix-only builtin: " + name);
    }
    const value = require(name);
    if (!value) throw new Error("unloadable builtin: " + name);
    const ns = await import(name);
    const id = name.startsWith("node:") ? name : "node:" + name;
    if (ns.default !== value || ns !== await import(id) || require(id) !== value) {
        throw new Error("inconsistent builtin identity: " + name);
    }
    if (!isBuiltin(name)) throw new Error("unregistered builtin: " + name);
}
for (const bare of ["test", "test/reporters", "sqlite"]) {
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
if (codes[0] !== "ERR_INVALID_ARG_TYPE" || codes[1] !== "ERR_INVALID_ARG_TYPE") {
    throw new Error("non-file URL: " + codes[0] + "," + codes[1]);
}
if (codes[2] !== "ERR_INVALID_FILE_URL_HOST") throw new Error("host: " + codes[2]);
if (codes[3] !== "ERR_INVALID_FILE_URL_PATH" || codes[4] !== "ERR_INVALID_FILE_URL_PATH") {
    throw new Error("separators: " + codes[3] + "," + codes[4]);
}
if (codes[5] !== "ERR_INVALID_ARG_VALUE") throw new Error("NUL: " + codes[5]);
if (codes[6] !== "ERR_INVALID_ARG_VALUE") throw new Error("relative: " + codes[6]);
if (codes[7] !== "ERR_INVALID_ARG_TYPE") throw new Error("type: " + codes[7]);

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
const decoded = decodeURIComponent(new URL(import.meta.url).pathname);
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
const decoded = decodeURIComponent(new URL(import.meta.url).pathname);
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

const decoded = decodeURIComponent(new URL(import.meta.url).pathname);
if (decoded !== process.argv[4]) {
    throw new Error("entry import.meta.url: " + decoded + " != " + process.argv[4]);
}
const module = await import("./dyn.mjs");
if (value !== 7 || module.value !== 8) throw new Error("module values");
process.stdout.write("meta-ok\n");
"#,
    );
    let child = fs::canonicalize(&child).expect("canonical child");
    let dynamic = fs::canonicalize(&dynamic).expect("canonical dynamic");
    let entry = fs::canonicalize(&entry).expect("canonical entry");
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
