import { getBuiltin } from "../registry.js";

export function rejectUnauthorized(options) {
    if (options.rejectUnauthorized !== undefined) return options.rejectUnauthorized !== false;
    return getBuiltin("process").env.NODE_TLS_REJECT_UNAUTHORIZED !== "0";
}
