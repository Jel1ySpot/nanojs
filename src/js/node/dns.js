// Loaded only for node+async-io builds. The native bridge owns the OS lookup
// path and the DNS wire protocol; this file provides Node's callback,
// Resolver, and promises shapes on top of one shared implementation.

const njs = globalThis.njs;
if (!njs || !njs.dns) {
    throw new Error("nanojs:node:dns requires the async-io native bridge");
}

const native = njs.dns;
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

function invalidArgType(name, expected, value) {
    const error = new TypeError(
        'The "' +
            name +
            '" argument must be of type ' +
            expected +
            ". Received " +
            (value === null ? "null" : typeof value)
    );
    error.code = "ERR_INVALID_ARG_TYPE";
    return error;
}

function invalidArgValue(name, value) {
    const error = new TypeError(
        "The argument '" + name + "' is invalid. Received " + String(value)
    );
    error.code = "ERR_INVALID_ARG_VALUE";
    return error;
}

function cancelledError() {
    const error = new Error("DNS query cancelled");
    error.code = "ECANCELLED";
    return error;
}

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

function nativePromise(method, args) {
    return new Promise(function (resolve, reject) {
        try {
            native[method].apply(
                native,
                args.concat([
                    resolve,
                    function (info) {
                        reject(dnsError(info));
                    },
                ])
            );
        } catch (error) {
            reject(error);
        }
    });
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
    for (const item of list) {
        if (typeof item !== "string") throw invalidArgType("servers[]", "string", item);
    }
    try {
        return Array.from(native._normalizeServers(list));
    } catch (error) {
        throw dnsError(error);
    }
}

function systemServers() {
    try {
        return Array.from(native._systemServers());
    } catch (_) {
        return [];
    }
}

function normalizeRrtype(value) {
    if (value === undefined || value === null) return "A";
    const type = String(value).toUpperCase();
    if (!SUPPORTED_TYPES.has(type)) {
        throw invalidArgValue("rrtype", value);
    }
    return type;
}

function requireHostname(value) {
    if (typeof value !== "string") {
        throw invalidArgType("hostname", "string", value);
    }
    return value;
}

function lookupInternal(hostname, options) {
    requireHostname(hostname);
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
    return nativePromise("_lookup", [hostname, family, all, order]).then(function (addresses) {
        const list = Array.from(addresses || []);
        if (list.length === 0) {
            const error = new Error("getaddrinfo ENOTFOUND " + hostname);
            error.code = "ENOTFOUND";
            error.syscall = "getaddrinfo";
            error.hostname = hostname;
            throw error;
        }
        if (all) return list;
        return { address: list[0].address, family: list[0].family };
    });
}

