// Node-compatible `node:perf_hooks` subset.
//
// `performance.now()` is a real monotonic clock: it reuses the engine's
// `__njs_perf_now()` primitive when winter-tc installed it, otherwise the Rust
// `Instant` baseline behind `process.hrtime()` (`njs.process._hrtime`).  The
// wall-clock `timeOrigin` is paired with that same monotonic clock at module
// load.  No timer or Date-based fake metrics are used.
//
// Supported:
//   * Performance, PerformanceEntry, PerformanceMark, PerformanceMeasure,
//     PerformanceResourceTiming
//   * user timing: mark/measure/clearMarks/clearMeasures/getEntries*
//   * resource timing: markResourceTiming, clearResourceTimings,
//     setResourceTimingBufferSize, onresourcetimingbufferfull
//   * PerformanceObserver/PerformanceObserverEntryList with microtask-batched,
//     startTime-sorted delivery, `buffered`, `takeRecords` and `disconnect`
//   * timerify with real elapsed durations
//   * eventLoopUtilization and performance.nodeTiming backed by the real
//     event loop
//   * createHistogram/createSlidingWindowHistogram/importHistogram over HDR
//     bucket storage, and monitorEventLoopDelay over real loop samples
//   * Node's numeric GC constants
//
// GC, HTTP, DNS, and net entries are not produced because nanojs has no
// truthful source for them.
//
// `globalThis.performance` keeps the engine/Web identity established by
// QuickJS and winter-tc; this module exposes its own Node-shaped singleton
// rather than replacing that object.  When winter-tc is enabled both clocks
// read the same underlying primitives.
(function bootstrapNodePerfHooks() {
"use strict";

const registerBuiltin = globalThis.__njs_register_builtin;
if (typeof registerBuiltin !== "function") {
    throw new Error("nanojs:node:perf_hooks requires the built-in registry");
}
const njs = globalThis.njs;
if (!njs || !njs.process) {
    throw new Error("nanojs:node:perf_hooks requires the native std-api process bridge");
}
const nativePerf = njs._perf && typeof njs._perf === "object" ? njs._perf : null;

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------

const webNow = typeof globalThis.__njs_perf_now === "function"
    ? globalThis.__njs_perf_now
    : null;
const webOrigin = typeof globalThis.__njs_perf_time_origin === "function"
    ? globalThis.__njs_perf_time_origin
    : null;

let clockNow;
let timeOrigin;
if (webNow) {
    clockNow = function performanceNow() {
        return webNow();
    };
    if (webOrigin) {
        timeOrigin = Number(webOrigin());
    } else {
        timeOrigin = Date.now() - clockNow();
    }
} else {
    const nativeHrtime = njs.process._hrtime;
    if (typeof nativeHrtime !== "function") {
        throw new Error("nanojs:node:perf_hooks requires process.hrtime");
    }
    clockNow = function hrtimeNow() {
        const value = nativeHrtime();
        return value[0] * 1000 + value[1] / 1e6;
    };
    timeOrigin = Date.now() - clockNow();
}
if (!Number.isFinite(timeOrigin)) timeOrigin = Date.now();

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function createError(Ctor, code, message) {
    const error = new Ctor(message);
    error.code = code;
    return error;
}

function illegalConstructor() {
    return createError(TypeError, "ERR_ILLEGAL_CONSTRUCTOR", "Illegal constructor");
}

function invalidThis(name) {
    return createError(TypeError, "ERR_INVALID_THIS", "Value of \"this\" must be of type " + name);
}

function missingArgument(name) {
    return createError(TypeError, "ERR_MISSING_ARGS", 'The "' + name + '" argument must be specified');
}

function invalidArgumentType(name, expected, received) {
    return createError(
        TypeError,
        "ERR_INVALID_ARG_TYPE",
        'The "' + name + '" argument must be ' + expected + ". Received " + received,
    );
}

function invalidArgumentValue(name, value) {
    return createError(
        TypeError,
        "ERR_INVALID_ARG_VALUE",
        'The argument \'' + name + '\' ' + value + " is invalid",
    );
}

function outOfRange(name, range, value) {
    return createError(
        RangeError,
        "ERR_OUT_OF_RANGE",
        'The value of "' + name + '" is out of range. It must be ' + range + ". Received " + String(value),
    );
}

function invalidTimestamp(value) {
    return createError(
        TypeError,
        "ERR_PERFORMANCE_INVALID_TIMESTAMP",
        String(value) + " is not a valid timestamp",
    );
}

function missingMark(name) {
    const error = new SyntaxError('The "' + name + '" performance mark has not been set');
    error.code = "ERR_INVALID_ARG_VALUE";
    return error;
}

function invalidMeasureOptions(message) {
    return createError(TypeError, "ERR_PERFORMANCE_MEASURE_INVALID_OPTIONS", message);
}

function validateObject(value, name) {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) {
        throw invalidArgumentType(name, "of type object", value === null ? "null" : typeof value);
    }
}

function validateBoolean(value, name) {
    if (typeof value !== "boolean") {
        throw invalidArgumentType(name, "of type boolean", typeof value);
    }
}

function validateNumber(value, name) {
    if (typeof value !== "number") {
        throw invalidArgumentType(name, "of type number", typeof value);
    }
}

function validateInteger(value, name, min = 1, max = Number.MAX_SAFE_INTEGER) {
    if (typeof value !== "number") {
        throw invalidArgumentType(name, "of type number", typeof value);
    }
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
        throw outOfRange(name, "an integer", value);
    }
    if (value < min || value > max) {
        throw outOfRange(name, ">= " + min + " && <= " + max, value);
    }
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

const entryState = new WeakMap();
const resourceState = new WeakMap();
const ENTRY_TOKEN = Symbol("nanojs.perf_hooks.entry");
const PERFORMANCE_TOKEN = Symbol("nanojs.perf_hooks.performance");
const OBSERVER_LIST_TOKEN = Symbol("nanojs.perf_hooks.observer-list");
const RESOURCE_TOKEN = Symbol("nanojs.perf_hooks.resource");
let nextSequence = 1;

function setEntry(entry, fields) {
    entryState.set(entry, {
        name: fields.name,
        entryType: fields.entryType,
        startTime: fields.startTime,
        duration: fields.duration,
        detail: fields.detail,
        sequence: nextSequence,
    });
    nextSequence += 1;
}

function compareEntries(left, right) {
    const leftState = entryState.get(left);
    const rightState = entryState.get(right);
    if (leftState.startTime < rightState.startTime) return -1;
    if (leftState.startTime > rightState.startTime) return 1;
    return leftState.sequence - rightState.sequence;
}

function sortedEntries(entries) {
    return entries.slice().sort(compareEntries);
}

function defineEntryGetter(prototype, name) {
    Object.defineProperty(prototype, name, {
        enumerable: true,
        configurable: true,
        get() {
            return entryState.get(this)[name];
        },
    });
}

class PerformanceEntry {
    constructor(token = null) {
        if (token !== ENTRY_TOKEN) throw illegalConstructor();
    }

    toJSON() {
        const state = entryState.get(this);
        return {
            name: state.name,
            entryType: state.entryType,
            startTime: state.startTime,
            duration: state.duration,
        };
    }
}
defineEntryGetter(PerformanceEntry.prototype, "name");
defineEntryGetter(PerformanceEntry.prototype, "entryType");
defineEntryGetter(PerformanceEntry.prototype, "startTime");
defineEntryGetter(PerformanceEntry.prototype, "duration");

class PerformanceMark extends PerformanceEntry {
    constructor(name, options) {
        super(ENTRY_TOKEN);
        if (arguments.length === 0) throw missingArgument("name");
        if (options === undefined) {
            options = {};
        } else if (options === null || typeof options !== "object") {
            throw invalidArgumentType("options", "an object", typeof options);
        }
        let startTime = options.startTime === undefined
            ? clockNow()
            : Number(options.startTime);
        if (startTime < 0) throw invalidTimestamp(startTime);
        setEntry(this, {
            name: String(name),
            entryType: "mark",
            startTime,
            duration: 0,
            detail: options.detail === undefined ? null : options.detail,
        });
    }

    toJSON() {
        return {
            ...PerformanceEntry.prototype.toJSON.call(this),
            detail: entryState.get(this).detail,
        };
    }
}
defineEntryGetter(PerformanceMark.prototype, "detail");

class PerformanceMeasure extends PerformanceEntry {
    constructor() {
        throw illegalConstructor();
    }

    toJSON() {
        return {
            ...PerformanceEntry.prototype.toJSON.call(this),
            detail: entryState.get(this).detail,
        };
    }
}
defineEntryGetter(PerformanceMeasure.prototype, "detail");

// Function entries produced by timerify are observable but are not part of the
// user-timing buffer, matching Node.  The class stays private because Node
// exposes no constructor for it.
class PerformanceFunctionEntry extends PerformanceEntry {
    constructor() {
        throw illegalConstructor();
    }

    toJSON() {
        return {
            ...PerformanceEntry.prototype.toJSON.call(this),
            detail: entryState.get(this).detail,
        };
    }
}
defineEntryGetter(PerformanceFunctionEntry.prototype, "detail");

function createEntry(prototype, fields) {
    const entry = Object.create(prototype);
    setEntry(entry, fields);
    return entry;
}

// ---------------------------------------------------------------------------
// Resource timing
// ---------------------------------------------------------------------------

class PerformanceResourceTiming extends PerformanceEntry {
    constructor(token = null) {
        if (token !== RESOURCE_TOKEN) throw illegalConstructor();
        super(ENTRY_TOKEN);
    }

    toJSON() {
        const state = resourceState.get(this);
        if (state === undefined) throw invalidThis("PerformanceResourceTiming");
        return {
            name: state.name,
            entryType: "resource",
            startTime: state.startTime,
            duration: state.duration,
            initiatorType: state.initiatorType,
            nextHopProtocol: state.nextHopProtocol,
            workerStart: state.workerStart,
            redirectStart: state.redirectStart,
            redirectEnd: state.redirectEnd,
            fetchStart: state.fetchStart,
            domainLookupStart: state.domainLookupStart,
            domainLookupEnd: state.domainLookupEnd,
            connectStart: state.connectStart,
            connectEnd: state.connectEnd,
            secureConnectionStart: state.secureConnectionStart,
            requestStart: state.requestStart,
            finalResponseHeadersStart: state.finalResponseHeadersStart,
            firstInterimResponseStart: state.firstInterimResponseStart,
            responseStart: state.responseStart,
            responseEnd: state.responseEnd,
            transferSize: state.transferSize,
            encodedBodySize: state.encodedBodySize,
            decodedBodySize: state.decodedBodySize,
            deliveryType: state.deliveryType,
            responseStatus: state.responseStatus,
            renderBlockingStatus: state.renderBlockingStatus,
            contentType: state.contentType,
            contentEncoding: state.contentEncoding,
        };
    }
}
Object.defineProperty(PerformanceResourceTiming.prototype, "toJSON", {
    ...Object.getOwnPropertyDescriptor(PerformanceResourceTiming.prototype, "toJSON"),
    enumerable: true,
});

// Node redefines these on the resource prototype (they read resource-specific
// timing fields rather than the common entry fields). Unlike the entry base
// class, Node's resource accessors are non-enumerable class getters.
for (const name of ["name", "startTime", "duration"]) {
    defineEntryGetter(PerformanceResourceTiming.prototype, name);
    const descriptor = Object.getOwnPropertyDescriptor(
        PerformanceResourceTiming.prototype,
        name,
    );
    Object.defineProperty(PerformanceResourceTiming.prototype, name, {
        ...descriptor,
        enumerable: false,
    });
}

function defineResourceGetter(name) {
    Object.defineProperty(PerformanceResourceTiming.prototype, name, {
        enumerable: true,
        configurable: true,
        get() {
            const state = resourceState.get(this);
            if (state === undefined) throw invalidThis("PerformanceResourceTiming");
            return state[name];
        },
    });
}
for (const name of [
    "initiatorType",
    "nextHopProtocol",
    "workerStart",
    "redirectStart",
    "redirectEnd",
    "fetchStart",
    "domainLookupStart",
    "domainLookupEnd",
    "connectStart",
    "connectEnd",
    "secureConnectionStart",
    "requestStart",
    "finalResponseHeadersStart",
    "firstInterimResponseStart",
    "responseStart",
    "responseEnd",
    "transferSize",
    "encodedBodySize",
    "decodedBodySize",
    "deliveryType",
    "responseStatus",
    "renderBlockingStatus",
    "contentType",
    "contentEncoding",
]) {
    defineResourceGetter(name);
}

function createResourceEntry(fields) {
    const entry = Object.create(PerformanceResourceTiming.prototype);
    setEntry(entry, {
        name: fields.name,
        entryType: "resource",
        startTime: fields.startTime,
        duration: fields.duration,
        detail: null,
    });
    resourceState.set(entry, fields);
    return entry;
}

// ---------------------------------------------------------------------------
// User timing state
// ---------------------------------------------------------------------------

const entryBuffer = [];
const resourceEntryBuffer = [];
let resourceTimingBufferSizeLimit = 250;
let resourceTimingSecondaryBuffer = [];
let resourceTimingBufferFullPending = false;

function findMark(name) {
    for (let index = entryBuffer.length - 1; index >= 0; index -= 1) {
        const entry = entryBuffer[index];
        if (entryState.get(entry).entryType !== "mark") continue;
        if (entryState.get(entry).name === name) return entry;
    }
    return null;
}

function resolveTime(value, label) {
    if (typeof value === "number") return value;
    if (typeof value === "string") {
        const mark = findMark(value);
        if (!mark) throw missingMark(value);
        return entryState.get(mark).startTime;
    }
    throw invalidArgumentType(label, "a string or number", typeof value);
}

function defer(callback) {
    if (typeof setImmediate === "function") {
        setImmediate(callback);
    } else {
        queueMicrotask(callback);
    }
}

function dispatchResourceTimingBufferFull() {
    if (typeof performance.dispatchEvent !== "function") return;
    performance.dispatchEvent(new EventBase("resourcetimingbufferfull"));
}

function flushResourceTimingSecondaryBuffer() {
    while (resourceTimingSecondaryBuffer.length > 0) {
        const before = resourceTimingSecondaryBuffer.length;
        dispatchResourceTimingBufferFull();
        const numbersToPreserve = Math.max(
            Math.min(
                resourceTimingBufferSizeLimit - resourceEntryBuffer.length,
                resourceTimingSecondaryBuffer.length,
            ),
            0,
        );
        const after = resourceTimingSecondaryBuffer.length - numbersToPreserve;
        for (let index = 0; index < numbersToPreserve; index += 1) {
            resourceEntryBuffer.push(resourceTimingSecondaryBuffer[index]);
        }
        if (numbersToPreserve > 0) {
            resourceTimingSecondaryBuffer.splice(0, numbersToPreserve);
        }
        if (before <= after || numbersToPreserve === 0) {
            resourceTimingSecondaryBuffer = [];
            break;
        }
    }
    resourceTimingBufferFullPending = false;
}

function bufferResourceTiming(entry) {
    if (
        resourceEntryBuffer.length < resourceTimingBufferSizeLimit &&
        !resourceTimingBufferFullPending
    ) {
        resourceEntryBuffer.push(entry);
        return;
    }
    if (!resourceTimingBufferFullPending) {
        resourceTimingBufferFullPending = true;
        defer(flushResourceTimingSecondaryBuffer);
    }
    resourceTimingSecondaryBuffer.push(entry);
}

function numberOr(value, fallback) {
    const converted = Number(value);
    return Number.isFinite(converted) ? converted : fallback;
}

function markResourceTiming(
    timingInfo,
    requestedUrl,
    initiatorType,
    global,
    cacheMode,
    bodyInfo,
    responseStatus,
    deliveryType = "",
) {
    if (cacheMode !== undefined && cacheMode !== "" && cacheMode !== "local") {
        const error = new Error("cache must be an empty string or 'local'");
        error.code = "ERR_INTERNAL_ASSERTION";
        throw error;
    }
    if (timingInfo === null || typeof timingInfo !== "object") {
        throw invalidArgumentType("timingInfo", "an object", typeof timingInfo);
    }
    cacheMode = cacheMode === undefined ? "" : cacheMode;

    const startTime = numberOr(timingInfo.startTime, 0);
    const endTime = numberOr(timingInfo.endTime, startTime);
    const connection = timingInfo.finalConnectionTimingInfo || null;
    const encodedBodySize = numberOr(timingInfo.encodedBodySize, 0);
    const decodedBodySize = numberOr(timingInfo.decodedBodySize, 0);
    const finalNetworkResponseStartTime = numberOr(
        timingInfo.finalNetworkResponseStartTime,
        0,
    );
    const firstInterimNetworkResponseStartTime = timingInfo.firstInterimNetworkResponseStartTime === undefined
        ? 0
        : numberOr(timingInfo.firstInterimNetworkResponseStartTime, 0);

    let transferSize;
    if (cacheMode === "local") {
        transferSize = 0;
    } else if (cacheMode === "validated") {
        transferSize = 300;
    } else {
        transferSize = encodedBodySize + 300;
    }

    const resource = createResourceEntry({
        name: requestedUrl,
        startTime,
        duration: endTime - startTime,
        initiatorType,
        nextHopProtocol: connection === null ? undefined : connection.ALPNNegotiatedProtocol,
        workerStart: numberOr(timingInfo.finalServiceWorkerStartTime, 0),
        redirectStart: numberOr(timingInfo.redirectStartTime, 0),
        redirectEnd: numberOr(timingInfo.redirectEndTime, 0),
        fetchStart: numberOr(timingInfo.postRedirectStartTime, 0),
        domainLookupStart: connection === null
            ? undefined
            : numberOr(connection.domainLookupStartTime, 0),
        domainLookupEnd: connection === null
            ? undefined
            : numberOr(connection.domainLookupEndTime, 0),
        connectStart: connection === null
            ? undefined
            : numberOr(connection.connectionStartTime, 0),
        connectEnd: connection === null
            ? undefined
            : numberOr(connection.connectionEndTime, 0),
        secureConnectionStart: connection === null
            ? undefined
            : numberOr(connection.secureConnectionStartTime, 0),
        requestStart: numberOr(timingInfo.finalNetworkRequestStartTime, 0),
        finalResponseHeadersStart: finalNetworkResponseStartTime,
        firstInterimResponseStart: firstInterimNetworkResponseStartTime,
        responseStart: firstInterimNetworkResponseStartTime || finalNetworkResponseStartTime,
        responseEnd: endTime,
        transferSize,
        encodedBodySize,
        decodedBodySize,
        deliveryType,
        responseStatus,
        renderBlockingStatus: timingInfo.renderBlocking === true ? "blocking" : "non-blocking",
        contentType: bodyInfo && bodyInfo.contentType !== undefined ? bodyInfo.contentType : "",
        contentEncoding: bodyInfo && bodyInfo.contentEncoding !== undefined
            ? bodyInfo.contentEncoding
            : "",
    });
    notifyObservers(resource);
    bufferResourceTiming(resource);
    return resource;
}

// ---------------------------------------------------------------------------
// Event targets (WinterTC may not be enabled in node-only builds)
// ---------------------------------------------------------------------------

const fallbackListeners = new WeakMap();

class FallbackEvent {
    constructor(type) {
        this.type = String(type);
        this.target = null;
        this.currentTarget = null;
        this.defaultPrevented = false;
        this._stop = false;
        this._stopImmediate = false;
    }

    get isTrusted() {
        return false;
    }

    preventDefault() {
        this.defaultPrevented = true;
    }

    stopPropagation() {
        this._stop = true;
    }

    stopImmediatePropagation() {
        this._stop = true;
        this._stopImmediate = true;
    }

    composedPath() {
        return this.target ? [this.target] : [];
    }
}

class FallbackEventTarget {
    constructor() {
        fallbackListeners.set(this, new Map());
    }

    addEventListener(type, callback, options) {
        if (callback === null || callback === undefined) return;
        const name = String(type);
        const capture = typeof options === "boolean"
            ? options
            : Boolean(options && options.capture);
        const once = Boolean(options && typeof options === "object" && options.once);
        const list = fallbackListeners.get(this);
        if (!list) throw invalidThis("EventTarget");
        const records = list.get(name) || [];
        if (records.some((record) => record.callback === callback && record.capture === capture)) {
            return;
        }
        records.push({ callback, capture, once });
        list.set(name, records);
    }

    removeEventListener(type, callback, options) {
        const name = String(type);
        const capture = typeof options === "boolean"
            ? options
            : Boolean(options && options.capture);
        const list = fallbackListeners.get(this);
        if (!list) return;
        const records = list.get(name);
        if (!records) return;
        const index = records.findIndex(
            (record) => record.callback === callback && record.capture === capture,
        );
        if (index >= 0) records.splice(index, 1);
        if (records.length === 0) list.delete(name);
    }

    dispatchEvent(event) {
        const list = fallbackListeners.get(this);
        if (!list) throw invalidThis("EventTarget");
        event.target = this;
        event.currentTarget = this;
        const records = (list.get(event.type) || []).slice();
        for (const record of records) {
            if (record.once) this.removeEventListener(event.type, record.callback, record.capture);
            if (typeof record.callback === "function") {
                record.callback.call(this, event);
            } else if (record.callback && typeof record.callback.handleEvent === "function") {
                record.callback.handleEvent(event);
            }
            if (event._stopImmediate) break;
        }
        event.currentTarget = null;
        return !event.defaultPrevented;
    }
}

const EventTargetBase = typeof globalThis.EventTarget === "function"
    ? globalThis.EventTarget
    : FallbackEventTarget;
const EventBase = typeof globalThis.Event === "function"
    ? globalThis.Event
    : FallbackEvent;

// ---------------------------------------------------------------------------
// Performance
// ---------------------------------------------------------------------------

class Performance extends EventTargetBase {
    constructor(token = null) {
        super();
        if (token !== PERFORMANCE_TOKEN) throw illegalConstructor();
    }

    now() {
        return clockNow();
    }

    mark(name, options) {
        if (arguments.length === 0) throw missingArgument("name");
        const mark = new PerformanceMark(name, options);
        entryBuffer.push(mark);
        notifyObservers(mark);
        return mark;
    }

    measure(name, startOrOptions, endMark) {
        if (arguments.length === 0) throw missingArgument("name");
        const entryName = String(name);
        let startTime;
        let duration;
        let detail = null;

        if (
            startOrOptions !== undefined &&
            startOrOptions !== null &&
            typeof startOrOptions === "object"
        ) {
            const options = startOrOptions;
            if (endMark !== undefined) {
                throw invalidMeasureOptions("endMark must not be specified");
            }
            detail = options.detail === undefined ? null : options.detail;
            const hasStart = options.start !== undefined;
            const hasEnd = options.end !== undefined;
            const hasDuration = options.duration !== undefined;
            if (hasDuration) {
                if (hasEnd) throw invalidMeasureOptions("endMark must not be specified");
                startTime = hasStart ? resolveTime(options.start, "options.start") : 0;
                duration = Number(options.duration);
            } else {
                startTime = hasStart ? resolveTime(options.start, "options.start") : 0;
                const endTime = hasEnd ? resolveTime(options.end, "options.end") : clockNow();
                duration = endTime - startTime;
            }
        } else if (startOrOptions === undefined || startOrOptions === null) {
            startTime = 0;
            duration = clockNow() - startTime;
        } else {
            startTime = resolveTime(startOrOptions, "startMark");
            const endTime = endMark === undefined ? clockNow() : resolveTime(endMark, "endMark");
            duration = endTime - startTime;
        }

        const measure = createEntry(PerformanceMeasure.prototype, {
            name: entryName,
            entryType: "measure",
            startTime,
            duration,
            detail,
        });
        entryBuffer.push(measure);
        notifyObservers(measure);
        return measure;
    }

    getEntries() {
        return sortedEntries(entryBuffer.concat(resourceEntryBuffer));
    }

    getEntriesByType(type) {
        const wanted = String(type);
        return sortedEntries(
            entryBuffer.concat(resourceEntryBuffer).filter(
                (entry) => entryState.get(entry).entryType === wanted,
            ),
        );
    }

    getEntriesByName(name, type) {
        const wantedName = String(name);
        const wantedType = type === undefined ? null : String(type);
        return sortedEntries(
            entryBuffer.concat(resourceEntryBuffer).filter((entry) => {
                const state = entryState.get(entry);
                return state.name === wantedName &&
                    (wantedType === null || state.entryType === wantedType);
            }),
        );
    }

    clearMarks(name) {
        const wantedName = name === undefined ? null : String(name);
        for (let index = entryBuffer.length - 1; index >= 0; index -= 1) {
            const state = entryState.get(entryBuffer[index]);
            if (state.entryType !== "mark") continue;
            if (wantedName === null || state.name === wantedName) {
                entryBuffer.splice(index, 1);
            }
        }
    }

    clearMeasures(name) {
        const wantedName = name === undefined ? null : String(name);
        for (let index = entryBuffer.length - 1; index >= 0; index -= 1) {
            const state = entryState.get(entryBuffer[index]);
            if (state.entryType !== "measure") continue;
            if (wantedName === null || state.name === wantedName) {
                entryBuffer.splice(index, 1);
            }
        }
    }

    clearResourceTimings(name) {
        const wantedName = name === undefined ? null : String(name);
        for (let index = resourceEntryBuffer.length - 1; index >= 0; index -= 1) {
            if (wantedName === null || entryState.get(resourceEntryBuffer[index]).name === wantedName) {
                resourceEntryBuffer.splice(index, 1);
            }
        }
    }

    setResourceTimingBufferSize(maxSize) {
        if (arguments.length === 0) throw missingArgument("maxSize");
        resourceTimingBufferSizeLimit = Number(maxSize) >>> 0;
    }

    toJSON() {
        return {
            nodeTiming,
            timeOrigin,
            eventLoopUtilization: eventLoopUtilization(),
        };
    }
}

for (const name of ["clearResourceTimings", "setResourceTimingBufferSize"]) {
    const descriptor = Object.getOwnPropertyDescriptor(Performance.prototype, name);
    Object.defineProperty(Performance.prototype, name, {
        ...descriptor,
        enumerable: true,
    });
}

Object.defineProperty(Performance.prototype, "timeOrigin", {
    enumerable: true,
    configurable: true,
    get() {
        return timeOrigin;
    },
});

// ---------------------------------------------------------------------------
// Node-specific event-loop views
// ---------------------------------------------------------------------------

function getLoopStats() {
    if (nativePerf && typeof nativePerf.loopStats === "function") {
        const stats = nativePerf.loopStats();
        if (stats && typeof stats === "object") return stats;
    }
    return defaultLoopStats;
}

const defaultLoopStats = {
    started: false,
    exited: false,
    elapsed: 0,
    idle: 0,
    exitOffset: -1,
    loopCount: 0,
    events: 0,
    eventsWaiting: 0,
};

function eventLoopUtilization(util1, util2) {
    const stats = getLoopStats();
    if (!stats.started) {
        return { idle: 0, active: 0, utilization: 0 };
    }
    const idle = stats.idle;
    const elapsed = stats.elapsed;
    const active = elapsed > idle ? elapsed - idle : 0;

    if (util2) {
        const idleDelta = util1.idle - util2.idle;
        const activeDelta = util1.active - util2.active;
        return {
            idle: idleDelta,
            active: activeDelta,
            utilization: activeDelta / (idleDelta + activeDelta),
        };
    }
    if (util1 === undefined) {
        return {
            idle,
            active,
            utilization: active / (idle + active),
        };
    }
    const idleDelta = idle - util1.idle;
    const activeDelta = active - util1.active;
    return {
        idle: idleDelta,
        active: activeDelta,
        utilization: activeDelta / (idleDelta + activeDelta),
    };
}

const bootstrapComplete = clockNow();
const nodeTimingPrototype = Object.create(PerformanceEntry.prototype);
nodeTimingPrototype.toJSON = function toJSON() {
    return {
        name: "node",
        entryType: "node",
        startTime: 0,
        duration: clockNow(),
        nodeStart: 0,
        v8Start: 0,
        bootstrapComplete,
        environment: 0,
        loopStart: nodeTiming.loopStart,
        loopExit: nodeTiming.loopExit,
        idleTime: nodeTiming.idleTime,
    };
};

const nodeTiming = Object.create(nodeTimingPrototype);
Object.defineProperties(nodeTiming, {
    name: {
        enumerable: true,
        configurable: true,
        value: "node",
    },
    entryType: {
        enumerable: true,
        configurable: true,
        value: "node",
    },
    startTime: {
        enumerable: true,
        configurable: true,
        value: 0,
    },
    duration: {
        enumerable: true,
        configurable: true,
        get() {
            return clockNow();
        },
    },
    nodeStart: {
        enumerable: true,
        configurable: true,
        get() {
            return 0;
        },
    },
    v8Start: {
        enumerable: true,
        configurable: true,
        get() {
            return 0;
        },
    },
    environment: {
        enumerable: true,
        configurable: true,
        get() {
            return 0;
        },
    },
    loopStart: {
        enumerable: true,
        configurable: true,
        get() {
            const stats = getLoopStats();
            return stats.started ? clockNow() - stats.elapsed : -1;
        },
    },
    loopExit: {
        enumerable: true,
        configurable: true,
        get() {
            const stats = getLoopStats();
            if (!stats.exited) return -1;
            return clockNow() - stats.elapsed + stats.exitOffset;
        },
    },
    bootstrapComplete: {
        enumerable: true,
        configurable: true,
        get() {
            return bootstrapComplete;
        },
    },
    idleTime: {
        enumerable: true,
        configurable: true,
        get() {
            return getLoopStats().idle;
        },
    },
    uvMetricsInfo: {
        enumerable: true,
        configurable: true,
        get() {
            const stats = getLoopStats();
            return {
                loopCount: stats.started ? stats.loopCount : 0,
                events: stats.started ? stats.events : 0,
                eventsWaiting: stats.started ? stats.eventsWaiting : 0,
            };
        },
    },
});

// ---------------------------------------------------------------------------
// Histograms
// ---------------------------------------------------------------------------

const HISTOGRAM_TOKEN = Symbol("nanojs.perf_hooks.histogram");
const SLIDING_TOKEN = Symbol("nanojs.perf_hooks.sliding-histogram");
const ELD_TOKEN = Symbol("nanojs.perf_hooks.eld-histogram");
const histogramState = new WeakMap();
const eldState = new WeakMap();

const INT64_MAX = 2 ** 63;
const MAX_SAFE_INT64 = BigInt(Number.MAX_SAFE_INTEGER);

function bitLength(value) {
    if (value < 0x100000000) {
        return 32 - Math.clz32(value);
    }
    let bits = Math.floor(Math.log2(value)) + 1;
    if (2 ** bits <= value) bits += 1;
    else if (2 ** (bits - 1) > value) bits -= 1;
    return bits;
}

function histogramConfig(lowest, highest, figures) {
    const largestValueWithSingleUnitResolution = 2 * Math.pow(10, figures);
    const subBucketCountMagnitude = Math.ceil(
        Math.log2(largestValueWithSingleUnitResolution),
    );
    const subBucketHalfCountMagnitude = Math.max(subBucketCountMagnitude, 1) - 1;
    const unitMagnitude = Math.floor(Math.log2(lowest));
    const subBucketCount = 2 ** (subBucketHalfCountMagnitude + 1);
    const subBucketHalfCount = subBucketCount / 2;
    const subBucketMask = (subBucketCount - 1) * 2 ** unitMagnitude;

    let smallestUntrackable = subBucketCount * 2 ** unitMagnitude;
    let bucketsNeeded = 1;
    while (smallestUntrackable <= highest) {
        smallestUntrackable *= 2;
        bucketsNeeded += 1;
        if (!Number.isFinite(smallestUntrackable)) break;
    }
    const countsLen = (bucketsNeeded + 1) * subBucketHalfCount;

    return {
        lowest,
        highest,
        figures,
        subBucketCountMagnitude,
        subBucketHalfCountMagnitude,
        unitMagnitude,
        subBucketCount,
        subBucketHalfCount,
        subBucketMask,
        countsLen,
    };
}

function bucketIndexFor(config, value) {
    // `subBucketMask` is a contiguous low-bit mask, so the larger of the two
    // has the same bit length as C's `value | mask` without 32-bit coercion.
    const combined = value > config.subBucketMask ? value : config.subBucketMask;
    return bitLength(combined) -
        config.unitMagnitude -
        (config.subBucketHalfCountMagnitude + 1);
}

function subBucketIndexFor(config, value, bucketIndex) {
    return Math.floor(value / 2 ** (bucketIndex + config.unitMagnitude));
}

function countsIndexFor(config, value) {
    const bucketIndex = bucketIndexFor(config, value);
    const subBucketIndex = subBucketIndexFor(config, value, bucketIndex);
    return (bucketIndex + 1) * config.subBucketHalfCount +
        (subBucketIndex - config.subBucketHalfCount);
}

function valueAtIndex(config, index) {
    let bucketIndex = Math.floor(index / config.subBucketHalfCount) - 1;
    let subBucketIndex = (index % config.subBucketHalfCount) + config.subBucketHalfCount;
    if (bucketIndex < 0) {
        subBucketIndex -= config.subBucketHalfCount;
        bucketIndex = 0;
    }
    return subBucketIndex * 2 ** (bucketIndex + config.unitMagnitude);
}

function lowestEquivalentValue(config, value) {
    const bucketIndex = bucketIndexFor(config, value);
    const subBucketIndex = subBucketIndexFor(config, value, bucketIndex);
    return subBucketIndex * 2 ** (bucketIndex + config.unitMagnitude);
}

function sizeOfEquivalentValueRange(config, value) {
    const bucketIndex = bucketIndexFor(config, value);
    const subBucketIndex = subBucketIndexFor(config, value, bucketIndex);
    const adjustedBucket = subBucketIndex >= config.subBucketCount
        ? bucketIndex + 1
        : bucketIndex;
    return 2 ** (config.unitMagnitude + adjustedBucket);
}

function highestEquivalentValue(config, value) {
    return lowestEquivalentValue(config, value) +
        sizeOfEquivalentValueRange(config, value) - 1;
}

function medianEquivalentValue(config, value) {
    return lowestEquivalentValue(config, value) +
        Math.floor(sizeOfEquivalentValueRange(config, value) / 2);
}

function emptyHistogramState(config) {
    return {
        config,
        counts: new Array(config.countsLen).fill(0),
        totalCount: 0,
        minValue: null,
        maxValue: 0,
        exceeds: 0,
        lastDelta: clockNow(),
        ewmaMean: null,
        ewmaSecond: null,
        ewmaError: null,
    };
}

function recordInteger(state, value, count = 1) {
    if (typeof value === "bigint") {
        if (value < 1n) return false;
        if (value > MAX_SAFE_INT64) {
            state.exceeds += count;
            return false;
        }
        value = Number(value);
    }
    if (!Number.isInteger(value) || value < 1) return false;
    if (value > state.config.highest) {
        state.exceeds += count;
        return false;
    }
    const index = countsIndexFor(state.config, value);
    if (index < 0 || index >= state.counts.length) {
        state.exceeds += count;
        return false;
    }
    state.counts[index] += count;
    state.totalCount += count;
    if (state.maxValue < value) state.maxValue = value;
    if (state.minValue === null || value < state.minValue) state.minValue = value;
    return true;
}

function updateEwma(state, value) {
    const halfLife = state.halfLife || 0;
    if (halfLife <= 0) return;
    const threshold = state.threshold || 0;
    if (state.ewmaMean === null) {
        state.ewmaMean = value;
        state.ewmaSecond = value * value;
        state.ewmaError = threshold > 0 && value > threshold ? 1 : 0;
        return;
    }
    const alpha = 1 - Math.pow(0.5, 1 / halfLife);
    state.ewmaMean = alpha * value + (1 - alpha) * state.ewmaMean;
    state.ewmaSecond = alpha * value * value + (1 - alpha) * state.ewmaSecond;
    if (threshold > 0) {
        const error = value > threshold ? 1 : 0;
        state.ewmaError = alpha * error + (1 - alpha) * state.ewmaError;
    }
}

function recordValue(state, value, count = 1) {
    const recorded = recordInteger(state, value, count);
    if (recorded) {
        const numeric = typeof value === "bigint" ? Number(value) : value;
        for (let index = 0; index < count; index += 1) updateEwma(state, numeric);
    }
    return recorded;
}

function recomputeCounters(state) {
    let total = 0;
    let minValue = null;
    let maxValue = 0;
    for (let index = 0; index < state.counts.length; index += 1) {
        const count = state.counts[index];
        if (count <= 0) continue;
        total += count;
        const value = valueAtIndex(state.config, index);
        if (minValue === null || value < minValue) minValue = value;
        if (value > maxValue) maxValue = value;
    }
    state.totalCount = total;
    state.minValue = minValue;
    state.maxValue = maxValue;
}

function histogramMeanValues(state) {
    let count = 0;
    let sum = 0;
    let sum2 = 0;
    let sum3 = 0;
    let sum4 = 0;
    for (let index = 0; index < state.counts.length; index += 1) {
        const bucketCount = state.counts[index];
        if (bucketCount === 0) continue;
        const value = medianEquivalentValue(state.config, valueAtIndex(state.config, index));
        count += bucketCount;
        sum += value * bucketCount;
        sum2 += value * value * bucketCount;
        sum3 += value * value * value * bucketCount;
        sum4 += value * value * value * value * bucketCount;
    }
    return { count, sum, sum2, sum3, sum4 };
}

function histogramPercentile(state, percentile) {
    if (state.totalCount === 0) return 0;
    let target = Math.trunc((percentile / 100) * state.totalCount + 0.5);
    if (!(target >= 1)) target = 1;
    if (target >= state.totalCount) target = state.totalCount;
    let cumulative = 0;
    for (let index = 0; index < state.counts.length; index += 1) {
        cumulative += state.counts[index];
        if (cumulative >= target) {
            return lowestEquivalentValue(state.config, valueAtIndex(state.config, index));
        }
    }
    return 0;
}

function nextNonEmpty(counts, start) {
    for (let index = start; index < counts.length; index += 1) {
        if (counts[index] !== 0) return index;
    }
    return -1;
}

function percentileIncrement(percentile) {
    const temp = Math.floor(Math.log2(100 / (100 - percentile))) + 1;
    return 100 / 2 ** temp;
}

function histogramPercentiles(state) {
    const config = state.config;
    const counts = state.counts;
    const total = state.totalCount;
    const map = new Map();
    if (total === 0) {
        map.set(100, 0);
        return map;
    }

    let index = -1;
    let cumulative = 0;
    let percentile = 0;
    let currentValue = 0;
    let seenLast = false;

    while (true) {
        if (cumulative >= total) {
            if (seenLast) break;
            seenLast = true;
            map.set(100, lowestEquivalentValue(config, currentValue));
            break;
        }
        if (index === -1) {
            index = nextNonEmpty(counts, 0);
            if (index < 0) {
                map.set(100, 0);
                break;
            }
            cumulative += counts[index];
            currentValue = valueAtIndex(config, index);
        }

        let emitted = false;
        do {
            const currentPercentile = (100 * cumulative) / total;
            if (counts[index] !== 0 && percentile <= currentPercentile) {
                map.set(percentile, lowestEquivalentValue(config, valueAtIndex(config, index)));
                percentile += percentileIncrement(percentile);
                emitted = true;
                break;
            }
            index = nextNonEmpty(counts, index + 1);
            if (index < 0) break;
            cumulative += counts[index];
            currentValue = valueAtIndex(config, index);
        } while (true);

        if (!emitted) break;
    }
    return map;
}

function histogramCdf(state, value) {
    if (state.totalCount === 0) return 0;
    if (value < 1) return 0;
    const index = countsIndexFor(state.config, value);
    if (index < 0) return 0;
    let cumulative = 0;
    for (let cursor = 0; cursor <= index && cursor < state.counts.length; cursor += 1) {
        cumulative += state.counts[cursor];
    }
    return cumulative / state.totalCount;
}

function histogramCountAt(state, value) {
    if (value < 1) return 0;
    const index = countsIndexFor(state.config, value);
    if (index < 0 || index >= state.counts.length) return 0;
    return state.counts[index];
}

function readState(object) {
    const eld = eldState.get(object);
    if (eld !== undefined && eld.enabled) drainEldSamples(object);
    const state = histogramState.get(object);
    if (state === undefined) throw invalidThis("Histogram");
    return state;
}

class Histogram {
    constructor(token, state) {
        if (token !== HISTOGRAM_TOKEN) throw illegalConstructor();
        histogramState.set(this, state);
    }

    get count() {
        return readState(this).totalCount;
    }

    get countBigInt() {
        return BigInt(readState(this).totalCount);
    }

    get min() {
        const state = readState(this);
        if (state.totalCount === 0) return INT64_MAX;
        return lowestEquivalentValue(state.config, state.minValue);
    }

    get minBigInt() {
        const state = readState(this);
        if (state.totalCount === 0) return 9223372036854775807n;
        return BigInt(Math.round(lowestEquivalentValue(state.config, state.minValue)));
    }

    get max() {
        const state = readState(this);
        if (state.maxValue === 0) return 0;
        return highestEquivalentValue(state.config, state.maxValue);
    }

    get maxBigInt() {
        return BigInt(Math.round(this.max));
    }

    get mean() {
        const state = readState(this);
        if (state.totalCount === 0) return NaN;
        return histogramMeanValues(state).sum / state.totalCount;
    }

    get exceeds() {
        return readState(this).exceeds;
    }

    get exceedsBigInt() {
        return BigInt(readState(this).exceeds);
    }

    get stddev() {
        const state = readState(this);
        if (state.totalCount === 0) return NaN;
        const moments = histogramMeanValues(state);
        const mean = moments.sum / state.totalCount;
        const variance = moments.sum2 / state.totalCount - mean * mean;
        return Math.sqrt(Math.max(0, variance));
    }

    get skewness() {
        const state = readState(this);
        if (state.totalCount < 2) return 0;
        const moments = histogramMeanValues(state);
        const mean = moments.sum / state.totalCount;
        const variance = moments.sum2 / state.totalCount - mean * mean;
        if (variance <= 0) return 0;
        const third = moments.sum3 / state.totalCount -
            3 * mean * (moments.sum2 / state.totalCount) +
            2 * mean * mean * mean;
        return third / Math.pow(variance, 1.5);
    }

    get kurtosis() {
        const state = readState(this);
        if (state.totalCount < 4) return 0;
        const moments = histogramMeanValues(state);
        const mean = moments.sum / state.totalCount;
        const variance = moments.sum2 / state.totalCount - mean * mean;
        if (variance <= 0) return 0;
        const fourth = moments.sum4 / state.totalCount -
            4 * mean * (moments.sum3 / state.totalCount) +
            6 * mean * mean * (moments.sum2 / state.totalCount) -
            3 * mean * mean * mean * mean;
        return fourth / (variance * variance) - 3;
    }

    get ewmaMean() {
        const state = readState(this);
        return state.ewmaMean === null ? 0 : state.ewmaMean;
    }

    get ewmaStddev() {
        const state = readState(this);
        if (state.ewmaMean === null) return 0;
        const variance = state.ewmaSecond - state.ewmaMean * state.ewmaMean;
        return Math.sqrt(Math.max(0, variance));
    }

    get ewmaErrorRate() {
        const state = readState(this);
        return state.ewmaError === null ? 0 : state.ewmaError;
    }

    get percentiles() {
        return histogramPercentiles(readState(this));
    }

    get percentilesBigInt() {
        const map = new Map();
        for (const [key, value] of histogramPercentiles(readState(this))) {
            map.set(key, BigInt(Math.round(value)));
        }
        return map;
    }

    cdf(value) {
        validateNumber(value, "value");
        return histogramCdf(readState(this), value);
    }

    ccdf(value) {
        return 1 - this.cdf(value);
    }

    countAt(value) {
        validateNumber(value, "value");
        return histogramCountAt(readState(this), value);
    }

    percentile(percentile) {
        validateNumber(percentile, "percentile");
        if (Number.isNaN(percentile) || percentile <= 0 || percentile > 100) {
            throw outOfRange("percentile", "> 0 && <= 100", percentile);
        }
        return histogramPercentile(readState(this), percentile);
    }

    percentileBigInt(percentile) {
        return BigInt(Math.round(this.percentile(percentile)));
    }

    export() {
        return exportHistogram(readState(this));
    }

    reset() {
        const state = readState(this);
        const eld = eldState.get(this);
        if (eld !== undefined) drainEldSamples(this, true);
        state.counts.fill(0);
        state.totalCount = 0;
        state.minValue = null;
        state.maxValue = 0;
        state.exceeds = 0;
        state.lastDelta = clockNow();
        state.ewmaMean = null;
        state.ewmaSecond = null;
        state.ewmaError = null;
    }

    toJSON() {
        const percentiles = {};
        for (const [key, value] of this.percentiles) percentiles[String(key)] = value;
        return {
            count: this.count,
            min: this.min,
            max: this.max,
            mean: this.mean,
            exceeds: this.exceeds,
            stddev: this.stddev,
            skewness: this.skewness,
            kurtosis: this.kurtosis,
            ewmaMean: this.ewmaMean,
            ewmaStddev: this.ewmaStddev,
            ewmaErrorRate: this.ewmaErrorRate,
            percentiles,
        };
    }
}

class RecordableHistogram extends Histogram {
    constructor(token, state) {
        if (token !== HISTOGRAM_TOKEN) throw illegalConstructor();
        super(token, state);
    }

    record(value) {
        const state = readState(this);
        if (typeof value === "bigint") {
            if (value < 1n) {
                throw outOfRange("val", ">= 1 && <= 9007199254740991", value);
            }
            recordValue(state, value);
            return;
        }
        validateInteger(value, "val", 1, Number.MAX_SAFE_INTEGER);
        recordValue(state, value);
    }

    recordDelta() {
        const state = readState(this);
        const now = clockNow();
        const elapsed = Math.max(1, Math.round((now - state.lastDelta) * 1e6));
        state.lastDelta = now;
        recordValue(state, elapsed);
    }

    recordCorrected(value, expectedInterval) {
        const state = readState(this);
        if (typeof value === "bigint") {
            if (typeof expectedInterval !== "bigint") {
                throw invalidArgumentType("expectedInterval", "bigint", typeof expectedInterval);
            }
            recordValue(state, value);
            if (expectedInterval <= 0n) return;
            let missing = value - expectedInterval;
            while (missing >= expectedInterval) {
                recordValue(state, missing);
                missing -= expectedInterval;
            }
            return;
        }
        validateInteger(value, "val", 1, Number.MAX_SAFE_INTEGER);
        validateInteger(expectedInterval, "expectedInterval", 1, Number.MAX_SAFE_INTEGER);
        recordValue(state, value);
        let missing = value - expectedInterval;
        while (missing >= expectedInterval) {
            recordValue(state, missing);
            missing -= expectedInterval;
        }
    }

    add(other) {
        const state = readState(this);
        if (!(other instanceof Histogram)) {
            throw invalidArgumentType("other", "RecordableHistogram", typeof other);
        }
        const otherState = readState(other);
        for (let index = 0; index < otherState.counts.length; index += 1) {
            const count = otherState.counts[index];
            if (count === 0) continue;
            recordValue(state, valueAtIndex(otherState.config, index), count);
        }
        state.exceeds += otherState.exceeds;
    }

    subtract(other) {
        const state = readState(this);
        if (!(other instanceof Histogram)) {
            throw invalidArgumentType("other", "RecordableHistogram", typeof other);
        }
        const otherState = readState(other);
        for (let index = 0; index < otherState.counts.length; index += 1) {
            const count = otherState.counts[index];
            if (count === 0) continue;
            const value = valueAtIndex(otherState.config, index);
            if (value > state.config.highest) continue;
            const target = countsIndexFor(state.config, value);
            if (target >= 0 && target < state.counts.length) {
                state.counts[target] = Math.max(0, state.counts[target] - count);
            }
        }
        state.exceeds = Math.max(0, state.exceeds - otherState.exceeds);
        recomputeCounters(state);
    }
}

function describeValue(value) {
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    const type = typeof value;
    if (type === "string") return "type string ('" + value + "')";
    if (type === "number" || type === "boolean" || type === "bigint") {
        return "type " + type + " (" + String(value) + ")";
    }
    return "type " + type;
}

function normalizeHistogramBound(value, name) {
    if (typeof value === "bigint") {
        if (value < 1n || value > MAX_SAFE_INT64) {
            throw outOfRange(name, ">= 1n && <= 9007199254740991n", value);
        }
        return Number(value);
    }
    validateInteger(value, name, 1, Number.MAX_SAFE_INTEGER);
    return value;
}

function validateHistogramOptions(lowest, highest, figures) {
    lowest = normalizeHistogramBound(lowest, "options.lowest");
    highest = normalizeHistogramBound(highest, "options.highest");
    if (highest < 2 * lowest) {
        throw outOfRange(
            "options.highest",
            ">= 2 * options.lowest (" + 2 * lowest + ")",
            highest,
        );
    }
    validateInteger(figures, "options.figures", 1, 5);
    return { lowest, highest, figures };
}

function createHistogram(options = {}) {
    validateObject(options, "options");
    const lowestOption = options.lowest === undefined ? 1 : options.lowest;
    const highestOption = options.highest === undefined
        ? Number.MAX_SAFE_INTEGER
        : options.highest;
    const figuresOption = options.figures === undefined ? 3 : options.figures;
    const bounds = validateHistogramOptions(lowestOption, highestOption, figuresOption);
    const halfLife = options.halfLife === undefined ? 0 : options.halfLife;
    const threshold = options.threshold === undefined ? 0 : options.threshold;
    validateNumber(halfLife, "options.halfLife");
    if (halfLife < 0) throw outOfRange("options.halfLife", ">= 0", halfLife);
    validateNumber(threshold, "options.threshold");
    if (threshold < 0) throw outOfRange("options.threshold", ">= 0", threshold);

    const state = emptyHistogramState(
        histogramConfig(bounds.lowest, bounds.highest, bounds.figures),
    );
    state.halfLife = halfLife;
    state.threshold = threshold;
    return new RecordableHistogram(HISTOGRAM_TOKEN, state);
}

// ---------------------------------------------------------------------------
// Histogram export/import (Node-compatible CBOR layout)
// ---------------------------------------------------------------------------

function cborHead(major, value) {
    const number = typeof value === "bigint" ? value : BigInt(value);
    if (number < 24n) return [(major << 5) | Number(number)];
    if (number <= 0xffn) return [(major << 5) | 24, Number(number)];
    if (number <= 0xffffn) {
        return [(major << 5) | 25, Number((number >> 8n) & 0xffn), Number(number & 0xffn)];
    }
    if (number <= 0xffffffffn) {
        return [
            (major << 5) | 26,
            Number((number >> 24n) & 0xffn),
            Number((number >> 16n) & 0xffn),
            Number((number >> 8n) & 0xffn),
            Number(number & 0xffn),
        ];
    }
    const bytes = [(major << 5) | 27];
    for (let shift = 56n; shift >= 0n; shift -= 8n) {
        bytes.push(Number((number >> shift) & 0xffn));
    }
    return bytes;
}

function cborInteger(value) {
    return cborHead(0, value);
}

function cborDouble(value) {
    const buffer = new ArrayBuffer(8);
    new DataView(buffer).setFloat64(0, value, false);
    const bytes = new Uint8Array(buffer);
    const out = [0xfb];
    for (let index = 0; index < 8; index += 1) out.push(bytes[index]);
    return out;
}

function cborArray(items) {
    const out = cborHead(4, items.length);
    for (const item of items) out.push(...cborInteger(item));
    return out;
}

function exportHistogram(state) {
    const counts = state.counts;
    const pairs = [];
    let previous = 0;
    for (let index = 0; index < counts.length; index += 1) {
        const count = counts[index];
        if (count <= 0) continue;
        pairs.push(index - previous, count);
        previous = index;
    }
    const bytes = [0xab];
    bytes.push(...cborInteger(0), ...cborInteger(1));
    bytes.push(...cborInteger(1), ...cborInteger(state.config.lowest));
    bytes.push(...cborInteger(2), ...cborInteger(state.config.highest));
    bytes.push(...cborInteger(3), ...cborInteger(state.config.figures));
    bytes.push(...cborInteger(4), ...cborInteger(state.totalCount));
    bytes.push(
        ...cborInteger(5),
        ...cborInteger(state.totalCount === 0 ? 9223372036854775807n : state.minValue),
    );
    bytes.push(...cborInteger(6), ...cborInteger(state.maxValue));
    bytes.push(...cborInteger(7), ...cborInteger(0));
    bytes.push(...cborInteger(8), ...cborDouble(1));
    bytes.push(...cborInteger(9), ...cborInteger(state.config.countsLen));
    bytes.push(...cborInteger(10), ...cborArray(pairs));
    return Uint8Array.from(bytes);
}

function cborDecode(bytes) {
    let offset = 0;

    function readUint(count) {
        let value = 0n;
        for (let index = 0; index < count; index += 1) {
            value = (value << 8n) | BigInt(bytes[offset]);
            offset += 1;
        }
        return value;
    }

    function readLength(additional) {
        if (additional < 24) return Number(additional);
        if (additional === 24) return Number(readUint(1));
        if (additional === 25) return Number(readUint(2));
        if (additional === 26) return Number(readUint(4));
        if (additional === 27) {
            const value = readUint(8);
            return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
        }
        throw invalidArgumentValue("data", "invalid CBOR length");
    }

    function readItem() {
        const initial = bytes[offset];
        offset += 1;
        const major = initial >> 5;
        const additional = initial & 31;

        if (major === 7) {
            if (additional === 20) return false;
            if (additional === 21) return true;
            if (additional === 22) return null;
            if (additional === 26) {
                const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 4);
                offset += 4;
                return view.getFloat32(0, false);
            }
            if (additional === 27) {
                const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
                offset += 8;
                return view.getFloat64(0, false);
            }
            throw invalidArgumentValue("data", "unsupported CBOR simple value");
        }

        const length = readLength(additional);
        switch (major) {
            case 0:
                return typeof length === "bigint" ? length : length;
            case 1: {
                const magnitude = typeof length === "bigint" ? length : BigInt(length);
                return -1n - magnitude;
            }
            case 4: {
                const array = [];
                for (let index = 0; index < Number(length); index += 1) {
                    array.push(readItem());
                }
                return array;
            }
            case 5: {
                const map = Object.create(null);
                for (let index = 0; index < Number(length); index += 1) {
                    const key = readItem();
                    map[String(key)] = readItem();
                }
                return map;
            }
            case 2: {
                const start = offset;
                offset += Number(length);
                return bytes.subarray(start, offset);
            }
            case 3: {
                const start = offset;
                offset += Number(length);
                return new TextDecoder().decode(bytes.subarray(start, offset));
            }
            default:
                throw invalidArgumentValue("data", "unsupported CBOR item");
        }
    }

    const result = readItem();
    if (offset !== bytes.length) {
        throw invalidArgumentValue("data", "trailing CBOR bytes");
    }
    return result;
}

