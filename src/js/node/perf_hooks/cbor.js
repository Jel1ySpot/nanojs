import { histogramConfig, emptyHistogramState, recomputeCounters } from "./hdr.js";
import { invalidArgType, invalidArgValue } from "../errors.js";
import { invalidArgumentValue } from "./errors.js";
const invalid = () => invalidArgValue("data", "histogram", "is invalid");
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
    const bytes = [state.halfLife ? 0xac : 0xab];
    bytes.push(...cborInteger(0), ...cborInteger(1));
    bytes.push(...cborInteger(1), ...cborInteger(state.config.lowest));
    bytes.push(...cborInteger(2), ...cborInteger(state.config.highest));
    bytes.push(...cborInteger(3), ...cborInteger(state.config.figures));
    bytes.push(...cborInteger(4), ...cborInteger(state.exactCount));
    bytes.push(
        ...cborInteger(5),
        ...cborInteger(state.totalCount === 0 ? 9223372036854775807n : state.minValue)
    );
    bytes.push(...cborInteger(6), ...cborInteger(state.maxValue));
    bytes.push(...cborInteger(7), ...cborInteger(state.offset));
    bytes.push(...cborInteger(8), ...cborDouble(1));
    bytes.push(...cborInteger(9), ...cborInteger(state.config.countsLen));
    bytes.push(...cborInteger(10));
    for (const byte of cborArray(pairs)) bytes.push(byte);
    if (state.halfLife) {
        const mean = state.ewmaMean ?? 0;
        bytes.push(
            11,
            0xa5,
            0,
            ...cborDouble(1 - 2 ** (-1 / state.halfLife)),
            1,
            ...cborDouble(mean),
            2,
            ...cborDouble(Math.max(0, (state.ewmaSecond ?? 0) - mean ** 2)),
            3,
            ...cborDouble(state.ewmaError ?? 0),
            4,
            ...cborInteger(state.threshold ?? 0)
        );
    }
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

    function readItem(depth = 0) {
        if (offset >= bytes.length || depth > 3) throw invalid();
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
                    array.push(readItem(depth + 1));
                }
                return array;
            }
            case 5: {
                const map = Object.create(null);
                for (let index = 0; index < Number(length); index += 1) {
                    if (bytes[offset] >> 5 !== 0) throw invalid();
                    const key = readItem(depth + 1);
                    if (Object.hasOwn(map, key)) throw invalid();
                    map[key] = readItem(depth + 1);
                }
                return map;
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

export { exportHistogram };
function uint(value, max = Number.MAX_SAFE_INTEGER) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max)
        throw invalid();
    return value;
}
export function decodeHistogram(data) {
    if (!(data instanceof Uint8Array)) throw invalidArgType("data", "Uint8Array", data);
    const map = cborDecode(data);
    if (!map || Object.getPrototypeOf(map) !== null || (map[0] !== undefined && map[0] !== 1))
        throw invalid();
    const lowest = uint(map[1] ?? 1),
        highest = uint(map[2] ?? Number.MAX_SAFE_INTEGER),
        figures = uint(map[3] ?? 3, 5);
    if (lowest < 1 || highest < 2 * lowest || !figures) throw invalid();
    const config = histogramConfig(lowest, highest, figures);
    if (map[9] !== undefined && map[9] !== config.countsLen) throw invalid();
    const pairs = map[10] ?? [];
    if (!Array.isArray(pairs) || pairs.length % 2) throw invalid();
    const state = emptyHistogramState(config);
    let index = 0,
        total = 0n;
    for (let i = 0; i < pairs.length; i += 2) {
        const delta = uint(pairs[i], config.countsLen - 1);
        index += delta;
        if (index >= config.countsLen || (i && delta === 0)) throw invalid();
        const count = pairs[i + 1];
        if (typeof count !== "bigint") uint(count);
        if (count < 0 || count >= 1n << 63n) throw invalid();
        total += BigInt(count);
        if (total >= 1n << 63n) throw invalid();
        state.counts[index] = Number(count);
    }
    if (
        map[4] !== undefined &&
        ((typeof map[4] !== "number" && typeof map[4] !== "bigint") || BigInt(map[4]) !== total)
    )
        throw invalid();
    recomputeCounters(state);
    state.exactCount = total;
    state.offset = uint(map[7] ?? 0, config.countsLen - 1);
    if (total && map[5] !== undefined) state.minValue = uint(map[5]);
    if (map[6] !== undefined) state.maxValue = uint(map[6]);
    if (map[11] !== undefined) {
        const e = map[11];
        if (!e || Object.getPrototypeOf(e) !== null || !(e[0] > 0 && e[0] <= 1)) throw invalid();
        state.halfLife = -Math.LN2 / Math.log1p(-e[0]);
        state.threshold = uint(e[4] ?? 0);
        if (total) {
            state.ewmaMean = e[1];
            state.ewmaSecond = e[2] + e[1] ** 2;
            state.ewmaError = e[3];
        }
    }
    return state;
}
