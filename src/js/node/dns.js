import {
    codedError,
    inspectArgument,
    invalidArgType,
    invalidArgValue,
    missingArgs,
} from "./errors.js";
import {
    validateString,
    validateInt32,
    validateUint32,
    validatePort,
    validateObject,
} from "./validators.js";
import { isIP } from "./net/address.js";
import { beginTiming } from "./perf_hooks/observe.js";
import native from "njs:native/dns";
// Loaded only for node+async-io builds. The native bridge owns the OS lookup
// path and the DNS wire protocol; this file provides Node's callback,
// Resolver, and promises shapes on top of one shared implementation.

const DEFAULT_TIMEOUT = 5000;
const DEFAULT_TRIES = 4;
const SUPPORTED_TYPES = new Set([
    "A",
    "AAAA",
    "ANY",
    "CAA",
    "CNAME",
    "MX",
    "NAPTR",
    "NS",
    "PTR",
    "SOA",
    "SRV",
    "TLSA",
    "TXT",
]);

const DNS_ERROR_CONSTANTS = Object.freeze({
    NODATA: "ENODATA",
    FORMERR: "EFORMERR",
    SERVFAIL: "ESERVFAIL",
    NOTFOUND: "ENOTFOUND",
    NOTIMP: "ENOTIMP",
    REFUSED: "EREFUSED",
    BADQUERY: "EBADQUERY",
    BADNAME: "EBADNAME",
    BADFAMILY: "EBADFAMILY",
    BADRESP: "EBADRESP",
    CONNREFUSED: "ECONNREFUSED",
    TIMEOUT: "ETIMEOUT",
    EOF: "EOF",
    FILE: "EFILE",
    NOMEM: "ENOMEM",
    DESTRUCTION: "EDESTRUCTION",
    BADSTR: "EBADSTR",
    BADFLAGS: "EBADFLAGS",
    NONAME: "ENONAME",
    BADHINTS: "EBADHINTS",
    NOTINITIALIZED: "ENOTINITIALIZED",
    LOADIPHLPAPI: "ELOADIPHLPAPI",
    ADDRGETNETWORKPARAMS: "EADDRGETNETWORKPARAMS",
    CANCELLED: "ECANCELLED",
});

let defaultResultOrder = "verbatim";

function dnsError(info) {
    if (info instanceof Error) return info;
    const message =
        info && typeof info.message === "string" && info.message
            ? info.message
            : "DNS operation failed";
    const error = new Error(message);
    if (info && typeof info === "object") {
        if (typeof info.code === "string") error.code = info.code;
        if (info.errno !== undefined) error.errno = info.errno;
        if (typeof info.syscall === "string") error.syscall = info.syscall;
        if (info.hostname !== undefined) error.hostname = info.hostname;
        if (info.address !== undefined) error.address = info.address;
        if (info.port !== undefined) error.port = info.port;
    }
    if (!error.code) error.code = "EAI_FAIL";
    return error;
}

async function nativePromise(method, args) {
    try {
        return await native[method](...args);
    } catch (info) {
        throw dnsError(info);
    }
}

function requireCallback(callback) {
    if (typeof callback !== "function") {
        throw invalidArgType("callback", "function", callback);
    }
}

function normalizeFamily(value) {
    if (value === undefined || value === null || value === 0 || value === "0") return 0;
    if (value === 4 || value === "4" || value === "IPv4") return 4;
    if (value === 6 || value === "6" || value === "IPv6") return 6;
    throw invalidArgValue("family", value);
}

function normalizeOrder(value) {
    if (value === undefined || value === null) return defaultResultOrder;
    const order = String(value);
    if (order === "verbatim" || order === "ipv4first" || order === "ipv6first") {
        return order;
    }
    throw invalidArgValue("order", value);
}

