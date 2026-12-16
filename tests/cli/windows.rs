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
