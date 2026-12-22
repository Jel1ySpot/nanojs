use super::common::*;
use std::{
    fs,
    process::{Command, Output},
};

fn njc_command(dir: &TempDir, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .current_dir(dir.path())
        .args(args)
        .output()
        .unwrap()
}

fn compile_module(dir: &TempDir, name: &str, text: &str) {
    let source = dir.write(name, text);
    let output = njc_command(dir, &["compile", name]);
    assert!(output.status.success(), "{}", stderr(&output));
    fs::remove_file(source).unwrap();
}

#[test]
fn njc_module_imports() {
    let dir = TempDir::new("njc-import");
    dir.write("lib/dep.mjs", "export default 41");
    compile_module(
        &dir,
        "lib/mod.mjs",
        r#"
        import n from './dep.mjs';
        export let value = n;
        export function bump() { value++ }
        export default import.meta;
    "#,
    );
    compile_module(&dir, "lib/data.cjs", "module.exports = { answer: 42 };");
    dir.write("main.mjs", r#"
        import meta, * as mod from './lib/mod.njc';
        import data from './lib/data.njc';
        mod.bump();
        if (mod !== await import('./lib/mod.njc') || mod.value !== 42) throw Error('ESM');
        if (data !== (await import('./lib/data.njc')).default || data.answer !== 42) throw Error('CJS');
        if (meta.main === true) throw Error('not the entry');
    "#);
    let output = njc_command(&dir, &["main.mjs"]);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "std-api")]
#[test]
fn njc_require_and_import_share_modules() {
    let dir = TempDir::new("njc-require");
    compile_module(
        &dir,
        "lib/a.cjs",
        r#"
        exports.name = __filename;
        exports.peer = require('./b.njc');
        if (require.main === module) throw Error('main');
    "#,
    );
    compile_module(&dir, "lib/b.cjs", "module.exports = require('./a.njc');");
    compile_module(
        &dir,
        "lib/mod.mjs",
        "export const item = {}; export default 42",
    );
    dir.write(
        "main.cjs",
        r#"
        const a = require('./lib/a.njc');
        if (a.peer !== a || a.name !== require.resolve('./lib/a.njc')) throw Error('cycle');
        const mod = require('./lib/mod.njc');
        if (mod.default !== 42 || mod !== require('./lib/mod.njc')) throw Error('require');
        Promise.all([import('./lib/a.njc'), import('./lib/mod.njc')]).then(([cjs, esm]) => {
            if (a !== cjs.default || mod.item !== esm.item) throw Error('cache');
            njs.process.stdout.write('ok');
        });
    "#,
    );
    let output = njc_command(&dir, &["main.cjs"]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "ok");
}

