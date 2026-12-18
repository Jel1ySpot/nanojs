import native from "njs:native/async_hooks";
import runtime from "njs:native/runtime";
import { installContext, resourceFailure } from "./async_context.js";
import { domainState } from "./events.js";
import { codedError, invalidArgType } from "./errors.js";
import { validateFunction, validateString, validateObject } from "./validators.js";

const enabledHooks = new Set();
const promises = new WeakMap();
const promiseStack = [];
let tracking = false;
let nextId = 2;
let current = { id: 1, trigger: 0, resource: {}, stores: undefined };
const hookNames = ["init", "before", "after", "destroy", "promiseResolve"];
export const enabledHooksExist = () =>
    enabledHooks.size > 0 || (runtime.noAsyncContextFrame && tracking);
export const AsyncContextFrame = {
    current: () => current,
    set(frame) {
        current = frame;
    },
    exchange(frame) {
        const prior = current;
        current = frame;
        return prior;
    },
};
import { installContext as installStreamContext } from "../streams/context.js";
installStreamContext(AsyncContextFrame, enabledHooksExist);

function notify(name, ...args) {
    if (!enabledHooks.size) return;
    for (const hook of Array.from(enabledHooks)) {
        const callback = hook[name];
        if (!callback) continue;
        try {
            Reflect.apply(callback, hook, args);
        } catch (error) {
            // A fatal hook must not observe the stderr write or shutdown.
            enabledHooks.clear();
            process.stderr.write(
                (error instanceof Error
                    ? error.stack || String(error)
                    : "Error: " + String(error)) + "\n"
            );
            process.exit(1);
        }
    }
}
function createFrame(resource, trigger = current.id) {
    return { id: nextId++, trigger, resource, stores: current.stores };
}
function init(type, resource, trigger) {
    const frame = createFrame(resource, trigger);
    if (domainState.active) frame.domain = domainState.active;
    notify("init", frame.id, type, frame.trigger, resource);
    return frame;
}
function destroy(frame) {
    notify("destroy", frame.id);
}
function run(frame, callback, self, args, dispatch = false) {
    const prior = current;
    current = frame;
    try {
        notify("before", frame.id);
        if (frame.domain) return frame.domain.bind(callback).apply(self, args);
        return Reflect.apply(callback, self, args);
    } catch (error) {
        if (!resourceFailure(error)) {
            if (dispatch) pendingException = current;
            throw error;
        }
    } finally {
        notify("after", frame.id);
        current = prior;
    }
}
function asyncPromiseEvent(kind, promise, parent) {
    if (!tracking) return;
    if (kind === 0) {
        const frame = createFrame(promise, promises.get(parent)?.id);
        promises.set(promise, frame);
        notify("init", frame.id, "PROMISE", frame.trigger, promise);
        return;
    }
    let frame = promises.get(promise);
    if (!frame && (kind === 1 || kind === 2)) {
        frame = createFrame(promise);
        promises.set(promise, frame);
    }
    if (kind === 1) {
        promiseStack.push(current);
        if (frame) {
            current = frame;
            notify("before", frame.id);
        }
    } else if (kind === 2) {
        if (frame) notify("after", frame.id);
        if (promiseStack.length) current = promiseStack.pop();
    } else if (frame) notify("promiseResolve", frame.id);
}
runtime.setHook("asyncPromise", asyncPromiseEvent);
function wrapTask(schedule, type) {
    return function queueMicrotask(callback) {
        validateFunction(callback, "callback");
        const frame = init(type, { callback });
        return schedule(function () {
            try {
                return run(frame, callback, undefined, [], true);
            } finally {
                destroy(frame);
            }
        });
    };
}
function ensureTracking() {
    if (tracking) return;
    tracking = true;
    native.setPromiseTracking(true);
}
function deliver(frame, callback, args) {
    const prior = current;
    current = frame;
    try {
        notify("before", frame.id);
        try {
            if (frame.domain) return frame.domain.bind(callback).apply(frame.resource, args);
            return Reflect.apply(callback, frame.resource, args);
        } catch (error) {
            if (!resourceFailure(error) && !process._fatalException(error, false)) throw error;
        }
    } finally {
        notify("after", frame.id);
        current = prior;
        destroy(frame);
    }
}
function rejection(promise, callback, reason) {
    const frame = promises.get(promise);
    if (!frame) return callback(reason, promise);
    const prior = current;
    current = frame;
    try {
        return callback(reason, promise);
    } finally {
        current = prior;
    }
}
installContext({ init, run, destroy, deliver, rejection, uncaught });
let pendingException;
function uncaught(callback, error) {
    if (!pendingException) return callback(error);
    const prior = current;
    current = pendingException;
    pendingException = undefined;
    try {
        return callback(error);
    } finally {
        current = prior;
    }
}
runtime.tickContext = {
    failed() {
        pendingException = current;
    },
    init(callback) {
        return init("TickObject", { callback });
    },
    enter(frame) {
        const prior = current;
        current = frame.weak ? { ...frame, resource: frame.weak.deref() ?? {} } : frame;
        notify("before", frame.id);
        return prior;
    },
    leave(frame, prior) {
        notify("after", frame.id);
        current = prior;
        destroy(frame);
    },
};
if (typeof queueMicrotask === "function")
    globalThis.queueMicrotask = wrapTask(queueMicrotask, "Microtask");
