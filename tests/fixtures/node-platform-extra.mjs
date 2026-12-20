import { throws } from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import * as osNamespace from "node:os";
import path from "node:path";
import processModule from "node:process";

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(message + " (expected " + expected + ", got " + actual + ")");
    }
}

const windows = processModule.platform === "win32";
// Windows stat maps the read-only attribute to permission bits.
const tempMode = windows ? 0o666 : 0o700;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "njs-platform-"));
assert(fs.statSync(temp).isDirectory(), "mkdtempSync did not create a directory");
assertEqual(fs.statSync(temp).mode & 0o777, tempMode, "mkdtempSync mode");

const textPath = path.join(temp, "text.txt");
fs.writeFileSync(textPath, "hello world");
assertEqual(fs.readFileSync(textPath, "utf8"), "hello world", "readFileSync");
assert(fs.statSync(textPath).isFile(), "statSync isFile");
assertEqual(fs.statSync(textPath).size, 11, "statSync size");
fs.appendFileSync(textPath, "!");
assertEqual(fs.readFileSync(textPath, "utf8"), "hello world!", "appendFileSync");

const fd = fs.openSync(textPath, "r+");
const buffer = Buffer.alloc(5);
assertEqual(fs.readSync(fd, buffer, 0, 5, 0), 5, "readSync count");
assertEqual(buffer.toString(), "hello", "readSync bytes");
assertEqual(fs.writeSync(fd, "HELLO", 0), 5, "writeSync count");
assertEqual(fs.readFileSync(textPath, "utf8").slice(0, 5), "HELLO", "writeSync bytes");
const fdStat = fs.fstatSync(fd);
assert(fdStat.isFile() && fdStat.size === 12, "fstatSync");
fs.fsyncSync(fd);
fs.ftruncateSync(fd, 5);
assertEqual(fs.statSync(textPath).size, 5, "ftruncateSync");
fs.closeSync(fd);

let closedCode = null;
try {
    fs.readSync(fd, Buffer.alloc(1), 0, 1, 0);
} catch (error) {
    closedCode = error.code;
}
assertEqual(closedCode, "EBADF", "closed descriptor reports EBADF");

fs.chmodSync(textPath, 0o600);
assertEqual(fs.statSync(textPath).mode & 0o777, windows ? 0o666 : 0o600, "chmodSync");
fs.truncateSync(textPath, 2);
assertEqual(fs.readFileSync(textPath, "utf8"), "HE", "truncateSync");

const hardPath = temp + "/hard.txt";
fs.linkSync(textPath, hardPath);
const hardStat = fs.statSync(hardPath);
assertEqual(hardStat.ino, fs.statSync(textPath).ino, "linkSync inode");
assertEqual(hardStat.nlink, 2, "linkSync nlink");

const symlinkPath = temp + "/symlink.txt";
fs.symlinkSync(textPath, symlinkPath);
assertEqual(fs.readlinkSync(symlinkPath), textPath, "readlinkSync");
assert(fs.lstatSync(symlinkPath).isSymbolicLink(), "lstatSync symlink");
assert(fs.statSync(symlinkPath).isFile(), "statSync follows symlink");

fs.accessSync(textPath, fs.constants.R_OK);
fs.accessSync(Buffer.from(textPath), fs.constants.F_OK);

const handle = await fs.promises.open(textPath, "w+");
const writeResult = await handle.write("abcdef", 0);
assertEqual(writeResult.bytesWritten, 6, "FileHandle.write string count");
assertEqual((await handle.stat()).size, 6, "FileHandle.stat size");

const readBuffer = Buffer.alloc(6);
const readResult = await handle.read(readBuffer, 0, 6, 0);
assertEqual(readResult.bytesRead, 6, "FileHandle.read count");
assertEqual(readBuffer.toString(), "abcdef", "FileHandle.read bytes");
assertEqual(readResult.buffer, readBuffer, "FileHandle.read returns buffer");

