import native from "njs:native/crypto";
import { validateString, validateObject, validateBoolean } from "../validators.js";
import { codedError, invalidArgType, invalidArgValue } from "../errors.js";
import { Buffer as BufferClass } from "../buffer.js";
import codec from "../../codec.js";
import { bufferView } from "../../byte_views.js";
import { toBuffer } from "./common.js";
import { createHash } from "./hash.js";
import { pemEncode, KeyObject, resolveKey, createPublicKey } from "./keys.js";
import { legacyAccess } from "./info_access.js";
import { verify } from "./sign.js";

const NAME_OIDS = {
    "2.5.4.3": "CN",
    "2.5.4.4": "SN",
    "2.5.4.5": "serialNumber",
    "2.5.4.6": "C",
    "2.5.4.7": "L",
    "2.5.4.8": "ST",
    "2.5.4.9": "street",
    "2.5.4.10": "O",
    "2.5.4.11": "OU",
    "2.5.4.12": "title",
    "2.5.4.15": "businessCategory",
    "2.5.4.17": "postalCode",
    "2.5.4.42": "GN",
    "2.5.4.43": "initials",
    "2.5.4.46": "dnQualifier",
    "1.2.840.113549.1.9.1": "emailAddress",
    "1.3.6.1.4.1.311.60.2.1.3": "jurisdictionC",
};

const SIGNATURE_ALGORITHMS = {
    "1.2.840.113549.1.1.4": { name: "md5WithRSAEncryption", hash: "md5" },
    "1.2.840.113549.1.1.5": { name: "sha1WithRSAEncryption", hash: "sha1" },
    "1.2.840.113549.1.1.11": { name: "sha256WithRSAEncryption", hash: "sha256" },
    "1.2.840.113549.1.1.12": { name: "sha384WithRSAEncryption", hash: "sha384" },
    "1.2.840.113549.1.1.13": { name: "sha512WithRSAEncryption", hash: "sha512" },
    "1.2.840.10045.4.3.2": { name: "ecdsa-with-SHA256", hash: "sha256" },
    "1.2.840.10045.4.3.3": { name: "ecdsa-with-SHA384", hash: "sha384" },
    "1.2.840.10045.4.3.4": { name: "ecdsa-with-SHA512", hash: "sha512" },
    "1.3.101.112": { name: "ED25519", hash: null },
    "1.2.840.113549.1.1.10": { name: "RSASSA-PSS", hash: null },
};

function derRead(bytes, offset) {
    if (offset + 2 > bytes.byteLength) {
        throw codedError("ERR_OSSL_ASN1_HEADER_TOO_LONG", "Invalid DER header");
    }
    const start = offset;
    const tag = bytes[offset];
    let position = offset + 1;
    let length = bytes[position];
    position += 1;
    if (length & 0x80) {
        const count = length & 0x7f;
        if (count === 0 || count > 4 || position + count > bytes.byteLength) {
            throw codedError("ERR_OSSL_ASN1_HEADER_TOO_LONG", "Invalid DER length");
        }
        length = 0;
        for (let index = 0; index < count; index += 1) {
            length = length * 256 + bytes[position + index];
        }
        position += count;
    }
    const contentStart = position;
    const end = contentStart + length;
    if (end > bytes.byteLength) {
        throw codedError("ERR_OSSL_ASN1_UNEXPECTED_EOF", "Unexpected end of DER data");
    }
    return { tag, start, contentStart, end };
}

function derChildren(bytes, start, end) {
    const children = [];
    let offset = start;
    while (offset < end) {
        const child = derRead(bytes, offset);
        children.push(child);
        offset = child.end;
    }
    return children;
}

function derContent(bytes, node) {
    return bytes.subarray(node.contentStart, node.end);
}

function derOid(bytes) {
    const content = derContent(bytes, bytes.__node);
    return decodeOidContent(content);
}

function decodeOidContent(content) {
    if (content.byteLength === 0) return "";
    const parts = [];
    let value = 0;
    let first = true;
    let started = false;
    for (let index = 0; index < content.byteLength; index += 1) {
        const byte = content[index];
        if (first) {
            parts.push(Math.floor(byte / 40));
            parts.push(byte % 40);
            first = false;
            continue;
        }
        started = true;
        value = value * 128 + (byte & 0x7f);
        if ((byte & 0x80) === 0) {
            parts.push(value);
            value = 0;
            started = false;
        }
    }
    if (started) {
        throw codedError("ERR_OSSL_ASN1_OBJECT_DECODE", "Invalid DER object identifier");
    }
    return parts.join(".");
}

