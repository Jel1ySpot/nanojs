import {
    cpuUsage,
    heapSnapshot,
    serviceRequests,
    workerPerformance,
} from "./worker_threads/control.js";
import { validateObject, validateInteger } from "./validators.js";
import { locks } from "./worker_threads/locks.js";
import { parentStreams } from "./worker_threads/stdio.js";
import { restoreError } from "./worker_threads/errors.js";
import { initResource, destroyResource, runResource } from "./async_context.js";
import { invalidArgType, invalidArgValue, codedError } from "./errors.js";
import { BroadcastChannel } from "./worker_threads/broadcast.js";
import { subscribed } from "./diagnostics.js";
import { check as checkPermission } from "./permission.js";
import web from "../web_platform.js";
import { MessageEvent, PortEvents } from "../messaging.js";
import { markedUncloneable, markedUntransferable, portTransfers } from "../clone_state.js";
import {
    prepareWorkerData,
    decodeWorkerData,
    encodeMessage,
    decodeMessage,
} from "../structured_clone.js";
import native from "njs:native/worker_threads";
import runtime from "njs:native/runtime";
import urlClasses from "../url.js";
import { getBuiltin } from "../registry.js";
import { cjsHooks } from "../core.js";

const { URL } = urlClasses;

const EventEmitter = getBuiltin("node:events");
if (typeof EventEmitter !== "function") {
    throw new Error("nanojs:node:worker_threads requires node:events");
}

const PORT_TOKEN = Symbol("nanojs.MessagePort");
const SHARE_ENV = Symbol("nodejs.worker_threads.SHARE_ENV");

function typeError(code, message) {
    const error = new TypeError(message);
    error.code = code;
    return error;
}

function unsupported(feature) {
    const error = new Error("nanojs node:worker_threads does not support " + feature);
    error.code = "ERR_NANOJS_UNSUPPORTED";
    return error;
}

export function moveNetwork(kind, id) {
    return native.moveNetwork(kind, id);
}
export function takeNetwork(token) {
    const info = native.takeNetwork(token);
    const net = getBuiltin("node:net");
    if (info.kind === "socket") return new net.Socket(info);
    const { receivedBound } = runtime.load("node/net/bound.js");
    if (info.kind === "server") return net.createServer().listen(receivedBound(info.reservation));
    return receivedBound(info);
}
function getTransferList(options) {
    if (options == null || Array.isArray(options)) return options ?? undefined;
    const direct = typeof options !== "object" || options[Symbol.iterator] !== undefined;
    const list = direct ? options : options.transfer;
    if (list === undefined) return;
    const key = direct ? "transferList" : "options.transfer";
    if (typeof list === "object" && typeof list?.[Symbol.iterator] === "function") {
        const iterator = list[Symbol.iterator]();
        if (typeof iterator?.next === "function")
            return {
                [Symbol.iterator]() {
                    return iterator;
                },
            };
    }
    throw typeError("ERR_INVALID_ARG_TYPE", "Optional " + key + " argument must be an iterable");
}
function encodePortMessage(value, transfer, sender = null) {
    return encodeMessage(value, transfer, sender, native);
}
function decodePortMessage(payload, take = takePort, realm) {
    return decodeMessage(payload, take, realm, (token, path, discard) => {
        const fd = native.takeFile(token, discard);
        if (!discard) return new (getBuiltin("node:fs").FileHandle)(fd, path);
    });
}

const scheduleThrow =
    typeof queueMicrotask === "function"
        ? queueMicrotask
        : function scheduleThrowFallback(callback) {
              Promise.resolve().then(callback);
          };

// ---------------------------------------------------------------------------
// MessagePort / MessageChannel
// ---------------------------------------------------------------------------

function takePort(id) {
    return new MessagePort(PORT_TOKEN, native.takePort(id), "port");
}

class NodePortEvents extends PortEvents {
    constructor() {
        super();
        EventEmitter.init.call(this);
    }
}
Object.assign(NodePortEvents.prototype, EventEmitter.prototype);

class PortListener extends NodePortEvents {
    _messageCount() {
        return this.listenerCount("message") + (this.__listeners.get("message")?.length ?? 0);
    }

    addEventListener(type, listener, options) {
        const previous = this._messageCount();
        super.addEventListener(type, listener, options);
        if (!previous && this._messageCount()) {
            this.ref();
            this.start();
        }
    }