function importHistogram(data) {
    if (!(data instanceof Uint8Array)) {
        throw invalidArgumentType("data", "an instance of Uint8Array", describeValue(data));
    }
    let decoded;
    try {
        decoded = cborDecode(data);
    } catch (error) {
        throw invalidArgumentValue("data", "invalid histogram payload");
    }
    if (decoded === null || typeof decoded !== "object" || Number(decoded["0"]) !== 1) {
        throw invalidArgumentValue("data", "invalid histogram payload");
    }
    const lowest = Number(decoded["1"]);
    const highest = Number(decoded["2"]);
    const figures = Number(decoded["3"]);
    const config = histogramConfig(lowest, highest, figures);
    if (Number(decoded["9"]) !== config.countsLen) {
        throw invalidArgumentValue("data", "histogram bucket configuration mismatch");
    }

    const state = emptyHistogramState(config);
    state.totalCount = Number(decoded["4"]);
    state.maxValue = Number(decoded["6"]);
    state.minValue = state.totalCount === 0 ? null : Number(decoded["5"]);

    const pairs = decoded["10"];
    if (!Array.isArray(pairs) || pairs.length % 2 !== 0) {
        throw invalidArgumentValue("data", "invalid histogram counts");
    }
    let index = 0;
    for (let pair = 0; pair < pairs.length; pair += 2) {
        index += Number(pairs[pair]);
        if (index < 0 || index >= state.counts.length) {
            throw invalidArgumentValue("data", "histogram count index out of range");
        }
        state.counts[index] = Number(pairs[pair + 1]);
    }
    return new RecordableHistogram(HISTOGRAM_TOKEN, state);
}

