export let inspect;
export function installInspect(fn) {
    inspect = fn;
}

function errorString() {
    return this.name + " [" + this.code + "]: " + this.message;
}
// Native Node exceptions carry a code without changing Error.toString().
export function nativeError(code, message) {
    const error = Object.assign(new Error(message), { code });
    if (typeof error.stack === "string" && error.stack.startsWith("    at "))
        error.stack = Error.prototype.toString.call(error) + "\n" + error.stack;
    return error;
}
export function codedError(code, message, Type = Error) {
    const error = Object.assign(new Type(message), { code });
    Object.defineProperty(error, "toString", {
        value: errorString,
        configurable: true,
        writable: true,
    });
    if (typeof error.stack === "string") error.stack = errorString.call(error) + "\n" + error.stack;
    return error;
}

export function inspectArgument(value) {
    if (typeof value === "bigint") return value + "n";
    if (Object.is(value, -0)) return "-0";
    if (
        typeof value === "string" ||
        (value !== null && typeof value === "object") ||
        typeof value === "function"
    ) {
        return inspect
            ? inspect(value, { customInspect: false, colors: false })
            : describeReceived(value);
    }
    return String(value);
}

export function describeReceived(value) {
    if (value == null) return String(value);
    const type = typeof value;
    if (type === "function") return "function " + value.name;
    if (type === "object") {
        const name = value.constructor?.name;
        if (name) return "an instance of " + name;
        if (Object.getPrototypeOf(value) === null) {
            return "[Object: null prototype]" + (Object.keys(value).length ? "" : " {}");
        }
        return "[Object]";
    }
    if (type === "string") {
        if (value.length > 28) value = value.slice(0, 25) + "...";
        const quoted = value.includes("'") ? JSON.stringify(value) : "'" + value + "'";
        return "type string (" + quoted + ")";
    }
    return "type " + type + " (" + inspectArgument(value) + ")";
}

function list(items, conjunction = "or") {
    if (items.length < 3) return items.join(" " + conjunction + " ");
    return items.slice(0, -1).join(", ") + ", " + conjunction + " " + items.at(-1);
}

function expectation(expected) {
    const types = [],
        classes = [],
        other = [];
    for (const item of Array.isArray(expected) ? expected : [expected]) {
        const lower = item.toLowerCase();
        if (/^(string|number|bigint|boolean|function|object|symbol)$/.test(lower))
            types.push(lower);
        else if (/^[A-Z][a-zA-Z0-9]*$/.test(item)) classes.push(item);
        else other.push(item);
    }
    if (classes.length && types.includes("object")) {
        types.splice(types.indexOf("object"), 1);
        classes.push("Object");
    }
    const parts = [];
    if (types.length) parts.push((types.length > 1 ? "one of type " : "of type ") + list(types));
    if (classes.length) parts.push("an instance of " + list(classes));
    if (other.length) parts.push((other.length > 1 ? "one of " : "") + list(other));
    return parts.join(" or ");
}

function argumentKind(name) {
    return name.includes(".") ? "property" : "argument";
}

export function invalidArgType(name, expected, actual, kind = argumentKind(name)) {
    const subject = name.endsWith(" argument") ? name : `"${name}" ${kind}`;
    return codedError(
        "ERR_INVALID_ARG_TYPE",
        `The ${subject} must be ${expectation(expected)}. Received ${describeReceived(actual)}`,
        TypeError
    );
}

export function invalidArgValue(name, value, reason = "is invalid") {
    const inspected = inspectArgument(value);
    const received = inspected.length > 128 ? inspected.slice(0, 128) + "..." : inspected;
    return codedError(
        "ERR_INVALID_ARG_VALUE",
        `The ${argumentKind(name)} '${name}' ${reason}. Received ${received}`,
        TypeError
    );
}

export function outOfRange(name, range, value) {
    const message = `The value of "${name}" is out of range`;
    if (range === undefined) return codedError("ERR_OUT_OF_RANGE", message, RangeError);
    let received = inspectArgument(value);
    if (
        (typeof value === "bigint" || Number.isInteger(value)) &&
        (value > 2 ** 32 || value < -(2 ** 32))
    ) {
        received = received.replace(/\B(?=(\d{3})+(?:n)?$)/g, "_");
    }
    return codedError(
        "ERR_OUT_OF_RANGE",
        `${message}. It must be ${range}. Received ${received}`,
        RangeError
    );
}

export function missingArgs(...names) {
    const quoted = names.map((name) =>
        Array.isArray(name) ? list(name.map((n) => `"${n}"`)) : `"${name}"`
    );
    return codedError(
        "ERR_MISSING_ARGS",
        `The ${list(quoted, "and")} argument${names.length > 1 ? "s" : ""} must be specified`,
        TypeError
    );
}

export function invalidThis(name) {
    return codedError("ERR_INVALID_THIS", `Value of "this" must be of type ${name}`, TypeError);
}

export function invalidState(message) {
    return codedError("ERR_INVALID_STATE", "Invalid state: " + message);
}

export function methodNotImplemented(name) {
    return codedError("ERR_METHOD_NOT_IMPLEMENTED", `The ${name} method is not implemented`);
}

export function operationFailed(message) {
    return codedError("ERR_OPERATION_FAILED", "Operation failed: " + message);
}

export function abortError(cause) {
    const error = codedError("ABORT_ERR", "The operation was aborted");
    error.name = "AbortError";
    if (cause !== undefined) error.cause = cause;
    return error;
}
