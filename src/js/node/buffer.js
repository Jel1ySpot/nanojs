import { registerViewFactory } from "../streams/views.js";
import { callableConstructor } from "./compat_helpers.js";
import codec from "../codec.js";
import { Blob, File, resolveObjectURL } from "../blob.js";
import { codedError, invalidArgType, outOfRange } from "./errors.js";
import { validateInteger, validateString, validateArray } from "./validators.js";
import { markedUntransferable } from "../clone_state.js";
import bridge from "njs:native/registry";
import stack from "njs:native/stack";
import runtime from "njs:native/runtime";
import nativeCodec from "njs:native/codec";
import { installNumericMethods } from "./buffer/rw.js";
import { indexOf, lastIndexOf, includes } from "./buffer/search.js";

const maxLength = 0x7fffffff;
const typedLength = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(Uint8Array.prototype),
    "length"
).get;
let pool,
    cursor = 0;
function allocate(size) {
    const capacity = Buffer.poolSize;
    if (!size || size >= capacity / 2) return new Buffer(size);
    if (!pool || cursor + size > pool.byteLength) {
        pool = new ArrayBuffer(capacity);
        markedUntransferable.add(pool);
        bridge.protectBuffer(pool);
        cursor = 0;
    }
    const output = new Buffer(pool, cursor, size);
    cursor += Math.ceil(size / 8) * 8;
    return output;
}
function isBacking(value) {
    if (!value || typeof value !== "object") return false;
    if (
        !(value instanceof ArrayBuffer) &&
        !(typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)
    )
        return false;
    try {
        const proto =
            value instanceof ArrayBuffer ? ArrayBuffer.prototype : SharedArrayBuffer.prototype;
        Object.getOwnPropertyDescriptor(proto, "byteLength").get.call(value);
        return true;
    } catch (error) {
        if (error instanceof TypeError) return false;
        throw error;
    }
}
function validateBytes(value, name) {
    if (!(value instanceof Uint8Array)) throw invalidArgType(name, ["Buffer", "Uint8Array"], value);
}
function copyOffset(value, name, defaultValue = 0) {
    const number = Number(value);
    if (!Number.isFinite(number)) return defaultValue;
    const result = Math.floor(number);
    if (result < 0) throw outOfRange(name, ">= 0", result);
    return result;
}
class Buffer extends Uint8Array {
    static get [Symbol.species]() {
        return Buffer;
    }
    constructor(value, encodingOrOffset, length) {
        if (typeof value === "number") {
            if (typeof encodingOrOffset === "string")
                throw invalidArgType("string", "string", value);
            if (value > maxLength)
                throw codedError(
                    "ERR_MEMORY_ALLOCATION_FAILED",
                    "Array buffer allocation failed",
                    RangeError
                );
            super(value);
        } else if (isBacking(value)) {
            const start = Number(encodingOrOffset) || 0;
            if (start > value.byteLength) throw bufferOutOfBounds("offset");
            const size = length === undefined ? undefined : Math.max(0, Number(length) || 0);
            if (size > value.byteLength - start) throw bufferOutOfBounds("length");
            super(value, start, size);
        } else return Buffer.from(value, encodingOrOffset, length);
    }
    static from(value, encodingOrOffset, length) {
        let source = value;
        if (typeof value === "string") {
            const encoding = (typeof encodingOrOffset === "string" && encodingOrOffset) || "utf8";
            source = codec.encodeString(value, encoding);
        } else if (isBacking(value)) return new Buffer(value, encodingOrOffset, length);
        else if (value !== null && typeof value === "object") {
            if (typeof value.valueOf === "function") {
                const primitive = value.valueOf();
                if (
                    primitive !== value &&
                    primitive != null &&
                    (typeof primitive === "object" || typeof primitive === "string")
                )
                    return Buffer.from(primitive, encodingOrOffset, length);
            }
            if (value.type === "Buffer" && Array.isArray(value.data)) source = value.data;
            else if ("length" in value || isBacking(value.buffer)) source = value;
            else if (typeof value[Symbol.toPrimitive] === "function") {
                const primitive = value[Symbol.toPrimitive]("string");
                if (typeof primitive === "string") return Buffer.from(primitive, encodingOrOffset);
                source = null;
            } else source = null;
        } else source = null;
        if (source === null)
            throw invalidArgType(
                "first argument",
                ["string", "Buffer", "ArrayBuffer", "Array", "an Array-like Object"],
                value
            );
        const size =
            typeof source.length === "number" ? Math.max(0, Math.trunc(source.length) || 0) : 0;
        const output = allocate(size);
        if (size) output.set(source);
        return output;
    }
    static byteLength(value, encoding) {
        if (ArrayBuffer.isView(value) || isBacking(value)) return value.byteLength;
        if (typeof value !== "string")
            throw invalidArgType("string", ["string", "Buffer", "ArrayBuffer"], value);
        if (!Buffer.isEncoding(encoding)) encoding = "utf8";
        switch (codec.normalizeEncoding(encoding)) {
            case "ascii":
            case "latin1":
                return value.length;
            case "utf16le":
                return value.length * 2;
            case "hex":
                return value.length >>> 1;
            case "base64":
            case "base64url":
                return Math.floor((value.replace(/={1,2}$/, "").length * 3) / 4);
            default:
                return codec.encodeString(value, "utf8").length;
        }
    }
    static stringLength(value, encoding = "utf8") {
        const view = byteInput(value);
        validateString(encoding, "encoding");
        switch (codec.normalizeEncoding(encoding)) {
            case "ascii":
            case "latin1":
                return view.length;
            case "utf16le":
                return view.length >>> 1;
            case "hex":
                return view.length * 2;
            case "base64":
                return Math.ceil(view.length / 3) * 4;
            case "base64url":
                return Math.ceil((view.length * 4) / 3);
            default:
                return nativeCodec.stringLength(view);
        }
    }
    static concat(list, totalLength) {
        validateArray(list, "list");
        if (!list.length) return new Buffer(0);
        if (totalLength !== undefined) validateInteger(totalLength, "length", 0, maxLength);
        let size = 0;
        for (let i = 0; i < list.length; i++) {
            validateBytes(list[i], "list[" + i + "]");
            size += typedLength.call(list[i]);
        }
        const output = allocate(totalLength ?? size);
        let offset = 0;
        for (const item of list) {
            if (offset >= output.length) break;
            const length = typedLength.call(item);
            const count = Math.min(length, output.length - offset);
            output.set(count === length ? item : item.subarray(0, count), offset);
            offset += count;
        }
        if (offset < output.length) output.fill(0, offset);
        return output;
    }
    static isBuffer(value) {
        return value instanceof Buffer;
    }
    static isEncoding(encoding) {
        return (
            typeof encoding === "string" &&
            /^(?:utf-?8|ucs-?2|utf-?16le|latin1|binary|ascii|base64(?:url)?|hex)$/i.test(encoding)
        );
    }
    static compare(left, right) {
        validateBytes(left, "buf1");
        validateBytes(right, "buf2");
        return Buffer.prototype.compare.call(left, right);
    }
    toString(encoding = "utf8", start = 0, end = this.length) {
        start = Math.max(0, Math.trunc(start) || 0);
        end = Math.min(this.length, Math.trunc(end) || 0);
        if (end <= start) return "";
        return codec.decodeBytes(this, String(encoding), start, end);
    }
    toJSON() {
        return { type: "Buffer", data: Array.from(this) };
    }
    equals(other) {
        validateBytes(other, "otherBuffer");
        return this === other || (this.length === other.length && bridge.equalBytes(this, other));
    }
    compare(target, targetStart = 0, targetEnd, sourceStart = 0, sourceEnd = this.length) {
        validateBytes(target, "target");
        if (targetEnd === undefined) targetEnd = target.length;
        validateInteger(targetStart, "targetStart", 0);
        validateInteger(targetEnd, "targetEnd", 0, target.length);
        validateInteger(sourceStart, "sourceStart", 0);
        validateInteger(sourceEnd, "sourceEnd", 0, this.length);
        const left = Math.max(0, sourceEnd - sourceStart),
            right = Math.max(0, targetEnd - targetStart);
        for (let i = 0; i < Math.min(left, right); i++)
            if (this[sourceStart + i] !== target[targetStart + i])
                return this[sourceStart + i] < target[targetStart + i] ? -1 : 1;
        return Math.sign(left - right);
    }
    copy(target, targetStart = 0, sourceStart = 0, sourceEnd = this.length) {
        validateBytes(this, "source");
        if (!ArrayBuffer.isView(target))
            throw invalidArgType("target", ["Buffer", "Uint8Array"], target);
        if (!(target instanceof Uint8Array))
            target = new Uint8Array(target.buffer, target.byteOffset, target.byteLength);
        const destination = copyOffset(targetStart, "targetStart");
        const start = copyOffset(sourceStart, "sourceStart");
        if (start > this.length)
            throw outOfRange("sourceStart", ">= 0 && <= " + this.length, start);
        const end = copyOffset(sourceEnd, "sourceEnd", this.length);
        const count = Math.min(end - start, this.length - start, target.length - destination);
        if (count <= 0) return 0;
        target.set(this.subarray(start, start + count), destination);
        return count;
    }
    fill(value, start = 0, end = this.length, encoding = "utf8") {
        if (typeof start === "string") {
            encoding = start;
            start = 0;
            end = this.length;
        } else if (typeof end === "string") {
            encoding = end;
            end = this.length;
        }
        validateInteger(start, "offset", 0);
        validateInteger(end, "end", 0, this.length);
        if (end <= start) return this;
        if (typeof value !== "string" && !ArrayBuffer.isView(value))
            return Uint8Array.prototype.fill.call(this, value, start, end);
        const bytes =
            typeof value === "string"
                ? codec.encodeString(value, encoding)
                : codec.bytesFrom(value);
        if (bytes.length < 2)
            return Uint8Array.prototype.fill.call(this, bytes[0] ?? 0, start, end);
        const size = Math.min(end - start, bytes.length);
        this.set(bytes.subarray(0, size), start);
        for (let n = size; n < end - start; n *= 2)
            this.copyWithin(start + n, start, Math.min(start + n, end - n));
        return this;
    }
    write(string, offset = 0, length, encoding = "utf8") {
        validateString(string, "string");
        if (typeof offset === "string" && length === undefined) {
            encoding = offset;
            offset = 0;
        } else if (typeof length === "string") {
            encoding = length;
            length = undefined;
        }
        validateInteger(offset, "offset", 0, this.length);
        if (length !== undefined) validateInteger(length, "length", 0, this.length);
        return encodingWrite(
            this,
            string,
            offset,
            Math.min(length ?? this.length, this.length - offset),
            encoding || "utf8"
        );
    }
}

