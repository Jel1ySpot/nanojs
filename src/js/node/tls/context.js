import native from "njs:native/tls";
import runtime from "njs:native/runtime";
import { getBuiltin } from "../../registry.js";
import { Buffer as BufferCtor } from "../buffer.js";
import { invalidArgType, invalidArgValue, codedError } from "../errors.js";
import { validateInt32, validateString, validateFunction, validateNumber } from "../validators.js";
import { DEFAULT_CIPHER_LIST } from "../cipher_list.js";
import { convertALPNProtocols } from "../tls_helpers.js";
export const defaults = {
    DEFAULT_CIPHERS: runtime.tlsCiphers ?? DEFAULT_CIPHER_LIST,
    DEFAULT_MIN_VERSION: runtime.tlsMin ?? "TLSv1.2",
    DEFAULT_MAX_VERSION: runtime.tlsMax ?? "TLSv1.3",
};
function text(value, name) {
    if (typeof value === "string") return value;
    if (ArrayBuffer.isView(value))
        return BufferCtor.from(value.buffer, value.byteOffset, value.byteLength).toString();
    throw invalidArgType("options." + name, ["string", "Buffer", "TypedArray", "DataView"], value);
}
function list(input) {
    return !input ? [] : Array.isArray(input) ? input : [input];
}
function string(options, name) {
    const s = options[name];
    if (s != null) {
        validateString(s, "options." + name);
        if (s.includes("\0")) throw invalidArgValue("options." + name, s);
    }
    return s;
}
function versions(options) {
    let { minVersion, maxVersion, secureProtocol } = options;
    if (/^SSLv[23](?:_.*)?$/.test(secureProtocol))
        throw codedError(
            "ERR_TLS_INVALID_PROTOCOL_METHOD",
            secureProtocol.slice(0, 5) + " methods disabled",
            TypeError
        );
    if (secureProtocol) {
        if (minVersion || maxVersion)
            throw codedError(
                "ERR_TLS_PROTOCOL_VERSION_CONFLICT",
                'TLS protocol version "' +
                    (minVersion || maxVersion) +
                    '" conflicts with secureProtocol "' +
                    secureProtocol +
                    '"',
                TypeError
            );
        const proto = secureProtocol.replace(/_(?:client_|server_)?method$/, "");
        if (proto === "TLS" || proto === "SSLv23") {
            minVersion = proto === "SSLv23" ? getBuiltin("tls").DEFAULT_MIN_VERSION : "TLSv1";
            maxVersion = proto === "SSLv23" ? "TLSv1.2" : "TLSv1.3";
        } else if (["TLSv1", "TLSv1_1", "TLSv1_2"].includes(proto)) {
            minVersion = maxVersion = proto.replace("_", ".");
        } else
            throw codedError(
                "ERR_TLS_INVALID_PROTOCOL_METHOD",
                "Unknown method: " + secureProtocol,
                TypeError
            );
    }
    const tls = getBuiltin("tls");
    minVersion ??= tls.DEFAULT_MIN_VERSION;
    maxVersion ??= tls.DEFAULT_MAX_VERSION;
    for (const [value, label] of [
        [minVersion, "minimum"],
        [maxVersion, "maximum"],
    ])
        if (!["TLSv1", "TLSv1.1", "TLSv1.2", "TLSv1.3"].includes(value))
            throw codedError(
                "ERR_TLS_INVALID_PROTOCOL_VERSION",
                '"' + value + '" is not a valid ' + label + " TLS protocol version",
                TypeError
            );
    return { minVersion, maxVersion };
}
export function alpn(options) {
    if (options.ALPNCallback && options.ALPNProtocols)
        throw codedError(
            "ERR_TLS_ALPN_CALLBACK_WITH_PROTOCOLS",
            "The ALPNCallback and ALPNProtocols TLS options are mutually exclusive",
            TypeError
        );
    if (options.SNICallback != null) validateFunction(options.SNICallback, "options.SNICallback");
    if (options.pskCallback != null) validateFunction(options.pskCallback, "options.pskCallback");
    if (options.pskIdentityHint != null)
        validateString(options.pskIdentityHint, "options.pskIdentityHint");
    if (options.handshakeTimeout !== undefined)
        validateNumber(options.handshakeTimeout, "options.handshakeTimeout");
    const out = {};
    convertALPNProtocols(options.ALPNProtocols, out);
    const bytes = out.ALPNProtocols;
    const protocols = [];
    if (bytes)
        for (let i = 0; i < bytes.length; ) {
            const n = bytes[i++];
            protocols.push(bytes.toString("utf8", i, i + n));
            i += n;
        }
    return protocols;
}
export function validateTicket(value) {
    if (!ArrayBuffer.isView(value))
        throw invalidArgType("options.ticketKeys", ["Buffer", "TypedArray", "DataView"], value);
    if (value.byteLength !== 48)
        throw invalidArgValue("options.ticketKeys", value.byteLength, "must be exactly 48 bytes");
}
function unpack(pfx, passphrase) {
    try {
        return getBuiltin("crypto").parsePKCS12(
            typeof pfx === "string" ? BufferCtor.from(pfx) : pfx,
            { passphrase }
        );
    } catch (e) {
        if (e.code === "ERR_OSSL_PKCS12_MAC_VERIFY_FAILURE") throw new Error("mac verify failure");
        if (e.code === "ERR_CRYPTO_UNSUPPORTED_OPERATION")
            throw codedError(e.code, "Unsupported PKCS12 PFX data");
        if (e.code === "ERR_CRYPTO_OPERATION_FAILED") throw new Error("not enough data");
        throw e;
    }
}

