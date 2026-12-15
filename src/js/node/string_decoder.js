import codec from "../codec.js";
import { Buffer } from "./buffer.js";
import { invalidThis, codedError } from "./errors.js";
import { validateBuffer } from "./validators.js";

function trailingUtf8Bytes(bytes) {
    let index = bytes.length - 1;
    while (index >= 0 && (bytes[index] & 0xc0) === 0x80) index -= 1;
    if (index < 0) return 0;
    const lead = bytes[index];
    let needed;
    if (lead < 0x80) return 0;
    if (lead >= 0xc0 && lead <= 0xdf) needed = 2;
    else if (lead >= 0xe0 && lead <= 0xef) needed = 3;
    else if (lead >= 0xf0 && lead <= 0xf7) needed = 4;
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

function StringDecoder(encoding) {
    if (this == null) return new StringDecoder(encoding);
    this.encoding = codec.normalizeEncoding(encoding || "utf8");
    this._pending = null;
}

class DecoderMethods {
    get lastChar() {
        const result = Buffer.alloc(4);
        if (this._pending) result.set(this._pending);
        return result;
    }
    get lastNeed() {
        return this.lastTotal - (this._pending?.length ?? 0);
    }
    get lastTotal() {
        if (!this._pending) return 0;
        if (this.encoding === "utf16le") return this._pending.length > 1 ? 4 : 2;
        if (this.encoding !== "utf8") return 3;
        return this._pending[0] < 0xe0 ? 2 : this._pending[0] < 0xf0 ? 3 : 4;
    }
    write(buffer) {
        if (!Object.hasOwn(this, "_pending")) throw invalidThis("StringDecoder");
        if (typeof buffer === "string") return buffer;
        validateBuffer(buffer, "buf");
        const bytes = codec.asUint8Array(buffer);
        if (bytes.length > 0x1fffffe8 && Buffer.stringLength(bytes, this.encoding) > 0x1fffffe8)
            throw codedError(
                "ERR_STRING_TOO_LONG",
                "Cannot create a string longer than 0x1fffffe8 characters"
            );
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
                this._pending = Uint8Array.prototype.slice.call(combined, prefixLength);
                return prefixLength === 0
                    ? ""
                    : codec.decodeBytes(combined.subarray(0, prefixLength), "utf8");
            }
            case "utf16le": {
                const combined = concat(this._pending, bytes);
                let even = combined.length - (combined.length % 2);
                if (
                    even >= 2 &&
                    (even === combined.length || this._pending?.length === 2) &&
                    (combined[even - 1] & 0xfc) === 0xd8
                )
                    even -= 2;
                this._pending =
                    even === combined.length
                        ? null
                        : Uint8Array.prototype.slice.call(combined, even);
                return even === 0 ? "" : codec.decodeBytes(combined.subarray(0, even), "utf16le");
            }
            case "base64":
            case "base64url": {
                const combined = concat(this._pending, bytes);
                const usable = combined.length - (combined.length % 3);
                this._pending =
                    usable === combined.length
                        ? null
                        : Uint8Array.prototype.slice.call(combined, usable);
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
                return codec.decodeBytes(pending, "utf16le");
            case "base64":
            case "base64url":
                return codec.decodeBytes(pending, this.encoding);
            default:
                return "";
        }
    }
}

StringDecoder.prototype = DecoderMethods.prototype;
StringDecoder.prototype.constructor = StringDecoder;
Object.defineProperty(StringDecoder.prototype, Symbol.toStringTag, {
    value: "StringDecoder",
    configurable: true,
});

const module = { StringDecoder };

export default module;
