import { getBuiltin } from "../../registry.js";
import native from "njs:native/http";
import runtime from "njs:native/runtime";
import { codedError, invalidArgType, invalidArgValue, outOfRange } from "../errors.js";
import { validateBoolean, validateInteger, validateOneOf, validateString } from "../validators.js";
import { validateHeaderName } from "./headers.js";

export function validateClientTimeout(value, name = "msecs") {
    if (typeof value !== "number") throw invalidArgType(name, "number", value);
    if (!Number.isFinite(value) || value < 0)
        throw outOfRange(name, "a non-negative finite number", value);
    if (value > 2147483647) {
        process.emitWarning(
            value +
                " does not fit into a 32-bit signed integer.\nTimer duration was truncated to 2147483647.",
            "TimeoutOverflowWarning"
        );
        return 2147483647;
    }
    return value;
}
export function validateParserOptions(options) {
    if (options.maxHeaderSize !== undefined)
        validateInteger(options.maxHeaderSize, "maxHeaderSize", 0);
    for (const key of ["insecureHTTPParser", "joinDuplicateHeaders"])
        if (options[key] !== undefined) validateBoolean(options[key], "options." + key);
    if (options.httpValidation !== undefined) {
        validateOneOf(options.httpValidation, "options.httpValidation", [
            "strict",
            "relaxed",
            "insecure",
        ]);
        if (options.insecureHTTPParser !== undefined)
            throw invalidArgValue(
                "options.httpValidation",
                options.httpValidation,
                "cannot be combined with insecureHTTPParser"
            );
        return options.httpValidation;
    }
    return (options.insecureHTTPParser ?? runtime.insecureHTTPParser) ? "insecure" : "strict";
}
function parse(value) {
    try {
        return native.parseUrl(value);
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        throw Object.assign(codedError("ERR_INVALID_URL", "Invalid URL", TypeError), {
            input: value,
        });
    }
}
function decodeUserInfo(value) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export function formatHost(hostname) {
    if (hostname.startsWith("[") && hostname.endsWith("]")) return hostname;
    return hostname.indexOf(":") !== hostname.lastIndexOf(":") ? "[" + hostname + "]" : hostname;
}

export function normalizeRequestArgs(url, options, callback, protocolName, defaultPort) {
    if (typeof options === "function") {
        callback = options;
        options = undefined;
    }
    options = options || {};

    let parsed = null;
    if (typeof url === "string") {
        parsed = parse(url);
    } else if (
        url &&
        typeof url === "object" &&
        typeof url.href === "string" &&
        typeof url.protocol === "string"
    ) {
        parsed = parse(url.href);
        options = Object.assign({}, url, options);
    } else if (url !== undefined && url !== null) {
        options = url;
    }

    options = { __proto__: null, ...options };
    options.httpValidation = validateParserOptions(options);
    for (const key of ["host", "hostname"])
        if (options[key] != null && typeof options[key] !== "string")
            throw invalidArgType("options." + key, ["string", "undefined", "null"], options[key]);
    if (options.method != null) validateString(options.method, "options.method");
    const requestProtocol = options.protocol || (parsed && parsed.protocol) || protocolName;
    const agent = options.agent;
    const agentProtocol = agent?.protocol ?? protocolName;
    // An HTTP-derived tunnel agent can supply its own TLS transport. Keep
    // ordinary HTTP agents and explicit protocol choices strictly separated.
    let tunnel = false;
    if (
        requestProtocol === "https:" &&
        protocolName === "https:" &&
        agentProtocol === "http:" &&
        agent.options?.protocol === undefined
    ) {
        const { Agent } = getBuiltin("http");
        tunnel =
            agent instanceof Agent &&
            ["createConnection", "createSocket", "addRequest"].some(
                (key) => agent[key] !== Agent.prototype[key]
            );
    }
    if (requestProtocol !== agentProtocol && !tunnel) {
        throw codedError(
            "ERR_INVALID_PROTOCOL",
            'Protocol "' + requestProtocol + '" not supported. Expected "' + protocolName + '"',
            TypeError
        );
    }

    let hostname = options.hostname;
    let port = options.port;
    if (!hostname && options.host) hostname = options.host;
    if (!hostname) hostname = parsed && parsed.hostname;
    if (!hostname) {
        hostname = "localhost";
    }
    if (port === undefined || port === null || port === "") {
        port =
            parsed?.port || options.defaultPort || (!tunnel && agent?.defaultPort) || defaultPort;
    }
    port = Number(port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw codedError(
            "ERR_SOCKET_BAD_PORT",
            "Port should be >= 1 and < 65536. Received " + port,
            RangeError
        );
    }

    let path = options.path || (parsed && parsed.path) || "/";
    path = String(path);
    if (options.method) validateHeaderName(options.method, "Method");
    const method = (options.method || "GET").toUpperCase();
    if (method === "CONNECT" && parsed && !options.path && path.startsWith("/"))
        path = path.slice(1);
    if (hostname.startsWith("[") && hostname.endsWith("]")) hostname = hostname.slice(1, -1);
    return {
        target: {
            protocol: requestProtocol,
            tunnel,
            hostname: String(hostname),
            socketPath: options.socketPath,
            port: port,
            path: path,
            method: method,
            auth: parsed && parsed.auth ? decodeUserInfo(String(parsed.auth)) : undefined,
        },
        options: options,
        callback: callback,
    };
}
