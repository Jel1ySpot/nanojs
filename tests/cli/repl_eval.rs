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

#[cfg(all(feature = "node", target_os = "linux", target_env = "gnu"))]
#[test]
fn linux_process_title_and_page_hints() {
    let out = cli(
        &[
            "--use-largepages=on",
            "--title=initial",
            "-e",
            r#"
const a = require('assert/strict'), fs = require('fs');
const title = () => fs.readFileSync('/proc/self/cmdline', 'utf8').replace(/\0+$/, '');
a.equal(title(), 'initial');
const original = process.argv.slice();
process.title = '測試';
a.equal(title(), process.title);
a.deepEqual(process.argv, original);
const stats = require('v8').getHeapStatistics();
a.ok(stats.heap_size_limit > stats.used_heap_size);
a.equal(stats.total_available_size, stats.heap_size_limit - stats.used_heap_size);
a.ok(stats.heap_size_limit <= require('os').totalmem());
"#,
        ],
        "",
    );
    assert!(out.status.success(), "{}", stderr(&out));
    let invalid = cli(&["--use-largepages=bad", "-p", "42"], "");
    assert_eq!(invalid.status.code(), Some(9));
    assert!(stderr(&invalid).contains("invalid value for --use-largepages"));
}

#[test]
fn syntax_check_and_forced_prompt() {
    let good = cli(&["-c", "-"], "throw new Error('not executed')");
    assert!(good.status.success(), "{}", stderr(&good));
    assert!(!cli(&["--check"], "const =").status.success());
    let prompt = cli(&["-i"], "6 * 7\n.exit\n");
    assert!(stdout(&prompt).contains("> 42"), "{}", stdout(&prompt));
    #[cfg(all(feature = "node", feature = "async-io"))]
    assert!(stdout(&prompt).starts_with(concat!(
        "Welcome to nanojs v",
        env!("CARGO_PKG_VERSION"),
        ".\nType \".help\" for more information.\n"
    )));
}