function normalizeServers(list) {
    if (!Array.isArray(list)) {
        throw invalidArgType("servers", "Array", list);
    }
    const values = [];
    list.forEach((value, index) => {
        validateString(value, "servers[" + index + "]");
        values.push(value);
    });
    try {
        return native._normalizeServers(values);
    } catch (error) {
        if (error.code === "ERR_SOCKET_BAD_PORT")
            throw codedError(error.code, error.message, RangeError);
        if (error.code === "ERR_INVALID_IP_ADDRESS")
            throw codedError(error.code, error.message, TypeError);
        throw error;
    }
}
function systemServers() {
    const list = native._systemServers();
    return list.length ? list : ["127.0.0.1"];
}
function normalizeRrtype(value) {
    if (value === undefined) return "A";
    validateString(value, "rrtype");
    const type = value.toUpperCase();
    if (!SUPPORTED_TYPES.has(type)) {
        throw invalidArgValue("rrtype", value);
    }
    return type;
}

function lookupInternal(hostname, options) {
    if (hostname) validateName(hostname, "hostname");
    let normalized = {};
    if (typeof options === "number") {
        normalized.family = options;
    } else if (options !== undefined && options !== null) {
        if (typeof options !== "object") throw invalidArgType("options", "object", options);
        normalized = options;
    }
    const family = normalizeFamily(normalized.family);
    const all = Boolean(normalized.all);
    let order = normalized.order;
    if (order === undefined && normalized.verbatim !== undefined) {
        order = normalized.verbatim ? "verbatim" : "ipv4first";
    }
    order = normalizeOrder(order);
    const hints = normalized.hints ?? 0;
    if (hints & ~(dns.ADDRCONFIG | dns.V4MAPPED | dns.ALL)) throw invalidArgValue("hints", hints);
    if (!hostname)
        return Promise.resolve(all ? [] : { address: null, family: family === 6 ? 6 : 4 });
    const ip = isIP(hostname);
    if (ip) {
        const value = { address: hostname, family: ip };
        return Promise.resolve(all ? [value] : value);
    }
    const report = beginTiming("dns");
    return nativePromise("_lookup", [hostname, family, all, order]).then(function (addresses) {
        const list = Array.from(addresses || []);
        if (list.length === 0) {
            const error = new Error("getaddrinfo ENOTFOUND " + hostname);
            error.code = "ENOTFOUND";
            error.syscall = "getaddrinfo";
            error.hostname = hostname;
            throw error;
        }
        report?.("lookup", {
            hostname,
            family,
            hints,
            verbatim: order === "verbatim",
            order,
            addresses: list.map((item) => item.address),
        });
        if (all) return list;
        return { address: list[0].address, family: list[0].family };
    });
}

function lookupServiceInternal(address, port) {
    if (typeof address !== "string") {
        throw invalidArgType("address", "string", address);
    }
    if (!isIP(address)) throw invalidArgValue("address", address);
    const portNumber = validatePort(port);
    const report = beginTiming("dns");
    return nativePromise("_lookupService", [address, portNumber]).then((result) => {
        report?.("lookupService", { host: address, port: portNumber, ...result });
        return result;
    });
}

function lookup(hostname, options, callback) {
    if (typeof options === "function") {
        callback = options;
        options = undefined;
    }
    requireCallback(callback);
    lookupInternal(hostname, options).then(
        function (result) {
            if (Array.isArray(result)) callback(null, result);
            else callback(null, result.address, result.family);
        },
        function (error) {
            callback(error);
        }
    );
}

function lookupService(address, port, callback) {
    if (arguments.length !== 3) throw missingArgs("address", "port", "callback");
    requireCallback(callback);
    lookupServiceInternal(address, port).then(
        function (result) {
            callback(null, result.hostname, result.service);
        },
        function (error) {
            callback(error);
        }
    );
}

function isIPv4(value) {
    const parts = String(value).split(".");
    if (parts.length !== 4) return false;
    return parts.every(function (part) {
        if (!/^\d+$/.test(part)) return false;
        const number = Number(part);
        return number >= 0 && number <= 255 && String(number) === part.replace(/^0+(?=\d)/, "");
    });
}