await handle.truncate(3);
assertEqual((await handle.stat()).size, 3, "FileHandle.truncate");
await handle.sync();
await handle.close();
assertEqual(handle.fd, -1, "FileHandle.close clears fd");

let handleClosed = null;
try {
    await handle.read(Buffer.alloc(1), 0, 1, 0);
} catch (error) {
    handleClosed = error.code;
}
assertEqual(handleClosed, "EBADF", "closed FileHandle reports EBADF");

const reader = await fs.promises.open(textPath, "r");
assertEqual(await fs.promises.readFile(reader, "utf8"), "abc", "readFile(FileHandle)");
await reader.close();

const writer = await fs.promises.open(textPath, "w");
await fs.promises.writeFile(writer, "via-promises");
await writer.close();
assertEqual(fs.readFileSync(textPath, "utf8"), "via-promises", "writeFile(FileHandle)");

await fs.promises.chmod(textPath, 0o644);
assertEqual(fs.statSync(textPath).mode & 0o777, windows ? 0o666 : 0o644, "promises.chmod");

const asyncTemp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "njs-platform-async-"));
assert(fs.statSync(asyncTemp).isDirectory(), "promises.mkdtemp");
assertEqual(fs.statSync(asyncTemp).mode & 0o777, tempMode, "promises.mkdtemp mode");
const asyncSymlink = asyncTemp + "/symlink";
await fs.promises.symlink(textPath, asyncSymlink);
assertEqual(await fs.promises.readlink(asyncSymlink), textPath, "promises.symlink/readlink");
const asyncHard = asyncTemp + "/hard";
await fs.promises.link(textPath, asyncHard);
assertEqual(fs.statSync(asyncHard).ino, fs.statSync(textPath).ino, "promises.link");
await fs.promises.truncate(asyncHard, 1);
assertEqual(fs.readFileSync(textPath, "utf8"), "v", "promises.truncate");

const callbackValue = await new Promise((resolve, reject) => {
    fs.readFile(textPath, "utf8", (error, value) => {
        if (error) reject(error);
        else resolve(value);
    });
});
assertEqual(callbackValue, "v", "callback fs.readFile");
await new Promise((resolve, reject) => {
    fs.fstat(fs.openSync(textPath, "r"), (error, value) => {
        if (error) reject(error);
        else {
            try {
                assert(value.isFile(), "callback fstat");
                resolve();
            } catch (assertion) {
                reject(assertion);
            }
        }
    });
});

// Streams: pipe with a small highWaterMark exercises push() backpressure.
const streamPath = temp + "/stream.bin";
const streamData = Buffer.from("0123456789".repeat(4000));
fs.writeFileSync(streamPath, streamData);
const streamed = [];
await new Promise((resolve, reject) => {
    const source = fs.createReadStream(streamPath, { highWaterMark: 512 });
    source.on("data", (chunk) => streamed.push(Buffer.from(chunk)));
    source.on("error", reject);
    source.on("end", resolve);
});
const streamedAll = Buffer.concat(streamed);
assertEqual(streamedAll.length, streamData.length, "createReadStream length");
assert(streamedAll.equals(streamData), "createReadStream bytes");

const copiedPath = temp + "/copied.bin";
await new Promise((resolve, reject) => {
    const source = fs.createReadStream(streamPath, { highWaterMark: 512 });
    const destination = fs.createWriteStream(copiedPath, { highWaterMark: 512 });
    source.on("error", reject);
    destination.on("error", reject);
    destination.on("finish", resolve);
    source.pipe(destination);
});
const copied = fs.readFileSync(copiedPath);
assertEqual(copied.length, streamData.length, "createWriteStream length");
assert(copied.equals(streamData), "createWriteStream bytes");