// ---------------------------------------------------------------------------
// Sliding-window histogram
// ---------------------------------------------------------------------------

const slidingState = new WeakMap();

function emptyChunk(config) {
    return {
        counts: new Array(config.countsLen).fill(0),
        totalCount: 0,
        minValue: null,
        maxValue: 0,
        exceeds: 0,
    };
}

function rotateSlidingWindow(state) {
    state.chunks.push(state.current);
    if (state.chunks.length > state.chunksLimit) state.chunks.shift();
    state.current = emptyChunk(state.config);
    state.recordsInChunk = 0;
    state.chunkStart = clockNow();
}

function advanceSlidingTime(state) {
    if (!state.timeBased) return;
    const now = clockNow();
    const elapsed = now - state.chunkStart;
    if (elapsed < state.chunkDuration) return;
    const rotations = Math.floor(elapsed / state.chunkDuration);
    if (rotations >= state.chunksLimit + 1) {
        state.chunks = [];
        state.current = emptyChunk(state.config);
        state.recordsInChunk = 0;
    } else {
        for (let index = 0; index < rotations; index += 1) {
            rotateSlidingWindow(state);
        }
    }
    state.chunkStart = now - (elapsed % state.chunkDuration);
}

function recordSliding(state, value) {
    if (state.timeBased) advanceSlidingTime(state);
    const target = {
        counts: state.current.counts,
        totalCount: state.current.totalCount,
        minValue: state.current.minValue,
        maxValue: state.current.maxValue,
        exceeds: state.current.exceeds,
        config: state.config,
    };
    recordInteger(target, value);
    state.current.totalCount = target.totalCount;
    state.current.minValue = target.minValue;
    state.current.maxValue = target.maxValue;
    state.current.exceeds = target.exceeds;
    if (state.timeBased) return;
    state.recordsInChunk += 1;
    if (state.recordsInChunk >= state.recordsPerChunk) rotateSlidingWindow(state);
}

