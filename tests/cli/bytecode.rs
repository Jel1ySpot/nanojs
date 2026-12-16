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
