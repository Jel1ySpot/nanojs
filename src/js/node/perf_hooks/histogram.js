import nativePerf from "njs:native/perf";
const clockNow = nativePerf.now;
import { invalidArgumentType, invalidArgumentValue, illegalConstructor } from "./errors.js";
import {
    invalidArgType,
    invalidArgValue,
    invalidState,
    invalidThis,
    outOfRange,
} from "../errors.js";
import { validateInteger, validateBoolean, validateNumber, validateObject } from "../validators.js";
import { markedUncloneable, histogramState } from "../../clone_state.js";
import {
    histogramConfig,
    emptyHistogramState,
    recordValue,
    recordInteger,
    recomputeCounters,
    valueAtIndex,
    countsIndexFor,
    lowestEquivalentValue,
    highestEquivalentValue,
    histogramMeanValues,
    histogramPercentile,
    histogramPercentiles,
    histogramCdf,
    histogramCountAt,
    INT64_MAX,
    MAX_SAFE_INT64,
} from "./hdr.js";
import { exportHistogram, decodeHistogram } from "./cbor.js";
import { qrde } from "./qrde.js";
const HISTOGRAM_TOKEN = Symbol("nanojs.perf_hooks.histogram");
const SLIDING_TOKEN = Symbol("nanojs.perf_hooks.sliding-histogram");
const ELD_TOKEN = Symbol("nanojs.perf_hooks.eld-histogram");

const eldState = new WeakMap();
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

    [Symbol.for("nodejs.util.inspect.custom")](depth, options, inspect) {
        if (depth !== null && depth < 0) return "[" + this.constructor.name + "]";
        return "Histogram " + inspect({ ...this.toJSON(), percentiles: this.percentiles }, options);
    }
    get resetCount() {
        return readState(this).resetCount;
    }
    snapshot() {
        const state = readState(this);
        return new Histogram(HISTOGRAM_TOKEN, {
            ...state,
            counts: state.counts.slice(),
            buckets: null,
        });
    }
    diff(previous) {
        const a = readState(this);
        if (!histogramState.has(previous)) throw invalidArgType("previous", "Histogram", previous);
        const b = readState(previous);
        if (
            a.offset !== b.offset ||
            ["lowest", "highest", "figures"].some((k) => a.config[k] !== b.config[k])
        )
            throw invalidArgValue("previous", previous, "has an incompatible histogram layout");
        if (a.resetCount !== b.resetCount) throw invalidState("Histogram has been reset");
        const delta = emptyHistogramState(a.config);
        delta.exceeds = a.exceeds - b.exceeds;
        if (delta.exceeds < 0) throw invalidArgValue("previous", previous);
        for (let i = 0; i < a.counts.length; i++) {
            const count = a.counts[i] - b.counts[i];
            if (count < 0) throw invalidArgValue("previous", previous);
            delta.counts[i] = count;
        }
        recomputeCounters(delta);
        return new Histogram(HISTOGRAM_TOKEN, delta);
    }
    ksTest(other) {
        const a = readState(this);
        if (!histogramState.has(other)) throw invalidArgType("other", "Histogram", other);
        const b = readState(other);
        if (!a.totalCount || !b.totalCount) return 0;
        let i = 0,
            j = 0,
            left = 0,
            right = 0,
            distance = 0;
        while (i < a.counts.length || j < b.counts.length) {
            while (i < a.counts.length && !a.counts[i]) i++;
            while (j < b.counts.length && !b.counts[j]) j++;
            if (i === a.counts.length && j === b.counts.length) break;
            const x = i === a.counts.length ? Infinity : valueAtIndex(a.config, i),
                y = j === b.counts.length ? Infinity : valueAtIndex(b.config, j);
            if (x <= y) left += a.counts[i++];
            if (y <= x) right += b.counts[j++];
            distance = Math.max(distance, Math.abs(left / a.totalCount - right / b.totalCount));
        }
        return distance;
    }
    qrde(options) {
        return qrde(readState(this), options);
    }
    get count() {
        return readState(this).totalCount;
    }

    get countBigInt() {
        return readState(this).exactCount;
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
        const third =
            moments.sum3 / state.totalCount -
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
        const fourth =
            moments.sum4 / state.totalCount -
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
        state.resetCount++;
        state.exactCount = 0n;
        state.buckets = null;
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
        if (!state.deltaStarted) {
            state.deltaStarted = true;
            state.lastDelta = now;
            return;
        }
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
        state.resetCount++;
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
        throw outOfRange("options.highest", ">= 2 * options.lowest (" + 2 * lowest + ")", highest);
    }
    validateInteger(figures, "options.figures", 1, 5);
    return { lowest, highest, figures };
}

