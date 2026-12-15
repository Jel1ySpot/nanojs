import native from "njs:native/std";
import runtime from "njs:native/runtime";
import { defineGlobal } from "./globals.js";
import codec from "./codec.js";

const { nativeFs, process: nativeProcess } = native;
const { asUint8Array, bytesFrom, encodeString } = codec;

// Keep the public surface independent of private native bindings.
function select(source, names) {
    return Object.fromEntries(
        names.filter((name) => Object.hasOwn(source, name)).map((name) => [name, source[name]])
    );
}

const njs = {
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
    configurable: true,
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
    const target = nativeProcess.envSnapshot();
    return new Proxy(target, {
        set(object, key, value) {
            if (typeof key !== "string") return false;
            const text = String(value);
            object[key] = text;
            nativeProcess.setEnv(key, text);
            return true;
        },
        deleteProperty(object, key) {
            if (typeof key !== "string") return false;
            delete object[key];
            nativeProcess.unsetEnv(key);
            return true;
        },
        defineProperty(object, key, descriptor) {
            if (typeof key !== "string") return false;
            const value = "value" in descriptor ? descriptor.value : object[key];
            const text = String(value);
            Object.defineProperty(object, key, {
                enumerable: true,
                configurable: true,
                writable: true,
                value: text,
            });
            nativeProcess.setEnv(key, text);
            return true;
        },
    });
}

njs.process.env = makeEnv();

const nativeNextTick = nativeProcess.nextTick;
njs.process.nextTick = function nextTick(callback, ...args) {
    if (typeof callback !== "function") {
        throw new TypeError("The callback argument must be a function");
    }
    const tick = {
        ["process.processTicksAndRejections"]() {
            return callback(...args);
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