function createHook(callbacks) {
    if (callbacks === null || typeof callbacks !== "object")
        throw invalidArgType("callbacks", "object", callbacks);
    const hook = {};
    for (const name of hookNames) {
        const callback = callbacks[name];
        if (callback !== undefined && typeof callback !== "function")
            throw codedError(
                "ERR_ASYNC_CALLBACK",
                "hook." + name + " must be a function",
                TypeError
            );
        hook[name] = callback;
    }
    return Object.assign(hook, {
        enable() {
            ensureTracking();
            enabledHooks.add(hook);
            return this;
        },
        disable() {
            enabledHooks.delete(hook);
            return this;
        },
    });
}
// Node-API callback scopes span separate native enter and leave calls.
export const addonHooks = {
    init(resource, name) {
        const frame = init(String(name), resource ?? {});
        if (resource != null && (typeof resource === "object" || typeof resource === "function")) {
            frame.weak = new WeakRef(resource);
            frame.resource = undefined;
        }
        return frame;
    },
    enter(frame) {
        const prior = current;
        current = frame.weak ? { ...frame, resource: frame.weak.deref() ?? {} } : frame;
        notify("before", frame.id);
        return prior;
    },
    leave(prior) {
        notify("after", current.id);
        current = prior;
    },
    destroy,
};

function executionAsyncId() {
    return current.id;
}
function triggerAsyncId() {
    return current.trigger;
}
function executionAsyncResource() {
    return current.resource;
}

// Only expose stores, never the scheduler's resource or async IDs.
export const StorageFrame = class AsyncContextFrame extends Map {
    static get enabled() {
        return !runtime.noAsyncContextFrame;
    }
    static current() {
        if (StorageFrame.enabled) return current.stores;
    }
    static set(frame) {
        if (StorageFrame.enabled) {
            ensureTracking();
            current = { ...current, stores: frame };
        }
    }
    static exchange(frame) {
        const prior = StorageFrame.current();
        StorageFrame.set(frame);
        return prior;
    }
    static disable(store) {
        const frame = StorageFrame.current();
        if (frame?.has(store)) {
            frame.disable(store);
            // A nested run must restore its own store without reviving this one.
            StorageFrame.set(frame);
        }
    }
    constructor(store, value) {
        super(StorageFrame.current());
        this.set(store, value);
    }
    disable(store) {
        this.delete(store);
    }
};

