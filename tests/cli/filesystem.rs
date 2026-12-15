use super::common::*;
#[cfg(unix)]
use std::{fs, process::Command};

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
if (os.EOL !== "\n") throw new Error("os eol");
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