#[cfg(feature = "node")]
#[test]
fn njc_graph_uses_normal_module_rules() {
    let dir = TempDir::new("njc-graph");
    compile_module(
        &dir,
        "lib/value.mjs",
        "export const item = {}; export const meta = import.meta;",
    );
    compile_module(
        &dir,
        "lib/mod.mjs",
        "export {item, meta} from './value.njc';",
    );
    compile_module(
        &dir,
        "lib/async.mjs",
        "globalThis.started = true; export default await 42;",
    );
    compile_module(&dir, "lib/data.cjs", "module.exports = {value: 42}");
    dir.write("main.mjs", r#"
        import {createRequire, registerHooks} from 'node:module';
        import assert from 'node:assert/strict';
        import {item, meta} from './lib/mod.njc';
        import data from './lib/data.njc';
        const require = createRequire(import.meta.url);
        assert.equal(meta.main, false);
        assert.equal(meta.filename, require.resolve('./lib/value.njc'));
        assert.equal(meta.url, import.meta.resolve('./lib/value.njc'));
        assert.equal(meta.resolve('./mod.njc'), import.meta.resolve('./lib/mod.njc'));
        assert.equal(require('./lib/mod.njc').item, item);
        assert.equal(require('./lib/data.njc'), data);
        assert.equal((await import(meta.url)).item, item);
        const other = await import('./lib/value.njc?copy');
        assert.notEqual(other.item, item);
        assert.equal(other.meta.url, meta.url + '?copy');
        let tick = false;
        Promise.resolve().then(() => tick = true);
        assert.throws(() => require('./lib/async.njc'), {code: 'ERR_REQUIRE_ASYNC_MODULE'});
        assert.equal(tick, false);
        assert.equal(globalThis.started, undefined);
        assert.equal((await import('./lib/async.njc')).default, 42);
        const hooks = registerHooks({load(url, context, next) {
            if (url.endsWith('?override')) return {shortCircuit:true, format:'module', source:'export default 7'};
            return next(url, context);
        }});
        assert.equal((await import('./lib/value.njc?hook')).meta.url, meta.url + '?hook');
        assert.equal((await import('./lib/value.njc?override')).default, 7);
        hooks.deregister();
    "#);
    let output = njc_command(&dir, &["main.mjs"]);
    assert!(output.status.success(), "{}", stderr(&output));
    let output = njc_command(&dir, &["--no-experimental-require-module", "-e",
        "require('node:assert/strict').throws(() => require('./lib/mod.njc'), {code:'ERR_REQUIRE_ESM'})"]);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn njc_dependencies_check_permissions_and_integrity() {
    let dir = TempDir::new("njc-bad-dep");
    compile_module(&dir, "dep.cjs", "throw Error('unexpected evaluation')");
    dir.write(
        "main.mjs",
        r#"
        import {createRequire} from 'node:module';
        import assert from 'node:assert/strict';
        const require = createRequire(import.meta.url);
        const code = process.argv[2];
        assert.throws(() => require('./dep.njc'), {code});
        await assert.rejects(import('./dep.njc'), {code});
    "#,
    );
    let output = njc_command(&dir, &["--permission", "main.mjs", "ERR_ACCESS_DENIED"]);
    assert!(output.status.success(), "{}", stderr(&output));
    let path = dir.path().join("dep.njc");
    let original = fs::read(&path).unwrap();
    for offset in [0, 10, 24, 64] {
        let mut bytes = original.clone();
        bytes[offset] ^= 1;
        fs::write(&path, bytes).unwrap();
        let output = njc_command(&dir, &["main.mjs", "ERR_INVALID_NJC"]);
        assert!(output.status.success(), "{}", stderr(&output));
    }
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn njc_worker_import() {
    let dir = TempDir::new("njc-worker");
    compile_module(&dir, "dep.mjs", "export default 42");
    dir.write(
        "worker.mjs",
        r#"
        import {parentPort} from 'node:worker_threads';
        import answer from './dep.njc';
        parentPort.postMessage(answer);
    "#,
    );
    dir.write(
        "main.mjs",
        r#"
        import {Worker} from 'node:worker_threads';
        import {once} from 'node:events';
        const worker = new Worker('./worker.mjs');
        const [answer] = await once(worker, 'message');
        process.stdout.write(String(answer));
    "#,
    );
    let output = njc_command(&dir, &["main.mjs"]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "42");
}

#[cfg(feature = "std-api")]
#[test]
fn njc_standard_api_matches_cli() {
    let dir = TempDir::new("njc-api");
    dir.write("package.json", r#"{"type":"module"}"#);
    dir.write("entry.js", "njs.process.stdout.write('你好');");
    dir.write("module.mjs", "export const value = 42;");
    dir.write("script.cjs", "module.exports = 42;");
    dir.write("bad.js", "export const = ;");
    for file in ["entry.js", "module.mjs", "script.cjs"] {
        let output = njc_command(&dir, &["compile", file]);
        assert!(output.status.success(), "{}", stderr(&output));
    }
    dir.write("build.mjs", r#"
        function same(bytes, file) {
            const expected = njs.fs.readFileSync(file);
            if (!(bytes instanceof Uint8Array) || bytes.length !== expected.length ||
                bytes.some((b, i) => b !== expected[i])) throw Error(file);
        }
        for (const name of ["module.mjs", "script.cjs"]) {
            const file = name.split(".")[0] + ".njc";
            same(njs.compileFile(name), file);
            same(njs.compile(njs.fs.readTextFileSync(name)), file);
        }
        const source = njs.fs.readTextFileSync("entry.js");
        same(njs.compile(source, "module"), "entry.njc");
        const entry = njs.compileFile("entry.js", "auto");
        same(entry, "entry.njc");
        njs.fs.writeFileSync("app.njc", entry);
        njs.fs.writeFileSync("override.njc", njs.compile(source, "commonjs"));
        same(njs.compileFile("entry.js", "cjs"), "override.njc");
        for (const [fn, expected] of [
            [() => njs.compile(42), TypeError],
            [() => njs.compileFile(null), TypeError],
            [() => njs.compile("", "invalid"), TypeError],
            [() => njs.compileFile("entry.js", {}), TypeError],
            [() => njs.compile("const ="), Error],
            [() => njs.compileFile("bad.js"), Error],
            [() => njs.compileFile("app.njc", "esm"), Error],
            [() => njs.compileFile("missing.js"), "ENOENT"],
        ]) {
            try { fn(); } catch (e) {
                if (typeof expected === "string" ? e.code === expected : e instanceof expected) continue;
                throw e;
            }
            throw Error("expected failure: " + fn);
        }
    "#);
    let output = njc_command(&dir, &["build.mjs"]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert!(output.stdout.is_empty());
    assert!(!dir.path().join("bad.njc").exists());
    let output = njc_command(&dir, &["app.njc"]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "你好");
}

#[cfg(feature = "node")]
#[test]
fn njc_compile_file_checks_source_and_manifest_permissions() {
    let dir = TempDir::new("njc-permission");
    dir.write("package.json", r#"{"type":"module"}"#);
    dir.write("entry.js", "export default 1");
    dir.write(
        "build.mjs",
        r#"
        for (const path of ["denied.mjs", "entry.js"]) {
            try { njs.compileFile(path); } catch (e) {
                if (e.code === "ERR_ACCESS_DENIED") continue;
                throw e;
            }
            throw Error("unexpected access: " + path);
        }
        njs.compileFile("entry.js", "esm");
    "#,
    );
    let output = njc_command(
        &dir,
        &["--permission", "--allow-fs-read=entry.js", "build.mjs"],
    );
    assert!(output.status.success(), "{}", stderr(&output));
}

#[test]
fn njc_roundtrip_and_validation() {
    let dir = TempDir::new("njc");
    let source = dir.write("main.mjs", "import { engine } from 'nanojs:runtime-info'; if (engine() !== 'quickjs') throw Error('engine');");
    let compiled = njc_command(&dir, &["compile", "main.mjs"]);
    assert!(compiled.status.success(), "{}", stderr(&compiled));
    assert!(compiled.stdout.is_empty());
    fs::remove_file(source).unwrap();
    let path = dir.path().join("main.njc");
    let bytes = fs::read(&path).unwrap();
    assert_eq!(&bytes[..8], b"NJSQBC\0\0");
    for args in [&["run", "main.njc"][..], &["main.njc"]] {
        let output = njc_command(&dir, args);
        assert!(output.status.success(), "{}", stderr(&output));
    }
    for (offset, message) in [
        (0, "magic"),
        (8, "version"),
        (10, "format mismatch"),
        (12, "size"),
        (16, "length"),
        (24, "fingerprint"),
        (32, "checksum"),
        (64, "checksum"),
    ] {
        let mut bad = bytes.clone();
        if offset == 16 {
            bad[16..24].fill(255);
        } else {
            bad[offset] ^= 1;
        }
        fs::write(&path, bad).unwrap();
        let output = run(&path);
        assert!(!output.status.success() && stdout(&output).is_empty());
        assert!(stderr(&output).contains(message), "{}", stderr(&output));
    }
    assert!(!njc_command(&dir, &["build", "main.njc"]).status.success());
    assert!(!dir.path().join("main").exists());
}

#[test]
fn njc_compile_errors_and_arguments() {
    let dir = TempDir::new("njc-errors");
    dir.write("bad.js", "export const = ;");
    assert!(!njc_command(&dir, &["compile", "bad.js"]).status.success());
    assert!(!dir.path().join("bad.njc").exists());
    dir.write("main.js", "throw Error('hello')");
    dir.write("main.njc", "existing");
    assert!(!njc_command(&dir, &["compile", "main.js"]).status.success());
    assert_eq!(fs::read(dir.path().join("main.njc")).unwrap(), b"existing");
    let output = njc_command(&dir, &["run", "main.js"]);
    assert!(!output.status.success() && stderr(&output).contains("hello"));
    let compiled = njc_command(&dir, &["compile", "main.js", "-o", "throws.njc"]);
    assert!(compiled.status.success(), "{}", stderr(&compiled));
    let output = njc_command(&dir, &["throws.njc"]);
    assert!(!output.status.success() && stderr(&output).contains("hello"));
    assert!(!njc_command(&dir, &["--standalone", "main.js"])
        .status
        .success());
}

#[cfg(feature = "node")]
#[test]
fn njc_relocatable_esm() {
    let dir = TempDir::new("njc-esm");
    let source = dir.write(
        "main.mjs",
        r#"
        import {basename} from 'node:path';
        import {value} from './dep.mjs';
        if (import.meta.main !== true) throw new Error('bytecode entry not marked main');
        const other = await import('./other.mjs');
        process.stdout.write([basename(import.meta.url), value, other.default, process.argv[2]].join(' '));
    "#,
    );
    dir.write("bin/dep.mjs", "export const value = 42");
    dir.write("bin/other.mjs", "export default 7");
    let compiled = njc_command(&dir, &["compile", "main.mjs", "-o", "app.njc"]);
    assert!(compiled.status.success(), "{}", stderr(&compiled));
    fs::remove_file(source).unwrap();
    // A syntactically valid, opaque signature is accepted on load.
    let mut bytes = fs::read(dir.path().join("app.njc")).unwrap();
    bytes.extend(0x102u16.to_le_bytes());
    bytes.extend(0u16.to_le_bytes());
    bytes.extend(3u32.to_le_bytes());
    bytes.extend([42; 32]);
    bytes.extend(b"sigNJSSIG\0\0");
    bytes.extend(1u16.to_le_bytes());
    bytes.extend(1u16.to_le_bytes());
    bytes.extend(43u32.to_le_bytes());
    fs::write(dir.path().join("bin/app.njc"), &bytes).unwrap();
    let output = njc_command(&dir, &["run", "bin/app.njc", "--help"]);
    assert_eq!(
        stdout(&output).trim(),
        "app.njc 42 7 --help",
        "{}",
        stderr(&output)
    );
}

#[test]
fn cjs_callsite_origins() {
    let dir = TempDir::new("cjs-callsite");
    let source = dir.write("main.cjs", include_str!("../fixtures/cjs-callsite.cjs"));
    let output = run(&source);
    assert!(output.status.success(), "{}", stderr(&output));
    let compiled = njc_command(&dir, &["compile", "main.cjs"]);
    assert!(compiled.status.success(), "{}", stderr(&compiled));
    let output = run(&dir.path().join("main.njc"));
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn njc_commonjs_matches_source() {
    let dir = TempDir::new("njc-cjs");
    dir.write("dep.cjs", "module.exports = 42");
    let source = dir.write("main.cjs", r#"#!/usr/bin/env node
        process.stdout.write([require.main === module, this === exports, __filename === process.argv[1], require('./dep.cjs')].join(' '));
        Promise.resolve().then(() => process.stdout.write('promise'));
        process.nextTick(() => process.stdout.write('tick'));
    "#);
    let expected = run(&source);
    assert!(expected.status.success(), "{}", stderr(&expected));
    let out = njc_command(&dir, &["compile", "main.cjs", "-o", "main.njc"]);
    assert!(out.status.success(), "{}", stderr(&out));
    fs::remove_file(source).unwrap();
    let bytecode = run(&dir.path().join("main.njc"));
    assert!(bytecode.status.success(), "{}", stderr(&bytecode));
    assert_eq!(stdout(&bytecode), stdout(&expected));
}
