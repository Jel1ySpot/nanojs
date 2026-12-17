import native from "njs:native/net";
import { codedError, invalidArgValue } from "../errors.js";
import { validateObject, validateString, validatePort } from "../validators.js";
import { isIP } from "./address.js";
import { nodeError } from "./operations.js";
import { networkTransfers } from "../../clone_state.js";
const reservations = new WeakMap();
const release = new FinalizationRegistry((id) => native._releaseBound(id));
function register(bound, info) {
    reservations.set(bound, info);
    release.register(bound, info.id, bound);
    networkTransfers.set(bound, {
        kind: "bound",
        handle() {
            const value = reservations.get(bound);
            return value?.family ? value.id : undefined;
        },
        detach() {
            consume(bound);
        },
    });
    return bound;
}
function current(bound) {
    const info = reservations.get(bound);
    if (!info)
        throw codedError(
            "ERR_SOCKET_HANDLE_ADOPTED",
            "The bound socket has already been adopted by a server or socket"
        );
    return info;
}
export function consume(bound) {
    const info = current(bound);
    reservations.delete(bound);
    release.unregister(bound);
    return info.id;
}
export function receivedBound(info) {
    return register(Object.create(BoundSocket.prototype), info);
}
export class BoundSocket {
    constructor(options = {}) {
        validateObject(options, "options");
        const { path, ipv6Only, reusePort } = options;
        if (path !== undefined) {
            validateString(path, "options.path");
            if (
                !path ||
                (path.startsWith("\0") && process.platform !== "linux") ||
                ["port", "host", "reusePort", "ipv6Only"].some((k) => k in options)
            )
                throw invalidArgValue("options", options);
        }
        const host = options.host ?? (ipv6Only ? "::" : "0.0.0.0");
        validateString(host, "options.host");
        if (!isIP(host)) throw invalidArgValue("options.host", host);
        if (!native._reserve)
            throw codedError("ERR_FEATURE_UNAVAILABLE_ON_PLATFORM", "Bound sockets require Unix");
        const info = native._reserve(
            host,
            validatePort(options.port ?? 0),
            path,
            !!ipv6Only,
            !!reusePort
        );
        if (info.code) throw nodeError(info);
        register(this, info);
    }
    get isPipe() {
        return !current(this).family;
    }
    address() {
        const { address, family, port } = current(this);
        return family ? { address, family, port } : address;
    }
    fd() {
        return current(this).fd;
    }
    close() {
        native._releaseBound(consume(this));
    }
}