function lookupServiceInternal(address, port) {
    if (typeof address !== "string") {
        throw invalidArgType("address", "string", address);
    }
    const portNumber = Number(port);
    if (!Number.isInteger(portNumber) || portNumber < 0 || portNumber > 65535) {
        throw invalidArgValue("port", port);
    }
    return nativePromise("_lookupService", [address, portNumber]);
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

function resolve(hostname, rrtype, callback) {
    if (typeof rrtype === "function") {
        callback = rrtype;
        rrtype = undefined;
    }
    requireCallback(callback);
    defaultResolver.resolve(hostname, rrtype, callback);
}

function resolveRecord(method, hostname, options, callback) {
    if (typeof options === "function") {
        callback = options;
        options = undefined;
    }
    requireCallback(callback);
    if (options === undefined) {
        defaultResolver[method](hostname, callback);
    } else {
        defaultResolver[method](hostname, options, callback);
    }
}

// ---------------------------------------------------------------------------
// Reverse-name construction
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Resolver base
// ---------------------------------------------------------------------------

class ResolverBase {
    constructor(options) {
        options = options || {};
        if (typeof options !== "object") {
            throw invalidArgType("options", "object", options);
        }
        this._timeout = options.timeout === undefined ? DEFAULT_TIMEOUT : Number(options.timeout);
        this._tries = options.tries === undefined ? DEFAULT_TRIES : Number(options.tries);
        if (!Number.isFinite(this._timeout) || this._timeout <= 0) {
            throw invalidArgValue("options.timeout", options.timeout);
        }
        if (!Number.isFinite(this._tries) || this._tries < 1) {
            throw invalidArgValue("options.tries", options.tries);
        }
        this._servers = systemServers();
        this._generation = 0;
        this._pending = new Set();
    }

    setServers(list) {
        this._servers = normalizeServers(list);
    }

    getServers() {
        return this._servers.slice();
    }

    cancel() {
        this._generation += 1;
        const pending = Array.from(this._pending);
        this._pending.clear();
        for (const entry of pending) {
            entry.cancelled = true;
            entry.reject(cancelledError());
        }
    }

    _query(hostname, rrtype) {
        requireHostname(hostname);
        rrtype = normalizeRrtype(rrtype);
        const generation = this._generation;
        const operation = nativePromise("_query", [
            this._servers,
            hostname,
            rrtype,
            this._timeout,
            this._tries,
        ]);
        const self = this;
        return new Promise(function (resolve, reject) {
            const entry = { reject: reject, cancelled: false };
            self._pending.add(entry);
            operation.then(
                function (value) {
                    if (entry.cancelled) return;
                    self._pending.delete(entry);
                    if (generation !== self._generation) {
                        reject(cancelledError());
                    } else {
                        resolve(value);
                    }
                },
                function (error) {
                    if (entry.cancelled) return;
                    self._pending.delete(entry);
                    if (generation !== self._generation) {
                        reject(cancelledError());
                    } else {
                        reject(error);
                    }
                }
            );
        });
    }

    _reverse(ip) {
        return this._query(reverseName(ip), "PTR");
    }
}

function rejectTtlOption(options) {
    if (options && typeof options === "object" && options.ttl) {
        const error = new Error("The 'ttl' option is not supported by nanojs node:dns");
        error.code = "ERR_NANOJS_UNSUPPORTED";
        throw error;
    }
}

class Resolver extends ResolverBase {
    resolve(hostname, rrtype, callback) {
        if (typeof rrtype === "function") {
            callback = rrtype;
            rrtype = undefined;
        }
        requireCallback(callback);
        const type = normalizeRrtype(rrtype);
        this._query(hostname, type).then(
            function (value) {
                callback(null, type === "SOA" ? value[0] || null : value);
            },
            function (error) {
                callback(error);
            }
        );
    }

    resolve4(hostname, options, callback) {
        if (typeof options === "function") {
            callback = options;
            options = undefined;
        }
        requireCallback(callback);
        rejectTtlOption(options);
        this._query(hostname, "A").then(
            function (value) {
                callback(null, value);
            },
            function (error) {
                callback(error);
            }
        );
    }

    resolve6(hostname, options, callback) {
        if (typeof options === "function") {
            callback = options;
            options = undefined;
        }
        requireCallback(callback);
        rejectTtlOption(options);
        this._query(hostname, "AAAA").then(
            function (value) {
                callback(null, value);
            },
            function (error) {
                callback(error);
            }
        );
    }

    resolveCaa(hostname, callback) {
        requireCallback(callback);
        this._query(hostname, "CAA").then(
            function (value) {
                callback(null, value);
            },
            function (error) {
                callback(error);
            }
        );
    }

    resolveCname(hostname, callback) {
        requireCallback(callback);
        this._query(hostname, "CNAME").then(
            function (value) {
                callback(null, value);
            },
            function (error) {
                callback(error);
            }
        );
    }

    resolveMx(hostname, callback) {
        requireCallback(callback);
        this._query(hostname, "MX").then(
            function (value) {
                callback(null, value);
            },
            function (error) {
                callback(error);
            }
        );
    }

    resolveNs(hostname, callback) {
        requireCallback(callback);
        this._query(hostname, "NS").then(
            function (value) {
                callback(null, value);
            },
            function (error) {
                callback(error);
            }
        );
    }

    resolvePtr(hostname, callback) {
        requireCallback(callback);
        this._query(hostname, "PTR").then(
            function (value) {
                callback(null, value);
            },
            function (error) {
                callback(error);
            }
        );
    }

    resolveSoa(hostname, callback) {
        requireCallback(callback);
        this._query(hostname, "SOA").then(
            function (value) {
                callback(null, value[0] || null);
            },
            function (error) {
                callback(error);
            }
        );
    }

    resolveSrv(hostname, callback) {
        requireCallback(callback);
        this._query(hostname, "SRV").then(
            function (value) {
                callback(null, value);
            },
            function (error) {
                callback(error);
            }
        );
    }

    resolveTxt(hostname, callback) {
        requireCallback(callback);
        this._query(hostname, "TXT").then(
            function (value) {
                callback(null, value);
            },
            function (error) {
                callback(error);
            }
        );
    }

    resolveAny(hostname, callback) {
        requireCallback(callback);
        this._query(hostname, "ANY").then(
            function (value) {
                callback(null, value);
            },
            function (error) {
                callback(error);
            }
        );
    }

    resolveNaptr(hostname, callback) {
        requireCallback(callback);
        this._query(hostname, "NAPTR").then(
            function (value) {
                callback(null, value);
            },
            function (error) {
                callback(error);
            }
        );
    }

    resolveTlsa(hostname, callback) {
        requireCallback(callback);
        this._query(hostname, "TLSA").then(
            function (value) {
                callback(null, value);
            },
            function (error) {
                callback(error);
            }
        );
    }

    reverse(ip, callback) {
        requireCallback(callback);
        this._reverse(ip).then(
            function (value) {
                callback(null, value);
            },
            function (error) {
                callback(error);
            }
        );
    }
}

class PromiseResolver extends ResolverBase {
    async resolve(hostname, rrtype) {
        const type = normalizeRrtype(rrtype);
        const records = await this._query(hostname, type);
        return type === "SOA" ? records[0] || null : records;
    }

    async resolve4(hostname, options) {
        rejectTtlOption(options);
        return this._query(hostname, "A");
    }

    async resolve6(hostname, options) {
        rejectTtlOption(options);
        return this._query(hostname, "AAAA");
    }

    async resolveCaa(hostname) {
        return this._query(hostname, "CAA");
    }
    async resolveCname(hostname) {
        return this._query(hostname, "CNAME");
    }
    async resolveMx(hostname) {
        return this._query(hostname, "MX");
    }
    async resolveNs(hostname) {
        return this._query(hostname, "NS");
    }
    async resolvePtr(hostname) {
        return this._query(hostname, "PTR");
    }
    async resolveSoa(hostname) {
        const records = await this._query(hostname, "SOA");
        return records[0] || null;
    }
    async resolveSrv(hostname) {
        return this._query(hostname, "SRV");
    }
    async resolveTxt(hostname) {
        return this._query(hostname, "TXT");
    }
    async resolveAny(hostname) {
        return this._query(hostname, "ANY");
    }
    async resolveNaptr(hostname) {
        return this._query(hostname, "NAPTR");
    }
    async resolveTlsa(hostname) {
        return this._query(hostname, "TLSA");
    }
    async reverse(ip) {
        return this._reverse(ip);
    }
}

const defaultResolver = new Resolver();

// ---------------------------------------------------------------------------
// Public modules
// ---------------------------------------------------------------------------

function getServers() {
    return defaultResolver.getServers();
}

function setServers(list) {
    defaultResolver.setServers(list);
}

function getDefaultResultOrder() {
    return defaultResultOrder;
}

function setDefaultResultOrder(order) {
    defaultResultOrder = normalizeOrder(order);
}

const promises = {
    lookup(hostname, options) {
        return lookupInternal(hostname, options);
    },
    lookupService(address, port) {
        return lookupServiceInternal(address, port);
    },
    resolve(hostname, rrtype) {
        const type = normalizeRrtype(rrtype);
        return defaultResolver._query(hostname, type).then(function (records) {
            return type === "SOA" ? records[0] || null : records;
        });
    },
    resolve4(hostname, options) {
        rejectTtlOption(options);
        return defaultResolver._query(hostname, "A");
    },
    resolve6(hostname, options) {
        rejectTtlOption(options);
        return defaultResolver._query(hostname, "AAAA");
    },
    resolveCaa(hostname) {
        return defaultResolver._query(hostname, "CAA");
    },
    resolveCname(hostname) {
        return defaultResolver._query(hostname, "CNAME");
    },
    resolveMx(hostname) {
        return defaultResolver._query(hostname, "MX");
    },
    resolveNs(hostname) {
        return defaultResolver._query(hostname, "NS");
    },
    resolvePtr(hostname) {
        return defaultResolver._query(hostname, "PTR");
    },
    resolveSoa(hostname) {
        return defaultResolver._query(hostname, "SOA").then(function (records) {
            return records[0] || null;
        });
    },
    resolveSrv(hostname) {
        return defaultResolver._query(hostname, "SRV");
    },
    resolveTxt(hostname) {
        return defaultResolver._query(hostname, "TXT");
    },
    resolveAny(hostname) {
        return defaultResolver._query(hostname, "ANY");
    },
    resolveNaptr(hostname) {
        return defaultResolver._query(hostname, "NAPTR");
    },
    resolveTlsa(hostname) {
        return defaultResolver._query(hostname, "TLSA");
    },
    reverse(ip) {
        return defaultResolver._reverse(ip);
    },
    getServers: defaultResolver.getServers.bind(defaultResolver),
    setServers(list) {
        defaultResolver.setServers(list);
    },
    getDefaultResultOrder,
    setDefaultResultOrder,
};

const dns = {
    lookup,
    lookupService,
    resolve,
    resolve4(hostname, options, callback) {
        resolveRecord("resolve4", hostname, options, callback);
    },
    resolve6(hostname, options, callback) {
        resolveRecord("resolve6", hostname, options, callback);
    },
    resolveCaa(hostname, callback) {
        resolveRecord("resolveCaa", hostname, callback);
    },
    resolveCname(hostname, callback) {
        resolveRecord("resolveCname", hostname, callback);
    },
    resolveMx(hostname, callback) {
        resolveRecord("resolveMx", hostname, callback);
    },
    resolveNs(hostname, callback) {
        resolveRecord("resolveNs", hostname, callback);
    },
    resolvePtr(hostname, callback) {
        resolveRecord("resolvePtr", hostname, callback);
    },
    resolveSoa(hostname, callback) {
        resolveRecord("resolveSoa", hostname, callback);
    },
    resolveSrv(hostname, callback) {
        resolveRecord("resolveSrv", hostname, callback);
    },
    resolveTxt(hostname, callback) {
        resolveRecord("resolveTxt", hostname, callback);
    },
    resolveAny(hostname, callback) {
        resolveRecord("resolveAny", hostname, callback);
    },
    resolveNaptr(hostname, callback) {
        resolveRecord("resolveNaptr", hostname, callback);
    },
    resolveTlsa(hostname, callback) {
        resolveRecord("resolveTlsa", hostname, callback);
    },
    reverse(ip, callback) {
        requireCallback(callback);
        defaultResolver.reverse(ip, callback);
    },
    getServers,
    setServers,
    getDefaultResultOrder,
    setDefaultResultOrder,
    Resolver,
    promises,
};

promises.Resolver = PromiseResolver;
Object.assign(dns, DNS_ERROR_CONSTANTS, {
    ADDRCONFIG: 32,
    ALL: 16,
    V4MAPPED: 8,
});
Object.assign(promises, DNS_ERROR_CONSTANTS);

export default dns;
export { promises };
