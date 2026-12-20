#[cfg(feature = "debug")]
#[test]
fn native_snapshot_is_owned_and_bounded() {
    use nanojs::engine::debug::capture;
    use rquickjs::{Context, Ctx, Function, Runtime};
    let rt = Runtime::new().unwrap();
    let context = Context::full(&rt).unwrap();
    context.with(|ctx| {
        assert!(capture(&ctx, 8).unwrap().is_empty());
        let read = Function::new(ctx.clone(), |ctx: Ctx| -> rquickjs::Result<()> {
            assert!(capture(&ctx, 0)?.is_empty());
            let frames = capture(&ctx, 2)?;
            assert_eq!(frames.len(), 2);
            assert_eq!(frames[0].function_name.as_deref(), Some("Inner"));
            assert!(frames[0].is_constructor);
            assert_eq!(frames[1].function_name.as_deref(), Some("outer"));
            assert_eq!(frames[0].line, 2);
            assert!(frames[0].column > 0);
            Ok(())
        })
        .unwrap();
        ctx.globals().set("capture", read).unwrap();
        ctx.eval::<(), _>("function outer(){new Inner()}\nfunction Inner(){capture()}\nouter()")
            .unwrap();
        assert!(capture(&ctx, 8).unwrap().is_empty());
    });
}

#[cfg(feature = "debug")]
#[test]
fn native_locals_are_detached_and_scoped_to_the_callback() {
    use nanojs::engine::debug::{locals, Locals, SlotValue};
    use rquickjs::{Context, Ctx, Function, Runtime};
    use std::{cell::RefCell, rc::Rc};
    let rt = Runtime::new().unwrap();
    let context = Context::full(&rt).unwrap();
    let saved = Rc::new(RefCell::new(Vec::new()));
    context.with(|ctx| {
        let saved = saved.clone();
        let read = Function::new(ctx.clone(), move |ctx: Ctx| -> rquickjs::Result<()> {
            assert_eq!(locals(&ctx, u32::MAX)?, Locals::NoFrame);
            saved
                .borrow_mut()
                .push((locals(&ctx, 0)?, locals(&ctx, 1)?));
            Ok(())
        })
        .unwrap();
        ctx.globals().set("read", read).unwrap();
        ctx.eval::<(), _>(
            r#"
        let hits = 0;
        function outer(parent) {
            function inner(arg, missing) {
                let n = 41, big = 123456789123456789n, sym = Symbol();
                const obj = new Proxy({}, {get(){ hits++; throw 1; }});
                const fn = () => { hits++ };
                debugger;
                read();
                let later = true;
                n++;
                read();
            }
            inner("text");
        }
        outer(null);
        if (hits) throw Error("observable local read");
        "#,
        )
        .unwrap();
        assert_eq!(locals(&ctx, 0).unwrap(), Locals::NoFrame);
    });
    drop(context);
    drop(rt);
    let saved = saved.borrow();
    assert_eq!(saved.len(), 2);
    let Locals::Slots(parent) = &saved[0].1 else {
        panic!("missing parent")
    };
    assert!(parent
        .iter()
        .any(|s| s.name == "parent" && s.argument && s.value == SlotValue::Null));
    for (i, (slots, _)) in saved.iter().enumerate() {
        let Locals::Slots(slots) = slots else {
            panic!("missing slots")
        };
        let slot = |name: &str| slots.iter().find(|s| s.name == name).unwrap();
        assert!(slot("arg").argument);
        assert_eq!(slot("arg").value, SlotValue::String("text".into()));
        assert_eq!(slot("missing").value, SlotValue::Undefined);
        assert_eq!(slot("n").value, SlotValue::Number(41.0 + i as f64));
        assert_eq!(
            slot("later").value,
            if i == 0 {
                SlotValue::Uninitialized
            } else {
                SlotValue::Boolean(true)
            }
        );
        assert_eq!(
            slot("big").value,
            SlotValue::BigInt("123456789123456789".into())
        );
        assert_eq!(slot("sym").value, SlotValue::Symbol);
        assert_eq!(slot("obj").value, SlotValue::Object);
        assert_eq!(slot("fn").value, SlotValue::Function);
    }
}

