use super::common::*;

#[cfg(feature = "node")]
#[test]
fn url_record_keys_and_legacy_paths() {
    let dir = TempDir::new("url-record");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import {URL,URLSearchParams,parse,resolve,pathToFileURL} from 'node:url';
import {inspect} from 'node:util';
const params=new URLSearchParams({'\ufffd':'a','\ud800':'b'});
assert.deepEqual([...params],[['\ufffd','b']]);
assert.deepEqual(Object.keys(params),[]);
assert.equal(params.entries,params[Symbol.iterator]);
assert.equal(inspect(new URLSearchParams('a=1')),"URLSearchParams { 'a' => '1' }");
assert.equal(inspect({url:new URL('https://example.org/')},{depth:0}),'{ url: URL {} }');
assert.equal(inspect({params},{depth:0}),'{ params: [Object] }');
assert.equal(new URL('https://host/\ud800').pathname,'/%EF%BF%BD');
assert.equal(Object.getPrototypeOf(parse('/x',true).query),null);
assert.equal(parse('x://0.0,1.1/').hostname,'0.0,1.1');
assert.equal(parse('http://host:80/?').search,'?');
assert.equal(resolve('a/b','../../../x'),'../../x');
assert.equal(pathToFileURL('/x#%', {windows:false}).href,'file:///x%23%25');
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_url() {
    run_node_fixture("node-url", include_str!("../fixtures/node-url.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn url_pattern_dictionary_and_options() {
    let dir = TempDir::new("url-pattern");
    let entry=dir.write("entry.cjs",r#"
const a=require('node:assert/strict');
const {URLPattern,fileURLToPathBuffer}=require('node:url');
a.deepEqual([...fileURLToPathBuffer('file:///x%ff%20y',{windows:false})],[47,120,255,32,121]);
const visited=[];
const init=new Proxy({pathname:'/A/:id'},{get(obj,key){visited.push(key);return obj[key]}});
const p=new URLPattern(init,{ignoreCase:true});
a.deepEqual(visited,['baseURL','hash','hostname','password','pathname','port','protocol','search','username']);
a.equal(p.exec('/a/17','https://example.org').pathname.groups.id,'17');
a.throws(()=>p.exec.call({},'https://example.org'),/Illegal invocation/);
a.throws(()=>p.test(null,null),{code:'ERR_OPERATION_FAILED'});
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn inspect_proxy_without_invoking_traps() {
    let dir = TempDir::new("proxy-inspection");
    let entry = dir.write(
        "case.cjs",
        r#"
const a=require('assert/strict'),{inspect,types}=require('util');
const obj=new Proxy({x:1},{get(){throw Error('read')},ownKeys(){throw Error('keys')}});
a.equal(inspect(obj),'{ x: 1 }');a.match(inspect(obj,{showProxy:true}),/^Proxy \[ /);
const promise=Promise.resolve();a.equal(types.isPromise(new Proxy(promise,{})),false);
a.notDeepStrictEqual(promise,Promise.resolve());
const r=Proxy.revocable({},{});r.revoke();a.equal(inspect(r.proxy),'<Revoked Proxy>');
a.equal(Error.prepareStackTrace(new Error('x'),['frame']),'Error: x\n    at frame');
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_util() {
    run_node_fixture("node-util", include_str!("../fixtures/node-util.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_listener_identity_and_cleanup() {
    let dir = TempDir::new("listeners");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import EventEmitter, {once, addAbortListener} from 'node:events';
import {getCallSites} from 'node:util';
import {features} from 'nanojs:runtime-info';
const emitter = new EventEmitter();
let calls=0;
function received(){calls++;}
emitter.once('__proto__',received);
const wrapper=emitter.rawListeners('__proto__')[0];
assert.equal(emitter.listenerCount('__proto__',received),1);
assert.equal(wrapper.listener,received);
wrapper();wrapper();
assert.equal(calls,1);
assert.deepEqual(emitter.eventNames(),[]);
const prepare=Error.prepareStackTrace;
try {
    Error.prepareStackTrace=()=>{throw Error('custom stack');};
    if(features().includes('debug')) {
        const [site]=getCallSites(1);
        if(!site.scriptName.endsWith('entry.mjs'))throw Error('wrong caller');
    } else {
        assert.throws(()=>getCallSites(1),{code:'ERR_METHOD_NOT_IMPLEMENTED'});
    }
} finally { Error.prepareStackTrace=prepare; }
if(typeof AbortController==='function') {
    const controller=new AbortController();
    controller.signal.addEventListener('abort',e=>e.stopImmediatePropagation());
    addAbortListener(controller.signal,received);
    const result=once(emitter,'never',{signal:controller.signal});
    controller.abort('done');
    await assert.rejects(result,{code:'ABORT_ERR',cause:'done'});
    assert.equal(calls,2);
    assert.deepEqual(emitter.eventNames(),[]);
}
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn unhandled_events_keep_origin_separate_from_caught_errors() {
    let dir = TempDir::new("error-origin");
    let entry = dir.write(
        "main.cjs",
        r#"
const EventEmitter = require('node:events');
class Foo extends EventEmitter {}
const emitter = new Foo();
const original = new Error('original');
Object.defineProperty(original, 'stack', {get() { throw new Error('getter'); }});
try { emitter.emit('error', original); } catch (error) {
    if (error !== original) throw error;
    process.stdout.write('caught');
}
Error.stackTraceLimit = 1;
function make() { return new Error('separate'); }
function fail(error) { emitter.emit('error', error); }
fail(make());
"#,
    );
    let output = run(&entry);
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(stdout(&output), "caught");
    let log = stderr(&output);
    let (created, emitted) = log
        .split_once("Emitted 'error' event on Foo instance at:")
        .expect(&log);
    assert!(
        created.contains("at make (") && emitted.contains("at fail ("),
        "{log}"
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_events() {
    run_node_fixture("node-events", include_str!("../fixtures/node-events.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn sqlite_callback_guards_and_views() {
    let dir = TempDir::new("sqlite-guards");
    let entry=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';import {DatabaseSync,constants} from 'node:sqlite';
const db=new DatabaseSync(':memory:',{limits:{column:5}});assert.equal(db.limits.column,5);
const view=new DataView(new Uint8Array([7,8,9]).buffer,1,1);assert.deepEqual(db.prepare('select ? v').get(view).v,new Uint8Array([8]));
let blocked=false;db.setAuthorizer(()=>{assert.throws(()=>db.function('x',()=>0),{code:'ERR_INVALID_STATE'});blocked=true;return constants.SQLITE_OK;});db.exec('select 1');assert(blocked);db.setAuthorizer(null);
db.function('nested',()=>{assert.throws(()=>stmt.close(),{code:'ERR_INVALID_STATE'});return db.prepare('select 42 v').get().v;});const stmt=db.prepare('select nested() v');assert.equal(stmt.get().v,42);db.close();
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn sqlite_session_lifetime_and_conflicts() {
    run_node_fixture(
        "sqlite-session",
        r#"
import assert from 'node:assert/strict';
import {DatabaseSync,constants} from 'node:sqlite';
const db=new DatabaseSync(':memory:');
assert.throws(()=>db.createSession({table:1}),{code:'ERR_INVALID_ARG_TYPE'});
assert.throws(()=>db.applyChangeset(null),{code:'ERR_INVALID_ARG_TYPE'});
db.exec('create table t(id integer primary key)');
const session=db.createSession();
db.exec('insert into t values(1)');
db.setAuthorizer(()=>{session.close();return constants.SQLITE_OK;});
assert.throws(()=>session.changeset(),{code:'ERR_INVALID_STATE',message:'session is currently in use'});
db.setAuthorizer(null);
const changes=session.changeset();
assert.throws(()=>db.applyChangeset(changes,{onConflict:()=>-1}),{code:'ERR_SQLITE_ERROR',errcode:21});
assert.equal(db.applyChangeset(changes,{onConflict:()=>constants.SQLITE_CHANGESET_OMIT}),true);
db.close();
db.open();
assert.throws(()=>session.close(),{code:'ERR_INVALID_STATE'});
session[Symbol.dispose]();
db.close();
"#,
    );
}

#[cfg(feature = "node")]
#[test]
fn sqlite_query_diagnostics() {
    run_node_fixture(
        "sqlite-profile",
        r#"
import {DatabaseSync,constants} from 'node:sqlite';
import {channel} from 'node:diagnostics_channel';
import assert from 'node:assert/strict';
const db=new DatabaseSync(':memory:');
const events=[];
const ch=channel('sqlite.db.query');
const record=event=>events.push(event);
ch.subscribe(record);
db.exec('create table t(x);insert into t values (0)');
const stmt=db.prepare('insert into t values (?)');
stmt.run(4);
ch.unsubscribe(record);
assert.equal(events.length,3);
assert.equal(events[2].database,db);
assert.equal(events[2].sql,'insert into t values (4.0)');
assert(events[2].duration>=0);
assert.throws(()=>stmt.setAllowUnknownNamedParameters(),{code:'ERR_INVALID_ARG_TYPE', message:/"enabled"/});
ch.subscribe(record);
const observed=db.prepare('select * from t').iterate();
observed.next();
assert.equal(events.length,3);
observed.return();
assert.equal(events.length,4);
ch.unsubscribe(record);
const iter=db.prepare('select * from t').iterate();
let checked=false;
db.setAuthorizer(()=>{
    if (!checked) {
        checked=true;
        stmt.close();
        assert.throws(()=>iter.return(),{code:'ERR_INVALID_STATE'});
    }
    return constants.SQLITE_OK;
});
db.exec('select 42');
assert(checked);
iter.return();
assert.equal(events.length,4);
const original=Error('udf failure');
db.setAuthorizer(null);
db.function('fail',()=>{throw original});
ch.subscribe(record);
assert.throws(()=>db.prepare('select fail()').get(),err=>err===original);
ch.unsubscribe(record);
db.close();

for (const operation of ['exec', 'run', 'get', 'all', 'iterate']) {
    const connection=new DatabaseSync(':memory:');
    const query=connection.prepare('select 1 as n');
    const nested=connection.prepare('select 2 as n');
    const sql=[];
    function reenter(event) {
        sql.push(event.sql);
        if (sql.length !== 1) return;
        nested.get();
        query.all();
        connection.exec('select 3');
        connection.close();
    }
    ch.subscribe(reenter);
    if (operation === 'exec') connection.exec(query.sourceSQL);
    else if (operation === 'iterate') query.iterate().toArray();
    else query[operation]();
    ch.unsubscribe(reenter);
    assert.deepEqual(sql,['select 1 as n','select 2 as n','select 1 as n','select 3']);
    assert.equal(connection.isOpen,false);
}
"#,
    );
}

#[cfg(feature = "node")]
#[test]
fn sqlite_iterator_ownership_and_bindings() {
    let dir = TempDir::new("sqlite-iteration");
    let entry = dir.write(
        "iteration.mjs",
        r#"
import assert from 'node:assert/strict';
import {DatabaseSync,StatementSync,constants} from 'node:sqlite';
assert.throws(()=>new StatementSync(),{code:'ERR_ILLEGAL_CONSTRUCTOR'});
const db = new DatabaseSync(':memory:');
const stmt=db.prepare('select ? as n');
const first=stmt.iterate(3);
assert(first instanceof Iterator);
assert.equal(stmt.expandedSQL,'select 3.0 as n');
assert.deepEqual(first.toArray().map(row=>row.n),[3]);
const old=stmt.iterate(2);
stmt.run(3);
assert.throws(()=>old.next(),{code:'ERR_INVALID_STATE'});
assert.throws(()=>stmt.get(1,2),{errcode:25,errstr:'column index out of range'});
stmt.close();
assert.throws(()=>stmt.expandedSQL,{code:'ERR_INVALID_STATE'});
assert.throws(()=>stmt.close(),{code:'ERR_INVALID_STATE'});
stmt[Symbol.dispose]();
assert.throws(()=>db.createTagStore(2**31),{code:'ERR_OUT_OF_RANGE'});
const sql=db.createTagStore();
sql.run`create table t(x)`;
const stale=sql.iterate`insert into t values (${1}) returning x`;
sql.run`insert into t values (${2}) returning x`;
assert.throws(()=>stale.next(),{code:'ERR_INVALID_STATE'});
assert.throws(()=>sql.run`insert into t values (?) returning x`,{code:'ERR_INVALID_ARG_VALUE'});
assert.equal(sql.get`select count(*) as n from t`.n,1);
db.exec('create unique index unique_x on t(x)');
const insert=db.prepare('insert into t values (?) returning x');
const failed=insert.iterate(2);
assert.throws(()=>failed.next(),{code:'ERR_SQLITE_ERROR'});
assert.deepEqual(failed.next(),{__proto__:null,done:true,value:null});
assert.deepEqual(insert.iterate(3).toArray().map(row=>row.x),[3]);
db.function('probe', value => {
    for (const method of ['run','get','all','iterate'])
        assert.throws(()=>reading[method](),{code:'ERR_INVALID_STATE'});
    return value;
});
const reading=db.prepare('select probe(x) as x from t order by x');
assert.deepEqual(reading.iterate().toArray().map(row=>row.x),[2,3]);
let authorized=false;
db.setAuthorizer(()=>{authorized=true;return constants.SQLITE_OK});
gc();
db.exec('select 1');
assert(authorized);
function cycle() {
    const store=new DatabaseSync(':memory:').createTagStore();
    store.db.setAuthorizer(()=>store.db.isOpen ? constants.SQLITE_OK : constants.SQLITE_DENY);
    return new WeakRef(store);
}
const ref=cycle();
await new Promise(resolve=>process.nextTick(resolve));
gc();
assert.equal(ref.deref(),undefined);
"#,
    );
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--expose-gc")
        .arg(entry)
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn sqlite_backup_validation_and_flags() {
    let dir = TempDir::new("backup-options");
    let entry = dir.write("backup.mjs", r#"
import assert from 'node:assert/strict';
import {backup,DatabaseSync} from 'node:sqlite';
assert.deepEqual(process.execArgv.filter(arg=>arg.endsWith('experimental-sqlite')),['--experimental-sqlite']);
const db=new DatabaseSync(':memory:');
assert.throws(()=>backup(),{code:'ERR_INVALID_ARG_TYPE',message:'The "sourceDb" argument must be an object.'});
assert.throws(()=>backup({},123),{code:'ERR_INVALID_ARG_TYPE',message:/"sourceDb"/});
assert.throws(()=>backup(db,Buffer.from([0])),{code:'ERR_INVALID_ARG_TYPE'});
assert.throws(()=>backup(db,':memory:',{rate:0}),{code:'ERR_OUT_OF_RANGE'});
assert.throws(()=>backup(db,':memory:',{rate:1.5}),{code:'ERR_INVALID_ARG_TYPE'});
db.exec('create table t(x)');
let calls=0;
await backup(db,':memory:',{progress(){calls++}});
assert.equal(calls,0);
const failed=backup(db,':memory:',{source:'unknown'});
await assert.rejects(failed,{code:'ERR_SQLITE_ERROR'});
await assert.rejects(backup(db,new URL('./missing/file.db',import.meta.url)),{code:'ERR_SQLITE_ERROR',message:'unable to open database file'});
db.close();
assert.throws(()=>backup(db,':memory:'),{code:'ERR_INVALID_STATE'});
"#);
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args(["--no-experimental-sqlite", "--experimental-sqlite"])
        .arg(entry)
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_sqlite() {
    run_node_fixture("node-sqlite", include_str!("../fixtures/node-sqlite.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn unicode_assertion_columns_and_proxy_rendering() {
    let dir = TempDir::new("unicode-assert");
    let file=dir.write("entry.cjs",r#"const ässört=require('assert');ässört(true);try{ässört.ok('')}catch(e){process.stdout.write(e.message)}
require('util').inspect.defaultOptions={showProxy:true};
ässört.throws(()=>ässört.deepStrictEqual(new Proxy([1],{}),[1,2]),e=>e.message.includes('-   2')&&!e.message.includes('Proxy'));
"#);
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
    assert!(stdout(&out).contains("ässört.ok('')"), "{}", stdout(&out));
}

#[cfg(feature = "node")]
#[test]
fn assertion_options_subsets_and_exceptions() {
    let dir = TempDir::new("assert-prototype");
    let entry=dir.write("assert.cjs",r#"const a=require('assert');Object.prototype.get=()=>{throw Error('unexpected get')};try{a.throws(()=>a.fail(''),{code:'ERR_ASSERTION'})}finally{delete Object.prototype.get}"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
    let dir = TempDir::new("assertion-options");
    let entry=dir.write("check.mjs",r#"
import assert, { Assert } from 'node:assert';
const full = new Assert({diff:'full',skipPrototype:true});
class Left { x=1; }
class Right { x=1; }
full.deepStrictEqual({value:new Left()}, {value:new Right()});
const {deepStrictEqual}=full;
assert.throws(()=>deepStrictEqual(new Left(),new Right()),{diff:'simple'});
assert.throws(()=>full.strictEqual(1,2), {diff:'full', message:'Expected values to be strictly equal:\n\n1 !== 2\n'});
const large=new Array(150_000_000), small=new Array(100_000_000);
large[120_000_000]=4; small[900]=4;
assert.partialDeepStrictEqual(large,small);
assert.throws(()=>assert.partialDeepStrictEqual({}, {a:undefined}), {code:'ERR_ASSERTION'});
const cause = new TypeError('bad');
assert.throws(()=>assert.ifError(cause), {actual:cause,expected:null,operator:'ifError',message:'ifError got unwanted exception: bad'});
await assert.rejects(assert.rejects(()=>{throw cause;}), err=>err===cause);
await assert.rejects(assert.rejects(()=>1),{code:'ERR_INVALID_RETURN_VALUE'});
await assert.rejects(assert.rejects({then(){}}),{code:'ERR_INVALID_ARG_TYPE'});
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_assert() {
    run_node_fixture("node-assert", include_str!("../fixtures/node-assert.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_querystring() {
    run_node_fixture(
        "node-querystring",
        include_str!("../fixtures/node-querystring.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn performance_histograms_and_entry_details() {
    let dir = TempDir::new("perf-snapshots");
    let entry=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
import {performance as perf,createHistogram,timerify,importHistogram} from 'node:perf_hooks';
assert.equal(performance,perf);
const detail={nested:[5]};const mark=perf.mark('m',{detail,startTime:5});detail.nested.push(9);
assert.deepEqual(mark.detail,{nested:[5]});assert.equal(perf.measure('end',{duration:10,end:'m'}).startTime,-5);
const h=createHistogram({highest:1000});h.record(3);const s=h.snapshot();h.record(4);h.record(7);
const {inspect}=await import('node:util');assert.equal(inspect(s,{depth:-1}),'[Histogram]');
assert.equal(inspect([{[inspect.custom](d){return d+'\nx'}}]),'[\n  1\n  x\n]');
assert.equal(s.ksTest(s.snapshot()),0);assert(Math.abs(h.ksTest(s)-2/3)<1e-12);assert.equal(h.diff(s).count,2);assert.equal(s.count,1);assert.equal(importHistogram(h.export()).max,7);
const result=await h.qrde({bins:2,dequantize:'none'});assert(Math.abs(result.quantiles[1]-122/27)<1e-12);
h.reset();assert.throws(()=>h.diff(s),{code:'ERR_INVALID_STATE'});
const histogram=createHistogram();class Item{};assert(new (timerify(Item,{histogram}))() instanceof Item);
await timerify(async()=>42,{histogram})();assert.equal(histogram.count,2);
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_perf_hooks() {
    run_node_fixture(
        "node-perf-hooks",
        include_str!("../fixtures/node-perf-hooks.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_console() {
    run_node_fixture("node-console", include_str!("../fixtures/node-console.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_constants() {
    run_node_fixture(
        "node-constants",
        include_str!("../fixtures/node-constants.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_diagnostics_channel() {
    run_node_fixture(
        "node-diagnostics-channel",
        include_str!("../fixtures/node-diagnostics-channel.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_crypto() {
    run_node_fixture("node-crypto", include_str!("../fixtures/node-crypto.mjs"));
}

#[test]
fn std_heap_native_primitive() {
    run_node_fixture("std-heap", include_str!("../fixtures/std-heap.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn snapshot_paths_options_and_gc() {
    let dir = TempDir::new("snapshot-options");
    let entry = dir.write(
        "snapshot.cjs",
        r#"
const v8 = require('v8'), a = require('assert/strict');
a.equal(v8.getCppHeapStatistics().detail_level, 'detailed');
a.equal(v8.getCppHeapStatistics('brief').detail_level, 'brief');
a.throws(() => v8.getCppHeapStatistics('other'), {code:'ERR_INVALID_ARG_VALUE'});
a.throws(() => v8.writeHeapSnapshot(0), {code:'ERR_INVALID_ARG_TYPE', message:/"path"/});
a.throws(() => v8.getHeapSnapshot([]), {code:'ERR_INVALID_ARG_TYPE'});
a.throws(() => v8.writeHeapSnapshot('unused', {exposeInternals:1}), {code:'ERR_INVALID_ARG_TYPE'});
a.equal(gc(), undefined);
gc({execution:'async'}).then(() => process.stdout.write('collected'));
"#,
    );
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--expose-gc")
        .arg(entry)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out), "collected");
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_v8() {
    run_node_fixture("node-v8", include_str!("../fixtures/node-v8.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn stream_pipeline_and_once_only_completion() {
    let dir = TempDir::new("stream-pipeline");
    let entry=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import {pipeline} from 'node:stream/promises';
const values=[];
const sink=new Writable({objectMode:true,write(value,encoding,done){values.push(value);done();}});
await pipeline(Readable.from([1,2,3]),async function* double(input){for await(const n of input)yield n*2;},sink);
assert.deepEqual(values,[2,4,6]);
assert.equal(sink.writableFinished,true);
assert.equal(sink.destroyed,true);
const {blob}=await import('node:stream/consumers');
assert.equal(await (await blob([42, null, {}])).text(), '42null[object Object]');
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn web_stream_abort_byob_and_transform_errors() {
    let dir = TempDir::new("web-streams");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import {ReadableStream, CompressionStream} from 'node:stream/web';
import {finished} from 'node:stream/promises';
import {addAbortSignal} from 'node:stream';
import {transferableAbortController} from 'node:util';
const ac=transferableAbortController();
const stream=addAbortSignal(ac.signal,new ReadableStream());
const done=finished(stream);
ac.abort();
await assert.rejects(done,{name:'AbortError'});
const bytes=new ReadableStream({type:'bytes',pull(c){c.enqueue(Uint8Array.of(7));}});
const reader=bytes.getReader({mode:'byob'});
assert.deepEqual((await reader.read(new Uint8Array(3),{min:2})).value,Uint8Array.of(7,7));
const received = (await reader.read(Buffer.alloc(3))).value;
assert.ok(Buffer.isBuffer(received));
assert.equal(received[0],7);
await reader.cancel();
const cs=new CompressionStream('deflate');
const read=cs.readable.getReader().read();
await assert.rejects(cs.writable.getWriter().write(null),{code:'ERR_STREAM_NULL_VALUES'});
await assert.rejects(read,{code:'ERR_STREAM_NULL_VALUES'});
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
    assert!(!stderr(&out).contains("DEP0005"), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_stream() {
    run_node_fixture("node-stream", include_str!("../fixtures/node-stream.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_stream_gap() {
    run_node_fixture(
        "node-stream-gap",
        include_str!("../fixtures/node-stream-gap.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_stream_compat() {
    run_node_fixture(
        "node-stream-compat",
        include_str!("../fixtures/node-stream-compat.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io", feature = "winter-tc"))]
#[test]
fn node_fixture_readline_util_gap() {
    run_node_fixture(
        "node-readline-util-gap",
        include_str!("../fixtures/node-readline-util-gap.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn datagram_lookup_filters_and_disposal() {
    let dir = TempDir::new("udp-lookup");
    let entry=dir.write("main.mjs",r#"
import {createSocket} from 'node:dgram';
import {BlockList,isIP} from 'node:net';
import {once} from 'node:events';
import assert from 'node:assert/strict';
assert.equal(isIP('fe80::1%eth0'),6);
assert.throws(()=>createSocket({}),{code:'ERR_SOCKET_BAD_TYPE'});
const list=new BlockList();list.addAddress('127.0.0.1');
const seen=[];
const socket=createSocket({type:'udp4',sendBlockList:list,lookup(host,family,cb){seen.push([host,family]);cb(null,'127.0.0.1',4)}});
await new Promise(resolve=>socket.bind(0,'local.test',function(){assert.equal(this,socket);resolve()}));
assert.throws(()=>socket.setTTL('2'),{code:'ERR_INVALID_ARG_TYPE'});
const failure=await new Promise(resolve=>socket.send('blocked',socket.address().port,'target.test',resolve));
assert.equal(failure.code,'ERR_IP_BLOCKED');
assert.deepEqual(seen,[['local.test',4],['target.test',4]]);
await socket[Symbol.asyncDispose]();await socket[Symbol.asyncDispose]();
import {transferableAbortController} from 'node:util';
const controller=transferableAbortController();const receiver=createSocket({type:'udp4',signal:controller.signal});
const closed=once(receiver,'close');controller.abort();await closed;
assert.throws(()=>receiver.address(),{code:'ERR_SOCKET_DGRAM_NOT_RUNNING'});
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_dgram() {
    run_node_fixture("node-dgram", include_str!("../fixtures/node-dgram.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn worker_startup_transfers_and_sharing() {
    let atomics = TempDir::new("worker-atomics");
    let entry=atomics.write("atomics.js", "const assert = require('node:assert/strict'); assert.equal(Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,0),'timed-out');");
    let result = run(&entry);
    assert!(result.status.success(), "{}", stderr(&result));
    let dir = TempDir::new("worker-transfer");
    let entry=dir.write("entry.mjs",r#"
import {Worker} from 'node:worker_threads';
import {once} from 'node:events';
import {open} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {URL} from 'node:url';
const handle=await open(new URL('./data',import.meta.url),'w+');
const shared=new Int32Array(new SharedArrayBuffer(4));
const view=Uint8Array.of(42);
const data={handle,shared,view};data.self=data;
const worker=new Worker(`const {workerData:d}=require('worker_threads');
require('node:assert/strict').throws(()=>process.chdir('.'),{code:'ERR_WORKER_UNSUPPORTED_OPERATION'});
if(d!==d.self)throw Error('identity lost');
Atomics.store(d.shared,0,d.view[0]);
d.handle.writeFile('ok').then(()=>d.handle.close());`,{eval:true,workerData:data,transferList:[handle,view.buffer]});
assert.equal(view.byteLength,0);assert.equal(handle.fd,-1);
assert.deepEqual(await once(worker,'exit'),[0]);
assert.equal(Atomics.load(shared,0),42);
const {readFileSync}=await import('node:fs');
assert.equal(readFileSync(new URL('./data',import.meta.url),'utf8'),'ok');
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn worker_unmanaged_descriptor_ownership() {
    run_node_fixture(
        "worker-fds",
        r#"
import {Worker} from 'node:worker_threads';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs';
for(const trackUnmanagedFds of [true,false]){
    const worker=new Worker("const {workerData,parentPort}=require('worker_threads'); parentPort.postMessage(require('fs').openSync(workerData,'r'))",{eval:true,workerData:process.argv[1],trackUnmanagedFds});
    const [[fd],[code]]=await Promise.all([once(worker,'message'),once(worker,'exit')]);
    assert.equal(code,0);
    if(trackUnmanagedFds)assert.throws(()=>fs.fsyncSync(fd),{code:'EBADF'});
    else {assert(fs.fstatSync(fd).isFile());fs.closeSync(fd);}
}
"#,
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn worker_heap_budget_reports_oom_and_releases_limits() {
    run_node_fixture(
        "worker-heap",
        r#"
import { Worker } from 'node:worker_threads';
import assert from 'node:assert/strict';
import v8 from 'node:v8';
assert.throws(() => v8.setHeapSnapshotNearHeapLimit(0), { code: 'ERR_OUT_OF_RANGE' });
assert.throws(() => v8.setHeapSnapshotNearHeapLimit('1'), { code: 'ERR_INVALID_ARG_TYPE' });
const worker = new Worker(`
    const { parentPort, resourceLimits } = require('node:worker_threads');
    parentPort.postMessage([resourceLimits, require('v8').getHeapStatistics().heap_size_limit]);
    const kept = [];
    function grow() { kept.push(new Array(16384).fill(1)); setImmediate(grow); }
    grow();
`, {eval:true, resourceLimits:{maxOldGenerationSizeMb:24}});
const events = [];
worker.on('message', value => events.push(value));
worker.on('error', error => events.push(error.code));
const code = await new Promise(resolve => worker.on('exit', resolve));
assert.equal(code,1);
assert.deepEqual(events,[[{maxOldGenerationSizeMb:24}, 24*1024*1024], 'ERR_WORKER_OUT_OF_MEMORY']);
assert.deepEqual(worker.resourceLimits, {});
"#,
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn worker_control_queries_and_exit() {
    run_node_fixture(
        "worker-control",
        r#"
import {Worker} from 'node:worker_threads';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const worker=new Worker('require("node:worker_threads").parentPort.on("message",()=>{});',{eval:true});
await once(worker,'online');
const first=await worker.cpuUsage();
assert(first.user>=0 && first.system>=0);
const second=await worker.cpuUsage(first);
assert(second.user>=0 && second.system>=0);
assert((await worker.getHeapStatistics()).used_heap_size>0);
const elu=worker.performance.eventLoopUtilization();
assert(elu.active>0);
assert.equal(await worker.terminate(),1);
assert.deepEqual(worker.performance.eventLoopUtilization(),{idle:0,active:0,utilization:0});
await assert.rejects(worker.cpuUsage(),{code:'ERR_WORKER_NOT_RUNNING'});
"#,
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn worker_message_ownership_and_lifecycle() {
    run_node_fixture(
        "worker-delivery",
        r#"
import {Worker,MessageChannel,receiveMessageOnPort,SHARE_ENV} from 'node:worker_threads';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {open} from 'node:fs/promises';
const {port1,port2}=new MessageChannel();
import {URL} from 'node:url';
const fh=await open(new URL('./example',import.meta.url),'w+');
const data={fh,view:new Int32Array(new SharedArrayBuffer(4))};
data.self=data;
assert.throws(()=>port1.postMessage({...data,fn(){}},[fh]),{name:'DataCloneError'});
assert.notEqual(fh.fd,-1);
port1.postMessage(data,[fh]);
assert.equal(fh.fd,-1);
const {message}=receiveMessageOnPort(port2);
assert.equal(message.self,message);
Atomics.store(message.view,0,12);
assert.equal(Atomics.load(data.view,0),12);
await message.fh.writeFile('ok');
await message.fh.close();
port1.close();port2.close();
const w=new Worker(`const {parentPort}=require('node:worker_threads');
process.env.WORKER_STATE='ready';
parentPort.once('message',({view})=>{
    Atomics.add(view,0,1);
    process.stdout.write('done');
    throw new TypeError('worker error');
});`,{eval:true,stdout:true,env:SHARE_ENV});
let thrown;w.on('error',error=>{thrown=error;});
const exit=new Promise(resolve=>w.on('exit',resolve));
w.postMessage({view:data.view});
assert.equal(await exit,1);
assert.equal(w.stdout.read().toString(),'done');
assert.equal(process.env.WORKER_STATE,'ready');
assert.equal(data.view[0],13);
assert.equal(w.threadId,-1);
assert(thrown instanceof TypeError);
assert.equal(thrown.message,'worker error');
const done=new Worker("const __filename='local';require('worker_threads').parentPort.once('message',()=>process.exit(9));",{eval:true});
done.postMessage('go');
assert.deepEqual(await once(done,'exit'),[9]);
const source = "import 'node:internal/freelist'";
for (const execArgv of [[], ['--input-type=module']]) {
    await assert.rejects(once(new Worker(source,{eval:true,execArgv}), 'exit'), {code:'ERR_UNKNOWN_BUILTIN_MODULE'});
}
await assert.rejects(once(new Worker(source,{eval:true,execArgv:['--input-type=commonjs']}), 'exit'), SyntaxError);
const esm = new Worker(new URL('data:text/javascript,await Promise.resolve()'));
assert.deepEqual(await once(esm,'exit'),[0]);
"#,
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_worker_threads() {
    run_node_fixture(
        "node-worker-threads",
        include_str!("../fixtures/node-worker-threads.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_child_ipc() {
    run_node_fixture(
        "node-child-ipc",
        include_str!("../fixtures/node-child-ipc.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn vm_phase_requests_and_cache_validation() {
    let dir = TempDir::new("vm-phases");
    let entry=dir.write("case.mjs",r#"
import vm from 'node:vm';
import assert from 'node:assert/strict';
const mod=new vm.SourceTextModule('import source a from "a"; import "a";');
assert.deepEqual(mod.moduleRequests.map(r=>r.phase),['source','evaluation']);
const dep=new vm.SourceTextModule('export default 1');
mod.linkRequests([dep,dep]);
assert.throws(()=>mod.instantiate(),{code:'ERR_SOURCE_PHASE_NOT_DEFINED'});
const script=new vm.Script('1+2');
const data=script.createCachedData();
assert.equal(new vm.Script('1+2',{cachedData:data}).cachedDataRejected,false);
data[0]^=1;
const invalid=new vm.Script('1+2',{cachedData:data});
assert(invalid.cachedDataRejected);assert.equal(invalid.runInNewContext(),3);
assert.throws(()=>new vm.SourceTextModule('export default 2',{cachedData:dep.createCachedData()}),{code:'ERR_VM_MODULE_CACHED_DATA_REJECTED'});
"#);
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args(["--experimental-vm-modules", "--js-source-phase-imports"])
        .arg(entry)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn vm_import_referrer_and_microtask_isolation() {
    let dir = TempDir::new("vm-import");
    let entry=dir.write("case.mjs",r#"
import vm from 'node:vm';
import assert from 'node:assert/strict';
const context=vm.createContext({},{microtaskMode:'afterEvaluate'});
let outside=false;
Promise.resolve().then(()=>outside=true);
vm.runInContext('Promise.resolve().then(()=>{this.called=true})',context);
assert.equal(context.called,true);
assert.throws(()=>vm.compileFunction('});globalThis.invalidBody=true;(function(){'),SyntaxError);
assert.equal(globalThis.invalidBody,undefined);
const compiled=vm.compileFunction('throw new Error("boom")',[],{filename:'body.js',lineOffset:2,columnOffset:3});
assert.throws(compiled,error=>error.stack.startsWith('    at body.js:3:10'));
assert.equal(outside,false);
assert.throws(()=>vm.runInContext('Promise.resolve().then(()=>{while(true){}})',context,{timeout:25}),{code:'ERR_SCRIPT_EXECUTION_TIMEOUT'});
const module=new vm.SyntheticModule(['value'],()=>{});
module.setExport('value',42);
const script=new vm.Script('import("local")',{importModuleDynamically(name,owner){assert.equal(name,'local');assert.equal(owner,script);return module;}});
assert.equal((await script.runInThisContext()).value,42);
await assert.rejects(vm.runInThisContext('import("fs")'),{code:'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING'});
"#);
    let result = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--experimental-vm-modules")
        .arg(entry)
        .output()
        .unwrap();
    assert!(result.status.success(), "{}", stderr(&result));
}

#[cfg(feature = "node")]
#[test]
fn shadow_realm_keeps_globals_and_module_state_separate() {
    let dir = TempDir::new("shadow");
    dir.write("counter.mjs", "let n=0;export const next=()=>++n;");
    let file = dir.write(
        "entry.mjs",
        r#"
import a from 'node:assert/strict';import {next} from './counter.mjs';
const realm=new ShadowRealm();
const fn=realm.evaluate('globalThis.x=40; (callback)=>callback(x)');
a.equal(fn(x=>x+2),42);a.equal(globalThis.x,undefined);
a.throws(()=>realm.evaluate('({})'),TypeError);
a.throws(()=>fn({}),TypeError);
const uri=new (await import('node:url')).URL('./counter.mjs',import.meta.url);
const one=await realm.importValue(uri,'next');const two=await realm.importValue(uri,'next');
a.notEqual(one,two);a.equal(one(),1);a.equal(two(),2);a.equal(next(),1);
await a.rejects(realm.importValue('node:fs','readFileSync'),TypeError);
"#,
    );
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--experimental-shadow-realm")
        .arg(file)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn vm_live_sandbox_descriptors_and_codegen() {
    run_node_fixture(
        "vm-context",
        r#"
import vm from 'node:vm';
import assert from 'node:assert/strict';
const symbol=Symbol();let reads=0;
const c={symbol,get counter(){return ++reads},[symbol]:42};c.self=c;
vm.createContext(c,{codeGeneration:{strings:false,wasm:false}});
assert.equal(reads,0);
assert.equal(vm.runInContext('self===this && this[symbol]===42',c),true);
assert.equal(vm.runInContext('counter',c),1);
const mutate=vm.runInContext('()=>{ globalThis.x=3 }',c);
mutate();assert.equal(c.x,3);
assert.throws(()=>vm.runInContext('eval("1")',c),{name:'EvalError'});
assert.throws(()=>vm.runInContext('new Function("return 1")',c),{name:'EvalError'});
vm.runInContext('Object.defineProperty(this,"fixed",{value:7})',c);
assert.equal(Object.getOwnPropertyDescriptor(c,'fixed').writable,false);
assert.equal(vm.runInContext('fixed=8;fixed',c),7);
assert.equal(vm.runInThisContext('eval("1+1")'),2);
"#,
    );
}

#[cfg(feature = "node")]
#[test]
fn vm_synthetic_graph_and_top_level_await() {
    run_node_fixture(
        "vm-graph",
        r#"
import assert from 'node:assert/strict';
import vm from 'node:vm';
const s=new vm.SyntheticModule(['x'],function(){this.setExport('x',21)});
const source=new vm.SourceTextModule("import {x} from 'unit'; export const read=()=>x;await 0");
assert(source instanceof vm.Module && s instanceof vm.Module);
assert.throws(()=>source.instantiate(),{code:'ERR_VM_MODULE_LINK_FAILURE'});
source.linkRequests([s]);source.instantiate();
assert.equal(source.hasTopLevelAwait(),true);
assert.equal(source.hasAsyncGraph(),true);
await source.evaluate();
assert.equal(source.namespace.read(),21);
s.setExport('x',42);
assert.equal(source.namespace.read(),42);
assert.throws(()=>s.setExport('missing',0),ReferenceError);
const nested=()=>vm.runInNewContext('while(true){}',{},{timeout:1000});
assert.throws(()=>vm.runInNewContext('nested()',{nested},{timeout:25}),{code:'ERR_SCRIPT_EXECUTION_TIMEOUT',message:'Script execution timed out after 25ms'});
"#,
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_vm_modules() {
    run_node_fixture(
        "node-vm-modules",
        include_str!("../fixtures/node-vm-modules.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn zlib_flush_reset_and_trailing_data() {
    let dir = TempDir::new("zlib-flush");
    let path=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';import zlib from 'node:zlib';import {once} from 'node:events';
const stream=zlib.createGzip();stream.reset();const chunks=[];stream.on('data',chunk=>chunks.push(chunk));const done=once(stream,'end');stream.write('first');stream.flush();stream.end('second');await done;
const encoded=Buffer.concat(chunks);const {buffer,engine}=zlib.gunzipSync(encoded,{info:true});assert.equal(buffer.toString(),'firstsecond');assert.equal(engine.bytesWritten,encoded.length);
assert.throws(()=>zlib.gunzipSync(Buffer.concat([encoded,encoded]),{rejectGarbageAfterEnd:true}),{code:'ERR_TRAILING_JUNK_AFTER_STREAM_END'});
"#);
    let output = run(&path);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_zlib_incremental() {
    run_node_fixture(
        "node-zlib-incremental",
        include_str!("../fixtures/node-zlib-incremental.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_crypto_sign_web() {
    run_node_fixture(
        "node-crypto-sign-web",
        include_str!("../fixtures/node-crypto-sign-web.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn socket_writes_before_immediate_exit() {
    let dir = TempDir::new("socket-stdio");
    let entry = dir.write(
        "entry.mjs",
        r#"
import {Socket} from 'node:net';
const socket=new Socket({fd:2,readable:false,writable:true});
socket.write('hello');socket.write(' world');process.exit();
"#,
    );
    let out = run(&entry);
    assert_eq!(stderr(&out), "hello world");
    assert!(out.status.success());
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn http_websocket_upgrade_and_message() {
    let dir = TempDir::new("websocket");
    let entry=dir.write("entry.mjs",r#"
import http from 'node:http';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import assert from 'node:assert/strict';
assert.equal(WebSocket,http.WebSocket);
const server=http.createServer();
server.on('upgrade',(req,socket)=>{
    const accept=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
    let input=Buffer.alloc(0);
    socket.on('data',chunk=>{
        input=Buffer.concat([input,chunk]);
        if(input.length<8)return;
        if(input[0]===0x88){socket.end();return;}
        assert.equal(input[0],129);assert.equal(input[1],130);
        assert.equal(String.fromCharCode(input[6]^input[2],input[7]^input[3]),'hi');
        input=Buffer.alloc(0);
        socket.write(Buffer.from([1,1,79,128,1,75,136,2,3,232]));
    });
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const ws=new WebSocket('ws://127.0.0.1:'+server.address().port+'/');
const result=await new Promise((resolve,reject)=>{
    let text;
    ws.onopen=()=>ws.send('hi');
    ws.onmessage=e=>{assert(e instanceof MessageEvent);text=e.data;};
    ws.onerror=()=>reject(new Error('WebSocket failed'));
    ws.onclose=e=>resolve([text,e.code,e.wasClean]);
});
assert.deepEqual(result,['OK',1000,true]);server.close();
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(unix, feature = "node", feature = "async-io"))]
#[test]
fn http_peer_close_precedes_pending_response() {
    let dir = TempDir::new("peer-finish");
    let entry = dir.write(
        "peer.cjs",
        r#"
const {createServer, get} = require('http');
let client;
const server = createServer((req, res) => {
    res.on('finish', () => process.stdout.write('finished'));
    res.on('close', () => { process.stdout.write('closed'); server.close() });
    client.destroy();
    setImmediate(() => res.end('late'));
}).listen(0, '127.0.0.1', () => {
    client = get({host:'127.0.0.1', port:server.address().port});
    client.on('error', e => require('assert').strictEqual(e.code, 'ECONNRESET'));
});
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out), "closed");
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn http_half_close_keeps_complete_requests_writable() {
    let dir = TempDir::new("http-half-close");
    let file=dir.write("main.cjs", r#"
const http = require('http'), net = require('net'), a=require('assert/strict');
let ended=0;
const server=http.createServer((req,res)=>{
    req.on('end',()=>{
        ended++;
        if(req.url==='/body') res.end('second');
    });
    if(req.url==='/body') req.resume();
    else res.end('first');
});
server.listen(0,'127.0.0.1',()=>{
    const client=net.connect(server.address().port,'127.0.0.1');
    let text='';
    client.on('data',chunk=>text+=chunk);
    client.on('end',()=>{
        a.equal(ended,2);
        a.match(text,/firstHTTP\/1\.1 200 OK/);
        a.ok(text.endsWith('second'));
        server.close();
        process.stdout.write('both');
    });
    client.end('GET / HTTP/1.1\r\nHost: localhost\r\n\r\nPOST /body HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n');
});
"#);
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out), "both");
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn http_stream_parser_preserves_chunk_boundaries_and_upgrade_head() {
    let dir = TempDir::new("http-parser");
    let entry=dir.write("entry.mjs",r#"
import http from 'node:http';
import net from 'node:net';
import assert from 'node:assert/strict';
import {once} from 'node:events';
const server=http.createServer(async(req,res)=>{
    assert.equal(req.method,'POST');
    assert.equal(req.url,'/chunk?x=1');
    assert.equal(req.headers['transfer-encoding'],'chunked');
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(),'hello world');
    res.setHeader('X-Test','yes');res.write('hello');res.end(' world');
});
server.on('upgrade',(_,socket)=>socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nfirst-bytes'));
server.listen(0,'127.0.0.1');await once(server,'listening');
const options={host:'127.0.0.1',port:server.address().port,agent:false};
const req=http.request({...options,method:'POST',path:'/chunk?x=1'});
req.write('hello');req.end(' world');
const [res]=await once(req,'response');
assert.equal(res.statusCode,200);assert.equal(res.statusMessage,'OK');assert.equal(res.headers['x-test'],'yes');
const chunks=[];for await (const chunk of res)chunks.push(chunk);
assert.equal(Buffer.concat(chunks).toString(),'hello world');
const upgrade=http.get({...options,headers:{Connection:'Upgrade',Upgrade:'websocket'}});
const [,socket,head]=await once(upgrade,'upgrade');
assert(socket instanceof net.Socket);assert.equal(head.toString(),'first-bytes');
socket.destroy();server.close();
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn http_request_options_and_response_metadata() {
    let dir = TempDir::new("http-options");
    let entry=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
for (const [options, code] of [
    [{hostname: false}, 'ERR_INVALID_ARG_TYPE'],
    [{method: 0}, 'ERR_INVALID_ARG_TYPE'],
    [{method: 'bad method'}, 'ERR_INVALID_HTTP_TOKEN'],
    [{timeout: null}, 'ERR_INVALID_ARG_TYPE'],
    [{path:'bad path'}, 'ERR_UNESCAPED_CHARACTERS'],
    [{headers:{host:[]}}, 'ERR_INVALID_ARG_TYPE'],
]) assert.throws(()=>http.request(options),{code});
const agent = https.Agent();
assert(agent instanceof http.Agent);
assert.notEqual(agent.getName({ca:['a','b']}),agent.getName({ca:'a,b'}));
assert.notEqual(agent.getName({pskCallback(){}}),agent.getName({pskCallback(){}}));
const response = new http.ServerResponse({method:'GET'});
assert.throws(()=>response.writeEarlyHints({link:'missing brackets'}),{code:'ERR_INVALID_ARG_VALUE'});
response.statusMessage='Custom';
response.writeHead(201);
assert.equal(response.statusMessage,'Custom');
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn chunked_http_delivers_before_end() {
    let dir = TempDir::new("chunked-http");
    let entry = dir.write(
        "entry.mjs",
        r#"
import http from 'node:http';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const server=http.createServer((req,res)=>req.pipe(res)).listen(0,'127.0.0.1');
await once(server,'listening');
const req=http.request({host:'127.0.0.1',port:server.address().port,method:'POST'});
const response=once(req,'response');
req.write('first');
const [res]=await response;
const [chunk]=await once(res,'data');
assert.equal(String(chunk),'first');
assert.equal(res.complete,false);
req.end('last');
const [last]=await once(res,'data');
assert.equal(String(last),'last');
await once(res,'end');
assert.equal(res.complete,true);
server.close();
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn tcp_socket_transfer_and_bound_adoption() {
    let dir = TempDir::new("tcp-transfer");
    let entry=dir.write("entry.mjs",r#"
import net from 'node:net';import {Worker} from 'node:worker_threads';import assert from 'node:assert/strict';import {once} from 'node:events';
const worker=new Worker(`const {parentPort}=require('worker_threads');parentPort.on('message',({socket})=>{socket.once('data',data=>socket.end(data))})`,{eval:true});
const bound=new net.BoundSocket({host:'127.0.0.1'});const {port}=bound.address();const server=net.createServer(socket=>{worker.postMessage({socket},[socket]);assert(socket.destroyed);server.close()});server.listen(bound);assert.throws(()=>bound.fd(),{code:'ERR_SOCKET_HANDLE_ADOPTED'});
await once(server,'listening');const client=net.connect(port,'127.0.0.1');client.write('ping');assert.equal((await once(client,'data'))[0].toString(),'ping');client.end();await worker.terminate();
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn tcp_listen_selection_and_reconnect() {
    let dir = TempDir::new("tcp-selection");
    let entry=dir.write("main.mjs",r#"
import net from 'node:net';
import assert from 'node:assert/strict';
import {once} from 'node:events';
const server=net.createServer(socket=>socket.end('hello')).listen(0);
assert(server.address().port>0);assert(server.listening);
await once(server,'listening');const port=server.address().port;
const socket=new net.Socket();
const blockList=new net.BlockList();blockList.addAddress('127.0.0.2');
for(let i=0;i<2;i++){
 const close=once(socket,'close');let text='';socket.on('data',capture);
 function capture(chunk){text+=chunk;}
 socket.connect({port,host:'service.test',blockList,lookup(host,opts,cb){assert.equal(opts.all,true);cb(null,[{family:4,address:'127.0.0.2'},{family:4,address:'127.0.0.1'}]);}});
 assert.equal(socket.readyState,'opening');assert(socket.pending);
 await close;socket.off('data',capture);assert.equal(text,'hello');assert.equal(socket.bytesRead,5);
}
await server[Symbol.asyncDispose]();assert.equal(server.address(),null);
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn block_list_shares_rules_and_validates_batches() {
    let dir = TempDir::new("shared-rules");
    let entry = dir.write(
        "case.cjs",
        r#"
const {BlockList,SocketAddress}=require('node:net');
const {MessageChannel}=require('node:worker_threads');
const a=require('node:assert/strict');
const list=new BlockList();
a.throws(()=>list.addCIDRs(['192.0.2.0/24','bad']),{code:'ERR_INVALID_ARG_VALUE'});
a.equal(list.size,0);
list.addAddress(new SocketAddress({address:'192.0.2.1'}));
const {port1,port2}=new MessageChannel();
port1.on('message',copy=>{
    a.notEqual(copy,list);
    a(copy.check('::ffff:192.0.2.1','IPv6'));
    copy.addSubnet('2001:db8::',32,'ipv6');
    a(list.check('2001:db8::1','ipv6'));
    port1.close();port2.close();process.stdout.write('shared');
});port2.postMessage(list);
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "shared");
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_net() {
    run_node_fixture("node-net", include_str!("../fixtures/node-net.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http() {
    run_node_fixture("node-http", include_str!("../fixtures/node-http.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn child_redirects_standard_output_to_descriptor() {
    let dir = TempDir::new("child-redirect");
    let entry=dir.write("entry.mjs",r#"
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {URL} from 'node:url';
const dest=new URL('./redirected',import.meta.url);
const fd=fs.openSync(dest,'w');
const child=spawnSync(process.execPath,['-e',"process.stdout.write('a');process.stderr.write('b')"],{stdio:['ignore',fd,fd]});
assert.equal(child.status,0);
fs.writeSync(fd,'c');fs.closeSync(fd);
assert.equal(fs.readFileSync(dest,'utf8'),'abc');
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn child_exec_output_and_errors() {
    let dir = TempDir::new("child-exec");
    let entry=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
import {promisify} from 'node:util';
import {spawnSync,execFile,ChildProcess} from 'node:child_process';
const promise=promisify(execFile)(process.execPath,['-p','42']);
assert.equal(promisify(execFile).name,'execFile');
assert(promise.child instanceof ChildProcess);
assert.deepEqual(await promise,{stdout:'42\n',stderr:''});
const result=spawnSync(process.execPath,['-p','42'],{maxBuffer:1});
assert(Buffer.isBuffer(result.stdout));assert.equal(result.error.code,'ENOBUFS');assert.equal(result.error.errno,-105);
import {transferableAbortController} from 'node:util';
const ac=transferableAbortController();ac.abort('stop');
await assert.rejects(promisify(execFile)(process.execPath,['-e','setInterval(()=>{},1000)'],{signal:ac.signal}),{code:'ABORT_ERR',cause:'stop'});
"#);
    let result = run(&entry);
    assert!(result.status.success(), "{}", stderr(&result));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_child_process() {
    run_node_fixture(
        "node-child-process",
        include_str!("../fixtures/node-child_process.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn node_fixture_cluster() {
    run_node_fixture("node-cluster", include_str!("../fixtures/node-cluster.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn node_fixture_cluster_transfer() {
    run_node_fixture(
        "node-cluster-transfer",
        include_str!("../fixtures/node-cluster-transfer.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn node_fixture_cluster_lifecycle() {
    run_node_fixture(
        "node-cluster-lifecycle",
        include_str!("../fixtures/node-cluster-lifecycle.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_data_extra() {
    run_node_fixture(
        "node-data-extra",
        include_str!("../fixtures/node-data-extra.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn buffer_deprecation_uses_the_calling_script() {
    let dir = TempDir::new("buffer-origin");
    dir.write(
        "node_modules/example/index.js",
        "module.exports = () => new Buffer(2)",
    );
    dir.write(
        "node_modules/example/use.mjs",
        "export default () => Buffer(3);",
    );
    let entry=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
import vm from 'node:vm';
import dependency from './node_modules/example/use.mjs';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
const commonDependency = require('example');
const saved = Error.prepareStackTrace;
let formatted = 0;
Error.prepareStackTrace = () => { formatted++; return 'fake'; };
try {
  assert.equal(dependency().length, 3);
  assert.equal(commonDependency().length, 2);
  for (const filename of ['/root/node_modules/a/dep.js',String.raw`C:\work\node_modules\pkg\lib.js`]) {
    vm.runInNewContext('Reflect.construct(Buffer,[1])', {Buffer}, {filename});
  }
  assert.equal(formatted, 0);
} finally { Error.prepareStackTrace=saved; }
if (process.argv[2] !== 'dependencies') {
  vm.runInNewContext('Buffer(1)', {Buffer}, {filename:'/app/node_modules_old/user.js'});
  new Buffer(4);
}
"#);
    let mut cmd = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"));
    cmd.env_remove("NODE_PENDING_DEPRECATION")
        .env_remove("NODE_NO_WARNINGS")
        .arg(entry);
    let out = cmd.output().unwrap();
    let log = stderr(&out);
    assert!(out.status.success(), "{log}");
    assert_eq!(log.matches("[DEP0005]").count(), 1, "{log}");
    let out = cmd.arg("dependencies").output().unwrap();
    assert!(
        out.status.success() && !stderr(&out).contains("[DEP0005]"),
        "{}",
        stderr(&out)
    );
}

#[cfg(feature = "node")]
#[test]
fn buffer_allocation_and_inspection() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args(["--zero-fill-buffers", "-e", r#"
const assert = require('node:assert/strict');
const b = require('node:buffer');
assert.ok(process.execArgv.includes('--zero-fill-buffers'));
const first = Buffer.allocUnsafe(8);
new Uint8Array(first.buffer).fill(255, first.byteOffset + first.length);
assert.equal(Buffer.allocUnsafe(8).readUInt32LE(), 0);
assert.equal(b.SlowBuffer(4).buffer.byteLength, 4);
for (const size of [-Buffer.poolSize, NaN, b.constants.MAX_LENGTH + 1]) {
    for (const make of [Buffer, Buffer.alloc, Buffer.allocUnsafe, Buffer.allocUnsafeSlow])
        assert.throws(() => make(size), {name:'RangeError', code:'ERR_OUT_OF_RANGE'});
}
const ab = require('node:vm').runInNewContext('new ArrayBuffer(7)');
assert.equal(Buffer.byteLength(ab), 7);
assert.equal(Buffer.from(ab).buffer, ab);
assert.throws(() => Buffer.byteLength(Object.create(ArrayBuffer.prototype)), {code:'ERR_INVALID_ARG_TYPE'});
b.INSPECT_MAX_BYTES = Infinity;
assert.ok(!Buffer.alloc(51).inspect().includes('...'));
assert.throws(() => { b.INSPECT_MAX_BYTES = -1; }, {code:'ERR_OUT_OF_RANGE'});
assert.throws(() => { b.INSPECT_MAX_BYTES = NaN; }, {code:'ERR_OUT_OF_RANGE'});
assert.equal(Buffer.from([0xff, 97, 0xe2, 0x82]).toString(), '�a�');
"#])
        .output().unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
#[ignore = "requires a 512 MiB backing store"]
fn buffer_string_limits() {
    run_node_fixture(
        "buffer-string-limits",
        r#"
import assert from 'node:assert/strict';
import {constants} from 'node:buffer';
import {StringDecoder} from 'node:string_decoder';
const bytes = Buffer.alloc(constants.MAX_STRING_LENGTH + 1);
for (const enc of ['utf8', 'hex', 'latin1', 'base64', 'base64url']) {
    assert.throws(() => bytes.toString(enc), {code:'ERR_STRING_TOO_LONG'});
    assert.throws(() => new StringDecoder(enc).end(bytes), {code:'ERR_STRING_TOO_LONG'});
}
assert.throws(() => bytes.utf8Slice(), {code:'ERR_STRING_TOO_LONG'});
assert.equal(bytes.toString('hex', 1, 3), '0000');
"#,
    );
}

#[cfg(feature = "node")]
#[test]
fn buffer_ranges_and_incremental_decoding() {
    let dir = TempDir::new("buffer-ranges");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import {StringDecoder} from 'node:string_decoder';
const b=Buffer.from([1,2,3]);
assert.equal(b.compare(Buffer.from([2,3]),0,2,1),0);
assert.equal(b.indexOf(3,0,2),-1);
assert.equal(Buffer.from('aazzbb','hex').toString('hex'),'aa');
assert.equal(Buffer.stringLength(Buffer.from('A😀')) ,3);
assert.equal(Buffer.alloc(2).write('€'),0);
assert.throws(()=>b.readInt32BE(),{code:'ERR_BUFFER_OUT_OF_BOUNDS'});
assert.throws(()=>b.writeInt8(128),{code:'ERR_OUT_OF_RANGE'});
const decoder=new StringDecoder('utf16le');
assert.equal(decoder.write(Buffer.from([0x3d,0xd8])),'');
assert.equal(decoder.lastNeed,2);
assert.equal(decoder.end(Buffer.from([0x00,0xde])),'😀');
const pool=Buffer.from('shared').buffer;
assert.throws(()=>pool.transfer(),TypeError);
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_buffer_extra() {
    run_node_fixture(
        "node-buffer-extra",
        include_str!("../fixtures/node-buffer-extra.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_vm() {
    run_node_fixture("node-vm", include_str!("../fixtures/node-vm.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn worker_lock_queues_and_abort_transfers() {
    let dir = TempDir::new("worker-locks");
    let entry=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
import {locks,Worker,MessageChannel} from 'node:worker_threads';
import {once} from 'node:events';
import {transferableAbortController} from 'node:util';
const worker=new Worker(`const {locks,parentPort}=require('worker_threads');
locks.request('busy',()=>new Promise(resolve=>{parentPort.once('message',resolve);parentPort.postMessage('ready')}));`,{eval:true});
await once(worker,'message');
assert.equal(await locks.request('busy',{ifAvailable:true},lock=>lock),null);
const controller=transferableAbortController();
const wait=locks.request('busy',{signal:controller.signal},()=>assert.fail('cancelled request ran'));
assert.equal((await locks.query()).pending.length,1);
controller.abort('cancelled');
await assert.rejects(wait,reason=>reason==='cancelled');
const next=locks.request('busy',lock=>lock.name);
worker.postMessage('release');
assert.equal(await next,'busy');
await worker.terminate();
const ac=transferableAbortController();
const {port1,port2}=new MessageChannel();
const incoming=once(port1,'message');
assert.throws(()=>port2.postMessage(ac.signal),{name:'DataCloneError'});
port2.postMessage(ac.signal,[ac.signal]);
const [copy]=await incoming;
const aborted=new Promise(resolve=>copy.addEventListener('abort',resolve));
ac.abort('stop');
await aborted;
assert.equal(copy.reason,'stop');
assert.equal(ac.signal.reason,'stop');
port1.close();port2.close();
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn diagnostics_follow_module_and_lock_lifetimes() {
    let dir = TempDir::new("diagnostics-lifetimes");
    let entry=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
import dc from 'node:diagnostics_channel';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const events=[];
const trace=dc.tracingChannel('module.import');
trace.subscribe({start:e=>events.push(e.url),asyncEnd:e=>events.push(e.result)});
const mod=await import('node:events');
assert.deepEqual(events,['node:events',mod]);
const results=[];
dc.subscribe('tracing:module.require:end',e=>results.push(e.result));
const path=require('node:path');assert.equal(results[0],path);
assert.equal(navigator.locks,require('node:worker_threads').locks);
const ends=[];dc.subscribe('locks.request.end',e=>ends.push(e));
await navigator.locks.request('work',()=>navigator.locks.request('work',{ifAvailable:true},lock=>assert.equal(lock,null)));
assert.deepEqual(ends.map(e=>e.ifAvailable),[true,false]);

"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn async_context_is_bound_to_each_reaction() {
    let dir = TempDir::new("async-reactions");
    let entry = dir.write(
        "entry.mjs",
        r#"
import {AsyncLocalStorage} from 'node:async_hooks';
import assert from 'node:assert/strict';
const store=new AsyncLocalStorage({defaultValue:'root'});
const nested=new AsyncLocalStorage();
store.run('outer',()=>{
    nested.run('inner',()=>store.disable());
    assert.equal(store.getStore(),'root');
    assert.equal(nested.getStore(),undefined);
});
const {promise,resolve}=Promise.withResolvers();
const one=store.run('one',async()=>{await promise;return store.getStore()});
const two=store.run('two',()=>promise.then(()=>store.getStore()));
store.run('resolver',()=>resolve());
assert.deepEqual(await Promise.all([one,two]),['one','two']);
assert.equal(store.getStore(),'root');
{using scope=store.withScope('nested');await 0;assert.equal(store.getStore(),'nested');}
assert.equal(store.getStore(),'root');
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_async_hooks() {
    run_node_fixture(
        "node-async-hooks",
        include_str!("../fixtures/node-async_hooks.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_js_extra() {
    run_node_fixture(
        "node-js-extra",
        include_str!("../fixtures/node-js-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_platform_extra() {
    run_node_fixture(
        "node-platform-extra",
        include_str!("../fixtures/node-platform-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_zlib() {
    run_node_fixture("node-zlib", include_str!("../fixtures/node-zlib.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_crypto_extra() {
    run_node_fixture(
        "node-crypto-extra",
        include_str!("../fixtures/node-crypto-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http_extra() {
    run_node_fixture(
        "node-http-extra",
        include_str!("../fixtures/node-http-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http_agent_upgrade() {
    run_node_fixture(
        "node-http-agent-upgrade",
        include_str!("../fixtures/node-http-agent-upgrade.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_net_extra() {
    run_node_fixture(
        "node-net-extra",
        include_str!("../fixtures/node-net-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_surface_gaps() {
    run_node_fixture(
        "node-surface-gaps",
        include_str!("../fixtures/node-surface-gaps.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_child_process_extra() {
    run_node_fixture(
        "node-child-extra",
        include_str!("../fixtures/node-child-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http_messages() {
    run_node_fixture(
        "node-http-messages",
        include_str!("../fixtures/node-http-messages.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn http2_duplex_transport() {
    let dir = TempDir::new("http2-duplex");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {duplexPair} from 'node:stream';
import h from 'node:http2';
const [a,b]=duplexPair();
const server=h.performServerHandshake(b);
assert.throws(()=>h.performServerHandshake(b),{code:'ERR_HTTP2_SOCKET_BOUND'});
const client=h.connect('http://example.com',{createConnection:()=>a});
assert.throws(()=>client.request({':method':'CONNECT'}),{code:'ERR_HTTP2_CONNECT_AUTHORITY'});
server.on('stream',(stream,headers,flags,raw)=>{
 assert.deepEqual(raw.slice(-6),['x','one','y','two','x','three']);
 assert.deepEqual(headers[h.sensitiveHeaders],['y']);
 stream.respond();stream.end(Buffer.alloc(150000,97));
});
const headers=['x','one','Y','two','x','three'];headers[h.sensitiveHeaders]=['y'];
const req=client.request(headers);let size=0;
req.on('data',chunk=>size+=chunk.length);
await once(req,'end');assert.equal(size,150000);
const closed=once(client,'close');client.close();await closed;
process.stdout.write('duplex-ok');
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "duplex-ok");
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn http2_abort_reports_reset_before_error() {
    let dir = TempDir::new("http2-abort");
    let entry=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
import {once} from 'node:events';
import dc from 'node:diagnostics_channel';
import h from 'node:http2';
const server=h.createServer();server.listen(0,'127.0.0.1');await once(server,'listening');
const client=h.connect('http://127.0.0.1:'+server.address().port);
const events=[];
for(const event of ['created','close','error'])dc.subscribe('http2.client.stream.'+event,({stream,error})=>events.push([event,stream.closed,stream.rstCode,error?.code]));
import {transferableAbortController} from 'node:util';
const ac=transferableAbortController();const req=client.request({},{signal:ac.signal});const failed=once(req,'error');ac.abort();
const [error]=await failed;assert.equal(error.code,'ABORT_ERR');assert.deepEqual(events,[['created',false,0,undefined],['close',true,8,undefined],['error',true,8,'ABORT_ERR']]);
client.close();server.close();
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http2_controls() {
    run_node_fixture(
        "node-http2-controls",
        include_str!("../fixtures/node-http2-controls.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http2() {
    run_node_fixture("node-http2", include_str!("../fixtures/node-http2.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn readline_shared_queue_and_input_errors() {
    let dir = TempDir::new("readline-iterator");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
const input=new PassThrough();
const rl=createInterface({input});
const iter=rl[Symbol.asyncIterator]();
assert.equal(rl[Symbol.asyncIterator](),iter);
input.write('a\n'.repeat(1025));
assert(input.isPaused());
for(let i=0;i<1025;i++)assert.equal((await iter.next()).value,'a');
assert(!input.isPaused());
const next=iter.next();
input.destroy(new Error('interrupted'));
await assert.rejects(next,/interrupted/);
assert.equal((await iter.next()).done,true);
rl.close();
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_readline() {
    run_node_fixture(
        "node-readline",
        include_str!("../fixtures/node-readline.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_tty() {
    run_node_fixture("node-tty", include_str!("../fixtures/node-tty.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn node_fixture_cluster_listen() {
    let dir = TempDir::new("cluster-listen");
    let entry = dir.write(
        "entry.mjs",
        include_str!("../fixtures/node-cluster-listen.mjs"),
    );
    for policy in ["rr", "none"] {
        let output = run_with(&entry, &[policy]);
        assert!(output.status.success(), "{policy}: {}", stderr(&output));
        assert_eq!(stdout(&output).trim(), "cluster-listen-ok");
    }
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn cluster_bootstraps_custom_entry_and_drains_ipc() {
    let dir = TempDir::new("cluster-entry");
    dir.write(
        "worker.cjs",
        r#"
if (process.env.NODE_UNIQUE_ID !== undefined) throw new Error("worker ID leaked");
process.send(process.argv[2]);
process.send({act: "online"});
process.disconnect();
"#,
    );
    let entry = dir.write(
        "primary.mjs",
        r#"
import cluster from "node:cluster";
import { once } from "node:events";
import assert from "node:assert/strict";
cluster.setupPrimary({exec: "./worker.cjs", cwd: process.argv[2], args: ["custom"], silent: true});
const worker = cluster.fork();
const messages = [];
worker.on("online", () => messages.push("ready"));
worker.on("message", message => messages.push(message));
assert.deepEqual(await once(worker, "exit"), [0, null]);
assert.deepEqual(messages, ["ready", "custom", {act:"online"}]);
assert.equal(worker.exitedAfterDisconnect, false);
process.stdout.write("ok");
"#,
    );
    let output = run_with(&entry, &[dir.path().to_str().unwrap()]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "ok");
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn cluster_role_from_environment() {
    let dir = TempDir::new("cluster-env");
    let entry = dir.write(
        "entry.cjs",
        r#"
const cluster = require('cluster');
const assert = require('node:assert/strict');
assert.equal(cluster.isWorker, true);
assert.equal(cluster.worker.id, 77);
assert.equal(process.env.NODE_UNIQUE_ID, undefined);
assert.equal(cluster.worker.process, process);
"#,
    );
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .env("NODE_UNIQUE_ID", "77")
        .arg(entry)
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn cluster_ignores_inherited_id_and_nested_fork_can_exit() {
    let dir = TempDir::new("cluster-nested");
    let entry = dir.write(
        "entry.cjs",
        r#"
const assert = require('node:assert/strict');
Object.setPrototypeOf(process.env, { NODE_UNIQUE_ID: 7 });
assert(require('node:cluster').isPrimary);
const child = require('node:child_process').fork(process.argv[2], [42]);
child.on('message', value => process.stdout.write(value));
child.on('exit', code => assert.equal(code, 0));
"#,
    );
    let child = dir.write("nested.cjs", "process.send(process.argv[2]);");
    let output = run_with(&entry, &[child.to_str().unwrap()]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "42");
}

#[cfg(feature = "node")]
#[test]
fn inspect_styles_non_identifier_keys() {
    run_node_fixture(
        "inspect keys",
        r#"
import {inspect} from 'node:util';
import assert from 'node:assert/strict';
const value={plain:1,'two words':2,[Symbol('id')]:3};
const text=inspect(value,{colors:true});
assert(text.includes("plain: "));
assert(text.includes("\x1b[32m'two words'\x1b[39m: "));
assert(text.includes("\x1b[32mSymbol(id)\x1b[39m: "));
assert(!inspect(value).includes('\x1b'));
"#,
    );
}

#[cfg(feature = "node")]
#[test]
fn buffer_pending_deprecation_includes_dependencies_once() {
    let dir = TempDir::new("buffer-pending");
    let entry = dir.write("node_modules/mod/main.cjs", "Buffer(2);new Buffer(3);");
    for (args, key, value) in [
        (
            vec!["--pending-deprecation"],
            "NODE_PENDING_DEPRECATION",
            "0",
        ),
        (vec![], "NODE_PENDING_DEPRECATION", "1"),
        (vec![], "NODE_OPTIONS", "--pending-deprecation"),
    ] {
        let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
            .env_remove("NODE_NO_WARNINGS")
            .env_remove("NODE_PENDING_DEPRECATION")
            .env_remove("NODE_OPTIONS")
            .env(key, value)
            .args(args)
            .arg(&entry)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", stderr(&out));
        assert_eq!(
            stderr(&out).matches("[DEP0005]").count(),
            1,
            "{}",
            stderr(&out)
        );
    }
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn http_proxy_auth_and_pool_recovery() {
    let dir = TempDir::new("proxy-credentials");
    let file=dir.write("entry.mjs",r#"
import http from 'node:http';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const seen=[];
const proxy=http.createServer((req,res)=>{seen.push([req.url,req.headers['proxy-authorization']]);res.end('ok')});
proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
const proxyEnv={HTTP_PROXY:'http://user:p%25%a@127.0.0.1:'+proxy.address().port};
const agent=new http.Agent({proxyEnv,keepAlive:true});
for(const headers of [['Host','example.invalid'],['Host','example.invalid','Proxy-Authorization','Token a'],{'Proxy-Authorization':'Token b'}]){
 const req=http.get({host:'example.invalid:82',agent,headers},res=>res.resume());
 await once(req,'close');
}
assert.deepEqual(seen.map(x=>x[1]),['Basic '+Buffer.from('user:p%%a').toString('base64'),'Token a','Token b']);
assert.equal(seen[0][0],'http://example.invalid:82/');
assert.equal(Object.keys(agent.freeSockets).length,3);
agent.destroy();proxy.close();
for(const [host,pattern] of [['example.com','.example.com'],['sub.example.com','example.com']]){
 const pool=new http.Agent({proxyEnv:{...proxyEnv,NO_PROXY:pattern}});
 let direct;
 pool.createSocket=(req,options)=>{direct=!options._proxy;throw Error('expected')};
 const req=http.get({host,agent:pool});
 assert.equal((await once(req,'error'))[0].message,'expected');
 assert(direct);assert.equal(pool.totalSocketCount,0);
}
"#);
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
}
#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn http_pipeline_backpressure_and_paused_upgrade() {
    let dir = TempDir::new("backpressure");
    let file=dir.write("entry.mjs",r#"
import http from 'node:http';
import net from 'node:net';
import {once} from 'node:events';
import assert from 'node:assert/strict';
let ended=0,upgrades=0;
const server=http.createServer({optimizeEmptyRequests:false,highWaterMark:32},(req,res)=>{
 req.on('end',()=>ended++);req.resume();
 if(req.url==='/second')res.end('x'.repeat(65536));
 else setImmediate(()=>{if(req.url==='/close')res.setHeader('Connection','close');res.end('first')});
});
server.on('upgrade',(req,socket,head)=>{
 upgrades++;socket.pause();
 process.nextTick(()=>{assert(socket.isPaused());socket.end('upgrade:'+head)});
});
server.listen(0,'127.0.0.1');await once(server,'listening');
for(const first of ['first','upgrade','close']){
 const client=net.connect(server.address().port,'127.0.0.1');
 let text='';client.on('data',part=>text+=part);
 const headers=first==='first'?'second HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n':' HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: demo\r\n\r\nextra';
 client.write('GET /'+first+' HTTP/1.1\r\nHost: x\r\n\r\nGET /'+headers);
 await once(client,'end');
 assert(text.includes('first'));
 if(first==='first')assert(text.includes('x'.repeat(65536)));
 if(first==='upgrade')assert(text.endsWith('upgrade:extra'));
}
assert.equal(upgrades,1);assert.equal(ended,4);
server.close();
"#);
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn websocket_send_before_close_preserves_frames() {
    let dir = TempDir::new("ws-closing");
    let entry=dir.write("entry.mjs",r#"
import http from 'node:http';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const server=http.createServer();
const frames=[];
server.on('upgrade',(req,socket)=>{
 const accept=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
 socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: '+accept+'\r\nSec-WebSocket-Extensions: permessage-deflate; server_max_window_bits="12"\r\n\r\n');
 let input=Buffer.alloc(0);
 socket.on('data',chunk=>{
   input=Buffer.concat([input,chunk]);
   while(input.length>=6 && input.length>=6+(input[1]&127)){
     const size=input[1]&127, op=input[0]&15;
     frames.push(op);
     input=input.subarray(6+size);
     if(op===8) socket.end(Buffer.from([136,2,3,232]));
   }
 });
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const ws=new WebSocket('ws://127.0.0.1:'+server.address().port);
await new Promise((resolve,reject)=>{
 ws.onopen=()=>{ws.send('hello');ws.send(new Blob(['world']));ws.close(1000);ws.send('too late')};
 ws.onerror=()=>reject(Error('unexpected failure'));
 ws.onclose=resolve;
});
assert.deepEqual(frames,[1,2,8]);assert.equal(ws.bufferedAmount,0);
server.close();
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn http_agent_cross_origin_queue_and_late_callbacks() {
    let dir = TempDir::new("agent-queue");
    let entry = dir.write(
        "entry.mjs",
        r#"
import http from 'node:http';
import assert from 'node:assert/strict';
import {once} from 'node:events';
const pool=new http.Agent({maxTotalSockets:1});
const callbacks=[];
pool.createSocket=(_,options,done)=>callbacks.push(done);
const start=host=>once(http.get({host,agent:pool}),'error');
const a=start('a.invalid'),b=start('b.invalid');
assert.equal(callbacks.length,1);
callbacks[0](Error('failed'));
assert.equal(callbacks.length,2);
pool.destroy();
callbacks[1](Error('late'));
await Promise.all([a,b]);assert.equal(pool.totalSocketCount,0);
const server=http.createServer((req,res)=>res.end('ok'));
server.listen(0,'127.0.0.1');await once(server,'listening');
const agent=new http.Agent({keepAlive:true,maxSockets:1,maxFreeSockets:0});
const opts={agent,host:'127.0.0.1',port:server.address().port};
const one=http.get(opts,res=>res.resume()),two=http.get(opts);
two.on('error',()=>{});
let freed;
agent.once('free',socket=>{freed=socket;two.destroy()});
await once(one,'close');
assert(freed?.destroyed);agent.destroy();server.close();
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn http_closing_response_drains_current_body_only() {
    let dir = TempDir::new("drain");
    let entry=dir.write("entry.mjs",r#"
import http from 'node:http';
import net from 'node:net';
import {once} from 'node:events';
import assert from 'node:assert/strict';
for(const second of [false,true]){
 const seen=[];let first,finish;const completed=new Promise(resolve=>finish=resolve);
 const server=http.createServer((req,res)=>{
   seen.push(req.url);
   req.on('end',()=>{if(req.url==='/body')finish()});req.resume();
   if(req.url==='/one')first=res;
   else (first??res).writeHead(200,{Connection:'close'}).end('bye');
 });
 server.on('upgrade',(_,socket)=>{seen.push('upgrade');socket.destroy()});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const client=net.connect({host:'127.0.0.1',port:server.address().port,allowHalfOpen:true});
 client.resume();
 client.write((second?'GET /one HTTP/1.1\r\nHost: x\r\n\r\n':'')+'POST /body HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\n\r\na');
 await once(client,'end');
 client.write('bcGET /bad HTTP/1.1\r\nHost: x\r\nUpgrade: demo\r\nConnection: upgrade\r\n\r\n');
 await completed;
 const closed=once(server,'close');
 server.close();await closed;
 client.destroy();
 assert.deepEqual(seen,second?['/one','/body']:['/body']);
}
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn crypto_digest_coercion_and_ranges() {
    run_node_fixture(
        "digest-coercion",
        r#"
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
const hmac = crypto.Hmac('sha256', 'Node');
assert.ok(hmac instanceof crypto.Hmac);
assert.equal(hmac.constructor, crypto.Hmac);
for (const [hash, reference] of [
    [hmac, crypto.createHmac('sha256', 'Node')],
    [crypto.createHash('sha256'), crypto.createHash('sha256')]
]) {
    const boom = new Error('boom');
    hash.update('a');
    assert.throws(() => hash.digest({toString(){throw boom}}), err => err === boom);
    let calls = 0;
    const result = hash.update('b').digest({toString(){calls++;return 'hex'}});
    assert.equal(calls, 1);
    assert.equal(result, reference.update('ab').digest('hex'));
}
for (const args of [[0], [-3, -4]]) {
    assert.throws(() => crypto.randomInt(...args), err =>
        err.code === 'ERR_OUT_OF_RANGE' &&
        err.message.includes('greater than the value of "min" (' + args[0] + ')'));
}
"#,
    );
}

#[cfg(feature = "node")]
#[test]
fn assert_tracker_validates_expected_count() {
    run_node_fixture(
        "tracker-count",
        r#"
import assert from 'node:assert/strict';
const tracker = new assert.CallTracker();
for (const count of ['1', null, 1n])
    assert.throws(() => tracker.calls(() => {}, count), {code:'ERR_INVALID_ARG_TYPE'});
for (const count of [0, 1.5, 2 ** 32])
    assert.throws(() => tracker.calls(() => {}, count), {code:'ERR_OUT_OF_RANGE'});
"#,
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn child_shell_metadata_and_negative_exit_codes() {
    run_node_fixture(
        "shell-metadata",
        r#"
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {getSystemErrorName} from 'node:util';
import {once} from 'node:events';
const shell = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : '/bin/sh';
const child = spawn('does-not-exist', {shell:true, stdio:'ignore'});
assert.equal(child.spawnfile, shell);
assert.equal(child.spawnargs[0], shell);
assert.ok(child.spawnargs.at(-1).includes('does-not-exist'));
const [status] = await once(child, 'close');
assert.notEqual(status, 0);
for (const code of [-1, 3]) {
    const error = await new Promise(resolve => {
        const processChild = execFile(process.execPath, ['-e', '0'], resolve);
        processChild.emit('close', code, null);
    });
    assert.equal(error.code, code < 0 ? getSystemErrorName(code) : code);
    if (process.platform === 'linux' && code === -1) assert.equal(error.code, 'EPERM');
}
"#,
    );
}