function decodeDirectoryString(bytes, node) {
    const content = bytes.subarray(node.contentStart, node.end);
    switch (node.tag) {
        case 0x1e: {
            let text = "";
            for (let index = 0; index + 1 < content.byteLength; index += 2) {
                text += String.fromCharCode((content[index] << 8) | content[index + 1]);
            }
            return text;
        }
        case 0x1c: {
            let text = "";
            for (let index = 0; index + 3 < content.byteLength; index += 4) {
                const code =
                    content[index] * 0x1000000 +
                    (content[index + 1] << 16) +
                    (content[index + 2] << 8) +
                    content[index + 3];
                text += String.fromCodePoint(code);
            }
            return text;
        }
        case 0x0c:
        case 0x13:
        case 0x16:
        case 0x12:
        case 0x14:
            return BufferClass.from(content).toString("utf8");
        default:
            return BufferClass.from(content).toString("latin1");
    }
}

function parseName(bytes, node) {
    const output = [];
    for (const rdn of derChildren(bytes, node.contentStart, node.end)) {
        const group = [];
        for (const attribute of derChildren(bytes, rdn.contentStart, rdn.end)) {
            const parts = derChildren(bytes, attribute.contentStart, attribute.end);
            if (parts.length < 2) continue;
            const oidNode = parts[0];
            if (![0x0c, 0x12, 0x13, 0x14, 0x16, 0x1c, 0x1e].includes(parts[1].tag)) continue;
            const oid = decodeOidContent(derContent(bytes, oidNode));
            const value = decodeDirectoryString(bytes, parts[1]);
            group.push({ key: NAME_OIDS[oid] || oid, value });
        }
        if (group.length) output.push(group);
    }
    return output;
}

function parseAsn1Time(bytes, node) {
    const text = BufferClass.from(bytes.subarray(node.contentStart, node.end)).toString("latin1");
    let year;
    let month;
    let day;
    let hour;
    let minute;
    let second;
    if (node.tag === 0x17) {
        const match = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?Z?$/.exec(text);
        if (!match) throw codedError("ERR_OSSL_ASN1_TIME", "Invalid certificate time");
        const yy = Number(match[1]);
        year = yy < 50 ? 2000 + yy : 1900 + yy;
        month = Number(match[2]);
        day = Number(match[3]);
        hour = Number(match[4]);
        minute = Number(match[5]);
        second = Number(match[6] || 0);
    } else {
        const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?/.exec(text);
        if (!match) throw codedError("ERR_OSSL_ASN1_TIME", "Invalid certificate time");
        year = Number(match[1]);
        month = Number(match[2]);
        day = Number(match[3]);
        hour = Number(match[4]);
        minute = Number(match[5]);
        second = Number(match[6] || 0);
    }
    return new Date(Date.UTC(year, month - 1, day, hour, minute, second));
}

const MONTH_LABELS = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
];

function formatCertificateTime(date) {
    const day = String(date.getUTCDate()).padStart(2, " ");
    const pad = (value) => String(value).padStart(2, "0");
    return (
        MONTH_LABELS[date.getUTCMonth()] +
        " " +
        day +
        " " +
        pad(date.getUTCHours()) +
        ":" +
        pad(date.getUTCMinutes()) +
        ":" +
        pad(date.getUTCSeconds()) +
        " " +
        date.getUTCFullYear() +
        " GMT"
    );
}

function fingerprintOf(algorithm, bytes) {
    const digest = createHash(algorithm).update(bytes).digest();
    const parts = [];
    for (let index = 0; index < digest.byteLength; index += 1) {
        parts.push(digest[index].toString(16).padStart(2, "0").toUpperCase());
    }
    return parts.join(":");
}

function checkName(raw, kind, value, options) {
    validateString(value, kind);
    if (options !== undefined) validateObject(options, "options");
    const {
        subject = "default",
        wildcards = true,
        partialWildcards = true,
        multiLabelWildcards = false,
        singleLabelSubdomains = false,
    } = options ?? {};
    validateString(subject, "options.subject");
    if (!["always", "never", "default"].includes(subject))
        throw invalidArgValue("options.subject", subject);
    validateBoolean(wildcards, "options.wildcards");
    validateBoolean(partialWildcards, "options.partialWildcards");
    validateBoolean(multiLabelWildcards, "options.multiLabelWildcards");
    validateBoolean(singleLabelSubdomains, "options.singleLabelSubdomains");
    return (
        native.checkCertificateName(
            raw,
            kind,
            value,
            subject,
            wildcards,
            partialWildcards,
            multiLabelWildcards,
            singleLabelSubdomains
        ) ?? undefined
    );
}

