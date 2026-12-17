import { outOfRange, invalidArgType } from "../errors.js";
import { validateEncoding } from "../validators.js";
import std from "njs:native/std";
import { cryptoKeyStateOf } from "../../webcrypto.js";
import { keyObjectStates } from "../key_object.js";
import { Buffer as BufferClass } from "../buffer.js";
import codec from "../../codec.js";
import { bufferView } from "../../byte_views.js";

const defer = std.process.nextTick;
const MAX_LENGTH = 2147483647;

function toBuffer(bytes) {
    // Share the native Uint8Array's backing store instead of copying.
    return BufferClass.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function updateBytes(data, inputEncoding, argumentName) {
    if (typeof data === "string") {
        validateEncoding(data, inputEncoding);
        return codec.encodeString(data, inputEncoding);
    }
    if (ArrayBuffer.isView(data)) {
        return bufferView(data);
    }
    throw invalidArgType(
        argumentName,
        "of type string or an instance of Buffer, TypedArray, or DataView",
        data
    );
}

function validateSize(value, name) {
    if (typeof value !== "number") {
        throw invalidArgType(name, "of type number", value);
    }
    if (!Number.isFinite(value)) {
        throw outOfRange(name, ">= 0 && <= " + MAX_LENGTH, value);
    }
    const size = Math.trunc(value);
    if (size < 0 || size > MAX_LENGTH) {
        throw outOfRange(name, ">= 0 && <= " + MAX_LENGTH, value);
    }
    return size;
}

function bytesToBigInt(bytes) {
    const view = bufferView(bytes);
    if (view === null || view.byteLength === 0) return 0n;
    return BigInt("0x" + BufferClass.from(view).toString("hex"));
}

function bigIntToBytes(value, length) {
    let hex = value.toString(16);
    if (hex.length % 2 !== 0) hex = "0" + hex;
    let bytes =
        hex.length === 0 || value === 0n ? new Uint8Array(0) : codec.encodeString(hex, "hex");
    if (length === undefined) return bytes;
    if (bytes.byteLength > length) {
        bytes = bytes.subarray(bytes.byteLength - length);
    } else if (bytes.byteLength < length) {
        const padded = new Uint8Array(length);
        padded.set(bytes, length - bytes.byteLength);
        bytes = padded;
    }
    return new Uint8Array(bytes);
}

let warnedCryptoKey = false;
export function warnCryptoKey() {
    if (!warnedCryptoKey) {
        warnedCryptoKey = true;
        process.emitWarning(
            "Passing a CryptoKey to node:crypto functions is deprecated.",
            "DeprecationWarning",
            "DEP0203"
        );
    }
}
function secretKeyBytes(value) {
    const state = keyObjectStates.get(value);
    if (state && state.type === "secret") return new Uint8Array(state.secret);
    const cryptoState = cryptoKeyStateOf(value);
    if (cryptoState && cryptoState.type === "secret" && cryptoState.raw) {
        warnCryptoKey();
        return new Uint8Array(cryptoState.raw);
    }
    return null;
}

function keyStateOf(key) {
    const state = keyObjectStates.get(key);
    if (!state) {
        throw invalidArgType(
            "key",
            "an instance of KeyObject, a string, or an object with a key property",
            key
        );
    }
    return state;
}

export {
    toBuffer,
    updateBytes,
    secretKeyBytes,
    defer,
    MAX_LENGTH,
    validateSize,
    bytesToBigInt,
    bigIntToBytes,
    keyStateOf,
};
