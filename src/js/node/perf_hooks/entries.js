import nativePerf from "njs:native/perf";
const clockNow = nativePerf.now;
import { illegalConstructor, invalidTimestamp, invalidArgumentType } from "./errors.js";
import { invalidThis, missingArgs as missingArgument } from "../errors.js";
import { validateNumber } from "../validators.js";
export function entryName(value) {
    if (typeof value === "symbol") throw new TypeError("Cannot convert a Symbol value to a string");
    return String(value);
}
export function detailCopy(value) {
    return value === undefined
        ? null
        : (value !== null && typeof value === "object") ||
            typeof value === "function" ||
            typeof value === "symbol"
          ? structuredClone(value)
          : value;
}
const slot = Symbol("PerformanceEntry.State");
const entryState = {
    get(entry) {
        return entry[slot];
    },
};
const resourceState = new WeakMap();
const ENTRY_TOKEN = Symbol("nanojs.perf_hooks.entry");
const RESOURCE_TOKEN = Symbol("nanojs.perf_hooks.resource");
let nextSequence = 1;

function setEntry(entry, fields) {
    fields.sequence = nextSequence++;
    entry[slot] = fields;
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
            return this[slot][name];
        },
    });
}

class PerformanceEntry {
    constructor(token = null) {
        if (token !== ENTRY_TOKEN) throw illegalConstructor();
    }

    [Symbol.for("nodejs.util.inspect.custom")](depth, options, inspect) {
        if (depth < 0 && depth !== null) return "[" + this.constructor.name + "]";
        return this.constructor.name + " " + inspect(this.toJSON(), options);
    }
    toJSON() {
        const state = this[slot];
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
            this[slot] = {
                name: entryName(name),
                entryType: "mark",
                startTime: clockNow(),
                duration: 0,
                detail: null,
                sequence: nextSequence++,
            };
            return;
        } else if (options === null || typeof options !== "object") {
            throw invalidArgumentType("options", "an object", typeof options);
        }
        const startTime = options.startTime === undefined ? clockNow() : options.startTime;
        validateNumber(startTime, "options.startTime");
        if (startTime < 0) throw invalidTimestamp(startTime);
        setEntry(this, {
            name: entryName(name),
            entryType: "mark",
            startTime,
            duration: 0,
            detail: detailCopy(options.detail),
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
    const descriptor = Object.getOwnPropertyDescriptor(PerformanceResourceTiming.prototype, name);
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
const entryBuffer = [];
const resourceEntryBuffer = [];
for (const Type of [
    PerformanceEntry,
    PerformanceMark,
    PerformanceMeasure,
    PerformanceResourceTiming,
])
    Object.defineProperty(Type.prototype, Symbol.toStringTag, {
        value: Type.name,
        configurable: true,
    });
export {
    entryState,
    entryBuffer,
    resourceEntryBuffer,
    sortedEntries,
    createEntry,
    createResourceEntry,
    PerformanceEntry,
    PerformanceMark,
    PerformanceMeasure,
    PerformanceFunctionEntry,
    PerformanceResourceTiming,
};
