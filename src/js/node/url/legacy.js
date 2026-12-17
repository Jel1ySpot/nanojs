import native from "njs:native/url";
import urlClasses from "../../url.js";
import { invalidArgType } from "../errors.js";
import { validateObject, validateString } from "../validators.js";
import { resolve } from "./resolve.js";
const { URL, URLSearchParams } = urlClasses;
function encodeQueryValue(value) {
    return encodeURIComponent(String(value));
}

function encodeQuery(query) {
    const parts = [];
    if (typeof query === "string") return query;
    if (query instanceof URLSearchParams) return query.toString();
    for (const key of Object.keys(query)) {
        const value = query[key];
        if (Array.isArray(value)) {
            for (const item of value) {
                parts.push(encodeQueryValue(key) + "=" + encodeQueryValue(item));
            }
        } else {
            parts.push(encodeQueryValue(key) + "=" + encodeQueryValue(value));
        }
    }
    return parts.join("&");
}

let warnedPort = false;
const SPECIAL_PROTOCOLS = new Set(["http:", "https:", "ftp:", "file:", "ws:", "wss:"]);

function parseQueryObject(source) {
    const output = Object.create(null);
    for (const [name, value] of new URLSearchParams(source)) {
        if (Object.prototype.hasOwnProperty.call(output, name)) {
            if (Array.isArray(output[name])) output[name].push(value);
            else output[name] = [output[name], value];
        } else {
            output[name] = value;
        }
    }
    return output;
}