    removeEventListener(type, listener, options) {
        const previous = this._messageCount();
        super.removeEventListener(type, listener, options);
        if (previous && !this._messageCount()) {
            this._started = false;
            this.unref();
        }
    }

    // EventEmitter.once removes its wrapper before invoking the listener.
    // Release the native wait then, so a final reply can finish the worker.
    _startListening(type) {
        if (type === "close") {
            this._pump();
            return;
        }
        if (type === "messageerror") {
            this.start();
            return;
        }
        if (type !== "message") return;
        if (this._messageCount() === 1) this.ref();
        this.start();
    }

    on(type, listener) {
        super.on(type, listener);
        this._startListening(type);
        return this;
    }

    addListener(type, listener) {
        return this.on(type, listener);
    }

    prependListener(type, listener) {
        super.prependListener(type, listener);
        this._startListening(type);
        return this;
    }

    removeListener(type, listener) {
        const wasListening = type === "message" && this.listenerCount(type) > 0;
        super.removeListener(type, listener);
        if (wasListening && !this._messageCount()) {
            this._started = false;
            this.unref();
        }
        return this;
    }

    off(type, listener) {
        return this.removeListener(type, listener);
    }

    emit(type, ...args) {
        const result = super.emit(type, ...args);
        if (
            type !== "message" &&
            type !== "messageerror" &&
            type !== "close" &&
            this.__listeners.has(type)
        ) {
            const event = new web.Event(type);
            event.detail = args[0];
            this.dispatchEvent(event);
        }
        return result;
    }
    _dispatchMessage(data) {
        let message;
        try {
            message = decodePortMessage(data, this._takePort ?? takePort, this._realm);
        } catch (error) {
            if (this._deliver) return this._deliver("messageerror", error, new this._realm.Array());
            this.emit("messageerror", error);
            this.dispatchEvent(new MessageEvent("messageerror", { data: error }));
            return;
        }
        if (this._deliver) return this._deliver("message", message.data, message.ports);
        this.emit("message", message.data);
        this.dispatchEvent(new MessageEvent("message", message));
    }
    _next(refed) {
        if (this._kind === "parent") return native.nextParentEvent(refed);
        return native.nextPortEvent(this._nativeId, refed);
    }

    _pump() {
        if (this._pumping || this._closed || this._detached) return;
        this._pumping = true;
        const loop = async () => {
            let batch = 0;
            while (!this._closed && !this._detached) {
                let event;
                try {
                    event = this._pending ?? (await this._next(this._refed));
                    this._pending = undefined;
                } catch (error) {
                    this._pumping = false;
                    if (!this._closed && !this._detached) {
                        this._closed = true;
                        this.emit("close");
                    }
                    return;
                }
                if (event.type === "close") {
                    this._pumping = false;
                    if (!this._closed && !this._detached) this.close();
                    return;
                }
                if (event.type !== "message") continue;
                if (this._closed || this._detached) break;
                if (!this._started) {
                    this._pending = event;
                    break;
                }
                this._delivering = true;
                try {
                    runResource(this._resource, this._dispatchMessage, this, [event.data]);
                } finally {
                    this._delivering = false;
                }
                if (++batch === 256) {
                    batch = 0;
                    await new Promise((resolve) => setImmediate(resolve));
                }
            }
            this._pumping = false;
        };
        loop().catch((error) => {
            scheduleThrow(() => {
                throw error;
            });
        });
    }
}
class MessagePort extends PortListener {
    constructor(token, nativeId, kind) {
        if (token !== PORT_TOKEN) {
            throw typeError("ERR_CONSTRUCT_CALL_INVALID", "Constructor cannot be called");
        }
        super();
        this._nativeId = Number(nativeId) || 0;
        this._kind = kind === "parent" ? "parent" : "port";
        this._transferable = this._kind === "port";
        this._started = false;
        this._closed = false;
        this._detached = false;
        this._refed = false;
        this._pumping = false;
        this._resource = initResource("MESSAGEPORT", this);
        portTransfers.set(this, {
            active: () => this._transferable && !this._detached && !this._closed,
            move: (wire) => {
                const id = this._nativeId;
                if (wire) native.detachPort(id, this._pumping);
                else if (this._pumping) native.resetPortWait(id);
                this._detached = true;
                destroyResource(this._resource);
                this._nativeId = 0;
                this._refed = false;
                return wire ? id : new MessagePort(PORT_TOKEN, id, "port");
            },
        });
    }