// Node installs Buffer methods by assignment. Consumers copy these enumerable
// properties when wrapping the constructor or its prototype.
for (const target of [Buffer, Buffer.prototype]) {
    for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(target))) {
        if (name !== "constructor" && typeof descriptor.value === "function") {
            Object.defineProperty(target, name, { enumerable: true });
        }
    }
}
const MAX_SAFE = 9007199254740991;

function checkSize(size, name) {
    if (typeof size !== "number") {
        throw invalidArgType(name, "of type number", size);
    }
    if (!Number.isFinite(size) || size < 0 || size > MAX_SAFE) {
        throw outOfRange(name, ">= 0 && <= 9007199254740991", size);
    }
    return Math.trunc(size);
}

function swap(buffer, width, bits) {
    if (buffer.length % width !== 0) {
        const error = new RangeError("Buffer size must be a multiple of " + bits + "-bits");
        error.code = "ERR_INVALID_BUFFER_SIZE";
        throw error;
    }
    for (let start = 0; start < buffer.length; start += width) {
        for (let left = 0, right = width - 1; left < right; left += 1, right -= 1) {
            const temporary = buffer[start + left];
            buffer[start + left] = buffer[start + right];
            buffer[start + right] = temporary;
        }
    }
    return buffer;
}

Buffer.alloc = function alloc(size, fill, encoding) {
    const buffer = new Buffer(checkSize(size, "size"));
    if (fill !== undefined && fill !== 0) {
        buffer.fill(fill, 0, buffer.length, encoding);
    }
    return buffer;
};

