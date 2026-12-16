import native from "njs:native/crypto";
import { bufferView } from "../../byte_views.js";
import { Buffer } from "../buffer.js";
import { keyObjectStates } from "../key_object.js";
import { codedError, invalidArgType, invalidArgValue } from "../errors.js";
import { validateObject, validateString, validateUint32 } from "../validators.js";
import Transform from "../stream/transform.js";
import { updateBytes, toBuffer } from "./common.js";

const algorithms = new Map([
    ["blake2bmac", ["customization", "salt", "outputLength"]],
    ["blake2smac", ["customization", "salt", "outputLength"]],
    ["cmac", ["cipher"]],
    ["gmac", ["cipher", "iv"]],
    ["hmac", ["digest"]],
    ["kmac-128", ["customization", "outputLength"]],
    ["kmac-256", ["customization", "outputLength"]],
    ["kmac128", ["customization", "outputLength"]],
    ["kmac256", ["customization", "outputLength"]],
    ["poly1305", []],
    ["siphash", ["outputLength"]],
]);
export function getMacs() {
    return [...algorithms.keys()];
}
function nameOf(name, value) {
    validateString(value, name);
    if (!value || value.includes("\0")) throw invalidArgValue(name, value);
    return value.toLowerCase();
}
function source(name, value) {
    const view = bufferView(value);
    if (view === null)
        throw invalidArgType(name, ["ArrayBuffer", "Buffer", "TypedArray", "DataView"], value);
    return view;
}
function encoding(name, value) {
    if (value === undefined) return;
    validateString(value, name);
    if (value !== "buffer" && !Buffer.isEncoding(value)) throw invalidArgValue(name, value);
}
class Mac extends Transform {
    #handle;
    constructor(handle) {
        super();
        this.#handle = handle;
    }
    #check() {
        if (!this.#handle) throw codedError("ERR_CRYPTO_MAC_FINALIZED", "MAC already finalized");
    }
    update(data, inputEncoding) {
        this.#check();
        if (typeof data === "string") encoding("inputEncoding", inputEncoding);
        this.#handle.update(updateBytes(data, inputEncoding, "data"));
        return this;
    }
    final(outputEncoding) {
        this.#check();
        encoding("outputEncoding", outputEncoding);
        const bytes = toBuffer(this.#handle.digest());
        this.#handle = null;
        return outputEncoding === undefined || outputEncoding === "buffer"
            ? bytes
            : bytes.toString(outputEncoding);
    }
    _transform(chunk, enc, done) {
        try {
            this.update(chunk, enc);
        } catch (error) {
            done(error);
            return;
        }
        done();
    }
    _flush(done) {
        let result;
        try {
            result = this.final();
        } catch (error) {
            done(error);
            return;
        }
        done(null, result);
    }
}
export function createMac(algorithm, key, options = {}) {
    const name = nameOf("algorithm", algorithm);
    const fields = algorithms.get(name);
    if (!fields) throw codedError("ERR_CRYPTO_INVALID_MAC", "Invalid MAC: " + algorithm, TypeError);
    const secret = keyObjectStates.get(key);
    const bytes = secret?.type === "secret" ? new Uint8Array(secret.secret) : bufferView(key);
    if (!bytes)
        throw invalidArgType(
            "key",
            ["ArrayBuffer", "Buffer", "TypedArray", "DataView", "KeyObject"],
            key
        );
    validateObject(options, "options");
    const params = Object.create(null);
    for (const field of ["digest", "cipher", "iv", "customization", "salt", "outputLength"]) {
        const value = options[field];
        const prop = "options." + field;
        if (value === undefined) continue;
        if (!fields.includes(field))
            throw invalidArgValue(prop, value, "is not supported by MAC " + name);
        if (field === "digest" || field === "cipher") params[field] = nameOf(prop, value);
        else if (field === "outputLength") {
            validateUint32(value, prop);
            params[field] = value;
        } else params[field] = source(prop, value);
    }
    for (const field of fields)
        if (["digest", "cipher", "iv"].includes(field) && params[field] === undefined)
            throw invalidArgValue("options." + field, undefined, "is required for MAC " + name);
    return new Mac(native.macCreate(name, bytes, params));
}
