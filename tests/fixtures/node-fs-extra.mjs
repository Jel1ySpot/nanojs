// Additional node:fs / node:fs/promises surface checks.
import fs, {
    Dir,
    Dirent,
    FileReadStream,
    FileWriteStream,
    ReadStream,
    Stats,
    Utf8Stream,
    WriteStream,
    _toUnixTimestamp,
    cpSync,
    globSync,
    mkdtempDisposableSync,
    opendirSync,
    readvSync,
    statfsSync,
    utimesSync,
    writevSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { Buffer } from "node:buffer";
import os from "node:os";
import path from "node:path";

function check(value, message) {
    if (!value) throw new Error(message);
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

const base = path.join(
    os.tmpdir(),
    "nanojs-fs-extra-" + process.pid + "-" + Math.floor(Math.random() * 1_000_000),
);
const src = path.join(base, "src");
const dst = path.join(base, "dst");

try {
    fs.mkdirSync(path.join(src, "sub"), { recursive: true });
    fs.mkdirSync(dst, { recursive: true });
    fs.writeFileSync(path.join(src, "a.txt"), "hello");
    fs.writeFileSync(path.join(src, "sub", "b.txt"), "sub");
    fs.writeFileSync(path.join(src, ".hidden.txt"), "hidden");
    fs.symlinkSync("a.txt", path.join(src, "link.txt"));

    // Exported classes and constants.
    for (const value of [Dir, Dirent, ReadStream, WriteStream, Utf8Stream, Stats]) {
        check(typeof value === "function", "missing fs class");
    }
    check(FileReadStream === ReadStream, "FileReadStream alias");
    check(FileWriteStream === WriteStream, "FileWriteStream alias");
    check(_toUnixTimestamp(12) === 12, "_toUnixTimestamp number");
    check(fs.constants.UV_DIRENT_DIR === 2, "UV_DIRENT_DIR");
    check(fs.constants.S_IRUSR === 0o400, "S_IRUSR");
    check(fs.constants.O_NOATIME === 0o1000000, "O_NOATIME");
    check(fs.F_OK === 0 && fs.R_OK === 4 && fs.W_OK === 2 && fs.X_OK === 1, "access flags");
    check(typeof fs.realpathSync.native === "function", "realpathSync.native");
    check(typeof fs.realpath.native === "function", "realpath.native");

    // Timestamps.
    const stamp = new Date(1_600_000_000_000);
    utimesSync(path.join(src, "a.txt"), stamp, stamp);
    check(Math.abs(fs.statSync(path.join(src, "a.txt")).mtimeMs - stamp.getTime()) < 2000,
        "utimesSync");
    await fsp.utimes(path.join(src, "a.txt"), stamp, stamp);
    check(Math.abs(fs.statSync(path.join(src, "a.txt")).mtimeMs - stamp.getTime()) < 2000,
        "promises.utimes");
    const fdTime = fs.openSync(path.join(src, "a.txt"), "r");
    fs.futimesSync(fdTime, stamp, stamp);
    await new Promise((resolve, reject) => {
        fs.futimes(fdTime, stamp, stamp, (error) => error ? reject(error) : resolve());
    });
    fs.closeSync(fdTime);
    fs.lutimesSync(path.join(src, "link.txt"), stamp, stamp);
    await fsp.lutimes(path.join(src, "link.txt"), stamp, stamp);

    // statfs.
    const stats = statfsSync(base);
    check(stats.bsize > 0 && typeof stats.blocks === "number", "statfsSync");
    check(typeof statfsSync(base, { bigint: true }).bsize === "bigint", "statfsSync bigint");
    check((await fsp.statfs(base)).bsize > 0, "promises.statfs");

    // Recursive copy, synchronously and asynchronously.
    cpSync(src, path.join(dst, "sync-copy"), { recursive: true, preserveTimestamps: true });
    check(fs.readFileSync(path.join(dst, "sync-copy", "sub", "b.txt"), "utf8") === "sub",
        "cpSync tree");
    await fsp.cp(path.join(src, "a.txt"), path.join(dst, "async-copy.txt"));
    check(fs.readFileSync(path.join(dst, "async-copy.txt"), "utf8") === "hello",
        "promises.cp file");
    let copyError = null;
    try {
        fs.cpSync(src, path.join(dst, "invalid-copy"));
    } catch (error) {
        copyError = error;
    }
    check(copyError && copyError.code === "ERR_FS_EISDIR", "cp directory requires recursive");

    // Glob: braces, globstar, dotfile rules, exclude, and Dirent results.
    const globbed = globSync("{src,dst}/**/*.txt", { cwd: base }).sort();
    check(globbed.includes("src/a.txt"), "globSync brace");
    check(globbed.includes("src/sub/b.txt"), "globSync globstar");
    check(globSync("src/**", { cwd: base }).every((value) => value.indexOf(".hidden") < 0),
        "globSync dotfiles");
    const excluded = globSync("**/*.txt", { cwd: base, exclude: ["src/**"] }).sort();
    check(excluded.length > 0 && excluded.every((value) => !value.startsWith("src/")),
        "globSync exclude");
    const callbackGlob = await new Promise((resolve, reject) => {
        fs.glob("src/**/*.txt", { cwd: base }, (error, matches) =>
            error ? reject(error) : resolve(matches));
    });
    check(callbackGlob.length === 3, "fs.glob callback");
    const dirents = [];
    for await (const dirent of fsp.glob("src/**/*.txt", { cwd: base, withFileTypes: true })) {
        dirents.push(dirent.name + ":" + dirent.isFile());
    }
    check(dirents.sort().join(",") === "a.txt:true,b.txt:true,link.txt:false",
        "promises.glob Dirent");

    // opendir / Dir.
    const dir = opendirSync(src);
    const names = [];
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        names.push(entry.name);
    }
    dir.closeSync();
    check(names.sort().join(",") === ".hidden.txt,a.txt,link.txt,sub", "opendirSync");
    const asyncDir = await fsp.opendir(src);
    const asyncNames = [];
    for await (const entry of asyncDir) asyncNames.push(entry.name);
    check(asyncNames.sort().join(",") === ".hidden.txt,a.txt,link.txt,sub", "promises.opendir");

    // Vectored I/O.
    const vectorPath = path.join(base, "vector.bin");
    const vectorFd = fs.openSync(vectorPath, "w+");
    check(writevSync(vectorFd, [Buffer.from("ab"), Buffer.from("cd")]) === 4, "writevSync");
    fs.closeSync(vectorFd);
    const readFd = fs.openSync(vectorPath, "r");
    const first = Buffer.alloc(2);
    const second = Buffer.alloc(2);
    check(readvSync(readFd, [first, second]) === 4, "readvSync");
    check(first.toString() === "ab" && second.toString() === "cd", "readvSync bytes");
    fs.closeSync(readFd);
    const asyncVector = fs.openSync(path.join(base, "vector2.bin"), "w+");
    await new Promise((resolve, reject) => {
        fs.writev(asyncVector, [Buffer.from("x"), Buffer.from("yz")], 0,
            (error) => error ? reject(error) : resolve());
    });
    fs.closeSync(asyncVector);
    check(fs.readFileSync(path.join(base, "vector2.bin"), "utf8") === "xyz", "fs.writev");

    // Disposable temporary directories.
    const disposable = mkdtempDisposableSync(path.join(base, "tmp-"));
    check(fs.existsSync(disposable.path), "mkdtempDisposableSync");
    disposable.remove();
    check(!fs.existsSync(disposable.path), "mkdtempDisposableSync remove");
    const asyncDisposable = await fsp.mkdtempDisposable(path.join(base, "tmp-async-"));
    await asyncDisposable.remove();

    // exists and openAsBlob.
    let existed = null;
    fs.exists(path.join(src, "a.txt"), (value) => { existed = value; });
    await delay(10);
    check(existed === true, "fs.exists");
    const blob = await fs.openAsBlob(path.join(src, "a.txt"), { type: "text/plain" });
    check(blob.size === 5 && blob.type === "text/plain", "openAsBlob");
    check(typeof (await fsp.open(path.join(src, "a.txt"))).close === "function", "FileHandle");

    // Stream classes.
    const readStream = fs.createReadStream(path.join(src, "a.txt"));
    check(readStream instanceof ReadStream, "createReadStream class");
    await new Promise((resolve, reject) => {
        readStream.on("data", () => {});
        readStream.on("end", resolve);
        readStream.on("error", reject);
    });
    const writeStream = fs.createWriteStream(path.join(dst, "stream.txt"));
    check(writeStream instanceof WriteStream, "createWriteStream class");
    await new Promise((resolve, reject) => {
        writeStream.end("stream", (error) => error ? reject(error) : resolve());
    });
    check(fs.readFileSync(path.join(dst, "stream.txt"), "utf8") === "stream", "write stream");

    // Utf8Stream buffers split multi-byte sequences.
    const utf8 = new Utf8Stream({ fd: path.join(base, "utf8.log"), sync: true });
    utf8.write("héllo ");
    utf8.write("é");
    await utf8.flush();
    utf8.end();
    await delay(10);
    check(fs.readFileSync(path.join(base, "utf8.log"), "utf8") === "héllo é", "Utf8Stream");

    // watchFile polling and unwatchFile.
    let changes = 0;
    const watcher = fs.watchFile(path.join(src, "a.txt"), { interval: 20 }, () => {
        changes += 1;
    });
    check(typeof watcher.stop === "function" && typeof watcher.ref === "function",
        "StatWatcher");
    await delay(50);
    fs.writeFileSync(path.join(src, "a.txt"), "changed");
    const deadline = Date.now() + 1500;
    while (changes === 0 && Date.now() < deadline) await delay(20);
    fs.unwatchFile(path.join(src, "a.txt"));
    check(changes > 0, "watchFile change");

    process.stdout.write("fs-extra-ok\n");
} finally {
    fs.rmSync(base, { recursive: true, force: true });
}
