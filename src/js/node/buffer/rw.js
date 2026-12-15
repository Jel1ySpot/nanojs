import { codedError, invalidArgType, outOfRange } from "../errors.js";

function checkOffset(offset, byteLength, length, name) {
    name = name || "offset";
    if (typeof offset !== "number") {
        throw invalidArgType(name, "of type number", offset);
    }
    if (Number.isNaN(offset) || (Number.isFinite(offset) && !Number.isInteger(offset))) {
        throw outOfRange(name, "an integer", offset);
    }
    const max = length - byteLength;
    if (max < 0)
        throw codedError(
            "ERR_BUFFER_OUT_OF_BOUNDS",
            "Attempt to access memory outside buffer bounds",
            RangeError
        );
    if (offset < 0 || offset > max) {
        throw outOfRange(name, ">= 0 and <= " + max, offset);
    }
}

function checkBigIntValue(value, name, min, max, minText, maxText) {
    if (typeof value !== "bigint") {
        throw new TypeError("Cannot mix BigInt and other types, use explicit conversions");
    }
    if (value < min || value > max) {
        throw outOfRange(name, ">= " + minText + " and < " + maxText, value);
    }
}

function dataView(buffer) {
    return new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

function checkByteLength(byteLength) {
    if (typeof byteLength !== "number") throw invalidArgType("byteLength", "number", byteLength);
    if (Number.isNaN(byteLength) || (Number.isFinite(byteLength) && !Number.isInteger(byteLength)))
        throw outOfRange("byteLength", "an integer", byteLength);
    if (byteLength < 1 || byteLength > 6)
        throw outOfRange("byteLength", ">= 1 and <= 6", byteLength);
}

function readUInt(buffer, offset, byteLength, littleEndian) {
    if (offset === undefined) throw invalidArgType("offset", "number", offset);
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
    value = +value;
    if (value > max || value < 0)
        throw outOfRange(
            "value",
            byteLength > 4 ? ">= 0 and < 2 ** " + byteLength * 8 : ">= 0 and <= " + max,
            value
        );
    value = Math.trunc(value);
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
    value = +value;
    const bits = byteLength * 8 - 1;
    if (value < -limit || value > limit - 1)
        throw outOfRange(
            "value",
            byteLength > 4
                ? ">= -(2 ** " + bits + ") and < 2 ** " + bits
                : ">= " + -limit + " and <= " + (limit - 1),
            value
        );
    value = Math.trunc(value);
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
    if (signed) {
        checkBigIntValue(
            value,
            "value",
            -0x8000000000000000n,
            0x7fffffffffffffffn,
            "-(2n ** 63n)",
            "2n ** 63n"
        );
    } else {
        checkBigIntValue(value, "value", 0n, 0xffffffffffffffffn, "0n", "2n ** 64n");
    }
    checkOffset(offset, 8, buffer.length);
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

export function installNumericMethods(Buffer) {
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
}
