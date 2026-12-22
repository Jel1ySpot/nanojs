import native from "njs:native/std";
import "./registry.js";
import runtime from "njs:native/runtime";
import { defineGlobal } from "./globals.js";
import { environmentObjects } from "./clone_state.js";
import codec from "./codec.js";

if (runtime.permissions) runtime.load("node/permission.js").install();
const { nativeFs, process: nativeProcess } = native;
const { asUint8Array, bytesFrom, encodeString } = codec;

// Keep the public surface independent of private native bindings.
function select(source, names) {
    return Object.fromEntries(
        names.filter((name) => Object.hasOwn(source, name)).map((name) => [name, source[name]])
    );
}

function compile(input, format, file) {
    if (typeof input !== "string")
        throw new TypeError((file ? "path" : "source") + " must be a string");
    if (typeof format !== "string") throw new TypeError("format must be a string");
    return native.compile(input, format, file);
}

const njs = {
    compile(source, format = "auto") {
        return compile(source, format, false);
    },
    compileFile(path, format = "auto") {
        return compile(path, format, true);
    },
    fs: select(native.fs, [
        "readFileSync",
        "readTextFileSync",
        "writeFileSync",
        "appendFileSync",
        "readdirSync",
        "mkdirSync",
        "removeSync",
        "renameSync",
        "copyFileSync",
        "statSync",
        "realpathSync",
        "accessSync",
    ]),
    process: select(nativeProcess, [
        "cwd",
        "chdir",
        "platform",
        "arch",
        "pid",
        "ppid",
        "hostname",
        "release",
    ]),
    os: select(native.os, [
        "platform",
        "arch",
        "type",
        "release",
        "machine",
        "version",
        "hostname",
        "homedir",
        "tmpdir",
        "endianness",
        "eol",
        "devNull",
        "availableParallelism",
        "totalmem",
        "freemem",
        "uptime",
        "loadavg",
        "cpus",
        "userInfo",
        "getPriority",
        "setPriority",
        "networkInterfaces",
    ]),
    heap: select(native.heap, [
        "statistics",
        "capture",
        "nodeKinds",
        "edgeKinds",
        "NODE_OBJECT",
        "NODE_BYTECODE",
        "NODE_SHAPE",
        "NODE_VAR_REF",
        "NODE_ASYNC_FUNCTION",
        "NODE_CONTEXT",
        "EDGE_INTERNAL",
        "EDGE_PROPERTY",
        "EDGE_PROTOTYPE",
        "EDGE_GETTER",
        "EDGE_SETTER",
    ]),
};

// ---------------------------------------------------------------------------
// Public njs.process adaptation.
// ---------------------------------------------------------------------------

njs.process.argv = runtime.argv.slice();
njs.process.execArgv = runtime.execArgv ?? [];

let exitCode;
let hasExitCode = false;

function exitCodeTypeError(value) {
    if (runtime.node) return runtime.load("node/errors.js").invalidArgType("code", "number", value);
    const error = new TypeError(
        'The "code" argument must be of type number. ' +
            "Received type " +
            typeof value +
            " (" +
            String(value) +
            ")"
    );
    error.code = "ERR_INVALID_ARG_TYPE";
    return error;
}

function exitCodeRangeError(value, message) {
    const error = new RangeError(
        'The value of "code" is out of range. ' + message + " Received " + String(value)
    );
    error.code = "ERR_OUT_OF_RANGE";
    return error;
}

// Node validates the assignment as an integer in the safe-integer range and
// stores the value in an int32 field, so values outside int32 wrap. null and
// undefined clear the explicit code and restore the default status of 0.
function setExitCode(value) {
    if (value === null || value === undefined) {
        hasExitCode = false;
        exitCode = undefined;
        nativeProcess.setExitCode(0);
        return;
    }
    let code = value;
    if (typeof code === "string" && code !== "") {
        const number = Number(code);
        if (!Number.isNaN(number)) code = number;
    }
    if (typeof code !== "number") {
        throw exitCodeTypeError(value);
    }
    if (!Number.isInteger(code)) {
        throw exitCodeRangeError(code, "It must be an integer.");
    }
    if (!Number.isSafeInteger(code)) {
        throw exitCodeRangeError(code, "It must be >= -9007199254740991 && <= 9007199254740991.");
    }
    exitCode = code | 0;
    hasExitCode = true;
    nativeProcess.setExitCode(exitCode);
}