function expandIPv6(value) {
    let text = String(value);
    if (text.indexOf("%") !== -1) text = text.slice(0, text.indexOf("%"));
    if (text.indexOf(".") !== -1) {
        const lastColon = text.lastIndexOf(":");
        const ipv4 = text.slice(lastColon + 1);
        if (!isIPv4(ipv4)) throw invalidArgValue("ip", value);
        const octets = ipv4.split(".").map(Number);
        text =
            text.slice(0, lastColon + 1) +
            ((octets[0] << 8) | octets[1]).toString(16) +
            ":" +
            ((octets[2] << 8) | octets[3]).toString(16);
    }
    const halves = text.split("::");
    if (halves.length > 2) throw invalidArgValue("ip", value);
    const head = halves[0] ? halves[0].split(":") : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
    let groups;
    if (halves.length === 2) {
        const fill = 8 - head.length - tail.length;
        if (fill < 0) throw invalidArgValue("ip", value);
        groups = head.concat(new Array(fill).fill("0"), tail);
    } else {
        groups = head;
    }
    if (groups.length !== 8) throw invalidArgValue("ip", value);
    return groups.map(function (group) {
        if (!/^[0-9a-fA-F]{1,4}$/.test(group)) throw invalidArgValue("ip", value);
        return parseInt(group, 16);
    });
}

function reverseName(ip) {
    if (isIPv4(ip)) {
        return String(ip).split(".").reverse().join(".") + ".in-addr.arpa.";
    }
    const groups = expandIPv6(ip);
    let name = "";
    for (let index = groups.length - 1; index >= 0; index -= 1) {
        name += groups[index].toString(16).padStart(4, "0").split("").reverse().join("") + ".";
    }
    return name + "ip6.arpa.";
}

