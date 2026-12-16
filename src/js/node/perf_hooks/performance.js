import nativePerf from "njs:native/perf";
const clockNow = nativePerf.now;
import {
    entryState,
    entryBuffer,
    resourceEntryBuffer,
    sortedEntries,
    createEntry,
    createResourceEntry,
    PerformanceMark,
    PerformanceMeasure,
    detailCopy,
    entryName as nameOf,
} from "./entries.js";
import {
    invalidArgumentType,
    invalidMeasureOptions,
    missingMark,
    illegalConstructor,
    invalidTimestamp,
} from "./errors.js";
import { codedError, missingArgs as missingArgument } from "../errors.js";
import { notifyObservers } from "./observer.js";
import { timerify } from "./timerify.js";
import { nodeTiming, eventLoopUtilization } from "./timing.js";
import webPlatform from "../../web_platform.js";
import { observe } from "../../timing.js";
const PERFORMANCE_TOKEN = Symbol("performance");
const { timeOrigin } = nativePerf;
const { Event: EventBase, EventTarget: EventTargetBase } = webPlatform;
let resourceTimingBufferSizeLimit = 250;
let resourceTimingSecondaryBuffer = [];
let resourceTimingBufferFullPending = false;

function clearEntries(entries, type, name) {
    const wanted = name === undefined ? undefined : nameOf(name);
    let keep = 0;
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const state = entryState.get(entry);
        if (state.entryType === type && (wanted === undefined || state.name === wanted)) continue;
        if (i !== keep) entries[keep] = entry;
        keep++;
    }
    entries.length = keep;
}
function findMark(name) {
    for (let index = entryBuffer.length - 1; index >= 0; index -= 1) {
        const entry = entryBuffer[index];
        if (entryState.get(entry).entryType !== "mark") continue;
        if (entryState.get(entry).name === name) return entry;
    }
    return null;
}

function resolveTime(value, label) {
    if (typeof value === "number") {
        if (value < 0) throw invalidTimestamp(value);
        return value;
    }
    if (typeof value === "string") {
        if (
            [
                "nodeStart",
                "v8Start",
                "environment",
                "bootstrapComplete",
                "loopStart",
                "loopExit",
            ].includes(value)
        )
            return nodeTiming[value];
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
                resourceTimingSecondaryBuffer.length
            ),
            0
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
    deliveryType = ""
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
    const finalNetworkResponseStartTime = numberOr(timingInfo.finalNetworkResponseStartTime, 0);
    const firstInterimNetworkResponseStartTime =
        timingInfo.firstInterimNetworkResponseStartTime === undefined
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
        domainLookupStart:
            connection === null ? undefined : numberOr(connection.domainLookupStartTime, 0),
        domainLookupEnd:
            connection === null ? undefined : numberOr(connection.domainLookupEndTime, 0),
        connectStart: connection === null ? undefined : numberOr(connection.connectionStartTime, 0),
        connectEnd: connection === null ? undefined : numberOr(connection.connectionEndTime, 0),
        secureConnectionStart:
            connection === null ? undefined : numberOr(connection.secureConnectionStartTime, 0),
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
        contentEncoding:
            bodyInfo && bodyInfo.contentEncoding !== undefined ? bodyInfo.contentEncoding : "",
    });
    notifyObservers(resource);
    bufferResourceTiming(resource);
    return resource;
}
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
        const entryName = nameOf(name);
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
            detail = detailCopy(options.detail);
            const hasStart = options.start !== undefined;
            const hasEnd = options.end !== undefined;
            const hasDuration = options.duration !== undefined;
            if (hasStart && hasEnd && hasDuration)
                throw invalidMeasureOptions(
                    "Must not have options.start, options.end, and options.duration specified"
                );
            const end = hasEnd ? resolveTime(options.end, "options.end") : undefined;
            startTime = hasStart
                ? resolveTime(options.start, "options.start")
                : hasEnd && hasDuration
                  ? end - resolveTime(options.duration, "options.duration")
                  : 0;
            duration =
                hasDuration && (hasStart || hasEnd)
                    ? resolveTime(options.duration, "options.duration")
                    : (end ?? clockNow()) - startTime;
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
        if (!arguments.length) throw missingArgument("type");
        const wanted = String(type);
        return sortedEntries(
            entryBuffer
                .concat(resourceEntryBuffer)
                .filter((entry) => entryState.get(entry).entryType === wanted)
        );
    }

    getEntriesByName(name, type) {
        if (!arguments.length) throw missingArgument("name");
        const wantedName = nameOf(name);
        const wantedType = type === undefined ? null : String(type);
        return sortedEntries(
            entryBuffer.concat(resourceEntryBuffer).filter((entry) => {
                const state = entryState.get(entry);
                return (
                    state.name === wantedName &&
                    (wantedType === null || state.entryType === wantedType)
                );
            })
        );
    }

    clearMarks(name) {
        clearEntries(entryBuffer, "mark", name);
    }
    clearMeasures(name) {
        clearEntries(entryBuffer, "measure", name);
    }
    clearResourceTimings(name) {
        clearEntries(resourceEntryBuffer, "resource", name);
    }
    setResourceTimingBufferSize(maxSize) {
        if (arguments.length === 0) throw missingArgument("maxSize");
        if (typeof maxSize === "bigint" || typeof maxSize === "symbol")
            throw codedError(
                "ERR_INVALID_ARG_TYPE",
                "maxSize is a " +
                    (typeof maxSize === "bigint" ? "BigInt" : "Symbol") +
                    " and cannot be converted to a number.",
                TypeError
            );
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
        if (
            typeof handler !== "function" &&
            (typeof handler !== "object" || typeof handler.handleEvent !== "function")
        ) {
            throw invalidArgumentType("handler", "of type function", typeof handler);
        }
        bufferFullHandlers.set(this, handler);
        this.addEventListener("resourcetimingbufferfull", handler);
    },
});

const performance = new Performance(PERFORMANCE_TOKEN);
export { Performance, performance };
observe("fetch", () => {
    const startTime = clockNow();
    return (url, status, headers) => {
        const finalNetworkResponseStartTime = clockNow();
        const values = new Map(headers.map(([key, value]) => [key.toLowerCase(), value]));
        return (size) =>
            markResourceTiming(
                {
                    startTime,
                    postRedirectStartTime: startTime,
                    finalNetworkResponseStartTime,
                    endTime: clockNow(),
                    encodedBodySize: Number(values.get("content-length") ?? size),
                    decodedBodySize: size,
                },
                url,
                "fetch",
                globalThis,
                "",
                {
                    contentType: values.get("content-type") ?? "",
                    contentEncoding: values.get("content-encoding") ?? "",
                },
                status
            );
    };
});
