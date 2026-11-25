// Node-compatible `node:async_hooks` subset.
//
// Promise ids and INIT/BEFORE/AFTER/RESOLVE events come from QuickJS's
// `JS_SetPromiseHook`; timers, `process.nextTick`, `queueMicrotask`,
// `AsyncResource`, `AsyncLocalStorage` and EventEmitter listener scopes are
// layered on top.  `executionAsyncResource()` returns the resource that was
// reported by the matching `init` event (the promise itself for PROMISE).
// QuickJS exposes no hook after a Promise reaction job and
// never emits RESOLVE for rejected promises, so:
//   * root-level `executionAsyncId()` may still name the most recently
//     settled promise until the next callback (cleanup waiters limit, but
//     cannot eliminate, this for combinators and rejected promises);
//   * `destroy` is emitted for timers, ticks, microtasks and explicit
//     `AsyncResource.emitDestroy()`, not on promise garbage collection.
// The supported subset is deliberately narrower than Node's implementation,
// but INIT/RESOLVE and ALS propagation through real async/await, timers and
// promise jobs are functional.
(function bootstrapNodeAsyncHooks() {
"use strict";

if (typeof globalThis.__njs_register_builtin !== "function") {
    throw new Error("nanojs:node:async_hooks requires the built-in registry");
}
const njs = globalThis.njs;
if (!njs || !njs.asyncHooks || typeof njs.asyncHooks.setPromiseTracking !== "function") {
    throw new Error("nanojs:node:async_hooks requires the native async-hooks bridge");
}

const native = njs.asyncHooks;

// Capture the primitives before any wrapper replaces them.  Error reporting
// from hooks must not recurse through the async-hooks wrappers.
const originalQueueMicrotask = typeof queueMicrotask === "function" ? queueMicrotask : null;
const originalPromiseThen = Promise.prototype.then;
const originalProcessNextTick = (typeof process !== "undefined" && process &&
    typeof process.nextTick === "function") ? process.nextTick : null;
const originalTimerStart = typeof globalThis.__njs_timer_start === "function"
    ? globalThis.__njs_timer_start
    : null;
const originalTimerClear = typeof globalThis.__njs_timer_clear === "function"
    ? globalThis.__njs_timer_clear
    : null;

let trackingEnabled = false;
let wrappersInstalled = false;
let thenPatched = false;
let emitterPatched = false;
let nextAsyncId = 1;
let currentAsyncId = 0;
let resolveEpoch = 0;
const parentById = new Map();
const promiseIds = new WeakMap();
const cleanupWaiters = new Map();
const timerIds = new Map();
const enabledHooks = new Set();
const asyncContextKey = typeof Symbol === "function"
    ? Symbol("nanojs.asyncContext")
    : "__njsAsyncContext";

// Resource objects keyed by async id.  Promises are held through WeakRef so
// settling a promise does not keep it (or its reactions) alive forever.
const resourceById = new Map();
const rootResource = {};
const supportsWeakRef = typeof WeakRef === "function";
const promiseResourceFinalizer = typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry((id) => {
        const resource = resourceById.get(id);
        if (supportsWeakRef && resource instanceof WeakRef) {
            resourceById.delete(id);
        }
    })
    : null;

function reportHookError(error) {
    if (originalQueueMicrotask) {
        originalQueueMicrotask(() => {
            throw error;
        });
        return;
    }
    // QuickJS always provides queueMicrotask in practice; keep a fallback for
    // a hypothetical minimal build.
    originalPromiseThen.call(Promise.resolve(), () => {
        throw error;
    });
}

function invokeHook(name, args) {
    for (const hook of Array.from(enabledHooks)) {
        const callback = hook[name];
        if (typeof callback !== "function") continue;
        try {
            callback.apply(undefined, args);
        } catch (error) {
            reportHookError(error);
        }
    }
}

function emitInit(asyncId, type, triggerAsyncId, resource) {
    invokeHook("init", [asyncId, type, triggerAsyncId, resource]);
}

function emitBefore(asyncId) {
    if (asyncId > 0) invokeHook("before", [asyncId]);
}

function emitAfter(asyncId) {
    if (asyncId > 0) invokeHook("after", [asyncId]);
}

function emitDestroy(asyncId) {
    if (asyncId > 0) invokeHook("destroy", [asyncId]);
}

function emitPromiseResolve(asyncId) {
    if (asyncId > 0) invokeHook("promiseResolve", [asyncId]);
}

function allocateId(triggerAsyncId) {
    const id = nextAsyncId;
    nextAsyncId += 1;
    if (nextAsyncId > Number.MAX_SAFE_INTEGER) nextAsyncId = 1;
    parentById.set(id, triggerAsyncId === undefined ? currentAsyncId : triggerAsyncId);
    return id;
}

function isThenable(value) {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) {
        return false;
    }
    try {
        return typeof value.then === "function";
    } catch (_) {
        return false;
    }
}

function scheduleTurnReset(previousAsyncId, tokenAsyncId) {
    const reset = () => {
        if (currentAsyncId === tokenAsyncId) currentAsyncId = previousAsyncId;
    };
    if (originalQueueMicrotask) {
        originalQueueMicrotask(reset);
    } else {
        originalPromiseThen.call(Promise.resolve(), reset);
    }
}

// QuickJS has no hook after a Promise reaction job.  When a callback settles
// promises synchronously, its reaction jobs are already queued ahead of this
// reset; when it does not, the caller can be restored immediately.  This keeps
// root-level `executionAsyncId()` from retaining a completed callback forever
// while preserving the context of the queued reactions.
function finishAsyncTurn(previousAsyncId, epochBefore) {
    if (resolveEpoch !== epochBefore) {
        scheduleTurnReset(previousAsyncId, currentAsyncId);
    } else {
        currentAsyncId = previousAsyncId;
    }
}

function registerContextCleanup(result, previousAsyncId) {
    const resultId = promiseIds.get(result);
    if (resultId !== undefined) {
        cleanupWaiters.set(resultId, previousAsyncId);
    }
}

function ensureTracking() {
    if (!trackingEnabled) {
        native.setPromiseTracking(true);
        trackingEnabled = true;
    }
    installWrappers();
}

function installWrappers() {
    if (wrappersInstalled) return;
    wrappersInstalled = true;
    installPromiseThenPatch();
    installCombinatorPatches();
    installTimerWrappers();
    installNextTickWrapper();
    installQueueMicrotaskWrapper();
    installEmitterPatch();
}

function installCombinatorPatches() {
    for (const name of ["all", "allSettled", "race", "any"]) {
        const original = Promise[name];
        if (typeof original !== "function") continue;
        Promise[name] = function asyncHookCombinator(...args) {
            const previous = currentAsyncId;
            const result = original.apply(this, args);
            if (result !== null && (typeof result === "object" || typeof result === "function")) {
                registerContextCleanup(result, previous);
            }
            return result;
        };
    }
}

function installPromiseThenPatch() {
    if (thenPatched) return;
    thenPatched = true;
    Promise.prototype.then = function then(onFulfilled, onRejected) {
        const inherited = promiseIds.has(this) ? promiseIds.get(this) : currentAsyncId;
        const wrap = (handler) => {
            if (typeof handler !== "function") return handler;
            return function wrappedPromiseHandler(value) {
                const previous = currentAsyncId;
                const epochBefore = resolveEpoch;
                currentAsyncId = inherited;
                emitBefore(inherited);
                try {
                    return handler.call(undefined, value);
                } finally {
                    emitAfter(inherited);
                    finishAsyncTurn(previous, epochBefore);
                }
            };
        };
        return originalPromiseThen.call(this, wrap(onFulfilled), wrap(onRejected));
    };
}

function installTimerWrappers() {
    if (!originalTimerStart) return;
    const originalRefresh = globalThis.__njs_timer_refresh;
    function schedule(kind, delay, callback, existingId, refed) {
        if (typeof callback !== "function") {
            return originalTimerStart(kind, delay, callback);
        }
        ensureTracking();
        const id = allocateId(currentAsyncId);
        const trigger = parentById.get(id) || 0;
        const resource = {
            asyncId: id,
            triggerAsyncId: trigger,
            type: "Timeout",
            _timerKind: kind,
        };
        resourceById.set(id, resource);
        emitInit(id, "Timeout", trigger, resource);
        let rawId = 0;
        function asyncHookTimerCallback(...args) {
            const previous = currentAsyncId;
            const epochBefore = resolveEpoch;
            currentAsyncId = id;
            emitBefore(id);
            try {
                return callback.apply(this, args);
            } finally {
                emitAfter(id);
                if (kind !== 1) {
                    if (timerIds.get(rawId) === id) timerIds.delete(rawId);
                    resourceById.delete(id);
                    emitDestroy(id);
                }
                finishAsyncTurn(previous, epochBefore);
            }
        }
        if (existingId === undefined) {
            rawId = originalTimerStart(kind, delay, asyncHookTimerCallback);
        } else {
            rawId = existingId;
            originalRefresh(rawId, kind, delay, asyncHookTimerCallback, refed);
        }
        timerIds.set(rawId, id);
        return rawId;
    }
    globalThis.__njs_timer_start = schedule;
    globalThis.__njs_timer_refresh = function refresh(rawId, kind, delay, callback, refed, active) {
        if (active) return originalRefresh(rawId, kind, delay, callback, refed);
        schedule(kind, delay, callback, rawId, refed);
        return true;
    };
    if (originalTimerClear) {
        globalThis.__njs_timer_clear = function asyncHookTimerClear(rawId) {
            const id = timerIds.get(rawId);
            if (id !== undefined) {
                timerIds.delete(rawId);
                resourceById.delete(id);
                emitDestroy(id);
            }
            return originalTimerClear(rawId);
        };
    }
}

function installNextTickWrapper() {
    if (!originalProcessNextTick) return;
    process.nextTick = function nextTick(callback, ...args) {
        if (typeof callback !== "function") {
            return originalProcessNextTick.call(process, callback, ...args);
        }
        ensureTracking();
        const id = allocateId(currentAsyncId);
        const trigger = parentById.get(id) || 0;
        const resource = { asyncId: id, triggerAsyncId: trigger, type: "TickObject" };
        resourceById.set(id, resource);
        emitInit(id, "TickObject", trigger, resource);
        return originalProcessNextTick.call(process, function asyncHookTick() {
            const previous = currentAsyncId;
            const epochBefore = resolveEpoch;
            currentAsyncId = id;
            emitBefore(id);
            try {
                return callback(...args);
            } finally {
                emitAfter(id);
                resourceById.delete(id);
                emitDestroy(id);
                finishAsyncTurn(previous, epochBefore);
            }
        });
    };
}

function installQueueMicrotaskWrapper() {
    if (!originalQueueMicrotask) return;
    globalThis.queueMicrotask = function queueMicrotask(callback) {
        if (typeof callback !== "function") {
            return originalQueueMicrotask(callback);
        }
        ensureTracking();
        const id = allocateId(currentAsyncId);
        const trigger = parentById.get(id) || 0;
        const resource = { asyncId: id, triggerAsyncId: trigger, type: "Microtask" };
        resourceById.set(id, resource);
        emitInit(id, "Microtask", trigger, resource);
        return originalQueueMicrotask(function asyncHookMicrotask() {
            const previous = currentAsyncId;
            const epochBefore = resolveEpoch;
            currentAsyncId = id;
            emitBefore(id);
            try {
                return callback();
            } finally {
                emitAfter(id);
                resourceById.delete(id);
                emitDestroy(id);
                finishAsyncTurn(previous, epochBefore);
            }
        });
    };
}

function installEmitterPatch() {
    if (emitterPatched) return;
    emitterPatched = true;
    let EventEmitter;
    try {
        EventEmitter = globalThis.__njs_get_builtin("node:events");
    } catch (_) {
        return;
    }
    if (typeof EventEmitter !== "function" || !EventEmitter.prototype) return;
    const prototype = EventEmitter.prototype;

    const originalOn = prototype.on;
    if (typeof originalOn === "function") {
        function taggedOn(type, listener) {
            if (currentAsyncId > 0 && this &&
                (typeof this === "object" || typeof this === "function") &&
                this[asyncContextKey] === undefined) {
                try {
                    Object.defineProperty(this, asyncContextKey, {
                        value: currentAsyncId,
                        configurable: true,
                    });
                } catch (_) {
                    // Frozen or exotic emitters still work; only context
                    // propagation through emit is unavailable.
                }
            }
            return originalOn.call(this, type, listener);
        }
        prototype.on = taggedOn;
        if (typeof prototype.addListener === "function") {
            prototype.addListener = taggedOn;
        }
    }

    const originalEmit = prototype.emit;
    if (typeof originalEmit === "function") {
        prototype.emit = function emit(type, ...args) {
            const contextId = this ? this[asyncContextKey] : undefined;
            if (contextId === undefined) {
                return originalEmit.apply(this, [type, ...args]);
            }
            const previous = currentAsyncId;
            currentAsyncId = contextId;
            try {
                return originalEmit.apply(this, [type, ...args]);
            } finally {
                currentAsyncId = previous;
            }
        };
    }
}

function asyncPromiseEvent(kind, promise, parentPromise) {
    if (!trackingEnabled) return;
    let id = promiseIds.get(promise);
    if (kind === 0) {
        if (id !== undefined) return;
        let trigger = currentAsyncId;
        if (parentPromise !== undefined && parentPromise !== null) {
            const parentId = promiseIds.get(parentPromise);
            if (parentId !== undefined) trigger = parentId;
        }
        id = allocateId(trigger);
        promiseIds.set(promise, id);
        if (supportsWeakRef) {
            resourceById.set(id, new WeakRef(promise));
            if (promiseResourceFinalizer) promiseResourceFinalizer.register(promise, id);
        }
        emitInit(id, "PROMISE", trigger, promise);
        return;
    }
    if (id === undefined) return;
    if (kind === 1) {
        emitBefore(id);
        return;
    }
    if (kind === 2) {
        emitAfter(id);
        return;
    }
    if (kind === 3) {
        // QuickJS has no job hook.  Moving the current id to the fulfilled
        // promise gives the reaction jobs that are queued immediately after
        // this event the promise's AsyncLocalStorage ancestry.  A reaction
        // queue containing several settled promises can only retain the last
        // one; this is the documented QuickJS limitation.
        resolveEpoch += 1;
        currentAsyncId = id;
        emitPromiseResolve(id);
        const cleanupPrevious = cleanupWaiters.get(id);
        if (cleanupPrevious !== undefined) {
            cleanupWaiters.delete(id);
            currentAsyncId = cleanupPrevious;
        }
    }
}

globalThis.__njs_async_promise_event = asyncPromiseEvent;

function createHook(callbacks) {
    if (callbacks === null || typeof callbacks !== "object") {
        throw new TypeError("The \"callbacks\" argument must be an object");
    }
    const names = ["init", "before", "after", "destroy", "promiseResolve"];
    for (const name of names) {
        if (callbacks[name] !== undefined && typeof callbacks[name] !== "function") {
            const error = new TypeError(
                "The \"" + name + "\" callback must be a function",
            );
            error.code = "ERR_INVALID_ARG_TYPE";
            throw error;
        }
    }
    const hook = {};
    for (const name of names) hook[name] = callbacks[name];
    let enabled = false;
    return {
        enable() {
            if (!enabled) {
                enabled = true;
                enabledHooks.add(hook);
                ensureTracking();
            }
            return this;
        },
        disable() {
            if (enabled) {
                enabled = false;
                enabledHooks.delete(hook);
            }
            return this;
        },
    };
}

function executionAsyncId() {
    return currentAsyncId;
}

function triggerAsyncId() {
    return parentById.get(currentAsyncId) || 0;
}

function executionAsyncResource() {
    if (!wrappersInstalled) ensureTracking();
    const resource = resourceById.get(currentAsyncId);
    if (resource !== undefined) {
        if (supportsWeakRef && resource instanceof WeakRef) {
            return resource.deref();
        }
        return resource;
    }
    return currentAsyncId === 0 ? rootResource : undefined;
}

class AsyncLocalStorage {
    constructor(options) {
        this._stores = new Map();
        if (options && typeof options === "object" && typeof options.name === "string") {
            this.name = options.name;
        }
    }

    _lookup(id) {
        let cursor = id;
        let remaining = 10000;
        while (cursor !== undefined && remaining > 0) {
            if (this._stores.has(cursor)) {
                return { found: true, value: this._stores.get(cursor) };
            }
            if (cursor === 0) break;
            cursor = parentById.get(cursor);
            remaining -= 1;
        }
        return { found: false, value: undefined };
    }

    getStore() {
        return this._lookup(currentAsyncId).value;
    }

    run(store, callback, ...args) {
        if (typeof callback !== "function") {
            const error = new TypeError("The \"callback\" argument must be a function");
            error.code = "ERR_INVALID_ARG_TYPE";
            throw error;
        }
        ensureTracking();
        const id = allocateId(currentAsyncId);
        this._stores.set(id, store);
        resourceById.set(id, {});
        const previous = currentAsyncId;
        const epochBefore = resolveEpoch;
        currentAsyncId = id;
        let result;
        try {
            result = callback(...args);
        } catch (error) {
            currentAsyncId = previous;
            throw error;
        }
        if (isThenable(result)) {
            registerContextCleanup(result, previous);
            if (resolveEpoch === epochBefore) {
                currentAsyncId = previous;
            } else {
                // Synchronously settled awaits already queued their reaction
                // jobs; a microtask queued now runs after them.
                scheduleTurnReset(previous, currentAsyncId);
            }
        } else {
            currentAsyncId = previous;
        }
        return result;
    }

    enterWith(store) {
        ensureTracking();
        this._stores.set(currentAsyncId, store);
    }

    exit(callback, ...args) {
        if (typeof callback !== "function") {
            const error = new TypeError("The \"callback\" argument must be a function");
            error.code = "ERR_INVALID_ARG_TYPE";
            throw error;
        }
        const id = currentAsyncId;
        const had = this._stores.has(id);
        const saved = this._stores.get(id);
        if (had) this._stores.delete(id);
        try {
            return callback(...args);
        } finally {
            if (had) this._stores.set(id, saved);
        }
    }

    disable() {
        this._stores.clear();
    }

    static snapshot() {
        const id = currentAsyncId;
        return function snapshotCallback(callback, ...args) {
            if (typeof callback !== "function") {
                throw new TypeError("The \"callback\" argument must be a function");
            }
            const previous = currentAsyncId;
            const epochBefore = resolveEpoch;
            currentAsyncId = id;
            let result;
            try {
                result = callback(...args);
            } catch (error) {
                currentAsyncId = previous;
                throw error;
            }
            if (isThenable(result)) {
                registerContextCleanup(result, previous);
                if (resolveEpoch === epochBefore) {
                    currentAsyncId = previous;
                } else {
                    scheduleTurnReset(previous, currentAsyncId);
                }
            } else {
                currentAsyncId = previous;
            }
            return result;
        };
    }
}

class AsyncResource {
    constructor(type, options) {
        if (typeof type !== "string" || type.length === 0) {
            const error = new TypeError("The \"type\" argument must be a non-empty string");
            error.code = "ERR_INVALID_ARG_TYPE";
            throw error;
        }
        ensureTracking();
        this.type = type;
        this._id = allocateId(currentAsyncId);
        this._trigger = parentById.get(this._id) || 0;
        this._destroyed = false;
        resourceById.set(this._id, this);
        if (options && typeof options === "object" && options.requireManualDestroy) {
            this._requireManualDestroy = true;
        }
        emitInit(this._id, type, this._trigger, this);
    }

    asyncId() {
        return this._id;
    }

    triggerAsyncId() {
        return this._trigger;
    }

    emitDestroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        resourceById.delete(this._id);
        emitDestroy(this._id);
    }

    runInAsyncScope(callback, thisArg, ...args) {
        if (typeof callback !== "function") {
            const error = new TypeError("The \"callback\" argument must be a function");
            error.code = "ERR_INVALID_ARG_TYPE";
            throw error;
        }
        const previous = currentAsyncId;
        const epochBefore = resolveEpoch;
        currentAsyncId = this._id;
        emitBefore(this._id);
        let result;
        try {
            result = callback.apply(thisArg, args);
        } catch (error) {
            emitAfter(this._id);
            currentAsyncId = previous;
            throw error;
        }
        emitAfter(this._id);
        if (isThenable(result)) {
            registerContextCleanup(result, previous);
            if (resolveEpoch === epochBefore) {
                currentAsyncId = previous;
            } else {
                scheduleTurnReset(previous, currentAsyncId);
            }
        } else {
            currentAsyncId = previous;
        }
        return result;
    }

    bind(callback, thisArg) {
        if (typeof callback !== "function") {
            const error = new TypeError("The \"callback\" argument must be a function");
            error.code = "ERR_INVALID_ARG_TYPE";
            throw error;
        }
        const resource = this;
        function bound(...args) {
            return resource.runInAsyncScope(
                callback,
                thisArg === undefined ? this : thisArg,
                ...args,
            );
        }
        bound.asyncResource = resource;
        return bound;
    }

    static bind(callback, type, thisArg) {
        if (typeof callback !== "function") {
            const error = new TypeError("The \"callback\" argument must be a function");
            error.code = "ERR_INVALID_ARG_TYPE";
            throw error;
        }
        const resource = new AsyncResource(type || "bound");
        function bound(...args) {
            return resource.runInAsyncScope(
                callback,
                thisArg === undefined ? this : thisArg,
                ...args,
            );
        }
        bound.asyncResource = resource;
        return bound;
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

globalThis.__njs_register_builtin("node:async_hooks", asyncHooks);
})();
