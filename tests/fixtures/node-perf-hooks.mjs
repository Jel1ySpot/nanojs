import perfHooks, {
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
} from "node:perf_hooks";
import { builtinModules, createRequire, isBuiltin } from "node:module";
import assert from "node:assert";

const require = createRequire(import.meta.url);

function expectThrow(callback, label) {
    try {
        callback();
    } catch (error) {
        return error;
    }
    throw new Error("expected " + label + " to throw");
}

function expectCode(callback, code, label) {
    const error = expectThrow(callback, label);
    if (error.code !== code) {
        throw new Error(
            "expected " + label + " code " + code + ", got " + error.code + ": " + error.message,
        );
    }
    return error;
}

async function flushObservers() {
    await new Promise((resolve) => {
        if (typeof setImmediate === "function") {
            setImmediate(resolve);
        } else {
            resolve();
        }
    });
    await Promise.resolve();
}

// ---------------------------------------------------------------------------
// Module identity and clock
// ---------------------------------------------------------------------------

assert.equal(require("perf_hooks"), perfHooks);
assert.equal(require("node:perf_hooks"), perfHooks);
assert.equal(isBuiltin("perf_hooks"), true);
assert.equal(isBuiltin("node:perf_hooks"), true);
assert.ok(builtinModules.includes("perf_hooks"));
assert.equal(perfHooks.performance, performance);
assert.equal(perfHooks.PerformanceObserver, PerformanceObserver);
assert.equal(perfHooks.timerify, timerify);
assert.ok(performance instanceof Performance);
assert.equal(Object.getPrototypeOf(performance), Performance.prototype);
assert.deepEqual(performance.eventLoopUtilization(), {
    idle: 0,
    active: 0,
    utilization: 0,
});

const first = performance.now();
let spin = 0;
for (let index = 0; index < 100000; index += 1) spin += index;
const second = performance.now();
assert.equal(typeof first, "number");
assert.equal(typeof second, "number");
assert.ok(Number.isFinite(first) && first >= 0);
assert.ok(second >= first, "performance.now must be monotonic");
assert.ok(Number.isFinite(performance.timeOrigin) && performance.timeOrigin > 0);
assert.ok(
    Math.abs(performance.timeOrigin + performance.now() - Date.now()) < 60000,
    "timeOrigin must be paired with the monotonic clock",
);
assert.equal(performance.toJSON().timeOrigin, performance.timeOrigin);

// ---------------------------------------------------------------------------
// Constructors and validation
// ---------------------------------------------------------------------------

expectCode(() => new Performance(), "ERR_ILLEGAL_CONSTRUCTOR", "new Performance");
expectCode(() => new PerformanceEntry("x", "mark", 1, 0), "ERR_ILLEGAL_CONSTRUCTOR", "new PerformanceEntry");
expectCode(() => new PerformanceMeasure("x"), "ERR_ILLEGAL_CONSTRUCTOR", "new PerformanceMeasure");
expectCode(() => new PerformanceObserverEntryList(), "ERR_ILLEGAL_CONSTRUCTOR", "new PerformanceObserverEntryList");
expectCode(() => new PerformanceObserver(), "ERR_INVALID_ARG_TYPE", "new PerformanceObserver()");
expectCode(() => performance.mark(), "ERR_MISSING_ARGS", "performance.mark()");
expectCode(
    () => new PerformanceMark("negative", { startTime: -1 }),
    "ERR_PERFORMANCE_INVALID_TIMESTAMP",
    "negative mark startTime",
);
expectThrow(() => performance.measure("missing", "does-not-exist"), "measure with missing mark");
expectThrow(() => timerify(1), "timerify(1)");

const nanMark = new PerformanceMark("nan", { startTime: NaN });
assert.ok(Number.isNaN(nanMark.startTime));

// ---------------------------------------------------------------------------
// User timing
// ---------------------------------------------------------------------------

performance.clearMarks();
performance.clearMeasures();

const alpha = performance.mark("alpha", { startTime: 10, detail: { value: 1 } });
const beta = performance.mark("beta", { startTime: 5 });
assert.ok(alpha instanceof PerformanceMark);
assert.ok(alpha instanceof PerformanceEntry);
assert.equal(alpha.name, "alpha");
assert.equal(alpha.entryType, "mark");
assert.equal(alpha.startTime, 10);
assert.equal(alpha.duration, 0);
assert.deepEqual(alpha.detail, { value: 1 });
assert.equal(beta.detail, null);
assert.deepEqual(alpha.toJSON(), {
    name: "alpha",
    entryType: "mark",
    startTime: 10,
    duration: 0,
    detail: { value: 1 },
});

