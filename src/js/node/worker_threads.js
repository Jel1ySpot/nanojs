import web from "../web_platform.js";
import { MessageEvent, PortEvents, transferList as getTransferList } from "../messaging.js";
import { markedUncloneable, markedUntransferable, portTransfers } from "../clone_state.js";
import {
    encodeMessage as encodePortMessage,
    decodeMessage as decodePortMessage,
} from "../structured_clone.js";
import native from "njs:native/worker_threads";
import { modules as wasmModules } from "../wasm_modules.js";
import urlClasses from "../url.js";
import { getBuiltin } from "../registry.js";

// Node-compatible `node:worker_threads` subset backed by real OS threads.
//
// Each Worker runs its own quickjs runtime and async event loop on a dedicated
// Rust thread. Only JSON text, numeric ids, and async-channel endpoints cross
// the thread boundary; JavaScript values are never shared.
//
// MessageChannel uses structured clone. Worker and BroadcastChannel use a
// JSON-compatible subset. Functions, symbols, bigints, undefined,
// non-finite numbers, circular graphs, sparse arrays, Date, Map, Set, RegExp,
// ArrayBuffer and typed arrays throw a DataCloneError-like error instead of
// silently changing shape. MessagePorts are the only transferable objects.
//
// BroadcastChannel, receiveMessageOnPort, environment data, transfer marks,
// locks and postMessageToThread are layered on the same native channels.
// Not provided: data: workers, moveMessagePortToContext, per-worker
// stdio/env routing, worker resource limits, SharedArrayBuffer/ArrayBuffer
// transfer, and worker heap/CPU profiling. See README's worker_threads section.
const { URL } = urlClasses;

const EventEmitter = getBuiltin("node:events");
if (typeof EventEmitter !== "function") {
    throw new Error("nanojs:node:worker_threads requires node:events");
}

const PORT_TOKEN = Symbol("nanojs.MessagePort");
const WASM_TAG = "__njs$wasm";
const PORT_TAG = "__njs$port";
const RESERVED_PREFIX = "__njs$";
const SHARE_ENV = Symbol("nodejs.worker_threads.SHARE_ENV");

function typeError(code, message) {
    const error = new TypeError(message);
    error.code = code;
    return error;
}

function dataCloneError(message) {
    const error = new Error(message);
    error.name = "DataCloneError";
    error.code = "ERR_NANOJS_UNREPRESENTABLE";
    return error;
}

function unsupported(feature) {
    const error = new Error("nanojs node:worker_threads does not support " + feature);
    error.code = "ERR_NANOJS_UNSUPPORTED";
    return error;
}

function objectKind(value) {
    if (value === null) return "null";
    const name = Object.prototype.toString.call(value).slice(8, -1);
    return name || "Object";
}

function encodeValue(value, transferPorts, ancestors, usedPorts) {
    if (value === null) return null;
    if (markedUncloneable.has(value)) {
        throw dataCloneError("The object has been marked as uncloneable");
    }
    if (wasmModules.has(value))
        return { [WASM_TAG]: Buffer.from(wasmModules.get(value).data).toString("base64") };
    const kind = typeof value;
    if (kind === "string" || kind === "boolean") return value;
    if (kind === "number") {
        if (!Number.isFinite(value)) {
            throw dataCloneError("Non-finite numbers cannot be sent between workers by nanojs");
        }
        return value;
    }
    if (kind === "undefined") {
        throw dataCloneError("undefined cannot be represented by the nanojs worker JSON subset");
    }
    if (kind === "bigint" || kind === "function" || kind === "symbol") {
        throw dataCloneError("A " + kind + " cannot be sent between workers by nanojs");
    }
    if (value instanceof MessagePort) {
        if (!transferPorts || !transferPorts.has(value)) {
            throw dataCloneError("MessagePort objects must be listed in the transferList");
        }
        if (usedPorts.has(value)) {
            throw dataCloneError("The same MessagePort cannot appear twice in one message");
        }
        usedPorts.add(value);
        return { [PORT_TAG]: value._nativeId };
    }
    if (Array.isArray(value)) {
        if (ancestors.has(value)) {
            throw dataCloneError("A circular structure cannot be sent between workers");
        }
        ancestors.add(value);
        const keys = Object.keys(value);
        if (keys.length !== value.length) {
            throw dataCloneError(
                "Sparse arrays and arrays with extra properties cannot be sent between workers"
            );
        }
        const output = new Array(value.length);
        for (let index = 0; index < value.length; index += 1) {
            if (!Object.prototype.hasOwnProperty.call(value, index)) {
                throw dataCloneError("Sparse arrays cannot be sent between workers");
            }
            output[index] = encodeValue(value[index], transferPorts, ancestors, usedPorts);
        }
        ancestors.delete(value);
        return output;
    }
    if (kind === "object") {
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) {
            throw dataCloneError(objectKind(value) + " cannot be sent between workers by nanojs");
        }
        if (ancestors.has(value)) {
            throw dataCloneError("A circular structure cannot be sent between workers");
        }
        ancestors.add(value);
        const output = {};
        for (const key of Object.keys(value)) {
            if (key.indexOf(RESERVED_PREFIX) === 0) {
                throw dataCloneError(
                    "Property names starting with " + RESERVED_PREFIX + " are reserved"
                );
            }
            output[key] = encodeValue(value[key], transferPorts, ancestors, usedPorts);
        }
        ancestors.delete(value);
        return output;
    }
    throw dataCloneError("A " + kind + " cannot be sent between workers");
}

