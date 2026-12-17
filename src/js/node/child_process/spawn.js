import { spawnCommand } from "./shell.js";
import runtime from "njs:native/runtime";
import { check as checkPermission } from "../permission.js";
import { subscribed } from "../diagnostics.js";
import {
    clusterIO,
    registerChannel,
    deliverMessage,
    encodeMessage,
    decodeMessage,
} from "../ipc.js";
import {
    asPath,
    checkNul,
    launchArgs,
    normalizeArguments,
    normalizeCommand,
    normalizeArgv,
    normalizeCwd,
    normalizeEnv,
    normalizeSpawnOptions,
    normalizeSignal,
    nativeError,
    spawnError,
    unsupportedError,
    typeError,
    valueError,
    codeError,
    STDIO_MODES,
} from "./options.js";
import { normalizeStdio, modeNumber, pipeReadable, pipeWritable, redirectSocket } from "./stdio.js";
import { codedError, abortError } from "../errors.js";
import { validateArray, validateObject } from "../validators.js";
import { Readable, Writable } from "../stream/index.js";
import { path } from "../../core.js";
import native from "njs:native/child_process";
import { getBuiltin } from "../../registry.js";
import EventEmitter from "../events.js";
function ipcChannelError() {
    return codedError("ERR_IPC_CHANNEL_CLOSED", "Channel closed");
}