let nextRequest = 1;
class ResolverBase {
    constructor(options = {}) {
        validateObject(options, "options");
        const { timeout = -1, tries = DEFAULT_TRIES, maxTimeout = 0 } = options;
        validateInt32(timeout, "options.timeout", -1);
        validateInt32(tries, "options.tries", 1);
        validateUint32(maxTimeout, "options.maxTimeout");
        this._timeout = timeout === -1 ? DEFAULT_TIMEOUT : timeout;
        this._tries = tries;
        this._maxTimeout = maxTimeout;
        this._pending = new Map();
        this._servers = systemServers();
        this._handle = { getServers: () => this._servers.slice() };
    }
    setServers(list) {
        const servers = normalizeServers(list);
        if (this._pending.size)
            throw codedError(
                "ERR_DNS_SET_SERVERS_FAILED",
                'c-ares failed to set servers: "There are pending queries." [' +
                    inspectArgument(list) +
                    "]"
            );
        this._servers = servers;
    }
    getServers() {
        return this._handle.getServers() ?? [];
    }
    setLocalAddress(ipv4, ipv6) {
        validateName(ipv4, "ipv4");
        if (ipv6 !== undefined) validateName(ipv6, "ipv6");
        const first = isIP(ipv4),
            second = ipv6 === undefined ? 0 : isIP(ipv6);
        if (!first || (ipv6 !== undefined && !second))
            throw codedError("ERR_INVALID_ARG_VALUE", "Invalid IP address.", TypeError);
        if (first === second)
            throw codedError(
                "ERR_INVALID_ARG_VALUE",
                "Cannot specify two IPv" + first + " addresses.",
                TypeError
            );
        this._ipv4 = first === 4 ? ipv4 : ipv6;
        this._ipv6 = first === 6 ? ipv4 : ipv6;
    }
    cancel() {
        for (const [id, entry] of this._pending) {
            native._cancel(id);
            entry.reject(queryError("ECANCELLED", entry.syscall, entry.host));
        }
        this._pending.clear();
    }
    _query(host, rrtype, options, reverse = false) {
        validateName(host, "name");
        const name = reverse ? reverseName(host) : host;
        const syscall = reverse
            ? "getHostByAddr"
            : "query" + rrtype[0] + rrtype.slice(1).toLowerCase();
        const ttl = !!options?.ttl && (rrtype === "A" || rrtype === "AAAA");
        const id = nextRequest++;
        const report = beginTiming("dns");
        const operation = nativePromise("_query", [
            this._servers,
            name,
            rrtype,
            this._timeout,
            this._tries,
            this._maxTimeout,
            this._ipv4,
            this._ipv6,
            ttl,
            id,
            reverse ? host : undefined,
        ]);
        return new Promise((resolve, reject) => {
            this._pending.set(id, { reject, host, syscall });
            operation.then(
                (records) => {
                    if (!this._pending.delete(id)) return;
                    report?.(syscall, { host, ttl, result: records });
                    resolve(rrtype === "SOA" ? records[0] : records);
                },
                (error) => {
                    if (!this._pending.delete(id)) return;
                    if (error.code) {
                        error.syscall = syscall;
                        error.hostname = host;
                        error.message = syscall + " " + error.code + " " + host;
                    }
                    reject(error);
                }
            );
        });
    }
}
function queryError(code, syscall, hostname) {
    return Object.assign(new Error(syscall + " " + code + " " + hostname), {
        code,
        syscall,
        hostname,
    });
}
function validateName(value, name) {
    validateString(value, name);
    if (value.includes("\0"))
        throw invalidArgValue(name, value, "must be a string without null bytes");
}
function dispatch(resolver, hostname, type, options, callback, reverse = false) {
    validateName(hostname, "name");
    if (typeof options === "function") {
        callback = options;
        options = undefined;
    }
    requireCallback(callback);
    resolver._query(hostname, type, options, reverse).then(
        (result) => callback(null, result),
        (error) => callback(error)
    );
}
class Resolver extends ResolverBase {
    resolve(hostname, rrtype, callback) {
        if (typeof rrtype === "function") {
            callback = rrtype;
            rrtype = undefined;
        }
        dispatch(this, hostname, normalizeRrtype(rrtype), undefined, callback);
    }
    reverse(ip, callback) {
        dispatch(this, ip, "PTR", undefined, callback, true);
    }
}
class PromiseResolver extends ResolverBase {
    resolve(hostname, rrtype) {
        return this._query(hostname, normalizeRrtype(rrtype));
    }
    reverse(ip) {
        return this._query(ip, "PTR", undefined, true);
    }
}
let defaultResolver = new Resolver();
function getServers() {
    return defaultResolver.getServers();
}
function setServers(list) {
    const resolver = new Resolver();
    resolver.setServers(list);
    defaultResolver = resolver;
}
function getDefaultResultOrder() {
    return defaultResultOrder;
}
function setDefaultResultOrder(order) {
    defaultResultOrder = normalizeOrder(order);
}
const common = {
    getServers,
    setServers,
    getDefaultResultOrder,
    setDefaultResultOrder,
    ...DNS_ERROR_CONSTANTS,
};
const promises = {
    ...common,
    Resolver: PromiseResolver,
    lookup: lookupInternal,
    lookupService(address, port) {
        if (arguments.length !== 2) throw missingArgs("address", "port");
        return lookupServiceInternal(address, port);
    },
};
const dns = {
    ...common,
    Resolver,
    promises,
    lookup,
    lookupService,
    ADDRCONFIG: 32,
    ALL: 16,
    V4MAPPED: 8,
};
for (const type of SUPPORTED_TYPES) {
    const method =
        type === "A"
            ? "resolve4"
            : type === "AAAA"
              ? "resolve6"
              : "resolve" + type[0] + type.slice(1).toLowerCase();
    Resolver.prototype[method] = function (hostname, options, callback) {
        dispatch(this, hostname, type, options, callback);
    };
    PromiseResolver.prototype[method] = function (hostname, options) {
        return this._query(hostname, type, options);
    };
}
for (const name of Object.getOwnPropertyNames(Resolver.prototype)) {
    if (name === "constructor") continue;
    dns[name] = (...args) => defaultResolver[name](...args);
    promises[name] = (...args) => PromiseResolver.prototype[name].apply(defaultResolver, args);
}
export default dns;
export { promises };