    postMessage(value, transferList) {
        if (!arguments.length)
            throw typeError("ERR_MISSING_ARGS", "Not enough arguments to MessagePort.postMessage");
        const payload = encodePortMessage(value, getTransferList(transferList), this);
        if (this._closed || this._detached) return native.discardTransfers();
        if (this._kind === "parent") native.parentPost(payload);
        else if (!native.postPort(this._nativeId, payload))
            process.emitWarning(
                "The target port was posted to itself, and the communication channel was lost"
            );
    }

    start() {
        if (this._closed || this._detached) return;
        this._started = true;
        this._pump();
    }

    close(callback) {
        if (this._closed) return;
        if (callback) this.once("close", callback);
        this._closed = true;
        process.nextTick(() => {
            this._refed = false;
        });
        const pending = [];
        if (this._kind === "parent") native.closeParent();
        else if (!this._detached) {
            if (this._delivering) {
                let data;
                while ((data = native.tryReceivePort(this._nativeId)) != null) pending.push(data);
            }
            native.closePort(this._nativeId);
        }
        setImmediate(() => {
            for (const data of pending) this._dispatchMessage(data);
            this.emit("close");
            this.dispatchEvent(new web.Event("close"));
            destroyResource(this._resource);
        });
    }

    ref() {
        if (this._closed) return this;
        this._refed = true;
        if (this._kind === "parent") native.setParentRef(true);
        else if (!this._detached) native.setPortRef(this._nativeId, true);
        return this;
    }

    unref() {
        if (this._closed) return this;
        this._refed = false;
        if (this._kind === "parent") native.setParentRef(false);
        else if (!this._detached) native.setPortRef(this._nativeId, false);
        return this;
    }

    hasRef() {
        return !this._detached && this._refed;
    }

    [Symbol.for("nodejs.util.inspect.custom")](depth, options, inspect) {
        const state = { active: !this._closed && !this._detached };
        if (state.active) state.refed = this.hasRef();
        return "MessagePort " + inspect(state, options);
    }
}

for (const name of ["onmessage", "onmessageerror"]) {
    Object.defineProperty(
        MessagePort.prototype,
        name,
        Object.getOwnPropertyDescriptor(PortEvents.prototype, name)
    );
}

for (const Type of [MessagePort, MessageChannel, BroadcastChannel])
    Object.defineProperty(Type.prototype, Symbol.toStringTag, {
        value: Type.name,
        configurable: true,
    });
const publicMessagePort = new Proxy(MessagePort, {
    apply() {
        throw typeError("ERR_CONSTRUCT_CALL_INVALID", "Constructor cannot be called");
    },
});
MessagePort.prototype.constructor = publicMessagePort;