const standalone = new PerformanceMark("standalone", { startTime: 3 });
assert.equal(standalone.detail, null);
assert.equal(
    performance.getEntries().some((entry) => entry.name === "standalone"),
    false,
    "constructed marks stay out of the buffer",
);

const m1 = performance.measure("m1", "alpha", "beta");
assert.ok(m1 instanceof PerformanceMeasure);
assert.ok(m1 instanceof PerformanceEntry);
assert.equal(m1.startTime, 10);
assert.equal(m1.duration, -5);
assert.equal(m1.detail, null);

const m2 = performance.measure("m2", { start: "beta", end: "alpha", detail: "d" });
assert.equal(m2.startTime, 5);
assert.equal(m2.duration, 5);
assert.equal(m2.detail, "d");

const m3 = performance.measure("m3", { start: 2, duration: 4 });
assert.equal(m3.startTime, 2);
assert.equal(m3.duration, 4);

const m4 = performance.measure("m4");
assert.equal(m4.startTime, 0);
assert.ok(m4.duration >= 0);

const allEntries = performance.getEntries();
assert.deepEqual(
    allEntries.map((entry) => entry.startTime),
    [0, 2, 5, 5, 10, 10],
    "getEntries is sorted by startTime",
);
assert.deepEqual(
    allEntries.slice(0, 3).map((entry) => entry.name),
    ["m4", "m3", "beta"],
    "leading getEntries order",
);
assert.deepEqual(
    [...allEntries.slice(3).map((entry) => entry.name)].sort(),
    ["alpha", "m1", "m2"],
    "equal-startTime entries are retained",
);
assert.equal(performance.getEntriesByType("measure").length, 4);
assert.equal(performance.getEntriesByName("alpha").length, 1);
assert.equal(performance.getEntriesByName("m1", "measure").length, 1);
assert.equal(performance.getEntriesByName("m1", "mark").length, 0);

performance.clearMarks("alpha");
assert.equal(performance.getEntriesByName("alpha").length, 0);
assert.equal(performance.getEntriesByType("measure").length, 4);
performance.clearMarks();
assert.equal(performance.getEntriesByType("mark").length, 0);
performance.clearMeasures("m1");
assert.equal(performance.getEntriesByName("m1").length, 0);
assert.equal(performance.getEntriesByType("measure").length, 3);
performance.clearMeasures();
assert.equal(performance.getEntries().length, 0);

// ---------------------------------------------------------------------------
// Observers
// ---------------------------------------------------------------------------

const batches = [];
const observer = new PerformanceObserver((list, self) => {
    assert.equal(self, observer);
    assert.ok(list instanceof PerformanceObserverEntryList);
    batches.push(list.getEntries().map((entry) => entry.name + ":" + entry.startTime));
});
observer.observe({ entryTypes: ["mark", "measure"] });

performance.mark("late", { startTime: 30 });
performance.mark("early", { startTime: 10 });
performance.measure("middle", { start: 20, end: 25 });
assert.equal(batches.length, 0, "observer delivery must be asynchronous");
await flushObservers();
assert.deepEqual(batches, [["early:10", "middle:20", "late:30"]], "one sorted batch");

performance.mark("pending");
const taken = observer.takeRecords();
assert.deepEqual(taken.map((entry) => entry.name), ["pending"]);
await flushObservers();
assert.equal(
    batches.flat().includes("pending"),
    false,
    "takeRecords entries are not delivered to the callback",
);

performance.mark("buffered-mark", { startTime: 15 });
const bufferedBatches = [];
const bufferedObserver = new PerformanceObserver((list) => {
    bufferedBatches.push(list.getEntries().map((entry) => entry.name));
});
bufferedObserver.observe({ type: "mark", buffered: true });
await flushObservers();
assert.ok(bufferedBatches.flat().includes("buffered-mark"));
assert.ok(bufferedBatches.flat().includes("early"));
assert.deepEqual(
    bufferedObserver.takeRecords().map((entry) => entry.name),
    [],
    "delivered records are not pending",
);

const deliveredBeforeDisconnect = batches.flat().join(",");
observer.disconnect();
performance.mark("after-disconnect");
await flushObservers();
assert.equal(batches.flat().join(","), deliveredBeforeDisconnect, "disconnect stops delivery");
assert.deepEqual(observer.takeRecords(), []);
bufferedObserver.disconnect();