function serializeValue(value, transferPorts) {
    if (value === undefined) {
        throw dataCloneError("undefined cannot be represented by the nanojs worker JSON subset");
    }
    const encoded = encodeValue(value, transferPorts, new Set(), new Set());
    return JSON.stringify(encoded);
}

function normalizeTransferList(transferList) {
    const ports = new Set();
    if (transferList === undefined) return ports;
    if (!Array.isArray(transferList)) {
        throw typeError(
            "ERR_INVALID_ARG_TYPE",
            'The "transferList" argument must be an instance of Array'
        );
    }
    for (const item of transferList) {
        if (!(item instanceof MessagePort) || !item._transferable) {
            throw typeError(
                "ERR_INVALID_ARG_TYPE",
                "Transfer list entries must be transferable MessagePort objects"
            );
        }
        if (item._detached || item._closed) {
            throw dataCloneError("MessagePort is already detached or closed");
        }
        if (markedUntransferable.has(item)) {
            throw dataCloneError("The MessagePort has been marked as untransferable");
        }
        if (ports.has(item)) {
            throw dataCloneError("The transfer list contains the same MessagePort twice");
        }
        ports.add(item);
    }
    return ports;
}

function serializeForPost(value, transferList) {
    const ports = normalizeTransferList(transferList);
    const json = serializeValue(value, ports);
    // The value tree is encoded before any endpoint moves, so a serialization
    // failure leaves every port usable.
    for (const port of ports) portTransfers.get(port).move(true);
    return json;
}

function decodeValue(value) {
    if (Array.isArray(value)) {
        const output = new Array(value.length);
        for (let index = 0; index < value.length; index += 1) {
            output[index] = decodeValue(value[index]);
        }
        return output;
    }
    if (value && typeof value === "object") {
        const keys = Object.keys(value);
        if (keys.length === 1 && keys[0] === WASM_TAG)
            return new WebAssembly.Module(Buffer.from(value[WASM_TAG], "base64"));
        if (keys.length === 1 && keys[0] === PORT_TAG) {
            return takePort(Number(value[PORT_TAG]));
        }
        const output = {};
        for (const key of keys) {
            if (key.indexOf(RESERVED_PREFIX) === 0) {
                throw dataCloneError("A received object uses a reserved nanojs worker key");
            }
            output[key] = decodeValue(value[key]);
        }
        return output;
    }
    return value;
}