class SlidingWindowHistogram {
    constructor(token, state) {
        if (token !== SLIDING_TOKEN) throw illegalConstructor();
        slidingState.set(this, state);
    }

    record(value) {
        const state = slidingState.get(this);
        if (state === undefined) throw invalidThis("SlidingWindowHistogram");
        if (typeof value === "bigint") {
            if (value < 1n) throw outOfRange("val", ">= 1 && <= 9007199254740991", value);
            recordSliding(state, value);
            return;
        }
        validateInteger(value, "val", 1, Number.MAX_SAFE_INTEGER);
        recordSliding(state, value);
    }

    reset() {
        const state = slidingState.get(this);
        if (state === undefined) throw invalidThis("SlidingWindowHistogram");
        state.chunks = [];
        state.current = emptyChunk(state.config);
        state.recordsInChunk = 0;
        state.chunkStart = clockNow();
    }

    snapshot() {
        const state = slidingState.get(this);
        if (state === undefined) throw invalidThis("SlidingWindowHistogram");
        advanceSlidingTime(state);
        const merged = emptyHistogramState(state.config);
        for (const chunk of state.chunks.concat([state.current])) {
            for (let index = 0; index < chunk.counts.length; index += 1) {
                merged.counts[index] += chunk.counts[index];
            }
            merged.totalCount += chunk.totalCount;
            merged.exceeds += chunk.exceeds;
            if (chunk.minValue !== null &&
                (merged.minValue === null || chunk.minValue < merged.minValue)) {
                merged.minValue = chunk.minValue;
            }
            if (chunk.maxValue > merged.maxValue) merged.maxValue = chunk.maxValue;
        }
        return new Histogram(HISTOGRAM_TOKEN, merged);
    }
}

