import codec from "../../codec.js";
import { getBuiltin } from "../../registry.js";
import urlClasses from "../../url.js";
import { Buffer } from "../buffer.js";
import { invalidArgValue, invalidArgType, outOfRange } from "../errors.js";
import {
    validateInteger,
    validateInt32,
    validateUint32,
    validateBoolean,
    validateObject,
    validateOneOf,
} from "../validators.js";

export function toPath(value, name = "path") {
    if (value instanceof urlClasses.URL) value = getBuiltin("node:url").fileURLToPath(value);
    const bytes = value instanceof Uint8Array;
    if (!bytes && typeof value !== "string")
        throw invalidArgType(name, ["string", "Buffer", "URL"], value);
    if (value.includes(bytes ? 0 : "\0"))
        throw invalidArgValue(
            name,
            value,
            "must be a string, Uint8Array, or URL without null bytes"
        );
    return bytes ? codec.decodeBytes(value, "utf8") : value;
}
export function optionEncoding(options, fallback) {
    if (options == null) return fallback;
    if (typeof options !== "object" && typeof options !== "string")
        throw invalidArgType("options", ["string", "object"], options);
    const enc = typeof options === "string" ? options : options.encoding;
    if (!enc) return fallback;
    if (enc === "buffer") return enc;
    if (!Buffer.isEncoding(enc)) throw invalidArgValue("encoding", enc, "is invalid encoding");
    return codec.normalizeEncoding(enc);
}
export function encodeName(name, encoding) {
    if (encoding === "utf8" && typeof name === "string") return name;
    const bytes = Buffer.from(name);
    return encoding === "buffer" ? bytes : bytes.toString(encoding);
}
export function descriptor(fd) {
    validateInt32(fd, "fd", 0);
    return fd;
}
export function owner(value, name) {
    validateInteger(value, name, -1, 0xffffffff);
    return value >>> 0;
}
export function modeBits(mode, def) {
    if (mode == null && def !== undefined) return def;
    if (typeof mode === "string") {
        if (!/^[0-7]+$/.test(mode))
            throw invalidArgValue(
                "mode",
                mode,
                "must be a 32-bit unsigned integer or an octal string"
            );
        mode = parseInt(mode, 8);
    }
    validateUint32(mode, "mode");
    return mode;
}
export function mkdirResult(created) {
    return created == null ? undefined : getBuiltin("node:path").toNamespacedPath(created);
}
export function mkdirOptions(options) {
    if (options == null) return { recursive: false, mode: 0o777 };
    if (typeof options === "number" || typeof options === "string")
        return { mode: modeBits(options), recursive: false };
    validateObject(options, "options");
    const { recursive = false, mode } = options;
    validateBoolean(recursive, "options.recursive");
    return { recursive, mode: modeBits(mode, 0o777) };
}
const openFlags = new Set([
    "r",
    "r+",
    "rs",
    "rs+",
    "sr",
    "sr+",
    "w",
    "w+",
    "wx",
    "wx+",
    "xw",
    "xw+",
    "a",
    "a+",
    "ax",
    "ax+",
    "xa",
    "xa+",
    "as",
    "as+",
    "sa",
    "sa+",
]);
let warnedTemplate = false;
export function tempPrefix(prefix) {
    const text = toPath(prefix, "prefix");
    if (!warnedTemplate && text.endsWith("X")) {
        warnedTemplate = true;
        process.emitWarning(
            "mkdtemp() templates ending with X are not portable. For details see: https://nodejs.org/api/fs.html"
        );
    }
    return text;
}
export function symlinkType(type) {
    if (type != null) validateOneOf(type, "type", ["file", "dir", "junction"]);
}
export function truncateLength(length = 0) {
    validateInteger(length, "len");
    return Math.max(0, length);
}
export function flagsFor(flags) {
    if (flags == null) return "r";
    if (typeof flags === "number") validateInt32(flags, "flags");
    else if (!openFlags.has(flags)) throw invalidArgValue("flags", flags);
    return flags;
}
export function asView(value, name) {
    if (value instanceof Uint8Array) return value;
    if (ArrayBuffer.isView(value))
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    throw invalidArgType(name, ["Buffer", "TypedArray", "DataView"], value);
}
export function fileBytes(value, encoding, name = "data") {
    if (typeof value === "string") return Buffer.from(value, encoding);
    if (!ArrayBuffer.isView(value))
        throw invalidArgType(name, ["string", "Buffer", "TypedArray", "DataView"], value);
    return asView(value, name);
}
export function normalizeOffset(offset, length, size, readBuffer) {
    offset ??= 0;
    validateInteger(offset, "offset", 0);
    length ??= size - offset;
    if (readBuffer !== undefined) {
        length |= 0;
        if (length < 0) throw outOfRange("length", ">= 0", length);
    }
    if (readBuffer !== undefined && length > 0 && !size)
        throw invalidArgValue("buffer", readBuffer, "is empty and cannot be written");
    if (readBuffer === undefined && offset > size) throw outOfRange("offset", "<= " + size, offset);
    validateInteger(length, "length", 0);
    if (length > size - offset) throw outOfRange("length", "<= " + (size - offset), length);
    return { offset, length };
}
export function normalizePosition(position, length = 0) {
    if (position == null) return -1;
    if (typeof position === "bigint") {
        const max = (1n << 63n) - 1n - BigInt(length);
        if (position < -1n || position > max)
            throw outOfRange("position", ">= -1 && <= " + max, position);
        if (position > BigInt(Number.MAX_SAFE_INTEGER)) return position;
    } else if (typeof position === "number") validateInteger(position, "position", -1);
    else throw invalidArgType("position", ["integer", "bigint"], position);
    return Number(position);
}
