import { Buffer } from "../buffer.js";

const identifiers = new WeakMap();
let nextId = 1;

function sequence(items, encode) {
    let key = "a" + items.length;
    for (const item of items) {
        const part = encode(item);
        key += ":" + part.length + ":" + part;
    }
    return key;
}

function identity(value) {
    if (value === undefined) return "";
    if (value === null) return "n";
    if (Array.isArray(value)) return sequence(value, identity);
    if (ArrayBuffer.isView(value)) {
        const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        return "v" + bytes.length + ":" + bytes.toString("base64");
    }
    if (typeof value === "object" || typeof value === "function") {
        if (!identifiers.has(value)) identifiers.set(value, nextId++);
        return "o" + identifiers.get(value);
    }
    const text = String(value);
    return (typeof value)[0] + text.length + ":" + text;
}

function material(value, passphrase, field) {
    if (!value) return "";
    if (!Array.isArray(value)) return identity(value) + ":" + identity(passphrase);
    return sequence(value, (item) => {
        const raw = item?.[field] ?? item;
        return identity(raw) + ":" + identity(item?.passphrase ?? passphrase);
    });
}

export function policyKey(options) {
    const o = options;
    return [
        "",
        identity(o.ca),
        identity(o.cert),
        o.clientCertEngine,
        o.ciphers,
        material(o.key, o.passphrase, "pem"),
        material(o.pfx, o.passphrase, "buf"),
        o.rejectUnauthorized,
        o.servername === o.host ? "" : o.servername,
        o.minVersion,
        o.maxVersion,
        o.secureProtocol,
        identity(o.crl),
        o.honorCipherOrder,
        o.ecdhCurve,
        o.dhparam,
        o.secureOptions,
        o.sessionIdContext,
        JSON.stringify(o.sigalgs),
        o.privateKeyIdentifier,
        o.privateKeyEngine,
        identity(o.secureContext),
        identity(o.allowPartialTrustChain),
        identity(o.ALPNProtocols),
        identity(o.certificateCompression),
        identity(o.minDHSize),
        identity(o.pskCallback),
        identity(o.requestOCSP),
        identity(o.session),
    ].join(":");
}

export function verificationKey(options) {
    return options.checkServerIdentity ? ":" + identity(options.checkServerIdentity) : "";
}
