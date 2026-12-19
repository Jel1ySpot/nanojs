#![cfg(feature = "node")]
use std::{fs, process::Command};

#[test]
fn package_scope_and_map() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    fs::create_dir(dir.join("nested")).unwrap();
    for (path, contents) in [
        (
            "package.json",
            r##"{"name":"self","type":"module","main":"entry","exports":{".":{"z":"./a.js","default":"./b.js"},"./*":"./*.js","./private/*":null},"imports":{"#fs":"node:fs","#*":["../escape","./*.js"]}}"##,
        ),
        ("a.js", "const exports=4; export default exports"),
        ("b.js", "export default 5"),
        ("nested/package.json", r#"{"type":"commonjs"}"#),
        ("nested/index.js", "module.exports=6"),
        (
            "entry",
            r#"
import assert from 'node:assert/strict';
import {createRequire,findPackageJSON} from 'node:module';
import fs from '#fs';
import x from 'self';
import a from '#a';
import six from './nested/index.js';
const require=createRequire(import.meta.url);
assert.equal(x,4);
assert.equal(a,4);
assert.equal(six,6);
assert.equal(require('#fs'),fs);
assert.equal(findPackageJSON('#a',import.meta.url),findPackageJSON('self',import.meta.url));
assert.throws(()=>require('self/private/a'),{code:'ERR_PACKAGE_PATH_NOT_EXPORTED'});
assert.throws(()=>require('self/../a'),{code:'ERR_INVALID_PACKAGE_TARGET'});
await assert.rejects(import('./nested'),{code:'ERR_UNSUPPORTED_DIR_IMPORT'});
await assert.rejects(import('./a'),{code:'ERR_MODULE_NOT_FOUND'});
"#,
        ),
    ] {
        fs::write(dir.join(path), contents).unwrap();
    }
    for env in [false, true] {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_nanojs"));
        if env {
            cmd.env("NODE_OPTIONS", "--conditions=z");
        } else {
            cmd.args(["-C", "z"]);
        }
        let out = cmd.arg(dir).output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
}

#[test]
fn invalid_package_and_format_precedence() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    fs::create_dir(dir.join("bad")).unwrap();
    fs::write(dir.join("package.json"), r#"{"type":"module"}"#).unwrap();
    fs::write(
        dir.join("bad/package.json"),
        r#"{"exports":{".":null,"default":null}}"#,
    )
    .unwrap();
    fs::write(dir.join("bad/x.js"), "").unwrap();
    fs::write(dir.join("empty.js"), "").unwrap();
    fs::write(
        dir.join("check.js"),
        "if(typeof require!=='undefined'||typeof exports!=='undefined')throw Error('wrong format')",
    )
    .unwrap();
    fs::write(
        dir.join("main.cjs"),
        r#"
const m=require('module'),assert=require('assert/strict');
assert.equal(require('./empty.js')[Symbol.toStringTag],'Module');
require('./check.js');
assert.throws(()=>require('./bad/x.js'),{code:'ERR_INVALID_PACKAGE_CONFIG'});
const read=m._readPackage;
let calls=0;
m._readPackage=(dir)=>{calls++;return read(dir)};
assert.throws(()=>require('./bad/x.js'),{code:'ERR_INVALID_PACKAGE_CONFIG'});
assert.ok(calls);
"#,
    )
    .unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(dir.join("main.cjs"))
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}