function reportSendError(error, callback, emitter) {
    if (callback) {
        queueMicrotask(() => callback(error));
    } else if (emitter) {
        process.nextTick(() => emitter.emit("error", error));
    }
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
        subscribed("child_process")?.publish({ process: this });
    }

    [Symbol.dispose]() {
        if (!this.killed && this.exitCode === null && this.signalCode === null)
            this.kill("SIGTERM");
    }

    kill(signal) {
        if (!this._njsId || this._closed) return false;
        const normalized = normalizeSignal(signal, true);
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
        validateObject(options, "options");
        if (options.envPairs !== undefined) validateArray(options.envPairs, "options.envPairs");
        if (options.args !== undefined) validateArray(options.args, "options.args");
        if (this._njsId || this._exitKnown) {
            throw codeError("ERR_INVALID_STATE", "ChildProcess instance has already been spawned");
        }
        const file = normalizeCommand(options.file, "options.file");
        const argv =
            options.args === undefined || options.args === null ? [] : normalizeArgv(options.args);
        const config = normalizeSpawnOptions(options);
        if (config.env === undefined && Array.isArray(config.envPairs)) {
            const env = {};
            for (let index = 0; index < config.envPairs.length; index += 1) {
                const pair = config.envPairs[index];
                if (typeof pair !== "string") {
                    throw typeError("The option 'envPairs[" + index + "]' must be a string");
                }
                const separator = pair.indexOf("=");
                if (separator <= 0) continue;
                env[pair.slice(0, separator)] = pair.slice(separator + 1);
            }
            config.env = env;
        }
        const [spawnFile, spawnArgs] = spawnCommand(file, argv, config);
        spawnInternal(spawnFile, spawnArgs, config, false, file, [file, ...argv], this);
    }

    send(message, sendHandle, options, callback) {
        if (typeof sendHandle === "function") {
            callback = sendHandle;
            sendHandle = options = undefined;
        } else if (typeof options === "function") {
            callback = options;
            options = undefined;
        }
        if (options !== undefined) validateObject(options, "options");
        const done = typeof callback === "function" ? callback : null;
        if (!this.connected || this._closed) {
            const error = ipcChannelError();
            reportSendError(error, done, this);
            return false;
        }
        try {
            this._njsSendQueue.push(encodeMessage(this, message, sendHandle, options, done));
        } catch (error) {
            if (!done) throw error;
            reportSendError(error, done, this);
            return false;
        }
        const writable = this._njsSendQueue.length < 2;
        this._pumpSend();
        return writable;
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
            child._maybeClose();
        };
        try {
            native.ipcWrite(this._njsId, item.text, item.handle?.id, item.handle?.kind).then(
                () => complete(null),
                (raw) => complete(nativeError(raw, "child process IPC write failed"))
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

    get _channel() {
        return this.channel;
    }
    disconnect() {
        if (!this.connected) {
            this.emit(
                "error",
                codedError("ERR_IPC_DISCONNECTED", "IPC channel is already disconnected")
            );
            return;
        }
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

    _attachIpc(advanced) {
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
        registerChannel(
            child,
            (item) => {
                child._njsSendQueue.push(item);
                child._pumpSend();
            },
            advanced
        );
        startParentIpc(child);
    }

    _ipcFinished(error) {
        if (this._ipcDone) return;
        this._ipcDone = true;
        this.connected = false;
        this.channel = null;
        // Already queued writes failed on the peer socket. Subsequent calls
        // to send() see ERR_IPC_CHANNEL_CLOSED instead.
        this._failQueuedSends(
            Object.assign(codeError("EPIPE", "write EPIPE"), { syscall: "write" })
        );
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
        // An exit and read EOF can precede delivery of the in-flight write.
        // Keep its native channel until that operation has settled.
        if (!this._stdoutDone || !this._stderrDone || !this._ipcDone || this._njsSending) return;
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
        native.ipcRead(child._njsId).then(
            (text) => {
                if (!child.connected) return;
                if (text === null || text === undefined) {
                    child._ipcFinished(null);
                    return;
                }
                let message;
                try {
                    message = decodeMessage(child, text);
                } catch (error) {
                    const wrapped = codeError(
                        "ERR_CHILD_IPC_INVALID_MESSAGE",
                        "IPC child sent an invalid message"
                    );
                    wrapped.cause = error;
                    child._ipcFinished(wrapped);
                    return;
                }
                deliverMessage(child, message);
                pump();
            },
            (raw) => {
                if (!child.connected) return;
                child._ipcFinished(nativeError(raw, "child process IPC read failed"));
            }
        );
    }
    pump();
}

function spawnInternal(spawnFile, spawnArgs, config, ipc, spawnfile, spawnargs, existing) {
    checkPermission("child", spawnFile);
    const cwd = normalizeCwd(config.cwd);
    const env = normalizeEnv(config.env);
    const modes = config.stdio;
    const ipcIndex = Array.isArray(modes) ? modes.indexOf("ipc") : -1;
    if (ipcIndex >= 0) {
        if (modes.lastIndexOf("ipc") !== ipcIndex)
            throw codedError("ERR_IPC_ONE_PIPE", "Child process can have only one IPC pipe");
        ipc = true;
    }
    const extra = ipc && Array.isArray(modes) ? modes.slice(3) : [];
    if (extra.length > 65533) throw valueError("Too many stdio descriptors");
    const descriptors = extra.map((mode) => {
        if (mode === "ipc" || mode === "pipe") return mode;
        const server = clusterIO.serverHandles.get(mode);
        if (server?.listening && server._handle === mode) return mode.id;
        throw valueError("Expected an IPC channel, pipe or open server handle");
    });
    const advanced = config.serialization === "advanced";
    const stdio = normalizeStdio(
        ipc && Array.isArray(modes)
            ? modes.slice(0, 3).map((mode) => (mode === "ipc" ? "ignore" : mode))
            : modes
    );

    const redirects = new Map();
    if (process.platform === "win32") {
        for (const [index, mode] of stdio.entries()) {
            if (typeof mode === "object" && mode !== null && Object.hasOwn(mode, "socket")) {
                redirects.set(index, modes[index]);
                stdio[index] = "pipe";
            }
        }
    }
    const signal = config.signal;
    const child = existing || new ChildProcess();
    const spawnOptions = {
        file: spawnFile,
        argv0: config.argv0,
        windowsHide: !!config.windowsHide,
        windowsVerbatimArguments: !!config.windowsVerbatimArguments,
        uid: config.uid,
        gid: config.gid,
        args: launchArgs(spawnFile, spawnArgs, config),
        cwd,
        env,
        stdin: modeNumber(stdio[0]),
        stdout: modeNumber(stdio[1]),
        stderr: modeNumber(stdio[2]),
        ipc,
        ipcIndex: ipcIndex < 0 ? 3 : ipcIndex,
        advanced,
        descriptors,
        detached: Boolean(config.detached),
    };
    subscribed("tracing:child_process.spawn:start")?.publish({
        process: child,
        options: { ...config, file: spawnFile, args: spawnargs, cwd, envPairs: env, stdio },
    });
    const status = native.spawn(spawnOptions);
    child.spawnfile = spawnfile;
    child.spawnargs = spawnargs;
    child._stdoutDone = stdio[1] !== "pipe";
    child._stderrDone = stdio[2] !== "pipe";

    if (!status || status.ok !== true) {
        const error = spawnError(spawnFile, spawnArgs, status);
        if (!["ENOENT", "ENOTDIR", "EACCES", "EMFILE", "ENFILE", "EAGAIN"].includes(error.code))
            throw error;
        if (error.code === "EMFILE" || error.code === "ENFILE")
            child.stdin = child.stdout = child.stderr = undefined;
        else {
            if (stdio[0] === "pipe")
                child.stdin = new Writable({
                    write(chunk, encoding, cb) {
                        cb(error);
                    },
                });
            for (const [i, key] of [
                [1, "stdout"],
                [2, "stderr"],
            ])
                if (stdio[i] === "pipe") child[key] = Readable.from([]);
            child.stdio = [child.stdin, child.stdout, child.stderr];
        }
        subscribed("tracing:child_process.spawn:error")?.publish({ process: child, error });
        child._exitKnown = true;
        child._stdoutDone = true;
        child._stderrDone = true;
        queueMicrotask(() => {
            child.emit("error", error);
            child.stdin?.destroy();
            child.stdout?.destroy();
            child.stderr?.destroy();
            child._maybeClose();
        });
        return child;
    }

    child._njsId = status.id;
    child.pid = status.pid;
    // The child now owns a duplicated reader. Exit cleanup must not drain its input.
    for (const mode of stdio) if (mode?.which === 1 || mode?.which === 2) mode.forwarded = true;

    if (status.stdin && !redirects.has(0)) child.stdin = pipeWritable(child);
    if (status.stdout && !redirects.has(1)) child.stdout = pipeReadable(child, 1);
    if (status.stderr && !redirects.has(2)) child.stderr = pipeReadable(child, 2);
    child.stdio = [child.stdin, child.stdout, child.stderr];
    for (const [index, socket] of redirects) redirectSocket(child, socket, index);
    if (ipc && status.ipc === true) {
        if (ipcIndex < 0) child.stdio.push(null);
        let index = 0;
        for (const mode of descriptors) {
            if (mode !== "pipe") {
                child.stdio.push(null);
                continue;
            }
            const pipe = new (getBuiltin("net").Socket)({
                handle: status.pipes[index++],
                unix: true,
            });
            child.stdio.push(pipe);
            pipe.read(0);
        }
        child._attachIpc(advanced);
    }

    const killSignal = config.killSignal ?? "SIGTERM";
    if (config.timeout) {
        const timer = setTimeout(() => child.kill(killSignal), config.timeout);
        child.once("exit", () => clearTimeout(timer));
    }
    if (signal) {
        const abort = () => {
            if (!child._exitKnown && child.kill(killSignal))
                child.emit("error", abortError(signal.reason));
        };
        if (signal.aborted) process.nextTick(abort);
        else {
            signal.addEventListener("abort", abort, { once: true });
            child.once("exit", () => signal.removeEventListener("abort", abort));
        }
    }
    native.wait(child._njsId).then(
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
            for (const stream of [child.stdout, child.stderr]) {
                if (
                    !stream ||
                    stream.destroyed ||
                    stream.readableEnded ||
                    stream.readableFlowing !== null
                )
                    continue;
                if (stream._handle?.forwarded) stream.destroy();
                else stream.resume();
            }
            child._maybeClose();
        },
        (raw) => {
            if (child._closed) return;
            const error = nativeError(raw, "Failed to wait for child process");
            child._exitKnown = true;
            child.emit("error", error);
            child._maybeClose();
        }
    );

    subscribed("tracing:child_process.spawn:end")?.publish({ process: child });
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

    const [spawnFile, spawnArgs] = spawnCommand(file, argv, config);

    return spawnInternal(spawnFile, spawnArgs, config, false, file, [file, ...argv]);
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
    if (!value.includes("ipc"))
        throw codedError(
            "ERR_CHILD_PROCESS_IPC_REQUIRED",
            "Forked processes must have an IPC channel, missing value 'ipc' in options.stdio"
        );
    return normalizeStdio(value.slice(0, 3)).concat(value.slice(3));
}

function normalizeExecArgv(value) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
        throw typeError("The option 'execArgv' must be an array");
    }
    for (let index = 0; index < value.length; index += 1) {
        if (typeof value[index] !== "string") {
            throw typeError("The option 'execArgv[" + index + "]' must be a string");
        }
        checkNul(value[index], "options.execArgv[" + index + "]");
    }
    if (value.some((flag) => /^--(?:stack[-_]size|max[-_]old[-_]space[-_]size)(?:=|$)/.test(flag)))
        throw unsupportedError("V8 engine flags are unavailable");
    return value;
}