class AsyncLocalStorage {
    #key = StorageFrame.enabled ? this : Symbol();
    #name;
    #default;
    constructor(options) {
        if (options !== undefined) validateObject(options, "options");
        this.#name = options?.name ?? "";
        this.#default = options?.defaultValue;
        ensureTracking();
    }
    get name() {
        return this.#name;
    }
    getStore() {
        return current.stores?.has(this.#key) ? current.stores.get(this.#key) : this.#default;
    }
    enterWith(value) {
        if (StorageFrame.enabled) StorageFrame.set(new StorageFrame(this, value));
        else current = { ...current, stores: new Map(current.stores).set(this.#key, value) };
    }
    run(value, callback, ...args) {
        validateFunction(callback, "callback");
        const key = this.#key;
        const prior = current;
        this.enterWith(value);
        const active = current;
        try {
            return callback(...args);
        } finally {
            if (current === active) current = prior;
            else if (StorageFrame.enabled)
                this.enterWith(prior.stores?.has(key) ? prior.stores.get(key) : this.#default);
            else {
                const stores = new Map(current.stores);
                if (prior.stores?.has(key)) stores.set(key, prior.stores.get(key));
                else stores.delete(key);
                current = { ...current, stores };
            }
        }
    }
    exit(callback, ...args) {
        return this.run(undefined, callback, ...args);
    }
    disable() {
        if (StorageFrame.enabled) StorageFrame.disable(this);
        else this.#key = Symbol();
    }
    withScope(value) {
        const previous = this.getStore();
        this.enterWith(value);
        let active = true;
        const dispose = () => {
            if (active) {
                this.enterWith(previous);
                active = false;
            }
        };
        return { dispose, [Symbol.dispose]: dispose };
    }
    static bind(callback) {
        return AsyncResource.bind(callback);
    }
    static snapshot() {
        return AsyncLocalStorage.bind((callback, ...args) => callback(...args));
    }
}
let collectedResources;
class AsyncResource {
    #frame;
    #destroyed = false;
    #unregister;
    constructor(type, options = {}) {
        validateString(type, "type");
        if (!type.length && enabledHooks.size)
            throw codedError("ERR_ASYNC_TYPE", 'Invalid name for async "type": ' + type, TypeError);
        const trigger =
            typeof options === "number" ? options : (options.triggerAsyncId ?? current.id);
        if (!Number.isSafeInteger(trigger) || trigger < -1)
            throw codedError(
                "ERR_INVALID_ASYNC_ID",
                "Invalid triggerAsyncId value: " + trigger,
                RangeError
            );
        this.#frame = createFrame(this, trigger);
        if (enabledHooks.size && !options.requireManualDestroy) {
            for (const hook of enabledHooks) {
                if (!hook.destroy) continue;
                collectedResources ??= new FinalizationRegistry((id) => notify("destroy", id));
                // QuickJS retains unregister tokens strongly, so use a separate object.
                this.#unregister = {};
                collectedResources.register(this, this.#frame.id, this.#unregister);
                break;
            }
        }
        notify("init", this.#frame.id, type, trigger, this);
    }
    asyncId() {
        return this.#frame.id;
    }
    triggerAsyncId() {
        return this.#frame.trigger;
    }
    emitDestroy() {
        if (!this.#destroyed) {
            this.#destroyed = true;
            if (this.#unregister) collectedResources.unregister(this.#unregister);
            destroy(this.#frame);
        }
        return this;
    }
    runInAsyncScope(callback, thisArg, ...args) {
        validateFunction(callback, "fn");
        const prior = current;
        current = this.#frame;
        try {
            if (enabledHooks.size) notify("before", current.id);
            if (thisArg === undefined && !args.length) return callback();
            return Reflect.apply(callback, thisArg, args);
        } finally {
            if (enabledHooks.size) notify("after", this.#frame.id);
            current = prior;
        }
    }
    bind(callback, thisArg) {
        validateFunction(callback, "fn");
        const owner = this;
        function bound(...args) {
            return owner.runInAsyncScope(callback, thisArg === undefined ? this : thisArg, ...args);
        }
        Object.defineProperty(bound, "length", { value: callback.length, configurable: true });
        bound.asyncResource = owner;
        return bound;
    }
    static bind(callback, type, thisArg) {
        validateFunction(callback, "fn");
        return new AsyncResource(type ?? (callback.name || "bound-anonymous-fn")).bind(
            callback,
            thisArg
        );
    }
}

// Node 24's provider identifiers.  nanojs emits `Timeout`, `TickObject`,
// `Microtask`, `PROMISE`, and caller-supplied `AsyncResource` types; the
// table is exposed unchanged so code that reads provider constants keeps
// working without feature detection.
const asyncWrapProviderNames = [
    "NONE",
    "DIRHANDLE",
    "DNSCHANNEL",
    "ELDHISTOGRAM",
    "FILEHANDLE",
    "FILEHANDLECLOSEREQ",
    "BLOBREADER",
    "FSEVENTWRAP",
    "FSREQCALLBACK",
    "FSREQPROMISE",
    "GETADDRINFOREQWRAP",
    "GETNAMEINFOREQWRAP",
    "HEAPSNAPSHOT",
    "HTTP2SESSION",
    "HTTP2STREAM",
    "HTTP2PING",
    "HTTP2SETTINGS",
    "HTTPINCOMINGMESSAGE",
    "HTTPCLIENTREQUEST",
    "LOCKS",
    "JSSTREAM",
    "JSUDPWRAP",
    "MESSAGEPORT",
    "PIPECONNECTWRAP",
    "PIPESERVERWRAP",
    "PIPEWRAP",
    "PROCESSWRAP",
    "PROMISE",
    "QUERYWRAP",
    "QUIC_ENDPOINT",
    "QUIC_LOGSTREAM",
    "QUIC_SESSION",
    "QUIC_STREAM",
    "QUIC_UDP",
    "SHUTDOWNWRAP",
    "SIGNALWRAP",
    "STATWATCHER",
    "STREAMPIPE",
    "TCPCONNECTWRAP",
    "TCPSERVERWRAP",
    "TCPWRAP",
    "TTYWRAP",
    "UDPSENDWRAP",
    "UDPWRAP",
    "SIGINTWATCHDOG",
    "WORKER",
    "WORKERCPUPROFILE",
    "WORKERCPUUSAGE",
    "WORKERHEAPPROFILE",
    "WORKERHEAPSNAPSHOT",
    "WORKERHEAPSTATISTICS",
    "WRITEWRAP",
    "ZLIB",
    "CHECKPRIMEREQUEST",
    "PBKDF2REQUEST",
    "KEYPAIRGENREQUEST",
    "KEYGENREQUEST",
    "KEYEXPORTREQUEST",
    "ARGON2REQUEST",
    "CIPHERREQUEST",
    "DERIVEBITSREQUEST",
    "HASHREQUEST",
    "RANDOMBYTESREQUEST",
    "RANDOMPRIMEREQUEST",
    "SCRYPTREQUEST",
    "SIGNREQUEST",
    "TLSWRAP",
    "VERIFYREQUEST",
];

const asyncWrapProviders = Object.create(null);
for (let index = 0; index < asyncWrapProviderNames.length; index += 1) {
    asyncWrapProviders[asyncWrapProviderNames[index]] = index;
}
Object.freeze(asyncWrapProviders);

const asyncHooks = {
    createHook,
    executionAsyncId,
    triggerAsyncId,
    executionAsyncResource,
    asyncWrapProviders,
    AsyncLocalStorage,
    AsyncResource,
};

export default asyncHooks;