function createHistogram(options = {}) {
    validateObject(options, "options");
    const lowestOption = options.lowest === undefined ? 1 : options.lowest;
    const highestOption = options.highest === undefined ? Number.MAX_SAFE_INTEGER : options.highest;
    const figuresOption = options.figures === undefined ? 3 : options.figures;
    const bounds = validateHistogramOptions(lowestOption, highestOption, figuresOption);
    const halfLife = options.halfLife === undefined ? 0 : options.halfLife;
    const threshold = options.threshold === undefined ? 0 : options.threshold;
    validateNumber(halfLife, "options.halfLife");
    if (halfLife < 0) throw outOfRange("options.halfLife", ">= 0", halfLife);
    validateNumber(threshold, "options.threshold");
    if (threshold < 0) throw outOfRange("options.threshold", ">= 0", threshold);

    const state = emptyHistogramState(
        histogramConfig(bounds.lowest, bounds.highest, bounds.figures)
    );
    state.halfLife = halfLife;
    state.threshold = threshold;
    return new RecordableHistogram(HISTOGRAM_TOKEN, state);
}
const slidingState = new WeakMap();

function rotateSlidingWindow(state) {
    state.chunks.push(state.current);
    if (state.chunks.length >= state.chunksLimit) state.chunks.shift();
    state.current = emptyHistogramState(state.config);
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
        state.current = emptyHistogramState(state.config);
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
    else if (state.recordsInChunk >= state.recordsPerChunk) rotateSlidingWindow(state);
    recordInteger(state.current, value);
    state.recordsInChunk++;
}

class SlidingWindowHistogram {
    constructor(token, state) {
        if (token !== SLIDING_TOKEN) throw illegalConstructor();
        slidingState.set(this, state);
        markedUncloneable.add(this);
    }

    record(value) {
        const state = slidingState.get(this);
        if (state === undefined) throw invalidThis("SlidingWindowHistogram");
        if (typeof value === "bigint") {
            if (value < 1n || value >= 1n << 63n)
                throw outOfRange("val", ">= 1 && <= 9007199254740991", value);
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
        state.current = emptyHistogramState(state.config);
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
            merged.exactCount += chunk.exactCount;
            merged.exceeds += chunk.exceeds;
            if (
                chunk.minValue !== null &&
                (merged.minValue === null || chunk.minValue < merged.minValue)
            ) {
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
        options.figures === undefined ? 3 : options.figures
    );
    const timeBased = options.chunkDuration !== undefined;
    const countBased = options.recordsPerChunk !== undefined;
    if (timeBased === countBased) {
        throw invalidArgumentValue(
            "options",
            'must specify exactly one of "chunkDuration" or "recordsPerChunk"'
        );
    }

    let chunkDuration = 0;
    let recordsPerChunk = 0;
    if (timeBased) {
        validateInteger(options.chunkDuration, "options.chunkDuration", 1, 18446744073709);
        chunkDuration = options.chunkDuration;
    } else {
        validateInteger(
            options.recordsPerChunk,
            "options.recordsPerChunk",
            1,
            Number.MAX_SAFE_INTEGER
        );
        recordsPerChunk = options.recordsPerChunk;
    }

    const config = histogramConfig(bounds.lowest, bounds.highest, bounds.figures);
    const state = {
        config,
        chunks: [],
        current: emptyHistogramState(config),
        chunksLimit: chunks,
        timeBased,
        chunkDuration,
        recordsPerChunk,
        recordsInChunk: 0,
        chunkStart: clockNow(),
    };
    return new SlidingWindowHistogram(SLIDING_TOKEN, state);
}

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
    const samplePerIteration =
        options.samplePerIteration === undefined ? false : options.samplePerIteration;
    const resolution = options.resolution === undefined ? 10 : options.resolution;
    validateBoolean(samplePerIteration, "options.samplePerIteration");
    validateInteger(resolution, "options.resolution", 1);

    const state = emptyHistogramState(histogramConfig(1, Number.MAX_SAFE_INTEGER, 3));
    return new ELDHistogram(ELD_TOKEN, state, {
        enabled: false,
        resolution,
        samplePerIteration,
    });
}

function importHistogram(data) {
    return new RecordableHistogram(HISTOGRAM_TOKEN, decodeHistogram(data));
}
const shared = new Map();
const ids = new WeakMap();
let nextId = 0;
const realm = Math.random().toString(36);
const cleanup = new FinalizationRegistry((id) => shared.delete(id));
export function describeHistogram(value) {
    const state = readState(value);
    let id = ids.get(state);
    if (!id) {
        id = realm + ":" + nextId++;
        ids.set(state, id);
        shared.set(id, new WeakRef(state));
        cleanup.register(state, id);
    }
    return [
        id,
        value instanceof RecordableHistogram,
        exportHistogram(state).toBase64(),
        state.resetCount,
        state.exceeds,
    ];
}
export function restoreHistogram([id, writable, data, resetCount, exceeds]) {
    let state = shared.get(id)?.deref();
    if (!state) {
        state = decodeHistogram(Uint8Array.fromBase64(data));
        state.resetCount = resetCount;
        state.exceeds = exceeds;
    }
    const Type = writable ? RecordableHistogram : Histogram;
    return new Type(HISTOGRAM_TOKEN, state);
}
export {
    createHistogram,
    createSlidingWindowHistogram,
    importHistogram,
    monitorEventLoopDelay,
    RecordableHistogram,
};
