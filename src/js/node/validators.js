import {
    codedError,
    describeReceived,
    inspectArgument,
    invalidArgType,
    invalidArgValue,
    outOfRange,
} from "./errors.js";

export function validateString(value, name) {
    if (typeof value !== "string") throw invalidArgType(name, "string", value);
}

export function validateBoolean(value, name) {
    if (typeof value !== "boolean") throw invalidArgType(name, "boolean", value);
}

export function validateFunction(value, name) {
    if (typeof value !== "function") throw invalidArgType(name, "function", value);
}

export function validateCallback(value, name = "callback") {
    validateFunction(value, name);
}

function checkBounds(value, name, min, max) {
    if ((min !== undefined && !(value >= min)) || (max !== undefined && !(value <= max))) {
        const range =
            min === undefined
                ? `<= ${max}`
                : max === undefined
                  ? `>= ${min}`
                  : `>= ${min} && <= ${max}`;
        throw outOfRange(name, range, value);
    }
}

export function validateNumber(value, name, min, max) {
    if (typeof value !== "number") throw invalidArgType(name, "number", value);
    checkBounds(value, name, min, max);
}

export function validateInteger(
    value,
    name,
    min = Number.MIN_SAFE_INTEGER,
    max = Number.MAX_SAFE_INTEGER
) {
    if (typeof value !== "number") throw invalidArgType(name, "number", value);
    if (!Number.isInteger(value)) throw outOfRange(name, "an integer", value);
    checkBounds(value, name, min, max);
}

export function validateInt32(value, name, min = -0x80000000, max = 0x7fffffff) {
    validateInteger(value, name, min, max);
}

export function validateUint32(value, name, positive = false) {
    validateInteger(value, name, positive ? 1 : 0, 0xffffffff);
}

export function validateObject(value, name, options) {
    if (
        value === null
            ? !options?.nullable
            : typeof value === "function"
              ? !options?.allowFunction
              : typeof value !== "object" || (!options?.allowArray && Array.isArray(value))
    ) {
        throw invalidArgType(name, "object", value);
    }
}

export function validateArray(value, name, minLength = 0) {
    if (!Array.isArray(value)) throw invalidArgType(name, "Array", value);
    if (value.length < minLength)
        throw invalidArgValue(name, value, `must have a length of at least ${minLength}`);
}

export function validateStringArray(value, name) {
    validateArray(value, name);
    for (let i = 0; i < value.length; i++) validateString(value[i], `${name}[${i}]`);
}

export function validateBuffer(value, name = "buffer") {
    if (!ArrayBuffer.isView(value))
        throw invalidArgType(name, ["Buffer", "TypedArray", "DataView"], value);
}

export function validateArrayBufferView(value, name) {
    if (!ArrayBuffer.isView(value)) throw invalidArgType(name, "ArrayBufferView", value);
}

export function validateEncoding(data, encoding) {
    if (typeof encoding === "string" && encoding.toLowerCase() === "hex" && data.length % 2 === 1) {
        throw invalidArgValue("encoding", encoding, `is invalid for data of length ${data.length}`);
    }
}

export function validateAbortSignal(value, name) {
    if (
        value !== undefined &&
        (value === null || typeof value !== "object" || !("aborted" in value))
    ) {
        throw invalidArgType(name, "AbortSignal", value);
    }
}

export function validatePort(value, name = "Port", allowZero = true) {
    const port = typeof value === "string" && value.trim() ? Number(value) : value;
    if (!Number.isInteger(port) || port < (allowZero ? 0 : 1) || port > 65535) {
        throw codedError(
            "ERR_SOCKET_BAD_PORT",
            `${name} should be ${allowZero ? ">=" : ">"} 0 and < 65536. Received ${describeReceived(value)}.`,
            RangeError
        );
    }
    return port | 0;
}

export function validateOneOf(value, name, allowed) {
    if (!allowed.includes(value))
        throw invalidArgValue(
            name,
            value,
            "must be one of: " + allowed.map(inspectArgument).join(", ")
        );
}