// Observer error paths.
const optionsObserver = new PerformanceObserver(() => {});
expectCode(() => optionsObserver.observe(), "ERR_MISSING_ARGS", "observe() without options");
expectCode(() => optionsObserver.observe({}), "ERR_MISSING_ARGS", "observe({})");
expectCode(
    () => optionsObserver.observe({ entryTypes: "mark" }),
    "ERR_INVALID_ARG_TYPE",
    "observe string entryTypes",
);
expectCode(
    () => optionsObserver.observe({ type: "mark", entryTypes: ["mark"] }),
    "ERR_INVALID_ARG_VALUE",
    "observe type and entryTypes",
);
optionsObserver.disconnect();

assert.ok(PerformanceObserver.supportedEntryTypes.includes("mark"));
assert.ok(PerformanceObserver.supportedEntryTypes.includes("measure"));
assert.ok(PerformanceObserver.supportedEntryTypes.includes("function"));
assert.equal(Object.isExtensible(PerformanceObserver.supportedEntryTypes), false);

// ---------------------------------------------------------------------------
// timerify
// ---------------------------------------------------------------------------

const functionEntries = [];
const functionObserver = new PerformanceObserver((list) => {
    functionEntries.push(...list.getEntries());
});
functionObserver.observe({ entryTypes: ["function"] });

const wrapped = timerify(function add(left, right) {
    return left + right;
});
assert.equal(wrapped.name, "timerified add");
assert.equal(wrapped(2, 3), 5);
await flushObservers();
assert.equal(functionEntries.length, 1);
assert.equal(functionEntries[0].name, "add");
assert.equal(functionEntries[0].entryType, "function");
assert.ok(functionEntries[0].duration >= 0);
assert.deepEqual(Array.from(functionEntries[0].detail), [2, 3]);
assert.equal(
    performance.getEntries().some((entry) => entry.entryType === "function"),
    false,
    "timerify entries are observer-only",
);
functionObserver.disconnect();

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

assert.equal(constants.NODE_PERFORMANCE_GC_MAJOR, 4);
assert.equal(constants.NODE_PERFORMANCE_GC_MINOR, 1);
assert.equal(constants.NODE_PERFORMANCE_GC_WEAKCB, 16);
assert.equal(constants.NODE_PERFORMANCE_GC_FLAGS_SCHEDULE_IDLE, 64);

// ---------------------------------------------------------------------------
// Node exports, prototype shape, and toJSON
// ---------------------------------------------------------------------------

assert.equal(perfHooks.PerformanceResourceTiming, PerformanceResourceTiming);
assert.equal(perfHooks.createHistogram, createHistogram);
assert.equal(perfHooks.createSlidingWindowHistogram, createSlidingWindowHistogram);
assert.equal(perfHooks.eventLoopUtilization, eventLoopUtilization);
assert.equal(perfHooks.importHistogram, importHistogram);
assert.equal(perfHooks.monitorEventLoopDelay, monitorEventLoopDelay);
assert.equal(performance.eventLoopUtilization, eventLoopUtilization);
assert.equal(typeof performance.markResourceTiming, "function");

const performancePrototype = Performance.prototype;
for (const name of [
    "clearResourceTimings",
    "eventLoopUtilization",
    "markResourceTiming",
    "nodeTiming",
    "onresourcetimingbufferfull",
    "setResourceTimingBufferSize",
]) {
    assert.ok(
        Object.getOwnPropertyNames(performancePrototype).includes(name),
        "Performance.prototype." + name,
    );
}
assert.equal(typeof PerformanceMark.prototype.toJSON, "function");
assert.equal(typeof PerformanceMeasure.prototype.toJSON, "function");
assert.deepEqual(Object.keys(new PerformanceMark("json").toJSON()), [
    "name",
    "entryType",
    "startTime",
    "duration",
    "detail",
]);
assert.ok(
    Object.keys(performance.measure("json-measure").toJSON()).includes("detail"),
);

assert.equal(performance.nodeTiming.name, "node");
assert.equal(performance.nodeTiming.entryType, "node");
assert.ok(performance.nodeTiming instanceof PerformanceEntry);
assert.equal(performance.nodeTiming.startTime, 0);
assert.equal(typeof performance.nodeTiming.duration, "number");
assert.equal(performance.onresourcetimingbufferfull, null);

// ---------------------------------------------------------------------------
// Resource timing
// ---------------------------------------------------------------------------

expectCode(
    () => new PerformanceResourceTiming(),
    "ERR_ILLEGAL_CONSTRUCTOR",
    "new PerformanceResourceTiming",
);

const resourceEntries = [];
const resourceObserver = new PerformanceObserver((list) => {
    resourceEntries.push(...list.getEntries());
});
resourceObserver.observe({ entryTypes: ["resource"] });

