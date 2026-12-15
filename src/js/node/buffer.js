import { callableConstructor } from "./compat_helpers.js";
import codec from "../codec.js";
import { Blob, File, resolveObjectURL } from "../blob.js";
import { invalidArgType, outOfRange } from "./errors.js";
import { validateInteger } from "./validators.js";
class Buffer extends Uint8Array {
    constructor(value, encodingOrOffset, length) {
        if (typeof value === "number") {
            super(value);
        } else if (typeof value === "string") {
            super(codec.encodeString(value, encodingOrOffset));
        } else if (value instanceof ArrayBuffer) {
            super(value, encodingOrOffset || 0, length);
        } else if (ArrayBuffer.isView(value)) {
            super(value.buffer, value.byteOffset, value.byteLength);
        } else if (Array.isArray(value)) {
            super(value);
        } else if (value === undefined || value === null) {
            super(0);
        } else if (
            typeof value === "object" &&
            value.type === "Buffer" &&
            Array.isArray(value.data)
        ) {
            super(value.data);
        } else {
            super(value);
        }
    }

    static from(value, encodingOrOffset, length) {
        if (typeof value === "string") {
            return new Buffer(value, encodingOrOffset);
        }
        if (value instanceof ArrayBuffer) {
            return new Buffer(value, encodingOrOffset, length);
        }
        if (ArrayBuffer.isView(value)) {
            // Copy, matching Node's Buffer.from(typedArray).
            const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
            const output = new Buffer(view.length);
            output.set(view);
            return output;
        }
        if (Array.isArray(value)) {
            return new Buffer(value);
        }
        if (
            typeof value === "object" &&
            value !== null &&
            value.type === "Buffer" &&
            Array.isArray(value.data)
        ) {
            return new Buffer(value.data);
        }
        throw new TypeError("Buffer.from expects a string, array, ArrayBuffer, or view");
    }

    static byteLength(value, encoding) {
        if (typeof value === "string") return codec.encodeString(value, encoding).length;
        if (ArrayBuffer.isView(value)) return value.byteLength;
        if (value instanceof ArrayBuffer) return value.byteLength;
        throw new TypeError("Buffer.byteLength expects a string, ArrayBuffer, or view");
    }

    static concat(list, totalLength) {
        if (!Array.isArray(list)) throw new TypeError("Buffer.concat expects an array");
        let total = totalLength;
        if (total === undefined) {
            total = list.reduce((sum, item) => sum + item.length, 0);
        }
        const output = new Buffer(Number(total));
        let offset = 0;
        for (const item of list) {
            if (!(item instanceof Uint8Array)) throw new TypeError("Buffer.concat expects buffers");
            const available = Math.min(item.length, output.length - offset);
            output.set(item.subarray(0, available), offset);
            offset += available;
            if (offset >= output.length) break;
        }
        return output;
    }

    static isBuffer(value) {
        return value instanceof Buffer;
    }

    static isEncoding(encoding) {
        try {
            codec.normalizeEncoding(encoding);
            return true;
        } catch (_) {
            return false;
        }
    }

    static compare(left, right) {
        return Buffer.from(left).compare(Buffer.from(right));
    }

    toString(encoding = "utf8", start = 0, end = this.length) {
        return codec.decodeBytes(this, encoding, start, end);
    }

    toJSON() {
        return { type: "Buffer", data: Array.from(this) };
    }

    equals(other) {
        if (!(other instanceof Uint8Array) || other.length !== this.length) return false;
        for (let index = 0; index < this.length; index += 1) {
            if (this[index] !== other[index]) return false;
        }
        return true;
    }

    compare(other) {
        const length = Math.min(this.length, other.length);
        for (let index = 0; index < length; index += 1) {
            if (this[index] !== other[index]) return this[index] < other[index] ? -1 : 1;
        }
        if (this.length === other.length) return 0;
        return this.length < other.length ? -1 : 1;
    }

    copy(target, targetStart = 0, sourceStart = 0, sourceEnd = this.length) {
        const start = Math.max(0, Number(sourceStart) || 0);
        const end = Math.min(
            this.length,
            sourceEnd === undefined ? this.length : Number(sourceEnd)
        );
        const destination = Math.max(0, Number(targetStart) || 0);
        if (end <= start) return 0;
        const count = Math.min(end - start, target.length - destination);
        if (count <= 0) return 0;
        target.set(this.subarray(start, start + count), destination);
        return count;
    }