function ipText(bytes) {
    if (bytes.byteLength === 4) return Array.from(bytes).join(".");
    if (bytes.byteLength === 16) {
        const groups = [];
        for (let index = 0; index < 16; index += 2) {
            groups.push(((bytes[index] << 8) | bytes[index + 1]).toString(16));
        }
        return groups.join(":");
    }
    return null;
}

function decimalString(bytes) {
    let value = 0n;
    for (const byte of bytes) value = (value << 8n) | BigInt(byte);
    return value.toString();
}

function escapeAttribute(value, directory) {
    return value.replace(/^[ #]| $|[,+"\\<>;\x00-\x1f\x7f]/g, (char) => {
        const code = char.charCodeAt(0);
        if (code < 32 || code === 127)
            return directory ? char : "\\" + code.toString(16).toUpperCase().padStart(2, "0");
        return "\\" + char;
    });
}
function displayName(parts, directory = false) {
    const groups = parts.map((group) =>
        group
            .map(({ key, value }) => key + "=" + escapeAttribute(value, directory))
            .join(directory ? "+" : " + ")
    );
    return directory ? groups.reverse().join(",") : groups.join("\n");
}
function formatAltName(value, unicode = false) {
    const unsafe = unicode ? /[,"\\\x00-\x1f\x7f]/g : /[,"\\\x00-\x1f\x7f-\xff]/g;
    if (!unsafe.test(value)) return value;
    return (
        '"' +
        value.replace(unsafe, (char) =>
            char === '"' || char === "\\"
                ? "\\" + char
                : "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")
        ) +
        '"'
    );
}
function generalName(bytes, node) {
    const content = derContent(bytes, node);
    switch (node.tag) {
        case 0x81:
        case 0x82:
        case 0x86: {
            const type = node.tag === 0x81 ? "email" : node.tag === 0x82 ? "dns" : "uri";
            const text = BufferClass.from(content).toString("latin1");
            return (type === "email" ? type : type.toUpperCase()) + ":" + formatAltName(text);
        }
        case 0x87: {
            const address = ipText(content);
            return (
                "IP Address:" +
                (address?.toUpperCase() ?? "<invalid length=" + content.length + ">")
            );
        }
        case 0x88:
            return "Registered ID:" + decodeOidContent(content);
        case 0xa4:
            return (
                "DirName:" +
                formatAltName(displayName(parseName(content, derRead(content, 0)), true), true)
            );
        case 0xa0: {
            const [oid, wrapped] = derChildren(content, 0, content.length);
            if (oid?.tag !== 6 || wrapped?.tag !== 0xa0) return "othername:<unsupported>";
            const id = decodeOidContent(derContent(content, oid));
            const value = derRead(content, wrapped.contentStart);
            const kind =
                id === "1.3.6.1.5.5.7.8.5" && value.tag === 12
                    ? "XmppAddr"
                    : id === "1.3.6.1.5.5.7.8.7" && value.tag === 22
                      ? "SRVName"
                      : undefined;
            return kind
                ? "othername:" +
                      formatAltName(
                          kind + ":" + decodeDirectoryString(content, value),
                          value.tag === 12
                      )
                : "othername:<unsupported>";
        }
        case 0xa3:
            return "X400Name:<unsupported>";
        case 0xa5:
            return "EdiPartyName:<unsupported>";
    }
}