function decodeMessage(json) {
    return decodeValue(JSON.parse(json));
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

class MessagePort extends NodePortEvents {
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
        portTransfers.set(this, {
            active: () => this._transferable && !this._detached && !this._closed,
            move: (wire) => {
                const id = this._nativeId;
                if (wire) native.detachPort(id, this._pumping);
                else if (this._pumping) native.resetPortWait(id);
                this._detached = true;
                this._nativeId = 0;
                this._refed = false;
                return wire ? id : new MessagePort(PORT_TOKEN, id, "port");
            },
        });
    }

    postMessage(value, transferList) {
        // Node silently drops messages sent through a detached or closed
        // port; it does not validate or clone them.
        if (this._detached || this._closed) return;
        const list = getTransferList(transferList);
        if (this._kind === "parent") native.parentPost(serializeForPost(value, list));
        else native.postPort(this._nativeId, encodePortMessage(value, list, this));
    }

    start() {
        if (this._started || this._closed || this._detached) return;
        this._started = true;
        this._pump();
    }

    close(callback) {
        if (this._closed) return;
        if (callback) this.once("close", callback);
        this._closed = true;
        if (this._kind === "parent") native.closeParent();
        else if (!this._detached) native.closePort(this._nativeId);
        this.emit("close");
        this.dispatchEvent(new web.Event("close"));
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
        return !this._closed && !this._detached && this._refed;
    }

    [Symbol.for("nodejs.util.inspect.custom")](depth, options, inspect) {
        const state = { active: !this._closed && !this._detached };
        if (state.active) state.refed = this.hasRef();
        return "MessagePort [EventTarget] " + inspect(state, options);
    }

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
        if (previous && !this._messageCount()) this.unref();
    }

    // EventEmitter.once removes its wrapper before invoking the listener.
    // Release the native wait then, so a final reply can finish the worker.
    _startListening(type) {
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
        if (wasListening && !this._messageCount()) this.unref();
        return this;
    }

    off(type, listener) {
        return this.removeListener(type, listener);
    }

    _next(refed) {
        if (this._kind === "parent") return native.nextParentEvent(refed);
        return native.nextPortEvent(this._nativeId, refed);
    }

    _pump() {
        if (this._pumping) return;
        this._pumping = true;
        const loop = async () => {
            while (!this._closed && !this._detached) {
                let event;
                try {
                    event = await this._next(this._refed);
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
                let message;
                try {
                    message =
                        this._kind === "parent"
                            ? { data: decodeMessage(event.data) }
                            : decodePortMessage(event.data, takePort);
                } catch (error) {
                    this.emit("messageerror", error);
                    this.dispatchEvent(new MessageEvent("messageerror", { data: error }));
                    continue;
                }
                this.emit("message", message.data);
                this.dispatchEvent(new MessageEvent("message", message));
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

for (const name of ["onmessage", "onmessageerror"]) {
    Object.defineProperty(
        MessagePort.prototype,
        name,
        Object.getOwnPropertyDescriptor(PortEvents.prototype, name)
    );
}

const publicMessagePort = new Proxy(MessagePort, {
    apply() {
        throw typeError("ERR_CONSTRUCT_CALL_INVALID", "Constructor cannot be called");
    },
});
MessagePort.prototype.constructor = publicMessagePort;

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

const isMainThread = native.worker_mode !== true;
const threadId = isMainThread ? 0 : Number(native.worker_thread_id) || 0;
const threadName = isMainThread
    ? ""
    : typeof native.worker_name === "string"
      ? native.worker_name
      : "";

// Node exposes null in the main thread but undefined in a worker whose
// constructor received no workerData option.
let workerData = isMainThread ? null : undefined;
if (!isMainThread && native.worker_data !== null && native.worker_data !== undefined) {
    workerData = decodeMessage(native.worker_data);
}

const parentPort = isMainThread ? null : new MessagePort(PORT_TOKEN, 0, "parent");

function validateWorkerOptions(options) {
    if (options === undefined || options === null) {
        return { workerData: undefined, name: undefined, argv: [] };
    }
    if (typeof options !== "object") {
        throw typeError("ERR_INVALID_ARG_TYPE", 'The "options" argument must be an object');
    }
    if (options.stdin === true) {
        throw unsupported("options.stdin");
    }
    if (options.stdout === false || options.stderr === false) {
        throw unsupported("per-worker stdout/stderr routing");
    }
    if (options.env !== undefined) {
        throw unsupported("per-worker environment objects");
    }
    if (options.execArgv !== undefined) {
        if (!Array.isArray(options.execArgv) || options.execArgv.length !== 0) {
            throw unsupported("options.execArgv (the nanojs CLI has no V8 flags)");
        }
    }
    if (options.resourceLimits !== undefined) {
        throw unsupported("options.resourceLimits");
    }
    if (options.transferList !== undefined) {
        throw unsupported(
            "options.transferList; pass the transfer list to worker.postMessage() instead"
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
        workerData: options.workerData,
        name: options.name,
        argv,
    };
}

class Worker extends EventEmitter {
    constructor(filename, options) {
        super();
        const isUrl = filename instanceof URL;
        if (typeof filename !== "string" && !isUrl) {
            throw typeError(
                "ERR_INVALID_ARG_TYPE",
                'The "filename" argument must be a string or URL'
            );
        }
        const config = validateWorkerOptions(options);
        const data =
            config.workerData === undefined ? null : serializeValue(config.workerData, null);
        const target = isUrl ? filename.href : filename;
        if (isUrl && config.eval)
            throw typeError("ERR_INVALID_ARG_VALUE", "eval requires source text");
        this._id = native.createWorker(target, data, config.name, config.argv, !!config.eval);
        this._name = config.name || "";
        this._refed = true;
        this._exitCode = null;
        this._terminating = false;
        this._terminateWaiters = [];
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
        return this._id;
    }

    get threadName() {
        return this._name;
    }

    get stdout() {
        return null;
    }

    get stderr() {
        return null;
    }

    get stdin() {
        return null;
    }

    get resourceLimits() {
        // nanojs does not implement QuickJS memory limits for workers.
        return {};
    }

    cpuUsage(previous) {
        return workerControlUnsupported("cpuUsage()");
    }

    getHeapSnapshot(options) {
        return workerControlUnsupported("getHeapSnapshot()");
    }

    getHeapStatistics() {
        return workerControlUnsupported("getHeapStatistics()");
    }

    startCpuProfile(options) {
        return workerControlUnsupported("startCpuProfile()");
    }

    startHeapProfile(options) {
        return workerControlUnsupported("startHeapProfile()");
    }

    postMessage(value, transferList) {
        const json = serializeForPost(value, transferList);
        native.postWorker(this._id, json);
    }

    terminate() {
        if (this._exitCode !== null) {
            return Promise.resolve(this._exitCode);
        }
        if (!this._terminating) {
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
        native.setWorkerRef(this._id, true);
        return this;
    }

    unref() {
        if (this._exitCode !== null) return this;
        this._refed = false;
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
            } else if (event.type === "message") {
                let data;
                try {
                    data = decodeMessage(event.data);
                } catch (error) {
                    this.emit("messageerror", error);
                    continue;
                }
                this.emit("message", data);
            } else if (event.type === "error") {
                const error = new Error(event.message);
                error.name = "Error";
                this.emit("error", error);
            } else if (event.type === "exit") {
                this._exitCode = event.code;
                this.emit("exit", event.code);
                this._settleTerminate(event.code);
                return;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// BroadcastChannel
// ---------------------------------------------------------------------------

class BroadcastChannel {
    constructor(name) {
        if (arguments.length === 0) {
            throw typeError("ERR_MISSING_ARGS", "BroadcastChannel requires a name");
        }
        this._name = String(name);
        this._id = native.createBroadcast(this._name);
        this._closed = false;
        this._refed = true;
        this._listeners = new Map();
        this._onmessage = null;
        this._onmessageerror = null;
        this._pumping = false;
        this._pump().catch((error) => {
            scheduleThrow(() => {
                throw error;
            });
        });
    }

    get name() {
        return this._name;
    }

    postMessage(message) {
        if (this._closed) {
            const error = new Error("Cannot post a message to a closed BroadcastChannel");
            error.code = "ERR_INVALID_STATE";
            throw error;
        }
        const json = serializeValue(message, null);
        native.postBroadcast(this._id, json);
    }

    close() {
        if (this._closed) return;
        this._closed = true;
        native.closeBroadcast(this._id);
    }

    ref() {
        this._refed = true;
        native.setBroadcastRef(this._id, true);
        return this;
    }

    unref() {
        this._refed = false;
        native.setBroadcastRef(this._id, false);
        return this;
    }

    addEventListener(type, listener) {
        type = String(type);
        if (listener === null || listener === undefined) return;
        if (typeof listener !== "function" && typeof listener.handleEvent !== "function") {
            throw new TypeError("event listener must be a function or an object with handleEvent");
        }
        const list = this._listeners.get(type) || [];
        if (!list.includes(listener)) list.push(listener);
        this._listeners.set(type, list);
    }

    removeEventListener(type, listener) {
        const list = this._listeners.get(String(type));
        if (!list) return;
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
        if (list.length === 0) this._listeners.delete(String(type));
    }

    _dispatch(type, event) {
        const list = (this._listeners.get(type) || []).slice();
        for (const listener of list) {
            if (typeof listener === "function") listener.call(this, event);
            else listener.handleEvent(event);
        }
    }

    get onmessage() {
        return this._onmessage;
    }

    set onmessage(handler) {
        if (this._onmessage) this.removeEventListener("message", this._onmessage);
        this._onmessage = typeof handler === "function" ? handler : null;
        if (this._onmessage) this.addEventListener("message", this._onmessage);
    }

    get onmessageerror() {
        return this._onmessageerror;
    }

    set onmessageerror(handler) {
        if (this._onmessageerror) this.removeEventListener("messageerror", this._onmessageerror);
        this._onmessageerror = typeof handler === "function" ? handler : null;
        if (this._onmessageerror) this.addEventListener("messageerror", this._onmessageerror);
    }

    async _pump() {
        this._pumping = true;
        while (!this._closed) {
            let raw;
            try {
                raw = await native.nextBroadcastEvent(this._id, this._refed);
            } catch (_) {
                break;
            }
            if (raw === null || raw === undefined) break;
            let data;
            try {
                data = decodeMessage(raw);
            } catch (error) {
                this._dispatch("messageerror", new MessageEvent("messageerror", { data: error }));
                continue;
            }
            this._dispatch("message", new MessageEvent("message", { data }));
        }
        this._pumping = false;
    }
}

function receiveMessageOnPort(port) {
    if (port instanceof BroadcastChannel) {
        if (port._closed) return undefined;
        const raw = native.tryReceiveBroadcast(port._id);
        if (raw === undefined) return undefined;
        return { message: decodeMessage(raw) };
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
        message:
            port._kind === "parent" ? decodeMessage(raw) : decodePortMessage(raw, takePort).data,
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
    native.setEnvironmentData(name, serializeValue(value, null));
}

function getEnvironmentData(key) {
    const data = native.getEnvironmentData(String(key));
    if (data === undefined || data === null) return undefined;
    return decodeMessage(data);
}

function markAsUncloneable(object) {
    if (object === null || (typeof object !== "object" && typeof object !== "function")) {
        throw typeError("ERR_INVALID_ARG_TYPE", 'The "object" argument must be an object');
    }
    markedUncloneable.add(object);
}

function markAsUntransferable(object) {
    if (object === null || (typeof object !== "object" && typeof object !== "function")) {
        throw typeError("ERR_INVALID_ARG_TYPE", 'The "object" argument must be an object');
    }
    markedUntransferable.add(object);
}

function isMarkedAsUntransferable(object) {
    return object !== null && markedUntransferable.has(object);
}

const isInternalThread = false;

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
    throw unsupported(
        "moveMessagePortToContext; vm contexts do not receive the worker_threads bridge"
    );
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
            value = decodeMessage(event.data);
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

function postMessageToThread(threadId, value, transferList, timeout) {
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
        if (transfers.length > 0) {
            throw unsupported(
                "transferList in postMessageToThread; use parentPort.postMessage for MessagePort transfer"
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
    const json = serializeValue(value, null);
    return native.postThreadMessage(threadId, json, wait ?? 0);
}

// ---------------------------------------------------------------------------
// Web Locks API facade (per-thread)
// ---------------------------------------------------------------------------

function domError(name, message) {
    const error = new Error(message);
    error.name = name;
    return error;
}

class Lock {
    constructor(name, mode) {
        this._name = name;
        this._mode = mode;
    }

    get name() {
        return this._name;
    }

    get mode() {
        return this._mode;
    }

    get [Symbol.toStringTag]() {
        return "Lock";
    }
}

class LockManager {
    constructor() {
        this._queues = new Map();
        this._held = [];
    }

    _queue(name) {
        let queue = this._queues.get(name);
        if (!queue) {
            queue = [];
            this._queues.set(name, queue);
        }
        return queue;
    }

    _conflicts(name, mode) {
        return this._held.filter(
            (entry) => entry.name === name && (entry.mode === "exclusive" || mode === "exclusive")
        );
    }

    async request(name, options, callback) {
        if (callback === undefined) {
            callback = options;
            options = undefined;
        }
        if (typeof callback !== "function") {
            throw typeError(
                "ERR_INVALID_ARG_TYPE",
                'The "callback" argument must be of type function'
            );
        }
        name = String(name);
        if (name.startsWith("-")) {
            throw domError("NotSupportedError", "Lock name may not start with hyphen");
        }
        if (options === undefined || options === null) options = {};
        else if (typeof options !== "object") {
            throw typeError("ERR_INVALID_ARG_TYPE", 'The "options" argument must be an object');
        }
        const mode = options.mode === undefined ? "exclusive" : options.mode;
        if (mode !== "exclusive" && mode !== "shared") {
            throw typeError(
                "ERR_INVALID_ARG_VALUE",
                "options.mode must be 'shared' or 'exclusive'"
            );
        }
        const ifAvailable = Boolean(options.ifAvailable);
        const steal = Boolean(options.steal);
        const signal = options.signal;
        if (ifAvailable && steal) {
            throw domError("NotSupportedError", "ifAvailable and steal are mutually exclusive");
        }
        if (steal && mode !== "exclusive") {
            throw domError("NotSupportedError", "mode: 'shared' and steal are mutually exclusive");
        }
        if (signal && (steal || ifAvailable)) {
            throw domError("NotSupportedError", "signal cannot be used with steal or ifAvailable");
        }
        if (signal && typeof signal.addEventListener !== "function") {
            throw typeError("ERR_INVALID_ARG_TYPE", "options.signal must be an AbortSignal");
        }
        if (signal && signal.aborted) {
            throw domError("AbortError", "The operation was aborted");
        }
        if (steal) {
            // Web Locks steal grants a new exclusive lock while the previous
            // callback may still be unwinding. Releasing the stolen entry is
            // a no-op when that callback eventually returns.
            this._held = this._held.filter((entry) => entry.name !== name);
            this._drain(name);
        }
        if (ifAvailable && this._conflicts(name, mode).length > 0) {
            return callback(null);
        }

        return new Promise((resolve, reject) => {
            const request = {
                name,
                mode,
                callback,
                resolve,
                reject,
                cancelled: false,
                abort: () => {
                    if (request.cancelled) return;
                    request.cancelled = true;
                    const queue = this._queue(name);
                    const index = queue.indexOf(request);
                    if (index >= 0) queue.splice(index, 1);
                    const error = domError("AbortError", "The operation was aborted");
                    request.reject(error);
                },
            };
            if (signal) signal.addEventListener("abort", request.abort, { once: true });
            this._queue(name).push(request);
            this._drain(name);
        });
    }

    _drain(name) {
        const queue = this._queue(name);
        for (let index = 0; index < queue.length; ) {
            const request = queue[index];
            if (request.cancelled) {
                index += 1;
                continue;
            }
            if (this._conflicts(name, request.mode).length > 0) {
                index += 1;
                continue;
            }
            queue.splice(index, 1);
            const lock = new Lock(request.name, request.mode);
            const entry = {
                name: request.name,
                mode: request.mode,
                abort: () => {
                    // A stolen lock releases its callback result to the
                    // shared queue.
                },
            };
            this._held.push(entry);
            const release = () => {
                const heldIndex = this._held.indexOf(entry);
                if (heldIndex >= 0) this._held.splice(heldIndex, 1);
                this._drain(name);
            };
            Promise.resolve()
                .then(() => request.callback(lock))
                .then(
                    (value) => {
                        release();
                        request.resolve(value);
                    },
                    (error) => {
                        release();
                        request.reject(error);
                    }
                );
        }
    }

    async query() {
        const pending = [];
        for (const queue of this._queues.values()) {
            for (const request of queue) {
                if (request.cancelled) continue;
                pending.push({
                    name: request.name,
                    mode: request.mode,
                    clientId: String(threadId),
                });
            }
        }
        return {
            held: this._held.map((entry) => ({
                name: entry.name,
                mode: entry.mode,
                clientId: String(threadId),
            })),
            pending,
        };
    }
}

const locks = new LockManager();

function workerControlUnsupported(capability) {
    return Promise.reject(
        unsupported("Worker." + capability + "; nanojs has no per-worker control channel for it")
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
    resourceLimits: {},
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
