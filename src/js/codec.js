import utf8 from "njs:native/codec";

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
    return bytes.toBase64(urlSafe ? { alphabet: "base64url", omitPadding: true } : undefined);
}

function base64ToBytes(input, urlSafe) {
    return Uint8Array.fromBase64(String(input), urlSafe ? { alphabet: "base64url" } : undefined);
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
    const invalid = text.search(/[^a-f0-9]/i);
    const end = invalid < 0 ? text.length : invalid;
    return Uint8Array.fromHex(text.slice(0, end - (end % 2)));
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
            throw Object.assign(new TypeError("Unknown encoding: " + label), {
                code: "ERR_UNKNOWN_ENCODING",
            });
    }
}

function encodeString(text, encoding) {
    const normalized = normalizeEncoding(encoding);
    switch (normalized) {
        case "utf8":
            return utf8.encode(String(text).toWellFormed());
        case "utf16le":
            return utf16leEncode(String(text));
        case "latin1":
        case "ascii": {
            const source = String(text);
            const bytes = new Uint8Array(source.length);
            for (let index = 0; index < source.length; index += 1) {
                bytes[index] = source.charCodeAt(index) & 0xff;
            }
            return bytes;
        }
        case "base64":
        case "base64url": {
            const input = String(text)
                .split("=", 1)[0]
                .replace(/[^a-zA-Z0-9+/_-]/g, "")
                .replace(/-/g, "+")
                .replace(/_/g, "/");
            return Uint8Array.fromBase64(input.length % 4 === 1 ? input.slice(0, -1) : input);
        }
        case "hex":
            return hexDecode(text);
        default:
            throw new TypeError("Unknown encoding: " + encoding);
    }
}

function decodeBytes(bytes, encoding, start, end) {
    const normalized = normalizeEncoding(encoding);
    const view = bytes.subarray(
        start === undefined ? 0 : start,
        end === undefined ? bytes.length : end
    );
    switch (normalized) {
        case "utf8":
            return utf8.decode(view, false, true);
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
        case "hex":
            return view.toHex();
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

function input(value, count) {
    if (!count)
        throw Object.assign(new TypeError('The "input" argument must be specified'), {
            code: "ERR_MISSING_ARGS",
        });
    return `${value}`;
}
function btoa(value) {
    const text = input(value, arguments.length);
    if (/[^\x00-\xff]/.test(text))
        throw new DOMException("Invalid character", "InvalidCharacterError");
    return bytesToBase64(binaryStringToBytes(text), false);
}
function atob(value) {
    const text = input(value, arguments.length).replace(/[\t\n\f\r ]+/g, "");
    const raw = text.replace(/={1,2}$/, "");
    if (/[^A-Za-z0-9+/]/.test(raw) || (raw.length !== text.length && text.length % 4 !== 0))
        throw new DOMException("Invalid character", "InvalidCharacterError");
    if (raw.length % 4 === 1)
        throw new DOMException(
            "The string to be decoded is not correctly encoded.",
            "InvalidCharacterError"
        );
    return bytesToBinaryString(base64ToBytes(raw, false));
}

export default {
    atob,
    btoa,
    asUint8Array,
    bytesFrom,
    encodeString,
    decodeBytes,
    normalizeEncoding,
    bytesToBase64,
    base64ToBytes,
    binaryStringToBytes,
    bytesToBinaryString,
};