const handles = new WeakMap();
class Context {
    constructor(options) {
        handles.set(this, options);
        this.rebuild(options);
    }
    rebuild(options) {
        const handle = native._createContext(options);
        handles.set(this, options);
        if (this.ticketCallback) handle.enable_ticket_callback();
        this.handle = handle;
    }
    enableTicketKeyCallback() {
        this.handle.enable_ticket_callback();
        this.ticketCallback = (name, iv, encrypt) =>
            this.onticketkeycallback(BufferCtor.from(name), BufferCtor.from(iv), encrypt);
    }
    get _external() {
        if (!handles.has(this)) throw new TypeError("Illegal invocation");
        return this.handle;
    }
    addCRL(crl) {
        const opts = handles.get(this);
        this.rebuild({ ...opts, crls: [...opts.crls, text(crl, "crl")] });
    }
    setOptions(bits) {
        const data = handles.get(this);
        if (!data) throw new TypeError("Illegal invocation");
        validateNumber(bits, "options");
        this.rebuild({ ...data, secureOptions: (data.secureOptions | bits) >>> 0 });
    }
    addCACert(cert) {
        const data = handles.get(this);
        if (!data) throw new TypeError("Illegal invocation");
        const pem = text(cert, "ca");
        this.rebuild({
            ...data,
            ca: (data.ca ?? getBuiltin("tls").getCACertificates().join("\n")) + "\n" + pem,
        });
    }
    getCertificate() {
        const data = handles.get(this);
        return data.certs[0] ? new (getBuiltin("crypto").X509Certificate)(data.certs[0]).raw : null;
    }
}
export function SecureContext(secureProtocol, secureOptions, minVersion, maxVersion) {
    if (!new.target)
        return new SecureContext(secureProtocol, secureOptions, minVersion, maxVersion);
    this.context = new Context(
        normalize({ secureProtocol, secureOptions, minVersion, maxVersion })
    );
}
function normalize(options) {
    const range = versions(options);
    const certificateCompression = options.certificateCompression ?? [];
    if (!Array.isArray(certificateCompression))
        throw invalidArgType("options.certificateCompression", "Array", certificateCompression);
    if (certificateCompression.length) {
        const supported = native._compressionAlgorithms();
        for (const algorithm of certificateCompression) {
            if (!["zlib", "brotli", "zstd"].includes(algorithm))
                throw invalidArgValue(
                    "options.certificateCompression",
                    algorithm,
                    "must be 'zlib', 'brotli', or 'zstd'"
                );
            if (!supported.includes(algorithm))
                throw codedError(
                    "ERR_NANOJS_UNSUPPORTED",
                    "Unavailable certificate compression algorithm: " + algorithm
                );
        }
        if (range.maxVersion !== "TLSv1.3")
            throw invalidArgValue(
                "options.certificateCompression",
                certificateCompression,
                "requires TLSv1.3"
            );
    }
    const ciphers = string(options, "ciphers") || getBuiltin("tls").DEFAULT_CIPHERS;
    const legacy = [],
        modern = [];
    for (const c of ciphers.split(":"))
        if (c) (c.startsWith("TLS_") || c.startsWith("!TLS_") ? modern : legacy).push(c);
    if (!modern.length && !legacy.length)
        throw invalidArgValue("options.ciphers", ciphers.split(":"));
    const { sessionTimeout, ticketKeys, passphrase } = options;
    if (sessionTimeout != null) validateInt32(sessionTimeout, "options.sessionTimeout", 0);
    if (ticketKeys != null) validateTicket(ticketKeys);
    for (const prop of ["clientCertEngine", "privateKeyEngine", "privateKeyIdentifier"])
        string(options, prop);
    if (options.clientCertEngine || options.privateKeyEngine)
        throw codedError(
            "ERR_CRYPTO_CUSTOM_ENGINE_NOT_SUPPORTED",
            "Crypto engines are not supported"
        );
    let ca = options.ca
        ? list(options.ca)
              .map((v) =>
                  text(v, "ca").replace(
                      /-----(BEGIN|END) (?:TRUSTED|X509) CERTIFICATE-----/g,
                      "-----$1 CERTIFICATE-----"
                  )
              )
              .join("\n")
        : null;
    const certs = list(options.cert).map((v) => text(v, "cert"));
    const keys = list(options.key).map((v) => {
        let pass = passphrase;
        if (Array.isArray(options.key) && v?.pem) {
            pass = v.passphrase ?? pass;
            v = v.pem;
        }
        const key = text(v, "key");
        if (pass == null) return key;
        validateString(pass, "options.passphrase");
        return getBuiltin("crypto")
            .createPrivateKey({ key, passphrase: pass })
            .export({ format: "pem", type: "pkcs8" });
    });
    for (const value of list(options.pfx)) {
        const bundle = unpack(value.buf ?? value, value.passphrase ?? passphrase);
        if (!bundle.privateKey) throw new Error("Unable to load private key from PFX data");
        if (options.ca == null && bundle.additionalCertificates.length)
            ca =
                (ca ?? getBuiltin("tls").getCACertificates().join("\n")) +
                "\n" +
                bundle.additionalCertificates.join("\n");
        keys.push(bundle.privateKey.export({ format: "pem", type: "pkcs8" }));
        certs.push(
            [bundle.certificate, ...bundle.additionalCertificates]
                .filter(Boolean)
                .map((c) => c.toString())
                .join("\n")
        );
    }
    if (keys.length < 2 && certs.length > 1) certs.splice(0, certs.length, certs.join("\n"));
    const sigalgs = string(options, "sigalgs"),
        ecdhCurve = string(options, "ecdhCurve");
    const dhparam = options.dhparam ? text(options.dhparam, "dhparam") : null;
    if (options.secureOptions != null)
        validateNumber(options.secureOptions, "options.secureOptions");
    return {
        ...range,
        certificateCompression: certificateCompression.slice(),
        ca,
        certs,
        keys,
        crls: list(options.crl).map((v) => text(v, "crl")),
        legacy: legacy.join(":"),
        modern: modern.join(":"),
        partial: !!options.allowPartialTrustChain,
        secureOptions:
            ((options.secureOptions ?? 0) | (options.honorCipherOrder ? 0x400000 : 0)) >>> 0,
        sessionTimeout,
        sessionIdContext: string(options, "sessionIdContext"),
        sigalgs,
        ecdhCurve,
        dhparam,
    };
}
export function createSecureContext(options = {}) {
    const context = Object.create(SecureContext.prototype);
    context.context = new Context(normalize(options ?? {}));
    return context;
}
export function getContext(options) {
    const ctx = options.secureContext ?? getBuiltin("tls").createSecureContext(options);
    if (!(ctx instanceof SecureContext))
        throw invalidArgType("options.secureContext", "SecureContext", ctx);
    return ctx;
}
export function hasCredentials(context) {
    const options = handles.get(context.context);
    return !!(options.certs.length || options.crls.length || options.ca != null);
}
export function selectContext(base, selected) {
    if (!selected) return null;
    const first = handles.get(base.context);
    const next = handles.get(selected.context);
    if (!first || !next) throw codedError("ERR_TLS_INVALID_SNI_CONTEXT", "Invalid SNI context");
    if (next.ca != null && !first.crls.length) return selected.context.handle;
    if (!next.certs.length && !next.crls.length && next.ca == null) return null;
    return native._createContext({
        ...next,
        ca: next.ca ?? first.ca,
        crls: [...first.crls, ...next.crls],
    });
}