const p = globalThis.process;
assert(p === processModule, "node:process identity");
assert(/^v\d+\.\d+\.\d+$/.test(p.version), "process.version format");
assert(Number(p.version.slice(1).split(".")[0]) >= 18, "process.version major");
assertEqual(p.versions.node, p.version.slice(1), "process.versions.node matches process.version");
assertEqual(p.release.name, "node", "process.release.name");
if (typeof p.versions.nanojs === "string") {
    assertEqual(p.version, "v24.24.0", "process.version compatibility baseline");
    assertEqual(p.release.lts, "Krypton", "process.release.lts");
    assert(!("modules" in p.versions), "no native addon ABI");
    assert(p.features.inspector, "in-process inspector sessions");
    assert(Array.isArray(p.config.variables.node_builtin_shareable_builtins), "shared builtins");
    assert(p.versions.nanojs.length > 0, "process.versions.nanojs");
    assert(Object.keys(p.versions).includes("nanojs"), "runtime identity is enumerable");
    assertEqual(p.config.variables.napi_build_version, p.versions.napi, "native addon version");
    assertEqual(p.config.variables.node_use_amaro, false, "Amaro availability");
}
for (const [obj, key] of [[p, "version"], [p, "versions"], [p, "release"], [p.versions, "node"], [p.versions, p.versions.nanojs ? "nanojs" : "modules"]]) {
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    assert(!descriptor.writable && descriptor.enumerable && descriptor.configurable, key + " descriptor");
}
assert(typeof p.uptime() === "number" && p.uptime() >= 0, "process.uptime");
const start = p.hrtime();
await new Promise((resolve) => setTimeout(resolve, 5));
const elapsed = p.hrtime(start);
assert(elapsed[0] >= 0 && elapsed[1] >= 0 && elapsed[1] < 1e9, "process.hrtime");
const big = p.hrtime.bigint();
assert(typeof big === "bigint" && big > 0n, "process.hrtime.bigint");
const memory = p.memoryUsage();
assert(memory.rss > 0 && memory.heapTotal > 0 && memory.heapUsed >= 0, "process.memoryUsage");
assertEqual(typeof p.memoryUsage.rss(), "number", "process.memoryUsage.rss");
const firstCpu = p.cpuUsage();
const secondCpu = p.cpuUsage(firstCpu);
assert(secondCpu.user >= 0 && secondCpu.system >= 0, "process.cpuUsage delta");
assertEqual(p.kill(p.pid, 0), true, "process.kill(self, 0)");
if (windows) {
    throws(() => p.kill(p.pid, "SIGCONT"), { code: "ERR_UNKNOWN_SIGNAL" });
    for (const key of ["uid", "gid", "euid", "egid", "getuid", "getgid", "geteuid", "getegid"]) {
        assert(!(key in p), "unexpected process." + key);
    }
} else {
    assertEqual(p.kill(p.pid, "SIGCONT"), true, "process.kill(self, SIGCONT)");
    assertEqual(typeof p.uid, "number", "process.uid");
    assertEqual(typeof p.gid, "number", "process.gid");
    assertEqual(p.getuid(), p.uid, "process.getuid");
    assertEqual(p.geteuid(), p.euid, "process.geteuid");
    assertEqual(p.getgid(), p.gid, "process.getgid");
    assertEqual(p.getegid(), p.egid, "process.getegid");
}

let events = 0;
const listener = () => { events += 1; };
p.on("custom", listener);
assertEqual(p.listenerCount("custom"), 1, "process.on/listenerCount");
assertEqual(p.emit("custom"), true, "process.emit");
p.off("custom", listener);
assertEqual(p.emit("custom"), false, "process.off");
p.once("once", () => { events += 10; });
p.emit("once");
p.emit("once");
assertEqual(events, 11, "process.once");