Object.defineProperty(njs.process, "exitCode", {
    enumerable: true,
    configurable: !runtime.node,
    get() {
        return hasExitCode ? exitCode : undefined;
    },
    set(value) {
        setExitCode(value);
    },
});

const nativeExit = nativeProcess.exit;
njs.process.exit = function exit(code) {
    if (arguments.length !== 0) {
        setExitCode(code);
    }
    nativeExit(hasExitCode ? exitCode : 0);
};

function makeEnv() {
    const target = runtime.workerEnv ?? nativeProcess.envSnapshot();
    // Windows preserves spelling when enumerating environment variables.
    // A worker's private copy is case-sensitive on every platform.
    const names =
        !runtime.workerEnv && nativeProcess.platform() === "windows"
            ? new Map(Object.keys(target).map((name) => [name.toUpperCase(), name]))
            : null;
    function lookup(key) {
        return names && typeof key === "string" ? (names.get(key.toUpperCase()) ?? key) : key;
    }
    const trace = runtime.traceEnv;
    const proxy = new Proxy(target, {
        get(object, key, receiver) {
            if (trace && typeof key === "string") trace("get", key);
            if (runtime.sharedEnv && typeof key === "string")
                return (
                    runtime.sharedEnv.envGet(key) ??
                    Reflect.get(Object.getPrototypeOf(object), key, receiver)
                );
            return Reflect.get(object, lookup(key), receiver);
        },
        has(object, key) {
            if (trace && typeof key === "string") trace("query", key);
            if (runtime.sharedEnv && typeof key === "string")
                return (
                    runtime.sharedEnv.envGet(key) != null || key in Object.getPrototypeOf(object)
                );
            return lookup(key) in object;
        },
        ownKeys(object) {
            trace?.("enumerate");
            return runtime.sharedEnv ? runtime.sharedEnv.envKeys() : Reflect.ownKeys(object);
        },
        getOwnPropertyDescriptor(object, key) {
            if (trace && typeof key === "string") trace("query", key);
            if (!runtime.sharedEnv || typeof key !== "string")
                return Object.getOwnPropertyDescriptor(object, lookup(key));
            const value = runtime.sharedEnv.envGet(key);
            if (value != null)
                return { value, enumerable: true, writable: true, configurable: true };
        },
        set(object, key, value) {
            if (trace && typeof key === "string") trace("set", key);
            if (typeof key !== "string" || typeof value === "symbol")
                throw new TypeError("Cannot convert a Symbol value to a string");
            if (!key || key.includes("=") || key.includes("\0")) return true;
            const text = String(value).split("\0", 1)[0];
            key = lookup(key);
            names?.set(key.toUpperCase(), key);
            object[key] = text;
            runtime.sharedEnv?.envSet(key, text);
            if (!runtime.workerEnv) nativeProcess.setEnv(key, text);
            return true;
        },
        deleteProperty(object, key) {
            if (trace && typeof key === "string") trace("delete", key);
            if (typeof key !== "string" || !key || key.includes("=") || key.includes("\0"))
                return true;
            key = lookup(key);
            names?.delete(key.toUpperCase());
            delete object[key];
            runtime.sharedEnv?.envSet(key, null);
            if (!runtime.workerEnv) nativeProcess.unsetEnv(key);
            return true;
        },
        defineProperty(object, key, descriptor) {
            if (trace && typeof key === "string") trace("set", key);
            if (typeof key !== "string") return false;
            if ("get" in descriptor || "set" in descriptor)
                throw Object.assign(
                    new TypeError(
                        "'process.env' does not accept an accessor(getter/setter) descriptor"
                    ),
                    { code: "ERR_INVALID_OBJECT_DEFINE_PROPERTY" }
                );
            if (
                !descriptor.configurable ||
                !descriptor.writable ||
                !descriptor.enumerable ||
                !("value" in descriptor)
            )
                throw Object.assign(
                    new TypeError(
                        "'process.env' only accepts a configurable, writable, and enumerable data descriptor"
                    ),
                    { code: "ERR_INVALID_OBJECT_DEFINE_PROPERTY" }
                );
            const value = descriptor.value;
            const text = String(value);
            key = lookup(key);
            names?.set(key.toUpperCase(), key);
            Object.defineProperty(object, key, {
                enumerable: true,
                configurable: true,
                writable: true,
                value: text,
            });
            runtime.sharedEnv?.envSet(key, text);
            if (!runtime.workerEnv) nativeProcess.setEnv(key, text);
            return true;
        },
    });
    environmentObjects.add(proxy);
    return proxy;
}

