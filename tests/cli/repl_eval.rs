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