Buffer.allocUnsafe = function allocUnsafe(size) {
    return allocate(checkSize(size, "size"));
};

Buffer.allocUnsafeSlow = function allocUnsafeSlow(size) {
    return new Buffer(checkSize(size, "size"));
};

function SlowBuffer(size) {
    const numeric = Number(size);
    const length = Number.isFinite(numeric) ? Math.max(0, Math.trunc(numeric)) : 0;
    return Buffer.allocUnsafe(length);
}
SlowBuffer.prototype = Buffer.prototype;

installNumericMethods(Buffer);

Buffer.prototype.swap16 = function swap16() {
    return swap(this, 2, 16);
};
Buffer.prototype.swap32 = function swap32() {
    return swap(this, 4, 32);
};
Buffer.prototype.swap64 = function swap64() {
    return swap(this, 8, 64);
};

Buffer.prototype.indexOf = indexOf;
Buffer.prototype.lastIndexOf = lastIndexOf;
Buffer.prototype.includes = includes;

// ---------------------------------------------------------------------------
// Node's Buffer views, legacy encoding helpers, and inspection
// ---------------------------------------------------------------------------

const nativeSubarray = Uint8Array.prototype.subarray;

Buffer.prototype.slice = function slice(start, end) {
    return this.subarray(start, end);
};

