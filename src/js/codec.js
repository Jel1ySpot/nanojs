(function bootstrapCodec() {
"use strict";

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function asUint8Array(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    if (Array.isArray(value)) return Uint8Array.from(value, (item) => Number(item) & 0xff);
    return null;
}

function bytesToBinaryString(bytes) {
    let out = "";
    for (let index = 0; index < bytes.length; index += 1) {
        out += String.fromCharCode(bytes[index]);
    }
    return out;
}

function binaryStringToBytes(text) {
    const bytes = new Uint8Array(text.length);
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code > 0xff) {
            throw new TypeError("Invalid character in binary string");
        }
        bytes[index] = code;
    }
    return bytes;
}

function bytesToBase64(bytes, urlSafe) {
    const alphabet = urlSafe ? BASE64URL : BASE64;
    let out = "";
    let index = 0;
    for (; index + 2 < bytes.length; index += 3) {
        const value = (bytes[index] << 16) | (bytes[index + 1] << 8) | bytes[index + 2];
        out += alphabet[(value >>> 18) & 63];
        out += alphabet[(value >>> 12) & 63];
        out += alphabet[(value >>> 6) & 63];
        out += alphabet[value & 63];
    }
    const remaining = bytes.length - index;
    if (remaining === 1) {
        const value = bytes[index] << 16;
        out += alphabet[(value >>> 18) & 63];
        out += alphabet[(value >>> 12) & 63];
        if (!urlSafe) out += "==";
    } else if (remaining === 2) {
        const value = (bytes[index] << 16) | (bytes[index + 1] << 8);
        out += alphabet[(value >>> 18) & 63];
        out += alphabet[(value >>> 12) & 63];
        out += alphabet[(value >>> 6) & 63];
        if (!urlSafe) out += "=";
    }
    return out;
}

function base64ToBytes(input, urlSafe) {
    const alphabet = urlSafe ? BASE64URL : BASE64;
    const values = Object.create(null);
    for (let index = 0; index < alphabet.length; index += 1) values[alphabet[index]] = index;
    let cleaned = "";
    for (const character of String(input)) {
        if (character === "=" || /[\t\n\f\r ]/.test(character)) continue;
        if (!(character in values)) {
            throw new TypeError("Invalid base64 character");
        }
        cleaned += character;
    }
    if (cleaned.length % 4 === 1) {
        throw new TypeError("Invalid base64 length");
    }
    const output = [];
    let buffer = 0;
    let bits = 0;
    for (const character of cleaned) {
        buffer = (buffer << 6) | values[character];
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            output.push((buffer >>> bits) & 0xff);
        }
    }
    return Uint8Array.from(output);
}

function utf16leEncode(text) {
    const bytes = new Uint8Array(text.length * 2);
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        bytes[index * 2] = code & 0xff;
        bytes[index * 2 + 1] = (code >>> 8) & 0xff;
    }
    return bytes;
}

function utf16leDecode(bytes) {
    let out = "";
    const length = bytes.length - (bytes.length % 2);
    for (let index = 0; index < length; index += 2) {
        out += String.fromCharCode(bytes[index] | (bytes[index + 1] << 8));
    }
    return out;
}

function hexDecode(text) {
    const cleaned = String(text).replace(/[^0-9a-fA-F]/g, "");
    const bytes = new Uint8Array(Math.floor(cleaned.length / 2));
    for (let index = 0; index < bytes.length; index += 1) {
        bytes[index] = parseInt(cleaned.slice(index * 2, index * 2 + 2), 16);
    }
    return bytes;
}

function normalizeEncoding(label) {
    if (label === undefined || label === null) return "utf8";
    const value = String(label).toLowerCase().replace(/[_\s]/g, "-");
    switch (value) {
        case "utf8":
        case "utf-8":
            return "utf8";
        case "ucs2":
        case "ucs-2":
        case "utf16le":
        case "utf-16le":
            return "utf16le";
        case "latin1":
        case "binary":
            return "latin1";
        case "ascii":
            return "ascii";
        case "base64":
            return "base64";
        case "base64url":
            return "base64url";
        case "hex":
            return "hex";
        default:
            throw new TypeError("Unknown encoding: " + label);
    }
}

function encodeString(text, encoding) {
    const normalized = normalizeEncoding(encoding);
    switch (normalized) {
        case "utf8":
            return globalThis.__njs_utf8_encode(String(text));
        case "utf16le":
            return utf16leEncode(String(text));
        case "latin1":
        case "ascii": {
            const source = String(text);
            const bytes = new Uint8Array(source.length);
            for (let index = 0; index < source.length; index += 1) {
                bytes[index] = source.charCodeAt(index) & (normalized === "ascii" ? 0x7f : 0xff);
            }
            return bytes;
        }
        case "base64":
            return base64ToBytes(text, false);
        case "base64url":
            return base64ToBytes(text, true);
        case "hex":
            return hexDecode(text);
        default:
            throw new TypeError("Unknown encoding: " + encoding);
    }
}

function decodeBytes(bytes, encoding, start, end) {
    const normalized = normalizeEncoding(encoding);
    const view = bytes.subarray(start === undefined ? 0 : start, end === undefined ? bytes.length : end);
    switch (normalized) {
        case "utf8":
            return globalThis.__njs_utf8_decode(view, false, true);
        case "utf16le":
            return utf16leDecode(view);
        case "latin1":
            return bytesToBinaryString(view);
        case "ascii": {
            let out = "";
            for (const byte of view) out += String.fromCharCode(byte & 0x7f);
            return out;
        }
        case "base64":
            return bytesToBase64(view, false);
        case "base64url":
            return bytesToBase64(view, true);
        case "hex": {
            let out = "";
            for (const byte of view) out += byte.toString(16).padStart(2, "0");
            return out;
        }
        default:
            throw new TypeError("Unknown encoding: " + encoding);
    }
}

function bytesFrom(value, encoding) {
    if (typeof value === "string") return encodeString(value, encoding);
    const view = asUint8Array(value);
    if (view) return new Uint8Array(view);
    throw new TypeError("Expected a string, ArrayBuffer, or ArrayBuffer view");
}

function invalidCharacterError(message) {
    const error = new Error(message);
    error.name = "InvalidCharacterError";
    return error;
}

globalThis.__njs_btoa = function btoa(value) {
    const text = String(value);
    let bytes;
    try {
        bytes = binaryStringToBytes(text);
    } catch (_) {
        throw invalidCharacterError("btoa: input contains a character outside Latin-1");
    }
    return bytesToBase64(bytes, false);
};

globalThis.__njs_atob = function atob(value) {
    const text = String(value).replace(/[\t\n\f\r ]+/g, "");
    if (text.includes("=") && !/={1,2}$/.test(text)) {
        throw invalidCharacterError("atob: invalid padding");
    }
    try {
        return bytesToBinaryString(base64ToBytes(text, false));
    } catch (_) {
        throw invalidCharacterError("atob: invalid base64 input");
    }
};

globalThis.__njs_codec = {
    asUint8Array,
    bytesFrom,
    encodeString,
    decodeBytes,
    normalizeEncoding,
    bytesToBase64,
    base64ToBytes,
    binaryStringToBytes,
    bytesToBinaryString,
    invalidCharacterError,
};
})();