function createSlidingWindowHistogram(options) {
    validateObject(options, "options");
    const chunks = options.chunks;
    validateInteger(chunks, "options.chunks", 1, 1024);
    const bounds = validateHistogramOptions(
        options.lowest === undefined ? 1 : options.lowest,
        options.highest === undefined ? Number.MAX_SAFE_INTEGER : options.highest,
        options.figures === undefined ? 3 : options.figures,
    );
    const timeBased = options.chunkDuration !== undefined;
    const countBased = options.recordsPerChunk !== undefined;
    if (timeBased === countBased) {
        throw invalidArgumentValue(
            "options",
            "must specify exactly one of \"chunkDuration\" or \"recordsPerChunk\"",
        );
    }

    let chunkDuration = 0;
    let recordsPerChunk = 0;
    if (timeBased) {
        validateInteger(options.chunkDuration, "options.chunkDuration", 1, 18446744073709);
        chunkDuration = options.chunkDuration;
    } else {
        validateInteger(options.recordsPerChunk, "options.recordsPerChunk", 1, Number.MAX_SAFE_INTEGER);
        recordsPerChunk = options.recordsPerChunk;
    }

    const config = histogramConfig(bounds.lowest, bounds.highest, bounds.figures);
    const state = {
        config,
        chunks: [],
        current: emptyChunk(config),
        chunksLimit: chunks,
        timeBased,
        chunkDuration,
        recordsPerChunk,
        recordsInChunk: 0,
        chunkStart: clockNow(),
    };
    return new SlidingWindowHistogram(SLIDING_TOKEN, state);
}

