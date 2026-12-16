import { invalidArgType, invalidArgValue } from "../errors.js";
import { Buffer } from "../buffer.js";

export function pskHandler(socket, options) {
    const { pskCallback, isServer } = options;
    if (!pskCallback) return null;
    return (hint, maxIdentity, maxKey) => {
        const value = isServer ? pskCallback(socket, hint) : pskCallback(hint ?? null);
        if (value == null) return null;
        if (typeof value !== "object") throw invalidArgType("ret", "Object", value);
        const psk = isServer && ArrayBuffer.isView(value) ? value : value.psk;
        if (!ArrayBuffer.isView(psk)) throw invalidArgType("psk", "ArrayBufferView", psk);
        if (psk.byteLength > maxKey) throw invalidArgValue("psk.byteLength", psk.byteLength);
        const identity = isServer ? undefined : value.identity;
        if (!isServer) {
            if (typeof identity !== "string") throw invalidArgType("identity", "string", identity);
            if (identity.includes("\0") || Buffer.byteLength(identity) >= maxIdentity)
                throw invalidArgValue("identity", identity);
        }
        return { identity, psk: Buffer.from(psk.buffer, psk.byteOffset, psk.byteLength) };
    };
}