Object.defineProperty(MessagePort.prototype, "constructor", {
    value: publicMessagePort,
    writable: true,
    configurable: true,
});
function MessageChannel() {
    if (!new.target)
        throw typeError("ERR_CONSTRUCT_CALL_REQUIRED", "Cannot call constructor without `new`");
    const ids = native.createChannel();
    this.port1 = new MessagePort(PORT_TOKEN, ids[0], "port");
    this.port2 = new MessagePort(PORT_TOKEN, ids[1], "port");
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

const isInternalThread = runtime.internalLoader === true;
const isMainThread = native.worker_mode !== true && !isInternalThread;
const threadId = isInternalThread ? 1 : Number(native.worker_thread_id) || 0;
const threadName = isMainThread
    ? ""
    : typeof native.worker_name === "string"
      ? native.worker_name
      : "";

// Node exposes null in the main thread but undefined in a worker whose
// constructor received no workerData option.
let workerData = isMainThread ? null : undefined;
if (!isMainThread && native.worker_data !== null && native.worker_data !== undefined) {
    workerData = decodeWorkerData(native.worker_data, takePort, {
        files: native.workerFiles,
        buffers: native.workerBuffers,
        openFile: (fd, path) => new (getBuiltin("node:fs").FileHandle)(fd, path),
    });
    native.workerBuffers = null;
    native.workerFiles = null;
}

if (native.worker_mode)
    serviceRequests().catch((error) =>
        scheduleThrow(() => {
            throw error;
        })
    );
if (native.worker_mode) runtime.trackFds = native.trackFds;
if (native.shareEnv) runtime.sharedEnv = native;
if (native.eval) {
    const filename = "[worker eval]";
    process.argv.splice(1, 0, filename);
    const Module = getBuiltin("node:module");
    const module = new Module(filename);
    module.filename = getBuiltin("node:path").resolve(filename);
    const require = Module.createRequire(module.filename);
    Object.assign(globalThis, {
        module,
        require,
        exports: module.exports,
        __filename: filename,
        __dirname: ".",
    });
}
const parentPort = !native.worker_mode ? null : new MessagePort(PORT_TOKEN, 0, "parent");

function validateWorkerOptions(options) {
    if (options === undefined || options === null) {
        return { workerData: undefined, name: undefined, argv: [] };
    }
    if (typeof options !== "object") {
        throw typeError("ERR_INVALID_ARG_TYPE", 'The "options" argument must be an object');
    }
    if (options.env != null && options.env !== SHARE_ENV && typeof options.env !== "object")
        throw invalidArgType(
            "options.env",
            ["object", "undefined", "null", "worker_threads.SHARE_ENV"],
            options.env
        );
    if (options.execArgv !== undefined && !Array.isArray(options.execArgv))
        throw invalidArgType("options.execArgv", "Array", options.execArgv);
    if (options.env?.NODE_OPTIONS) {
        for (const flag of String(options.env.NODE_OPTIONS).split(/\s+/)) {
            if (
                flag.startsWith("-") &&
                !process.allowedNodeEnvironmentFlags.has(flag.split("=")[0])
            )
                throw codedError(
                    "ERR_WORKER_INVALID_EXEC_ARGV",
                    "Initiated Worker with invalid NODE_OPTIONS env variable: " +
                        flag +
                        " is not allowed in NODE_OPTIONS"
                );
        }
    }
    let memoryMb;
    if (options.resourceLimits != null) {
        const limits = options.resourceLimits;
        validateObject(limits, "options.resourceLimits");
        for (const key of ["maxYoungGenerationSizeMb", "codeRangeSizeMb", "stackSizeMb"]) {
            if (limits[key] !== undefined) throw unsupported("options.resourceLimits." + key);
        }
        memoryMb = limits.maxOldGenerationSizeMb;
        if (memoryMb !== undefined)
            validateInteger(
                memoryMb,
                "options.resourceLimits.maxOldGenerationSizeMb",
                1,
                0xffffffff
            );
    }

    if (options.name !== undefined && typeof options.name !== "string") {
        throw typeError("ERR_INVALID_ARG_TYPE", 'The "options.name" property must be a string');
    }
    let argv = [];
    if (options.argv !== undefined) {
        if (!Array.isArray(options.argv)) {
            throw typeError(
                "ERR_INVALID_ARG_TYPE",
                'The "options.argv" property must be an array of strings'
            );
        }
        argv = [];
        for (const value of options.argv) {
            // Node stringifies argv entries; it does not reject numbers.
            argv.push(String(value));
        }
    }
    return {
        eval: options.eval === true,
        stdin: !!options.stdin,
        stdout: !!options.stdout,
        stderr: !!options.stderr,
        workerData: options.workerData,
        transferList: options.transferList,
        env: options.env,
        execArgv: options.execArgv,
        memoryMb,
        name: options.name?.trim(),
        argv,
    };
}

class Worker extends EventEmitter {
    constructor(filename, options) {
        super();
        const isUrl = filename instanceof URL;
        if (typeof filename !== "string" && !isUrl) {
            throw invalidArgType("filename", ["string", "URL"], filename);
        }
        const config = validateWorkerOptions(options);
        checkPermission("worker");

        const target = isUrl ? filename.href : filename;
        if (isUrl && config.eval)
            throw invalidArgValue(
                "options.eval",
                config.eval,
                "must be false when 'filename' is not a string"
            );
        let moduleSource = null,
            formatError = null;
        if (isUrl) {
            if (filename.protocol === "data:") {
                const comma = filename.pathname.indexOf(",");
                const meta = filename.pathname.slice(0, comma);
                const body = decodeURIComponent(filename.pathname.slice(comma + 1));
                if (comma < 0 || !/^(text|application)\/(javascript|ecmascript)(;|$)/i.test(meta)) {
                    formatError = "Unknown module format: " + meta + " for URL " + target;
                }
                moduleSource = /;base64$/i.test(meta)
                    ? Buffer.from(body, "base64").toString()
                    : body;
            } else if (filename.protocol !== "file:")
                throw typeError("ERR_INVALID_URL_SCHEME", "The URL must be of scheme file");
        } else if (
            !config.eval &&
            !getBuiltin("node:path").isAbsolute(target) &&
            !/^\.{1,2}\//.test(target)
        ) {
            const hint = target.startsWith("file://")
                ? " Wrap file:// URLs with \u0060new URL\u0060."
                : target.startsWith("data:")
                  ? " Wrap data: URLs with \u0060new URL\u0060."
                  : "";
            throw typeError(
                "ERR_WORKER_PATH",
                "The worker script or module filename must be an absolute path or a relative path starting with './' or '../'." +
                    hint +
                    " Received " +
                    JSON.stringify(target)
            );
        }
        const startup = prepareWorkerData(config.workerData, config.transferList);
        this._id = native.createWorker(
            target,
            startup.data,
            config.name,
            config.argv,
            !!config.eval,
            startup.descriptors,
            startup.buffers,
            Object.fromEntries(
                Object.entries(
                    config.env === SHARE_ENV ? process.env : (config.env ?? process.env)
                ).map(([k, v]) => [k, String(v)])
            ),
            config.execArgv ?? null,
            !!config.stdin,
            moduleSource,
            config.env === SHARE_ENV,
            formatError,
            options?.trackUnmanagedFds !== false,
            config.memoryMb
        );
        this._memoryMb = config.memoryMb;
        startup.commit();
        if (config.env === SHARE_ENV) runtime.sharedEnv = native;
        this.performance = workerPerformance(this._id);
        this._streams = parentStreams(this._id, config);
        this._name = config.name || "";
        this._refed = true;
        this._exitCode = null;
        this._terminating = false;
        this._terminateWaiters = [];
        this._resource = initResource("WORKER", { hasRef: () => this._refed });
        this._portRef = false;
        this._portResource = initResource("MESSAGEPORT", { hasRef: () => this._portRef });
        process.emit("worker", this);
        subscribed("worker_threads")?.publish({ worker: this });
        this._pump().catch((error) => {
            scheduleThrow(() => {
                throw error;
            });
        });
    }

    get exitCode() {
        return this._exitCode;
    }

    get threadId() {
        return this._exitCode === null ? this._id : -1;
    }

    get threadName() {
        return this._exitCode === null ? this._name : null;
    }

    get stdout() {
        return this._streams.stdout;
    }

    get stderr() {
        return this._streams.stderr;
    }

    get stdin() {
        return this._streams.stdin;
    }

    get resourceLimits() {
        return this._exitCode === null && this._memoryMb !== undefined
            ? { maxOldGenerationSizeMb: this._memoryMb }
            : {};
    }

    cpuUsage(previous) {
        return cpuUsage(this._id, previous);
    }

    getHeapSnapshot(options) {
        return heapSnapshot(this._id, options);
    }

    getHeapStatistics() {
        return native.control(this._id, "heap").then(JSON.parse);
    }

    startCpuProfile(options) {
        return workerControlUnsupported("startCpuProfile()");
    }

    startHeapProfile(options) {
        return workerControlUnsupported("startHeapProfile()");
    }

    postMessage(value, transferList) {
        if (transferList != null && typeof transferList !== "object")
            throw typeError(
                "ERR_INVALID_ARG_TYPE",
                "The transferList argument must be an array or object"
            );
        const json = encodePortMessage(value, getTransferList(transferList), this);
        native.postWorker(this._id, json);
    }

    async [Symbol.asyncDispose]() {
        await this.terminate();
    }
    terminate() {
        if (this._exitCode !== null) {
            return Promise.resolve();
        }
        if (!this._terminating) {
            this.ref();
            this._terminating = true;
            native.terminateWorker(this._id);
        }
        return new Promise((resolve) => {
            this._terminateWaiters.push(resolve);
        });
    }

    ref() {
        if (this._exitCode !== null) return this;
        this._refed = true;
        this._portRef = true;
        native.setWorkerRef(this._id, true);
        return this;
    }

    unref() {
        if (this._exitCode !== null) return this;
        this._refed = false;
        this._portRef = false;
        native.setWorkerRef(this._id, false);
        return this;
    }

    _settleTerminate(code) {
        const waiters = this._terminateWaiters.splice(0);
        for (const resolve of waiters) resolve(code);
    }

    async _pump() {
        for (;;) {
            let event;
            try {
                event = await native.nextWorkerEvent(this._id, this._refed);
            } catch (error) {
                if (this._exitCode === null) {
                    this._exitCode = 1;
                    this.emit("error", error);
                    this.emit("exit", 1);
                    this._settleTerminate(1);
                }
                return;
            }
            if (event.type === "online") {
                this.emit("online");
            } else if (event.type === "dependency") {
                cjsHooks.reportDependency?.(event.message);
            } else if (event.type === "message") {
                let data;
                try {
                    data = decodePortMessage(event.data, takePort).data;
                } catch (error) {
                    this.emit("messageerror", error);
                    continue;
                }
                this.emit("message", data);
            } else if (event.type === "stdout" || event.type === "stderr") {
                this._streams[event.type].push(
                    Buffer.from(event.bytes.buffer, event.bytes.byteOffset, event.bytes.byteLength)
                );
            } else if (event.type === "thrown") {
                this.emit("error", restoreError(event.message));
            } else if (event.type === "error") {
                const error = new Error(event.message);
                error.name = "Error";
                this.emit("error", error);
            } else if (event.type === "exit") {
                this._exitCode = event.code;
                this._portRef = false;
                destroyResource(this._portResource);
                this.stdout.push(null);
                this.stderr.push(null);
                this.removeAllListeners("message");
                this.removeAllListeners("messageerror");
                try {
                    this.emit("exit", event.code);
                } finally {
                    this._refed = undefined;
                    destroyResource(this._resource);
                    this._settleTerminate(event.code);
                }
                return;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// BroadcastChannel
// ---------------------------------------------------------------------------

function receiveMessageOnPort(port) {
    if (port instanceof BroadcastChannel) {
        if (port._closed) return undefined;
        const raw = native.tryReceiveBroadcast(port._id);
        if (raw === undefined) return undefined;
        return { message: decodePortMessage(raw).data };
    }
    if (!(port instanceof MessagePort)) {
        throw typeError(
            "ERR_INVALID_ARG_TYPE",
            'The "port" argument must be a MessagePort instance'
        );
    }
    if (port._closed || port._detached) return undefined;
    const raw =
        port._kind === "parent" ? native.tryReceiveParent() : native.tryReceivePort(port._nativeId);
    if (raw === undefined) return undefined;
    return {
        message: decodePortMessage(raw, takePort).data,
    };
}

// ---------------------------------------------------------------------------
// Environment data and transfer marks
// ---------------------------------------------------------------------------

function setEnvironmentData(key, value) {
    const name = String(key);
    if (value === undefined) {
        native.setEnvironmentData(name, null);
        return;
    }
    native.setEnvironmentData(name, encodePortMessage(value));
}

function getEnvironmentData(key) {
    const data = native.getEnvironmentData(String(key));
    if (data === undefined || data === null) return undefined;
    return decodePortMessage(data).data;
}

function markAsUncloneable(object) {
    if (object === null || (typeof object !== "object" && typeof object !== "function")) {
        return;
    }
    markedUncloneable.add(object);
}

function markAsUntransferable(object) {
    if (object === null || (typeof object !== "object" && typeof object !== "function")) {
        return;
    }
    markedUntransferable.add(object);
}

function isMarkedAsUntransferable(object) {
    return object !== null && markedUntransferable.has(object);
}

function moveMessagePortToContext(port, contextifiedSandbox) {
    if (!(port instanceof MessagePort)) {
        throw typeError(
            "ERR_INVALID_ARG_TYPE",
            'The "port" argument must be an instance of MessagePort'
        );
    }
    if (contextifiedSandbox === null || typeof contextifiedSandbox !== "object") {
        throw typeError(
            "ERR_INVALID_ARG_TYPE",
            'The "contextifiedSandbox" argument must be an object'
        );
    }
    const transfer = portTransfers.get(port);
    if (!transfer?.active())
        throw typeError("ERR_CLOSED_MESSAGE_PORT", "Cannot send data on closed MessagePort");
    const vm = getBuiltin("vm");
    if (!vm.isContext(contextifiedSandbox))
        throw typeError(
            "ERR_INVALID_ARG_TYPE",
            "moveMessagePortToContext requires a contextified sandbox"
        );
    const factory = vm.runInContext(
        `(() => {
 class DOMException extends Error{constructor(message){super(message);this.name='DataCloneError';this.code=25;}}
 class MessagePort {
 #source;
 constructor(source){this.#source=source;}
 postMessage(value,transfer){try{if(value===globalThis)throw new Error('Cannot clone global');this.#source.postMessage(value,transfer);}catch(error){throw new DOMException(error.message);}}
 start(){this.#source.ref();this.#source.start();}
 close(){this.#source.close();}
 ref(){this.#source.ref();return this;}
 unref(){this.#source.unref();return this;}
 hasRef(){return this.#source.hasRef();}
 }
 return (source)=>{const port=new MessagePort(source);return {port,realm:globalThis,deliver(type,data,ports){port['on'+type]?.({type,data,ports});}};};
 })()`,
        contextifiedSandbox
    );
    function attach(source) {
        const { port, realm, deliver } = factory(source);
        source._realm = realm;
        source._deliver = deliver;
        source._takePort = (id) => attach(takePort(id));
        portTransfers.set(port, portTransfers.get(source));
        return port;
    }
    return attach(transfer.move(false));
}

// ---------------------------------------------------------------------------
// postMessageToThread and process workerMessage delivery
// ---------------------------------------------------------------------------

const nodeProcess = (typeof process !== "undefined" && process) || getBuiltin("node:process");

async function pumpThreadMessages() {
    for (;;) {
        let event;
        try {
            event = await native.nextThreadMessage(false);
        } catch (_) {
            return;
        }
        let value;
        try {
            value = decodePortMessage(event.data).data;
        } catch (error) {
            native.finishThreadMessage(
                event.token,
                "ERR_WORKER_MESSAGING_ERRORED",
                "The destination thread could not deserialize the message: " + error.message
            );
            continue;
        }
        if (nodeProcess.listenerCount("workerMessage") === 0) {
            native.finishThreadMessage(
                event.token,
                "ERR_WORKER_MESSAGING_FAILED",
                "The destination thread has no workerMessage listener"
            );
            continue;
        }
        try {
            nodeProcess.emit("workerMessage", value, event.source);
            native.finishThreadMessage(event.token, null, null);
        } catch (error) {
            native.finishThreadMessage(
                event.token,
                "ERR_WORKER_MESSAGING_ERRORED",
                error && error.message ? error.message : String(error)
            );
        }
    }
}

pumpThreadMessages().catch((error) => {
    scheduleThrow(() => {
        throw error;
    });
});

async function postMessageToThread(threadId, value, transferList, timeout) {
    if (typeof threadId !== "number" || !Number.isInteger(threadId) || threadId < 0) {
        throw typeError(
            "ERR_INVALID_ARG_VALUE",
            'The "threadId" argument must be a non-negative integer'
        );
    }
    let transfers = transferList;
    let wait = timeout;
    if (typeof transfers === "number" && wait === undefined) {
        wait = transfers;
        transfers = undefined;
    }
    if (transfers !== undefined) {
        if (!Array.isArray(transfers)) {
            throw typeError(
                "ERR_INVALID_ARG_TYPE",
                'The "transferList" argument must be an instance of Array'
            );
        }
    }
    if (wait !== undefined) {
        if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0) {
            throw typeError(
                "ERR_INVALID_ARG_VALUE",
                'The "timeout" argument must be a non-negative number'
            );
        }
    }
    const json = encodePortMessage(value, transfers);
    return native.postThreadMessage(threadId, json, wait ?? 0);
}

function workerControlUnsupported(capability) {
    return Promise.reject(
        unsupported("Worker." + capability + "; QuickJS does not provide V8 sampling profiles")
    );
}

const workerThreads = {
    Worker,
    MessageChannel,
    MessagePort: publicMessagePort,
    BroadcastChannel,
    isMainThread,
    parentPort,
    workerData,
    threadId,
    threadName,
    SHARE_ENV,
    resourceLimits:
        native.heapLimitMb === undefined ? {} : { maxOldGenerationSizeMb: native.heapLimitMb },
    getEnvironmentData,
    setEnvironmentData,
    isInternalThread,
    markAsUncloneable,
    markAsUntransferable,
    isMarkedAsUntransferable,
    moveMessagePortToContext,
    postMessageToThread,
    receiveMessageOnPort,
    locks,
};

export default workerThreads;