// ---------------------------------------------------------------------------
// monitorEventLoopDelay
// ---------------------------------------------------------------------------

function drainEldSamples(histogram, discard = false) {
    if (!nativePerf || typeof nativePerf.takeEventLoopDelaySamples !== "function") return;
    const samples = nativePerf.takeEventLoopDelaySamples();
    if (!samples || discard) return;
    const state = histogramState.get(histogram);
    if (state === undefined) return;
    for (const sample of samples) {
        const value = Math.max(1, Math.round(Number(sample)));
        if (Number.isFinite(value)) recordValue(state, value);
    }
}

class ELDHistogram extends Histogram {
    constructor(token, state, eld) {
        if (token !== ELD_TOKEN) throw illegalConstructor();
        super(HISTOGRAM_TOKEN, state);
        eldState.set(this, eld);
    }

    enable() {
        const eld = eldState.get(this);
        if (eld === undefined) throw invalidThis("ELDHistogram");
        if (eld.enabled) return false;
        drainEldSamples(this);
        eld.enabled = true;
        if (nativePerf && typeof nativePerf.startEventLoopDelay === "function") {
            nativePerf.startEventLoopDelay(eld.resolution, eld.samplePerIteration);
        }
        return true;
    }

    disable() {
        const eld = eldState.get(this);
        if (eld === undefined) throw invalidThis("ELDHistogram");
        if (!eld.enabled) return false;
        if (nativePerf && typeof nativePerf.stopEventLoopDelay === "function") {
            nativePerf.stopEventLoopDelay();
        }
        drainEldSamples(this);
        eld.enabled = false;
        return true;
    }
}

