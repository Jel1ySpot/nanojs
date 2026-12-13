(function bootstrapStdApi() {
"use strict";

const njs = globalThis.njs;
if (!njs || typeof njs !== "object") {
    throw new Error("nanojs:std-api bootstrap requires globalThis.njs");
}
const codec = globalThis.__njs_codec;
if (!codec) {
    throw new Error("nanojs:std-api bootstrap requires the private codec");
}
const nativeFs = globalThis.__njs_fs;
const {
    asUint8Array,
    bytesFrom,
    encodeString,
} = codec;

const argv = Array.isArray(globalThis.__njs_argv) ? globalThis.__njs_argv.slice() : [];

// ---------------------------------------------------------------------------
// Public njs.process adaptation.
// ---------------------------------------------------------------------------

njs.process.argv = argv;
njs.process.execArgv = [];

let exitCode;
let hasExitCode = false;

function exitCodeTypeError(value) {
    const error = new TypeError(
        'The "code" argument must be of type number. ' +
        "Received type " + typeof value + " (" + String(value) + ")",
    );
    error.code = "ERR_INVALID_ARG_TYPE";
    return error;
}

function exitCodeRangeError(value, message) {
    const error = new RangeError(
        'The value of "code" is out of range. ' + message + " Received " + String(value),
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
        njs.process.setExitCode(0);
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
        throw exitCodeRangeError(
            code,
            "It must be >= -9007199254740991 && <= 9007199254740991.",
        );
    }
    exitCode = code | 0;
    hasExitCode = true;
    njs.process.setExitCode(exitCode);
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

const nativeExit = njs.process.exit;
njs.process.exit = function exit(code) {
    if (arguments.length !== 0) {
        setExitCode(code);
    }
    nativeExit(hasExitCode ? exitCode : 0);
};

function makeEnv() {
    const target = njs.process.envSnapshot();
    return new Proxy(target, {
        set(object, key, value) {
            if (typeof key !== "string") return false;
            const text = String(value);
            object[key] = text;
            njs.process.setEnv(key, text);
            return true;
        },
        deleteProperty(object, key) {
            if (typeof key !== "string") return false;
            delete object[key];
            njs.process.unsetEnv(key);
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
            njs.process.setEnv(key, text);
            return true;
        },
    });
}

njs.process.env = makeEnv();

const nativeNextTick = njs.process.nextTick;
njs.process.nextTick = function nextTick(callback, ...args) {
    if (typeof callback !== "function") {
        throw new TypeError("The callback argument must be a function");
    }
    nativeNextTick(() => callback(...args));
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

njs.process.stdout = makeStream(njs.process.stdoutWrite);
njs.process.stderr = makeStream(njs.process.stderrWrite);

// ---------------------------------------------------------------------------
// Async filesystem primitives. Only present when async-io is enabled.
// ---------------------------------------------------------------------------

function promiseFromNative(name, ...args) {
    return new Promise((resolve, reject) => {
        nativeFs[name](...args, resolve, reject);
    });
}

if (nativeFs && typeof nativeFs._readFile === "function") {
    njs.fs.readFile = (path) => promiseFromNative("_readFile", String(path));
    njs.fs.readTextFile = (path) =>
        promiseFromNative("_readTextFile", String(path));
    njs.fs.writeFile = (path, data) =>
        promiseFromNative("_writeFile", String(path), bytesFrom(data));
    njs.fs.appendFile = (path, data) =>
        promiseFromNative("_appendFile", String(path), bytesFrom(data));
    njs.fs.readdir = (path) => promiseFromNative("_readdir", String(path));
    njs.fs.mkdir = (path, recursive = false) =>
        promiseFromNative("_mkdir", String(path), Boolean(recursive));
    njs.fs.remove = (path, recursive = false, force = false) =>
        promiseFromNative("_remove", String(path), Boolean(recursive), Boolean(force));
    njs.fs.rename = (from, to) =>
        promiseFromNative("_rename", String(from), String(to));
    njs.fs.copyFile = (from, to, mode = 0) =>
        promiseFromNative("_copyFile", String(from), String(to), mode);
    njs.fs.stat = (path, follow = true) =>
        promiseFromNative("_stat", String(path), Boolean(follow));
    njs.fs.lstat = (path) => promiseFromNative("_stat", String(path), false);
    njs.fs.realpath = (path) => promiseFromNative("_realpath", String(path));
    njs.fs.access = (path) => promiseFromNative("_access", String(path));
}
if (!globalThis.__njs_node_bridge) delete globalThis.__njs_fs;
})();
