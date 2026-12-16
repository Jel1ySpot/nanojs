import { invalidArgType } from "./errors.js";
import url from "./url.js";
import { Buffer } from "./buffer.js";

import native from "njs:native/tls";

const lists = new Map();

function invalid(message, code = "ERR_INVALID_ARG_TYPE") {
    const error = new TypeError(message);
    error.code = code;
    return error;
}

export function getCACertificates(type = "default") {
    if (typeof type !== "string") throw invalid("The 'type' argument must be a string");
    if (!["bundled", "default", "system", "extra"].includes(type)) {
        throw invalid("Invalid CA certificate type: " + type, "ERR_INVALID_ARG_VALUE");
    }
    if (!lists.has(type)) lists.set(type, Object.freeze(native._caCertificates(type)));
    return lists.get(type);
}

export function setDefaultCACertificates(certs) {
    if (!Array.isArray(certs)) throw invalidArgType("certs", "Array", certs);
    const pem = Array.from(certs, (cert, index) => {
        if (typeof cert === "string") return cert;
        if (ArrayBuffer.isView(cert)) {
            return Buffer.from(
                new Uint8Array(cert.buffer, cert.byteOffset, cert.byteLength)
            ).toString();
        }
        throw invalidArgType(
            "certs[" + index + "]",
            ["string", "ArrayBufferView"],
            cert,
            "argument"
        );
    });
    if (!native._replaceCertificates(pem)) {
        const error = new Error("No valid certificates found in the provided array");
        error.code = "ERR_CRYPTO_OPERATION_FAILED";
        throw error;
    }
    lists.delete("default");
}

export function convertALPNProtocols(protocols, out) {
    if (Array.isArray(protocols)) {
        const chunks = [];
        for (const [index, name] of protocols.entries()) {
            if (typeof name !== "string")
                throw invalid("protocols[" + index + "] must be a string");
            const bytes = Buffer.from(name);
            if (bytes.length === 0) {
                throw invalid(
                    "protocols[" + index + "] must be non-empty",
                    "ERR_INVALID_ARG_VALUE"
                );
            }
            if (bytes.length > 255) {
                const error = new RangeError(
                    "The byte length of the protocol at index " +
                        index +
                        " exceeds the maximum length. It must be <= 255. Received " +
                        bytes.length
                );
                error.code = "ERR_OUT_OF_RANGE";
                throw error;
            }
            chunks.push(Buffer.from([bytes.length]), bytes);
        }
        out.ALPNProtocols = Buffer.concat(chunks);
    } else if (ArrayBuffer.isView(protocols)) {
        const bytes = Buffer.from(
            new Uint8Array(protocols.buffer, protocols.byteOffset, protocols.byteLength)
        );
        for (let i = 0; i < bytes.length; ) {
            const size = bytes[i++];
            if (!size || i + size > bytes.length) {
                throw invalid("Invalid length-prefixed ALPN protocol", "ERR_INVALID_ARG_VALUE");
            }
            i += size;
        }
        out.ALPNProtocols = bytes;
    }
}

// Node's legacy subjectaltname field can contain JSON-quoted strings.
// Commas inside quoted values never introduce another SAN entry.
function altNames(input) {
    const result = [];
    let field = "";
    for (let i = 0; i < input.length; ) {
        if (input.startsWith(", ", i)) {
            result.push(field);
            field = "";
            i += 2;
        } else if (input[i] === '"') {
            const start = i++;
            while (i < input.length && input[i] !== '"') i += input[i] === "\\" ? 2 : 1;
            try {
                field += JSON.parse(input.slice(start, ++i));
            } catch {
                throw invalid(
                    "Invalid subject alternative name string",
                    "ERR_TLS_CERT_ALTNAME_FORMAT"
                );
            }
        } else {
            field += input[i++];
        }
    }
    result.push(field);
    return result;
}

function matches(host, pattern) {
    if (!pattern || /[^\x21-\x7e]/.test(pattern) || /[^\x21-\x7e]/.test(host)) return false;
    const labels = host.toLowerCase().split(".");
    const names = pattern.replace(/\.$/, "").toLowerCase().split(".");
    if (labels.length !== names.length || names.includes("") || labels.includes("")) return false;
    if (names.slice(1).some((name, i) => name !== labels[i + 1] || name.includes("*")))
        return false;
    const parts = names[0].split("*");
    if (parts.length === 1) return labels[0] === names[0];
    if (parts.length !== 2 || labels.length < 3 || names[0].includes("xn--")) return false;
    return (
        labels[0].length >= parts[0].length + parts[1].length &&
        labels[0].startsWith(parts[0]) &&
        labels[0].endsWith(parts[1])
    );
}

export function checkServerIdentity(hostname, cert) {
    const host = String(hostname).replace(/\.$/, "");
    const address = native._canonicalIp(
        host.startsWith("[") && host.endsWith("]") && host.includes(":") ? host.slice(1, -1) : host
    );
    const forbidden = !address && /[\x00-\x20#%/:<>?@[\\\]\^|\x7f]/.test(host);
    const ascii = address || forbidden ? "" : url.domainToASCII(host);
    const dns = [];
    const ips = [];
    for (const item of altNames(cert.subjectaltname || "")) {
        if (item.startsWith("DNS:")) dns.push(item.slice(4));
        if (item.startsWith("IP Address:")) {
            const ip = native._canonicalIp(item.slice(11));
            if (ip) ips.push(ip);
        }
    }
    let reason;
    if (forbidden) reason = "Host contains a forbidden host code point";
    else if (!address && native._canonicalIp(ascii)) reason = "Host is a non-canonical IP address";
    else if (address) {
        if (ips.includes(address)) return;
        reason = "IP: " + host + " is not in the cert's list: " + ips.join(", ");
    } else if (dns.length) {
        if (dns.some((name) => matches(ascii, name))) return;
        reason = "Host: " + host + ". is not in the cert's altnames: " + cert.subjectaltname;
    } else if (cert.subject?.CN) {
        const names = [].concat(cert.subject.CN);
        if (names.some((name) => matches(ascii, name))) return;
        reason = "Host: " + host + ". is not cert's CN: " + cert.subject.CN;
    } else {
        reason = "Cert does not contain a DNS name";
    }
    const error = new Error("Hostname/IP does not match certificate's altnames: " + reason);
    return Object.assign(error, { code: "ERR_TLS_CERT_ALTNAME_INVALID", reason, host, cert });
}
