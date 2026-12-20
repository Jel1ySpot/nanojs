import native from "njs:native/worker_threads";
import { subscribed } from "../diagnostics.js";
import { invalidArgType, invalidArgValue } from "../errors.js";
import web from "../../web_platform.js";
function domError(name, message) {
    return new web.DOMException(message, name);
}
class Lock {
    constructor(name, mode) {
        this._name = name;
        this._mode = mode;
    }

    get name() {
        return this._name;
    }

    get mode() {
        return this._mode;
    }

    get [Symbol.toStringTag]() {
        return "Lock";
    }
}

class LockManager {
    async request(name, options, callback) {
        if (callback === undefined) {
            callback = options;
            options = undefined;
        }
        if (typeof callback !== "function") {
            throw invalidArgType("callback", "function", callback);
        }
        name = String(name);
        if (name.startsWith("-")) {
            throw domError("NotSupportedError", "Lock name may not start with hyphen");
        }
        if (options === undefined || options === null) options = {};
        else if (typeof options !== "object") {
            throw invalidArgType("options", "object", options);
        }
        const mode = options.mode === undefined ? "exclusive" : options.mode;
        if (mode !== "exclusive" && mode !== "shared") {
            throw invalidArgValue("options.mode", mode);
        }
        const ifAvailable = Boolean(options.ifAvailable);
        const steal = Boolean(options.steal);
        const signal = options.signal;
        if (ifAvailable && steal) {
            throw domError("NotSupportedError", "ifAvailable and steal are mutually exclusive");
        }
        if (steal && mode !== "exclusive") {
            throw domError("NotSupportedError", "mode: 'shared' and steal are mutually exclusive");
        }
        if (signal && (steal || ifAvailable)) {
            throw domError("NotSupportedError", "signal cannot be used with steal or ifAvailable");
        }
        if (signal && typeof signal.addEventListener !== "function") {
            throw invalidArgType("options.signal", "AbortSignal", signal);
        }
        if (signal && signal.aborted) {
            throw signal.reason;
        }
        subscribed("locks.request.start")?.publish({ name, mode });
        let error, ticket, abort;
        let granted = false;
        try {
            ticket = native.lockRequest(name, mode === "shared", ifAvailable, steal);
            if (!ticket) {
                subscribed("locks.request.miss")?.publish({ name, mode });
                return await callback(null);
            }
            if (ticket.ready) {
                abort = () => native.lockRelease(name, ticket.token);
                signal?.addEventListener("abort", abort, { once: true });
                if (!(await ticket.ready) || signal?.aborted)
                    throw signal?.reason ?? domError("AbortError", "The operation was aborted");
                signal?.removeEventListener("abort", abort);
            }
            granted = true;
            const result = Promise.resolve().then(() => {
                subscribed("locks.request.grant")?.publish({ name, mode });
                return callback(new Lock(name, mode));
            });
            return await Promise.race([result, ticket.loss]);
        } catch (caught) {
            error = caught;
            throw caught;
        } finally {
            if (abort) signal?.removeEventListener("abort", abort);
            const stolen = ticket && !native.lockRelease(name, ticket.token) && granted;
            if (stolen) error = domError("AbortError", "The operation was aborted");
            subscribed("locks.request.end")?.publish({ name, mode, ifAvailable, steal, error });
            if (stolen) throw error;
        }
    }
    async query() {
        return native.lockQuery();
    }
}
export const locks = new LockManager();