function parseCertificateExtensions(bytes, extensionsNode) {
    const parsed = {
        subjectAltName: undefined,
        keyUsage: undefined,
        infoAccess: undefined,
        ca: false,
    };
    const sequence = derRead(bytes, extensionsNode.contentStart);
    for (const extension of derChildren(bytes, sequence.contentStart, sequence.end)) {
        const parts = derChildren(bytes, extension.contentStart, extension.end);
        if (parts.length < 2) continue;
        const oid = decodeOidContent(derContent(bytes, parts[0]));
        let valueNode = parts[1];
        if (valueNode.tag === 0x01) valueNode = parts[2];
        if (!valueNode || valueNode.tag !== 0x04) continue;
        const value = derContent(bytes, valueNode);
        if (oid === "2.5.29.17") {
            const names = [];
            const sequenceNode = derRead(value, 0);
            for (const name of derChildren(value, sequenceNode.contentStart, sequenceNode.end)) {
                const text = generalName(value, name);
                if (text === undefined) {
                    // A malformed SAN must never fall back to the common name.
                    names.length = 0;
                    names.push("DNS:");
                    break;
                }
                names.push(text);
            }
            parsed.subjectAltName = names.join(", ");
        } else if (oid === "2.5.29.37") {
            const sequenceNode = derRead(value, 0);
            parsed.keyUsage = derChildren(value, sequenceNode.contentStart, sequenceNode.end).map(
                (node) => decodeOidContent(derContent(value, node))
            );
        } else if (oid === "2.5.29.19") {
            const sequenceNode = derRead(value, 0);
            for (const child of derChildren(value, sequenceNode.contentStart, sequenceNode.end)) {
                if (child.tag === 0x01) {
                    parsed.ca = value[child.contentStart] !== 0;
                }
            }
        } else if (oid === "1.3.6.1.5.5.7.1.1") {
            const sequenceNode = derRead(value, 0);
            const entries = [];
            for (const access of derChildren(value, sequenceNode.contentStart, sequenceNode.end)) {
                const fields = derChildren(value, access.contentStart, access.end);
                if (fields.length < 2) continue;
                const method = decodeOidContent(derContent(value, fields[0]));
                const location = generalName(value, fields[1]);
                const label =
                    method === "1.3.6.1.5.5.7.48.1"
                        ? "OCSP"
                        : method === "1.3.6.1.5.5.7.48.2"
                          ? "CA Issuers"
                          : method;
                if (location !== undefined) entries.push(label + " - " + location);
            }
            if (entries.length > 0) parsed.infoAccess = entries.join("\n");
        }
    }
    return parsed;
}

function certificatePem(bytes) {
    return pemEncode("CERTIFICATE", bytes);
}

function legacyName(parts) {
    const result = Object.create(null);
    for (const group of parts)
        for (const { key: field, value } of group) {
            result[field] = result[field] === undefined ? value : [].concat(result[field], value);
        }
    return result;
}
function addKeyDetails(legacy, x) {
    const key = x.publicKey;
    const details = key.asymmetricKeyDetails;
    if (key.asymmetricKeyType === "rsa" || key.asymmetricKeyType === "rsa-pss") {
        legacy.bits = details.modulusLength;
        legacy.exponent = "0x" + details.publicExponent.toString(16);
        legacy.pubkey = key.export({ format: "der", type: "spki" });
        if (key.asymmetricKeyType === "rsa")
            legacy.modulus = BufferClass.from(key.export({ format: "jwk" }).n, "base64url")
                .toString("hex")
                .toUpperCase();
    } else if (key.asymmetricKeyType === "ec") {
        const name = details.namedCurve;
        legacy.asn1Curve = name;
        const curves = { prime256v1: "P-256", secp384r1: "P-384", secp521r1: "P-521" };
        legacy.nistCurve = curves[name];
        const bits = Number(name.match(/\d+/)?.[0]);
        if (bits) {
            legacy.bits = bits;
            legacy.pubkey = key
                .export({ format: "der", type: "spki" })
                .subarray(-1 - 2 * Math.ceil(bits / 8));
        }
    }
}
class X509Certificate {
    #raw;
    #tbs;
    #signature;
    #signatureOid;
    #signatureBytes;
    #serialNumber;
    #issuer;
    #subject;
    #spki;
    #validFromDate;
    #validToDate;
    #extensions;
    #publicKey;
    constructor(input, options) {
        const view = typeof input === "string" ? null : bufferView(input);
        if (!view && typeof input !== "string")
            throw invalidArgType("buffer", ["string", "Buffer", "TypedArray", "DataView"], input);
        const text =
            typeof input === "string"
                ? input
                : view[0] === 48
                  ? null
                  : codec.decodeBytes(view, "latin1");
        const match =
            text && /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/.exec(text);
        if (!match && !view) throw codedError("ERR_OSSL_PEM_NO_START_LINE", "no start line");
        this.#raw = match ? codec.base64ToBytes(match[1], false) : new Uint8Array(view);
        if (options !== undefined && options !== null && typeof options !== "object") {
            throw invalidArgType("options", "of type object", options);
        }
        this.#parse();
    }

