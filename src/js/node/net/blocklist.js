import native from "njs:native/net";
import { blockLists } from "../../clone_state.js";
import { codedError, invalidArgValue } from "../errors.js";
import {
    validatePort,
    validateInteger,
    validateString,
    validateArray,
    validateObject,
} from "../validators.js";

function familyOf(type = "ipv4", name = "family") {
    validateString(type, name);
    const family = type.toLowerCase();
    if (family !== "ipv4" && family !== "ipv6") throw invalidArgValue(name, type);
    return family;
}
function ip(text, family) {
    if (family === "ipv6") {
        const zone = text.indexOf("%");
        if (zone > 39) return;
        if (zone >= 0) text = text.slice(0, zone);
    }
    if (native._isIP(text) === (family === "ipv6" ? 6 : 4)) return text;
}
export class SocketAddress {
    constructor(options = {}) {
        validateObject(options, "options");
        const family = familyOf(options.family, "options.family");
        const {
            address = family === "ipv6" ? "::" : "127.0.0.1",
            port = 0,
            flowlabel = 0,
        } = options;
        validateString(address, "options.address");
        this.address = ip(address, family);
        if (!this.address) throw codedError("ERR_INVALID_ADDRESS", "Invalid socket address");
        this.port = validatePort(port, "options.port");
        this.family = family;
        validateInteger(flowlabel, "options.flowlabel", 0, 0xffffffff);
        this.flowlabel = flowlabel;
    }
    static isSocketAddress(value) {
        return value instanceof SocketAddress;
    }
    toJSON() {
        const { address, port, family, flowlabel } = this;
        return { address, port, family, flowlabel };
    }
}
function endpoint(value, type, name = "address") {
    if (value instanceof SocketAddress) return value;
    validateString(value, name);
    return new SocketAddress({ address: value, family: familyOf(type) });
}
function subnet(address, prefix, type) {
    const socket = endpoint(address, type, "network");
    validateInteger(prefix, "prefix", 0, socket.family === "ipv4" ? 32 : 128);
    return [socket.address, undefined, prefix];
}
function cidr(value) {
    validateString(value, "cidr");
    const match = /^([^/]+)\/(\d+)$/.exec(value);
    if (!match)
        throw invalidArgValue("cidr", value, 'must contain a prefix length (e.g. "10.0.0.0/8")');
    return subnet(match[1], Number(match[2]), match[1].includes(":") ? "ipv6" : "ipv4");
}
function range(list, start, end, type, remove) {
    const first = endpoint(start, type, "start");
    const last = endpoint(end, type, "end");
    if (!blockLists.get(list).change(first.address, last.address, undefined, remove))
        throw invalidArgValue("start", first, "must come before end");
}
export function restoreBlockList(state) {
    const list = Object.create(BlockList.prototype);
    blockLists.set(list, state);
    return list;
}
export class BlockList {
    static PRIVATE_RANGES = Object.freeze([
        "10.0.0.0/8",
        "172.16.0.0/12",
        "192.168.0.0/16",
        "127.0.0.0/8",
        "::1/128",
        "169.254.0.0/16",
        "fe80::/10",
        "fc00::/7",
    ]);
    static isBlockList(value) {
        return blockLists.has(value);
    }
    constructor() {
        blockLists.set(this, native.blockList());
    }
    addAddress(address, type) {
        blockLists.get(this).change(endpoint(address, type).address, undefined, undefined, false);
    }
    removeAddress(address, type) {
        blockLists.get(this).change(endpoint(address, type).address, undefined, undefined, true);
    }
    addAddresses(addresses, type) {
        validateArray(addresses, "addresses");
        const entries = addresses.map((value) => endpoint(value, type));
        for (const address of entries) this.addAddress(address);
    }
    addRange(start, end, type) {
        range(this, start, end, type, false);
    }
    removeRange(start, end, type) {
        range(this, start, end, type, true);
    }
    addSubnet(network, prefix, type) {
        blockLists.get(this).change(...subnet(network, prefix, type), false);
    }
    removeSubnet(network, prefix, type) {
        blockLists.get(this).change(...subnet(network, prefix, type), true);
    }
    addCIDR(value) {
        blockLists.get(this).change(...cidr(value), false);
    }
    removeCIDR(value) {
        blockLists.get(this).change(...cidr(value), true);
    }
    addCIDRs(cidrs) {
        validateArray(cidrs, "cidrs");
        const entries = cidrs.map(cidr);
        const list = blockLists.get(this);
        for (const entry of entries) list.change(...entry, false);
    }
    check(address, type = "ipv4") {
        if (address instanceof SocketAddress) return blockLists.get(this).check(address.address);
        validateString(address, "address");
        validateString(type, "family");
        const family = type.toLowerCase();
        if (family !== "ipv4" && family !== "ipv6") return false;
        const text = ip(address, family);
        return text !== undefined && blockLists.get(this).check(text);
    }
    clear() {
        blockLists.get(this).clear();
    }
    toJSON() {
        return this.rules;
    }
    fromJSON(value) {
        if (typeof value === "string") value = JSON.parse(value);
        validateArray(value, "rules");
        for (const line of value) {
            validateString(line, "rule");
            const match = /^(Address|Range|Subnet): (IPv[46]) (.+)$/.exec(line);
            if (!match) continue;
            const [, kind, type, rule] = match;
            if (kind === "Address") this.addAddress(rule, type);
            else if (kind === "Subnet") this.addCIDR(rule);
            else {
                const [start, end] = rule.split("-");
                this.addRange(start, end, type);
            }
        }
    }
    get rules() {
        return blockLists.get(this).labels();
    }
    get size() {
        return blockLists.get(this).size();
    }
    [Symbol.for("nodejs.util.inspect.custom")](depth, options, inspect) {
        return depth !== null && depth < 0
            ? "[BlockList]"
            : "BlockList " + inspect({ rules: this.rules }, options);
    }
}
