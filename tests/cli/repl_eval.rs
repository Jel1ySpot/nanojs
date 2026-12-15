use super::common::*;
use std::{
    io::Write,
    process::{Command, Output, Stdio},
};

fn cli(args: &[&str], input: &str) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

#[test]
fn syntax_check_and_forced_prompt() {
    let good = cli(&["-c", "-"], "throw new Error('not executed')");
    assert!(good.status.success(), "{}", stderr(&good));
    assert!(!cli(&["--check"], "const =").status.success());
    let prompt = cli(&["-i"], "6 * 7\n.exit\n");
    assert!(stdout(&prompt).contains("> 42"), "{}", stdout(&prompt));
}

#[cfg(feature = "node")]
#[test]
fn inline_builtins_and_path_boundaries() {
    let output = cli(
        &[
            "-e",
            r#"
const a=require('assert/strict');
a.equal(os,require('os'));
a.equal(path.dirname('//host'),'//');
a.equal(path.basename('.js','.js'),'');
a.equal(path.format(path.parse('/a//b.ext')),'/a//b.ext');
a.equal(path.extname('..'),'');
a.throws(()=>path.resolve(12),{code:'ERR_INVALID_ARG_TYPE'});
a.throws(()=>os.getPriority(NaN),{code:'ERR_OUT_OF_RANGE'});
a.throws(()=>os.setPriority(0,20),{code:'ERR_OUT_OF_RANGE'});
a(Buffer.isBuffer(os.userInfo({encoding:'buffer'}).username));
"#,
        ],
        "",
    );
    assert!(output.status.success(), "{}", stderr(&output));
    let stdin = cli(&["--format", "cjs", "-"], "console.log(typeof os)");
    assert_eq!(stdout(&stdin).trim(), "undefined");
}

#[cfg(feature = "node")]
#[test]
fn node_startup_flags() {
    let dir = TempDir::new("preload");
    let cjs = dir.write("first.cjs", "globalThis.order = ['require'];");
    let esm = dir.write(
        "second.mjs",
        "await Promise.resolve(); order.push('import');",
    );
    let out = cli(
        &[
            "--import",
            esm.to_str().unwrap(),
            "-r",
            cjs.to_str().unwrap(),
            "--no-warnings",
            "-p",
            "(process.emitWarning('quiet'), order.join(','))",
        ],
        "",
    );
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out).trim(), "require,import");
    assert_eq!(stderr(&out), "");
    let none = cli(
        &["--unhandled-rejections=none", "-e", "Promise.reject(42)"],
        "",
    );
    assert!(none.status.success(), "{}", stderr(&none));
    let warn = cli(
        &[
            "--unhandled-rejections=warn-with-error-code",
            "-e",
            "Promise.reject(42)",
        ],
        "",
    );
    assert_eq!(warn.status.code(), Some(1));
    assert!(stderr(&warn).contains("UnhandledPromiseRejectionWarning"));
    assert!(!cli(&["--require", "./missing.cjs", "-p", "42"], "")
        .status
        .success());
}

