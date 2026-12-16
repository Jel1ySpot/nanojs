import native from "njs:native/perf";
import { validateObject, validateInteger, validateBoolean, validateNumber } from "../validators.js";
import { invalidArgValue, invalidArgType, outOfRange } from "../errors.js";
import { valueAtIndex, medianEquivalentValue, sizeOfEquivalentValueRange } from "./hdr.js";
function recorded(state) {
    const data = [];
    const { config, counts } = state;
    for (let i = 0; i < counts.length; i++) {
        if (!counts[i]) continue;
        const value = valueAtIndex(config, i);
        data.push(
            medianEquivalentValue(config, value),
            sizeOfEquivalentValueRange(config, value),
            counts[i]
        );
    }
    return data;
}
export function qrde(state, options = {}) {
    validateObject(options, "options");
    const { cache = false, dequantize = "hdr", bins = 100 } = options;
    validateBoolean(cache, "options.cache");
    if (!["none", "hdr", "all"].includes(dequantize))
        throw invalidArgValue("options.dequantize", dequantize);
    let probabilities = options.probabilities;
    if (probabilities === undefined) {
        validateInteger(bins, "options.bins", 1, 1000);
        probabilities = Array.from({ length: bins + 1 }, (_, i) => i / bins);
    } else {
        if (options.bins !== undefined) throw invalidArgValue("options.bins", bins);
        if (!Array.isArray(probabilities) && !(probabilities instanceof Float64Array))
            throw invalidArgType("options.probabilities", ["Array", "Float64Array"], probabilities);
        if (probabilities.length > 1001)
            throw outOfRange("options.probabilities.length", "<= 1001", probabilities.length);
        probabilities = Array.from(probabilities);
        for (let i = 0; i < probabilities.length; i++) {
            const p = probabilities[i];
            validateNumber(p, "options.probabilities[" + i + "]", 0, 1);
            if (i && p <= probabilities[i - 1])
                throw invalidArgValue("options.probabilities", probabilities);
        }
        if (probabilities[0] !== 0 || probabilities.at(-1) !== 1)
            throw invalidArgValue("options.probabilities", probabilities);
    }
    const data = cache ? (state.buckets ??= recorded(state)) : recorded(state);
    const count = state.exactCount;
    return Promise.resolve(native.qrde(data, probabilities, dequantize)).then((values) => {
        const quantiles = Float64Array.from(values);
        let corrections = 0;
        const densities = new Float64Array(Math.max(0, values.length - 1));
        for (let i = 1; i < values.length; i++) {
            if (quantiles[i] < quantiles[i - 1]) {
                quantiles[i] = quantiles[i - 1];
                corrections++;
            }
            densities[i - 1] =
                (probabilities[i] - probabilities[i - 1]) / (quantiles[i] - quantiles[i - 1]);
        }
        return {
            __proto__: null,
            probabilities: Float64Array.from(probabilities),
            quantiles,
            densities,
            count,
            bucketCount: data.length / 3,
            corrections,
            dequantize,
        };
    });
}