    #parse() {
        const bytes = this.#raw;
        const certificate = derRead(bytes, 0);
        const certificateParts = derChildren(bytes, certificate.contentStart, certificate.end);
        if (certificateParts.length < 3) {
            throw codedError("ERR_OSSL_ASN1_UNEXPECTED_EOF", "Invalid certificate");
        }
        const tbs = certificateParts[0];
        this.#tbs = bytes.subarray(tbs.start, tbs.end);
        const algorithmParts = derChildren(
            bytes,
            certificateParts[1].contentStart,
            certificateParts[1].end
        );
        const signatureOid = decodeOidContent(derContent(bytes, algorithmParts[0]));
        this.#signature = SIGNATURE_ALGORITHMS[signatureOid] || {
            name: signatureOid,
            hash: null,
        };
        this.#signatureOid = signatureOid;
        const signatureBits = derContent(bytes, certificateParts[2]);
        this.#signatureBytes = signatureBits.subarray(1);

        const fields = derChildren(bytes, tbs.contentStart, tbs.end);
        let index = 0;
        if (fields.length > 0 && fields[0].tag === 0xa0) index += 1;
        const serialNode = fields[index];
        this.#serialNumber = BufferClass.from(derContent(bytes, serialNode))
            .toString("hex")
            .toUpperCase()
            .replace(/^0+/, "");
        index += 1;
        const issuerNode = fields[index + 1];
        const validityNode = fields[index + 2];
        const subjectNode = fields[index + 3];
        const spkiNode = fields[index + 4];
        this.#issuer = parseName(bytes, issuerNode);
        this.#subject = parseName(bytes, subjectNode);
        this.#spki = new Uint8Array(bytes.subarray(spkiNode.start, spkiNode.end));
        const validity = derChildren(bytes, validityNode.contentStart, validityNode.end);
        this.#validFromDate = parseAsn1Time(bytes, validity[0]);
        this.#validToDate = parseAsn1Time(bytes, validity[1]);
        this.#extensions = {
            subjectAltName: undefined,
            keyUsage: undefined,
            infoAccess: undefined,
            ca: false,
        };
        for (let cursor = index + 5; cursor < fields.length; cursor += 1) {
            if (fields[cursor].tag === 0xa3) {
                this.#extensions = parseCertificateExtensions(bytes, fields[cursor]);
                break;
            }
        }
    }

    get ca() {
        return this.#extensions.ca;
    }

    get fingerprint() {
        return fingerprintOf("sha1", this.#raw);
    }

    get fingerprint256() {
        return fingerprintOf("sha256", this.#raw);
    }

    get fingerprint512() {
        return fingerprintOf("sha512", this.#raw);
    }

    get serialNumber() {
        return this.#serialNumber;
    }

    get subject() {
        return displayName(this.#subject);
    }

    get subjectAltName() {
        return this.#extensions.subjectAltName;
    }

    get issuer() {
        return displayName(this.#issuer);
    }

    get issuerCertificate() {
        return undefined;
    }

    get infoAccess() {
        return this.#extensions.infoAccess;
    }

    get keyUsage() {
        return this.#extensions.keyUsage;
    }

    get validFrom() {
        return formatCertificateTime(this.#validFromDate);
    }

    get validTo() {
        return formatCertificateTime(this.#validToDate);
    }

    get validFromDate() {
        return this.#validFromDate;
    }

    get validToDate() {
        return this.#validToDate;
    }

    get signatureAlgorithm() {
        return this.#signature.name;
    }

    get signatureAlgorithmOid() {
        return this.#signatureOid;
    }

    get raw() {
        return toBuffer(new Uint8Array(this.#raw));
    }

    get publicKey() {
        if (!this.#publicKey) {
            this.#publicKey = createPublicKey({
                key: this.#spki,
                format: "der",
                type: "spki",
            });
        }
        return this.#publicKey;
    }

    checkHost(name, options) {
        return checkName(this.#raw, "name", name, options);
    }
    checkIP(ip, options) {
        return checkName(this.#raw, "ip", ip, options);
    }
    checkEmail(email, options) {
        return checkName(this.#raw, "email", email, options);
    }

    checkIssued(other) {
        if (!(other instanceof X509Certificate)) {
            throw invalidArgType("otherCert", "an instance of X509Certificate", other);
        }
        return this.verify(other.publicKey);
    }

    checkPrivateKey(pkey) {
        if (!(pkey instanceof KeyObject)) {
            throw invalidArgType("pkey", "an instance of KeyObject", pkey);
        }
        const privateKey = resolveKey(pkey, true);
        const publicKey = createPublicKey(privateKey);
        const left = new Uint8Array(this.publicKey.export({ format: "der", type: "spki" }));
        const right = new Uint8Array(publicKey.export({ format: "der", type: "spki" }));
        if (left.byteLength !== right.byteLength) return false;
        let difference = 0;
        for (let index = 0; index < left.byteLength; index += 1) {
            difference |= left[index] ^ right[index];
        }
        return difference === 0;
    }

    verify(key) {
        try {
            const publicKey = key === undefined ? this.publicKey : resolveKey(key, false);
            if (this.#signature.hash === null) {
                return verify(null, this.#tbs, publicKey, this.#signatureBytes);
            }
            return verify(this.#signature.hash, this.#tbs, publicKey, this.#signatureBytes);
        } catch (_) {
            return false;
        }
    }

    toLegacyObject() {
        const legacy = {
            subject: legacyName(this.#subject),
            issuer: legacyName(this.#issuer),
            ca: this.#extensions.ca,
            subjectaltname: this.#extensions.subjectAltName,
            valid_from: formatCertificateTime(this.#validFromDate),
            valid_to: formatCertificateTime(this.#validToDate),
            serialNumber: this.#serialNumber,
            raw: BufferClass.from(this.#raw),
            fingerprint: this.fingerprint,
            fingerprint256: this.fingerprint256,
            fingerprint512: this.fingerprint512,
            ext_key_usage: this.keyUsage,
            infoAccess: legacyAccess(this.infoAccess),
        };
        addKeyDetails(legacy, this);
        return legacy;
    }

    toString() {
        return certificatePem(this.#raw);
    }

    [Symbol.for("nodejs.util.inspect.custom")]() {
        return (
            "X509Certificate { subject: " +
            displayName(this.#subject) +
            ", issuer: " +
            displayName(this.#issuer) +
            " }"
        );
    }
    toJSON() {
        return certificatePem(this.#raw);
    }
}

function parseSpkac(input) {
    const view = typeof input === "string" ? undefined : bufferView(input);
    if (view === null)
        throw invalidArgType(
            "spkac",
            ["string", "ArrayBuffer", "Buffer", "TypedArray", "DataView"],
            input
        );
    const text = view ? codec.decodeBytes(view, "latin1") : input;
    try {
        const bytes = codec.base64ToBytes(text.trim(), false);
        const sequence = derRead(bytes, 0);
        const parts = derChildren(bytes, sequence.contentStart, sequence.end);
        if (parts.length < 3) return null;
        const challengeParts = derChildren(bytes, parts[0].contentStart, parts[0].end);
        if (challengeParts.length < 2) return null;
        const spki = new Uint8Array(bytes.subarray(challengeParts[0].start, challengeParts[0].end));
        const challenge = derContent(bytes, challengeParts[1]);
        const algorithmParts = derChildren(bytes, parts[1].contentStart, parts[1].end);
        const signatureOid = decodeOidContent(derContent(bytes, algorithmParts[0]));
        const signatureAlgorithm = SIGNATURE_ALGORITHMS[signatureOid];
        const signatureBits = derContent(bytes, parts[2]);
        return {
            spki,
            challenge: new Uint8Array(challenge),
            signed: new Uint8Array(bytes.subarray(parts[0].start, parts[0].end)),
            signature: new Uint8Array(signatureBits.subarray(1)),
            signatureAlgorithm,
        };
    } catch (_) {
        return null;
    }
}

function Certificate() {
    if (!new.target) return new Certificate();
}
class Spkac {
    static exportChallenge(spkac) {
        const parsed = parseSpkac(spkac);
        if (parsed === null) return "";
        return toBuffer(parsed.challenge);
    }

    static exportPublicKey(spkac) {
        const parsed = parseSpkac(spkac);
        if (parsed === null) return "";
        return BufferClass.from(pemEncode("PUBLIC KEY", parsed.spki));
    }

    static verifySpkac(spkac) {
        const parsed = parseSpkac(spkac);
        if (parsed === null || !parsed.signatureAlgorithm) return false;
        try {
            const publicKey = createPublicKey({
                key: parsed.spki,
                format: "der",
                type: "spki",
            });
            if (parsed.signatureAlgorithm.hash === null) {
                return verify(null, parsed.signed, publicKey, parsed.signature);
            }
            return verify(
                parsed.signatureAlgorithm.hash,
                parsed.signed,
                publicKey,
                parsed.signature
            );
        } catch (_) {
            return false;
        }
    }
}
for (const name of ["exportChallenge", "exportPublicKey", "verifySpkac"])
    Certificate.prototype[name] = Certificate[name] = Spkac[name];
export { X509Certificate, Certificate };
