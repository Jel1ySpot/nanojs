use super::common::*;

#[test]
fn windows_paths_and_modules() {
    let dir = TempDir::new("windows modules 中文");
    dir.write("sub folder/dep.mjs", "export const token = {};");
    dir.write(
        "sub folder/dep.cjs",
        "module.exports = [__dirname, __filename];",
    );
    dir.write("node_modules/pkg/index.js", "module.exports = 42;");
    let entry = dir.write("main #1.mjs", r#"
import assert from 'node:assert/strict';
import path from 'node:path';
import win32 from 'node:path/win32';
import posix from 'node:path/posix';
import os from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { token } from './sub folder/dep.mjs';
assert.equal(process.platform, 'win32');
assert.equal(os.platform(), 'win32');
assert.equal(os.type(), 'Windows_NT');
assert.equal(os.EOL, '\r\n');
assert.equal(os.devNull, '\\\\.\\nul');
assert.equal(os.userInfo().shell, null);
assert(os.totalmem() > 0 && os.freemem() > 0 && os.uptime() > 0);
assert(process.memoryUsage().rss > 0);
process.env.Nanojs_KEY = 'one';
assert.equal(process.env.NANOJS_KEY, 'one');
process.env.nanojs_key = 'two';
assert.equal(process.env.Nanojs_KEY, 'two');
delete process.env.NANOJS_KEY;
assert(!('nanojs_key' in process.env));
assert.equal(path, win32);
assert.equal(path.posix, posix);
assert.equal(posix.win32, path);
assert.equal(path.sep, '\\');
assert.equal(path.delimiter, ';');
assert.equal(path.resolve('.'), process.cwd());
assert.equal(posix.resolve('.'), process.cwd().replace(/^[A-Za-z]:/, '').replaceAll('\\', '/'));
assert.equal(pathToFileURL('C:\\').href, 'file:///C:/');
assert.equal(fileURLToPath('file://server/share/file'), '\\\\server\\share\\file');
assert.equal(fileURLToPath('file:///tmp/x', { windows: false }), '/tmp/x');
assert.equal(pathToFileURL('/tmp/x', { windows: false }).href, 'file:///tmp/x');
assert.equal(fileURLToPath(import.meta.url), import.meta.filename);
assert.equal(pathToFileURL(import.meta.filename).href, import.meta.url);
assert(!import.meta.filename.startsWith('\\\\?\\'));
const base = path.join(import.meta.dirname, 'sub folder');
const href = pathToFileURL(path.join(base, 'dep.mjs'));
assert.equal((await import(href.href)).token, token);
const req = createRequire(import.meta.filename);
assert.equal(req('path'), path);
assert.equal(req('pkg'), 42);
assert.deepEqual(req('.\\sub folder\\dep.cjs'), [base, path.join(base, 'dep.cjs')]);
assert.equal(createRequire(import.meta.url)('./sub folder/dep.cjs'), req(path.join(base, 'dep.cjs')));
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[test]
fn windows_file_types_and_positioned_io() {
    run_node_fixture(
        "windows files",
        r#"
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const name = path.join(import.meta.dirname, '中文 #%.txt');
const { O_CREAT, O_EXCL, O_RDWR } = fs.constants;
assert.deepEqual([O_CREAT, O_EXCL, O_RDWR], [256, 1024, 2]);
const fd = fs.openSync(name, O_CREAT | O_EXCL | O_RDWR);
try {
    fs.writeSync(fd, Buffer.from('abc'));
    fs.writeSync(fd, Buffer.from('X'), 0, 1, 1);
    const data = Buffer.alloc(1);
    assert.equal(fs.readSync(fd, data, 0, 1, 0), 1);
    assert.equal(data.toString(), 'a');
    fs.writeSync(fd, Buffer.from('d'));
    assert(fs.fstatSync(fd).isFile());
} finally { fs.closeSync(fd); }
assert(fs.statSync(import.meta.dirname).isDirectory());
assert(fs.statSync(name).isFile());
assert.equal(fs.realpathSync(name), name);
assert.equal(fs.readFileSync(pathToFileURL(name), 'utf8'), 'aXcd');
assert.throws(() => fs.openSync(name, 'wx'), { code: 'EEXIST' });
assert.throws(() => fs.statSync(name + '.missing'), { code: 'ENOENT', errno: -4058 });
fs.chmodSync(name, 0o444);
try { assert.throws(() => fs.accessSync(name, fs.constants.W_OK), { code: 'EPERM', errno: -4048 }); }
finally { fs.chmodSync(name, 0o666); }
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_async_and_subprocess() {
    run_node_fixture(
        "windows async",
        r#"
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
const file = path.join(import.meta.dirname, 'test data.txt');
await writeFile(file, 'hello');
assert.equal(await readFile(file, 'utf8'), 'hello');
const child = spawnSync(process.execPath, ['-p', '21*2'], { encoding: 'utf8' });
assert.equal(child.status, 0, child.stderr);
assert.equal(child.stdout.trim(), '42');
assert.equal(execSync('echo hello world', { encoding: 'utf8', windowsHide: true }).trim(), 'hello world');
"#,
    );
}

#[test]
fn windows_process_and_descriptor_contract() {
    run_node_fixture(
        "windows descriptors",
        r#"
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
for (const key of ['getuid','geteuid','getgid','getegid','getgroups','setuid','seteuid','setgid','setegid','setgroups','initgroups'])
    assert.equal(process[key], undefined);
assert(process.ppid > 0);
assert.throws(() => process.kill(undefined), {code:'ERR_INVALID_ARG_TYPE'});
assert(process.kill(0, 0));
assert.throws(() => process.kill(0, 'unknown'), {code:'ERR_UNKNOWN_SIGNAL'});
assert.throws(() => process.kill(0, 987), {code:'EINVAL'});
assert.throws(() => process.execve(process.execPath, []), {code:'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM'});
process.env.TEMP = '\\';
assert.equal(os.tmpdir(), '\\');
process.env.TEMP = 'C:\\test\\';
process.env.TMP = 'C:\\second';
assert.equal(os.tmpdir(), 'C:\\test');
process.env.TEMP = 'C:\\';
assert.equal(os.tmpdir(), 'C:\\');
assert.equal(process.umask(), 0);
assert.equal(process.umask(0o777), 0);
assert.equal(process.umask(0), 0o600);
const file = path.join(import.meta.dirname, 'test.txt');
const fd = fs.openSync(file, 'w', 0o444);
fs.closeSync(fd);
assert.equal(fs.statSync(file).mode & 0o777, 0o444);
fs.chmodSync(file, 0o666);
const read = fs.openSync(file,'r');
try { assert.throws(() => fs.writeSync(read, 'x'), {code:'EBADF',errno:-4083}); }
finally { fs.closeSync(read); }
assert.equal(fs.writeSync(1, 'ok'), 2);
assert.equal(fs.writeSync(2, 'ok'), 2);
assert.throws(() => fs.readFileSync(import.meta.dirname), {code:'EISDIR'});
assert.throws(() => fs.statSync(file+'?'), {code:'ENOENT',errno:-4058,message:/no such file or directory/});
const iter = Array.prototype[Symbol.iterator];
let joined;
try { Array.prototype[Symbol.iterator]=null; joined=path.join('one','two'); }
finally { Array.prototype[Symbol.iterator]=iter; }
assert.equal(joined, 'one\\two');
"#,
    );
}

#[cfg(feature = "wasm")]
#[test]
fn windows_wasi_command_releases_preopens() {
    run_node_fixture(
        "windows wasi",
        r#"
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {WASI} from 'node:wasi';
const dir = import.meta.dirname + '\\preopen';
fs.mkdirSync(dir);
const wasi = new WASI({version:'preview1', preopens:{'/test':dir}});
const memory = new WebAssembly.Memory({initial:1});
assert.equal(wasi.start({exports:{memory,_start(){wasi.wasiImport.proc_exit(7)}}}),7);
fs.rmdirSync(dir);
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_worker_paths_stack_and_datagram_errors() {
    let dir = TempDir::new("windows worker stack");
    dir.write("worker.cjs", "function run(n){return n ? run(n-1)+1 : 0} require('worker_threads').parentPort.postMessage(run(1000))");
    let entry = dir.write(
        "sub/main.mjs",
        r#"
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import dgram from 'node:dgram';
function run(n){return n ? run(n-1)+1 : 0}
assert.equal(run(1000),1000);
process.chdir(import.meta.dirname);
const worker = new Worker('..\\worker.cjs');
assert.deepEqual(await once(worker,'message'),[1000]);
const s = dgram.createSocket('udp4');
try {
    const error = await new Promise(resolve => s.send(Buffer.alloc(65536), 1, '127.0.0.1',resolve));
    assert.equal(error.code,'EMSGSIZE');
    assert.equal(error.errno,-4065);
} finally { s.close(); }
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[test]
fn windows_permission_namespaces() {
    let dir = TempDir::new("permission");
    let file = dir.write(
        "entry.cjs",
        r#"
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const resource=path.join(__dirname,'denied.txt');
assert(process.permission.has('fs.read',path.toNamespacedPath(__filename)));
assert.throws(()=>process.chdir('missing'),{code:'ERR_ACCESS_DENIED',resource:'missing'});
assert.throws(()=>fs.realpathSync('missing'),{code:'ERR_ACCESS_DENIED',resource:path.resolve('missing')});
assert.throws(()=>fs.realpathSync.native('missing'),{code:'ERR_ACCESS_DENIED',resource:path.toNamespacedPath('missing')});
assert.throws(()=>process.report.writeReport('./denied.json'),
    {code:'ERR_ACCESS_DENIED',resource:'./denied.json'});
assert.throws(()=>process.report.writeReport(),
    {code:'ERR_ACCESS_DENIED',resource:process.cwd()});
assert.throws(()=>fs.openSync(__filename,0x40),{code:'ERR_ACCESS_DENIED'});
assert.throws(()=>fs.writeFileSync(resource,'denied'),
    {code:'ERR_ACCESS_DENIED',resource:path.toNamespacedPath(resource)});
"#,
    );
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--permission")
        .arg(&file)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "async-io")]
#[test]
fn windows_import_parent_url() {
    let dir = TempDir::new("trace");
    let file = dir.write(
        "entry.cjs",
        r#"
const trace=require("node:diagnostics_channel").tracingChannel("module.import");
const expected=require("node:url").pathToFileURL(__filename).href;
const assert=require("node:assert/strict");
let actual;
trace.subscribe({start(e){actual=e.parentURL}});
import("http").then(()=>assert.equal(actual,expected));
"#,
    );
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "async-io")]
#[test]
fn windows_spawn_safety_environment_and_signals() {
    run_node_fixture(
        "windows child",
        r#"
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
assert.throws(()=>spawn(process.execPath,[],{stdio:[{}]}),{code:"ERR_INVALID_ARG_VALUE"});
for (const file of ['missing.CmD','missing.BAT','missing.cmd .']) {
    assert.throws(()=>spawn(file),{code:'EINVAL',errno:-4071});
    assert.equal(spawnSync(file).error.code,'EINVAL');
}
const r=spawnSync(process.execPath,['-p','process.env.DUP'],{env:{dup:'lower',DUP:'upper'},encoding:'utf8'});
assert.equal(r.stdout.trim(),'upper');
assert.throws(()=>spawn(process.execPath,[],{uid:0}),{code:'ENOTSUP'});
assert.equal(spawnSync(process.execPath,[],{gid:0}).error.code,'ENOTSUP');
assert.equal(spawnSync('missing-command.exe').error.errno,-4058);
assert.equal(spawnSync(process.execPath,[],{cwd:'missing-folder'}).error.code,'ENOENT');
assert.equal(spawnSync(process.execPath,['-e','process.abort()']).status,134);
const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)']);
const exit=once(c,'exit');
assert(c.kill(0));
assert(c.kill('SIGTERM'));
assert.deepEqual(await exit,[null,'SIGTERM']);
assert.equal(c.kill(),false);
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_directory_links_and_volume_space() {
    run_node_fixture(
        "windows link",
        r#"
import fs from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';
const dir=path.join(import.meta.dirname,'dir');
const link=dir+'-link';
fs.mkdirSync(dir);
fs.symlinkSync(dir,link,'junction');
assert.equal(fs.realpathSync(link),dir);
assert(fs.lstatSync(link).isSymbolicLink());
fs.unlinkSync(link);
assert(fs.existsSync(dir));
const stats=fs.statfsSync(dir);
assert(stats.bsize>0 && stats.blocks>0 && stats.bfree>=stats.bavail);
assert.equal((await fs.promises.statfs(dir,{bigint:true})).blocks,BigInt(stats.blocks));
assert.throws(()=>fs.statfsSync(link),{code:'ENOENT'});
try {
    await fs.promises.symlink(dir,link,'dir');
} catch(e) {assert.equal(e.code,'EPERM');}
if (fs.existsSync(link)) {
    assert.equal(fs.realpathSync(link),dir);
    fs.unlinkSync(link);
    const deep=path.join(dir,...Array(30).fill('1234567890'));
    fs.mkdirSync(deep,{recursive:true});
    fs.symlinkSync(deep,link,'dir');
    assert.equal(fs.readlinkSync(link),deep);
    assert.equal(fs.realpathSync(link),deep);
    fs.unlinkSync(link);
    const file=path.join(deep,'file');
    fs.writeFileSync(file,'linked');
    await fs.promises.symlink(file,link,'file');
    assert.equal(await fs.promises.readlink(link),file);
    assert.equal(fs.readFileSync(link,'utf8'),'linked');
    fs.unlinkSync(link);
    fs.symlinkSync('relative',link,'file');
    assert.equal(fs.readlinkSync(link),'relative');
    fs.unlinkSync(link);
}
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_package_run() {
    let dir = TempDir::new("windows run");
    dir.write(
        "package.json",
        r#"{"scripts":{"check":"echo %NODE_RUN_SCRIPT_NAME%"}}"#,
    );
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .current_dir(dir.path())
        .args(["--run", "check"])
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out).trim(), "check");
}

#[cfg(feature = "async-io")]
#[test]
fn windows_watch_lifecycle() {
    run_node_fixture(
        "windows watch",
        r#"
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {once} from 'node:events';
const dir=import.meta.dirname;
assert.throws(()=>fs.watch(dir+'\\missing'),{code:'ENOENT'});
const w=fs.watch(dir);
assert(w.hasRef());
assert(!w.unref().hasRef());
w.ref();
const event=once(w,'change');
fs.writeFileSync(dir+'\\change.txt','test');
const [type,name]=await event;
assert.equal(name,'change.txt');
assert.equal(type,'rename');
const closed=once(w,'close');
w.close();w.close();
await closed;
const a=new AbortController();
const it=fs.promises.watch(dir,{signal:a.signal});
const pending=it.next();
a.abort();
await assert.rejects(pending,{code:'ABORT_ERR'});
fs.watch(dir,{persistent:false});
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_network_handle_errors() {
    run_node_fixture(
        "windows handle errors",
        r#"
import net from 'node:net';
import {MessageChannel} from 'node:worker_threads';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const channel=new MessageChannel();
let server=net.createServer();
server.listen(0,'127.0.0.1');
await once(server,'listening');
try {
    const address=server.address();
    const incoming=once(channel.port2,'message');
    channel.port1.postMessage(server,[server]);
    assert(!server.listening);
    [server]=await incoming;
    assert.deepEqual(server.address(),address);
    const client=net.connect(server.address().port,'127.0.0.1');
    await once(client,'connect');
    const failed=once(client,'error');
    client._handle.close();
    client.write('closed');
    assert.equal((await failed)[0].code,'EPIPE');
} finally {
    channel.port1.close();
    channel.port2.close();
    server.close();
}
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_named_pipe_io() {
    run_node_fixture(
        "windows named pipe",
        r#"
import net from 'node:net';
import assert from 'node:assert/strict';
import {once} from 'node:events';
const pipe='\\\\.\\pipe\\nanojs-check-'+process.pid;
const server=net.createServer(s=>s.once('data',d=>s.write(d)));
server.listen(pipe);
await once(server,'listening');
assert.equal(server.address(),pipe);
const client=net.connect(pipe);
await once(client,'connect');
client.write('hello');
assert.equal(String((await once(client,'data'))[0]),'hello');
client.destroy();
await new Promise(resolve=>server.close(resolve));
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_fork_ipc() {
    let dir = TempDir::new("windows ipc");
    dir.write(
        "child.cjs",
        "process.on('message', data=>process.send(data,()=>process.disconnect()))",
    );
    dir.write("exit.cjs", "process.send('ready'); process.exit(0)");
    let entry = dir.write(
        "entry.mjs",
        r#"
import {fork} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const exiting=fork(new URL('./exit.cjs',import.meta.url));
const done=once(exiting,'close');
assert.equal((await once(exiting,'message'))[0],'ready');
assert.deepEqual(await done,[0,null]);
for (const serialization of ['json','advanced']) {
    const child=fork(new URL('./child.cjs',import.meta.url),[],{serialization});
    const closed=once(child,'close');
    const message=once(child,'message');
    const payload={v:'x'.repeat(100000)};
    child.send(payload);
    assert.deepEqual((await message)[0],payload);
    assert.deepEqual(await closed,[0,null]);
}
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "async-io")]
#[test]
fn windows_watch_permission_filter() {
    let dir = TempDir::new("watch permission");
    let root = dir.path().join("new");
    let entry = dir.write(
        "entry.cjs",
        r#"
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, 'new');
fs.mkdirSync(root);
const denied = path.join(root, 'secret');
const allowed = path.join(root, 'visible');
assert(!process.permission.has('fs.read', denied));
const leaked = [];
require('node:diagnostics_channel').subscribe('node:permission-model:fs', ({resource})=>{
    if (resource?.includes('secret')) leaked.push('diagnostics');
});
const watcher = fs.watch(root, {recursive:true,ignore(name) {
    if (name === 'secret') leaked.push('ignore');
    return false;
}}, (_,name)=>{
    if (name === 'secret') leaked.push('listener');
    if (name === 'visible') {
        watcher.close();
        assert.deepEqual(leaked,[]);
        console.log('visible');
    }
});
const timer=setTimeout(()=>{watcher.close();assert.fail('missing permitted event')},5000);
watcher.on('close',()=>clearTimeout(timer));
fs.writeFileSync(denied,'no');
fs.writeFileSync(allowed,'yes');
"#,
    );
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--permission")
        .arg("--allow-fs-write=*")
        .arg(format!("--allow-fs-read={}", root.display()))
        .arg(format!(
            "--allow-fs-read={}",
            root.join("visible").display()
        ))
        .arg(&entry)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out).trim(), "visible");
}

#[cfg(feature = "async-io")]
#[test]
fn windows_stdout_broken_pipe() {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let mut child = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args([
            "-e",
            r#"
const assert=require('node:assert/strict');
process.stdout.on('error',e=>{
    assert.equal(e.code,'EPIPE');
    assert.equal(require('node:util').getSystemErrorName(e.errno),'EPIPE');
    assert.equal(e.syscall,'write');
    console.error('broken');
});
assert.equal(require('node:fs').readSync(0,Buffer.alloc(1),0,1,null),1);
process.stdout.write('message');
"#,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    drop(child.stdout.take());
    child.stdin.take().unwrap().write_all(b"ready").unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    assert!(stderr(&out).contains("broken"), "{}", stderr(&out));
}

#[cfg(feature = "async-io")]
#[test]
fn windows_cluster_shared_bind() {
    let dir = TempDir::new("cluster");
    let entry = dir.write(
        "entry.cjs",
        r#"
const cluster=require('node:cluster');
const assert=require('node:assert/strict');
const net=require('node:net');
if(cluster.isPrimary){
    const worker=cluster.fork();
    worker.on('listening',({port})=>{
        const c=net.connect(port,'127.0.0.1');
        c.once('data',data=>{
            assert.equal(String(data),'worker');
            c.destroy();
        });
    });
    worker.on('exit',code=>{assert.equal(code,0);console.log('done')});
}else{
    const server=net.createServer(s=>{
        s.end('worker');
        server.close(()=>process.disconnect());
    });
    server.listen(0,'127.0.0.1');
}
"#,
    );
    for policy in ["none", "rr"] {
        let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
            .env("NODE_CLUSTER_SCHED_POLICY", policy)
            .arg(&entry)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", stderr(&out));
        assert_eq!(stdout(&out).trim(), "done");
    }
}

#[cfg(feature = "async-io")]
#[test]
fn windows_child_redirect_retains_parent_pipe() {
    run_node_fixture(
        "shared child stdin",
        r#"
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
const sink=spawn(process.execPath,['-e','process.stdin.pipe(process.stdout)']);
const closed=once(sink,'close');
let received='';
sink.stdout.on('data',chunk=>received+=chunk);
for (const name of ['a','b']) {
    const source=spawn(process.execPath,['-e','console.log("'+name+'")'],
        {stdio:['ignore',sink.stdin,'inherit']});
    assert.deepEqual(await once(source,'close'),[0,null]);
}
sink.stdin.end('c\n');
assert.deepEqual(await closed,[0,null]);
assert.equal(received.replace(/\r/g,''),'a\nb\nc\n');
"#,
    );
}

#[test]
fn windows_process_priority_and_open_flags() {
    run_node_fixture(
        "windows priority",
        r#"
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
assert.equal(os.getPriority(0),os.getPriority(process.pid));
os.setPriority(12);
assert.equal(os.getPriority(),os.constants.priority.PRIORITY_BELOW_NORMAL);
for (const fn of [()=>os.getPriority(-1),()=>os.setPriority(-1,0)]) {
    assert.throws(fn,e=>e.code==='ERR_SYSTEM_ERROR'&&e.info.code==='ESRCH'&&e.info.errno===-4040);
}
for(const flag of ['O_NOATIME','O_NOCTTY','O_NONBLOCK','O_DIRECTORY','O_NOFOLLOW'])
    assert(!Object.hasOwn(fs.constants,flag));
"#,
    );
}

#[cfg(feature = "winter-tc")]
#[test]
fn windows_fetch_reports_socket_code() {
    let socket = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = socket.local_addr().unwrap().port();
    drop(socket);
    run_node_fixture(
        "fetch socket failure",
        &format!(
            r#"
import assert from 'node:assert/strict';
await assert.rejects(fetch('http://127.0.0.1:{port}/'),error=>
    /ECONNREFUSED: connection refused/.test(error.message) ||
    /ECONNREFUSED: connection refused/.test(error.cause?.message));
"#
        ),
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_self_signals_and_watch_teardown() {
    let dir = TempDir::new("watch lifecycle");
    dir.write("hooks.cjs",r#"
exports.globalSetup=()=>{ console.log('setup'); process.on('message',()=>process.kill(process.pid,'SIGINT')); };
exports.globalTeardown=()=>console.log('teardown');
"#);
    dir.write("watched.cjs", "require('node:test')('initial',()=>{})");
    let entry=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
const received=once(process,'SIGTERM');
assert(process.kill(process.pid,'SIGTERM'));
assert.deepEqual(await received,['SIGTERM',15]);
const child=spawn(process.execPath,['--watch','--test','--test-isolation=none','--test-reporter=tap','--test-global-setup=hooks.cjs','watched.cjs'],{cwd:import.meta.dirname,stdio:['ignore','pipe','inherit','ipc']});
let text='',step=0;
const deadline=setTimeout(()=>{child.kill();assert.fail('watch did not finish: '+text)},12000);
child.stdout.on('data',chunk=>{
    text+=chunk;
    if (!step && text.includes('ok 1 - initial')) {
        step++;
        fs.writeFileSync(import.meta.dirname+'\\watched.cjs',"require('node:test')('changed',()=>{})");
    }
    if(step===1 && text.includes('ok 1 - changed')){step++;child.send('stop');}
});
const [code]=await once(child,'close');
clearTimeout(deadline);
assert.equal(code,0,text);
assert.equal(step,2,text);
assert.equal(text.match(/^setup$/gm)?.length,1,text);
assert.equal(text.match(/^teardown$/gm)?.length,1,text);
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "async-io")]
#[test]
fn windows_dns_uses_active_adapters() {
    let configured: Vec<_> = ipconfig::get_adapters()
        .unwrap()
        .into_iter()
        .filter(|a| a.oper_status() == ipconfig::OperStatus::IfOperStatusUp)
        .flat_map(|a| a.dns_servers().to_vec())
        .filter(|ip| !ip.is_unspecified() && !ip.is_multicast())
        .map(|ip| ip.to_string())
        .collect();
    run_node_fixture(
        "resolver config",
        &format!(
            r#"
import assert from 'node:assert/strict';
import dns from 'node:dns';
const configured={configured:?};
const defaults=dns.getServers();
if(configured.length) assert.deepEqual(new Set(defaults),new Set(configured));
const resolver=new dns.Resolver();
resolver.setServers(['127.0.0.1:5353']);
assert.deepEqual(resolver.getServers(),['127.0.0.1:5353']);
assert.deepEqual(dns.getServers(),defaults);
"#
        ),
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_parallel_child_stdin_progress() {
    let dir = TempDir::new("stdio progress");
    let entry = dir.write(
        "run.mjs",
        r#"
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
await Promise.all([[],['-'],[]].map(async args=>{
    const child=spawn(process.execPath,args);
    let text='';
    child.stdout.on('data',data=>text+=data);
    child.stderr.resume();
    const done=once(child,'close');
    const timeout=setTimeout(()=>child.kill(),8000);
    await once(child,'spawn');
    child.stdin.end('console.log(process.pid)');
    const [status]=await done;
    clearTimeout(timeout);
    assert.equal(status,0);
    assert.equal(text.trim(),String(child.pid));
}));
"#,
    );
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .env("BLOCKING_MAX_THREADS", "1")
        .arg(entry)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "async-io")]
#[test]
fn windows_session_shutdown_with_pending_handshake_data() {
    let dir = TempDir::new("session close");
    dir.write("key", include_str!("../fixtures/tls/localhost.key"));
    dir.write("cert", include_str!("../fixtures/tls/localhost.pem"));
    let entry=dir.write("run.mjs",r#"
import http2 from 'node:http2';
import tls from 'node:tls';
import fs from 'node:fs';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const h2=http2.createServer();
const credentials={key:fs.readFileSync(import.meta.dirname+'/key'),cert:fs.readFileSync(import.meta.dirname+'/cert')};
const secure=tls.createServer(credentials,s=>s.resume());
for(const s of [h2,secure]){s.listen(0,'127.0.0.1');await once(s,'listening');}
for(let i=0;i<5;i++){
    const session=http2.connect('http://127.0.0.1:'+h2.address().port);
    await once(session,'connect');
    const closed=once(session,'close');
    session.close();
    await closed;
    const c=tls.connect({port:secure.address().port,host:'127.0.0.1',rejectUnauthorized:false});
    await once(c,'secureConnect');
    const done=once(c,'close');
    c.destroy();
    await done;
}
await Promise.all([h2,secure].map(s=>new Promise(resolve=>s.close(resolve))));
assert(!h2.listening && !secure.listening);
const draining=tls.createServer(credentials);
draining.listen(0,'127.0.0.1');
await once(draining,'listening');
const peer=once(draining,'secureConnection');
const client=tls.connect({port:draining.address().port,host:'127.0.0.1',rejectUnauthorized:false});
client.resume();
const [accepted]=await peer;
const drained=new Promise(resolve=>draining.close(resolve));
accepted.destroy();
await drained;
assert.equal(draining.listening,false);
client.destroy();
const server=http2.createServer();
server.listen(0,'127.0.0.1');
await once(server,'listening');
const url='http://127.0.0.1:'+server.address().port;
const clients=Array.from({length:6},()=>http2.connect(url));
const allClosed=Promise.all(clients.map(client=>once(client,'close')));
let connected=0;
for(const client of clients) client.once('connect',()=>{
    client.close();
    if(++connected===clients.length) server.close();
});
await allClosed;
assert.equal(connected,clients.length);
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[test]
fn windows_network_interfaces() {
    run_node_fixture(
        "windows interfaces",
        r#"
import os from 'node:os';
import assert from 'node:assert/strict';
const ips=Object.values(os.networkInterfaces()).flat();
assert(ips.some(i=>i.address==='127.0.0.1'&&i.internal&&i.family==='IPv4'));
for(const i of ips){
    assert(i.cidr.startsWith(i.address+'/'));
    assert(i.netmask);
    if(i.family==='IPv6') assert(Number.isInteger(i.scopeid));
}
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_pipe_queue() {
    run_node_fixture(
        "windows queued pipe connections",
        r#"
import net from 'node:net';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const pipe='\\\\.\\pipe\\queue-'+process.pid;
const server=net.createServer(s=>s.write('hello'));
server.listen(pipe);
await once(server,'listening');
await Promise.all(Array.from({length:8},async()=>{
    const c=net.connect(pipe);
    assert.equal(String((await once(c,'data'))[0]),'hello');
    c.destroy();
}));
await new Promise(resolve=>server.close(resolve));
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_child_exit_race() {
    run_node_fixture(
        "windows child signal identity",
        r#"
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
for (const [signal,expected] of [['SIGQUIT','SIGQUIT'],['SIGHUP','SIGKILL'],['SIGBREAK','SIGKILL']]) {
    const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)']);
    const closed=once(c,'close');
    assert(c.kill(0));
    assert.throws(()=>c.kill('SIGWINCH'),{code:'ENOSYS'});
    assert(c.kill(0));
    assert(c.kill(signal));
    assert.deepEqual(await closed,[null,expected]);
    assert.equal(c.kill(0),false);
}
const c=spawn(process.execPath,['-e','process.exit(37)']);
const closed=once(c,'close');
await once(c.stdout,'end');
assert.deepEqual(await closed,[37,null]);
assert.throws(()=>process.kill(c.pid,0),{code:'ESRCH'});
assert.equal(c.kill(),false);
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_tcp_peer_reset() {
    run_node_fixture(
        "windows peer reset",
        r#"
import net from 'node:net';
import http from 'node:http';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const server=net.createServer(s=>s.destroy());
server.listen(0,'127.0.0.1');
await once(server,'listening');
const req=http.get({host:'127.0.0.1',port:server.address().port});
const [err]=await once(req,'error');
assert.equal(err.code,'ECONNRESET');
await new Promise(resolve=>server.close(resolve));
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_ipc_socket_transfer() {
    let dir = TempDir::new("windows socket transfer");
    dir.write(
        "child.cjs",
        r#"
process.on('message',(kind,s)=>{
    if(kind==='stream') s.end('reply');
    if(kind.port) s.send('datagram',kind.port,'127.0.0.1',()=>s.close());
    if(kind==='bound') process.send('return',s,()=>process.disconnect());
});
"#,
    );
    let entry = dir.write(
        "entry.mjs",
        r#"
import {fork} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import net from 'node:net';
import dgram from 'node:dgram';
const host='127.0.0.1';
const child=fork(new URL('./child.cjs',import.meta.url),[],{serialization:'advanced'});
const done=once(child,'close');
const server=net.createServer({pauseOnConnect:true},s=>child.send('stream',s));
server.listen(0,host);
await once(server,'listening');
const c=net.connect(server.address().port,host);
assert.equal(String((await once(c,'data'))[0]),'reply');
c.destroy();
server.close();
const udp=dgram.createSocket('udp4');
udp.bind(0,host);
await once(udp,'listening');
const receiver=dgram.createSocket('udp4');
receiver.bind(0,host);
await once(receiver,'listening');
const received=once(receiver,'message');
child.send({port:receiver.address().port},udp);
const [payload,from]=await received;
assert.equal(String(payload),'datagram');
assert.equal(from.port,udp.address().port);
receiver.close();
udp.close();
const bound=new net.BoundSocket({host});
const addr=bound.address();
const result=once(child,'message');
child.send('bound',bound);
const [tag,other]=await result;
assert.equal(tag,'return');
assert.deepEqual(other.address(),addr);
assert.throws(()=>bound.address(),{code:'ERR_SOCKET_HANDLE_ADOPTED'});
other.close();
assert.deepEqual(await done,[0,null]);
console.log('done');
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out).trim(), "done");
}

#[cfg(feature = "async-io")]
#[test]
fn windows_detached_stdio_ownership() {
    let dir = TempDir::new("detached stdio");
    dir.write(
        "parent.cjs",
        r#"
const {spawn, fork}=require('node:child_process');
const opts={detached:true,stdio:'ignore'};
const c=process.argv[2]==='fork'?fork(require('path').join(__dirname,'grandchild.cjs'),[],opts):
    spawn(process.execPath,['-e','setTimeout(()=>{},5000)'],opts);
console.log(c.pid);
c.unref();
"#,
    );
    dir.write("grandchild.cjs", "setTimeout(()=>{},5000);");
    let entry = dir.write(
        "entry.mjs",
        r#"
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
for (const kind of ['spawn','fork']) {
    const p=spawn(process.execPath,[fileURLToPath(new URL('./parent.cjs',import.meta.url)),kind]);
    const closed=once(p,'close');
    const [data]=await once(p.stdout,'data');
    const pid=Number(String(data).trim());
    assert(pid>0);
    if(kind==='fork') p.kill();
    await closed;
    assert(process.kill(pid,0));
    assert(process.kill(pid));
}
console.log('done');
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "done");
}

#[cfg(feature = "async-io")]
#[test]
fn windows_sync_timeout_with_inherited_stdio() {
    run_node_fixture(
        "windows sync timeout",
        r#"
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
const start=Date.now();
const result=spawnSync(process.execPath,['-e',`
  require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},4000)'],{stdio:'inherit',detached:true});
  console.log('spawned');
`],{timeout:1500,encoding:'utf8',input:'a'.repeat(1024*1024)});
assert.equal(result.error.code,'ETIMEDOUT');
assert.equal(result.stdout.trim(),'spawned');
assert(Date.now()-start<4000);
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_tcp_unspecified_destination() {
    run_node_fixture(
        "windows wildcard destination",
        r#"
import net from 'node:net';
import assert from 'node:assert/strict';
import {once} from 'node:events';
const server=net.createServer(s=>s.end('local'));
server.listen(0,'127.0.0.1');
await once(server,'listening');
const c=net.connect(server.address().port,'0.0.0.0');
assert.equal(String((await once(c,'data'))[0]),'local');
assert.equal(c.remoteAddress,'127.0.0.1');
c.destroy();
await new Promise(resolve=>server.close(resolve));
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_datagram_scopes() {
    run_node_fixture(
        "windows IPv6 scope",
        r#"
import dgram from 'node:dgram';
import os from 'node:os';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const entries=Object.values(os.networkInterfaces()).flat();
if(entries.some(i=>i.family==='IPv6')){
    const local=entries.find(i=>i.address.startsWith('fe80:')&&i.scopeid);
    const s=dgram.createSocket('udp6');
    s.bind(0,local?.address??'::1');
    await once(s,'listening');
    s.setMulticastInterface('::%unassigned-interface');
    assert.throws(()=>s.setMulticastInterface('invalid'),{code:'EINVAL'});
    if(local){
        assert.equal(s.address().address,local.address+'%'+local.scopeid);
        s.setMulticastInterface('::%'+local.scopeid);
    }
    s.close();
}
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_loopback_refusal_releases_socket() {
    run_node_fixture(
        "loopback refusal",
        r#"
import net from 'node:net';
import assert from 'node:assert/strict';
import {once} from 'node:events';
const server=net.createServer();
server.listen(0,'127.0.0.1');
await once(server,'listening');
const port=server.address().port;
await new Promise(resolve=>server.close(resolve));
const c=new net.Socket();
let failures=0;
c.on('error',err=>{assert.equal(err.code,'ECONNREFUSED');failures++});
for(let i=0;i<3;i++){
    const closed=new Promise(resolve=>c.once('close',resolve));
    c.connect(port,'127.0.0.1');
    await closed;
}
assert.equal(failures,3);
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_network_worker_and_pipe_reservation() {
    run_node_fixture(
        "worker transfer and pipe reservation",
        r#"
import {Worker, MessageChannel} from 'node:worker_threads';
import net from 'node:net';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const path='\\\\.\\pipe\\reserved-'+process.pid;
const pipe=new net.BoundSocket({path});
assert.equal(pipe.address(),path);
assert.throws(()=>new net.BoundSocket({path}),{code:'EADDRINUSE'});
const {port1,port2}=new MessageChannel();
assert.throws(()=>port1.postMessage(pipe,[pipe]),{code:'ERR_WORKER_HANDLE_NOT_TRANSFERABLE'});
port1.close();port2.close();
const server=net.createServer(c=>c.end('ready'));
server.listen(pipe);
await once(server,'listening');
const client=net.connect(path);
assert.equal(String((await once(client,'data'))[0]),'ready');
client.destroy();
await new Promise(resolve=>server.close(resolve));
const bound=new net.BoundSocket({host:'127.0.0.1'});
const address=bound.address();
const worker=new Worker("const {parentPort}=require('node:worker_threads');parentPort.on('message',s=>parentPort.postMessage(s,[s]))",{eval:true});
const incoming=once(worker,'message');
worker.postMessage(bound,[bound]);
assert.throws(()=>bound.address(),{code:'ERR_SOCKET_HANDLE_ADOPTED'});
const [moved]=await incoming;
assert.deepEqual(moved.address(),address);
moved.close();
await worker.terminate();
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_cluster_udp_contract() {
    let dir = TempDir::new("cluster udp");
    let entry = dir.write(
        "entry.cjs",
        r#"
const cluster=require('node:cluster'),assert=require('node:assert/strict');
if(cluster.isPrimary){
 const worker=cluster.fork();
 worker.once('error',e=>{assert.equal(e.code,'ENOTSUP');console.log('rejected');worker.kill()});
}else{
 const udp=require('node:dgram');
 const exclusive=udp.createSocket('udp4');
 exclusive.bind({exclusive:true,address:'127.0.0.1',port:0},()=>{
    assert(exclusive.address().port>0);exclusive.close();
    udp.createSocket('udp4').bind({exclusive:false,address:'127.0.0.1',port:0});
 });
}
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out).trim(), "rejected");
}

#[test]
fn windows_debug_port() {
    run_node_fixture(
        "debug port",
        r#"
import assert from 'node:assert/strict';
process.debugPort='4321';
assert.equal(process.debugPort,4321);
assert.throws(()=>process.debugPort=80,RangeError);
assert.equal(process.debugPort,4321);
assert.throws(()=>process.debugPort=Symbol(),TypeError);
process.debugPort=Infinity;
assert.equal(process.debugPort,0);
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_socket_descriptors_and_traffic_class() {
    run_node_fixture(
        "Windows socket descriptors",
        r#"
import assert from 'node:assert/strict';
import net from 'node:net';
import {once} from 'node:events';
for(const fd of [0,2,123456]){
 const server=net.createServer();
 const failure=once(server,'error');
 server.listen({fd});
 assert.equal((await failure)[0].code,'EINVAL');
}
const s=net.createServer(c=>c.resume());
s.listen(0,'127.0.0.1');
await once(s,'listening');
assert.equal(s._handle.fd,-1);
const c=net.connect(s.address().port,'127.0.0.1');
await once(c,'connect');
assert.equal(c._handle.fd,-1);
for (const value of [16,255,63]) c.setTypeOfService(value);
assert(Number.isInteger(c.getTypeOfService()));
assert.throws(()=>c.setTypeOfService(-1),{code:'ERR_OUT_OF_RANGE'});
c.end();
await new Promise(resolve=>s.close(resolve));
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_named_pipe_half_close() {
    run_node_fixture(
        "pipe half close",
        r#"
import assert from 'node:assert/strict';
import net from 'node:net';
import {once} from 'node:events';
const path='\\\\.\\pipe\\duplex-'+process.pid;
const s=net.createServer({allowHalfOpen:true},c=>{
 let count=0;
 c.on('data',chunk=>count+=chunk.length);
 c.on('end',()=>c.end(String(count)));
});
s.listen(path);
await once(s,'listening');
const c=net.connect(path);
let response='';
c.on('data',chunk=>response+=chunk);
c.end(Buffer.alloc(200000));
await once(c,'end');
assert.equal(response,'200000');
await new Promise(resolve=>s.close(resolve));
"#,
    );
}

#[test]
fn windows_file_metadata_and_exclusive_open() {
    run_node_fixture(
        "file metadata",
        r#"
import fs from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';
const dir=path.join(import.meta.dirname,'work');
assert.equal(fs.mkdirSync(dir,{recursive:true}),path.toNamespacedPath(dir));
const file=path.join(dir,'f');
fs.writeFileSync(file,'data');
for(const chown of [fs.chownSync,fs.lchownSync]){
 chown(file,-1,-1);
 assert.throws(()=>chown(file+'.missing',-1,-1),{code:'ENOENT'});
 assert.throws(()=>chown(file,123,-1),{code:'ENOSYS'});
}
const fd=fs.openSync(file,fs.constants.O_RDWR|0x10000000);
try{
 fs.fchownSync(fd,-1,-1);
 assert.throws(()=>fs.openSync(file,'r'),{code:'EBUSY'});
 assert.throws(()=>fs.rmSync(dir,{recursive:true,maxRetries:1,retryDelay:1}),{code:'EPERM',syscall:'rm'});
}finally{fs.closeSync(fd)}
assert.throws(()=>fs.fchownSync(fd,-1,-1),{code:'EBADF'});
assert.throws(()=>fs.mkdirSync(path.join(file,'sub'),{recursive:true}),{code:'ENOTDIR'});
assert.throws(()=>fs.rmdirSync(file,{recursive:true}),{code:'ENOENT'});
const folder=fs.openSync(dir,'r+');
try{
 fs.futimesSync(folder,1200000000,1200000001);
 fs.fsyncSync(folder);
 assert.equal(fs.fstatSync(folder).mtimeMs,1200000001000);
}finally{fs.closeSync(folder)}
fs.rmSync(dir,{recursive:true});
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_stream_handle_validation() {
    run_node_fixture(
        "handle validation",
        r#"
import fs from 'node:fs';
import assert from 'node:assert/strict';
for(const create of [fs.createReadStream,fs.createWriteStream]){
 for(const [windowsHandle,code] of [[3,'ERR_INVALID_ARG_TYPE'],[-1n,'ERR_OUT_OF_RANGE'],[1n<<64n,'ERR_OUT_OF_RANGE'],[2n,'ERR_NANOJS_UNSUPPORTED']])
 assert.throws(()=>create(null,{windowsHandle}),{code});
 assert.throws(()=>create(null,{windowsHandle:1n,fd:2}),{code:'ERR_INCOMPATIBLE_OPTION_PAIR'});
 assert.throws(()=>create(null,{windowsHandle:1n,fs:{}}),{code:'ERR_METHOD_NOT_IMPLEMENTED'});
}
"#,
    );
}

#[test]
fn windows_os_product_name() {
    run_node_fixture(
        "os version",
        r#"
import assert from 'node:assert/strict';
import os from 'node:os';
assert.ok(os.version().trim().length>0);
"#,
    );
}

#[test]
fn windows_option_diagnostics() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args(["--use-openssl-ca", "--use-bundled-ca"])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stderr.ends_with(b"\r\n"));
}
#[cfg(feature = "async-io")]
#[test]
fn windows_virtual_loader_isolation() {
    let dir = TempDir::new("virtual modules");
    let hook=dir.write("hooks.mjs",r#"
export function resolve(name,context,next){
 if (name.startsWith("file:///virtual/")) return {url:name,shortCircuit:true};
 return next(name);
}
export function load(url,context,next){
 if (url.startsWith("file:///virtual/")) return {format:'module',source:'export default import.meta.url',shortCircuit:true};
 return next(url);
}"#);
    let app = dir.write(
        "main.cjs",
        r#"
const assert=require('node:assert/strict');
(async()=>{
 const url='file:///virtual/example.mjs';
 assert.equal((await import(url)).default,url);
 await assert.rejects(new ShadowRealm().importValue(url,'default'),TypeError);
 console.log('isolated');
})();
"#,
    );
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args(["--experimental-shadow-realm", "--experimental-loader"])
        .arg(hook)
        .arg(app)
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "isolated");
}

#[cfg(feature = "async-io")]
#[test]
fn windows_named_pipe_access() {
    run_node_fixture(
        "pipe access",
        r#"
import assert from 'node:assert/strict';
import net from 'node:net';
import {once} from 'node:events';
const path='\\\\.\\pipe\\access-'+process.pid;
for(const options of [{readableAll:true},{writableAll:true},{readableAll:true,writableAll:true}]){
 const s=net.createServer(c=>c.end('ok'));
 s.listen({path,...options});
 await once(s,'listening');
 for(let i=0;i<2;i++){
  const c=net.connect(path);
  assert.equal(String((await once(c,'data'))[0]),'ok');
  c.destroy();
 }
 await new Promise(resolve=>s.close(resolve));
}
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_fork_duplex_descriptors() {
    let dir = TempDir::new("duplex descriptors");
    let app=dir.write("main.cjs",r#"
const assert=require('node:assert/strict');
const net=require('node:net');
if(process.send){
 const s=new net.Socket({fd:4});
 assert.equal(process.env.NANOJS_IPC_PIPES,undefined);
 assert.throws(()=>new net.Socket({fd:4}));
 s.on('data',buf=>s.write(buf));
 process.on('disconnect',()=>s.destroy());
}else{
 const child=require('child_process').fork(__filename,[],{stdio:['ignore','ignore','inherit','ipc','pipe']});
 const s=child.stdio[4];
 s.once('data',data=>{
    assert.equal(data.toString(),'echo');
    child.disconnect();
 });
 child.on('exit',code=>{assert.equal(code,0);console.log("done")});
 s.write('echo');
}
"#);
    let output = run(&app);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "done");
}

#[cfg(feature = "async-io")]
#[test]
fn windows_socket_half_open_state() {
    run_node_fixture(
        "socket EOF state",
        r#"
import net from 'node:net';
import assert from 'node:assert/strict';
import {once} from 'node:events';
const s=net.createServer({allowHalfOpen:true},c=>{
 c.resume();
 c.once('end',()=>{
  assert.equal(c.readyState,'writeOnly');
  c.end('reply');
  assert.equal(c.readyState,'closed');
 });
});
s.listen(0,'127.0.0.1');
await once(s,'listening');
const c=net.connect(s.address().port,'127.0.0.1');
await once(c,'connect');
c.end();
assert.equal(c.readyState,'readOnly');
assert.equal(String((await once(c,'data'))[0]),'reply');
await new Promise(resolve=>s.close(resolve));
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_descriptor_reuse() {
    run_node_fixture(
        "descriptor reuse",
        r#"
import fs from 'node:fs';
import assert from 'node:assert/strict';
const first=fs.openSync(import.meta.filename);
const second=fs.openSync(import.meta.filename);
fs.closeSync(first);
const next=fs.openSync(import.meta.filename);
assert.equal(first,next);
assert.notEqual(second,next);
fs.closeSync(next);
fs.closeSync(second);
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_source_locations() {
    run_node_fixture(
        "source locations",
        r#"
import assert from 'node:assert/strict';
assert.throws(()=>{assert.ok(false);},e=>e.message.includes('assert.ok(false)'));
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_child_socket_output() {
    run_node_fixture(
        "socket redirection",
        r#"
import {spawn} from 'node:child_process';
import net from 'node:net';
import assert from 'node:assert/strict';
import {once} from 'node:events';
const server=net.createServer(c=>{
 const child=spawn(process.execPath,['-e',"process.stdout.write('hello')"],{stdio:['ignore',c,'ignore']});
 assert.equal(child.stdout,null);
 child.on('close',code=>{assert.equal(code,0);c.end('!')});
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const c=net.connect(server.address().port,'127.0.0.1');
let result='';
c.on('data',data=>result+=data);
await once(c,'end');
assert.equal(result,'hello!');
await new Promise(resolve=>server.close(resolve));
"#,
    );
}

#[test]
fn windows_date_zone_changes() {
    run_node_fixture(
        "windows timezone",
        r#"
import assert from 'node:assert/strict';
const winter=new Date('2025-01-01T00:00:00Z');
process.env.TZ='America/New_York';
assert.equal(winter.getTimezoneOffset(),300);
assert.equal(new Date('2025-07-01T00:00:00Z').getTimezoneOffset(),240);
assert.equal(new Date(2025,2,9,2,30).toISOString(),'2025-03-09T07:30:00.000Z');
assert.equal(new Date(2025,10,2,1,30).toISOString(),'2025-11-02T05:30:00.000Z');
process.env.TZ='Asia/Kolkata';
assert.equal(winter.getTimezoneOffset(),-330);
assert.match(new Intl.DateTimeFormat().resolvedOptions().timeZone,/^Asia\/(?:Kolkata|Calcutta)$/);
process.env.TZ='UTC';
assert.equal(winter.getTimezoneOffset(),0);
"#,
    );
}

#[test]
fn windows_package_and_glob_paths() {
    let dir = TempDir::new("package and glob paths");
    dir.write("pkg/package.json", "{}");
    dir.write("pkg/dep.cjs", "module.exports = 7;");
    let app=dir.write("main.cjs",r#"
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {createRequire,findPackageJSON}=require('node:module');
const {pathToFileURL}=require('node:url');
const file=path.join(__dirname,'pkg','dep.cjs');
assert.equal(createRequire(__dirname+'/pkg/root.js')('./dep.cjs'),7);
assert.equal(findPackageJSON(pathToFileURL(file)),path.toNamespacedPath(path.join(__dirname,'pkg','package.json')));
assert.deepEqual(fs.globSync(path.join(__dirname,'pkg','*.cjs')),[file]);
"#);
    let output = run(&app);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "async-io")]
#[test]
fn windows_directory_http2_response() {
    run_node_fixture(
        "HTTP2 directory",
        r#"
import http2 from 'node:http2';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const server=http2.createServer();
server.on('stream',s=>s.respondWithFile(import.meta.dirname,{},{
 onError(e){
    assert.equal(e.code,'ERR_HTTP2_SEND_FILE');
    s.respond({':status':400});
    s.end();
 }
}));
server.listen(0,'127.0.0.1');
await once(server,'listening');
const client=http2.connect('http://127.0.0.1:'+server.address().port);
const req=client.request();
const response=once(req,'response');
req.end();
assert.equal((await response)[0][':status'],400);
req.resume();
await once(req,'end');
client.close();
server.close();
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_script_arguments() {
    let dir = TempDir::new("script args");
    dir.write("package.json", r#"{"scripts":{"go":"args.cmd"}}"#);
    dir.write("args.cmd", "@echo off\r\necho %~1\r\necho %~2\r\n");
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .current_dir(dir.path())
        .args(["--run", "go", "--", "two words", "last"])
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(
        stdout(&output).lines().collect::<Vec<_>>(),
        ["two words", "last"]
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_hook_failure_is_not_reentrant() {
    let output=std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args(["-e","require('node:async_hooks').createHook({init(){throw null}}).enable();Promise.resolve()"]).output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(stderr(&output).lines().count(), 1, "{}", stderr(&output));
}

#[test]
fn windows_realpath_preserves_drive_root() {
    run_node_fixture(
        "drive roots",
        r#"
import path from 'node:path';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const root=path.parse(process.cwd()).root;
assert.equal(fs.realpathSync(root).toLowerCase(),root.toLowerCase());
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_cluster_shared_pipe() {
    let dir = TempDir::new("cluster pipe");
    let entry = dir.write(
        "entry.cjs",
        r#"
const cluster=require('node:cluster');
const net=require('node:net');
const assert=require('node:assert/strict');
const {once}=require('node:events');
if(cluster.isPrimary){
 (async()=>{
  cluster.schedulingPolicy=cluster.SCHED_NONE;
  const pipe='\\\\.\\pipe\\cluster-share-'+process.pid;
  const workers=[cluster.fork({pipe}),cluster.fork({pipe})];
  await Promise.all(workers.map(w=>once(w,'listening')));
  const c=net.connect(pipe);
  assert.equal(String((await once(c,'data'))[0]),'hello');
  c.destroy();
  await Promise.all(workers.map(w=>{
    const exit=once(w,'exit');
    w.disconnect();
    return exit.then(([code])=>assert.equal(code,0));
  }));
  console.log('closed');
 })();
}else{
 net.createServer(c=>c.end('hello')).listen(process.env.pipe);
}
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out).trim(), "closed");
}

#[cfg(all(feature = "async-io", target_arch = "x86_64", target_env = "msvc"))]
#[test]
fn windows_nested_async_contexts() {
    run_node_fixture(
        "async context nesting",
        r#"
import {AsyncLocalStorage,AsyncResource,executionAsyncId} from 'node:async_hooks';
import assert from 'node:assert/strict';
const store=new AsyncLocalStorage();
function enter(depth){
    if(depth)store.run(depth,enter,depth-1);
    assert.equal(store.getStore(),depth===1000?undefined:depth+1);
}
enter(1000);
function scope(depth){
    const r=new AsyncResource('scope');
    r.runInAsyncScope(()=>{
        if(depth)scope(depth-1);
        assert.equal(executionAsyncId(),r.asyncId());
    });
}
scope(1000);
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_rebind_pipe_with_live_connection() {
    run_node_fixture(
        "rebind pipe",
        r#"
import net from 'node:net';
import assert from 'node:assert/strict';
import {once} from 'node:events';
const path='\\\\.\\pipe\\rebind-'+process.pid;
const a=net.createServer();
a.listen(path);
await once(a,'listening');
const incoming=once(a,'connection');
const c=net.connect(path);
const [peer]=await incoming;
a.close();
const b=net.createServer(s=>s.end('new'));
b.listen(path);
await once(b,'listening');
const other=net.connect(path);
assert.equal(String((await once(other,'data'))[0]),'new');
other.destroy();
peer.end('old');
assert.equal(String((await once(c,'data'))[0]),'old');
c.destroy();
await new Promise(resolve=>b.close(resolve));
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_datagram_send_completion() {
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args([
            "--test-udp-no-try-send",
            "-e",
            r#"
const dgram=require('node:dgram'),assert=require('node:assert/strict');
const receiver=dgram.createSocket('udp4');
const sender=dgram.createSocket('udp4');
receiver.bind(0,'127.0.0.1',()=>sender.connect(receiver.address().port,'127.0.0.1',()=>{
 sender.send('bytes',(err,n)=>{
    assert.ifError(err);
    assert.equal(n,5);
    assert.equal(sender.getSendQueueCount(),0);
    console.log('sent');
    sender.close();
    receiver.close();
 });
 assert.equal(sender.getSendQueueCount(),1);
 assert.equal(sender.getSendQueueSize(),0);
}));
"#,
        ])
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out).trim(), "sent");
}

#[cfg(feature = "async-io")]
#[test]
fn windows_child_command_line_and_wait() {
    run_node_fixture(
        "windows launch",
        r#"
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
const cwd=import.meta.dirname;
const args=['','a b\\','a\\"b','"x"','中\t文','\\\\'];
const options={argv0:'custom 名称',cwd,env:{Path:path.dirname(process.execPath),MiXeD:'值'},encoding:'utf8'};
const file=path.basename(process.execPath,'.exe');
writeFileSync(path.join(cwd,'args.cjs'),"console.log(JSON.stringify([process.argv0,process.argv[0]===process.execPath,process.env.MIXED,...process.argv.slice(2)]))");
const expected=[options.argv0,true,'值',...args];
const sync=spawnSync(file,['args.cjs',...args],options);
assert.ifError(sync.error);
assert.equal(sync.status,0,sync.stderr);
assert.deepEqual(JSON.parse(sync.stdout),expected);
const child=spawn(file,['args.cjs',...args],options);
let text='';
child.stdout.setEncoding('utf8');
child.stdout.on('data',c=>text+=c);
assert.deepEqual(await once(child,'close'),[0,null]);
assert.deepEqual(JSON.parse(text),expected);
const raw=spawnSync(process.execPath,['args.cjs','"one two"'],{...options,argv0:'raw',windowsVerbatimArguments:true});
assert.deepEqual(JSON.parse(raw.stdout),['raw',true,'值','one two']);
const stalled=spawnSync(process.execPath,['-e','setInterval(()=>{},1000)'],{timeout:100});
assert.equal(stalled.error.code,'ETIMEDOUT');
const cmd=process.env.ComSpec;
assert.equal(spawnSync(cmd,['/d','/c','exit','259']).status,259);
assert.deepEqual(await once(spawn(cmd,['/d','/c','exit','259']),'exit'),[259,null]);
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_ready_tcp_write() {
    run_node_fixture(
        "ready tcp",
        r#"
import {once} from 'node:events';
import net from 'node:net';
import assert from 'node:assert/strict';
const server=net.createServer().listen(0,'127.0.0.1');
await once(server,'listening');
const connection=once(server,'connection');
const client=net.connect(server.address().port,'127.0.0.1');
await once(client,'connect');
const [peer]=await connection;
let called=false;
peer.write('hello',()=>{called=true;});
assert.equal(called,false);
assert.equal(peer.writableLength,0);
assert.equal(peer._handle.writeQueueSize,0);
assert.equal(String((await once(client,'data'))[0]),'hello');
assert(called);
peer.end(); client.end(); server.close();
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_permission_error_details() {
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args([
            "--permission",
            "-e",
            "require('fs').readFileSync('denied.txt')",
        ])
        .output()
        .unwrap();
    assert!(!out.status.success());
    let error = stderr(&out);
    assert!(
        error.contains("resource: '") && error.contains("denied.txt'"),
        "{error}"
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_http2_unread_upload() {
    run_node_fixture(
        "unread upload",
        r#"
import http2 from 'node:http2';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const server=http2.createServer((req,res)=>{res.writeHead(400);res.end()});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const c=http2.connect('http://127.0.0.1:'+server.address().port);
const req=c.request({':method':'POST'});
const response=once(req,'response'),end=once(req,'end');
req.resume();
req.end(Buffer.alloc(512*1024));
assert.equal((await response)[0][':status'],400);
await end;
const done=Promise.all([once(c,'close'),once(server,'close')]);
c.close();
server.close();
await done;
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_tls_record_delivery_before_renegotiation() {
    let dir = TempDir::new("tls renegotiation");
    dir.write("key", include_str!("../fixtures/tls/localhost.key"));
    dir.write("cert", include_str!("../fixtures/tls/localhost.pem"));
    let entry=dir.write("run.mjs",r#"
import tls from 'node:tls';
import fs from 'node:fs';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const maxVersion='TLSv1.2';
const server=tls.createServer({maxVersion,key:fs.readFileSync(import.meta.dirname+'/key'),cert:fs.readFileSync(import.meta.dirname+'/cert')});
server.listen(0);
await once(server,'listening');
const ready=once(server,'secureConnection');
const client=tls.connect({maxVersion,port:server.address().port,rejectUnauthorized:false});
const connected=once(client,'secureConnect');
const [peer]=await ready;
const failure=new Promise(resolve=>peer.once('error',resolve));
peer.once('data',b=>{peer.write(b);peer.disableRenegotiation();});
await connected;
const opts={rejectUnauthorized:false};
client.renegotiate(opts,e=>{
    assert.ifError(e);
    client.write('body',()=>client.renegotiate(opts));
});
assert.equal((await failure).code,'ERR_TLS_RENEGOTIATION_DISABLED');
client.destroy();
server.close();
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "async-io")]
#[test]
fn windows_connect_before_buffered_write_callback() {
    run_node_fixture(
        "buffered connect",
        r#"
import net from 'node:net';
import assert from 'node:assert/strict';
import {once} from 'node:events';
const server=net.createServer(s=>s.resume()).listen(0,'127.0.0.1');
await once(server,'listening');
const c=net.connect(server.address().port,'127.0.0.1');
let events=[];
c.on('connect',()=>{assert.equal(c.bytesWritten,6);events.push('connect')});
c.on('ready',()=>events.push('ready'));
c.write('one',err=>{assert.ifError(err);events.push('write')});
c.end('two');
await once(c,'close');
server.close();
assert.deepEqual(events,['connect','ready','write']);
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_response_flush_before_detach() {
    run_node_fixture(
        "response callbacks",
        r#"
import http from 'node:http';
import assert from 'node:assert/strict';
import {once} from 'node:events';
let events=[];
const server=http.createServer((req,res)=>{
    res.write('abc',()=>{assert(res.socket);events.push('write')});
    res.once('finish',()=>events.push('finish'));
    res.end('def',()=>events.push('end'));
}).listen(0,'127.0.0.1');
await once(server,'listening');
const req=http.get({host:'127.0.0.1',port:server.address().port,agent:false});
const [res]=await once(req,'response');
res.resume();
await once(res,'end');
server.close();
assert.deepEqual(events,['write','end','finish']);
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_sync_on_read_only_handle() {
    run_node_fixture(
        "readonly flush",
        r#"
import fs from 'node:fs';
import assert from 'node:assert/strict';
const f=fs.openSync(import.meta.filename,'r');
try {
    for (const name of ['fsync','fdatasync']) {
        const expected={code:'EPERM',errno:-4048,syscall:name};
        assert.throws(()=>fs[name+'Sync'](f),expected);
        await assert.rejects(new Promise((resolve,reject)=>{
            fs[name](f,error=>error?reject(error):resolve());
        }),expected);
    }
    assert.throws(()=>fs.writeSync(f,'x'),{code:'EBADF'});
} finally { fs.closeSync(f); }
assert.throws(()=>fs.fsyncSync(f),{code:'EBADF'});
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn windows_preconnected_ipc_and_inheritance() {
    let dir = TempDir::new("preconnected ipc");
    dir.write("wait.cjs", "process.on('message',()=>{});");
    dir.write(
        "blocked.cjs",
        "process.send('ready');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10000)",
    );
    dir.write("nested.cjs",r#"
const cp=require('child_process');
const result=cp.spawnSync(process.execPath,['-p','JSON.stringify([process.connected,typeof process.send,process.env.NANOJS_IPC_PIPE])'],{encoding:'utf8'});
process.send({nested:JSON.parse(result.stdout),private:process.env.NANOJS_IPC_PIPE},()=>process.disconnect());
"#);
    let entry=dir.write("run.mjs",r#"
import {fork,spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {once} from 'node:events';
const wait=fork(new URL('wait.cjs',import.meta.url));
const closed=once(wait,'close');
const sent=new Promise((resolve,reject)=>{
 assert(wait.send({value:'small'},e=>e?reject(e):resolve()));
});
wait.kill('SIGKILL');
await sent;
await closed;
// A frame larger than the pipe buffer cannot complete while the peer
// is blocked. Termination must return a write error, exactly once.
const blocked=fork(new URL('blocked.cjs',import.meta.url));
const exited=once(blocked,'close');
const ready=once(blocked,'message');
await ready;
let calls=0;
const failed=new Promise(resolve=>blocked.send('x'.repeat(1024*1024),error=>{
    calls++;
    resolve(error);
}));
blocked.kill('SIGKILL');
assert.equal((await failed).code,'EPIPE');
await exited;
assert.equal(calls,1);
const child=fork(new URL('nested.cjs',import.meta.url));
const exit=once(child,'exit');
const [reply]=await once(child,'message');
assert.equal(reply.private,undefined);
assert.equal(reply.nested[1],'undefined');
assert.equal(reply.nested[2],null);
assert.deepEqual(await exit,[0,null]);
const bad=spawnSync(process.execPath,['-e',"console.log('started')"],{env:{...process.env,NANOJS_IPC_PIPE:'0:'+'a'.repeat(32)},encoding:'utf8'});
assert.notEqual(bad.status,0);
assert.equal(bad.stdout,'');
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "async-io")]
#[test]
fn windows_cluster_primary_distribution_and_disconnect() {
    let dir = TempDir::new("cluster dispatch");
    let entry = dir.write(
        "main.cjs",
        r#"
const cluster=require('node:cluster'),net=require('node:net');
const assert=require('node:assert/strict');
const {once}=require('node:events');
if(cluster.isWorker){
 for(let i=0;i<2;i++)net.createServer(c=>c.end(String(cluster.worker.id))).listen(0,'127.0.0.1');
}else (async()=>{
 assert.equal(cluster.schedulingPolicy,cluster.SCHED_RR);
 for(let i=0;i<2;i++){
   const ports=new Set();
   const listening=new Promise(resolve=>{
     let left=4;
     for(let j=0;j<2;j++)cluster.fork().on('listening',({port})=>{
        ports.add(port);if(!--left)resolve();
     });
   });
   await listening;
   assert.equal(ports.size,2);
   for(const port of ports){
     const workers=new Set();
     for(let j=0;j<2;j++){
       const c=net.connect(port,'127.0.0.1');
       let data='';
       c.on('data',b=>data+=b);
       await once(c,'end');
       workers.add(data);
     }
     assert.equal(workers.size,2);
   }
   await new Promise(resolve=>cluster.disconnect(resolve));
 }
 console.log('drained');
})().catch(e=>{console.error(e);process.exit(1)});
"#,
    );
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .env_remove("NODE_CLUSTER_SCHED_POLICY")
        .arg(&entry)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out).trim(), "drained");
}

#[cfg(feature = "async-io")]
#[test]
fn windows_recursive_removal_preserves_denied_files_and_junction_targets() {
    let dir = TempDir::new("rm acl");
    let denied = dir.write("速 folder/nested/denied.txt", "protected");
    let entry = dir.write(
        "entry.cjs",
        r#"
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.join(__dirname,'速 folder');
const file=path.join(root,'nested','denied.txt');
assert.throws(()=>fs.unlinkSync(file),{code:'EPERM',syscall:'unlink'});
assert.throws(()=>fs.rmSync(root,{recursive:true}),{code:'EPERM',syscall:'rm',path:root});
const other=path.join(__dirname,'other'),tree=path.join(__dirname,'tree');
fs.mkdirSync(other);
fs.writeFileSync(path.join(other,'kept'),'ok');
fs.mkdirSync(path.join(tree,'nested'),{recursive:true});
fs.symlinkSync(other,path.join(tree,'nested','link'),'junction');
fs.rmSync(tree,{recursive:true});
assert.equal(fs.readFileSync(path.join(other,'kept'),'utf8'),'ok');
assert(!fs.existsSync(tree));
"#,
    );
    let acl = |args: &[&str]| {
        std::process::Command::new("icacls.exe")
            .arg(&denied)
            .args(args)
            .output()
            .unwrap()
            .status
            .success()
    };
    assert!(acl(&["/deny", "*S-1-1-0:(D)"]));
    let out = run(&entry);
    assert!(acl(&["/remove:d", "*S-1-1-0"]));
    assert_eq!(std::fs::read_to_string(denied).unwrap(), "protected");
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn windows_terminal_and_cpu_information() {
    let dir = TempDir::new("win-console");
    dir.write("foo/bar.txt", "test");
    let entry = dir.write(
        "entry.cjs",
        r#"
const assert=require('assert/strict'),fs=require('fs'),os=require('os'),path=require('path');
assert.match(os.release(),/^\d+\.\d+\.\d+$/);
const cpus=os.cpus();
assert(cpus.length>0);
assert(cpus.every(c=>c.model && c.model!=='unknown' && c.times.idle+c.times.sys+c.times.user>0));
const t=require('tty').WriteStream.prototype;
assert(t.hasColors(256,{FORCE_COLOR:'2'}));
assert(!t.hasColors(257,{FORCE_COLOR:'2'}));
assert(t.hasColors(16777216,{WT_SESSION:'1'}));
assert.throws(()=>t.hasColors(1),{code:'ERR_OUT_OF_RANGE'});
const cwd=__dirname;
assert.deepEqual(fs.globSync('foo/*.txt',{cwd}),[path.join('foo','bar.txt')]);
assert.deepEqual(fs.globSync('foo/*.txt',{cwd,exclude:['foo\\bar.txt']}),[]);
assert.equal(fs.globSync('foo/*.txt',{cwd,withFileTypes:true})[0].parentPath,path.join(cwd,'foo'));
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn windows_console_subscriptions_and_groups() {
    let dir = TempDir::new("win-groups");
    let entry=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
for(const name of ['SIGINT','SIGBREAK','SIGHUP']){
    const seen=once(process,name);
    process.kill(process.pid,name);
    assert.equal((await seen)[0],name);
}
const child=spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{detached:true,stdio:'ignore'});
const done=once(child,'exit');
try {
    assert(process.kill(-child.pid,0));
    assert(process.kill(-child.pid,'SIGTERM'));
    await done;
} finally {if(child.exitCode===null)child.kill()}
assert.throws(()=>process.kill(-process.pid,0),{code:'ESRCH'});
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn worker_snapshot_drive_directory_and_conditions() {
    let dir = TempDir::new("worker-snapshot");
    dir.write("package.json",r##"{"imports":{"#x":{"host":"./host.cjs","custom":"./custom.cjs","default":"./plain.cjs"}}}"##);
    for name in ["host", "custom", "plain"] {
        dir.write(&format!("{name}.cjs"), &format!("module.exports='{name}'"));
    }
    let file = dir.write(
        "entry.cjs",
        r#"
const {Worker,isMainThread,parentPort,workerData}=require('worker_threads');
const {once}=require('events');
const assert=require('assert/strict');
async function child(env,label){
 const w=new Worker(__filename,{env,workerData:label});
 const [result]=await once(w,'message');assert.equal(result,label);
}
(async()=>{
 if(isMainThread){
    await child({'=Z:':'Z:\\project',NODE_OPTIONS:'--conditions=custom'},'custom');
 }else{
    if(workerData==='custom'){
        assert.equal(require('path').resolve('z:sub').toLowerCase(),'z:\\project\\sub');
        await child({},'plain');
        await child({NODE_OPTIONS:'--conditions=host'},'host');
    }
    parentPort.postMessage(require('#x'));
 }
})().catch(e=>{console.error(e);process.exitCode=1});
"#,
    );
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .env("NODE_OPTIONS", "--conditions=host")
        .arg(file)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "async-io")]
#[test]
fn worker_runtime_options_and_console_teardown() {
    let dir = TempDir::new("worker-options");
    dir.write("package.json",r##"{"imports":{"#test":{"changed":"./changed.cjs","start":"./start.cjs","default":"./none.cjs"}}}"##);
    for name in ["start", "changed", "none"] {
        dir.write(&format!("{name}.cjs"), &format!("module.exports='{name}'"));
    }
    let entry = dir.write(
        "entry.cjs",
        r#"
const {isMainThread,Worker,parentPort}=require('worker_threads');
const assert=require('assert/strict');
const {once}=require('events');
if(isMainThread){
 (async()=>{
  const run=async (expected,maps)=>{
   const w=new Worker(__filename,{execArgv:[]});
   const result=await once(w,'message');
   assert.deepEqual(result,[[expected,maps]]);
   assert.equal((await once(w,'exit'))[0],0);
  };
  await run('start',true);
  process.env.NODE_OPTIONS='--conditions=changed';
  await run('changed',false);
  delete process.env.NODE_OPTIONS;
  await run('none',false);
 })().catch(e=>{console.error(e);process.exitCode=1});
}else{
 for(let i=0;i<4;i++){
    const fn=()=>{};
    process.on('SIGWINCH',fn);process.off('SIGWINCH',fn);
 }
 parentPort.postMessage([require('#test'),process.sourceMapsEnabled]);
}
"#,
    );
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .env("NODE_OPTIONS", "--conditions=start --enable-source-maps")
        .arg(entry)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "async-io")]
#[test]
fn windows_tty_cancelled_read_yields_to_next_reader() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};
    let dir = TempDir::new("cancel-reads");
    let file = dir.write(
        "main.mjs",
        r#"
import {ReadStream} from 'node:tty';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const deadline=setTimeout(()=>process.exit(9),8000);
for(let i=0;i<32;i++){
 const r=new ReadStream(0);r.read(1);
 if(i%2)await new Promise(setImmediate);
 r.destroy();
 await once(r,'close');
}
const active=new ReadStream(0);
const data=once(active,'data');
console.log('ready');
assert.equal((await data)[0].toString(),'x');
active.destroy();clearTimeout(deadline);
"#,
    );
    let mut child = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(file)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut ready = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut ready)
        .unwrap();
    if ready.trim() == "ready" {
        child.stdin.as_mut().unwrap().write_all(b"x").unwrap();
    }
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(ready.trim(), "ready");
}

#[cfg(feature = "async-io")]
#[test]
fn windows_output_modes_are_shared_and_restored() {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::{
        Foundation::{GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE},
        System::Console::*,
    };
    // The console fixture runs only when attached to a Win32 console. A
    // separate, inactive screen buffer keeps the caller's console unchanged.
    let output = unsafe {
        if GetConsoleWindow().is_null() {
            return;
        }
        let raw = CreateConsoleScreenBuffer(
            GENERIC_READ | GENERIC_WRITE,
            3,
            std::ptr::null(),
            CONSOLE_TEXTMODE_BUFFER,
            std::ptr::null(),
        );
        assert_ne!(raw, INVALID_HANDLE_VALUE);
        OwnedHandle::from_raw_handle(raw)
    };
    let raw = output.as_raw_handle();
    let initial = ENABLE_PROCESSED_OUTPUT | ENABLE_WRAP_AT_EOL_OUTPUT;
    // SAFETY: output keeps the private screen buffer alive for both calls.
    assert_ne!(unsafe { SetConsoleMode(raw, initial) }, 0);
    let file = TempDir::new("console-output");
    let entry = file.write(
        "main.cjs",
        r#"
const assert=require('assert/strict'),tty=require('tty');
for(const fd of [1,2]){
 assert(tty.isatty(fd));
 assert.throws(()=>new tty.ReadStream(fd).setRawMode(true),{code:'ERR_TTY_INVALID_FD'});
}
process.stdout.write('output'); process.stderr.write('error');
"#,
    );
    let status = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(entry)
        .stdout(output.try_clone().unwrap())
        .stderr(output.try_clone().unwrap())
        .status()
        .unwrap();
    assert!(status.success());
    let mut restored = 0;
    assert_ne!(unsafe { GetConsoleMode(raw, &mut restored) }, 0);
    assert_eq!(initial, restored);
}
