import nativePerf from "njs:native/perf";
const clockNow = nativePerf.now;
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
    const subBucketCountMagnitude = Math.ceil(Math.log2(largestValueWithSingleUnitResolution));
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
    return bitLength(combined) - config.unitMagnitude - (config.subBucketHalfCountMagnitude + 1);
}

function subBucketIndexFor(config, value, bucketIndex) {
    return Math.floor(value / 2 ** (bucketIndex + config.unitMagnitude));
}

function countsIndexFor(config, value) {
    const bucketIndex = bucketIndexFor(config, value);
    const subBucketIndex = subBucketIndexFor(config, value, bucketIndex);
    return (
        (bucketIndex + 1) * config.subBucketHalfCount + (subBucketIndex - config.subBucketHalfCount)
    );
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
    const adjustedBucket = subBucketIndex >= config.subBucketCount ? bucketIndex + 1 : bucketIndex;
    return 2 ** (config.unitMagnitude + adjustedBucket);
}

function highestEquivalentValue(config, value) {
    return lowestEquivalentValue(config, value) + sizeOfEquivalentValueRange(config, value) - 1;
}

function medianEquivalentValue(config, value) {
    return (
        lowestEquivalentValue(config, value) +
        Math.floor(sizeOfEquivalentValueRange(config, value) / 2)
    );
}

function emptyHistogramState(config) {
    return {
        config,
        counts: new Float64Array(config.countsLen),
        totalCount: 0,
        exactCount: 0n,
        resetCount: 0,
        offset: 0,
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
    state.exactCount += BigInt(count);
    state.totalCount = Number(state.exactCount);
    state.buckets = null;
    if (state.maxValue < value) state.maxValue = value;
    if (state.minValue === null || value < state.minValue) state.minValue = value;
    return true;
}

function updateEwma(state, value, count) {
    const halfLife = state.halfLife || 0;
    if (halfLife <= 0) return;
    const threshold = state.threshold || 0;
    if (state.ewmaMean === null) {
        state.ewmaMean = value;
        state.ewmaSecond = value * value;
        state.ewmaError = threshold > 0 && value > threshold ? 1 : 0;
        return;
    }
    const alpha = 1 - Math.pow(0.5, count / halfLife);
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
        if (state.halfLife > 0) updateEwma(state, numeric, count);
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
    state.exactCount = BigInt(total);
    state.buckets = null;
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
export {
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
    medianEquivalentValue,
    sizeOfEquivalentValueRange,
    INT64_MAX,
    MAX_SAFE_INT64,
};
