import { getBuiltin } from "../registry.js";

let warned = false;
export function rejectUnauthorized(options) {
    const proc = getBuiltin("process");
    const disabled = proc.env.NODE_TLS_REJECT_UNAUTHORIZED === "0";
    if (disabled && !warned) {
        warned = true;
        proc.emitWarning(
            "Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections and HTTPS requests insecure by disabling certificate verification."
        );
    }
    return options.rejectUnauthorized === undefined
        ? !disabled
        : options.rejectUnauthorized !== false;
}