function fork(modulePath, args, options) {
    if (!native.forkSupported()) {
        throw unsupportedError("child_process.fork requires POSIX socketpair support");
    }
    const normalized = normalizeArguments(args, options);
    const modulePathText = normalizeCommand(asPath(modulePath), "modulePath");
    const argv = normalizeArgv(normalized.args);
    const config = normalizeSpawnOptions(normalized.options ?? {});
    const inherited =
        process.execArgv === runtime.execArgv
            ? (runtime.forkExecArgv ?? process.execArgv)
            : process.execArgv;
    const execArgv = normalizeExecArgv(config.execArgv ?? inherited);
    if (config.silent !== undefined && typeof config.silent !== "boolean") {
        throw typeError("The option 'silent' must be a boolean");
    }
    const cwd = normalizeCwd(config.cwd);
    const inline = modulePathText === "-e" || modulePathText === "--eval";
    let resolved =
        inline || path.isAbsolute(modulePathText)
            ? modulePathText
            : path.resolve(
                  cwd === null ? (typeof process.cwd === "function" ? process.cwd() : ".") : cwd,
                  modulePathText
              );
    if (!inline && !path.extname(resolved) && !getBuiltin("fs").existsSync(resolved))
        resolved = getBuiltin("module").createRequire(path.resolve("fork.js")).resolve(resolved);
    const executable =
        config.execPath === undefined || config.execPath === null
            ? native.execPath()
            : normalizeCommand(config.execPath);
    const stdio = normalizeForkStdio(config);

    return spawnInternal(
        executable,
        [...execArgv, resolved, ...argv],
        { ...config, stdio },
        true,
        executable,
        [executable, ...execArgv, resolved, ...argv]
    );
}

// Node exports this internal helper for the child side of `fork`. nanojs
// validates the inherited descriptor during startup, so installing the
// process channel is the whole operation; it is idempotent when the
// bootstrap already ran.
function _forkChild(fd, serializationMode) {
    if (
        serializationMode !== undefined &&
        serializationMode !== "json" &&
        serializationMode !== "advanced"
    ) {
        throw unsupportedError("Unknown IPC serialization mode");
    }
    if (
        typeof native.installProcessIpc !== "function" ||
        typeof native.ipcChildAvailable !== "function" ||
        !native.ipcChildAvailable()
    ) {
        throw unsupportedError(
            "nanojs child_process._forkChild requires a descriptor created by child_process.fork"
        );
    }
    native.installProcessIpc();
}

export { spawn, ChildProcess, fork, _forkChild };