Buffer.prototype.subarray = function subarray(start, end) {
    const view = nativeSubarray.call(this, start, end);
    return view instanceof Buffer
        ? view
        : new Buffer(view.buffer, view.byteOffset, view.byteLength);
};

Object.defineProperties(Buffer.prototype, {
    offset: {
        enumerable: true,
        configurable: false,
        get: function offset() {
            return this instanceof Buffer ? this.byteOffset : undefined;
        },
    },
    parent: {
        enumerable: true,
        configurable: false,
        get: function parent() {
            return this instanceof Buffer ? this.buffer : undefined;
        },
    },
});

Buffer.prototype.toLocaleString = Buffer.prototype.toString;

function toIndex(value) {
    return Number(value) >>> 0;
}

function indexOutOfRange() {
    const error = new RangeError("Index out of range");
    error.code = "ERR_OUT_OF_RANGE";
    return error;
}

function bufferOutOfBounds(name) {
    const error = new RangeError('"' + name + '" is outside of buffer bounds');
    error.code = "ERR_BUFFER_OUT_OF_BOUNDS";
    return error;
}

function encodingSlice(buffer, encoding, start, end) {
    const first = start === undefined ? 0 : toIndex(start);
    const last = end === undefined ? buffer.length : toIndex(end);
    if (first > buffer.length) throw indexOutOfRange();
    if (last > buffer.length) throw indexOutOfRange();
    if (last <= first) return "";
    return codec.decodeBytes(buffer, encoding, first, last);
}

