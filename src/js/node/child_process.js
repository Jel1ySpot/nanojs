(function bootstrapChildProcess() {
"use strict";

const njs = globalThis.njs;
if (!njs || !njs.childProcess) return;

const native = njs.childProcess;
const getBuiltin = globalThis.__njs_get_builtin;
const registerBuiltin = globalThis.__njs_register_builtin;
if (typeof getBuiltin !== "function" || typeof registerBuiltin !== "function") {
    throw new Error("nanojs:child_process requires the Node built-in registry");
}

const { EventEmitter } = getBuiltin("node:events");
const { Readable, Writable } = getBuiltin("node:stream");
const { Buffer } = getBuiltin("node:buffer");
const path = getBuiltin("node:path");

// Keep in sync with MAX_IPC_FRAME in src/native/node_child_process.rs.
const MAX_IPC_MESSAGE = 4 * 1024 * 1024;

const SIGNAL_NAMES = new Set([
    "SIGHUP",
    "SIGINT",
    "SIGQUIT",
    "SIGILL",
    "SIGTRAP",
    "SIGABRT",
    "SIGBUS",
    "SIGFPE",
    "SIGKILL",
    "SIGUSR1",
    "SIGSEGV",
    "SIGUSR2",
    "SIGPIPE",
    "SIGALRM",
    "SIGTERM",
    "SIGCHLD",
    "SIGCONT",
    "SIGSTOP",
    "SIGTSTP",
    "SIGTTIN",
    "SIGTTOU",
    "SIGURG",
    "SIGXCPU",
    "SIGXFSZ",
    "SIGVTALRM",
    "SIGPROF",
    "SIGWINCH",
    "SIGIO",
    "SIGSYS",
]);

const DEFAULT_MAX_BUFFER = 1024 * 1024;
const STDIO_MODES = new Set(["pipe", "ignore", "inherit"]);

function codeError(code, message) {
    const error = new TypeError(message);
    error.code = code;
    return error;
}

function valueError(message) {
    return codeError("ERR_INVALID_ARG_VALUE", message);
}

function typeError(message) {
    return codeError("ERR_INVALID_ARG_TYPE", message);
}

function normalizeSignal(signal) {
    if (signal === undefined) return "SIGTERM";
    if (typeof signal === "number") {
        if (!Number.isInteger(signal) || signal <= 0) {
            throw codeError("ERR_UNKNOWN_SIGNAL", "Unknown signal: " + String(signal));
        }
        return signal;
    }
    if (typeof signal === "string") {
        const name = signal.startsWith("SIG") ? signal : "SIG" + signal;
        if (SIGNAL_NAMES.has(name)) return name;
    }
    throw codeError("ERR_UNKNOWN_SIGNAL", "Unknown signal: " + String(signal));
}

function nativeError(raw, fallbackMessage) {
    if (raw instanceof Error) return raw;
    const message = raw && typeof raw.message === "string" && raw.message.length > 0
        ? raw.message
        : fallbackMessage;
    const error = new Error(message);
    if (raw && typeof raw === "object") {
        if (raw.code !== undefined && raw.code !== null) error.code = raw.code;
        if (raw.errno !== undefined && raw.errno !== null) error.errno = raw.errno;
        if (raw.syscall !== undefined && raw.syscall !== null) error.syscall = raw.syscall;
        if (raw.path !== undefined && raw.path !== null) error.path = raw.path;
    }
    return error;
}

function unsupportedError(message) {
    return codeError("ERR_NANOJS_UNSUPPORTED", message);
}

function ipcChannelError() {
    return codeError("ERR_IPC_CHANNEL_CLOSED", "IPC channel is closed");
}

function serializeIpcMessage(message) {
    let text;
    try {
        text = JSON.stringify(message);
    } catch (error) {
        const wrapped = codeError(
            "ERR_CHILD_IPC_MESSAGE_NOT_SERIALIZABLE",
            "IPC messages must be JSON-serializable: " + error.message,
        );
        wrapped.cause = error;
        throw wrapped;
    }
    if (typeof text !== "string") {
        throw codeError(
            "ERR_CHILD_IPC_MESSAGE_NOT_SERIALIZABLE",
            "IPC messages must not be undefined, functions, or symbols",
        );
    }
    const size = Buffer.byteLength(text, "utf8");
    if (size > MAX_IPC_MESSAGE) {
        throw codeError(
            "ERR_CHILD_IPC_MESSAGE_TOO_LARGE",
            "IPC message of " + size + " bytes exceeds the " +
                MAX_IPC_MESSAGE + " byte nanojs limit",
        );
    }
    return text;
}

// child.send(message[, sendHandle[, options]][, callback]) and
// process.send share the same avoid-ambiguity rules.
function normalizeSendArguments(sendHandle, options, callback) {
    if (typeof sendHandle === "function") {
        callback = sendHandle;
        sendHandle = undefined;
        options = undefined;
    } else if (typeof options === "function") {
        callback = options;
        options = undefined;
    }
    if (sendHandle !== undefined && sendHandle !== null && sendHandle !== false) {
        throw unsupportedError(
            "nanojs IPC supports JSON messages but not handle passing",
        );
    }
    if (options !== undefined && options !== null && typeof options !== "object") {
        throw typeError("The argument 'options' must be an object");
    }
    return typeof callback === "function" ? callback : null;
}

function reportSendError(error, callback, emitter) {
    if (callback) {
        queueMicrotask(() => callback(error));
    } else if (emitter) {
        emitter.emit("error", error);
    }
}

function abortError() {
    const error = new Error("The operation was aborted");
    error.name = "AbortError";
    error.code = "ABORT_ERR";
    return error;
}

function normalizeAbortSignal(signal) {
    if (signal === undefined || signal === null) return null;
    if (typeof signal !== "object" || typeof signal.aborted !== "boolean") {
        throw typeError("The option 'signal' must be an AbortSignal");
    }
    if (typeof signal.addEventListener !== "function") {
        throw typeError("The option 'signal' must be an AbortSignal");
    }
    return signal;
}

function callNative(name, ...args) {
    return new Promise((resolve, reject) => {
        native[name](...args, resolve, reject);
    });
}

function checkNul(value, what) {
    if (value.includes("\0")) throw valueError(what + " must not contain null bytes");
}

function normalizeArguments(args, options) {
    if (Array.isArray(args)) {
        return { args, options: options === undefined || options === null ? {} : options };
    }
    if (args === undefined) {
        return { args: [], options: options === undefined || options === null ? {} : options };
    }
    if (args !== null && typeof args === "object") {
        if (options !== undefined && typeof options !== "function") {
            throw typeError("The argument 'options' must be an object");
        }
        return { args: [], options: args };
    }
    throw typeError("The argument 'args' must be an array");
}

function normalizeSpawnOptions(options) {
    if (options === undefined || options === null) return {};
    if (typeof options !== "object" || Array.isArray(options)) {
        throw typeError("The argument 'options' must be an object");
    }
    return options;
}

function normalizeCommand(value) {
    if (typeof value !== "string") throw typeError("The argument 'file' must be a string");
    if (value.length === 0) throw valueError("The argument 'file' must not be empty");
    checkNul(value, "The argument 'file'");
    return value;
}

function normalizeArgv(args) {
    if (!Array.isArray(args)) throw typeError("The argument 'args' must be an array");
    const output = new Array(args.length);
    for (let index = 0; index < args.length; index += 1) {
        const value = args[index];
        if (typeof value !== "string") {
            throw typeError("The argument 'args[" + index + "]' must be a string");
        }
        checkNul(value, "The argument 'args[" + index + "]'");
        output[index] = value;
    }
    return output;
}

function normalizeCwd(cwd) {
    if (cwd === undefined || cwd === null) return null;
    if (typeof cwd !== "string") throw typeError("The option 'cwd' must be a string");
    checkNul(cwd, "The option 'cwd'");
    return cwd;
}

function normalizeEnv(env) {
    if (env === undefined || env === null) return null;
    if (typeof env !== "object" || Array.isArray(env)) {
        throw typeError("The option 'env' must be an object");
    }
    const pairs = [];
    for (const key of Object.keys(env)) {
        const value = env[key];
        if (value === undefined) continue;
        const text = String(value);
        if (key.length === 0) throw valueError("Environment variable names must not be empty");
        if (key.includes("=") || key.includes("\0")) {
            throw valueError("Environment variable names must not contain '=' or null bytes");
        }
        if (text.includes("\0")) {
            throw valueError("Environment variable values must not contain null bytes");
        }
        pairs.push([key, text]);
    }
    return pairs;
}

function normalizeStdio(value) {
    if (value === undefined || value === null) return ["pipe", "pipe", "pipe"];
    if (typeof value === "string") {
        if (!STDIO_MODES.has(value)) throw valueError("Invalid stdio mode: " + value);
        return [value, value, value];
    }
    if (!Array.isArray(value)) {
        throw typeError("The option 'stdio' must be a string or an array");
    }
    if (value.length > 3) {
        throw valueError("nanojs child_process supports only stdio descriptors 0, 1, and 2");
    }
    const output = ["pipe", "pipe", "pipe"];
    for (let index = 0; index < value.length; index += 1) {
        const entry = value[index];
        if (entry === undefined || entry === null) continue;
        if (typeof entry !== "string" || !STDIO_MODES.has(entry)) {
            throw valueError(
                "nanojs child_process stdio entries must be 'pipe', 'ignore', or 'inherit'",
            );
        }
        output[index] = entry;
    }
    return output;
}

function modeNumber(mode) {
    if (mode === "pipe") return 0;
    if (mode === "ignore") return 1;
    return 2;
}

function quoteShellArg(argument) {
    const text = String(argument);
    if (text.length === 0) return "''";
    return "'" + text.replace(/'/g, "'\\''") + "'";
}

function shellInvocation(shell) {
    const platform = njs.process && typeof njs.process.platform === "function"
        ? njs.process.platform()
        : "linux";
    const windows = platform === "windows" || platform === "win32";
    if (typeof shell === "string" && shell.length > 0) {
        if (windows) return { file: shell, args: ["/d", "/s", "/c"] };
        return { file: shell, args: ["-c"] };
    }
    if (windows) {
        const comspec = process.env && process.env.ComSpec ? process.env.ComSpec : "cmd.exe";
        return { file: comspec, args: ["/d", "/s", "/c"] };
    }
    return { file: "/bin/sh", args: ["-c"] };
}

function shellLine(file, args) {
    const parts = [file, ...args];
    return parts.map(quoteShellArg).join(" ");
}

function shellSpawnLine(file, args) {
    // spawn(..., { shell: true }) treats the command itself as shell source;
    // only the argument list is quoted.
    if (args.length === 0) return file;
    return file + " " + args.map(quoteShellArg).join(" ");
}

class ChildProcess extends EventEmitter {
    constructor() {
        super();
        this.pid = undefined;
        this.stdin = null;
        this.stdout = null;
        this.stderr = null;
        this.killed = false;
        this.exitCode = null;
        this.signalCode = null;
        this.spawnfile = null;
        this.spawnargs = [];
        this.connected = false;
        this.channel = null;
        this._njsId = 0;
        this._stdoutDone = true;
        this._stderrDone = true;
        this._exitKnown = false;
        this._ipcDone = true;
        this._closed = false;
        this._njsSendQueue = [];
        this._njsSending = false;
    }

    kill(signal) {
        if (!this._njsId || this._closed) return false;
        const normalized = normalizeSignal(signal);
        const sent = native.kill(this._njsId, normalized);
        if (sent) this.killed = true;
        return sent;
    }

    ref() {
        if (!this._njsId || this._closed) return;
        try {
            native.setRef(this._njsId, true);
        } catch (_) {
            // The native handle may already be released.
        }
    }

    unref() {
        if (!this._njsId || this._closed) return;
        try {
            native.setRef(this._njsId, false);
        } catch (_) {
            // The native handle may already be released.
        }
    }

    // Low-level entry point exposed by Node on the prototype. nanojs's
    // public spawn() already builds a ChildProcess, so this adopts the same
    // high-level options (file/args/cwd/env/stdio/shell) on an existing
    // instance and additionally accepts Node's envPairs form.
    spawn(options) {
        if (options === null || typeof options !== "object" || Array.isArray(options)) {
            throw typeError("The argument 'options' must be an object");
        }
        if (this._njsId || this._exitKnown) {
            throw codeError(
                "ERR_INVALID_STATE",
                "ChildProcess instance has already been spawned",
            );
        }
        const file = normalizeCommand(options.file);
        const argv = options.args === undefined || options.args === null
            ? []
            : normalizeArgv(options.args);
        const config = Object.assign({}, normalizeSpawnOptions(options));
        if (config.env === undefined && Array.isArray(config.envPairs)) {
            const env = {};
            for (let index = 0; index < config.envPairs.length; index += 1) {
                const pair = config.envPairs[index];
                if (typeof pair !== "string") {
                    throw typeError(
                        "The option 'envPairs[" + index + "]' must be a string",
                    );
                }
                const separator = pair.indexOf("=");
                if (separator <= 0) continue;
                env[pair.slice(0, separator)] = pair.slice(separator + 1);
            }
            config.env = env;
        }
        let spawnFile = file;
        let spawnArgs = argv;
        if (config.shell !== undefined && config.shell !== false) {
            const shell = shellInvocation(config.shell);
            spawnFile = shell.file;
            spawnArgs = shell.args.concat([shellSpawnLine(file, argv)]);
        }
        spawnInternal(
            spawnFile,
            spawnArgs,
            config,
            false,
            file,
            [file, ...argv],
            this,
        );
    }

    send(message, sendHandle, options, callback) {
        const done = normalizeSendArguments(sendHandle, options, callback);
        if (!this.connected || this._closed) {
            const error = ipcChannelError();
            reportSendError(error, done, this);
            return false;
        }
        let text;
        try {
            text = serializeIpcMessage(message);
        } catch (error) {
            reportSendError(error, done, this);
            return false;
        }
        this._njsSendQueue.push({ text, callback: done });
        this._pumpSend();
        return true;
    }

    _pumpSend() {
        const child = this;
        if (this._njsSending || this._njsSendQueue.length === 0) return;
        if (!this.connected || this._closed) {
            this._failQueuedSends(ipcChannelError());
            return;
        }
        const item = this._njsSendQueue.shift();
        this._njsSending = true;
        const complete = (error) => {
            child._njsSending = false;
            if (item.callback) {
                item.callback(error);
            } else if (error && !child._closed) {
                child.emit("error", error);
            }
            child._pumpSend();
        };
        try {
            native.ipcWrite(
                this._njsId,
                item.text,
                () => complete(null),
                (raw) => complete(nativeError(raw, "child process IPC write failed")),
            );
        } catch (error) {
            complete(error);
        }
    }

    _failQueuedSends(error) {
        const queue = this._njsSendQueue.splice(0);
        for (const item of queue) {
            if (item.callback) {
                queueMicrotask(() => item.callback(error));
            } else {
                queueMicrotask(() => {
                    if (!this._closed) this.emit("error", error);
                });
            }
        }
    }

    disconnect() {
        if (!this.connected) return;
        this.connected = false;
        this.channel = null;
        this._failQueuedSends(ipcChannelError());
        try {
            native.ipcClose(this._njsId);
        } catch (_) {
            // The native handle may already be released.
        }
        this._ipcDone = true;
        // Node emits `disconnect` after `child.disconnect()` returns, so a
        // listener added immediately after the call still observes it.
        queueMicrotask(() => this.emit("disconnect"));
        this._maybeClose();
    }

    _attachIpc() {
        const child = this;
        this.connected = true;
        this._ipcDone = false;
        this.channel = {
            ref() {
                if (child.connected) {
                    try {
                        native.ipcSetRef(child._njsId, true);
                    } catch (_) {
                        // The handle may already be released.
                    }
                }
                return this;
            },
            unref() {
                if (child.connected) {
                    try {
                        native.ipcSetRef(child._njsId, false);
                    } catch (_) {
                        // The handle may already be released.
                    }
                }
                return this;
            },
            close() {
                child.disconnect();
            },
        };
        startParentIpc(child);
    }

    _ipcFinished(error) {
        if (this._ipcDone) return;
        this._ipcDone = true;
        this.connected = false;
        this.channel = null;
        this._failQueuedSends(error || ipcChannelError());
        if (error) this.emit("error", error);
        this.emit("disconnect");
        this._maybeClose();
    }

    _streamDone(which) {
        if (which === 1) this._stdoutDone = true;
        else this._stderrDone = true;
        this._maybeClose();
    }

    _maybeClose() {
        if (this._closed || !this._exitKnown) return;
        if (!this._stdoutDone || !this._stderrDone || !this._ipcDone) return;
        this._closed = true;
        if (this._njsId) {
            try {
                native.release(this._njsId);
            } catch (_) {
                // The native state may already have been torn down.
            }
            this._njsId = 0;
        }
        // Node emits `close` after the `exit` listeners have run. Deferring
        // keeps a listener registered from an awaited `exit` from missing it.
        queueMicrotask(() => this.emit("close", this.exitCode, this.signalCode));
    }
}

function startParentIpc(child) {
    function pump() {
        if (!child.connected || child._closed) return;
        callNative("ipcRead", child._njsId).then(
            (text) => {
                if (!child.connected) return;
                if (text === null || text === undefined) {
                    child._ipcFinished(null);
                    return;
                }
                let message;
                try {
                    message = JSON.parse(text);
                } catch (error) {
                    const wrapped = codeError(
                        "ERR_CHILD_IPC_INVALID_MESSAGE",
                        "IPC child sent invalid JSON",
                    );
                    wrapped.cause = error;
                    child._ipcFinished(wrapped);
                    return;
                }
                child.emit("message", message);
                pump();
            },
            (raw) => {
                if (!child.connected) return;
                child._ipcFinished(nativeError(raw, "child process IPC read failed"));
            },
        );
    }
    pump();
}

function pipeReadable(child, which) {
    let ended = false;
    let destroyed = false;
    let reading = false;
    let started = false;

    const finish = () => {
        if (ended) return;
        ended = true;
        child._streamDone(which);
    };

    const stream = new Readable({
        read() {
            if (ended || destroyed) return;
            started = true;
            pump();
        },
        destroy(error, callback) {
            if (!destroyed) {
                destroyed = true;
                try {
                    native.closeRead(child._njsId, which);
                } catch (_) {
                    // The child process may already have torn the handle down.
                }
                finish();
            }
            if (typeof callback === "function") callback(error);
        },
    });

    function pump() {
        if (reading || ended || destroyed) return;
        reading = true;
        callNative("read", child._njsId, which).then(
            (chunk) => {
                reading = false;
                if (destroyed || ended) return;
                if (chunk === null || chunk === undefined) {
                    finish();
                    stream.push(null);
                    return;
                }
                const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                if (stream.push(buffer)) pump();
            },
            (raw) => {
                reading = false;
                if (destroyed || ended) return;
                finish();
                stream.destroy(nativeError(raw, "child process read failed"));
            },
        );
    }

    // Start the first read even if the consumer attaches later. This mirrors
    // Node: small outputs reach EOF and the 'close' event can be emitted
    // without requiring the caller to drain the stream first.
    if (!started) {
        started = true;
        pump();
    }
    return stream;
}

function pipeWritable(child) {
    let ended = false;
    return new Writable({
        write(chunk, encoding, callback) {
            if (ended) {
                callback(codeError(
                    "ERR_STREAM_WRITE_AFTER_END",
                    "Cannot write to a closed child stdin",
                ));
                return;
            }
            let bytes;
            try {
                bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
            } catch (error) {
                callback(error);
                return;
            }
            callNative("write", child._njsId, bytes).then(
                () => callback(),
                (raw) => callback(nativeError(raw, "child process write failed")),
            );
        },
        final(callback) {
            ended = true;
            callNative("endStdin", child._njsId).then(
                () => callback(),
                (raw) => callback(nativeError(raw, "child process stdin close failed")),
            );
        },
        destroy(error, callback) {
            if (!ended) {
                ended = true;
                try {
                    native.closeStdin(child._njsId);
                } catch (_) {
                    // Native state is already gone.
                }
            }
            if (typeof callback === "function") callback(error);
        },
    });
}

function spawnInternal(spawnFile, spawnArgs, config, ipc, spawnfile, spawnargs, existing) {
    const cwd = normalizeCwd(config.cwd);
    const env = normalizeEnv(config.env);
    const stdio = normalizeStdio(config.stdio);

    const signal = normalizeAbortSignal(config.signal);
    if (signal !== null && signal.aborted) {
        const child = existing || new ChildProcess();
        child.spawnfile = spawnfile;
        child.spawnargs = spawnargs;
        child._exitKnown = true;
        child._stdoutDone = true;
        child._stderrDone = true;
        queueMicrotask(() => {
            child.emit("error", abortError());
            child._maybeClose();
        });
        return child;
    }

    const status = native.spawn({
        file: spawnFile,
        args: spawnArgs,
        cwd,
        env,
        stdin: modeNumber(stdio[0]),
        stdout: modeNumber(stdio[1]),
        stderr: modeNumber(stdio[2]),
        ipc,
    });

    const child = existing || new ChildProcess();
    child.spawnfile = spawnfile;
    child.spawnargs = spawnargs;
    child._stdoutDone = stdio[1] !== "pipe";
    child._stderrDone = stdio[2] !== "pipe";

    if (!status || status.ok !== true) {
        const error = nativeError(status, "Failed to spawn " + spawnfile);
        if (!error.code) error.code = "ERR_CHILD_PROCESS_SPAWN";
        child._exitKnown = true;
        child._stdoutDone = true;
        child._stderrDone = true;
        queueMicrotask(() => {
            child.emit("error", error);
            child._maybeClose();
        });
        return child;
    }

    child._njsId = status.id;
    child.pid = status.pid;

    if (status.stdin) child.stdin = pipeWritable(child);
    if (status.stdout) child.stdout = pipeReadable(child, 1);
    if (status.stderr) child.stderr = pipeReadable(child, 2);
    if (ipc && status.ipc === true) {
        child._attachIpc();
    }

    if (signal !== null) {
        const onAbort = () => {
            if (child._closed || child._exitKnown || child._njsAbortEmitted) return;
            child._njsAbortEmitted = true;
            try {
                child.kill(config.killSignal === undefined ? "SIGTERM" : config.killSignal);
            } catch (_) {
                try {
                    child.kill("SIGTERM");
                } catch (_) {
                    // An already-exited child cannot receive the signal.
                }
            }
            child.emit("error", abortError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
        child.once("close", () => {
            if (typeof signal.removeEventListener === "function") {
                signal.removeEventListener("abort", onAbort);
            }
        });
    }

    callNative("wait", child._njsId).then(
        (info) => {
            if (child._closed) return;
            child.exitCode = info && info.exitCode !== undefined ? info.exitCode : null;
            child.signalCode = info && info.signal !== undefined ? info.signal : null;
            child._exitKnown = true;
            if (child.stdin) {
                try {
                    child.stdin.destroy();
                } catch (_) {
                    // Closing the JS wrapper must not hide the exit event.
                }
            }
            child.emit("exit", child.exitCode, child.signalCode);
            child._maybeClose();
        },
        (raw) => {
            if (child._closed) return;
            const error = nativeError(raw, "Failed to wait for child process");
            child._exitKnown = true;
            child.emit("error", error);
            child._maybeClose();
        },
    );

    queueMicrotask(() => {
        if (!child._closed) child.emit("spawn");
    });
    return child;
}

function spawn(command, args, options) {
    const normalized = normalizeArguments(args, options);
    const file = normalizeCommand(command);
    const argv = normalizeArgv(normalized.args);
    const config = normalizeSpawnOptions(normalized.options);

    let spawnFile = file;
    let spawnArgs = argv;
    if (config.shell !== undefined && config.shell !== false) {
        const shell = shellInvocation(config.shell);
        spawnFile = shell.file;
        spawnArgs = shell.args.concat([shellSpawnLine(file, argv)]);
    }

    return spawnInternal(
        spawnFile,
        spawnArgs,
        config,
        false,
        file,
        [file, ...argv],
    );
}

function normalizeForkStdio(config) {
    if (config.stdio === undefined || config.stdio === null) {
        if (config.silent === true) return ["pipe", "pipe", "pipe"];
        return ["inherit", "inherit", "inherit"];
    }
    const value = config.stdio;
    if (typeof value === "string") {
        if (!STDIO_MODES.has(value)) throw valueError("Invalid stdio mode: " + value);
        return [value, value, value];
    }
    if (!Array.isArray(value)) {
        throw typeError("The option 'stdio' must be a string or an array");
    }
    if (value.length > 4) {
        throw valueError(
            "child_process.fork supports stdio descriptors 0, 1, 2, and the internal 'ipc' channel only",
        );
    }
    if (
        value.length === 4 &&
        value[3] !== undefined &&
        value[3] !== null &&
        value[3] !== "ipc"
    ) {
        throw valueError(
            "The fourth child_process.fork stdio entry must be 'ipc'",
        );
    }
    const output = ["pipe", "pipe", "pipe"];
    for (let index = 0; index < value.length && index < 3; index += 1) {
        const entry = value[index];
        if (entry === undefined || entry === null) continue;
        if (typeof entry !== "string" || !STDIO_MODES.has(entry)) {
            throw valueError(
                "child_process.fork stdio entries must be 'pipe', 'ignore', or 'inherit'",
            );
        }
        output[index] = entry;
    }
    return output;
}

function normalizeExecArgv(value) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
        throw typeError("The option 'execArgv' must be an array");
    }
    for (let index = 0; index < value.length; index += 1) {
        if (typeof value[index] !== "string") {
            throw typeError(
                "The option 'execArgv[" + index + "]' must be a string",
            );
        }
    }
    if (value.length > 0) {
        throw unsupportedError(
            "nanojs child_process.fork does not accept execArgv; the nanojs CLI has no V8 flags",
        );
    }
    return value;
}

function fork(modulePath, args, options) {
    if (!native.forkSupported()) {
        throw unsupportedError(
            "child_process.fork requires POSIX socketpair support",
        );
    }
    const normalized = normalizeArguments(args, options);
    const modulePathText = normalizeCommand(modulePath);
    const argv = normalizeArgv(normalized.args);
    const config = normalizeSpawnOptions(normalized.options);
    normalizeExecArgv(config.execArgv);
    if (config.serialization !== undefined && config.serialization !== "json") {
        throw unsupportedError(
            "nanojs child_process.fork supports only serialization: 'json'",
        );
    }
    if (config.detached) {
        throw unsupportedError(
            "nanojs child_process.fork does not support detached children",
        );
    }
    if (config.uid !== undefined || config.gid !== undefined) {
        throw unsupportedError(
            "nanojs child_process.fork does not change child credentials",
        );
    }
    if (config.shell !== undefined && config.shell !== false) {
        throw unsupportedError(
            "nanojs child_process.fork does not launch the module through a shell",
        );
    }
    if (config.silent !== undefined && typeof config.silent !== "boolean") {
        throw typeError("The option 'silent' must be a boolean");
    }
    const cwd = normalizeCwd(config.cwd);
    const resolved = path.isAbsolute(modulePathText)
        ? modulePathText
        : path.resolve(
            cwd === null
                ? (typeof process.cwd === "function" ? process.cwd() : ".")
                : cwd,
            modulePathText,
        );
    const executable = config.execPath === undefined || config.execPath === null
        ? native.execPath()
        : normalizeCommand(config.execPath);
    const stdio = normalizeForkStdio(config);

    return spawnInternal(
        executable,
        [resolved, ...argv],
        { ...config, stdio },
        true,
        executable,
        [executable, resolved, ...argv],
    );
}

// Node exports this internal helper for the child side of `fork`. nanojs
// validates the inherited descriptor during startup, so installing the
// process channel is the whole operation; it is idempotent when the
// bootstrap already ran.
function _forkChild(fd, serializationMode) {
    if (serializationMode !== undefined && serializationMode !== "json") {
        throw unsupportedError(
            "nanojs child_process IPC supports only serialization: 'json'",
        );
    }
    if (
        typeof native.installProcessIpc !== "function" ||
        typeof native.ipcChildAvailable !== "function" ||
        !native.ipcChildAvailable()
    ) {
        throw unsupportedError(
            "nanojs child_process._forkChild requires a descriptor created by child_process.fork",
        );
    }
    native.installProcessIpc();
}

function validateExecOptions(options) {
    const encoding = options.encoding === undefined ? "utf8" : options.encoding;
    if (encoding !== null && encoding !== "buffer" && !Buffer.isEncoding(encoding)) {
        throw valueError("Unknown encoding: " + String(encoding));
    }
    let maxBuffer = options.maxBuffer === undefined ? DEFAULT_MAX_BUFFER : Number(options.maxBuffer);
    if (!Number.isFinite(maxBuffer) || maxBuffer < 0) {
        throw valueError("The option 'maxBuffer' must be a non-negative number");
    }
    let timeout = options.timeout === undefined ? 0 : Number(options.timeout);
    if (!Number.isFinite(timeout) || timeout < 0) {
        throw valueError("The option 'timeout' must be a non-negative number");
    }
    return { encoding, maxBuffer, timeout };
}

function decodeOutput(chunks, encoding) {
    const buffer = Buffer.concat(chunks);
    if (encoding === null || encoding === "buffer") return buffer;
    return buffer.toString(encoding);
}

function runExec(file, args, options, callback, execCommand) {
    const checked = validateExecOptions(options);
    const killSignal = normalizeSignal(
        options.killSignal === undefined ? "SIGTERM" : options.killSignal,
    );
    const spawnOptions = Object.assign({}, options);
    delete spawnOptions.shell;
    delete spawnOptions.maxBuffer;
    delete spawnOptions.timeout;
    delete spawnOptions.encoding;
    spawnOptions.stdio = ["ignore", "pipe", "pipe"];
    const child = spawn(file, args, spawnOptions);
    if (typeof callback !== "function") return child;

    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let done = false;
    let timedOut = false;
    let bufferError = null;
    let spawnError = null;
    let streamError = null;
    let timer = null;

    const onData = (target, label, readBytes) => (chunk) => {
        if (done || bufferError) return;
        const size = readBytes() + chunk.length;
        if (size > checked.maxBuffer) {
            bufferError = codeError(
                "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
                label + " maxBuffer length exceeded",
            );
            child.kill(killSignal);
            return;
        }
        if (label === "stdout") stdoutBytes = size;
        else stderrBytes = size;
        target.push(Buffer.from(chunk));
    };

    if (child.stdout) child.stdout.on("data", onData(stdout, "stdout", () => stdoutBytes));
    if (child.stderr) child.stderr.on("data", onData(stderr, "stderr", () => stderrBytes));
    if (child.stdout) child.stdout.on("error", (error) => { streamError = error; });
    if (child.stderr) child.stderr.on("error", (error) => { streamError = error; });
    child.on("error", (error) => {
        if (!child.pid) spawnError = error;
        else streamError = error;
    });

    if (checked.timeout > 0) {
        timer = setTimeout(() => {
            if (done) return;
            timedOut = true;
            child.kill(killSignal);
        }, checked.timeout);
    }

    child.on("close", (code, signal) => {
        if (done) return;
        done = true;
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        const output = decodeOutput(stdout, checked.encoding);
        const errorOutput = decodeOutput(stderr, checked.encoding);

        if (spawnError) {
            callback(spawnError, output, errorOutput);
            return;
        }
        if (bufferError) {
            bufferError.killed = child.killed;
            bufferError.signal = signal;
            bufferError.stdout = output;
            bufferError.stderr = errorOutput;
            callback(bufferError, output, errorOutput);
            return;
        }
        if (timedOut) {
            const error = new Error(
                "Command timed out after " + checked.timeout + " milliseconds",
            );
            error.code = "ETIMEDOUT";
            error.killed = child.killed;
            error.signal = signal;
            error.cmd = execCommand;
            error.stdout = output;
            error.stderr = errorOutput;
            callback(error, output, errorOutput);
            return;
        }
        if (streamError) {
            streamError.cmd = execCommand;
            streamError.stdout = output;
            streamError.stderr = errorOutput;
            callback(streamError, output, errorOutput);
            return;
        }
        if (code !== 0 || signal !== null) {
            const error = new Error(
                "Command failed: " + (execCommand || child.spawnfile),
            );
            error.code = code;
            error.killed = child.killed;
            error.signal = signal;
            error.cmd = execCommand;
            error.stdout = output;
            error.stderr = errorOutput;
            callback(error, output, errorOutput);
            return;
        }
        callback(null, output, errorOutput);
    });
    return child;
}

function execFile(file, args, options, callback) {
    let argv;
    let settings;
    if (typeof args === "function") {
        callback = args;
        argv = [];
        settings = {};
    } else if (args !== null && typeof args === "object" && !Array.isArray(args)) {
        if (typeof options === "function") callback = options;
        argv = [];
        settings = args;
    } else {
        argv = args === undefined ? [] : args;
        if (typeof options === "function") {
            callback = options;
            settings = {};
        } else {
            settings = options;
        }
    }
    if (settings === undefined || settings === null) settings = {};
    if (typeof settings !== "object") throw typeError("The argument 'options' must be an object");
    const command = normalizeCommand(file);
    const normalizedArgv = normalizeArgv(argv);
    if (settings.shell) {
        const shell = shellInvocation(settings.shell);
        const line = shellLine(command, normalizedArgv);
        return runExec(
            shell.file,
            shell.args.concat([line]),
            settings,
            callback,
            undefined,
        );
    }
    return runExec(command, normalizedArgv, settings, callback, undefined);
}

function exec(command, options, callback) {
    if (typeof options === "function") {
        callback = options;
        options = undefined;
    }
    if (typeof command !== "string") {
        throw typeError("The argument 'command' must be a string");
    }
    if (command.length === 0) throw valueError("The argument 'command' must not be empty");
    checkNul(command, "The argument 'command'");
    const settings = options === undefined || options === null ? {} : options;
    if (typeof settings !== "object") throw typeError("The argument 'options' must be an object");
    const shell = shellInvocation(settings.shell === undefined ? true : settings.shell);
    return runExec(shell.file, shell.args.concat([command]), settings, callback, command);
}

function syncInput(value) {
    if (value === undefined || value === null) return null;
    if (typeof value === "string") return Buffer.from(value);
    if (Buffer.isBuffer(value)) return value;
    if (ArrayBuffer.isView(value)) {
        return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
    if (value instanceof ArrayBuffer) return Buffer.from(value);
    throw typeError("The option 'input' must be a string, Buffer, TypedArray, DataView, or ArrayBuffer");
}

function spawnSyncInternal(file, argv, settings) {
    const checked = validateExecOptions(settings);
    const stdio = normalizeStdio(settings.stdio);
    const input = syncInput(settings.input);
    const killSignal = normalizeSignal(
        settings.killSignal === undefined ? "SIGTERM" : settings.killSignal,
    );
    const raw = native.spawnSync({
        file: file,
        args: argv,
        cwd: normalizeCwd(settings.cwd),
        env: normalizeEnv(settings.env),
        stdin: modeNumber(stdio[0]),
        stdout: modeNumber(stdio[1]),
        stderr: modeNumber(stdio[2]),
        input: input,
        timeout: checked.timeout,
        maxBuffer: checked.maxBuffer,
        killSignal: killSignal,
    });

    const decode = (bytes) => {
        const buffer = Buffer.from(bytes);
        return checked.encoding === null || checked.encoding === "buffer"
            ? buffer
            : buffer.toString(checked.encoding);
    };
    const stdout = stdio[1] === "pipe" && raw.ok ? decode(raw.stdout) : null;
    const stderr = stdio[2] === "pipe" && raw.ok ? decode(raw.stderr) : null;
    const result = {
        // Node reports a zero pid and a null output array when the executable
        // cannot be launched, unlike a command that ran and exited.
        pid: raw.ok ? raw.pid : 0,
        output: raw.ok
            ? [null, stdout === null ? null : stdout, stderr === null ? null : stderr]
            : null,
        stdout: stdout,
        stderr: stderr,
        status: raw.ok ? raw.status : null,
        signal: raw.ok ? raw.signal : null,
    };

    if (!raw.ok) {
        const error = nativeError(raw.error, "Failed to spawn " + file);
        error.syscall = "spawnSync " + file;
        if (!error.path) error.path = file;
        result.stdout = undefined;
        result.stderr = undefined;
        result.error = error;
        return result;
    }
    if (raw.timedOut) {
        const error = new Error("spawnSync " + file + " ETIMEDOUT");
        error.code = "ETIMEDOUT";
        error.syscall = "spawnSync " + file;
        result.error = error;
    } else if (raw.maxBufferExceeded) {
        const error = new Error("spawnSync " + file + " ENOBUFS");
        error.code = "ENOBUFS";
        error.syscall = "spawnSync " + file;
        result.error = error;
    } else if (raw.waitError) {
        result.error = nativeError(raw.waitError, "Failed to wait for " + file);
    }
    return result;
}

function attachSyncOutput(error, result) {
    error.status = result.status;
    error.signal = result.signal;
    error.pid = result.pid;
    error.output = result.output;
    error.stdout = result.stdout === null ? undefined : result.stdout;
    error.stderr = result.stderr === null ? undefined : result.stderr;
    return error;
}

function throwSyncFailure(file, argv, result) {
    if (result.error) throw attachSyncOutput(result.error, result);
    if (result.status !== 0 || result.signal !== null) {
        const error = new Error("Command failed: " + [file, ...argv].join(" "));
        throw attachSyncOutput(error, result);
    }
    return result;
}

function spawnSync(command, args, options) {
    const normalized = normalizeArguments(args, options);
    const file = normalizeCommand(command);
    const argv = normalizeArgv(normalized.args);
    const config = normalizeSpawnOptions(normalized.options);
    let spawnFile = file;
    let spawnArgs = argv;
    if (config.shell !== undefined && config.shell !== false) {
        const shell = shellInvocation(config.shell);
        spawnFile = shell.file;
        spawnArgs = shell.args.concat([shellSpawnLine(file, argv)]);
    }
    return spawnSyncInternal(spawnFile, spawnArgs, config);
}

function execFileSync(file, args, options) {
    let argv;
    let settings;
    if (args === undefined || typeof args === "function") {
        argv = [];
        settings = {};
    } else if (args !== null && typeof args === "object" && !Array.isArray(args)) {
        argv = [];
        settings = args;
    } else {
        argv = args;
        settings = options === undefined || options === null ? {} : options;
    }
    if (typeof settings !== "object") throw typeError("The argument 'options' must be an object");
    const command = normalizeCommand(file);
    const normalizedArgv = normalizeArgv(argv);
    const config = Object.assign({}, settings);
    if (config.stdio === undefined) config.stdio = ["ignore", "pipe", "pipe"];
    let spawnFile = command;
    let spawnArgs = normalizedArgv;
    if (config.shell) {
        const shell = shellInvocation(config.shell);
        spawnFile = shell.file;
        spawnArgs = shell.args.concat([shellLine(command, normalizedArgv)]);
    }
    const result = spawnSyncInternal(spawnFile, spawnArgs, config);
    return throwSyncFailure(spawnFile, spawnArgs, result).stdout;
}

function execSync(command, options) {
    if (typeof command !== "string") {
        throw typeError("The argument 'command' must be a string");
    }
    if (command.length === 0) throw valueError("The argument 'command' must not be empty");
    checkNul(command, "The argument 'command'");
    const settings = options === undefined || options === null ? {} : options;
    if (typeof settings !== "object") throw typeError("The argument 'options' must be an object");
    const config = Object.assign({}, settings);
    if (config.stdio === undefined) config.stdio = ["ignore", "pipe", "pipe"];
    const shell = shellInvocation(config.shell === undefined ? true : config.shell);
    const result = spawnSyncInternal(
        shell.file,
        shell.args.concat([command]),
        config,
    );
    return throwSyncFailure(shell.file, shell.args.concat([command]), result).stdout;
}

if (typeof process.execPath !== "string" || process.execPath.length === 0) {
    try {
        process.execPath = native.execPath();
    } catch (_) {
        // Resolution can fail in unusual launchers; fork will surface it.
    }
}

// A forked child inherits a private descriptor. The independent process_ipc
// bootstrap is evaluated here, after node:events and node:stream exist, and
// only when that descriptor was validated by the native layer.
if (typeof native.ipcChildAvailable === "function" && native.ipcChildAvailable()) {
    native.installProcessIpc();
}

registerBuiltin("node:child_process", {
    _forkChild,
    ChildProcess,
    spawn,
    spawnSync,
    exec,
    execFile,
    execFileSync,
    execSync,
    fork,
});
})();
