use super::common::*;
#[cfg(unix)]
use std::{fs, process::Command};

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn file_blob_slices_detect_mutation() {
    let dir = TempDir::new("file-blob");
    dir.write("data", "abcdef");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import {openAsBlob,writeFileSync} from 'node:fs';
import {Blob} from 'node:buffer';
const path=import.meta.dirname+'/data';
const blob=await openAsBlob(path);
const joined=new Blob(['start',blob.slice(1,5),'end']);
assert.equal(await joined.text(),'startbcdeend');
writeFileSync(path,'different');
await assert.rejects(joined.slice(4,7).text(),{name:'NotReadableError'});
await assert.rejects(blob.stream().getReader().read(),{name:'NotReadableError'});
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", unix))]
#[test]
fn fs_read_sync_reads_and_reports_eagain_for_raw_descriptors() {
    use std::io::Write as _;
    use std::process::Stdio;

    let dir = TempDir::new("fs-read-sync-fd");
    let entry = dir.write(
        "entry.mjs",
        r#"
import fs from "node:fs";
const buffer = Buffer.alloc(16);
const count = fs.readSync(0, buffer, 0, buffer.length, null);
process.stdout.write("read:" + buffer.subarray(0, count).toString("utf8") + "\n");
"#,
    );
    let mut child = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(&entry)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn nanojs");
    child
        .stdin
        .take()
        .expect("child stdin")
        .write_all(b"hello")
        .expect("write stdin");
    let output = child.wait_with_output().expect("wait for nanojs");
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "read:hello");

    let fifo = dir.path().join("read-sync-fifo");
    {
        use std::ffi::CString;
        let path = CString::new(fifo.to_string_lossy().as_bytes()).expect("fifo path");
        let result = unsafe { libc::mkfifo(path.as_ptr(), 0o600) };
        assert_eq!(result, 0, "mkfifo: {}", std::io::Error::last_os_error());
    }
    let fifo_file = {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&fifo)
            .expect("open nonblocking fifo")
    };
    let eagain = dir.write(
        "eagain.mjs",
        r#"
import fs from "node:fs";
const buffer = Buffer.alloc(8);
try {
    fs.readSync(0, buffer, 0, buffer.length, null);
    throw new Error("read unexpectedly succeeded");
} catch (error) {
    if (error.code !== "EAGAIN") throw error;
    if (error.errno !== -11) throw new Error("errno: " + error.errno);
    if (Object.hasOwn(error, "path")) throw new Error("raw fd error carried a path");
    process.stdout.write("eagain-ok\n");
}
"#,
    );
    let output = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(&eagain)
        .stdin(std::process::Stdio::from(
            fifo_file.try_clone().expect("clone fifo"),
        ))
        .output()
        .expect("run nanojs");
    drop(fifo_file);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "eagain-ok");
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fs_directory_queue_and_watch_options() {
    let dir = TempDir::new("directory-queue");
    let entry = dir.write(
        "entry.mjs",
        r#"
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {URL} from 'node:url';
const root = new URL('./tree/',import.meta.url);
const missing=await fs.promises.access(new URL('./absent',root)).catch(e=>e);
assert.equal(missing.code,'ENOENT');
assert.equal(Object.keys(missing).includes('message'),false);
assert.equal(await fs.promises.stat(new URL('./absent',root),{throwIfNoEntry:false}),undefined);
assert.equal(await fs.promises.lstat(new URL('./absent',root),{throwIfNoEntry:false}),undefined);
fs.mkdirSync(new URL('child/',root),{recursive:true});
fs.writeFileSync(new URL('child/entry',root),'value');
assert.deepEqual(fs.readdirSync(root,{recursive:true}),['child',process.getBuiltinModule('path').join('child','entry')]);
const handle=await fs.promises.opendir(root,{recursive:true});
const reading=handle.read();
assert.throws(()=>handle.readSync(),{code:'ERR_DIR_CONCURRENT_OPERATION'});
assert.equal((await reading).name,'child');
assert.equal((await handle.read()).name,'entry');
await handle.close();
await assert.rejects(handle.read(),{code:'ERR_DIR_CLOSED'});
if(fs.watch)assert.throws(()=>fs.watch(root,{ignore:['']}),{code:'ERR_INVALID_ARG_VALUE'});
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fs_overloads_and_copy_guards() {
    let dir = TempDir::new("fs-overloads");
    let entry=dir.write("entry.mjs",r#"
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {promisify} from 'node:util';
import {URL} from 'node:url';
const src=new URL('./src',import.meta.url);
const dest=new URL('./dest',import.meta.url);
fs.writeFileSync(src,'abc');
const fd=fs.openSync(src,'r');
const {bytesRead,buffer}=await promisify(fs.read)(fd,{length:1});
assert.equal(bytesRead,1);assert.equal(buffer[0],97);
assert.equal(fs.readFileSync(fd,'utf8'),'bc');
assert.throws(()=>fs.readSync(fd,Buffer.alloc(1),0,1,2n**63n),{code:'ERR_OUT_OF_RANGE'});
fs.closeSync(fd);
assert.throws(()=>fs.statSync('a\0b'),{code:'ERR_INVALID_ARG_VALUE'});
assert.throws(()=>fs.readFile(src,'bad',()=>{}),{code:'ERR_INVALID_ARG_VALUE'});
fs.cpSync(src,dest);
await assert.rejects(fs.promises.cp(src,dest,{force:false,errorOnExist:true}),{code:'ERR_FS_CP_EEXIST'});
assert.equal(fs.readFileSync(dest,'utf8'),'abc');
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fs_buffer_path_and_async_operations() {
    let dir = TempDir::new("node-fs");
    let target = dir.path().join("work");
    let entry = dir.write(
        "entry.mjs",
        &format!(
            r#"
import fs from "node:fs";
import {{ readFile, writeFile, mkdir, readdir, rm, stat }} from "node:fs/promises";
import {{ Buffer }} from "node:buffer";
import path from "node:path";
import os from "node:os";

const root = {};
await rm(root, {{ recursive: true, force: true }});
await mkdir(root + "/nested", {{ recursive: true }});
fs.writeFileSync(path.join(root, "a.txt"), "héllo-node", "utf8");
const syncText = fs.readFileSync(path.join(root, "a.txt"), "utf8");
if (syncText !== "héllo-node") throw new Error("sync read: " + syncText);
await writeFile(path.join(root, "b.bin"), Buffer.from([1, 2, 3]));
const bytes = await readFile(path.join(root, "b.bin"));
if (!Buffer.isBuffer(bytes) || bytes.length !== 3) throw new Error("buffer read");
const entries = fs.readdirSync(root, {{ withFileTypes: true }});
if (!entries.some((entry) => entry.isFile() && entry.name === "a.txt")) throw new Error("dirent");
const stats = await stat(path.join(root, "a.txt"));
if (!stats.isFile() || stats.size <= 0) throw new Error("stat");
const names = (await readdir(root)).sort().join(",");
if (names !== "a.txt,b.bin,nested") throw new Error("readdir: " + names);
if (path.join("a", "..", "b") !== "b") throw new Error("path join");
if (path.extname("x.cjs") !== ".cjs") throw new Error("path ext");
if (os.platform() !== process.platform) throw new Error("os platform");
if (os.EOL !== (process.platform === "win32" ? "\r\n" : "\n")) throw new Error("os eol");
process.env.NANOJS_TEST = "yes";
if (process.env.NANOJS_TEST !== "yes") throw new Error("env set");
delete process.env.NANOJS_TEST;
if (process.env.NANOJS_TEST !== undefined) throw new Error("env delete");

const buffer = Buffer.from("hello");
const view = buffer.subarray(1, 4);
if (view.toString("utf8") !== "ell") throw new Error("buffer view");
const copied = Buffer.from(new Uint8Array([9, 8, 7]));
if (copied.length !== 3) throw new Error("buffer from view");
const shared = Buffer.from(new ArrayBuffer(4), 1, 2);
if (shared.length !== 2) throw new Error("buffer offset length");
if (Buffer.from("héllo", "utf8").toString("hex") !== "68c3a96c6c6f") throw new Error("utf8 hex");
if (Buffer.from("hello").toString("base64") !== "aGVsbG8=") throw new Error("buffer base64");
if (Buffer.alloc(4, "ab").toString() !== "abab") throw new Error("buffer fill");
await rm(root, {{ recursive: true, force: true }});
process.stdout.write("node-ok\n");
"#,
            js_path(&target)
        ),
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "node-ok");
}

#[cfg(all(feature = "node", feature = "async-io", target_os = "linux"))]
#[test]
fn watch_mode_restarts_after_dependency_change() {
    let dir = TempDir::new("watch-mode");
    dir.write("dep.cjs", "module.exports=1");
    dir.write(
        "app.cjs",
        "require('node:console').log(require('./dep.cjs'))",
    );
    let script=dir.write("check.mjs",r#"
import {spawn} from 'node:child_process';import {writeFileSync} from 'node:fs';import {once} from 'node:events';import assert from 'node:assert/strict';
const child=spawn(process.execPath,['--watch','app.cjs'],{cwd:import.meta.dirname});
let output='';const timer=setTimeout(()=>child.kill(),5000);let changed=false;
child.stdout.on('data',data=>{output+=data;if(!changed&&output.includes('Completed running')){changed=true;writeFileSync(import.meta.dirname+'/dep.cjs','module.exports=2');}if(output.includes('\n2\n'))child.kill();});
await once(child,'close');clearTimeout(timer);assert.match(output,/^1\n.*Completed running[\s\S]*Restarting.*\n2\n/);
"#);
    let out = run(&script);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io", target_os = "linux"))]
#[test]
fn node_fixture_fs_watch() {
    run_node_fixture(
        "node-fs-watch",
        include_str!("../fixtures/node-fs-watch.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_fs_extra() {
    run_node_fixture(
        "node-fs-extra",
        include_str!("../fixtures/node-fs-extra.mjs"),
    );
}

#[cfg(all(feature = "node", unix))]
#[test]
fn copy_file_preserves_aliases_and_honors_exclusive_creation() {
    let dir = TempDir::new("copy-alias");
    let src = dir.write("src", "original");
    let dest = dir.write("dest", "preserve");
    fs::hard_link(&src, dir.path().join("hard")).unwrap();
    std::os::unix::fs::symlink("src", dir.path().join("sym")).unwrap();
    let entry = dir.write(
        "entry.mjs",
        r#"
import fs from "node:fs";
import { URL } from "node:url";
const file = name => new URL(name, import.meta.url);
const copies = [fs.copyFileSync];
if (fs.promises) {
    copies.push(fs.promises.copyFile, (src, dst, mode) => new Promise((ok, fail) =>
        fs.copyFile(src, dst, mode, e => e ? fail(e) : ok())));
}
for (const copy of copies) {
    for (const alias of ["src", "hard", "sym"]) {
        await copy(file("src"), file(alias), 0);
        if (fs.readFileSync(file("src"), "utf8") !== "original") throw new Error(alias);
    }
    const excl = fs.constants.COPYFILE_EXCL;
    for (const name of ["dest", "sym"]) {
        let code;
        try { await copy(file("src"), file(name), excl); } catch (e) { code = e.code; }
        if (code !== "EEXIST") throw new Error("exclusive " + name + ": " + code);
    }
    await copy(file("src"), file("fresh"), excl);
    if (fs.readFileSync(file("fresh"), "utf8") !== "original") throw new Error("new file");
    fs.unlinkSync(file("fresh"));
}
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(fs::read_to_string(src).unwrap(), "original");
    assert_eq!(fs::read_to_string(dest).unwrap(), "preserve");
}

#[cfg(feature = "async-io")]
#[test]
fn file_handle_vectors_streams_and_close() {
    let dir = TempDir::new("handle");
    let entry = dir.write(
        "handle.mjs",
        r#"
import assert from "node:assert/strict";
import { open, rename } from "node:fs/promises";
import { once } from "node:events";
const path = process.argv[1] + ".tmp";
const h = await open(path, "w+");
await rename(path, path + ".moved");
let closed = 0;
h.on("close", () => closed++);
const buffers = [Buffer.from("ab"), new Uint8Array([10,99,100])];
await assert.rejects(h.readv([1]), {code:"ERR_INVALID_ARG_TYPE"});
await assert.rejects(h.utimes(null,5), {code:"ERR_INVALID_ARG_TYPE"});
const out = await h.writev(buffers, 0);
assert.equal(out.buffers, buffers);
assert.equal(out.bytesWritten, 5);
const views = [Buffer.alloc(2), new DataView(new ArrayBuffer(5))];
const input = await h.readv(views, 1);
assert.equal(input.buffers, views);
assert.equal(input.bytesRead, 4);
assert.equal(views[0].toString(), "b\n");
assert.equal(views[1].getUint8(1), 100);
await h.utimes(100, 123);
assert.equal((await h.stat()).mtimeMs, 123000);
const output = h.createWriteStream({ start: 3, autoClose: false });
const finished = once(output, 'finish');
output.end("ef");
await finished;
let text = "";
for await (const chunk of h.createReadStream({start:1,end:3,autoClose:false})) text += chunk;
assert.equal(text,"b\ne");
const lines = [];
for await (const line of h.readLines({start:0, autoClose:false})) lines.push(line);
assert.deepEqual(lines, ["ab","ef"]);
const web = h.readableWebStream({autoClose:true});
assert.throws(() => h.readableWebStream(), {code:"ERR_INVALID_STATE"});
const reader = web.getReader({mode:"byob"});
text = "";
for (;;) {
    const {done,value} = await reader.read(new Uint8Array(2));
    if (done) break;
    text += Buffer.from(value).toString();
}
assert.equal(text, "ab\nef");
await h.close();
assert.equal(h.fd, -1);
assert.equal(closed, 1);
await assert.rejects(h.stat(), {code:"EBADF",syscall:"fstat"});
await assert.rejects(h.writev([]), {code:"EBADF",syscall:"writev"});
const h2 = await open(path + ".moved");
const r = h2.readableWebStream().getReader();
await Promise.all([h2.close(), h2.close(), r.closed]);
const h3 = await open(path + ".moved");
const pending = h3.readv([Buffer.alloc(2), Buffer.alloc(3)]);
const closing = h3.close();
assert.equal((await pending).bytesRead, 5);
await closing;
const h4 = await open(path + ".moved");
await h4.readableWebStream({autoClose:true}).cancel();
assert.equal(h4.fd, -1);
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn transferred_descriptor_zero_closes_on_failed_delivery() {
    run_node_fixture(
        "transfer-stdin-slot",
        r#"
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {MessageChannel,moveMessagePortToContext} from 'node:worker_threads';
fs.closeSync(0);
const handle=await fs.promises.open(process.argv[1]);
assert.equal(handle.fd,0);
const {port1,port2}=new MessageChannel();
const moved=moveMessagePortToContext(port2,vm.createContext());
const error=new Promise(resolve=>moved.onmessageerror=resolve);
moved.start();
port1.postMessage(handle,[handle]);
assert.equal((await error).data.code,'ERR_MESSAGE_TARGET_CONTEXT_UNAVAILABLE');
assert.throws(()=>fs.fstatSync(0),{code:'EBADF'});
port1.close();
"#,
    );
}

#[cfg(feature = "async-io")]
#[test]
fn utf8_stream_sync_retries_respect_limits() {
    run_node_fixture(
        "stream retry policy",
        r#"
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {once} from 'node:events';
const file=path.join(import.meta.dirname,'out');
for(const sync of [true,false]){
 const fd=fs.openSync(file,'w');
 let attempts=0;
 const stream=new fs.Utf8Stream({fd,sync,minLength:sync?0:100,maxWriteRetries:1,fs:{
    writeSync(...args){
        if(++attempts===1)throw Object.assign(new Error('busy'),{code:'EBUSY'});
        return fs.writeSync(...args);
    },
 }});
 await once(stream,'ready');
 stream.write('abc');
 stream.flushSync();
 assert.equal(attempts,2);
 assert.equal(fs.readFileSync(file,'utf8'),'abc');
 const closed=once(stream,'close');
 stream.end();
 await closed;
}
"#,
    );
}

#[cfg(feature = "node")]
#[test]
fn fs_glob_segments_and_stats() {
    let dir = TempDir::new("fs-glob");
    dir.write("root/a/c.txt", "");
    dir.write("root/b/deep/gcg.txt", "");
    dir.write("root/b/deep/x.txt", "");
    dir.write("root/.hidden/g.txt", "");
    let entry = dir.write("entry.cjs", r#"
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cwd = path.join(__dirname, 'root');
assert.equal(Object.getPrototypeOf(fs.constants), null);
const receiver = {};
assert.equal(fs.Stats.call(receiver, 1, fs.constants.S_IFREG), undefined);
assert.equal(receiver.dev, 1);
assert.equal(fs.Stats(2), undefined);
assert.equal(fs.dev, 2);
assert.ok(fs.statSync(cwd) instanceof fs.Stats);
assert.ok(new fs.Stats(1, fs.constants.S_IFREG).isFile());
const glob = pattern => fs.globSync(pattern, {cwd}).map(p => p.split(path.sep).join('/')).sort();
assert.deepEqual(glob('**'), ['.', 'a', 'a/c.txt', 'b', 'b/deep', 'b/deep/gcg.txt', 'b/deep/x.txt']);
assert.deepEqual(glob('{a,b,a}/**/**/+(c|g).txt'), ['a/c.txt', 'b/deep/gcg.txt']);
assert.deepEqual(glob('b/../a/*.txt'), ['a/c.txt']);
assert.deepEqual(glob('../root/a/*.txt'), ['../root/a/c.txt']);
assert.deepEqual(glob('missing/../a/*.txt'), []);
assert.deepEqual(glob('**/'), ['.', 'a', 'b', 'b/deep']);
assert.deepEqual(fs.globSync('**/+(c|g).txt', {cwd, withFileTypes:true}).map(e=>e.name).sort(), ['c.txt','gcg.txt']);
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "node", feature = "async-io", target_os = "linux"))]
#[test]
fn watch_mode_reloads_env_without_recursing() {
    let dir = TempDir::new("watch-env");
    dir.write("vars.env", "FROM_FILE=first\nINHERITED=ignored");
    dir.write(
        "app.cjs",
        "require('node:console').log(process.env.FROM_FILE,process.env.INHERITED,process.env.NODE_OPTIONS)",
    );
    let entry = dir.write(
        "check.mjs",
        r#"
import {spawn} from "node:child_process";
import {writeFileSync} from "node:fs";
import {once} from "node:events";
import assert from "node:assert/strict";
const child=spawn(process.execPath,["--env-file=vars.env","app.cjs"],{
    cwd:import.meta.dirname,
    env:{...process.env,INHERITED:"kept",NODE_OPTIONS:"--watch --no-warnings"}
});
let log="", changed=false;
const guard=setTimeout(()=>child.kill(),5000);
child.stdout.on("data",data=>{
    log+=data;
    if(!changed&&log.includes("Completed running")){
        changed=true;
        writeFileSync(import.meta.dirname+"/vars.env","FROM_FILE=second");
    }
    if(log.includes("second kept")) child.kill();
});
await once(child,"close");
clearTimeout(guard);
assert.match(log,/first kept --no-warnings\n[\s\S]*second kept --no-warnings\n/);
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}
