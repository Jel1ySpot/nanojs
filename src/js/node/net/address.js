import native from "njs:native/net";
import { beginTiming } from "../perf_hooks/observe.js";
import runtime from "njs:native/runtime";
import { getBuiltin } from "../../registry.js";
import { codedError, invalidArgType, invalidArgValue } from "../errors.js";
import {
    validateBoolean,
    validateFunction,
    validateInt32,
    validateNumber,
    validatePort,
    validateString,
} from "../validators.js";
import { nativePromise } from "./operations.js";
import { BlockList } from "./blocklist.js";
export function isIP(value) {
    const host = String(value);
    const index = host.indexOf("%");
    if (index < 0) return native._isIP(host);
    return /^[0-9a-zA-Z.:-]+$/.test(host.slice(index + 1)) &&
        native._isIP(host.slice(0, index)) === 6
        ? 6
        : 0;
}

export function isIPv4(value) {
    return isIP(value) === 4;
}

export function isIPv6(value) {
    return isIP(value) === 6;
}

let autoSelect = !runtime.noAutoSelectFamily;
let attemptTimeout = runtime.autoSelectFamilyTimeout ?? 250;
export function getDefaultAutoSelectFamily() {
    return autoSelect;
}
export function setDefaultAutoSelectFamily(value) {
    validateBoolean(value, "value");
    autoSelect = value;
}
export function getDefaultAutoSelectFamilyAttemptTimeout() {
    return attemptTimeout;
}
export function setDefaultAutoSelectFamilyAttemptTimeout(value) {
    validateInt32(value, "value", 1);
    attemptTimeout = Math.max(10, value);
}
export function validateBlockList(list) {
    if (list !== undefined && !(list instanceof BlockList))
        throw invalidArgType("options.blockList", "an net.BlockList", list);
}
function invalidIP(ip) {
    return codedError("ERR_INVALID_IP_ADDRESS", "Invalid IP address: " + ip, TypeError);
}
export function normalizeConnectArgs(args) {
    const first = args[0];
    let options;
    if (first && typeof first === "object") options = { ...first };
    else if (typeof first === "string" && !(Number(first) >= 0)) options = { path: first };
    else options = { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
    const callback =
        typeof args[args.length - 1] === "function" ? args[args.length - 1] : undefined;
    if (options.path !== undefined) {
        validateString(options.path, "options.path");
        if (!options.path) throw invalidArgValue("options.path", options.path);
        return { options, callback };
    }
    if (options.port === undefined)
        throw codedError(
            "ERR_MISSING_ARGS",
            'The "options" or "port" or "path" argument must be specified',
            TypeError
        );
    if (typeof options.port !== "number" && typeof options.port !== "string")
        throw invalidArgType("options.port", ["number", "string"], options.port);
    options.port = validatePort(options.port);
    options.host ||= "localhost";
    validateString(options.host, "options.host");
    if (options.host.includes("\0"))
        throw invalidArgValue("options.host", options.host, "must be a string without null bytes");
    if (options.localAddress && !isIP(options.localAddress)) throw invalidIP(options.localAddress);
    if (options.localPort !== undefined) {
        validateNumber(options.localPort, "options.localPort");
        validatePort(options.localPort);
    }
    if (options.lookup != null) validateFunction(options.lookup, "options.lookup");
    validateBlockList(options.blockList);
    const family = options.family;
    options.family = family === "IPv4" ? 4 : family === "IPv6" ? 6 : Number(family ?? 0);
    if (![0, 4, 6].includes(options.family)) throw invalidArgValue("options.family", family);
    if (options.hints !== undefined && !options.lookup) {
        const { ADDRCONFIG, V4MAPPED, ALL } = getBuiltin("dns");
        if (options.hints & ~(ADDRCONFIG | V4MAPPED | ALL))
            throw invalidArgValue("hints", options.hints);
    }
    if (options.autoSelectFamily !== undefined)
        validateBoolean(options.autoSelectFamily, "options.autoSelectFamily");
    if (options.autoSelectFamilyAttemptTimeout !== undefined)
        validateInt32(
            options.autoSelectFamilyAttemptTimeout,
            "options.autoSelectFamilyAttemptTimeout",
            1
        );
    options.autoSelectFamily ??= autoSelect;
    options.autoSelectFamilyAttemptTimeout = Math.max(
        10,
        options.autoSelectFamilyAttemptTimeout ?? attemptTimeout
    );
    return { options, callback };
}
async function resolve(socket, options) {
    const { host, port, family, localAddress } = options;
    const ip = isIP(host);
    if (ip) return [{ address: host, family: ip }];
    const dns = getBuiltin("dns");
    const lookup = options.lookup ?? dns.lookup;
    const all = options.autoSelectFamily && !family && !localAddress;
    const hints = options.hints ?? (!family && process.platform !== "win32" ? dns.ADDRCONFIG : 0);
    const settings = { family: family || undefined, hints };
    if (all) settings.all = true;
    const records = await new Promise((accept, reject) =>
        lookup(host, settings, (err, value, type) => {
            if (err) {
                socket.emit("lookup", err, value, type, host);
                reject(err);
            } else accept(all ? value : [{ address: value, family: type }]);
        })
    );
    const groups = [[], []];
    const seen = new Set();
    let preferred;
    for (const record of records) {
        const { address, family } = record;
        socket.emit("lookup", null, address, family, host);
        if (socket.destroyed) return [];
        if (
            typeof address !== "string" ||
            !isIP(address) ||
            ![4, 6].includes(family) ||
            seen.has(address)
        )
            continue;
        preferred ??= family;
        groups[family === preferred ? 0 : 1].push(record);
        seen.add(address);
    }
    if (!seen.size) {
        const first = records[0];
        if (typeof first?.address !== "string" || !isIP(first.address))
            throw invalidIP(first?.address);
        throw Object.assign(
            codedError(
                "ERR_INVALID_ADDRESS_FAMILY",
                "Invalid address family: " + first.family + " " + host + ":" + port,
                TypeError
            ),
            { host, port }
        );
    }
    if (!groups[1].length) return groups[0];
    const out = [];
    for (let i = 0; i < Math.max(groups[0].length, groups[1].length); i++)
        for (const group of groups) if (group[i]) out.push(group[i]);
    return out;
}
export async function connectTCP(socket, handle, options) {
    const addresses = await resolve(socket, options);
    const { port, localAddress, localPort, blockList } = options;
    const errors = [];
    if (addresses.length > 1) socket.autoSelectFamilyAttemptedAddresses = [];
    for (let i = 0; i < addresses.length; i++) {
        if (socket._handle !== handle) return;
        const { address, family } = addresses[i];
        if (blockList?.check(address, "ipv" + family)) {
            const error = codedError(
                "ERR_IP_BLOCKED",
                "IP(" + address + ") is blocked by net.BlockList"
            );
            if (addresses.length === 1) throw error;
            errors.push(error);
            continue;
        }
        socket.autoSelectFamilyAttemptedAddresses?.push(address + ":" + port);
        socket.emit("connectionAttempt", address, port, family);
        if (socket._handle !== handle) return;
        const timeout = i + 1 < addresses.length ? options.autoSelectFamilyAttemptTimeout : 0;
        try {
            const report = beginTiming("net");
            const info = await nativePromise(native._connect, [
                handle.id,
                address,
                port,
                family,
                localAddress ?? null,
                localPort ?? 0,
                timeout,
            ]);
            report?.(address, port);
            return info;
        } catch (error) {
            if (socket._handle !== handle) return;
            if (localAddress && localPort) {
                Object.assign(error, { localAddress, localPort });
                error.message += " - Local (" + localAddress + ":" + localPort + ")";
            }
            if (timeout && error.code === "ETIMEDOUT")
                socket.emit("connectionAttemptTimeout", address, port, family);
            else socket.emit("connectionAttemptFailed", address, port, family, error);
            errors.push(error);
        }
    }
    if (errors.length === 1) throw errors[0];
    throw Object.assign(new AggregateError(errors), { code: errors[0].code });
}