const timingInfo = {
    startTime: 10,
    endTime: 60,
    redirectStartTime: 10,
    redirectEndTime: 12,
    postRedirectStartTime: 12,
    finalServiceWorkerStartTime: 13,
    finalNetworkRequestStartTime: 14,
    finalNetworkResponseStartTime: 20,
    firstInterimNetworkResponseStartTime: 18,
    finalConnectionTimingInfo: {
        domainLookupStartTime: 12,
        domainLookupEndTime: 13,
        connectionStartTime: 13,
        connectionEndTime: 14,
        secureConnectionStartTime: 13.5,
        ALPNNegotiatedProtocol: "h2",
    },
    encodedBodySize: 100,
    decodedBodySize: 80,
    renderBlocking: true,
};
const resource = performance.markResourceTiming(
    timingInfo,
    "https://example.test/resource",
    "fetch",
    globalThis,
    "",
    { contentType: "text/plain", contentEncoding: "gzip" },
    200,
);
assert.ok(resource instanceof PerformanceResourceTiming);
assert.ok(resource instanceof PerformanceEntry);
assert.equal(resource.name, "https://example.test/resource");
assert.equal(resource.entryType, "resource");
assert.equal(resource.startTime, 10);
assert.equal(resource.duration, 50);
assert.equal(resource.initiatorType, "fetch");
assert.equal(resource.nextHopProtocol, "h2");
assert.equal(resource.workerStart, 13);
assert.equal(resource.redirectStart, 10);
assert.equal(resource.redirectEnd, 12);
assert.equal(resource.fetchStart, 12);
assert.equal(resource.domainLookupStart, 12);
assert.equal(resource.domainLookupEnd, 13);
assert.equal(resource.connectStart, 13);
assert.equal(resource.connectEnd, 14);
assert.equal(resource.secureConnectionStart, 13.5);
assert.equal(resource.requestStart, 14);
assert.equal(resource.finalResponseHeadersStart, 20);
assert.equal(resource.firstInterimResponseStart, 18);
assert.equal(resource.responseStart, 18);
assert.equal(resource.responseEnd, 60);
assert.equal(resource.encodedBodySize, 100);
assert.equal(resource.decodedBodySize, 80);
assert.equal(resource.transferSize, 400);
assert.equal(resource.deliveryType, "");
assert.equal(resource.responseStatus, 200);
assert.equal(resource.renderBlockingStatus, "blocking");
assert.equal(resource.contentType, "text/plain");
assert.equal(resource.contentEncoding, "gzip");
assert.deepEqual(resource.toJSON().name, "https://example.test/resource");
assert.deepEqual(performance.getEntriesByType("resource"), [resource]);
assert.deepEqual(
    performance.getEntriesByName("https://example.test/resource", "resource"),
    [resource],
);
await flushObservers();
assert.deepEqual(resourceEntries, [resource]);
resourceObserver.disconnect();

performance.clearResourceTimings();
assert.equal(performance.getEntriesByType("resource").length, 0);

performance.setResourceTimingBufferSize(1);
let resourceBufferFullEvents = 0;
performance.onresourcetimingbufferfull = () => {
    resourceBufferFullEvents += 1;
};
expectCode(() => performance.setResourceTimingBufferSize(), "ERR_MISSING_ARGS", "size()");
performance.markResourceTiming({ startTime: 1, endTime: 2 }, "a", "fetch", globalThis, "");
performance.markResourceTiming({ startTime: 2, endTime: 3 }, "b", "fetch", globalThis, "");
await new Promise((resolve) => {
    if (typeof setImmediate === "function") setImmediate(resolve);
    else resolve();
});
assert.ok(resourceBufferFullEvents >= 1, "resourcetimingbufferfull");
assert.equal(performance.getEntriesByType("resource").length, 1);
assert.equal(typeof performance.onresourcetimingbufferfull, "function");
performance.onresourcetimingbufferfull = null;
assert.equal(performance.onresourcetimingbufferfull, null);
performance.clearResourceTimings();
performance.setResourceTimingBufferSize(250);

// ---------------------------------------------------------------------------
// Event-loop views
// ---------------------------------------------------------------------------

assert.ok(performance.nodeTiming.duration >= 0);
assert.equal(performance.toJSON().nodeTiming.name, "node");
assert.equal(typeof performance.toJSON().eventLoopUtilization.utilization, "number");