#[cfg(feature = "node")]
#[test]
fn implicit_parse_args_respects_script_and_eval_boundaries() {
    let args = cli(
        &[
            "-e",
            r#"
const a=require('node:assert/strict'), {parseArgs}=require('node:util');
const options={f:{type:'string',multiple:true,default:['none']},cache:{type:'boolean'}};
const result=parseArgs({options,args:['-fx','--no-cache','-f','y'],allowNegative:true,tokens:true});
a.deepEqual(result.values.f,['x','y']);a.equal(result.values.cache,false);
a.equal(result.tokens[1].rawName,'--no-cache');a.equal(result.tokens[2].inlineValue,false);
a.throws(()=>parseArgs({options,args:['-f','--cache']}),{code:'ERR_PARSE_ARGS_INVALID_OPTION_VALUE'});
"#,
        ],
        "",
    );
    assert!(args.status.success(), "{}", stderr(&args));
    for flag in ["-p", "-pe", "--print"] {
        let out = cli(
            &[
                flag,
                "JSON.stringify(require('node:util').parseArgs({strict:false}).values)",
                "--",
                "--flag",
            ],
            "",
        );
        assert_eq!(stdout(&out).trim(), r#"{"flag":true}"#, "{}", stderr(&out));
    }
    let dir = TempDir::new("parse-args");
    let source =
        "require('node:console').log(require('util').parseArgs({allowPositionals:true}).positionals.join(','));";
    let entry = dir.write("entry.cjs", source);
    let file = run_with(&entry, &["one", "two"]);
    assert_eq!(stdout(&file), "one,two\n", "{}", stderr(&file));
    let inline = cli(&["-e", source, "one", "two"], "");
    assert_eq!(stdout(&inline), "one,two\n", "{}", stderr(&inline));
    let empty = cli(
        &[
            "-p",
            "JSON.stringify(process.argv.slice(1))",
            "",
            "-r",
            "literal",
        ],
        "",
    );
    assert_eq!(
        stdout(&empty).trim(),
        r#"["","-r","literal"]"#,
        "{}",
        stderr(&empty)
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn missing_iterator_diagnostics_do_not_coerce_elements() {
    let out = cli(
        &[
            "-e",
            r#"
const array=[1,"two",false];array[Symbol.iterator]=null;
try{for(const x of array){} }catch(e){console.log(e.message)}
const other=[{toString(){throw Error('unexpected coercion')}}];other[Symbol.iterator]=null;
try{for(const x of other){} }catch(e){console.log(e.name)}
"#,
        ],
        "",
    );
    assert_eq!(
        stdout(&out),
        "value is not iterable\nTypeError\n",
        "{}",
        stderr(&out)
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn exit_in_vm_cannot_be_caught() {
    let out = cli(
        &["-i"],
        "try{process.exit(17)}catch(e){console.log('caught')}\n",
    );
    assert_eq!(out.status.code(), Some(17));
    assert!(!stdout(&out).contains("caught"), "{}", stdout(&out));
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn package_script_preserves_literal_arguments() {
    let dir = TempDir::new("package-script");
    dir.write("package.json", r#"{"scripts":{"show":"printf '%s\\n'"}}"#);
    let out = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .current_dir(dir.path())
        .args(["--run", "show", "--", "a'b", "$HOME", "two words"])
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out), "a'b\n$HOME\ntwo words\n");
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn interactive_state_and_repl_context_lifetimes() {
    let hidden=cli(&["-i"],"_ = 3\n['module','require','_','_error'].some(k=>Object.prototype.propertyIsEnumerable.call(globalThis,k))\n.exit\n");
    assert!(
        stdout(&hidden).contains("> false\n"),
        "{} {}",
        stdout(&hidden),
        stderr(&hidden)
    );
    let missing = cli(
        &["-i"],
        "delete Array.prototype[Symbol.iterator]\nfor(const n of [1,2]);\n.exit\n",
    );
    assert!(
        missing.status.success() && stdout(&missing).contains("value is not iterable"),
        "{} {}",
        stdout(&missing),
        stderr(&missing)
    );
    let out = cli(&["-i"], "const n=6\nn*7\n.exit\n");
    assert!(
        out.status.success() && stdout(&out).contains("> 42\n"),
        "{} {}",
        stdout(&out),
        stderr(&out)
    );
    let script = r#"
const {PassThrough}=require('node:stream');
const assert=require('node:assert/strict');
const output=new PassThrough();
const r=require('node:repl').start({input:new PassThrough(),output,prompt:'',terminal:false});
assert.throws(()=>require('node:repl').start({eval(){},breakEvalOnSigint:true}),
    {name:'TypeError',code:'ERR_INVALID_REPL_EVAL_CONFIG'});
r.write('eval("function unfinished() {")\n');
assert.match(output.read().toString(),/^Uncaught SyntaxError/);
const custom=require('node:repl').start({input:new PassThrough(),output,prompt:'',terminal:false,
    eval(cmd,ctx,file,cb) {
        try { new (require('node:vm').Script)(cmd,{filename:file}); }
        catch (error) { return cb(error,undefined); }
        cb(null,42);
    }
});
custom.write('const x = ;\n');
assert.match(output.read().toString(),/^const x = ;\n *\^\n\nUncaught SyntaxError/);
custom.close();
r.write('1+1\n');
assert.equal(output.read().toString(),'2\n');
assert.notEqual(r.context.console,console);
r.complete('Inspec',(err,[matches])=>{assert.ifError(err);assert.deepEqual(matches,['inspector'])});
assert.equal(r.context.inspector,require('node:inspector'));
r.write('const obj = {answer:42, get bad(){throw Error("getter")}}\n');
r.complete('obj.a',(err,[matches])=>{assert.ifError(err);assert.deepEqual(matches,['obj.answer'])});
r.complete('obj.bad.',(err,[matches])=>{assert.ifError(err);assert.deepEqual(matches,[])});
r.complete('obj["answer"].tofi',(err,[matches])=>{assert.ifError(err);assert.deepEqual(matches,['obj["answer"].toFixed'])});
r.write('obj.answer\n');
r.write('_+1\n');
assert.equal(output.read().toString(),'undefined\n42\n43\n');
r.write('.clear\n');
r.write('typeof obj\n');
assert.equal(output.read().toString(),"Clearing context...\n'undefined'\n");
r.close();
"#;
    let out = cli(&["-e", script], "");
    assert!(out.status.success(), "{} {}", stdout(&out), stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn inline_builtins_and_path_boundaries() {
    let locked = cli(
        &[
            "-p",
            r#"Object.defineProperty(globalThis,'fs',{configurable:false});const same=fs===require('fs');fs=42;same&&fs===42"#,
        ],
        "",
    );
    assert_eq!(stdout(&locked).trim(), "true", "{}", stderr(&locked));
    let aliases = cli(
        &[
            "-pe",
            "crypto===require('node:crypto') && (globalThis.crypto===crypto.webcrypto || globalThis.crypto===crypto)",
        ],
        "",
    );
    assert_eq!(stdout(&aliases).trim(), "true", "{}", stderr(&aliases));
    let shadow = cli(&["-e", "const crypto=42;console.log(crypto)"], "");
    assert_eq!(stdout(&shadow).trim(), "42", "{}", stderr(&shadow));
    let output = cli(
        &[
            "-e",
            r#"
const a=require('assert/strict');
a.equal(os,require('os'));
a.equal(path.posix.dirname('//host'),'//');
a.equal(path.basename('.js','.js'),'');
a.equal(path.posix.format(path.posix.parse('/a//b.ext')),'/a//b.ext');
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
    let stdin = cli(&["--format", "cjs", "-"], "process.stdout.write(typeof os)");
    assert_eq!(stdout(&stdin).trim(), "undefined");
}

#[cfg(feature = "node")]
#[test]
fn permission_audit_and_child_resources() {
    let out = cli(
        &[
            "--permission-audit",
            "-e",
            r#"const a=require('assert/strict');const messages=[];require('diagnostics_channel').subscribe('node:permission-model:fs',m=>messages.push(m));require('fs').readFileSync(process.execPath);a.equal(messages.at(-1).permission,'FileSystemRead');"#,
        ],
        "",
    );
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn permission_grants_and_revocation() {
    let dir = TempDir::new("permission");
    let path = dir.write("readable", "ok");
    let grant = format!("--allow-fs-read={}", dir.path().display());
    let output = cli(
        &[
            "--permission",
            &grant,
            "-e",
            r#"
const fs=require('fs');const assert=require('assert/strict');const file=process.argv[1];
assert.equal(fs.readFileSync(file,'utf8'),'ok');
assert.throws(()=>fs.readdirSync(require('path').dirname(require('path').dirname(file))),{code:'ERR_ACCESS_DENIED',permission:'FileSystemRead'});
assert.throws(()=>fs.openSync(file,'r+'),{code:'ERR_ACCESS_DENIED',permission:'FileSystemWrite'});
process.permission.drop('fs.read');
assert.equal(process.permission.has('fs.read',file),false);
assert.throws(()=>njs.fs.readFileSync(file),{code:'ERR_ACCESS_DENIED'});
"#,
            path.to_str().unwrap(),
        ],
        "",
    );
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn node_display_values_and_prototype_policy() {
    for (source, expected) in [
        ("Promise.resolve().then(()=>42)", "Promise { 42 }"),
        ("new Promise(()=>{})", "Promise { <pending> }"),
        ("[]", "[]"),
        ("-0", "-0"),
    ] {
        let result = cli(&["-p", source], "");
        assert!(result.status.success(), "{}", stderr(&result));
        assert_eq!(stdout(&result).trim(), expected);
    }
    #[cfg(feature = "async-io")]
    {
        let out = cli(
            &[
                "-p",
                "setImmediate(()=>process.exit(42));new Promise(()=>{})",
            ],
            "",
        );
        assert_eq!(out.status.code(), Some(42), "{}", stderr(&out));
        assert_eq!(stdout(&out), "Promise { <pending> }\n");
    }
    for mode in ["throw", "delete"] {
        let result = cli(
            &[
                &format!("--disable-proto={mode}"),
                "-e",
                r#"
const a=require('node:assert/strict');
const object=require('node:vm').runInNewContext('({})');
if (Object.hasOwn(Object.prototype,'__proto__')) {
    a.throws(()=>object.__proto__,{code:'ERR_PROTO_ACCESS'});
    a.throws(()=>{object.__proto__={};},{code:'ERR_PROTO_ACCESS'});
} else a.equal(Object.hasOwn(Object.getPrototypeOf(object),'__proto__'),false);
"#,
            ],
            "",
        );
        assert!(result.status.success(), "{}", stderr(&result));
    }
}

#[cfg(feature = "node")]
#[test]
fn storage_persistence_and_property_access() {
    let dir = TempDir::new("web-storage");
    let path = dir.path().join("storage.db");
    let run = |source: &str| {
        cli(
            &[
                "--experimental-webstorage",
                "--localstorage-file",
                path.to_str().unwrap(),
                "--no-warnings",
                "-e",
                source,
            ],
            "",
        )
    };
    let unused = run("void localStorage;sessionStorage.foo='temp'");
    assert!(unused.status.success(), "{}", stderr(&unused));
    assert!(!path.exists());
    let first = run(r#"const a=require('assert/strict');const s=localStorage;
 a.ok(s instanceof Storage);a.equal(sessionStorage.foo,undefined);s.b=1;s.a='a\0b';s.setItem('getItem','shadow');
 a.equal(s.getItem('getItem'),'shadow');a.equal(s.length,3);a.deepEqual(Object.keys(s),['a','b']);delete s.b;
 a.throws(()=>s.setItem('a','x'.repeat(5242880)),{name:'QuotaExceededError'});a.equal(s.a,'a\0b');"#);
    assert!(first.status.success(), "{}", stderr(&first));
    let second = run(
        r#"const a=require('assert/strict');a.equal(localStorage.a,'a\0b');a.equal(localStorage.getItem('b'),null);localStorage.clear();a.equal(localStorage.length,0);"#,
    );
    assert!(second.status.success(), "{}", stderr(&second));
}

#[cfg(feature = "node")]
#[test]
fn startup_env_files_and_eval_policy() {
    let dir = TempDir::new("env-files");
    let first = dir.write(
        "first.env",
        "NJS_ORDER=first\nNJS_PARENT=file\nNODE_OPTIONS=--permission --allow-fs-read=*\n",
    );
    let second = dir.write("second.env", "NJS_ORDER=second");
    let output=Command::new(env!("CARGO_BIN_EXE_nanojs")).env_remove("NODE_OPTIONS").env_remove("NJS_ORDER").env("NJS_PARENT","parent").arg("--env-file-if-exists").arg(first).arg("--env-file").arg(second).args(["-p","[process.env.NJS_ORDER,process.env.NJS_PARENT,process.permission.has('fs.read'),process.permission.has('fs.write')].join(',')"]).output().unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "second,parent,true,false");
    let missing = dir.path().join("missing");
    for (flag, code) in [("--env-file", 9), ("--env-file-if-exists", 0)] {
        let out = cli(&[flag, missing.to_str().unwrap(), "-p", "42"], "");
        assert_eq!(out.status.code(), Some(code));
        assert!(stderr(&out).contains("not found"));
    }
    let out = cli(
        &[
            "--disallow-code-generation-from-strings",
            "-p",
            r#"const a=require('assert'); for(const key of ['require','__filename','__dirname','exports']) a.ok(!Object.hasOwn(globalThis,key), key); a.throws(()=>eval('42'),EvalError); a.throws(()=>new Function('return 42'),EvalError);require('vm').runInNewContext('eval("42")')"#,
        ],
        "",
    );
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out).trim(), "42");
}

#[cfg(feature = "node")]
#[test]
fn preload_parent_and_intrinsic_freeze() {
    let dir = TempDir::new("frozen");
    let preload=dir.write("pre.cjs",r#"const a=require('assert/strict');a.ok(module.isPreloading);a.equal(module.parent.id,'internal/preload');a.deepEqual(module.parent.paths,require('module')._nodeModulePaths(process.cwd()));global.pre=module;Object.defineProperty(Array.prototype,'probe',{value:42});"#);
    let out = cli(
        &[
            "-r",
            preload.to_str().unwrap(),
            "--frozen-intrinsics",
            "--no-warnings",
            "-e",
            r#"const a=require('assert/strict');a.equal(pre.isPreloading,false);a.equal(module.isPreloading,false);a.equal([].probe,42);a.ok(Object.isFrozen(Array.prototype));a.ok(Object.isFrozen(Map));const x=[];x.map=123;a.equal(x.map,123);a.ok(!('node_module_version' in process.config.variables));"#,
        ],
        "",
    );
    assert!(out.status.success(), "{}", stderr(&out));
    #[cfg(feature = "winter-tc")]
    {
        let output = cli(
            &[
                "--frozen-intrinsics",
                "--no-warnings",
                "-e",
                "console.log(Object.isFrozen(console), console === require('console'))",
            ],
            "",
        );
        assert_eq!(stdout(&output), "true true\n", "{}", stderr(&output));
    }
}

#[cfg(feature = "node")]
#[test]
fn trace_uncaught_uses_throw_location_without_getters() {
    for expression in [
        "null",
        "undefined",
        "{ get name() { throw 1 }, get stack() { throw 2 } }",
    ] {
        let out = cli(
            &["--trace-uncaught", "-e", &format!("throw {expression};")],
            "",
        );
        assert_eq!(out.status.code(), Some(1));
        let log = stderr(&out);
        assert!(log.trim_start().starts_with("[eval]:1\n"), "{log}");
        assert!(log.contains("Thrown at:\n    at [eval]:1:1\n"), "{log}");
        assert!(!log.contains("Object(0x"));
    }
    let out = cli(
        &[
            "--trace-uncaught",
            "--no-extra-info-on-fatal-exception",
            "-e",
            "try { throw null } catch {}\n  throw { code: 42 }",
        ],
        "",
    );
    let log = stderr(&out);
    assert!(
        log.contains("{ code: 42 }") && log.ends_with("at [eval]:2:3\n"),
        "{log}"
    );
}

#[cfg(feature = "node")]
#[test]
fn fatal_diagnostics_preserve_values_and_frame_names() {
    let primitive = cli(&["-e", "throw 'text'"], "");
    let log = stderr(&primitive);
    assert!(
        log.starts_with("\n[eval]:1\nthrow 'text'\n^\ntext\n(Use `"),
        "{log}"
    );
    assert!(
        log.ends_with(concat!(
            "--trace-uncaught ...` to show where the exception was thrown)\n\nnanojs v",
            env!("CARGO_PKG_VERSION"),
            "\n"
        )),
        "{log}"
    );
    let dir = TempDir::new("throw-site");
    let object = dir.write("object.cjs", "throw { toString() { throw 1 } };");
    let log = stderr(&run(&object));
    assert!(
        log.ends_with(concat!(
            "\n^\n{ toString: [Function: toString] }\n\nnanojs v",
            env!("CARGO_PKG_VERSION"),
            "\n"
        )),
        "{log}"
    );
    let names = cli(
        &[
            "-e",
            r#"function fail(){ throw Error('failed') } Object.defineProperty(fail,'name',{value:'left\0right'});eval('fail()')"#,
        ],
        "",
    );
    let log = stderr(&names);
    assert!(
        log.contains("at left\0right (") && log.contains("at eval (eval at "),
        "{log}"
    );
    let deep = cli(&["-e", "Error.stackTraceLimit=0;Array.prototype[2]=1;let v=[,];for(let i=0;i<10000;i++)v=[v];JSON.stringify(v)"], "");
    assert_eq!(deep.status.code(), Some(1));
    assert!(
        stderr(&deep).contains("[RangeError: Maximum call stack size exceeded]"),
        "{}",
        stderr(&deep)
    );
}

#[cfg(feature = "node")]
#[test]
fn local_inspector_sessions_use_the_current_realm() {
    let script = r#"
import inspector,{Session} from 'node:inspector';
import {Session as AsyncSession} from 'inspector/promises';
import a from 'node:assert/strict';
const s=new Session();
a.throws(()=>s.post('Runtime.enable'),{code:'ERR_INSPECTOR_NOT_CONNECTED'});
s.connect();
a.throws(()=>s.connect(),{code:'ERR_INSPECTOR_ALREADY_CONNECTED'});
const notifications=[];
s.on('inspectorNotification',({method,params})=>notifications.push([method,params]));
s.post('Runtime.enable');
inspector.console.log(42);
a.equal(notifications[0][0],'Runtime.executionContextCreated');
a.equal(notifications[1][0],'Runtime.consoleAPICalled');
a.equal(notifications[1][1].args[0].value,42);
globalThis.answer=42;
let value;
s.post('Runtime.evaluate',{expression:'answer+1'},(err,response)=>{a.ifError(err);value=response.result});
a.deepEqual(value,{type:'number',value:43,description:'43'});
s.disconnect();
inspector.console.log('disconnected');
a.equal(notifications.length,2);
const asyncSession=new AsyncSession();
asyncSession.connect();
const evaluate=params=>asyncSession.post('Runtime.evaluate',params);
const awaited=await evaluate({expression:'Promise.resolve(answer)',awaitPromise:true});
a.equal(awaited.result.value,42);
const {result:{objectId}}=await evaluate({expression:'({ x:42, get y(){throw 1} })',objectGroup:'test'});
const read=()=>asyncSession.post('Runtime.getProperties',{objectId,ownProperties:true});
const props=(await read()).result;
a.equal(props[0].value.value,42);
a.equal(props[1].get.type,'function');
await asyncSession.post('Runtime.releaseObjectGroup',{objectGroup:'test'});
await a.rejects(read(),{code:'ERR_INSPECTOR_COMMAND'});
await a.rejects(asyncSession.post('Unknown.command'),{code:'ERR_INSPECTOR_COMMAND'});
a.equal((await evaluate({expression:'throw Error("unhandled")'})).exceptionDetails.text,'Uncaught');
asyncSession.disconnect();
process.stdout.write('inspected');
"#;
    let output = cli(&["--input-type=module", "-e", script], "");
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "inspected");
    let denied = cli(
        &[
            "--permission",
            "-e",
            "new (require('inspector').Session)().connect()",
        ],
        "",
    );
    assert_eq!(denied.status.code(), Some(1));
    assert!(
        stderr(&denied).contains("ERR_ACCESS_DENIED"),
        "{}",
        stderr(&denied)
    );
}

#[cfg(feature = "node")]
#[test]
fn console_overrides_native_errors_and_release_metadata() {
    let output = cli(
        &[
            "--permission",
            "--experimental-webstorage",
            "-e",
            r#"
const a=require('assert/strict');
class Log extends require('console').Console { log(){return this.tag} }
const logger=new Log(process.stdout);logger.tag=42;
const {log}=logger;a.equal(log(),42);
const err=Error('example');a.equal(require('util').format(err),err.stack);
a.equal(process.release.name,'node');
a.equal(process.version,'v'+process.versions.node);
a.ok(process.versions.nanojs);
a.equal(process.release.lts,'Krypton');
a.equal(Object.getOwnPropertyDescriptor(process.release,'lts').writable,false);
a.equal(Object.getOwnPropertyDescriptor(process.release,'name').writable,false);
for(const [fn,code] of [[()=>process.loadEnvFile('/not-allowed'),'ERR_ACCESS_DENIED'],[()=>new Storage(),'ERR_ILLEGAL_CONSTRUCTOR']]) {
    a.throws(fn,e=>e.code===code && String(e)==='Error: '+e.message);
}
"#,
        ],
        "",
    );
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn aggregate_errors_and_assertions_preserve_user_frames() {
    let out = cli(
        &[
            "-e",
            r#"
const a=require('assert/strict');
a.throws(()=>require('node:internal/errors'), {code:'ERR_UNKNOWN_BUILTIN_MODULE'});
Error.stackTraceLimit=1;
function check() { a.strictEqual(42,43) }
try { check() } catch(error) {
    if (!error.stack.includes('at check (')) throw Error(error.stack);
}
const inner=Error('inside');
const outer=Object.assign(Error('outside'),{code:'E_OUTER'});
function combine() { return Object.assign(new AggregateError([outer,inner], outer.message), {code:outer.code}) }
const error=combine();
a.equal(error.code,outer.code);
a.deepEqual(error.errors,[outer,inner]);
throw error;
"#,
        ],
        "",
    );
    assert_eq!(out.status.code(), Some(1));
    let log = stderr(&out);
    assert!(
        log.contains("AggregateError: outside\n    at combine (")
            && log.contains("[errors]: [\n    Error: outside")
            && log.contains("    Error: inside"),
        "{log}"
    );
}

#[cfg(feature = "node")]
#[test]
fn builtin_excerpts_and_late_rejection_origins() {
    let location = cli(
        &[
            "-e",
            "const o={catch(){return new Error().stack}};\nprocess.stdout.write(o.catch())",
        ],
        "",
    );
    assert!(
        stdout(&location).contains(":2:24)"),
        "{}",
        stdout(&location)
    );
    let out = cli(&["-e", "require('assert').strictEqual(1,2)"], "");
    let log = stderr(&out);
    assert!(
        log.starts_with("node:assert:")
            && log.contains("throw new AssertionError(obj);")
            && log.contains("actual: 1"),
        "{log}"
    );
    #[cfg(feature = "async-io")]
    {
        let out=cli(&["--trace-warnings","--unhandled-rejections=warn","-e", "const p=Promise.reject(Error('late'));setImmediate(function attach(){p.catch(()=>{})})"], "");
        let log = stderr(&out);
        assert!(
            out.status.success()
                && log.contains("PromiseRejectionHandledWarning")
                && log.contains("at catch (native)")
                && log.contains("at attach ("),
            "{log}"
        );
    }
}

#[cfg(feature = "node")]
#[test]
fn rejection_warning_uses_reason_stack_without_losing_message() {
    let captured = cli(
        &[
            "--no-warnings",
            "--unhandled-rejections=warn",
            "-e",
            r#"
function rejectLike(){const r={message:'captured'};Error.captureStackTrace(r);Promise.reject(r)}
process.on('warning',w=>{if(w.message.includes('rejectLike'))process.stdout.write(String(w.stack.includes('rejectLike')))});
rejectLike();
"#,
        ],
        "",
    );
    assert_eq!(stdout(&captured), "true", "{}", stderr(&captured));
    let out = cli(
        &[
            "--trace-warnings",
            "--unhandled-rejections=warn",
            "-e",
            r#"
const reason=new Error('rejected');
const messages=[];
process.on('warning',w=>messages.push(w.message.split('\n')[0]));
process.on('exit',()=>process.stdout.write(JSON.stringify(messages)));
Promise.reject(reason);
"#,
        ],
        "",
    );
    assert!(out.status.success(), "{}", stderr(&out));
    let log = stderr(&out);
    assert!(
        log.contains("UnhandledPromiseRejectionWarning: Error: rejected")
            && log.contains(") Error: rejected\n"),
        "{log}"
    );
    assert!(
        stdout(&out).starts_with(r#"["Error: rejected","Unhandled promise rejection."#),
        "{}",
        stdout(&out)
    );
}

#[cfg(feature = "node")]
#[test]
fn async_context_frame_visibility_and_collection() {
    for flag in ["--async-context-frame", "--no-async-context-frame"] {
        let output = cli(
            &[
                "--expose-gc",
                flag,
                "-e",
                r#"
const a = require('assert/strict');
const hooks = require('async_hooks');
const store = new hooks.AsyncLocalStorage();
store.run(123, () => {
    a.equal(store.getStore(),123);
    store.run(456, () => a.equal(store.getStore(),456));
    a.equal(store.getStore(),123);
});
a.equal(store.getStore(),undefined);
const ids = [], destroyed = [];
const hook = hooks.createHook({
    init(id, name) { if (name === 'collect') ids.push(id) },
    destroy(id) { if (ids.includes(id)) destroyed.push(id) },
}).enable();
(() => {
    new hooks.AsyncResource('collect');
    new hooks.AsyncResource('collect',{requireManualDestroy:true});
    new hooks.AsyncResource('collect').emitDestroy();
})();
gc();
Promise.resolve().then(() => {
    hook.disable();
    a.equal(ids.length,3);
    a.deepEqual(destroyed.sort(),[ids[0],ids[2]].sort());
    process.stdout.write('collected');
});
"#,
            ],
            "",
        );
        assert!(output.status.success(), "{}", stderr(&output));
        assert_eq!(stdout(&output), "collected");
    }
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn detached_http_parser_releases_request_context() {
    let output = cli(
        &[
            "--expose-gc",
            "-e",
            r#"
const a = require('assert/strict');
const {HTTPParser,parsers,freeParser} = require('_http_common');
const store = new (require('async_hooks').AsyncLocalStorage)();
let collected = false;
const registry = new FinalizationRegistry(() => { collected = true; });
const token = {};
const p = parsers.alloc();
store.run({}, () => {
    registry.register(store.getStore(), 'request', token);
    p.initialize(HTTPParser.REQUEST,{});
});
let body = '', trailer;
p.onIncoming = (message, keep) => {
    a.ok(store.getStore());
    a.equal(message.method,'POST');
    a.equal(message.url,'/x');
    a.equal(keep,true);
    message.on('data', chunk => { body += chunk });
    message.on('end', () => { trailer = message.trailers['x-t'] });
};
for (const text of ['POST /x HT','TP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\nX-T: yes\r\n\r\n'])
    a.equal(p.execute(Buffer.from(text)),text.length);
a.equal(p.finish(),undefined);
freeParser(p);
const reused = parsers.alloc();
a.equal(reused,p);
a.equal(reused.incoming,null);
a.equal(reused.onIncoming,null);
reused.initialize(HTTPParser.RESPONSE,{});
a.equal(reused.execute(Buffer.from('bad message\r\n\r\n')).code,'HPE_INVALID_CONSTANT');
freeParser(reused);
setImmediate(() => {
    a.equal(body,'abc');
    a.equal(trailer,'yes');
    gc();
    setImmediate(() => {
        a.equal(registry.unregister(token),false);
        a.equal(collected,true);
        process.stdout.write('released');
    });
});
"#,
        ],
        "",
    );
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "released");
}

#[cfg(feature = "node")]
#[test]
fn trace_environment_names_and_stacks() {
    let script = r#"process.env.NJS_TRACE_TEST = 'private-value';
void process.env.NJS_TRACE_TEST;
Object.hasOwn(process.env, 'NJS_TRACE_TEST');
delete process.env.NJS_TRACE_TEST;
Object.keys(process.env);"#;
    let out = cli(&["--trace-env-js-stack", "-e", script], "");
    let log = stderr(&out);
    assert!(out.status.success(), "{log}");
    for op in ["set", "get", "query", "delete"] {
        assert!(
            log.contains(&format!("[--trace-env] {op} \"NJS_TRACE_TEST\"")),
            "{log}"
        );
    }
    assert!(
        log.contains("enumerate environment variables") && log.contains("JavaScript stack trace")
    );
    assert!(!log.contains("private-value"));
    assert!(stderr(&cli(&["-e", script], "")).is_empty());
}

#[cfg(feature = "node")]
#[test]
fn node_startup_flags() {
    let views=cli(&["-e","const b=Buffer.from('abc');b.subarray(1);b.map(x=>x);require('stream')._uint8ArrayToBuffer(b)"],"");
    assert!(
        views.status.success() && stderr(&views).is_empty(),
        "{}",
        stderr(&views)
    );
    let on = cli(
        &[
            "--no-warnings",
            "--warnings",
            "-e",
            "new Buffer(0); Buffer(1)",
        ],
        "",
    );
    assert_eq!(
        stderr(&on).matches("Buffer() is deprecated").count(),
        1,
        "{}",
        stderr(&on)
    );
    let off = cli(&["--warnings", "--no-warnings", "-e", "new Buffer(0)"], "");
    assert!(off.status.success() && stderr(&off).is_empty());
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
    let late = cli(
        &[
            "-p",
            "order.join(',')",
            "--require",
            cjs.to_str().unwrap(),
            "--import",
            esm.to_str().unwrap(),
        ],
        "",
    );
    assert_eq!(stdout(&late).trim(), "require,import", "{}", stderr(&late));
    let source =
        "process.stdout.write(JSON.stringify([order,process.argv.slice(1),process.execArgv]))";
    let path = cjs.to_str().unwrap();
    let mixed = cli(
        &[
            "-e",
            source,
            "--no-warnings",
            "-r",
            path,
            "--",
            "--help",
            "-r",
            "literal",
        ],
        "",
    );
    assert!(mixed.status.success(), "{}", stderr(&mixed));
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&mixed.stdout).unwrap(),
        serde_json::json!([
            ["require"],
            ["--help", "-r", "literal"],
            ["-e", source, "--no-warnings", "-r", path]
        ])
    );
    let literal = cli(
        &[
            "--print=JSON.stringify(process.argv.slice(1))",
            "first",
            "--no-warnings",
            "--",
            "next",
        ],
        "",
    );
    assert_eq!(
        stdout(&literal).trim(),
        r#"["first","--no-warnings","--","next"]"#,
        "{}",
        stderr(&literal)
    );
    let unknown = cli(&["-e", "process.exit(0)", "--unknown-option"], "");
    assert_eq!(unknown.status.code(), Some(9));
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
fn eval_debug_names_and_receiver_types() {
    let out = cli(
        &[
            "-e",
            r#"
const a = require('assert/strict');
const old = Error.prepareStackTrace;
Error.prepareStackTrace = (_, frames) => frames;
class One { location(){ return new Error().stack[0] } }
class Two {}
const site = One.prototype.location.call(new Two());
a.equal(site.getTypeName(), 'Two');
a.equal(site.getFunctionName(), 'location');
const generated = eval("(function fn(){ return new Error().stack[0] })\n//# sourceURL=generated.js");
const frame = generated();
a.equal(frame.getFileName(), 'generated.js');
a.ok(frame.isEval());
Error.prepareStackTrace = old;
"#,
        ],
        "",
    );
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn generated_source_map_lifecycle() {
    let out = cli(
        &[
            "--enable-source-maps",
            "-e",
            r#"
const a = require('assert/strict'), m = require('module');
const data = Buffer.from(JSON.stringify({version:3,sources:['src.ts'],mappings:'AAAA'})).toString('base64');
const source = '//# sourceURL=./virtual/app.js';
const program = 'void 0;\n' + source + '\n//# sourceMappingURL=data:application/json;base64,' + data + '\n`\n//# sourceMappingURL=fake\n`';
eval(program);
a.ok(m.findSourceMap('./virtual/app.js').findEntry(0,0).originalSource.endsWith('/virtual/src.ts'));
eval('void 0;\n' + source);
a.equal(m.findSourceMap('./virtual/app.js'), undefined);
m.setSourceMapsSupport(true, {generatedCode:false});
eval(program);
a.equal(m.findSourceMap('./virtual/app.js'), undefined);
"#,
        ],
        "",
    );
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn source_maps_format_cjs_and_esm_frames() {
    let dir = TempDir::new("mapped-frames");
    let eval = cli(
        &[
            "-e",
            r#"eval("\n  throw Error('eval failure')\n//# sourceURL=live.js")"#,
        ],
        "",
    );
    assert_eq!(eval.status.code(), Some(1));
    assert!(
        stderr(&eval).starts_with("live.js:2\n  throw Error('eval failure')\n  ^"),
        "{}",
        stderr(&eval)
    );
    dir.write(
        "original.map",
        r#"{"version":3,"sources":["input.ts"],"mappings":"AAIE"}"#,
    );
    dir.write("origin.map", r#"{"version":3,"sources":["origin.ts"],"sourcesContent":["\tthrow Error('bad')"],"mappings":"AAAC"}"#);
    dir.write(
        "lower.cjs",
        "throw Error('bad');\n//# sourceMappingURL=origin.map",
    );
    let main = dir.write("caller.cjs", "require('./lower.cjs')");
    let out = cli(&["--enable-source-maps", main.to_str().unwrap()], "");
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(
        stderr(&out).matches("Error: bad").count(),
        1,
        "{}",
        stderr(&out)
    );
    assert!(
        stderr(&out).contains("origin.ts:1\n\tthrow Error('bad')\n\t^"),
        "{}",
        stderr(&out)
    );
    dir.write(
        "lower.cjs",
        "throw Error('fallback');\n//# sourceMappingURL=original.map",
    );
    let fallback = cli(&["--enable-source-maps", main.to_str().unwrap()], "");
    assert_eq!(fallback.status.code(), Some(1));
    assert!(
        stderr(&fallback).contains("lower.cjs:1\nthrow Error('fallback');\n^"),
        "{}",
        stderr(&fallback)
    );
    let async_entry = dir.write(
        "async.mjs",
        r#"async function boom(){await 0; throw Error('failed')}
async function parent(){await Promise.all([0,boom()])}
try {await parent()} catch (e) {process.stdout.write(format(e))}
import {format} from 'node:util';
//# sourceMappingURL=async.map"#,
    );
    dir.write(
        "async.map",
        r#"{"version":3,"sources":["async.ts"],"mappings":"AAAA;AACE;AACA"}"#,
    );
    let mapped = cli(&["--enable-source-maps", async_entry.to_str().unwrap()], "");
    assert!(mapped.status.success(), "{}", stderr(&mapped));
    let stack = stdout(&mapped);
    assert!(
        stack.contains("async Promise.all (index 1)") && stack.contains("async.ts:2:3"),
        "{stack}"
    );
    for name in ["entry.cjs", "entry.mjs"] {
        let entry = dir.write(
            name,
            "process.stdout.write(new Error('mapped').stack);\n//# sourceMappingURL=original.map",
        );
        let out = cli(&["--enable-source-maps", entry.to_str().unwrap()], "");
        assert!(out.status.success(), "{}", stderr(&out));
        assert!(stdout(&out).contains("input.ts:5:3"), "{}", stdout(&out));
    }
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
assert.equal(Error.prepareStackTrace(new Error('manual'),['frame']),'Error: manual\n    at frame');
assert.equal(require('./app.cjs'),42);
const map = findSourceMap(require.resolve('./app.cjs'));
assert(map.findEntry(0,0).originalSource.endsWith('/src.ts'));
assert.equal(map.lineLengths.length, 2);
const {SourceMap}=require('module');
const names = new SourceMap({version:3,sources:['in.js'],names:['first'],mappings:'AAAAA,CAAC,CAACA'});
assert.equal(names.findEntry(0,1).name,undefined);
assert.equal(names.findEntry(0,2).name,'first');
for(const [encoded,column] of [['B',-2147483648],['+/////D',2147483647],['//////D',-2147483647]]){
 const m=new SourceMap({sources:['src.ts'],mappings:'AAA'+encoded});assert.equal(m.findEntry(0,0).originalColumn,column);
}
let count=0;const previous=Error.prepareStackTrace;Error.prepareStackTrace=()=>{count++};
try{(function inner(){throw Error('original')})();}catch(error){void error.stack;}finally{Error.prepareStackTrace=previous;}
assert.equal(count,1);
process.setSourceMapsEnabled(false);
assert.equal(getSourceMapsSupport().enabled,false);
assert(require('node:util').isPartialDeepStrictEqual({ x:1, y:2 }, { x:1 }));
"#,
    );
    let output = cli(&["--enable-source-maps", entry.to_str().unwrap()], "");
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_file_iterators() {
    let result = cli(
        &["--experimental-stream-iter", "--format", "esm", "-"],
        r#"
import assert from 'node:assert/strict';
import {text,textSync} from 'node:stream/iter';
const {open,mkdtemp,rm}=await import('node:fs/promises');
const dir=await mkdtemp((await import('node:os')).tmpdir()+'/file-iter-');
try {
const fh=await open(dir+'/data','w+');
const output=fh.writer({limit:4});
await output.write('abcd');
await assert.rejects(output.write('e'),{code:'ERR_OUT_OF_RANGE'});
assert.equal(await output.end(),4);
assert.equal(await text(fh.pull({start:1,limit:2})),'bc');
assert.equal(textSync(fh.pullSync({start:2,autoClose:true})),'cd');
assert.equal(fh.fd,-1);
}finally{await rm(dir,{recursive:true,force:true})}
"#,
    );
    assert!(result.status.success(), "{}", stderr(&result));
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
const {push}=await import('stream/iter');
const {readable,writer}=push();
const reading=text(readable);
await writer.write('hello');
await writer.end();
assert.equal(await reading,'hello');
const { compressGzip, decompressGzip } = await import('node:zlib/iter');
const {pull}=await import('node:stream/iter');
assert.equal(await text(pull(['a','b'],compressGzip(),decompressGzip())),'ab');
const {zstdCompressSync}=await import('node:zlib');
const {decompressZstd}=await import('node:zlib/iter');
const frame=zstdCompressSync('ok');
assert.equal(await text(pull([frame,frame.subarray(0,2),frame.subarray(2),'junk',frame],decompressZstd())),'okok');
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
    let completion = cli(&["--completion-bash"], "");
    assert!(completion.status.success());
    assert!(
        stdout(&completion).contains("--entry-path")
            && stdout(&completion).contains("_node_complete node node_g nanojs")
    );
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
        &["-pe", "6*7"][..],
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

#[cfg(feature = "node")]
#[test]
fn node_options_are_validated_before_merging_with_the_cli() {
    let run = |options: &str, args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_nanojs"))
            .env("NODE_OPTIONS", options)
            .args(args)
            .output()
            .unwrap()
    };
    let out = run(r#"--title="two words""#, &["-p", "process.title"]);
    assert_eq!(stdout(&out).trim(), "two words", "{}", stderr(&out));
    let out = run(
        "--title first",
        &["run", "--title", "second", "-pe", "process.title"],
    );
    assert_eq!(stdout(&out).trim(), "second", "{}", stderr(&out));
    let out = run("--stack-trace-limit=17", &["-p", "Error.stackTraceLimit"]);
    assert_eq!(stdout(&out).trim(), "17", "{}", stderr(&out));
    for value in [
        "--title",
        "--title=\"oops",
        "--unknown",
        "--trace-exit=yes",
        "--eval 42",
    ] {
        let out = run(value, &["-p", "42"]);
        assert_eq!(out.status.code(), Some(9), "{value}");
        assert!(stderr(&out).contains("NODE_OPTIONS"));
    }
    for flag in [
        "--experimental-test-coverage",
        "--test-coverage-exclude=x",
        "--experimental-wasi-unstable-preview1",
        "--expose-internals",
    ] {
        let out = run("", &[flag, "-p", "42"]);
        assert!(!out.status.success(), "{flag}");
    }
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn terminal_preview_is_side_effect_free() {
    run_node_fixture(
        "terminal preview",
        r#"
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import repl from 'node:repl';
const input=new PassThrough(),output=new PassThrough();
let seen=0,log='';
output.on('data',data=>log+=data);
const r=repl.start({input,output,terminal:true,prompt:'',useColors:false});
Object.defineProperty(r.context,'danger',{get(){seen++;}});
r.context.obj=new Proxy({},{get(){seen++},getOwnPropertyDescriptor(){seen++}});
r.context.invoke=()=>{seen++};
for(const line of ['danger','invoke()','obj.x']){
 input.emit('data',line);
 r.clearLine();
}
assert.equal(seen,0);
input.emit('data',"'hello' + ' world'");
assert(log.includes("// 'hello world'"));
r.close();
"#,
    );
}

#[cfg(feature = "node")]
#[test]
fn empty_script_argument_reads_stdin() {
    let output = cli(
        &["", "arg"],
        "console.log(JSON.stringify(process.argv.slice(1)))",
    );
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output).trim(), r#"["","arg"]"#);
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn repl_completes_only_live_lexical_bindings() {
    run_node_fixture(
        "repl lexical bindings",
        r#"
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import repl from 'node:repl';
const create=()=>repl.start({input:new PassThrough(),output:new PassThrough(),terminal:true,prompt:''});
const a=create(),b=create();
function evaluate(code) {
    return new Promise((resolve,reject)=>a.eval(code,a.context,'entry',(e,v)=>e?reject(e):resolve(v)));
}
function complete(r,word) {
    return new Promise((resolve,reject)=>r.complete(word,(e,[names])=>e?reject(e):resolve(names)));
}
await evaluate("const {visibleName}={visibleName:1}; { let visibleLocal; } /* let visibleComment */");
await evaluate("class visibleClass {}");
await assert.rejects(evaluate("let visibleBroken = (()=>{throw new Error('stop')})();"));
assert.deepEqual(await complete(a,'visible'),['visibleClass','visibleName']);
assert.deepEqual(await complete(b,'visible'),[]);
await evaluate("const guarded = {get hidden(){throw new Error('getter')}}");
assert.deepEqual(await complete(a,'guarded.hid'),['guarded.hidden']);
a.close();b.close();
"#,
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn repl_preview_tracks_the_typed_prefix_without_evaluating_calls() {
    run_node_fixture(
        "repl hints",
        r#"
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import repl from 'node:repl';
const input=new PassThrough(), output=new PassThrough();
let text='', calls=0;
output.on('data', bytes=>{text+=bytes});
const r=repl.start({input,output,terminal:true,prompt:'',useColors:true});
r.context.zebraOne=function zebraOne(){calls++};
r.context.zebraTwo=function zebraTwo(){calls++};
function type(key){ text=''; input.emit('data',key); return text }
assert.match(type('zeb'),/\x1b\[90mra/);
assert.equal(r.line,'zeb');
assert.equal(r.cursor,3);
assert(!type('r').includes('ReferenceError'));
assert.match(type('aO'),/\[Function: zebraOne\]/);
assert.equal(r.line,'zebraO');
assert.match(type('ne()'),/\x1b\[0K/);
assert.equal(calls,0);
r.clearLine();
r.context.values = { outstanding: 27 };
assert.match(type('values.outst'), /anding/);
assert.equal(r.line, 'values.outst');
type('\r');
assert.equal(r.last, 27);
assert(!type('unknownVariable').includes('ReferenceError'));
r.clearLine();
assert.match(type('1n + 2'),/TypeError/);
assert.match(type('n'),/3n/);
r.clearLine();
assert.match(type(" { answer: 21 }['answer'] + 1"),/22/);
r.close();
"#,
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn repl_non_callable_preview_is_one_line() {
    run_node_fixture(
        "repl call preview",
        r#"
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import repl from 'node:repl';
const input=new PassThrough(),output=new PassThrough();
let log='',seen=0;
output.on('data',data=>{log+=data});
const r=repl.start({input,output,terminal:true,prompt:'',useColors:false});
Object.defineProperty(r.context,'dangerous',{get(){seen++;return 1}});
r.context.trap=new Proxy({}, {get(){seen++},getPrototypeOf(){seen++}});
for(const s of ['"ab\\ncd"()',"'ab\\rcd'()",'"ab\\vcd"()','(42)()','false()']) {
 log='';
 input.emit('data',s);
 const parts=log.split('\n');
 assert.equal(parts.length,2);
 assert.match(parts[1],/TypeError/);
 assert(!/cd|[\r\v]/.test(parts[1]));
 r.clearLine();
}
for(const s of ['dangerous()', 'trap()', 'trap.value()', 'dangerous(1)', 'dangerous.foo', 'trap.pr']){
 log='';
 input.emit('data',s);
 assert(!log.includes('TypeError'));
 r.clearLine();
}
assert.equal(seen,0);
r.close();
"#,
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn repl_distinguishes_expression_and_statement_blocks_before_running() {
    run_node_fixture(
        "repl blocks",
        r#"
import assert from 'node:assert/strict';
import repl from 'node:repl';
import {PassThrough} from 'node:stream';
const r=repl.start({input:new PassThrough(),output:new PassThrough(),terminal:true});
const evaluate=code=>new Promise((resolve,reject)=>r.eval(code,r.context,'line',(error,value)=>error==null?resolve(value):reject(error)));
assert.equal((await evaluate('{answer: 42}')).answer,42);
assert.equal(await evaluate('{} // trailing comment'),undefined);
assert.equal(await evaluate('{let n=2; n+1}'),3);
assert.equal(repl.isValidSyntax('{throw 1}'),true);
r.context.calls=0;
await assert.rejects(evaluate('{key:(()=>{ calls++; throw new SyntaxError("body") })()}'));
assert.equal(r.context.calls,1);
r.close();
"#,
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn repl_compile_preserves_stack_accessors() {
    run_node_fixture(
        "repl stack hooks",
        r#"
import repl from 'node:repl';
import { PassThrough } from 'node:stream';
const server = repl.start({input:new PassThrough(),output:new PassThrough(),terminal:false});
let touched=false;
Object.defineProperty(Error,'prepareStackTrace',{
    get(){ touched=true; }, set(){ touched=true; }
});
const answer = await new Promise((resolve,reject) =>
    server.eval('40 + 2',server.context,'line',(err,value)=>err ? reject(err) : resolve(value)));
server.close();
if (answer !== 42 || touched) throw Error('unexpected stack hook access');
"#,
    );
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn package_script_heredoc() {
    let dir = TempDir::new("script-heredoc");
    dir.write(
        "package.json",
        r#"{"scripts":{"go":"cat <<EOF\nliteral\nEOF"}}"#,
    );
    let out = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .current_dir(dir.path())
        .args(["--run", "go"])
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out), "literal\n");
}
#[cfg(all(feature = "node", feature = "async-io", windows))]
#[test]
fn package_script_literal_bang() {
    let dir = TempDir::new("script-bang");
    dir.write(
        "package.json",
        r#"{"scripts":{"go":"\"%NJS_EXE%\" probe.cjs !bang!"}}"#,
    );
    dir.write("probe.cjs",r#"console.log(JSON.stringify([process.argv.slice(2),Object.keys(process.env).filter(k=>k.startsWith("NODE_RUN_ARG"))]))"#);
    let out = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .env("NJS_EXE", env!("CARGO_BIN_EXE_nanojs"))
        .env("bang", "changed")
        .current_dir(dir.path())
        .args([
            "--run",
            "go",
            "--",
            "a!",
            "%PATH%",
            "a\" & b",
            "space here",
            "tail\\",
        ])
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(
        stdout(&out).trim(),
        r#"[["!bang!","a!","%PATH%","a\" & b","space here","tail\\"],[]]"#
    );
}
