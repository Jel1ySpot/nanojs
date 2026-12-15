import codec from "../../codec.js";
import bridge from "njs:native/registry";
import { invalidArgType } from "../errors.js";

function search(buffer, value, offset, encoding, backwards, charset) {
    if (!ArrayBuffer.isView(buffer))
        throw invalidArgType("buffer", ["Buffer", "TypedArray", "DataView"], buffer);
    if (typeof encoding === "number") {
        buffer = buffer.subarray(0, Math.max(0, encoding));
        encoding = charset;
    }
    if (typeof offset === "string") {
        encoding = offset;
        offset = undefined;
    }
    let start = Number(offset);
    if (Number.isNaN(start)) start = backwards ? buffer.length : 0;
    start = Math.trunc(start);
    if (start < 0) start += buffer.length;
    if (typeof value === "number") {
        if (backwards && start < 0) return -1;
        const method = backwards ? Uint8Array.prototype.lastIndexOf : Uint8Array.prototype.indexOf;
        return method.call(buffer, value & 255, Math.max(0, start));
    }
    if (typeof encoding !== "string") encoding = undefined;
    const text = typeof value === "string";
    if (!text && !(value instanceof Uint8Array))
        throw invalidArgType("value", ["number", "string", "Buffer", "Uint8Array"], value);
    const needle = text ? codec.encodeString(value, encoding || "utf8") : value;
    if (!needle.length) return Math.max(0, Math.min(start, buffer.length));
    const wide = /^(?:ucs-?2|utf-?16le)$/i.test(encoding);
    const width = wide ? 2 : 1;
    const size = needle.length - (needle.length % width);
    if (size === 0 || size > buffer.length) return -1;
    const limit = buffer.length - size;
    let cursor = backwards ? Math.min(limit, start) : Math.max(0, start);
    if (wide) cursor = 2 * (backwards ? Math.floor(cursor / 2) : Math.ceil(cursor / 2));
    if (cursor < 0 || cursor > limit) return -1;
    if (!wide) return bridge.findBytes(buffer, needle, cursor, backwards);
    const find = backwards ? Uint8Array.prototype.lastIndexOf : Uint8Array.prototype.indexOf;
    const step = backwards ? -1 : 1;
    while (cursor >= 0 && cursor <= limit) {
        const i = find.call(buffer, needle[0], cursor);
        if (i < 0 || i > limit) return -1;
        if (i % width === 0) {
            let j = 1;
            while (j < size && buffer[i + j] === needle[j]) j++;
            if (j === size) return i;
        }
        cursor = i + step;
    }
    return -1;
}
export function indexOf(value, offset, encoding, charset) {
    return search(this, value, offset, encoding, false, charset);
}
export function lastIndexOf(value, offset, encoding, charset) {
    return search(this, value, offset, encoding, true, charset);
}
export function includes(value, offset, encoding, charset) {
    return search(this, value, offset, encoding, false, charset) !== -1;
}