// Without async-io there is no timer-driven loop to start; the event-loop
// views must still exist and report the not-started shape.
if (typeof setTimeout === "function") {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const loopUtilization = performance.eventLoopUtilization();
    assert.ok(loopUtilization.idle > 0, "event loop idle time");
    assert.ok(loopUtilization.active >= 0, "event loop active time");
    assert.ok(loopUtilization.utilization >= 0 && loopUtilization.utilization <= 1);
    const loopDelta = eventLoopUtilization(
        performance.eventLoopUtilization(),
        loopUtilization,
    );
    assert.ok(loopDelta.idle >= 0 && loopDelta.active >= 0);
    assert.ok(performance.nodeTiming.loopStart >= 0);
    assert.ok(performance.nodeTiming.idleTime >= 0);
}

// ---------------------------------------------------------------------------
// Histograms
// ---------------------------------------------------------------------------

const histogram = createHistogram({ lowest: 1, highest: 100, figures: 3 });
assert.equal(histogram.count, 0);
assert.ok(Number.isNaN(histogram.mean));
assert.ok(Number.isNaN(histogram.stddev));
assert.deepEqual([...histogram.percentiles], [[100, 0]]);
histogram.record(10);
histogram.record(20);
histogram.record(30);
histogram.record(1000);
assert.equal(histogram.count, 3);
assert.equal(histogram.exceeds, 1);
assert.equal(histogram.min, 10);
assert.equal(histogram.max, 30);
assert.equal(histogram.mean, 20);
assert.equal(histogram.stddev, Math.sqrt(200 / 3));
assert.deepEqual([...histogram.percentiles], [[0, 10], [50, 20], [75, 30], [100, 30]]);
assert.equal(histogram.percentile(50), 20);
assert.equal(histogram.percentileBigInt(50), 20n);
assert.equal(histogram.cdf(19), 1 / 3);
assert.equal(histogram.countAt(20), 1);
assert.equal(histogram.skewness, 0);
assert.equal(histogram.kurtosis, 0);
assert.equal(histogram.ewmaMean, 0);
assert.equal(histogram.toJSON().count, 3);
expectCode(() => histogram.record(0), "ERR_OUT_OF_RANGE", "record(0)");
expectCode(() => histogram.record(1.5), "ERR_OUT_OF_RANGE", "record(1.5)");
expectCode(() => histogram.percentile(0), "ERR_OUT_OF_RANGE", "percentile(0)");

const serializedHistogram = histogram.export();
assert.ok(serializedHistogram instanceof Uint8Array);
const importedHistogram = importHistogram(serializedHistogram);
assert.equal(importedHistogram.count, histogram.count);
assert.equal(importedHistogram.min, histogram.min);
assert.equal(importedHistogram.max, histogram.max);
assert.deepEqual([...importedHistogram.percentiles], [...histogram.percentiles]);
expectCode(() => importHistogram("nope"), "ERR_INVALID_ARG_TYPE", "importHistogram(string)");

const mergedHistogram = createHistogram({ lowest: 1, highest: 100 });
mergedHistogram.record(5);
mergedHistogram.add(histogram);
assert.equal(mergedHistogram.count, 4);
const subtractedHistogram = createHistogram({ lowest: 1, highest: 100 });
subtractedHistogram.record(5);
subtractedHistogram.record(6);
subtractedHistogram.subtract(mergedHistogram);
assert.equal(subtractedHistogram.count, 1);
const correctedHistogram = createHistogram({ lowest: 1, highest: 1000 });
correctedHistogram.recordCorrected(100, 10);
assert.equal(correctedHistogram.count, 10);

const slidingHistogram = createSlidingWindowHistogram({
    chunks: 2,
    recordsPerChunk: 2,
    lowest: 1,
    highest: 100,
});
slidingHistogram.record(1);
slidingHistogram.record(2);
slidingHistogram.record(3);
assert.equal(slidingHistogram.snapshot().count, 3);
slidingHistogram.reset();
assert.equal(slidingHistogram.snapshot().count, 0);
const timedSlidingHistogram = createSlidingWindowHistogram({
    chunks: 2,
    chunkDuration: 5,
    lowest: 1,
    highest: 100,
});
timedSlidingHistogram.record(4);
assert.equal(timedSlidingHistogram.snapshot().count, 1);

const eventLoopDelay = monitorEventLoopDelay({ resolution: 2 });
assert.equal(eventLoopDelay.enable(), true);
assert.equal(eventLoopDelay.enable(), false);
if (typeof setTimeout === "function") {
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(eventLoopDelay.disable(), true);
    assert.equal(eventLoopDelay.disable(), false);
    assert.ok(eventLoopDelay.count >= 1, "monitorEventLoopDelay samples");
    assert.ok(eventLoopDelay.min >= 1);
} else {
    assert.equal(eventLoopDelay.disable(), true);
    assert.equal(eventLoopDelay.count, 0);
}
