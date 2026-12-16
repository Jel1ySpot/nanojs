import nativePerf from "njs:native/perf";
const clockNow = nativePerf.now;
import {
    entryState,
    entryBuffer,
    resourceEntryBuffer,
    sortedEntries,
    createEntry,
    PerformanceFunctionEntry,
} from "./entries.js";
import { illegalConstructor, invalidArgumentType } from "./errors.js";
import { codedError } from "../errors.js";
import { observe } from "../../timing.js";
const OBSERVER_LIST_TOKEN = Symbol("observer-list");
const observers = new Set();
observe("http2", () => {
    if (!observers.size) return;
    const startTime = clockNow();
    return (name, detail) => {
        const entry = createEntry(PerformanceFunctionEntry.prototype, {
            name,
            detail,
            entryType: "http2",
            startTime,
            duration: clockNow() - startTime,
        });
        for (const key of Object.keys(detail))
            Object.defineProperty(entry, key, { get: () => detail[key], configurable: true });
        notifyObservers(entry);
    };
});
for (const entryType of ["dns", "http"])
    observe(entryType, () => {
        if (!observers.size) return;
        const startTime = clockNow();
        return (name, detail) =>
            notifyObservers(
                createEntry(PerformanceFunctionEntry.prototype, {
                    name,
                    detail,
                    entryType,
                    startTime,
                    duration: clockNow() - startTime,
                })
            );
    });
observe("net", () => {
    if (!observers.size) return;
    const startTime = clockNow();
    return (host, port) =>
        notifyObservers(
            createEntry(PerformanceFunctionEntry.prototype, {
                name: "connect",
                entryType: "net",
                startTime,
                duration: clockNow() - startTime,
                detail: { host, port },
            })
        );
});
const observerState = new WeakMap();
let flushScheduled = false;

const scheduleMicrotask =
    typeof queueMicrotask === "function"
        ? queueMicrotask
        : function promiseMicrotask(callback) {
              Promise.resolve().then(callback);
          };

function notifyObservers(entry) {
    if (!observers.size) return;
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
        return entryListState
            .get(this)
            .filter((entry) => entryState.get(entry).entryType === wanted);
    }

    getEntriesByName(name, type) {
        const wantedName = String(name);
        const wantedType = type === undefined ? null : String(type);
        return entryListState.get(this).filter((entry) => {
            const state = entryState.get(entry);
            return (
                state.name === wantedName && (wantedType === null || state.entryType === wantedType)
            );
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
            throw codedError(
                "ERR_MISSING_ARGS",
                'The "options.entryTypes" and "options.type" arguments must be specified',
                TypeError
            );
        }
        if (options === null || typeof options !== "object") {
            throw invalidArgumentType("options", "an object", typeof options);
        }
        const hasEntryTypes = options.entryTypes !== undefined;
        const hasType = options.type !== undefined;
        if (hasEntryTypes && hasType) {
            throw codedError(
                "ERR_INVALID_ARG_VALUE",
                "The property 'options.entryTypes' can not be set together with 'options.type'",
                TypeError
            );
        }
        if (!hasEntryTypes && !hasType) {
            throw codedError(
                "ERR_MISSING_ARGS",
                'The "options.entryTypes" and "options.type" arguments must be specified',
                TypeError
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
                    typeof options.entryTypes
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
                entryBuffer
                    .concat(resourceEntryBuffer)
                    .filter((entry) => state.types.has(entryState.get(entry).entryType))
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

const SUPPORTED_ENTRY_TYPES = Object.freeze([
    "dns",
    "function",
    "http",
    "http2",
    "mark",
    "measure",
    "net",
    "resource",
]);
Object.defineProperty(PerformanceObserver, "supportedEntryTypes", {
    enumerable: false,
    configurable: true,
    get() {
        return SUPPORTED_ENTRY_TYPES;
    },
});
export { PerformanceObserver, PerformanceObserverEntryList, notifyObservers };