#[cfg(feature = "node")]
#[test]
fn startup_exception_and_source_map_policies() {
    let captured = cli(&["--abort-on-uncaught-exception", "-e", "process.setUncaughtExceptionCaptureCallback(e => process.stdout.write(e.message)); throw Error('caught')"], "");
    assert!(captured.status.success(), "{}", stderr(&captured));
    assert_eq!(stdout(&captured), "caught");
    let dir = TempDir::new("source-maps");
    dir.write(
        "app.map",
        r#"{"version":3,"sources":["src.ts"],"mappings":"AAAA"}"#,
    );
    dir.write(
        "app.cjs",
        "module.exports = 42;\n//# sourceMappingURL=app.map",
    );
    let entry = dir.write(
        "check.cjs",
        r#"
const assert = require('node:assert/strict');
const {findSourceMap, getSourceMapsSupport} = require('node:module');
assert(process.sourceMapsEnabled);
assert.equal(require('./app.cjs'),42);
const map = findSourceMap(require.resolve('./app.cjs'));
assert(map.findEntry(0,0).originalSource.endsWith('/src.ts'));
assert.equal(map.lineLengths.length, 2);
process.setSourceMapsEnabled(false);
assert.equal(getSourceMapsSupport().enabled,false);
assert(require('node:util').isPartialDeepStrictEqual({ x:1, y:2 }, { x:1 }));
"#,
    );
    let output = cli(&["--enable-source-maps", entry.to_str().unwrap()], "");
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn node_experimental_iterators() {
    let disabled = cli(&["-p", "require('module').isBuiltin('stream/iter')"], "");
    assert_eq!(stdout(&disabled).trim(), "false");
    let enabled = cli(
        &["--experimental-stream-iter", "--format", "esm", "-"],
        r#"
import { text, textSync, fromSync, tapSync, pullSync } from 'node:stream/iter';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
assert.equal(createRequire(import.meta.url)('stream/iter').text, text);
assert.equal(await text(['a', new Uint8Array([98])]), 'ab');
let count = 0;
assert.equal(textSync(pullSync(fromSync(['A','B']), tapSync(batch => { if(batch) count++; }))), 'AB');
assert.equal(count, 2);
assert.throws(() => textSync('abc', {limit:2}), {code:'ERR_OUT_OF_RANGE'});
"#,
    );
    assert!(enabled.status.success(), "{}", stderr(&enabled));
}

#[test]
fn help_version_and_validation() {
    for flag in ["-v", "-V", "--version"] {
        let out = cli(&[flag], "");
        assert!(out.status.success(), "{}", stderr(&out));
        assert_eq!(
            stdout(&out).trim(),
            concat!("nanojs ", env!("CARGO_PKG_VERSION"))
        );
    }
    for sub in ["run", "compile"] {
        let out = cli(&[sub, "--help"], "");
        assert!(out.status.success(), "{}", stderr(&out));
        assert!(stdout(&out).contains(&format!("nanojs {sub}")));
    }
    let out = cli(&["--entry-path", "bad.ts", "entry.mjs"], "");
    assert!(!out.status.success() && stderr(&out).contains("--entry-path"));
}

#[test]
fn stdin_and_inline_sources_work_in_every_build() {
    for args in [&["-"][..], &[], &["-e", "if (21*2 !== 42) throw Error()"]] {
        let out = cli(args, "if (21*2 !== 42) throw Error()");
        assert!(out.status.success(), "{}", stderr(&out));
    }
    for args in [
        &["-p", "6*7"][..],
        &["--format", "esm", "--print", "await Promise.resolve(42)"],
    ] {
        let out = cli(args, "");
        assert!(out.status.success(), "{}", stderr(&out));
        assert_eq!(stdout(&out), "42\n");
    }
    assert!(!cli(&["-e", "throw Error('expected')"], "").status.success());
}

#[test]
fn virtual_entry_sets_relative_imports_arguments_and_errors() {
    let tmp = TempDir::new("virtual");
    tmp.write("src/dep.mjs", "export default 42;");
    let entry = tmp.path().join("src/original.ts");
    let args = ["--entry-path", entry.to_str().unwrap(), "-", "--help"];
    let out = cli(
        &args,
        r#"
        import answer from "./dep.mjs";
        import {entry} from "nanojs:runtime-info";
        if (answer !== 42 || !entry().endsWith("original.ts")) throw Error("entry metadata");
        if (globalThis.process && (process.argv[1] !== entry() || process.argv[2] !== "--help" ||
            !import.meta.url.endsWith("/original.ts"))) throw Error("argv or url");
    "#,
    );
    assert!(out.status.success(), "{}", stderr(&out));
    let out = cli(&args, "throw Error('virtual failure')");
    assert!(
        !out.status.success() && stderr(&out).contains("original.ts"),
        "{}",
        stderr(&out)
    );
    assert!(!entry.exists());
}

#[cfg(feature = "node")]
#[test]
fn test_discovery_combines_files_directories_and_exit_status() {
    let tmp = TempDir::new("test-discovery");
    tmp.write("case.mjs", "process.stdout.write('a');");
    tmp.write("suite/unit.test.mjs", "process.stdout.write('b');");
    tmp.write("suite/test/deep.cjs", "process.stdout.write('c');");
    tmp.write("suite/not-a-case.mjs", "throw Error('ignored');");
    tmp.write("suite/node_modules/no.test.js", "throw Error('ignored');");
    let run = || {
        Command::new(env!("CARGO_BIN_EXE_nanojs"))
            .current_dir(tmp.path())
            .args(["--test", "case.mjs", "suite", "suite/unit.test.mjs"])
            .output()
            .unwrap()
    };
    let out = run();
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out), "acb");
    tmp.write("suite/test/failed.js", "throw Error('failed test');");
    let out = run();
    assert!(!out.status.success() && stderr(&out).contains("failed test"));
    assert_eq!(stdout(&out), "acb");
}
