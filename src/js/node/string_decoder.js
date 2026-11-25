(function bootstrapNodeStringDecoder() {
"use strict";

const codec = globalThis.__njs_codec;
if (!codec) {
    throw new Error("nanojs:node:string_decoder requires the codec bootstrap");
}

function decoderError(code, message, Type) {
    const Constructor = Type || TypeError;
    const error = new Constructor(message);
    error.code = code;
    return error;
}

function isView(value) {
    return typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(value);
}

function toBytes(value) {
    if (value instanceof Uint8Array) return value;
    if (isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    throw decoderError(
        "ERR_INVALID_ARG_TYPE",
        "The \"buf\" argument must be an instance of Buffer, TypedArray, or DataView",
    );
}

function trailingUtf8Bytes(bytes) {
    let index = bytes.length - 1;
    while (index >= 0 && (bytes[index] & 0xc0) === 0x80) index -= 1;
    if (index < 0) return 0;
    const lead = bytes[index];
    let needed;
    if (lead < 0x80) return 0;
    if (lead >= 0xc2 && lead <= 0xdf) needed = 2;
    else if (lead >= 0xe0 && lead <= 0xef) needed = 3;
    else if (lead >= 0xf0 && lead <= 0xf4) needed = 4;
    else return 0;
    const available = bytes.length - index;
    return available < needed ? available : 0;
}

function concat(left, right) {
    if (!left || left.length === 0) return right;
    if (!right || right.length === 0) return left;
    const output = new Uint8Array(left.length + right.length);
    output.set(left, 0);
    output.set(right, left.length);
    return output;
}

class StringDecoder {
    constructor(encoding) {
        let normalized;
        try {
            normalized = codec.normalizeEncoding(encoding);
        } catch (_) {
            throw decoderError(
                "ERR_UNKNOWN_ENCODING",
                "Unknown encoding: " + encoding,
                TypeError,
            );
        }
        this.encoding = normalized;
        this._pending = null;
    }

    get lastChar() {
        if (!this._pending || this._pending.length === 0) return new Uint8Array(0);
        return this._pending.slice();
    }

    get lastNeed() {
        if (!this._pending || this._pending.length === 0) return 0;
        if (this.encoding !== "utf8") return 0;
        const lead = this._pending[0];
        let needed;
        if (lead >= 0xc2 && lead <= 0xdf) needed = 2;
        else if (lead >= 0xe0 && lead <= 0xef) needed = 3;
        else if (lead >= 0xf0 && lead <= 0xf4) needed = 4;
        else needed = this._pending.length;
        return Math.max(0, needed - this._pending.length);
    }

    get lastTotal() {
        if (!this._pending || this._pending.length === 0) return 0;
        return this._pending.length + this.lastNeed;
    }

    write(buffer) {
        if (typeof buffer === "string") return buffer;
        const bytes = toBytes(buffer);
        return this._decode(bytes);
    }

    end(buffer) {
        const prefix = buffer === undefined ? "" : this.write(buffer);
        if (!this._pending || this._pending.length === 0) return prefix;
        const tail = this._flush();
        this._pending = null;
        return prefix + tail;
    }

    text(buffer, offset) {
        this._pending = null;
        return this.write(buffer.slice(offset || 0));
    }

    reset() {
        this._pending = null;
        return this;
    }

    _decode(bytes) {
        if (bytes.length === 0) return "";
        switch (this.encoding) {
            case "utf8": {
                const combined = concat(this._pending, bytes);
                const cut = trailingUtf8Bytes(combined);
                if (cut === 0) {
                    this._pending = null;
                    return codec.decodeBytes(combined, "utf8");
                }
                const prefixLength = combined.length - cut;
                this._pending = combined.slice(prefixLength);
                return prefixLength === 0
                    ? ""
                    : codec.decodeBytes(combined.subarray(0, prefixLength), "utf8");
            }
            case "utf16le": {
                const combined = concat(this._pending, bytes);
                const even = combined.length - (combined.length % 2);
                this._pending = even === combined.length
                    ? null
                    : combined.slice(even);
                return even === 0
                    ? ""
                    : codec.decodeBytes(combined.subarray(0, even), "utf16le");
            }
            case "base64":
            case "base64url": {
                const combined = concat(this._pending, bytes);
                const usable = combined.length - (combined.length % 3);
                this._pending = usable === combined.length
                    ? null
                    : combined.slice(usable);
                return usable === 0
                    ? ""
                    : codec.decodeBytes(combined.subarray(0, usable), this.encoding);
            }
            default:
                this._pending = null;
                return codec.decodeBytes(bytes, this.encoding);
        }
    }

    _flush() {
        const pending = this._pending;
        if (!pending || pending.length === 0) return "";
        switch (this.encoding) {
            case "utf8":
                return codec.decodeBytes(pending, "utf8");
            case "utf16le":
                // Node drops a trailing odd byte for utf16le.
                return "";
            case "base64":
            case "base64url":
                return codec.decodeBytes(pending, this.encoding);
            default:
                return "";
        }
    }
}

Object.defineProperty(StringDecoder.prototype, Symbol.toStringTag, {
    value: "StringDecoder",
    configurable: true,
});

const module = { StringDecoder };
if (typeof globalThis.__njs_register_builtin === "function") {
    globalThis.__njs_register_builtin("node:string_decoder", module);
}
})();
