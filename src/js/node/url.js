(function bootstrapNodeUrl() {
"use strict";

const shared = globalThis.__njs_url;
if (!shared || typeof shared.URL !== "function") {
    throw new Error("nanojs:node:url requires the shared URL bootstrap");
}
if (typeof globalThis.__njs_register_builtin !== "function") {
    throw new Error("nanojs:node:url requires the built-in registry");
}

const { URL, URLSearchParams } = shared;

function typeError(code, message) {
    const error = new TypeError(message);
    error.code = code;
    return error;
}

function invalidArgType(name, expected, actual) {
    return typeError(
        "ERR_INVALID_ARG_TYPE",
        "The \"" + name + "\" argument must be " + expected +
            ". Received type " + (actual === null ? "null" : typeof actual),
    );
}

function invalidArgValue(name, value, reason) {
    const error = new TypeError(
        "The argument '" + name + "' " + reason + ". Received " + JSON.stringify(value),
    );
    error.code = "ERR_INVALID_ARG_VALUE";
    return error;
}

function encodeFilePath(path) {
    // Percent-encode a filesystem path without letting URL syntax characters
    // start a query/fragment. Preserve separators and the drive colon.
    return encodeURI(String(path))
        .replace(/#/g, "%23")
        .replace(/\?/g, "%3F");
}

function createFileURL(href) {
    return new URL(href);
}

function pathToFileURLPosix(filepath) {
    const pathModule = globalThis.__njs_get_builtin("node:path");
    let resolved = pathModule.resolve(filepath);
    if (filepath.endsWith("/") && !resolved.endsWith("/")) resolved += "/";
    if (!resolved.startsWith("/")) resolved = "/" + resolved;
    return createFileURL("file://" + encodeFilePath(resolved));
}

function pathToFileURLWindows(filepath) {
    const pathModule = globalThis.__njs_get_builtin("node:path");
    const win32 = pathModule && pathModule.win32;
    if (!win32) {
        throw typeError(
            "ERR_NANOJS_UNAVAILABLE",
            "Windows path conversion requires the Windows path implementation",
        );
    }
    const uncInput = filepath.startsWith("\\\\") || filepath.startsWith("//");
    let resolved = uncInput
        ? filepath.replace(/\//g, "\\")
        : win32.resolve(filepath);
    if (
        (filepath.endsWith("\\") || filepath.endsWith("/")) &&
        !resolved.endsWith("/")
    ) {
        resolved += "/";
    }

    if (resolved.startsWith("\\\\?\\UNC\\")) {
        resolved = "\\\\" + resolved.slice(8);
    } else if (resolved.startsWith("\\\\?\\")) {
        resolved = resolved.slice(4);
    }

    if (resolved.startsWith("\\\\")) {
        const hostnameEnd = resolved.indexOf("\\", 2);
        if (hostnameEnd === -1) {
            throw invalidArgValue("path", resolved, "missing a UNC resource path");
        }
        if (hostnameEnd === 2) {
            throw invalidArgValue("path", resolved, "has an empty UNC servername");
        }
        const hostname = resolved.slice(2, hostnameEnd);
        let tail = resolved.slice(hostnameEnd).replace(/\\/g, "/");
        if (!tail.startsWith("/")) tail = "/" + tail;
        return createFileURL("file://" + hostname + encodeFilePath(tail));
    }

    let tail = resolved.replace(/\\/g, "/");
    if (!tail.startsWith("/")) tail = "/" + tail;
    return createFileURL("file://" + encodeFilePath(tail));
}

function pathToFileURL(path, options) {
    if (typeof path !== "string") {
        throw invalidArgType("path", "of type string", path);
    }
    const windows = Boolean(options && options.windows);
    return windows ? pathToFileURLWindows(path) : pathToFileURLPosix(path);
}

function getPathFromURLPosix(value) {
    const hostname = value.hostname;
    if (hostname !== "" && hostname !== "localhost") {
        throw typeError(
            "ERR_INVALID_FILE_URL_HOST",
            'File URL host must be "localhost" or empty on linux',
        );
    }
    const pathname = value.pathname;
    if (/%2f/i.test(pathname)) {
        throw typeError(
            "ERR_INVALID_FILE_URL_PATH",
            "File URL path must not include encoded / characters",
        );
    }
    return pathname.includes("%") ? decodeURIComponent(pathname) : pathname;
}

function getPathFromURLWindows(value) {
    const hostname = value.hostname === "localhost" ? "" : value.hostname;
    let pathname = value.pathname;
    if (/%2f|%5c/i.test(pathname)) {
        throw typeError(
            "ERR_INVALID_FILE_URL_PATH",
            "File URL path must not include encoded \\ or / characters",
        );
    }
    pathname = pathname.replace(/\//g, "\\");
    if (pathname.includes("%")) pathname = decodeURIComponent(pathname);
    if (hostname !== "") {
        return "\\\\" + domainToUnicode(hostname) + pathname;
    }
    const letter = (pathname.charCodeAt(1) | 0x20);
    const separator = pathname.charAt(2);
    if (letter < 97 || letter > 122 || separator !== ":") {
        throw typeError(
            "ERR_INVALID_FILE_URL_PATH",
            "File URL path must be absolute",
        );
    }
    return pathname.slice(1);
}

function fileURLToPath(value, options) {
    let url;
    if (typeof value === "string") {
        url = new URL(value);
    } else if (value instanceof URL) {
        url = value;
    } else {
        throw invalidArgType(
            "path",
            "of type string or an instance of URL",
            value,
        );
    }
    if (url.protocol !== "file:") {
        throw typeError(
            "ERR_INVALID_URL_SCHEME",
            "The URL must be of scheme file",
        );
    }
    return options && options.windows
        ? getPathFromURLWindows(url)
        : getPathFromURLPosix(url);
}

function domainToASCII(domain) {
    return __njs_url_domain_to_ascii(String(domain));
}

function domainToUnicode(domain) {
    return __njs_url_domain_to_unicode(String(domain));
}

function urlToHttpOptions(value) {
    if (value === null || typeof value !== "object") {
        throw invalidArgType("url", "an object", value);
    }
    const hostname = value.hostname;
    const options = {
        protocol: value.protocol,
        hostname: hostname && hostname[0] === "["
            ? hostname.slice(1, -1)
            : hostname,
        hash: value.hash,
        search: value.search,
        pathname: value.pathname,
        path: (value.pathname || "") + (value.search || ""),
        href: value.href,
    };
    if (value.port !== "") options.port = Number(value.port);
    if (value.username || value.password) {
        options.auth = decodeURIComponent(value.username) + ":" +
            decodeURIComponent(value.password);
    }
    return options;
}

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

const SPECIAL_PROTOCOLS = new Set(["http:", "https:", "ftp:", "file:", "ws:", "wss:"]);

function parseQueryObject(source) {
    const output = {};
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

function parseFields(input, parseQueryString, slashesDenoteHost) {
    const source = String(input);
    const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(source);
    if (scheme) {
        let parsed;
        try {
            parsed = new URL(source);
        } catch (_) {
            const result = {
                protocol: source.slice(0, source.indexOf(":") + 1),
                slashes: null,
                auth: null,
                host: null,
                port: null,
                hostname: null,
                hash: null,
                search: null,
                query: null,
                pathname: source,
                path: source,
                href: source,
            };
            return result;
        }
        const auth = parsed.username !== "" || parsed.password !== ""
            ? decodeMaybe(parsed.username) + ":" + decodeMaybe(parsed.password)
            : null;
        const query = parsed.search === "" ? (parseQueryString ? {} : null) : (
            parseQueryString
                ? parseQueryObject(parsed.search.slice(1))
                : parsed.search.slice(1)
        );
        return {
            protocol: parsed.protocol,
            slashes: SPECIAL_PROTOCOLS.has(parsed.protocol) || null,
            auth,
            host: parsed.host || null,
            port: parsed.port || null,
            hostname: parsed.hostname || null,
            hash: parsed.hash || null,
            search: parsed.search || null,
            query,
            pathname: parsed.pathname || null,
            path: parsed.pathname ? parsed.pathname + parsed.search : parsed.search || null,
            href: parsed.href,
        };
    }

    if (slashesDenoteHost && source.startsWith("//")) {
        const parsed = new URL("http:" + source);
        const query = parsed.search === "" ? (parseQueryString ? {} : null) : (
            parseQueryString
                ? parseQueryObject(parsed.search.slice(1))
                : parsed.search.slice(1)
        );
        return {
            protocol: null,
            slashes: true,
            auth: null,
            host: parsed.host,
            port: parsed.port || null,
            hostname: parsed.hostname,
            hash: parsed.hash || null,
            search: parsed.search || null,
            query,
            pathname: parsed.pathname,
            path: parsed.pathname + parsed.search,
            href: source,
        };
    }

    const hashIndex = source.indexOf("#");
    const hash = hashIndex >= 0 ? source.slice(hashIndex) : null;
    const beforeHash = hashIndex >= 0 ? source.slice(0, hashIndex) : source;
    const searchIndex = beforeHash.indexOf("?");
    const search = searchIndex >= 0 ? beforeHash.slice(searchIndex) : null;
    const pathname = searchIndex >= 0 ? beforeHash.slice(0, searchIndex) : beforeHash;
    const query = search === null
        ? (parseQueryString ? {} : null)
        : (parseQueryString ? parseQueryObject(search.slice(1)) : search.slice(1));
    const encodedPathname = pathname
        ? encodeURI(pathname).replace(/#/g, "%23").replace(/\?/g, "%3F")
        : "";
    return {
        protocol: null,
        slashes: null,
        auth: null,
        host: null,
        port: null,
        hostname: null,
        hash,
        search,
        query,
        pathname: encodedPathname || null,
        path: encodedPathname
            ? encodedPathname + (search || "")
            : (search || null),
        href: encodedPathname + (search || "") + (hash || ""),
    };
}

function decodeMaybe(value) {
    try {
        return decodeURIComponent(value);
    } catch (_) {
        return value;
    }
}

function format(urlObject) {
    if (urlObject instanceof URL) return urlObject.href;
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
    auth = auth ? auth + "@" : "";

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

    const slashes = urlObject.slashes !== undefined
        ? Boolean(urlObject.slashes)
        : false;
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

function parse(input, parseQueryString, slashesDenoteHost) {
    return parseFields(
        input,
        Boolean(parseQueryString),
        Boolean(slashesDenoteHost),
    );
}

function resolve(from, to) {
    from = String(from);
    to = String(to);
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(to)) {
        return new URL(to).href;
    }
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(from)) {
        return new URL(to, from).href;
    }
    if (from.startsWith("//")) {
        const joined = new URL(to, "http:" + from).href;
        return joined.startsWith("http:")
            ? joined.slice("http:".length)
            : joined;
    }
    const absolute = from.startsWith("/");
    const joined = new URL(to, "file://" + (absolute ? "" : "/") + from).href;
    let result = joined.replace(/^file:\/\//, "");
    if (!absolute && !to.startsWith("/") && result.startsWith("/")) {
        result = result.slice(1);
    }
    return result;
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

class Url {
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

function parse(input, parseQueryString, slashesDenoteHost) {
    return new Url().parse(input, parseQueryString, slashesDenoteHost);
}

function resolveObject(from, to) {
    return parse(resolve(from, to));
}

function fileURLToPathBuffer(value, options) {
    const filename = fileURLToPath(value, options);
    const BufferCtor = globalThis.Buffer;
    if (typeof BufferCtor === "function" && typeof BufferCtor.from === "function") {
        return BufferCtor.from(filename, "utf8");
    }
    if (typeof __njs_utf8_encode === "function") return __njs_utf8_encode(filename);
    throw typeError("ERR_NANOJS_UNAVAILABLE", "fileURLToPathBuffer requires Buffer support");
}

// ---------------------------------------------------------------------------
// URLPattern
// ---------------------------------------------------------------------------

const PATTERN_COMPONENTS = [
    "protocol",
    "username",
    "password",
    "hostname",
    "port",
    "pathname",
    "search",
    "hash",
];

function patternError(message) {
    const error = new TypeError(message || "Failed to construct URLPattern");
    error.code = "ERR_INVALID_URL_PATTERN";
    return error;
}

function findUnescaped(text, character, from = 0) {
    for (let index = from; index < text.length; index += 1) {
        if (text[index] === "\\") {
            index += 1;
            continue;
        }
        if (text[index] === character) return index;
    }
    return -1;
}

function findLastUnescaped(text, character) {
    let found = -1;
    for (let index = 0; index < text.length; index += 1) {
        if (text[index] === "\\") {
            index += 1;
            continue;
        }
        if (text[index] === character) found = index;
    }
    return found;
}

function isPatternModifierAt(text, index) {
    if (index === 0) return false;
    const previous = text[index - 1];
    if (previous === ")" || previous === "}" || previous === "*" ||
        previous === "+" || previous === "?") {
        return true;
    }
    if (/[A-Za-z0-9_]/.test(previous)) {
        let start = index - 1;
        while (start >= 0 && /[A-Za-z0-9_]/.test(text[start])) start -= 1;
        return start >= 0 && text[start] === ":" && text[start - 1] !== "\\";
    }
    return false;
}

function splitPatternString(input) {
    let main = input;
    let hash = null;
    let search = null;
    const hashIndex = findUnescaped(main, "#");
    if (hashIndex !== -1) {
        hash = main.slice(hashIndex + 1);
        main = main.slice(0, hashIndex);
    }
    for (let index = 0; index < main.length; index += 1) {
        if (main[index] === "\\") {
            index += 1;
            continue;
        }
        if (main[index] === "?" && !isPatternModifierAt(main, index)) {
            search = main.slice(index + 1);
            main = main.slice(0, index);
            break;
        }
    }
    return { main, search, hash };
}

function encodePattern(value, component) {
    let text = String(value);
    if (component === "protocol") {
        if (text.endsWith(":")) text = text.slice(0, -1);
        return text.toLowerCase();
    }
    if (component === "hostname") {
        const lower = text.toLowerCase();
        if (/^[^:*(){}]+$/.test(lower)) {
            const ascii = domainToASCII(lower);
            if (ascii !== "") return ascii.toLowerCase();
        }
        return lower;
    }
    if (component === "search" && text.startsWith("?")) text = text.slice(1);
    if (component === "hash" && text.startsWith("#")) text = text.slice(1);
    if (
        component === "username" || component === "password" ||
        component === "pathname" || component === "search" || component === "hash"
    ) {
        text = text
            .replace(/[^\x21-\x7e]/gu, (character) => encodeURIComponent(character))
            .replace(/["<>`]/g, (character) => encodeURIComponent(character));
    }
    return text;
}

function resolvePatternPath(basePath, inputPath) {
    if (inputPath === "") return basePath || "/";
    if (inputPath.startsWith("/")) return normalizePatternPath(inputPath);
    const directory = basePath && basePath.endsWith("/")
        ? basePath
        : (basePath ? basePath.slice(0, basePath.lastIndexOf("/") + 1) : "/");
    return normalizePatternPath(directory + inputPath);
}

function normalizePatternPath(value) {
    const trailing = value.endsWith("/");
    const output = [];
    for (const segment of value.split("/")) {
        if (segment === "" || segment === ".") continue;
        if (segment === "..") output.pop();
        else output.push(segment);
    }
    const normalized = "/" + output.join("/");
    return trailing && normalized !== "/" ? normalized + "/" : normalized;
}

function splitAuthority(authority) {
    let rest = authority;
    let username = "*";
    let password = "*";
    const at = findLastUnescaped(rest, "@");
    if (at !== -1) {
        const userinfo = rest.slice(0, at);
        rest = rest.slice(at + 1);
        const colon = findUnescaped(userinfo, ":");
        if (colon === -1) {
            username = userinfo;
            password = "*";
        } else {
            username = userinfo.slice(0, colon);
            password = userinfo.slice(colon + 1);
        }
    }

    let hostname = rest;
    let port = "*";
    if (rest.startsWith("[")) {
        const end = rest.indexOf("]");
        if (end !== -1) {
            hostname = rest.slice(0, end + 1);
            const tail = rest.slice(end + 1);
            if (tail.startsWith(":")) port = tail.slice(1);
        }
    } else {
        const colon = rest.lastIndexOf(":");
        if (colon > 0) {
            const candidate = rest.slice(colon + 1);
            if (candidate === "*" || candidate === "" || /^\d+$/.test(candidate) ||
                /^:[A-Za-z_][A-Za-z0-9_]*$/.test(candidate)) {
                hostname = rest.slice(0, colon);
                port = candidate;
            }
        }
    }
    return { username, password, hostname, port };
}

function toBaseURL(value) {
    if (value instanceof URL) return value;
    try {
        return new URL(String(value));
    } catch (_) {
        throw patternError();
    }
}

function valueFromBase(base, component) {
    switch (component) {
        case "protocol":
            return base.protocol.slice(0, -1);
        case "username":
            return base.username;
        case "password":
            return base.password;
        case "hostname":
            return base.hostname;
        case "port":
            return base.port;
        case "pathname":
            return base.pathname;
        case "search":
            return base.search.startsWith("?") ? base.search.slice(1) : base.search;
        case "hash":
            return base.hash.startsWith("#") ? base.hash.slice(1) : base.hash;
        default:
            return "*";
    }
}

function parsePatternString(input, base) {
    const { main, search, hash } = splitPatternString(input);
    const components = {
        protocol: "*",
        username: "*",
        password: "*",
        hostname: "*",
        port: "*",
        pathname: "*",
        search: search === null ? "*" : search,
        hash: hash === null ? "*" : hash,
    };

    const scheme = /^([A-Za-z][A-Za-z0-9+.-]*|\*):/.exec(main);
    if (scheme) {
        components.protocol = scheme[1];
        const rest = main.slice(scheme[0].length);
        if (rest.startsWith("//")) {
            const slash = rest.indexOf("/", 2);
            const authority = slash === -1 ? rest.slice(2) : rest.slice(2, slash);
            const authorityParts = splitAuthority(authority);
            Object.assign(components, authorityParts);
            if (slash === -1) {
                components.pathname = search === null && hash === null ? "*" : "/";
            } else {
                components.pathname = rest.slice(slash);
            }
        } else {
            components.pathname = rest === "" ? "*" : rest;
        }
        return components;
    }

    if (!base) throw patternError();

    if (main.startsWith("//")) {
        components.protocol = valueFromBase(base, "protocol");
        const slash = main.indexOf("/", 2);
        const authority = slash === -1 ? main.slice(2) : main.slice(2, slash);
        Object.assign(components, splitAuthority(authority));
        if (slash === -1) {
            components.pathname = search === null && hash === null ? "*" : "/";
        } else {
            components.pathname = main.slice(slash);
        }
        return components;
    }

    components.protocol = valueFromBase(base, "protocol");
    components.username = "*";
    components.password = "*";
    components.hostname = valueFromBase(base, "hostname");
    components.port = valueFromBase(base, "port");
    components.pathname = resolvePatternPath(base.pathname, main);
    if (search === null) {
        components.search = main === "" ? valueFromBase(base, "search") : "*";
    }
    if (hash === null) {
        components.hash = main === "" && search === null
            ? valueFromBase(base, "hash")
            : "*";
    }
    return components;
}

function normalizePatternInput(input, baseURL) {
    if (input === undefined || input === null) {
        const components = {};
        for (const component of PATTERN_COMPONENTS) components[component] = "*";
        return components;
    }
    if (typeof input === "string") {
        const base = baseURL === undefined || baseURL === null ? null : toBaseURL(baseURL);
        const parsed = parsePatternString(input, base);
        for (const component of PATTERN_COMPONENTS) {
            parsed[component] = encodePattern(parsed[component], component);
        }
        return parsed;
    }
    if (typeof input !== "object") throw patternError();

    let base = baseURL === undefined || baseURL === null ? null : toBaseURL(baseURL);
    if (input.baseURL !== undefined) base = toBaseURL(input.baseURL);

    const components = {};
    let stopped = false;
    for (const component of PATTERN_COMPONENTS) {
        let value = input[component];
        if (value === undefined) {
            const inherits = base && !stopped &&
                component !== "username" && component !== "password";
            value = inherits ? valueFromBase(base, component) : "*";
        } else {
            if (component !== "username" && component !== "password") stopped = true;
        }
        if (component === "pathname" && base && input.pathname !== undefined) {
            value = resolvePatternPath(base.pathname, String(value));
        }
        components[component] = encodePattern(value, component);
    }
    return components;
}

function sanitizeRegExpGroup(source) {
    let output = "";
    for (let index = 0; index < source.length; index += 1) {
        const character = source[index];
        if (character === "\\") {
            output += character;
            if (index + 1 < source.length) {
                output += source[index + 1];
                index += 1;
            }
            continue;
        }
        if (character === "[" && !source.slice(index).startsWith("[:")) {
            const end = source.indexOf("]", index);
            if (end !== -1) {
                output += source.slice(index, end + 1);
                index = end;
                continue;
            }
        }
        if (character === "(" && source[index + 1] !== "?") output += "(?:";
        else output += character;
    }
    return output;
}

function compilePattern(pattern, component) {
    const delimiter = component === "pathname"
        ? "/"
        : component === "hostname" ? "." : null;
    const mappings = [];
    let index = 0;
    let groupIndex = 0;
    let hasRegExpGroups = false;

    function readModifier() {
        const character = pattern[index];
        if (character === "?" || character === "+" || character === "*") {
            index += 1;
            return character;
        }
        return null;
    }

    function wrap(source, modifier) {
        if (modifier === "?") return "(?:" + source + ")?";
        if (modifier === "+") return "(?:" + source + ")+";
        if (modifier === "*") return "(?:" + source + ")*";
        return source;
    }

    function parseSequence(stop) {
        let output = "";
        while (index < pattern.length) {
            const character = pattern[index];
            if (stop !== null && character === stop) {
                index += 1;
                break;
            }
            if (character === "\\") {
                index += 1;
                if (index < pattern.length) {
                    output += escapeRegExp(pattern[index]);
                    index += 1;
                }
                continue;
            }
            if (character === "*") {
                index += 1;
                const modifier = readModifier();
                const capture = "g" + groupIndex;
                groupIndex += 1;
                mappings.push({ capture, group: String(mappings.length) });
                output += wrap("(?<" + capture + ">.*)", modifier);
                continue;
            }
            if (character === ":") {
                index += 1;
                const start = index;
                while (index < pattern.length && /[A-Za-z0-9_]/.test(pattern[index])) index += 1;
                const name = pattern.slice(start, index);
                if (name === "") {
                    output += ":";
                    continue;
                }
                const modifier = readModifier();
                const capture = "g" + groupIndex;
                groupIndex += 1;
                mappings.push({ capture, group: name });
                const body = delimiter === null
                    ? "(.+?)"
                    : "([^" + escapeRegExp(delimiter) + "]+?)";
                output += wrap("(?<" + capture + ">" + body.slice(1, -1) + ")", modifier);
                continue;
            }
            if (character === "(") {
                let depth = 1;
                let source = "";
                index += 1;
                while (index < pattern.length && depth > 0) {
                    const next = pattern[index];
                    if (next === "\\") {
                        source += next;
                        index += 1;
                        if (index < pattern.length) {
                            source += pattern[index];
                            index += 1;
                        }
                        continue;
                    }
                    if (next === "(") depth += 1;
                    else if (next === ")") {
                        depth -= 1;
                        if (depth === 0) {
                            index += 1;
                            break;
                        }
                    }
                    source += next;
                    index += 1;
                }
                const modifier = readModifier();
                const capture = "g" + groupIndex;
                groupIndex += 1;
                mappings.push({ capture, group: String(mappings.length) });
                hasRegExpGroups = true;
                output += wrap("(?<" + capture + ">" + sanitizeRegExpGroup(source) + ")", modifier);
                continue;
            }
            if (character === "{") {
                index += 1;
                const inner = parseSequence("}");
                const modifier = readModifier();
                output += wrap(inner, modifier);
                continue;
            }
            output += escapeRegExp(character);
            index += 1;
        }
        return output;
    }

    const source = parseSequence(null);
    return {
        regex: new RegExp("^" + source + "$"),
        mappings,
        hasRegExpGroups,
    };
}

function escapeRegExp(character) {
    return /[\\^$.*+?()[\]{}|]/.test(character) ? "\\" + character : character;
}

function patternInputComponents(input) {
    if (input === undefined || input === null) return null;
    if (typeof input === "string") {
        const values = {
            protocol: "", username: "", password: "", hostname: "",
            port: "", pathname: "", search: "", hash: "",
        };
        try {
            const url = new URL(input);
            values.protocol = url.protocol.slice(0, -1);
            values.username = url.username;
            values.password = url.password;
            values.hostname = url.hostname;
            values.port = url.port;
            values.pathname = url.pathname;
            values.search = url.search.startsWith("?") ? url.search.slice(1) : url.search;
            values.hash = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
        } catch (_) {
            const { main, search, hash } = splitPatternString(input);
            values.pathname = main;
            values.search = search === null ? "" : search;
            values.hash = hash === null ? "" : hash;
        }
        return { values, inputs: [input] };
    }
    if (typeof input !== "object") return null;

    const values = {
        protocol: "", username: "", password: "", hostname: "",
        port: "", pathname: "", search: "", hash: "",
    };
    let base = null;
    if (input.baseURL !== undefined) {
        try {
            base = toBaseURL(input.baseURL);
        } catch (_) {
            return null;
        }
        for (const component of PATTERN_COMPONENTS) {
            values[component] = valueFromBase(base, component);
        }
    }
    for (const component of PATTERN_COMPONENTS) {
        if (input[component] !== undefined) values[component] = String(input[component]);
    }
    if (values.protocol.endsWith(":")) values.protocol = values.protocol.slice(0, -1);
    if (values.search.startsWith("?")) values.search = values.search.slice(1);
    if (values.hash.startsWith("#")) values.hash = values.hash.slice(1);
    if (base && input.pathname !== undefined && !values.pathname.startsWith("/")) {
        values.pathname = resolvePatternPath(base.pathname, values.pathname);
    }
    if (!base && (input.protocol !== undefined || input.hostname !== undefined)) {
        const protocol = values.protocol || "http";
        const auth = values.username || values.password
            ? values.username + (values.password ? ":" + values.password : "") + "@"
            : "";
        const host = values.hostname + (values.port ? ":" + values.port : "");
        let pathname = values.pathname || "/";
        if (!pathname.startsWith("/")) pathname = "/" + pathname;
        const search = values.search ? "?" + values.search : "";
        const hash = values.hash ? "#" + values.hash : "";
        try {
            const url = new URL(protocol + "://" + auth + host + pathname + search + hash);
            values.protocol = url.protocol.slice(0, -1);
            values.username = url.username;
            values.password = url.password;
            values.hostname = url.hostname;
            values.port = url.port;
            values.pathname = url.pathname;
            values.search = url.search.slice(1);
            values.hash = url.hash.slice(1);
        } catch (_) {
            return null;
        }
    }
    return { values, inputs: [input] };
}

class URLPattern {
    constructor(input, baseURL) {
        const components = normalizePatternInput(input, baseURL);
        this._components = components;
        this._compiled = {};
        this._hasRegExpGroups = false;
        for (const component of PATTERN_COMPONENTS) {
            const compiled = compilePattern(components[component], component);
            this._compiled[component] = compiled;
            if (compiled.hasRegExpGroups) this._hasRegExpGroups = true;
        }
    }

    get protocol() { return this._components.protocol; }
    get username() { return this._components.username; }
    get password() { return this._components.password; }
    get hostname() { return this._components.hostname; }
    get port() { return this._components.port; }
    get pathname() { return this._components.pathname; }
    get search() { return this._components.search; }
    get hash() { return this._components.hash; }
    get hasRegExpGroups() { return this._hasRegExpGroups; }
    get [Symbol.toStringTag]() { return "URLPattern"; }

    exec(input) {
        const parsed = patternInputComponents(input);
        if (parsed === null) return null;
        const result = { inputs: parsed.inputs };
        for (const component of PATTERN_COMPONENTS) {
            const value = parsed.values[component];
            const compiled = this._compiled[component];
            const match = compiled.regex.exec(value);
            if (!match) return null;
            const groups = {};
            for (const mapping of compiled.mappings) {
                const captured = match.groups ? match.groups[mapping.capture] : undefined;
                if (captured !== undefined) groups[mapping.group] = captured;
            }
            result[component] = { input: value, groups };
        }
        return result;
    }

    test(input) {
        try {
            return this.exec(input) !== null;
        } catch (_) {
            return false;
        }
    }
}

const moduleExports = {
    Url,
    parse,
    resolve,
    resolveObject,
    format,
    URL,
    URLPattern,
    URLSearchParams,
    domainToASCII,
    domainToUnicode,
    pathToFileURL,
    fileURLToPath,
    fileURLToPathBuffer,
    urlToHttpOptions,
};

globalThis.__njs_register_builtin("node:url", moduleExports);
})();