assert(os.availableParallelism() >= 1, "os.availableParallelism");
const cpus = os.cpus();
assert(cpus.length >= 1 && typeof cpus[0].model === "string", "os.cpus");
assert(typeof cpus[0].times.idle === "number", "os.cpus times");
assert(os.totalmem() > 0, "os.totalmem");
assert(os.freemem() > 0, "os.freemem");
assert(os.uptime() > 0, "os.uptime");
const load = os.loadavg();
assert(Array.isArray(load) && load.length === 3, "os.loadavg");
const user = os.userInfo();
assert(Number.isInteger(user.uid) && Number.isInteger(user.gid), "os.userInfo ids");
assert(typeof user.username === "string" && typeof user.homedir === "string", "os.userInfo fields");
assert(os.getPriority() >= -20 && os.getPriority() <= 19, "os.getPriority");
assertEqual(os.constants.signals.SIGTERM, 15, "os.constants.signals");
assertEqual(os.constants.UV_UDP_REUSEADDR, 4, "os.constants.UV_UDP_REUSEADDR");
if (windows) {
    for (const signal of ["SIGCONT", "SIGIOT", "SIGPOLL"]) {
        assert(!(signal in os.constants.signals), "unexpected signal " + signal);
    }
} else {
    assertEqual(os.constants.signals.SIGIOT, os.constants.signals.SIGABRT, "os.constants SIGIOT");
    assertEqual(os.constants.signals.SIGPOLL, os.constants.signals.SIGIO, "os.constants SIGPOLL");
}
if (processModule.platform === "linux") {
    assertEqual(os.constants.dlopen.RTLD_LAZY, 1, "os.constants.dlopen");
    assertEqual(os.constants.dlopen.RTLD_NOW, 2, "os.constants.dlopen NOW");
    assertEqual(os.constants.errno.ENOENT, 2, "os.constants.errno ENOENT");
    assertEqual(os.constants.errno.EWOULDBLOCK, os.constants.errno.EAGAIN,
        "os.constants.errno EWOULDBLOCK");
}

assert(typeof osNamespace.machine === "function", "ESM os.machine export");
assert(osNamespace.machine === os.machine, "ESM os.machine identity");
assert(typeof os.machine() === "string" && os.machine().length > 0, "os.machine");
assert(typeof osNamespace.version === "function", "ESM os.version export");
assert(osNamespace.version === os.version, "ESM os.version identity");
assert(typeof os.version() === "string", "os.version");
assert(typeof osNamespace.networkInterfaces === "function", "ESM os.networkInterfaces export");
assert(osNamespace.networkInterfaces === os.networkInterfaces, "ESM os.networkInterfaces identity");

const interfaces = os.networkInterfaces();
assert(interfaces !== null && typeof interfaces === "object", "os.networkInterfaces object");
const interfaceNames = Object.keys(interfaces);
assert(interfaceNames.length > 0, "os.networkInterfaces has entries");
let sawLoopback = false;
for (const name of interfaceNames) {
    const entries = interfaces[name];
    assert(Array.isArray(entries), "os.networkInterfaces list for " + name);
    for (const entry of entries) {
        assert(typeof entry.address === "string" && entry.address.length > 0,
            "os.networkInterfaces address");
        assert(typeof entry.netmask === "string", "os.networkInterfaces netmask");
        assert(entry.family === "IPv4" || entry.family === "IPv6",
            "os.networkInterfaces family");
        assert(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(entry.mac),
            "os.networkInterfaces mac");
        assertEqual(typeof entry.internal, "boolean", "os.networkInterfaces internal");
        assert(typeof entry.cidr === "string" && entry.cidr.includes("/"),
            "os.networkInterfaces cidr");
        if (entry.family === "IPv6") {
            assertEqual(typeof entry.scopeid, "number", "os.networkInterfaces scopeid");
        } else if (entry.internal) {
            sawLoopback = true;
        }
    }
}
assert(sawLoopback, "os.networkInterfaces loopback");

p.once("exit", (code) => {
    process.stdout.write("exit-event:" + code + "\n");
});
process.stdout.write("node-platform-extra ok\n");
p.exit(0);