    fill(value, start = 0, end = this.length, encoding = "utf8") {
        start = Math.max(0, Math.trunc(Number(start) || 0));
        end = Math.min(
            this.length,
            end === undefined ? this.length : Math.max(0, Math.trunc(Number(end)))
        );
        if (end <= start) return this;
        if (typeof value === "number") {
            for (let index = start; index < end; index += 1) this[index] = value & 0xff;
        } else {
            const bytes =
                typeof value === "string"
                    ? codec.encodeString(value, encoding)
                    : codec.bytesFrom(value);
            if (bytes.length === 0) return this;
            let source = 0;
            for (let index = start; index < end; index += 1) {
                this[index] = bytes[source];
                source = (source + 1) % bytes.length;
            }
        }
        return this;
    }

    write(string, offset = 0, length, encoding = "utf8") {
        if (typeof length === "string") {
            encoding = length;
            length = undefined;
        }
        const bytes = codec.encodeString(String(string), encoding);
        const start = Math.max(0, Math.trunc(Number(offset) || 0));
        const count = Math.min(
            length === undefined ? bytes.length : Number(length),
            bytes.length,
            this.length - start
        );
        for (let index = 0; index < count; index += 1) this[start + index] = bytes[index];
        return Math.max(0, count);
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

function checkOffset(offset, byteLength, length, name) {
    name = name || "offset";
    if (typeof offset !== "number") {
        throw invalidArgType(name, "of type number", offset);
    }
    if (!Number.isInteger(offset)) {
        throw outOfRange(name, "an integer", offset);
    }
    const max = length - byteLength;
    if (offset < 0 || offset > max) {
        throw outOfRange(name, ">= 0 and <= " + (max < 0 ? 0 : max), offset);
    }
}

function checkBigIntValue(value, name, min, max, minText, maxText) {
    if (typeof value !== "bigint") {
        throw new TypeError("Cannot mix BigInt and other types, use explicit conversions");
    }
    if (value < min || value > max) {
        throw outOfRange(name, ">= " + minText + " and <= " + maxText, value);
    }
}

function checkSize(size, name) {
    if (typeof size !== "number") {
        throw invalidArgType(name, "of type number", size);
    }
    if (!Number.isFinite(size) || size < 0 || size > MAX_SAFE) {
        throw outOfRange(name, ">= 0 && <= 9007199254740991", size);
    }
    return Math.trunc(size);
}

function dataView(buffer) {
    return new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

function checkByteLength(byteLength) {
    if (typeof byteLength !== "number") throw invalidArgType("byteLength", "number", byteLength);
    if (!Number.isInteger(byteLength)) throw outOfRange("byteLength", "an integer", byteLength);
    if (byteLength < 1 || byteLength > 6)
        throw outOfRange("byteLength", ">= 1 and <= 6", byteLength);
}

function readUInt(buffer, offset, byteLength, littleEndian) {
    checkByteLength(byteLength);
    checkOffset(offset, byteLength, buffer.length);
    let value = 0;
    if (littleEndian) {
        for (let index = offset + byteLength - 1; index >= offset; index -= 1) {
            value = value * 256 + buffer[index];
        }
    } else {
        for (let index = offset; index < offset + byteLength; index += 1) {
            value = value * 256 + buffer[index];
        }
    }
    return value;
}

function readInt(buffer, offset, byteLength, littleEndian) {
    const value = readUInt(buffer, offset, byteLength, littleEndian);
    const limit = Math.pow(2, byteLength * 8 - 1);
    return value >= limit ? value - limit * 2 : value;
}

function writeUInt(buffer, value, offset, byteLength, littleEndian) {
    checkByteLength(byteLength);
    const max = Math.pow(2, byteLength * 8) - 1;
    validateInteger(value, "value", 0, max);
    checkOffset(offset, byteLength, buffer.length);
    let remaining = value;
    if (littleEndian) {
        for (let index = offset; index < offset + byteLength; index += 1) {
            buffer[index] = remaining % 256;
            remaining = Math.floor(remaining / 256);
        }
    } else {
        for (let index = offset + byteLength - 1; index >= offset; index -= 1) {
            buffer[index] = remaining % 256;
            remaining = Math.floor(remaining / 256);
        }
    }
    return offset + byteLength;
}

function writeInt(buffer, value, offset, byteLength, littleEndian) {
    checkByteLength(byteLength);
    const limit = Math.pow(2, byteLength * 8 - 1);
    validateInteger(value, "value", -limit, limit - 1);
    return writeUInt(
        buffer,
        value < 0 ? value + limit * 2 : value,
        offset,
        byteLength,
        littleEndian
    );
}

function readBigInt64(buffer, offset, littleEndian, signed) {
    checkOffset(offset, 8, buffer.length);
    let value = 0n;
    if (littleEndian) {
        for (let index = offset + 7; index >= offset; index -= 1) {
            value = (value << 8n) | BigInt(buffer[index]);
        }
    } else {
        for (let index = offset; index < offset + 8; index += 1) {
            value = (value << 8n) | BigInt(buffer[index]);
        }
    }
    if (signed && value >= 0x8000000000000000n) {
        value -= 0x10000000000000000n;
    }
    return value;
}

function writeBigInt64(buffer, value, offset, littleEndian, signed) {
    checkOffset(offset, 8, buffer.length);
    if (signed) {
        checkBigIntValue(
            value,
            "value",
            -0x8000000000000000n,
            0x7fffffffffffffffn,
            "-2n ** 63n",
            "2n ** 63n - 1n"
        );
    } else {
        checkBigIntValue(value, "value", 0n, 0xffffffffffffffffn, "0n", "2n ** 64n - 1n");
    }
    const encoded = value < 0n ? value + 0x10000000000000000n : value;
    if (littleEndian) {
        for (let index = offset; index < offset + 8; index += 1) {
            buffer[index] = Number((encoded >> BigInt((index - offset) * 8)) & 0xffn);
        }
    } else {
        for (let index = offset; index < offset + 8; index += 1) {
            buffer[index] = Number((encoded >> BigInt((offset + 7 - index) * 8)) & 0xffn);
        }
    }
    return offset + 8;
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

function encodeSearch(value, encoding) {
    try {
        return codec.encodeString(value, encoding);
    } catch (error) {
        if (error instanceof TypeError && error.code === undefined) {
            error.code = "ERR_UNKNOWN_ENCODING";
        }
        throw error;
    }
}

function normalizeSearchOffset(offset, length, fallback) {
    if (offset === undefined) return fallback;
    if (typeof offset === "string") return fallback;
    let value = Number(offset);
    if (Number.isNaN(value)) value = 0;
    value = Math.trunc(value);
    if (value < 0) value = Math.max(length + value, 0);
    else if (value > length) value = length;
    return value;
}

function searchBytes(haystack, needle, start) {
    if (needle.length === 0) return start;
    const last = haystack.length - needle.length;
    for (let index = start; index <= last; index += 1) {
        let match = true;
        for (let offset = 0; offset < needle.length; offset += 1) {
            if (haystack[index + offset] !== needle[offset]) {
                match = false;
                break;
            }
        }
        if (match) return index;
    }
    return -1;
}

function searchBytesLast(haystack, needle, start) {
    if (needle.length === 0) return start;
    const last = haystack.length - needle.length;
    for (let index = Math.min(start, last); index >= 0; index -= 1) {
        let match = true;
        for (let offset = 0; offset < needle.length; offset += 1) {
            if (haystack[index + offset] !== needle[offset]) {
                match = false;
                break;
            }
        }
        if (match) return index;
    }
    return -1;
}

function searchNumber(haystack, value, start, backwards) {
    if (backwards) {
        for (let index = Math.min(start, haystack.length - 1); index >= 0; index -= 1) {
            if (haystack[index] === value) return index;
        }
    } else {
        for (let index = start; index < haystack.length; index += 1) {
            if (haystack[index] === value) return index;
        }
    }
    return -1;
}

function indexOf(value, byteOffset, encoding) {
    if (typeof byteOffset === "string" && encoding === undefined) {
        encoding = byteOffset;
        byteOffset = undefined;
    }
    const start = normalizeSearchOffset(byteOffset, this.length, 0);
    if (typeof value === "number") {
        if (!Number.isInteger(value) || value < 0 || value > 255) return -1;
        return searchNumber(this, value, start, false);
    }
    if (typeof value === "string") {
        return searchBytes(this, encodeSearch(value, encoding), start);
    }
    if (value instanceof Uint8Array) {
        return searchBytes(this, value, start);
    }
    if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
        return searchBytes(
            this,
            new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
            start
        );
    }
    throw invalidArgType("value", "of type string, Buffer, or number", value);
}

function lastIndexOf(value, byteOffset, encoding) {
    if (typeof byteOffset === "string" && encoding === undefined) {
        encoding = byteOffset;
        byteOffset = undefined;
    }
    const start = normalizeSearchOffset(byteOffset, this.length, this.length);
    if (typeof value === "number") {
        if (!Number.isInteger(value) || value < 0 || value > 255) return -1;
        return searchNumber(this, value, start, true);
    }
    if (typeof value === "string") {
        return searchBytesLast(this, encodeSearch(value, encoding), start);
    }
    if (value instanceof Uint8Array) {
        return searchBytesLast(this, value, start);
    }
    if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
        return searchBytesLast(
            this,
            new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
            start
        );
    }
    throw invalidArgType("value", "of type string, Buffer, or number", value);
}

function includes(value, byteOffset, encoding) {
    return indexOf.call(this, value, byteOffset, encoding) !== -1;
}

// ---------------------------------------------------------------------------
// Static size helpers and SlowBuffer
// ---------------------------------------------------------------------------

Buffer.alloc = function alloc(size, fill, encoding) {
    const buffer = new Buffer(checkSize(size, "size"));
    if (fill !== undefined && fill !== 0) {
        buffer.fill(fill, 0, buffer.length, encoding);
    }
    return buffer;
};

Buffer.allocUnsafe = function allocUnsafe(size) {
    return new Buffer(checkSize(size, "size"));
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

// ---------------------------------------------------------------------------
// Integer reads/writes, including the Uint aliases.
// ---------------------------------------------------------------------------

Buffer.prototype.readUIntLE = function readUIntLE(offset, byteLength) {
    return readUInt(this, offset, byteLength, true);
};
Buffer.prototype.readUIntBE = function readUIntBE(offset, byteLength) {
    return readUInt(this, offset, byteLength, false);
};
Buffer.prototype.readIntLE = function readIntLE(offset, byteLength) {
    return readInt(this, offset, byteLength, true);
};
Buffer.prototype.readIntBE = function readIntBE(offset, byteLength) {
    return readInt(this, offset, byteLength, false);
};
Buffer.prototype.writeUIntLE = function writeUIntLE(value, offset, byteLength) {
    return writeUInt(this, value, offset, byteLength, true);
};
Buffer.prototype.writeUIntBE = function writeUIntBE(value, offset, byteLength) {
    return writeUInt(this, value, offset, byteLength, false);
};
Buffer.prototype.writeIntLE = function writeIntLE(value, offset, byteLength) {
    return writeInt(this, value, offset, byteLength, true);
};
Buffer.prototype.writeIntBE = function writeIntBE(value, offset, byteLength) {
    return writeInt(this, value, offset, byteLength, false);
};

Buffer.prototype.readUInt8 = function readUInt8(offset) {
    checkOffset(offset === undefined ? 0 : offset, 1, this.length);
    return this[offset === undefined ? 0 : offset];
};
Buffer.prototype.readInt8 = function readInt8(offset) {
    offset = offset === undefined ? 0 : offset;
    checkOffset(offset, 1, this.length);
    return this[offset] & 0x80 ? this[offset] - 0x100 : this[offset];
};
Buffer.prototype.readUInt16LE = function readUInt16LE(offset) {
    return readUInt(this, offset === undefined ? 0 : offset, 2, true);
};
Buffer.prototype.readUInt16BE = function readUInt16BE(offset) {
    return readUInt(this, offset === undefined ? 0 : offset, 2, false);
};
Buffer.prototype.readInt16LE = function readInt16LE(offset) {
    return readInt(this, offset === undefined ? 0 : offset, 2, true);
};
Buffer.prototype.readInt16BE = function readInt16BE(offset) {
    return readInt(this, offset === undefined ? 0 : offset, 2, false);
};
Buffer.prototype.readUInt32LE = function readUInt32LE(offset) {
    return readUInt(this, offset === undefined ? 0 : offset, 4, true);
};
Buffer.prototype.readUInt32BE = function readUInt32BE(offset) {
    return readUInt(this, offset === undefined ? 0 : offset, 4, false);
};
Buffer.prototype.readInt32LE = function readInt32LE(offset) {
    return readInt(this, offset === undefined ? 0 : offset, 4, true);
};
Buffer.prototype.readInt32BE = function readInt32BE(offset) {
    return readInt(this, offset === undefined ? 0 : offset, 4, false);
};

Buffer.prototype.writeUInt8 = function writeUInt8(value, offset) {
    return writeUInt(this, value, offset === undefined ? 0 : offset, 1, false);
};
Buffer.prototype.writeInt8 = function writeInt8(value, offset) {
    return writeInt(this, value, offset === undefined ? 0 : offset, 1, false);
};
Buffer.prototype.writeUInt16LE = function writeUInt16LE(value, offset) {
    return writeUInt(this, value, offset === undefined ? 0 : offset, 2, true);
};
Buffer.prototype.writeUInt16BE = function writeUInt16BE(value, offset) {
    return writeUInt(this, value, offset === undefined ? 0 : offset, 2, false);
};
Buffer.prototype.writeInt16LE = function writeInt16LE(value, offset) {
    return writeInt(this, value, offset === undefined ? 0 : offset, 2, true);
};
Buffer.prototype.writeInt16BE = function writeInt16BE(value, offset) {
    return writeInt(this, value, offset === undefined ? 0 : offset, 2, false);
};
Buffer.prototype.writeUInt32LE = function writeUInt32LE(value, offset) {
    return writeUInt(this, value, offset === undefined ? 0 : offset, 4, true);
};
Buffer.prototype.writeUInt32BE = function writeUInt32BE(value, offset) {
    return writeUInt(this, value, offset === undefined ? 0 : offset, 4, false);
};
Buffer.prototype.writeInt32LE = function writeInt32LE(value, offset) {
    return writeInt(this, value, offset === undefined ? 0 : offset, 4, true);
};
Buffer.prototype.writeInt32BE = function writeInt32BE(value, offset) {
    return writeInt(this, value, offset === undefined ? 0 : offset, 4, false);
};

Buffer.prototype.readUintLE = Buffer.prototype.readUIntLE;
Buffer.prototype.readUintBE = Buffer.prototype.readUIntBE;
Buffer.prototype.writeUintLE = Buffer.prototype.writeUIntLE;
Buffer.prototype.writeUintBE = Buffer.prototype.writeUIntBE;
Buffer.prototype.readUint8 = Buffer.prototype.readUInt8;
Buffer.prototype.readUint16LE = Buffer.prototype.readUInt16LE;
Buffer.prototype.readUint16BE = Buffer.prototype.readUInt16BE;
Buffer.prototype.readUint32LE = Buffer.prototype.readUInt32LE;
Buffer.prototype.readUint32BE = Buffer.prototype.readUInt32BE;
Buffer.prototype.writeUint8 = Buffer.prototype.writeUInt8;
Buffer.prototype.writeUint16LE = Buffer.prototype.writeUInt16LE;
Buffer.prototype.writeUint16BE = Buffer.prototype.writeUInt16BE;
Buffer.prototype.writeUint32LE = Buffer.prototype.writeUInt32LE;
Buffer.prototype.writeUint32BE = Buffer.prototype.writeUInt32BE;

// ---------------------------------------------------------------------------
// Float, double, and BigInt reads/writes.
// ---------------------------------------------------------------------------

Buffer.prototype.readFloatLE = function readFloatLE(offset) {
    offset = offset === undefined ? 0 : offset;
    checkOffset(offset, 4, this.length);
    return dataView(this).getFloat32(offset, true);
};
Buffer.prototype.readFloatBE = function readFloatBE(offset) {
    offset = offset === undefined ? 0 : offset;
    checkOffset(offset, 4, this.length);
    return dataView(this).getFloat32(offset, false);
};
Buffer.prototype.readDoubleLE = function readDoubleLE(offset) {
    offset = offset === undefined ? 0 : offset;
    checkOffset(offset, 8, this.length);
    return dataView(this).getFloat64(offset, true);
};
Buffer.prototype.readDoubleBE = function readDoubleBE(offset) {
    offset = offset === undefined ? 0 : offset;
    checkOffset(offset, 8, this.length);
    return dataView(this).getFloat64(offset, false);
};

function writeFloat(buffer, value, offset, littleEndian) {
    offset = offset === undefined ? 0 : offset;
    checkOffset(offset, 4, buffer.length);
    if (typeof value === "bigint") {
        throw new TypeError("Cannot mix BigInt and other types, use explicit conversions");
    }
    dataView(buffer).setFloat32(offset, Number(value), littleEndian);
    return offset + 4;
}

function writeDouble(buffer, value, offset, littleEndian) {
    offset = offset === undefined ? 0 : offset;
    checkOffset(offset, 8, buffer.length);
    if (typeof value === "bigint") {
        throw new TypeError("Cannot mix BigInt and other types, use explicit conversions");
    }
    dataView(buffer).setFloat64(offset, Number(value), littleEndian);
    return offset + 8;
}

Buffer.prototype.writeFloatLE = function writeFloatLE(value, offset) {
    return writeFloat(this, value, offset, true);
};
Buffer.prototype.writeFloatBE = function writeFloatBE(value, offset) {
    return writeFloat(this, value, offset, false);
};
Buffer.prototype.writeDoubleLE = function writeDoubleLE(value, offset) {
    return writeDouble(this, value, offset, true);
};
Buffer.prototype.writeDoubleBE = function writeDoubleBE(value, offset) {
    return writeDouble(this, value, offset, false);
};

Buffer.prototype.readBigInt64LE = function readBigInt64LE(offset) {
    return readBigInt64(this, offset === undefined ? 0 : offset, true, true);
};
Buffer.prototype.readBigInt64BE = function readBigInt64BE(offset) {
    return readBigInt64(this, offset === undefined ? 0 : offset, false, true);
};
Buffer.prototype.readBigUInt64LE = function readBigUInt64LE(offset) {
    return readBigInt64(this, offset === undefined ? 0 : offset, true, false);
};
Buffer.prototype.readBigUInt64BE = function readBigUInt64BE(offset) {
    return readBigInt64(this, offset === undefined ? 0 : offset, false, false);
};
Buffer.prototype.writeBigInt64LE = function writeBigInt64LE(value, offset) {
    return writeBigInt64(this, value, offset === undefined ? 0 : offset, true, true);
};
Buffer.prototype.writeBigInt64BE = function writeBigInt64BE(value, offset) {
    return writeBigInt64(this, value, offset === undefined ? 0 : offset, false, true);
};
Buffer.prototype.writeBigUInt64LE = function writeBigUInt64LE(value, offset) {
    return writeBigInt64(this, value, offset === undefined ? 0 : offset, true, false);
};
Buffer.prototype.writeBigUInt64BE = function writeBigUInt64BE(value, offset) {
    return writeBigInt64(this, value, offset === undefined ? 0 : offset, false, false);
};
Buffer.prototype.readBigUint64LE = Buffer.prototype.readBigUInt64LE;
Buffer.prototype.readBigUint64BE = Buffer.prototype.readBigUInt64BE;
Buffer.prototype.writeBigUint64LE = Buffer.prototype.writeBigUInt64LE;
Buffer.prototype.writeBigUint64BE = Buffer.prototype.writeBigUInt64BE;

// ---------------------------------------------------------------------------
// swap and search
// ---------------------------------------------------------------------------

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
    return nativeSubarray.call(this, start, end);
};

Buffer.prototype.subarray = function subarray(start, end) {
    return nativeSubarray.call(this, start, end);
};

Object.defineProperties(Buffer.prototype, {
    offset: {
        enumerable: true,
        configurable: false,
        get: function offset() {
            return this.byteOffset;
        },
    },
    parent: {
        enumerable: true,
        configurable: false,
        get: function parent() {
            return this.buffer;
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
    const bytes = codec.encodeString(string, encoding);
    const written = Math.min(bytes.length, count);
    for (let index = 0; index < written; index += 1) {
        buffer[start + index] = bytes[index];
    }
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
    let output = "<Buffer ";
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

Buffer.poolSize = 65536;

Buffer.of = function of(...items) {
    return new Buffer(items);
};

function validateCount(value, name) {
    const number = Number(value);
    if (!Number.isInteger(number)) {
        throw outOfRange(name, "an integer", value);
    }
    if (number < 0 || number > MAX_SAFE) {
        throw outOfRange(name, ">= 0 && <= 9007199254740991", value);
    }
    return number;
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
    if (input instanceof ArrayBuffer) {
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

const constants = { MAX_LENGTH: 0x7fffffff, MAX_STRING_LENGTH: 0x1fffffe8 };
const publicBuffer = callableConstructor(Buffer);
const bufferModule = {
    Buffer: publicBuffer,
    constants,
    atob: codec.atob,
    btoa: codec.btoa,
    Blob,
    File,
    resolveObjectURL,
    SlowBuffer,
    INSPECT_MAX_BYTES: 50,
    kMaxLength: constants.MAX_LENGTH,
    kStringMaxLength: constants.MAX_STRING_LENGTH,
    isAscii: asciiBytes,
    isUtf8: utf8Bytes,
    transcode,
};
export { publicBuffer as Buffer, bufferModule };
export default bufferModule;