if (typeof Symbol.dispose === "symbol") {
    Object.defineProperty(ELDHistogram.prototype, Symbol.dispose, {
        configurable: true,
        writable: true,
        value: function dispose() {
            this.disable();
        },
    });
}

function monitorEventLoopDelay(options = {}) {
    validateObject(options, "options");
    const samplePerIteration = options.samplePerIteration === undefined
        ? false
        : options.samplePerIteration;
    const resolution = options.resolution === undefined ? 10 : options.resolution;
    validateBoolean(samplePerIteration, "options.samplePerIteration");
    validateInteger(resolution, "options.resolution", 1);

    const state = emptyHistogramState(
        histogramConfig(1, Number.MAX_SAFE_INTEGER, 3),
    );
    return new ELDHistogram(ELD_TOKEN, state, {
        enabled: false,
        resolution,
        samplePerIteration,
    });
}

// ---------------------------------------------------------------------------
// Observer delivery
// ---------------------------------------------------------------------------

const observers = new Set();
const observerState = new WeakMap();
let flushScheduled = false;

const scheduleMicrotask = typeof queueMicrotask === "function"
    ? queueMicrotask
    : function promiseMicrotask(callback) {
        Promise.resolve().then(callback);
    };

function notifyObservers(entry) {
    const entryType = entryState.get(entry).entryType;
    let matched = false;
    for (const observer of observers) {
        const state = observerState.get(observer);
        if (!state.active || !state.types.has(entryType)) continue;
        state.pending.push(entry);
        matched = true;
    }
    if (matched) scheduleFlush();
}

