import nativeUrl from "njs:native/url";
import { URLPattern } from "./url/pattern.js";
import { resolve } from "./url/resolve.js";
import { parse, format, resolveObject, Url } from "./url/legacy.js";
import utf8 from "njs:native/codec";
import { invalidArgType, invalidArgValue } from "./errors.js";
import urlClasses from "../url.js";
import { getBuiltin } from "../registry.js";

const shared = urlClasses;
if (!shared || typeof shared.URL !== "function") {
    throw new Error("nanojs:node:url requires the shared URL bootstrap");
}

const { URL, URLSearchParams } = shared;

function typeError(code, message) {
    const error = new TypeError(message);
    error.code = code;
    return error;
}

function encodeFilePath(path) {
    // Percent-encode a filesystem path without letting URL syntax characters
    // start a query/fragment. Preserve separators and the drive colon.
    return encodeURI(String(path).toWellFormed())
        .replace(/#/g, "%23")
        .replace(/\?/g, "%3F")
        .replace(/~/g, "%7E");
}

function createFileURL(href) {
    return new URL(href);
}

function pathToFileURLPosix(filepath) {
    const pathModule = getBuiltin("node:path");
    let resolved = pathModule.posix.resolve(filepath);
    if (filepath.endsWith("/") && !resolved.endsWith("/")) resolved += "/";
    if (!resolved.startsWith("/")) resolved = "/" + resolved;
    return createFileURL("file://" + encodeFilePath(resolved));
}

function pathToFileURLWindows(filepath) {
    const pathModule = getBuiltin("node:path");
    const win32 = pathModule && pathModule.win32;
    if (!win32) {
        throw typeError(
            "ERR_NANOJS_UNAVAILABLE",
            "Windows path conversion requires the Windows path implementation"
        );
    }
    const uncInput = filepath.startsWith("\\\\") || filepath.startsWith("//");
    let resolved = uncInput
        ? filepath.startsWith("//")
            ? filepath.replace(/\//g, "\\")
            : filepath
        : win32.resolve(filepath);
    if (/[\\/]$/.test(filepath) && !/[\\/]$/.test(resolved)) {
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
        const hostname = resolved
            .slice(2, hostnameEnd)
            .split(/[?#/]/, 1)[0]
            .replace(/[\n\r\t]/g, "");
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
    const windows = options?.windows ?? process.platform === "win32";
    return windows ? pathToFileURLWindows(path) : pathToFileURLPosix(path);
}

function invalidFilePath(input, message) {
    return Object.assign(typeError("ERR_INVALID_FILE_URL_PATH", message), { input });
}

function getPathFromURLPosix(value, bytes = false) {
    const hostname = value.hostname;
    if (hostname !== "" && hostname !== "localhost") {
        throw typeError(
            "ERR_INVALID_FILE_URL_HOST",
            'File URL host must be "localhost" or empty on linux'
        );
    }
    const pathname = value.pathname;
    if (bytes) {
        const { Buffer } = getBuiltin("node:buffer");
        const buffer = Buffer.from(pathname);
        let written = 0;
        for (let i = 0; i < buffer.length; i++) {
            if (buffer[i] === 37 && i + 2 < buffer.length) {
                const pair = String.fromCharCode(buffer[i + 1], buffer[i + 2]);
                if (/^[0-9a-f]{2}$/i.test(pair)) {
                    buffer[written++] = parseInt(pair, 16);
                    i += 2;
                    continue;
                }
            }
            buffer[written++] = buffer[i];
        }
        return buffer.subarray(0, written);
    }
    if (/%2f/i.test(pathname)) {
        throw invalidFilePath(value, "File URL path must not include encoded / characters");
    }
    return pathname.includes("%") ? decodeURIComponent(pathname) : pathname;
}

function getPathFromURLWindows(value) {
    const hostname = value.hostname === "localhost" ? "" : value.hostname;
    let pathname = value.pathname;
    if (/%2f|%5c/i.test(pathname)) {
        throw invalidFilePath(value, "File URL path must not include encoded \\ or / characters");
    }
    pathname = pathname.replace(/\//g, "\\");
    if (pathname.includes("%")) pathname = decodeURIComponent(pathname);
    if (hostname !== "") {
        return "\\\\" + domainToUnicode(hostname) + pathname;
    }
    const letter = pathname.charCodeAt(1) | 0x20;
    const separator = pathname.charAt(2);
    if (letter < 97 || letter > 122 || separator !== ":") {
        throw invalidFilePath(value, "File URL path must be absolute");
    }
    return pathname.slice(1);
}

function filePath(value, options, bytes) {
    let url;
    if (typeof value === "string") {
        url = new URL(value);
    } else if (value instanceof URL) {
        url = value;
    } else {
        throw invalidArgType("path", "of type string or an instance of URL", value);
    }
    if (url.protocol !== "file:") {
        throw typeError("ERR_INVALID_URL_SCHEME", "The URL must be of scheme file");
    }
    if (!(options?.windows ?? process.platform === "win32")) return getPathFromURLPosix(url, bytes);
    const filename = getPathFromURLWindows(url);
    return bytes ? getBuiltin("node:buffer").Buffer.from(filename, "utf8") : filename;
}
function fileURLToPath(value, options) {
    return filePath(value, options, false);
}

function domainToASCII(domain) {
    if (!arguments.length)
        throw typeError("ERR_MISSING_ARGS", 'The "domain" argument must be specified');
    return nativeUrl.url_domain_to_ascii(String(domain));
}

function domainToUnicode(domain) {
    if (!arguments.length)
        throw typeError("ERR_MISSING_ARGS", 'The "domain" argument must be specified');
    return nativeUrl.url_domain_to_unicode(String(domain));
}

function urlToHttpOptions(value) {
    if (value === null || typeof value !== "object") {
        throw invalidArgType("url", "object", value);
    }
    const hostname = value.hostname;
    const options = {
        __proto__: null,
        ...value,
        protocol: value.protocol,
        hostname: hostname && hostname[0] === "[" ? hostname.slice(1, -1) : hostname,
        hash: value.hash,
        search: value.search,
        pathname: value.pathname,
        path: (value.pathname || "") + (value.search || ""),
        href: value.href,
    };
    if (value.port !== "") options.port = Number(value.port);
    if (value.username || value.password) {
        options.auth =
            decodeURIComponent(value.username) + ":" + decodeURIComponent(value.password);
    }
    return options;
}

function fileURLToPathBuffer(value, options) {
    return filePath(value, options, true);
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

export default moduleExports;