#[cfg(feature = "debug")]
#[test]
fn call_sites_ignore_stack_hooks_and_support_deep_stacks() {
    use super::common::{run, stderr, TempDir};
    let dir = TempDir::new("call-sites");
    let entry = dir.write(
        "stack.mjs",
        r#"import {getCallSites} from 'node:util';
let reads = 0;
function trap() { reads++; throw new Error('stack property touched'); }
for (const key of ['prepareStackTrace','stackTraceLimit']) {
    Object.defineProperty(Error, key, { get: trap, set: trap });
}
function recurse(n) {
    if (n) return recurse(n - 1);
    return Reflect.apply(getCallSites, null, [100]);
}
const sites = recurse(110);
if (sites.length !== 100 || sites.some(s => s.functionName !== 'recurse' ||
    Object.getPrototypeOf(s) !== null || !s.scriptName.endsWith('stack.mjs') ||
    s.lineNumber < 8 || s.lineNumber > 9 || !(s.columnNumber > 0) ||
    s.columnNumber !== s.column || s.scriptId !== sites[0].scriptId))
    throw new Error('bad snapshot');
function hiddenName() { return getCallSites(1)[0]; }
Object.defineProperty(hiddenName, 'name', {get: trap});
if (hiddenName().lineNumber !== 17 || reads !== 0) throw new Error('observable frame access');"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(not(feature = "debug"))]
#[test]
fn get_call_sites_requires_full_after_validation() {
    super::common::run_node_fixture(
        "call-sites-unavailable",
        r#"
        import {getCallSites} from 'node:util';
        import assert from 'node:assert/strict';
        import {features} from 'nanojs:runtime-info';
        assert(!features().includes('debug'));
        assert.throws(()=>getCallSites(0),{code:'ERR_OUT_OF_RANGE'});
        assert.throws(()=>getCallSites(1),{code:'ERR_METHOD_NOT_IMPLEMENTED'});
    "#,
    );
}

#[test]
fn diagnostic_capture_does_not_format_an_error() {
    use super::common::{stderr, TempDir};
    let dir = TempDir::new("diagnostic-frames");
    let entry = dir.write(
        "origin.mjs",
        r#"
import EventEmitter from "node:events";
const emitter = new EventEmitter();
const error = new Error("already constructed");
let calls = 0;
Error.prepareStackTrace = () => { calls++; return "custom format" };
function collect() {
    void process.env.NJS_DIAGNOSTIC_PROBE;
    const report = process.report.getReport();
    if (!report.javascriptStack.stack.some(line => line.includes("collect ("))) throw 1;
    try { emitter.emit("error",error); } catch (e) { if (e !== error) throw 2; }
}
collect();
Error.stackTraceLimit = 0;
if (process.report.getReport().javascriptStack.stack.length !== 0) throw 5;
Error.stackTraceLimit = 10;
if (calls) throw 3;
if (new Error().stack !== "custom format" || calls !== 1) throw 4;
"#,
    );
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--trace-env-js-stack")
        .arg(entry)
        .output()
        .unwrap();
    let log = stderr(&out);
    assert!(
        out.status.success()
            && log.contains("collect (")
            && log.contains("origin.mjs:")
            && log.contains("prepareExecution ("),
        "{log}"
    );
}

#[test]
fn trace_exit_counts_the_exit_frame() {
    use super::common::stderr;
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args([
            "--trace-exit",
            "--stack-trace-limit=3",
            "-e",
            "function recurse(n) { if (n) recurse(n-1); else process.exit(); } recurse(5)",
        ])
        .output()
        .unwrap();
    let trace = stderr(&output);
    assert!(output.status.success(), "{trace}");
    assert_eq!(trace.matches("at recurse").count(), 2, "{trace}");
    assert!(trace.contains("at exit "), "{trace}");
}

#[test]
fn data_modules_never_resolve_relative_source_maps_against_cwd() {
    use super::common::{stderr, TempDir};
    let dir = TempDir::new("data-source-map");
    #[cfg(unix)]
    dir.write(
        "data:text/nearby.map",
        r#"{"version":3,"sources":["local.js"],"names":[],"mappings":"AAAA"}"#,
    );
    let file=dir.write("entry.mjs",r#"
import {findSourceMap} from "node:module";
import assert from "node:assert/strict";
for (const target of ["nearby.map","unknown:bad","file://invalid:/x","data:application/json,%","data:application/json;base64,@@"]) {
    const id = "data:text/javascript;base64," +
        Buffer.from("//# sourceMappingURL="+target).toString("base64url");
    await import(id);
    assert.equal(findSourceMap(id), undefined);
}
"#);
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .current_dir(dir.path())
        .arg("--enable-source-maps")
        .arg(file)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
}