function escapeUnsafe(text) {
    return text.replace(
        /[\t\n\r "'<>\x60{}|\\^]/g,
        (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")
    );
}
function parseFields(input, parseQueryString, slashesDenoteHost) {
    validateString(input, "url");
    const fields = new Url();
    let rest = input.replace(/^[\x00-\x20\xa0\ufeff]+|[\x00-\x20\xa0\ufeff]+$/g, "");
    rest = rest.replace(/^[^?#]*/, (part) => part.replaceAll("\\", "/"));
    const scheme = /^([a-z\d+.-]+:)/i.exec(rest)?.[1];
    if (scheme) {
        fields.protocol = scheme.toLowerCase();
        rest = rest.slice(scheme.length);
    }
    const special = SPECIAL_PROTOCOLS.has(fields.protocol);
    const opaque = fields.protocol === "javascript:";
    if (
        !opaque &&
        rest.startsWith("//") &&
        (scheme || slashesDenoteHost || /^\/\/[^/?#@]+@[^/?#@]+/.test(rest))
    ) {
        fields.slashes = true;
        rest = rest.slice(2);
    }
    if (!opaque && (fields.slashes || (scheme && !special))) {
        const authority = rest.split(/[/?#]/, 1)[0];
        rest = rest.slice(authority.length);
        const at = authority.lastIndexOf("@");
        if (at !== -1)
            fields.auth = decodeURIComponent(authority.slice(0, at).replace(/[\t\r\n]/g, ""));
        let host = authority.slice(at + 1).replace(/[\t\r\n]/g, "");
        const end = host.search(/[ "%';<>\x60{}|^]/);
        if (end !== -1) {
            rest = host.slice(end) + rest;
            host = host.slice(0, end);
        }
        const port = /:([0-9]*)$/.exec(host);
        if (port) {
            fields.port = port[1] || null;
            host = host.slice(0, port.index);
        }
        const ipv6 = host.startsWith("[") && host.endsWith("]");
        if (ipv6 && /[\0\t\n\r #%/<>?@\\^|]/.test(host)) {
            throw Object.assign(new TypeError("Invalid URL"), { code: "ERR_INVALID_URL", input });
        }
        if (!ipv6 && host.includes(":")) {
            if (!warnedPort) {
                warnedPort = true;
                process.emitWarning(
                    "The URL " + input + " has an invalid port.",
                    "DeprecationWarning",
                    "DEP0170"
                );
            }
            const colon = host.indexOf(":");
            rest = "/" + host.slice(colon) + rest;
            host = host.slice(0, colon);
        }
        if (host.length > 255) host = "";
        host = host.toLowerCase();
        if (!ipv6 && host) {
            const ascii = /^[\x21-\x7e]+$/.test(host) ? host : native.url_domain_to_ascii(host);
            if (!ascii || /[\0\t\n\r #%/<>?@\[\]\\^|:]/.test(ascii))
                throw Object.assign(new TypeError("Invalid URL"), {
                    code: "ERR_INVALID_URL",
                    input,
                });
            host = ascii;
        }
        fields.host = host + (fields.port ? ":" + fields.port : "");
        fields.hostname = ipv6 ? host.slice(1, -1) : host;
        if (ipv6 && !rest.startsWith("/")) rest = "/" + rest;
    }
    if (!opaque) rest = escapeUnsafe(rest);
    const hash = rest.indexOf("#");
    if (hash !== -1) {
        fields.hash = rest.slice(hash);
        rest = rest.slice(0, hash);
    }
    const query = rest.indexOf("?");
    if (query !== -1) {
        fields.search = rest.slice(query);
        fields.query = rest.slice(query + 1);
        rest = rest.slice(0, query);
    }
    if (parseQueryString) fields.query = parseQueryObject(fields.query ?? "");
    fields.pathname = rest || (special && fields.hostname ? "/" : null);
    fields.path = (fields.pathname || "") + (fields.search || "") || null;
    fields.href = format(fields);
    return fields;
}

export function format(urlObject, options = {}) {
    if (typeof urlObject === "string") return parse(urlObject).format();
    if (urlObject instanceof URL) {
        validateObject(options, "options");
        const { auth = true, fragment = true, search = true, unicode = false } = options;
        let href = urlObject.href;
        if (!fragment) href = href.split("#", 1)[0];
        if (!search) href = href.replace(/\?[^#]*/, "");
        if (!auth) href = href.replace(/^([\w+.-]+:\/\/)[^/?#]*@/, "$1");
        if (unicode && urlObject.hostname) {
            const start = urlObject.protocol.length + 2;
            const offset = href.indexOf(urlObject.hostname, start);
            if (offset >= 0)
                href =
                    href.slice(0, offset) +
                    native.url_domain_to_unicode(urlObject.hostname) +
                    href.slice(offset + urlObject.hostname.length);
        }
        return href;
    }
    if (!urlObject || typeof urlObject !== "object") {
        throw invalidArgType("urlObject", "an object", urlObject);
    }

    let protocol = urlObject.protocol ? String(urlObject.protocol) : "";
    if (protocol && !protocol.endsWith(":")) protocol += ":";

    let auth = urlObject.auth;
    if (auth === undefined) {
        const username = urlObject.username !== undefined ? String(urlObject.username) : "";
        const password = urlObject.password !== undefined ? String(urlObject.password) : "";
        if (username || password) auth = username + ":" + password;
    } else if (auth !== null) {
        auth = String(auth);
    }
    auth = auth ? encodeURIComponent(auth).replace(/%3A/gi, ":") + "@" : "";

    let pathname = urlObject.pathname ? String(urlObject.pathname) : "";
    if (pathname.includes("#")) pathname = pathname.replace(/#/g, "%23");
    if (pathname.includes("?")) pathname = pathname.replace(/\?/g, "%3F");

    let hash = urlObject.hash;
    if (hash === undefined || hash === null) hash = "";
    else hash = String(hash);
    if (hash && !hash.startsWith("#")) hash = "#" + hash;

    let host = "";
    if (urlObject.host) {
        host = auth + String(urlObject.host);
    } else if (urlObject.hostname) {
        let hostname = String(urlObject.hostname);
        if (hostname.includes(":") && !hostname.startsWith("[")) {
            hostname = "[" + hostname + "]";
        }
        host = auth + hostname;
        if (urlObject.port !== undefined && urlObject.port !== null && urlObject.port !== "") {
            host += ":" + urlObject.port;
        }
    }

    let query = "";
    if (
        urlObject.query !== null &&
        urlObject.query !== undefined &&
        typeof urlObject.query === "object"
    ) {
        query = encodeQuery(urlObject.query);
    }
    let search = urlObject.search || (query ? "?" + query : "") || "";
    if (search.includes("#")) search = search.replace(/#/g, "%23");
    if (search && !search.startsWith("?")) search = "?" + search;

    const slashes = urlObject.slashes !== undefined ? Boolean(urlObject.slashes) : false;
    if (slashes || SPECIAL_PROTOCOLS.has(protocol)) {
        if (slashes || host) {
            if (pathname && !pathname.startsWith("/")) pathname = "/" + pathname;
            host = "//" + host;
        } else if (protocol === "file:") {
            host = "//";
        }
    }
    return protocol + host + pathname + search + hash;
}

const URL_KEYS = [
    "protocol",
    "slashes",
    "auth",
    "host",
    "port",
    "hostname",
    "hash",
    "search",
    "query",
    "pathname",
    "path",
    "href",
];

export class Url {
    constructor() {
        for (const key of URL_KEYS) this[key] = null;
    }

    parse(input, parseQueryString, slashesDenoteHost) {
        const fields = parseFields(input, parseQueryString, slashesDenoteHost);
        for (const key of URL_KEYS) {
            this[key] = fields[key] === undefined ? null : fields[key];
        }
        return this;
    }

    format() {
        return format(this);
    }

    resolve(to) {
        return resolve(this.href === null ? this.format() : this.href, to);
    }

    resolveObject(to) {
        return resolveObject(this.href === null ? this.format() : this.href, to);
    }

    parseHost() {
        let host = this.host === null || this.host === undefined ? "" : String(this.host);
        const port = /:\d+$/.exec(host);
        if (port) {
            if (port[0] !== ":") this.port = port[0].slice(1);
            host = host.slice(0, host.length - port[0].length);
        }
        if (host) this.hostname = host;
    }
}

export function parse(input, parseQueryString, slashesDenoteHost) {
    if (input instanceof Url) return input;
    return new Url().parse(input, parseQueryString, slashesDenoteHost);
}

export function resolveObject(from, to) {
    if (!from) return to;
    const result = parse(
        resolve(from instanceof Url ? from.href : from, to instanceof Url ? to.href : to)
    );
    if (
        from instanceof Url &&
        from.protocol === "file:" &&
        !from.slashes &&
        result.protocol === "file:" &&
        !result.host
    ) {
        result.slashes = result.host = result.hostname = null;
    }
    return result;
}