function encodingWrite(buffer, string, offset, length, encoding) {
    if (typeof string !== "string") {
        const error = new TypeError("argument must be a string");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const start = offset === undefined ? 0 : toIndex(offset);
    if (start > buffer.length) throw bufferOutOfBounds("offset");
    const count = length === undefined ? buffer.length - start : toIndex(length);
    if (count > buffer.length - start) throw bufferOutOfBounds("length");
    const normalized = codec.normalizeEncoding(encoding);
    const bytes = codec.encodeString(string, normalized);
    let written = Math.min(bytes.length, count);
    if (normalized === "utf16le") written -= written % 2;
    if (normalized === "utf8" && written < bytes.length)
        while (written && (bytes[written] & 0xc0) === 0x80) written--;
    buffer.set(bytes.subarray(0, written), start);
    return written;
}

const SLICE_ENCODINGS = {
    asciiSlice: "ascii",
    base64Slice: "base64",
    base64urlSlice: "base64url",
    hexSlice: "hex",
    latin1Slice: "latin1",
    ucs2Slice: "utf16le",
    utf8Slice: "utf8",
};

for (const name of Object.keys(SLICE_ENCODINGS)) {
    const encoding = SLICE_ENCODINGS[name];
    Buffer.prototype[name] = function encodingSliceMethod(start, end) {
        return encodingSlice(this, encoding, start, end);
    };
}

const WRITE_ENCODINGS = {
    asciiWrite: "ascii",
    base64Write: "base64",
    base64urlWrite: "base64url",
    hexWrite: "hex",
    latin1Write: "latin1",
    ucs2Write: "utf16le",
    utf8Write: "utf8",
};

for (const name of Object.keys(WRITE_ENCODINGS)) {
    const encoding = WRITE_ENCODINGS[name];
    Buffer.prototype[name] = function encodingWriteMethod(string, offset, length) {
        return encodingWrite(this, string, offset, length, encoding);
    };
}

Buffer.prototype.inspect = function inspect() {
    const configured = Number(bufferModule.INSPECT_MAX_BYTES);
    const limit = Number.isFinite(configured) && configured >= 0 ? Math.trunc(configured) : 50;
    const shown = Math.min(this.length, limit);
    let output = "<" + this.constructor.name + " ";
    for (let index = 0; index < shown; index += 1) {
        if (index > 0) output += " ";
        output += this[index].toString(16).padStart(2, "0");
    }
    if (this.length > shown) {
        const remaining = this.length - shown;
        output += " ... " + remaining + " more byte" + (remaining === 1 ? "" : "s");
    }
    output += ">";
    return output;
};

// ---------------------------------------------------------------------------
// Buffer statics added after the original bootstrap.
// ---------------------------------------------------------------------------

Buffer.prototype[Symbol.for("nodejs.util.inspect.custom")] = Buffer.prototype.inspect;
Buffer.poolSize = 65536;

Buffer.of = function of(...items) {
    return new Buffer(items);
};

function validateCount(value, name) {
    validateInteger(value, name, 0, MAX_SAFE);
    return value;
}

function receivedDescription(value) {
    if (value === undefined) return "undefined";
    if (value === null) return "null";
    const type = typeof value;
    if (type === "string") return "type string ('" + value + "')";
    if (type === "number" || type === "boolean" || type === "bigint" || type === "symbol") {
        return "type " + type + " (" + String(value) + ")";
    }
    const constructor = value && value.constructor;
    const name = constructor && constructor.name ? constructor.name : "Object";
    return "an instance of " + name;
}

function typedArrayArgumentError(value) {
    const error = new TypeError(
        'The "view" argument must be an instance of TypedArray. Received ' +
            receivedDescription(value)
    );
    error.code = "ERR_INVALID_ARG_TYPE";
    return error;
}

Buffer.copyBytesFrom = function copyBytesFrom(view, offset, length) {
    if (!ArrayBuffer.isView(view) || view instanceof DataView) {
        throw typedArrayArgumentError(view);
    }
    const start = offset === undefined ? 0 : validateCount(offset, "offset");
    const count =
        length === undefined ? Math.max(0, view.length - start) : validateCount(length, "length");
    const available = Math.max(0, view.length - start);
    const elements = Math.min(count, available);
    const byteLength = elements * view.BYTES_PER_ELEMENT;
    const output = Buffer.allocUnsafe(byteLength);
    if (byteLength > 0) {
        const bytes = new Uint8Array(
            view.buffer,
            view.byteOffset + start * view.BYTES_PER_ELEMENT,
            byteLength
        );
        output.set(bytes);
    }
    return output;
};

// ---------------------------------------------------------------------------
// Byte inspection and Unicode transcoding
// ---------------------------------------------------------------------------

function byteInput(input) {
    if (
        (input instanceof ArrayBuffer && input.detached) ||
        (ArrayBuffer.isView(input) && !(input instanceof DataView) && input.buffer.detached)
    )
        return new Uint8Array(0);
    if (isBacking(input)) {
        return new Uint8Array(input);
    }
    if (ArrayBuffer.isView(input) && !(input instanceof DataView)) {
        return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    const error = new TypeError(
        'The "input" argument must be an instance of ArrayBuffer, Buffer, ' +
            "or TypedArray. Received " +
            receivedDescription(input)
    );
    error.code = "ERR_INVALID_ARG_TYPE";
    throw error;
}

function asciiBytes(input) {
    const bytes = byteInput(input);
    for (let index = 0; index < bytes.length; index += 1) {
        if (bytes[index] > 0x7f) return false;
    }
    return true;
}

function utf8Bytes(input) {
    const bytes = byteInput(input);
    let index = 0;
    while (index < bytes.length) {
        const first = bytes[index];
        if (first < 0x80) {
            index += 1;
            continue;
        }
        let remaining;
        let codepoint;
        if (first >= 0xc2 && first <= 0xdf) {
            remaining = 1;
            codepoint = first & 0x1f;
        } else if (first >= 0xe0 && first <= 0xef) {
            remaining = 2;
            codepoint = first & 0x0f;
        } else if (first >= 0xf0 && first <= 0xf4) {
            remaining = 3;
            codepoint = first & 0x07;
        } else {
            return false;
        }
        if (index + remaining >= bytes.length) return false;
        for (let offset = 1; offset <= remaining; offset += 1) {
            const next = bytes[index + offset];
            if ((next & 0xc0) !== 0x80) return false;
            codepoint = (codepoint << 6) | (next & 0x3f);
        }
        if (remaining === 2 && codepoint < 0x800) return false;
        if (remaining === 3 && codepoint < 0x10000) return false;
        if (codepoint >= 0xd800 && codepoint <= 0xdfff) return false;
        if (codepoint > 0x10ffff) return false;
        index += remaining + 1;
    }
    return true;
}

function transcodeArgumentError() {
    const error = new Error("Unable to transcode Buffer [U_ILLEGAL_ARGUMENT_ERROR]");
    error.code = "U_ILLEGAL_ARGUMENT_ERROR";
    return error;
}

function invalidCharacterError() {
    const error = new Error("Unable to transcode Buffer [U_INVALID_CHAR_FOUND]");
    error.code = "U_INVALID_CHAR_FOUND";
    return error;
}

function transcodeEncoding(label) {
    const normalized = label === undefined ? "utf8" : codec.normalizeEncoding(label);
    if (
        normalized === "utf8" ||
        normalized === "utf16le" ||
        normalized === "latin1" ||
        normalized === "ascii"
    ) {
        return normalized;
    }
    throw transcodeArgumentError();
}

function decodeUtf8Units(bytes) {
    const units = [];
    let invalid = false;
    let index = 0;
    while (index < bytes.length) {
        const first = bytes[index];
        if (first < 0x80) {
            units.push(first);
            index += 1;
            continue;
        }
        let remaining;
        let codepoint;
        if (first >= 0xc2 && first <= 0xdf) {
            remaining = 1;
            codepoint = first & 0x1f;
        } else if (first >= 0xe0 && first <= 0xef) {
            remaining = 2;
            codepoint = first & 0x0f;
        } else if (first >= 0xf0 && first <= 0xf4) {
            remaining = 3;
            codepoint = first & 0x07;
        } else {
            units.push(0xfffd);
            invalid = true;
            index += 1;
            continue;
        }
        let valid = index + remaining < bytes.length;
        if (valid) {
            for (let offset = 1; offset <= remaining; offset += 1) {
                const next = bytes[index + offset];
                if ((next & 0xc0) !== 0x80) {
                    valid = false;
                    break;
                }
                codepoint = (codepoint << 6) | (next & 0x3f);
            }
        }
        if (valid) {
            if (
                (remaining === 2 && codepoint < 0x800) ||
                (remaining === 3 && codepoint < 0x10000) ||
                (codepoint >= 0xd800 && codepoint <= 0xdfff) ||
                codepoint > 0x10ffff
            ) {
                valid = false;
            }
        }
        if (!valid) {
            units.push(0xfffd);
            invalid = true;
            index += 1;
            continue;
        }
        if (codepoint > 0xffff) {
            const adjusted = codepoint - 0x10000;
            units.push(0xd800 + (adjusted >> 10));
            units.push(0xdc00 + (adjusted & 0x3ff));
        } else {
            units.push(codepoint);
        }
        index += remaining + 1;
    }
    return { units, invalid };
}

function decodeUtf16Units(bytes) {
    const units = [];
    let invalid = false;
    const length = bytes.length - (bytes.length % 2);
    for (let index = 0; index < length; index += 2) {
        const unit = bytes[index] | (bytes[index + 1] << 8);
        if (unit >= 0xd800 && unit <= 0xdbff) {
            const next = index + 3 < bytes.length ? bytes[index + 2] | (bytes[index + 3] << 8) : -1;
            if (next >= 0xdc00 && next <= 0xdfff) {
                units.push(unit, next);
                index += 2;
            } else {
                units.push(0xfffd);
                invalid = true;
            }
        } else if (unit >= 0xdc00 && unit <= 0xdfff) {
            units.push(0xfffd);
            invalid = true;
        } else {
            units.push(unit);
        }
    }
    return { units, invalid, trailing: bytes.length % 2 !== 0 };
}

function decodeAsciiUnits(bytes) {
    const units = [];
    for (let index = 0; index < bytes.length; index += 1) {
        const byte = bytes[index];
        units.push(byte <= 0x7f ? byte : 0xfffd);
    }
    return { units, invalid: false };
}

function decodeLatin1Units(bytes) {
    const units = [];
    for (let index = 0; index < bytes.length; index += 1) {
        units.push(bytes[index]);
    }
    return { units, invalid: false };
}

function appendUtf8(output, codepoint) {
    if (codepoint < 0x80) {
        output.push(codepoint);
    } else if (codepoint < 0x800) {
        output.push(0xc0 | (codepoint >> 6));
        output.push(0x80 | (codepoint & 0x3f));
    } else if (codepoint < 0x10000) {
        output.push(0xe0 | (codepoint >> 12));
        output.push(0x80 | ((codepoint >> 6) & 0x3f));
        output.push(0x80 | (codepoint & 0x3f));
    } else {
        output.push(0xf0 | (codepoint >> 18));
        output.push(0x80 | ((codepoint >> 12) & 0x3f));
        output.push(0x80 | ((codepoint >> 6) & 0x3f));
        output.push(0x80 | (codepoint & 0x3f));
    }
}

function encodeUtf8Units(units) {
    const output = [];
    for (let index = 0; index < units.length; index += 1) {
        const unit = units[index];
        if (unit >= 0xd800 && unit <= 0xdbff) {
            const next = units[index + 1];
            if (next >= 0xdc00 && next <= 0xdfff) {
                appendUtf8(output, 0x10000 + ((unit - 0xd800) << 10) + (next - 0xdc00));
                index += 1;
            } else {
                appendUtf8(output, 0xfffd);
            }
        } else if (unit >= 0xdc00 && unit <= 0xdfff) {
            appendUtf8(output, 0xfffd);
        } else {
            appendUtf8(output, unit);
        }
    }
    return output;
}

function encodeSingleByteUnits(units, limit) {
    const output = [];
    for (let index = 0; index < units.length; index += 1) {
        const unit = units[index];
        if (unit >= 0xd800 && unit <= 0xdbff) {
            const next = units[index + 1];
            if (next >= 0xdc00 && next <= 0xdfff) {
                output.push(0x3f);
                index += 1;
            } else {
                output.push(0x3f);
            }
        } else if (unit >= 0xdc00 && unit <= 0xdfff) {
            output.push(0x3f);
        } else {
            output.push(unit <= limit ? unit : 0x3f);
        }
    }
    return output;
}

function transcodeBuffer(source, fromEnc, toEnc) {
    const from = transcodeEncoding(fromEnc);
    const to = transcodeEncoding(toEnc);
    let decoded;
    if (from === "utf8") decoded = decodeUtf8Units(source);
    else if (from === "utf16le") decoded = decodeUtf16Units(source);
    else if (from === "latin1") decoded = decodeLatin1Units(source);
    else if (to === "utf16le") decoded = decodeLatin1Units(source);
    else decoded = decodeAsciiUnits(source);

    if (to === "utf8") {
        if (
            from === "utf16le" &&
            (decoded.invalid || (decoded.trailing && decoded.units.length === 0))
        ) {
            throw invalidCharacterError();
        }
        return Buffer.from(encodeUtf8Units(decoded.units));
    }
    if (to === "utf16le") {
        if (from === "utf8" && decoded.invalid) {
            throw invalidCharacterError();
        }
        const output = Buffer.allocUnsafe(decoded.units.length * 2 + (decoded.trailing ? 2 : 0));
        let offset = 0;
        for (const unit of decoded.units) {
            output[offset] = unit & 0xff;
            output[offset + 1] = (unit >>> 8) & 0xff;
            offset += 2;
        }
        if (decoded.trailing) {
            output[offset] = 0xfd;
            output[offset + 1] = 0xff;
        }
        return output;
    }
    return Buffer.from(encodeSingleByteUnits(decoded.units, to === "ascii" ? 0x7f : 0xff));
}

function transcode(source, fromEnc, toEnc) {
    if (!(source instanceof Uint8Array)) {
        throw invalidArgType("source", "an instance of Buffer or Uint8Array", source);
    }
    try {
        return transcodeBuffer(source, fromEnc, toEnc);
    } catch (error) {
        if (
            error &&
            (error.code === "U_ILLEGAL_ARGUMENT_ERROR" || error.code === "U_INVALID_CHAR_FOUND")
        ) {
            throw error;
        }
        throw transcodeArgumentError();
    }
}

let inspectMaxBytes = 50;
const constants = { MAX_LENGTH: maxLength, MAX_STRING_LENGTH: 0x1fffffe8 };
let warned = false;
function warnConstructor() {
    if (warned) return;
    if (!runtime.pendingDeprecation) {
        const filename = stack.scriptFilename();
        if (filename && /[\\/]node_modules[\\/]/.test(filename)) return;
    }
    warned = true;
    process.emitWarning(
        "Buffer() is deprecated due to security and usability issues. Please use the Buffer.alloc(), Buffer.allocUnsafe(), or Buffer.from() methods instead.",
        "DeprecationWarning",
        "DEP0005"
    );
}
const publicBuffer = callableConstructor(Buffer, warnConstructor);
registerViewFactory(publicBuffer, Buffer.from);
const bufferModule = {
    Buffer: publicBuffer,
    constants,
    atob: codec.atob,
    btoa: codec.btoa,
    Blob,
    File,
    resolveObjectURL,
    SlowBuffer,
    get INSPECT_MAX_BYTES() {
        return inspectMaxBytes;
    },
    set INSPECT_MAX_BYTES(value) {
        validateInteger(value, "INSPECT_MAX_BYTES", 0);
        inspectMaxBytes = value;
    },
    kMaxLength: constants.MAX_LENGTH,
    kStringMaxLength: constants.MAX_STRING_LENGTH,
    isAscii: asciiBytes,
    isUtf8: utf8Bytes,
    transcode,
};
export { publicBuffer as Buffer, bufferModule };
export default bufferModule;