njs.process.env = makeEnv();
// path.win32 is initialized before std_api. Share the live, realm-specific environment.
runtime.processEnv = njs.process.env;

const nativeNextTick = nativeProcess.nextTick;
njs.process.nextTick = function nextTick(callback, ...args) {
    if (typeof callback !== "function") {
        if (runtime.node)
            throw runtime.load("node/errors.js").invalidArgType("callback", "function", callback);
        throw new TypeError("The callback argument must be a function");
    }
    const context = runtime.tickContext;
    const frame = context?.init(callback);
    if (frame?.domain) callback = frame.domain.bind(callback);
    const tick = {
        ["process.processTicksAndRejections"]() {
            const prior = context?.enter(frame);
            try {
                if (!args.length) return callback();
                if (args.length === 1) return callback(args[0]);
                if (args.length === 2) return callback(args[0], args[1]);
                return callback(...args);
            } catch (error) {
                context?.failed();
                throw error;
            } finally {
                context?.leave(frame, prior);
            }
        },
    };
    nativeNextTick(tick["process.processTicksAndRejections"]);
};

function makeStream(writeNative) {
    return {
        isTTY: false,
        write(chunk, encoding, callback) {
            if (typeof encoding === "function") {
                callback = encoding;
                encoding = undefined;
            }
            let data;
            if (typeof chunk === "string") {
                if (encoding !== undefined) {
                    data = encodeString(chunk, encoding);
                } else {
                    data = chunk;
                }
            } else {
                const view = asUint8Array(chunk);
                if (!view) throw new TypeError("stream.write expects a string or Uint8Array");
                data = view;
            }
            writeNative(data);
            if (typeof callback === "function") {
                njs.process.nextTick(callback);
            }
            return true;
        },
    };
}

njs.process.stdout = makeStream(nativeProcess.stdoutWrite);
njs.process.stderr = makeStream(nativeProcess.stderrWrite);

// ---------------------------------------------------------------------------
// Async filesystem primitives. Only present when async-io is enabled.
// ---------------------------------------------------------------------------

if (nativeFs && typeof nativeFs._readFile === "function") {
    njs.fs.readFile = (path) => nativeFs._readFile(String(path));
    njs.fs.readTextFile = (path) => nativeFs._readTextFile(String(path));
    njs.fs.writeFile = (path, data) => nativeFs._writeFile(String(path), bytesFrom(data));
    njs.fs.appendFile = (path, data) => nativeFs._appendFile(String(path), bytesFrom(data));
    njs.fs.readdir = (path) => nativeFs._readdir(String(path));
    njs.fs.mkdir = (path, recursive = false) => nativeFs._mkdir(String(path), Boolean(recursive));
    njs.fs.remove = (path, recursive = false, force = false) =>
        nativeFs._remove(String(path), Boolean(recursive), Boolean(force));
    njs.fs.rename = (from, to) => nativeFs._rename(String(from), String(to));
    njs.fs.copyFile = (from, to, mode = 0) => nativeFs._copyFile(String(from), String(to), mode);
    njs.fs.stat = (path, follow = true) => nativeFs._stat(String(path), Boolean(follow));
    njs.fs.lstat = (path) => nativeFs._stat(String(path), false);
    njs.fs.realpath = (path) => nativeFs._realpath(String(path));
    njs.fs.access = (path) => nativeFs._access(String(path));
}

defineGlobal("njs", njs);
export default njs;
