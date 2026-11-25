(function bootstrapNode() {
"use strict";

const njs = globalThis.njs;
const codec = globalThis.__njs_codec;
if (!njs || !codec) {
    throw new Error("nanojs:node bootstrap requires std-api");
}

const path = globalThis.__njs_path;
const nfs = njs.fs;
const hasAsyncFs = typeof nfs.readFile === "function";
const hasTimers = typeof __njs_timer_start === "function";

const nodeBridge = globalThis.__njs_node_bridge;
delete globalThis.__njs_node_bridge;
if (
    !nodeBridge ||
    typeof nodeBridge.makeRequire !== "function" ||
    typeof nodeBridge.fileUrlToPath !== "function" ||
    !Array.isArray(nodeBridge.builtinAliases) ||
    !Array.isArray(nodeBridge.asyncIoBuiltins)
) {
    throw new Error("nanojs:node bootstrap requires the private module bridge");
}
const cjsMakeRequire = nodeBridge.makeRequire;
const nativeFileUrlToPath = nodeBridge.fileUrlToPath;
const nativeBuiltinAliases = nodeBridge.builtinAliases;
const nativeAsyncIoBuiltins = nodeBridge.asyncIoBuiltins;

// Node exposes `global` as an alias of the realm's global object.
globalThis.global = globalThis;

// ---------------------------------------------------------------------------
// Buffer
// ---------------------------------------------------------------------------

class Buffer extends Uint8Array {
    constructor(value, encodingOrOffset, length) {
        if (typeof value === "number") {
            super(value);
        } else if (typeof value === "string") {
            super(codec.encodeString(value, encodingOrOffset));
        } else if (value instanceof ArrayBuffer) {
            super(value, encodingOrOffset || 0, length);
        } else if (ArrayBuffer.isView(value)) {
            super(value.buffer, value.byteOffset, value.byteLength);
        } else if (Array.isArray(value)) {
            super(value);
        } else if (value === undefined || value === null) {
            super(0);
        } else if (typeof value === "object" && value.type === "Buffer" && Array.isArray(value.data)) {
            super(value.data);
        } else {
            super(value);
        }
    }

    static from(value, encodingOrOffset, length) {
        if (typeof value === "string") {
            return new Buffer(value, encodingOrOffset);
        }
        if (value instanceof ArrayBuffer) {
            return new Buffer(value, encodingOrOffset, length);
        }
        if (ArrayBuffer.isView(value)) {
            // Copy, matching Node's Buffer.from(typedArray).
            const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
            const output = new Buffer(view.length);
            output.set(view);
            return output;
        }
        if (Array.isArray(value)) {
            return new Buffer(value);
        }
        if (typeof value === "object" && value !== null && value.type === "Buffer" && Array.isArray(value.data)) {
            return new Buffer(value.data);
        }
        throw new TypeError("Buffer.from expects a string, array, ArrayBuffer, or view");
    }

    static alloc(size, fill = 0, encoding) {
        const buffer = new Buffer(Number(size));
        if (fill !== 0 && fill !== undefined) buffer.fill(fill, 0, buffer.length, encoding);
        return buffer;
    }

    static allocUnsafe(size) {
        return new Buffer(Number(size));
    }

    static allocUnsafeSlow(size) {
        return new Buffer(Number(size));
    }

    static byteLength(value, encoding) {
        if (typeof value === "string") return codec.encodeString(value, encoding).length;
        if (ArrayBuffer.isView(value)) return value.byteLength;
        if (value instanceof ArrayBuffer) return value.byteLength;
        throw new TypeError("Buffer.byteLength expects a string, ArrayBuffer, or view");
    }

    static concat(list, totalLength) {
        if (!Array.isArray(list)) throw new TypeError("Buffer.concat expects an array");
        let total = totalLength;
        if (total === undefined) {
            total = list.reduce((sum, item) => sum + item.length, 0);
        }
        const output = new Buffer(Number(total));
        let offset = 0;
        for (const item of list) {
            if (!(item instanceof Uint8Array)) throw new TypeError("Buffer.concat expects buffers");
            const available = Math.min(item.length, output.length - offset);
            output.set(item.subarray(0, available), offset);
            offset += available;
            if (offset >= output.length) break;
        }
        return output;
    }

    static isBuffer(value) {
        return value instanceof Buffer;
    }

    static isEncoding(encoding) {
        try {
            codec.normalizeEncoding(encoding);
            return true;
        } catch (_) {
            return false;
        }
    }

    static compare(left, right) {
        return Buffer.from(left).compare(Buffer.from(right));
    }

    toString(encoding = "utf8", start = 0, end = this.length) {
        return codec.decodeBytes(this, encoding, start, end);
    }

    toJSON() {
        return { type: "Buffer", data: Array.from(this) };
    }

    equals(other) {
        if (!(other instanceof Uint8Array) || other.length !== this.length) return false;
        for (let index = 0; index < this.length; index += 1) {
            if (this[index] !== other[index]) return false;
        }
        return true;
    }

    compare(other) {
        const length = Math.min(this.length, other.length);
        for (let index = 0; index < length; index += 1) {
            if (this[index] !== other[index]) return this[index] < other[index] ? -1 : 1;
        }
        if (this.length === other.length) return 0;
        return this.length < other.length ? -1 : 1;
    }

    copy(target, targetStart = 0, sourceStart = 0, sourceEnd = this.length) {
        const start = Math.max(0, Number(sourceStart) || 0);
        const end = Math.min(this.length, sourceEnd === undefined ? this.length : Number(sourceEnd));
        const destination = Math.max(0, Number(targetStart) || 0);
        if (end <= start) return 0;
        const count = Math.min(end - start, target.length - destination);
        if (count <= 0) return 0;
        target.set(this.subarray(start, start + count), destination);
        return count;
    }

    fill(value, start = 0, end = this.length, encoding = "utf8") {
        start = Math.max(0, Math.trunc(Number(start) || 0));
        end = Math.min(this.length, end === undefined ? this.length : Math.max(0, Math.trunc(Number(end))));
        if (end <= start) return this;
        if (typeof value === "number") {
            for (let index = start; index < end; index += 1) this[index] = value & 0xff;
        } else {
            const bytes = typeof value === "string"
                ? codec.encodeString(value, encoding)
                : codec.bytesFrom(value);
            if (bytes.length === 0) return this;
            let source = 0;
            for (let index = start; index < end; index += 1) {
                this[index] = bytes[source];
                source = (source + 1) % bytes.length;
            }
        }
        return this;
    }

    write(string, offset = 0, length, encoding = "utf8") {
        if (typeof length === "string") {
            encoding = length;
            length = undefined;
        }
        const bytes = codec.encodeString(String(string), encoding);
        const start = Math.max(0, Math.trunc(Number(offset) || 0));
        const count = Math.min(
            length === undefined ? bytes.length : Number(length),
            bytes.length,
            this.length - start,
        );
        for (let index = 0; index < count; index += 1) this[start + index] = bytes[index];
        return Math.max(0, count);
    }

    readUInt8(offset = 0) {
        return this[offset];
    }
    readInt8(offset = 0) {
        const value = this[offset];
        return value & 0x80 ? value - 0x100 : value;
    }
    readUInt16LE(offset = 0) {
        return this[offset] | (this[offset + 1] << 8);
    }
    readUInt16BE(offset = 0) {
        return (this[offset] << 8) | this[offset + 1];
    }
    readUInt32LE(offset = 0) {
        return (this[offset] | (this[offset + 1] << 8) | (this[offset + 2] << 16) | (this[offset + 3] << 24)) >>> 0;
    }
    readUInt32BE(offset = 0) {
        return ((this[offset] << 24) | (this[offset + 1] << 16) | (this[offset + 2] << 8) | this[offset + 3]) >>> 0;
    }
    writeUInt8(value, offset = 0) {
        this[offset] = value & 0xff;
        return offset + 1;
    }
    writeUInt16LE(value, offset = 0) {
        this[offset] = value & 0xff;
        this[offset + 1] = (value >>> 8) & 0xff;
        return offset + 2;
    }
    writeUInt16BE(value, offset = 0) {
        this[offset] = (value >>> 8) & 0xff;
        this[offset + 1] = value & 0xff;
        return offset + 2;
    }
    writeUInt32LE(value, offset = 0) {
        this[offset] = value & 0xff;
        this[offset + 1] = (value >>> 8) & 0xff;
        this[offset + 2] = (value >>> 16) & 0xff;
        this[offset + 3] = (value >>> 24) & 0xff;
        return offset + 4;
    }
    writeUInt32BE(value, offset = 0) {
        this[offset] = (value >>> 24) & 0xff;
        this[offset + 1] = (value >>> 16) & 0xff;
        this[offset + 2] = (value >>> 8) & 0xff;
        this[offset + 3] = value & 0xff;
        return offset + 4;
    }
}

globalThis.Buffer = Buffer;

// ---------------------------------------------------------------------------
// process
// ---------------------------------------------------------------------------

const process = Object.defineProperties({}, Object.getOwnPropertyDescriptors(njs.process));
// Baseline reported to JavaScript bundles that gate features on a minimum Node
// version. It is not the nanojs package version and does not imply API parity:
// the supported Node surface is documented individually in README.md.
const NODE_COMPATIBILITY_VERSION = "18.0.0";
process.title = "nanojs";
process.platform = njs.process.platform();
process.arch = njs.process.arch();
process.pid = njs.process.pid();
process.ppid = njs.process.ppid();
process.version = "v" + NODE_COMPATIBILITY_VERSION;
process.versions = {
    node: NODE_COMPATIBILITY_VERSION,
    nanojs: String(globalThis.__njs_package_version || "0.1.0"),
};
process.release = { name: "nanojs" };
globalThis.process = process;

// ---------------------------------------------------------------------------
// node:fs and node:fs/promises
// ---------------------------------------------------------------------------

function optionEncoding(options, fallback) {
    if (options === undefined || options === null) return fallback;
    if (typeof options === "string") {
        return options === "buffer" ? "buffer" : codec.normalizeEncoding(options);
    }
    if (typeof options === "object" && options.encoding !== undefined && options.encoding !== null) {
        return options.encoding === "buffer" ? "buffer" : codec.normalizeEncoding(options.encoding);
    }
    return fallback;
}

function toPath(value) {
    if (typeof URL !== "undefined" && value instanceof URL) {
        if (value.protocol !== "file:") throw new TypeError("Only file: URLs are supported");
        return decodeURIComponent(value.pathname);
    }
    if (value instanceof Uint8Array) return codec.decodeBytes(value, "utf8");
    return String(value);
}

class Stats {
    constructor(data) {
        this.dev = data.dev;
        this.ino = data.ino;
        this.mode = data.mode;
        this.nlink = data.nlink;
        this.uid = data.uid;
        this.gid = data.gid;
        this.rdev = data.rdev;
        this.size = data.size;
        this.blksize = data.blksize;
        this.blocks = data.blocks;
        this.atimeMs = data.atimeMs;
        this.mtimeMs = data.mtimeMs;
        this.ctimeMs = data.ctimeMs;
        this.birthtimeMs = data.birthtimeMs;
        this.atime = new Date(data.atimeMs);
        this.mtime = new Date(data.mtimeMs);
        this.ctime = new Date(data.ctimeMs);
        this.birthtime = new Date(data.birthtimeMs);
        this._isFile = data.isFile;
        this._isDirectory = data.isDirectory;
        this._isSymbolicLink = data.isSymbolicLink;
    }
    isFile() {
        return this._isFile;
    }
    isDirectory() {
        return this._isDirectory;
    }
    isSymbolicLink() {
        return this._isSymbolicLink;
    }
    isBlockDevice() {
        return false;
    }
    isCharacterDevice() {
        return false;
    }
    isFIFO() {
        return false;
    }
    isSocket() {
        return false;
    }
}

class Dirent {
    constructor(path, entry) {
        this.name = entry.name;
        this.parentPath = path;
        this.path = path;
        this._kind = entry.kind;
    }
    isFile() {
        return this._kind === "file";
    }
    isDirectory() {
        return this._kind === "dir";
    }
    isSymbolicLink() {
        return this._kind === "symlink";
    }
    isBlockDevice() {
        return false;
    }
    isCharacterDevice() {
        return false;
    }
    isFIFO() {
        return false;
    }
    isSocket() {
        return false;
    }
}

function readFileSync(file, options) {
    const encoding = optionEncoding(options, null);
    const bytes = nfs.readFileSync(toPath(file));
    if (!encoding || encoding === "buffer") return Buffer.from(bytes);
    return codec.decodeBytes(bytes, encoding);
}

function writeFileSync(file, data, options) {
    const encoding = optionEncoding(options, "utf8");
    const bytes = typeof data === "string"
        ? codec.encodeString(data, encoding)
        : codec.bytesFrom(data);
    if (options?.flag !== undefined || options?.mode !== undefined) {
        const fd = fs.openSync(file, options.flag ?? "w", options.mode);
        try {
            let offset = 0;
            while (offset < bytes.length) {
                const count = fs.writeSync(fd, bytes, offset, bytes.length - offset);
                if (!count) throw Object.assign(new Error("write returned zero bytes"), { code: "EIO" });
                offset += count;
            }
        } finally {
            fs.closeSync(fd);
        }
        return;
    }
    nfs.writeFileSync(toPath(file), bytes);
}

function appendFileSync(file, data, options) {
    const encoding = optionEncoding(options, "utf8");
    const bytes = typeof data === "string"
        ? codec.encodeString(data, encoding)
        : codec.bytesFrom(data);
    nfs.appendFileSync(toPath(file), bytes);
}

function existsSync(file) {
    try {
        nfs.statSync(toPath(file), true);
        return true;
    } catch (_) {
        return false;
    }
}

function mkdirSync(file, options) {
    const recursive = Boolean(options && typeof options === "object" && options.recursive);
    nfs.mkdirSync(toPath(file), recursive);
}

function rmSync(file, options = {}) {
    nfs.removeSync(toPath(file), Boolean(options.recursive), Boolean(options.force));
}

function readdirSync(file, options = {}) {
    const entries = nfs.readdirSync(toPath(file));
    const withFileTypes = Boolean(options && options.withFileTypes);
    const encoding = optionEncoding(options, "utf8");
    if (withFileTypes) {
        return entries.map((entry) => new Dirent(toPath(file), entry));
    }
    if (encoding === "buffer") {
        return entries.map((entry) => Buffer.from(entry.name, "utf8"));
    }
    return entries.map((entry) => entry.name);
}

function makeStats(file, follow) {
    return new Stats(nfs.statSync(toPath(file), follow));
}

function statSync(file) {
    return makeStats(file, true);
}

function lstatSync(file) {
    return makeStats(file, false);
}

function realpathSync(file) {
    return nfs.realpathSync(toPath(file));
}

function accessSync(file) {
    nfs.accessSync(toPath(file));
}

const constants = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 };

const fs = {
    readFileSync,
    writeFileSync,
    appendFileSync,
    existsSync,
    mkdirSync,
    rmSync,
    renameSync(from, to) {
        nfs.renameSync(toPath(from), toPath(to));
    },
    copyFileSync(from, to) {
        nfs.copyFileSync(toPath(from), toPath(to));
    },
    readdirSync,
    statSync,
    lstatSync,
    realpathSync,
    accessSync,
    constants,
    Dirent,
    Stats,
};

let promises = null;
if (hasAsyncFs) {
    async function readFile(file, options) {
        const encoding = optionEncoding(options, null);
        const bytes = await nfs.readFile(toPath(file));
        if (!encoding || encoding === "buffer") return Buffer.from(bytes);
        return codec.decodeBytes(bytes, encoding);
    }
    async function writeFile(file, data, options) {
        const encoding = optionEncoding(options, "utf8");
        const bytes = typeof data === "string"
            ? codec.encodeString(data, encoding)
            : codec.bytesFrom(data);
        if (options?.flag !== undefined || options?.mode !== undefined) {
            const handle = await promises.open(file, options.flag ?? "w", options.mode);
            try { await handle.writeFile(bytes); } finally { await handle.close(); }
            return;
        }
        await nfs.writeFile(toPath(file), bytes);
    }
    async function appendFile(file, data, options) {
        const encoding = optionEncoding(options, "utf8");
        const bytes = typeof data === "string"
            ? codec.encodeString(data, encoding)
            : codec.bytesFrom(data);
        await nfs.appendFile(toPath(file), bytes);
    }
    async function mkdir(file, options) {
        await nfs.mkdir(toPath(file), Boolean(options && options.recursive));
    }
    async function rm(file, options = {}) {
        await nfs.remove(toPath(file), Boolean(options.recursive), Boolean(options.force));
    }
    async function readdir(file, options = {}) {
        const entries = await nfs.readdir(toPath(file));
        if (options && options.withFileTypes) {
            return entries.map((entry) => new Dirent(toPath(file), entry));
        }
        return entries.map((entry) => entry.name);
    }
    promises = {
        readFile,
        writeFile,
        appendFile,
        mkdir,
        rm,
        rename: (from, to) => nfs.rename(toPath(from), toPath(to)),
        copyFile: (from, to) => nfs.copyFile(toPath(from), toPath(to)),
        readdir,
        stat: async (file) => new Stats(await nfs.stat(toPath(file), true)),
        lstat: async (file) => new Stats(await nfs.stat(toPath(file), false)),
        realpath: (file) => nfs.realpath(toPath(file)),
        access: (file) => nfs.access(toPath(file)),
    };
    fs.promises = promises;
}

// ---------------------------------------------------------------------------
// node:process, node:os, node:buffer
// ---------------------------------------------------------------------------

const os = {
    EOL: njs.os.eol(),
    devNull: njs.os.devNull(),
    platform: njs.os.platform,
    arch: njs.os.arch,
    type: njs.os.type,
    release: njs.os.release,
    hostname: njs.os.hostname,
    homedir: njs.os.homedir,
    tmpdir: njs.os.tmpdir,
    endianness: njs.os.endianness,
};

const bufferModule = {
    Buffer,
    constants: { MAX_LENGTH: 0x7fffffff, MAX_STRING_LENGTH: 0x1fffffe8 },
    atob: globalThis.__njs_atob,
    btoa: globalThis.__njs_btoa,
};

// ---------------------------------------------------------------------------
// node:timers and node:timers/promises
// ---------------------------------------------------------------------------

let timersModule = null;
let timerPromises = null;
if (hasTimers) {
    class Timeout {
        constructor(id) {
            this._id = id;
        }
        ref() {
            return this;
        }
        unref() {
            return this;
        }
        hasRef() {
            return true;
        }
        refresh() {
            return this;
        }
        [Symbol.toPrimitive]() {
            return this._id;
        }
    }

    function nodeSetTimeout(callback, delay = 0, ...args) {
        if (typeof callback !== "function") {
            throw new TypeError("setTimeout expects a function");
        }
        let ms = Number(delay);
        if (!Number.isFinite(ms) || ms < 0) ms = 0;
        if (ms > 2147483647) ms = 2147483647;
        return new Timeout(__njs_timer_start(0, ms, () => callback(...args)));
    }

    function nodeSetInterval(callback, delay = 0, ...args) {
        if (typeof callback !== "function") {
            throw new TypeError("setInterval expects a function");
        }
        let ms = Number(delay);
        if (!Number.isFinite(ms) || ms < 0) ms = 0;
        if (ms > 2147483647) ms = 2147483647;
        return new Timeout(__njs_timer_start(1, ms, () => callback(...args)));
    }

    function nodeClearTimer(handle) {
        if (handle === undefined || handle === null) return;
        const id = typeof handle === "object" ? handle._id : Number(handle);
        __njs_timer_clear(id);
    }

    function nodeSetImmediate(callback, ...args) {
        return nodeSetTimeout(callback, 0, ...args);
    }

    timersModule = {
        setTimeout: nodeSetTimeout,
        clearTimeout: nodeClearTimer,
        setInterval: nodeSetInterval,
        clearInterval: nodeClearTimer,
        setImmediate: nodeSetImmediate,
        clearImmediate: nodeClearTimer,
    };

    function timerPromise(ms, value, options = {}) {
        return new Promise((resolve, reject) => {
            const signal = options && options.signal;
            if (signal && signal.aborted) {
                reject(signal.reason);
                return;
            }
            let id = 0;
            const onAbort = () => {
                __njs_timer_clear(id);
                reject(signal.reason);
            };
            id = __njs_timer_start(0, ms, () => {
                if (signal) signal.removeEventListener("abort", onAbort);
                resolve(value);
            });
            if (signal) signal.addEventListener("abort", onAbort, { once: true });
        });
    }

    function intervalPromise(ms, value, options = {}) {
        const signal = options && options.signal;
        let done = false;
        let queue = [];
        let waiters = [];
        const finish = (reason) => {
            if (done) return;
            done = true;
            __njs_timer_clear(id);
            for (const waiter of waiters) {
                if (reason === undefined) waiter.resolve({ value: undefined, done: true });
                else waiter.reject(reason);
            }
            waiters = [];
        };
        const id = __njs_timer_start(1, ms, () => {
            if (waiters.length) waiters.shift().resolve({ value, done: false });
            else queue.push(value);
        });
        const onAbort = () => finish(signal.reason);
        if (signal) {
            if (signal.aborted) finish(signal.reason);
            else signal.addEventListener("abort", onAbort, { once: true });
        }
        return {
            next() {
                if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
                if (done) return Promise.resolve({ value: undefined, done: true });
                return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
            },
            return() {
                finish(undefined);
                return Promise.resolve({ value: undefined, done: true });
            },
            throw(error) {
                finish(error);
                return Promise.reject(error);
            },
            [Symbol.asyncIterator]() {
                return this;
            },
        };
    }

    timerPromises = {
        setTimeout: (ms, value, options) => timerPromise(Math.max(0, Number(ms) || 0), value, options),
        setImmediate: (value, options) => timerPromise(0, value, options),
        setInterval: (ms, value, options) => intervalPromise(Math.max(0, Number(ms) || 0), value, options),
        scheduler: {
            wait: (ms, options) => timerPromise(Math.max(0, Number(ms) || 0), undefined, options),
            yield: () => new Promise((resolve) => njs.process.nextTick(resolve)),
        },
    };

    if (typeof globalThis.setTimeout !== "function") {
        globalThis.setTimeout = nodeSetTimeout;
        globalThis.clearTimeout = nodeClearTimer;
        globalThis.setInterval = nodeSetInterval;
        globalThis.clearInterval = nodeClearTimer;
    }
    if (typeof globalThis.setImmediate !== "function") {
        globalThis.setImmediate = nodeSetImmediate;
        globalThis.clearImmediate = nodeClearTimer;
    }
}

// ---------------------------------------------------------------------------
// Built-in registry shared by CJS require and ESM facades.
// ---------------------------------------------------------------------------

const registry = new Map();

function registerBuiltin(canonical, value) {
    if (typeof canonical !== "string" || !canonical.startsWith("node:")) {
        throw new TypeError("built-in names must use the node: prefix");
    }
    if (registry.has(canonical)) {
        throw new Error("Node built-in already registered: " + canonical);
    }
    registry.set(canonical, value);
}

// The alias pairs come from the Rust resolver through the private bridge, so
// CJS, ESM facade resolution, `isBuiltin`, and `builtinModules` share one
// source of truth.
const BUILTIN_ALIASES = nativeBuiltinAliases.map((pair) => {
    if (
        !Array.isArray(pair) ||
        typeof pair[0] !== "string" ||
        typeof pair[1] !== "string" ||
        !pair[1].startsWith("node:")
    ) {
        throw new Error("nanojs:node bootstrap received an invalid alias table");
    }
    return [pair[0], pair[1]];
});
const BUILTIN_CANONICAL = new Map();
for (const [alias, canonical] of BUILTIN_ALIASES) {
    BUILTIN_CANONICAL.set(alias, canonical);
    if (!alias.startsWith("node:")) {
        BUILTIN_CANONICAL.set("node:" + alias, canonical);
    }
}

const ASYNC_IO_BUILTINS = new Set(nativeAsyncIoBuiltins);

registry.set("node:fs", fs);
if (promises) registry.set("node:fs/promises", promises);
registry.set("node:path", path);
registry.set("node:process", process);
registry.set("node:os", os);
registry.set("node:buffer", bufferModule);
if (timersModule) {
    // Node exposes the same promises object from node:timers and
    // node:timers/promises.
    timersModule.promises = timerPromises;
    registry.set("node:timers", timersModule);
    registry.set("node:timers/promises", timerPromises);
}

function canonicalBuiltin(specifier) {
    if (typeof specifier !== "string") return null;
    return BUILTIN_CANONICAL.get(specifier) || null;
}

process.getBuiltinModule = function getBuiltinModule(specifier) {
    if (typeof specifier !== "string") {
        const error = new TypeError("The 'id' argument must be a string");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const canonical = canonicalBuiltin(specifier);
    if (canonical === null || !registry.has(canonical)) return undefined;
    return registry.get(canonical);
};

function createRequireError(code, message) {
    const error = new TypeError(message);
    error.code = code;
    return error;
}

function fileUrlToPath(href) {
    const result = nativeFileUrlToPath(String(href));
    if (!result || result.ok !== true) {
        const code = result && typeof result.code === "string"
            ? result.code
            : "ERR_INVALID_ARG_VALUE";
        const message = result && typeof result.message === "string"
            ? result.message
            : "filename must be a file URL";
        throw createRequireError(code, message);
    }
    return result.path;
}

const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function createRequire(filename) {
    let target;
    if (typeof filename === "string") {
        if (filename.startsWith("/")) {
            target = filename;
        } else if (URL_SCHEME.test(filename)) {
            target = fileUrlToPath(filename);
        } else {
            throw createRequireError(
                "ERR_INVALID_ARG_VALUE",
                "The argument 'filename' must be an absolute path or a file URL",
            );
        }
    } else if (typeof URL !== "undefined" && filename instanceof URL) {
        target = fileUrlToPath(filename.href);
    } else {
        throw createRequireError(
            "ERR_INVALID_ARG_TYPE",
            "The argument 'filename' must be a string or URL",
        );
    }
    if (target.includes("\0")) {
        throw createRequireError(
            "ERR_INVALID_ARG_VALUE",
            "The argument 'filename' must not contain null bytes",
        );
    }
    if (target.endsWith("/")) target += ".nanojs-createRequire.js";
    return cjsMakeRequire(target, path.dirname(target));
}

function isBuiltin(specifier) {
    if (typeof specifier !== "string") return false;
    const canonical = canonicalBuiltin(specifier);
    return canonical !== null && registry.has(canonical);
}

function Module(id = "", parent = null) {
    // Node's `Module` is an ordinary function, not a class: calling it without
    // `new` returns undefined instead of throwing.
    if (!(this instanceof Module)) return undefined;
    this.id = id;
    this.path = id ? path.dirname(id) : ".";
    this.exports = {};
    this.filename = null;
    this.loaded = false;
    this.children = [];
    this.parent = parent || null;
    this.paths = [];
}

Module.prototype.require = function require(specifier) {
    if (typeof this.filename !== "string" || this.filename.length === 0) {
        const error = new TypeError("Module.require() requires a module with a filename");
        error.code = "ERR_INVALID_ARG_VALUE";
        throw error;
    }
    return createRequire(this.filename)(specifier);
};

// `require("module")` returns the constructor itself in Node, so the shared
// built-in object is the `Module` function rather than a plain namespace.
const moduleModule = Module;
moduleModule.createRequire = createRequire;
moduleModule.isBuiltin = isBuiltin;
moduleModule.builtinModules = [];
registry.set("node:module", moduleModule);

function finalizeBuiltins() {
    moduleModule.builtinModules = BUILTIN_ALIASES
        .filter(([, canonical]) => registry.has(canonical))
        .map(([alias]) => alias);
}

globalThis.__njs_finalize_builtins = finalizeBuiltins;
finalizeBuiltins();

globalThis.__njs_try_builtin = function tryBuiltin(specifier) {
    specifier = String(specifier);
    const canonical = canonicalBuiltin(specifier);
    if (!canonical) {
        if (specifier.startsWith("node:")) {
            const error = new Error("Unsupported Node built-in module '" + specifier + "'");
            error.code = "ERR_UNSUPPORTED_BUILTIN";
            throw error;
        }
        return null;
    }
    if (!registry.has(canonical)) {
        const feature = ASYNC_IO_BUILTINS.has(canonical) ? "async-io" : "node";
        const error = new Error(
            "Node built-in '" + canonical + "' requires the " + feature + " feature",
        );
        error.code = "ERR_NANOJS_UNAVAILABLE";
        throw error;
    }
    return registry.get(canonical);
};

globalThis.__njs_register_builtin = registerBuiltin;

globalThis.__njs_get_builtin = function getBuiltin(canonical) {
    const value = registry.get(canonical);
    if (!value) {
        const error = new Error("Node built-in module is not available: " + canonical);
        error.code = "ERR_UNSUPPORTED_BUILTIN";
        throw error;
    }
    return value;
};
})();