function scheduleFlush() {
    if (flushScheduled) return;
    flushScheduled = true;
    scheduleMicrotask(flushObservers);
}

function flushObservers() {
    flushScheduled = false;
    for (const observer of Array.from(observers)) {
        const state = observerState.get(observer);
        if (!state.active || state.pending.length === 0) continue;
        const records = state.pending;
        state.pending = [];
        const list = new PerformanceObserverEntryList(OBSERVER_LIST_TOKEN, sortedEntries(records));
        try {
            state.callback.call(observer, list, observer);
        } catch (error) {
            // Node surfaces observer callback exceptions as uncaught errors;
            // keep them out of the delivery loop so other observers still run.
            scheduleMicrotask(() => {
                throw error;
            });
        }
    }
    for (const observer of observers) {
        const state = observerState.get(observer);
        if (state.active && state.pending.length > 0) {
            scheduleFlush();
            break;
        }
    }
}

class PerformanceObserverEntryList {
    constructor(token = null, entries = []) {
        if (token !== OBSERVER_LIST_TOKEN) throw illegalConstructor();
        entryListState.set(this, entries.slice());
    }

    getEntries() {
        return entryListState.get(this).slice();
    }

    getEntriesByType(type) {
        const wanted = String(type);
        return entryListState.get(this).filter(
            (entry) => entryState.get(entry).entryType === wanted,
        );
    }

    getEntriesByName(name, type) {
        const wantedName = String(name);
        const wantedType = type === undefined ? null : String(type);
        return entryListState.get(this).filter((entry) => {
            const state = entryState.get(entry);
            return state.name === wantedName &&
                (wantedType === null || state.entryType === wantedType);
        });
    }
}
const entryListState = new WeakMap();

class PerformanceObserver {
    constructor(callback) {
        if (typeof callback !== "function") {
            throw invalidArgumentType("callback", "of type function", typeof callback);
        }
        observerState.set(this, {
            callback,
            active: false,
            types: new Set(),
            pending: [],
        });
    }

    observe(options) {
        if (options === undefined) {
            throw createError(
                TypeError,
                "ERR_MISSING_ARGS",
                'The "options.entryTypes" and "options.type" arguments must be specified',
            );
        }
        if (options === null || typeof options !== "object") {
            throw invalidArgumentType("options", "an object", typeof options);
        }
        const hasEntryTypes = options.entryTypes !== undefined;
        const hasType = options.type !== undefined;
        if (hasEntryTypes && hasType) {
            throw createError(
                TypeError,
                "ERR_INVALID_ARG_VALUE",
                "The property 'options.entryTypes' can not be set together with 'options.type'",
            );
        }
        if (!hasEntryTypes && !hasType) {
            throw createError(
                TypeError,
                "ERR_MISSING_ARGS",
                'The "options.entryTypes" and "options.type" arguments must be specified',
            );
        }

        let types;
        if (hasType) {
            types = [String(options.type)];
        } else {
            if (!Array.isArray(options.entryTypes)) {
                throw invalidArgumentType(
                    "options.entryTypes",
                    "string[]",
                    typeof options.entryTypes,
                );
            }
            types = options.entryTypes.map((type) => String(type));
        }

        const state = observerState.get(this);
        state.types = new Set(types);
        state.active = true;
        observers.add(this);

        if (options.buffered === true) {
            const buffered = sortedEntries(
                entryBuffer.concat(resourceEntryBuffer).filter(
                    (entry) => state.types.has(entryState.get(entry).entryType),
                ),
            );
            if (buffered.length > 0) {
                state.pending.push(...buffered);
                scheduleFlush();
            }
        }
    }

    disconnect() {
        const state = observerState.get(this);
        state.active = false;
        state.pending = [];
        observers.delete(this);
    }

    takeRecords() {
        const state = observerState.get(this);
        const records = sortedEntries(state.pending);
        state.pending = [];
        return records;
    }
}

const SUPPORTED_ENTRY_TYPES = Object.freeze(["function", "mark", "measure", "resource"]);
Object.defineProperty(PerformanceObserver, "supportedEntryTypes", {
    enumerable: false,
    configurable: true,
    get() {
        return SUPPORTED_ENTRY_TYPES;
    },
});

// ---------------------------------------------------------------------------
// timerify
// ---------------------------------------------------------------------------

function timerify(fn) {
    if (typeof fn !== "function") {
        throw invalidArgumentType("fn", "of type function", typeof fn);
    }
    const functionName = typeof fn.name === "string" && fn.name.length > 0
        ? fn.name
        : "<anonymous>";
    const wrapped = function timerified(...args) {
        const startTime = clockNow();
        try {
            return fn.apply(this, args);
        } finally {
            const entry = createEntry(PerformanceFunctionEntry.prototype, {
                name: functionName,
                entryType: "function",
                startTime,
                duration: clockNow() - startTime,
                detail: args,
            });
            notifyObservers(entry);
        }
    };
    try {
        Object.defineProperty(wrapped, "name", {
            value: "timerified " + functionName,
            configurable: true,
        });
        Object.defineProperty(wrapped, "length", {
            value: fn.length,
            configurable: true,
        });
    } catch (_) {
        // Function name/length are advisory metadata.
    }
    return wrapped;
}

Object.defineProperty(Performance.prototype, "timerify", {
    enumerable: false,
    configurable: true,
    writable: true,
    value: timerify,
});

Object.defineProperty(Performance.prototype, "eventLoopUtilization", {
    enumerable: false,
    configurable: true,
    writable: true,
    value: eventLoopUtilization,
});

Object.defineProperty(Performance.prototype, "nodeTiming", {
    enumerable: false,
    configurable: true,
    writable: true,
    value: nodeTiming,
});

Object.defineProperty(Performance.prototype, "markResourceTiming", {
    enumerable: false,
    configurable: true,
    writable: true,
    value: markResourceTiming,
});

const bufferFullHandlers = new WeakMap();
Object.defineProperty(Performance.prototype, "onresourcetimingbufferfull", {
    enumerable: true,
    configurable: true,
    get() {
        return bufferFullHandlers.get(this) || null;
    },
    set(handler) {
        const previous = bufferFullHandlers.get(this);
        if (previous !== undefined) {
            this.removeEventListener("resourcetimingbufferfull", previous);
            bufferFullHandlers.delete(this);
        }
        if (handler === null || handler === undefined) return;
        if (typeof handler !== "function" &&
            (typeof handler !== "object" || typeof handler.handleEvent !== "function")) {
            throw invalidArgumentType("handler", "of type function", typeof handler);
        }
        bufferFullHandlers.set(this, handler);
        this.addEventListener("resourcetimingbufferfull", handler);
    },
});

const performance = new Performance(PERFORMANCE_TOKEN);

// ---------------------------------------------------------------------------
// Constants (Node's numeric GC ABI values)
// ---------------------------------------------------------------------------

const constants = Object.freeze({
    NODE_PERFORMANCE_GC_MAJOR: 4,
    NODE_PERFORMANCE_GC_MINOR: 1,
    NODE_PERFORMANCE_GC_MINOR_MARK_SWEEP: 2,
    NODE_PERFORMANCE_GC_INCREMENTAL: 8,
    NODE_PERFORMANCE_GC_WEAKCB: 16,
    NODE_PERFORMANCE_GC_FLAGS_NO: 0,
    NODE_PERFORMANCE_GC_FLAGS_CONSTRUCT_RETAINED: 2,
    NODE_PERFORMANCE_GC_FLAGS_FORCED: 4,
    NODE_PERFORMANCE_GC_FLAGS_SYNCHRONOUS_PHANTOM_PROCESSING: 8,
    NODE_PERFORMANCE_GC_FLAGS_ALL_AVAILABLE_GARBAGE: 16,
    NODE_PERFORMANCE_GC_FLAGS_ALL_EXTERNAL_MEMORY: 32,
    NODE_PERFORMANCE_GC_FLAGS_SCHEDULE_IDLE: 64,
});

// ---------------------------------------------------------------------------
// Module
// ---------------------------------------------------------------------------

const perfHooks = {
    Performance,
    PerformanceEntry,
    PerformanceMark,
    PerformanceMeasure,
    PerformanceObserver,
    PerformanceObserverEntryList,
    PerformanceResourceTiming,
    constants,
    createHistogram,
    createSlidingWindowHistogram,
    eventLoopUtilization,
    importHistogram,
    monitorEventLoopDelay,
    performance,
    timerify,
};

registerBuiltin("node:perf_hooks", perfHooks);
})();
