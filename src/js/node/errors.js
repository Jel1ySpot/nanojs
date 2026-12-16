import { getBuiltin } from "../registry.js";
import nativeConstants from "njs:native/constants";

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
        return getBuiltin("util").inspect(value, { customInspect: false, colors: false });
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

const ERRNO_ENTRIES = [
    [-7, "E2BIG", "argument list too long"],
    [-13, "EACCES", "permission denied"],
    [-98, "EADDRINUSE", "address already in use"],
    [-99, "EADDRNOTAVAIL", "address not available"],
    [-97, "EAFNOSUPPORT", "address family not supported"],
    [-11, "EAGAIN", "resource temporarily unavailable"],
    [-3000, "EAI_ADDRFAMILY", "address family not supported"],
    [-3001, "EAI_AGAIN", "temporary failure"],
    [-3002, "EAI_BADFLAGS", "bad ai_flags value"],
    [-3013, "EAI_BADHINTS", "invalid value for hints"],
    [-3003, "EAI_CANCELED", "request canceled"],
    [-3004, "EAI_FAIL", "permanent failure"],
    [-3005, "EAI_FAMILY", "ai_family not supported"],
    [-3006, "EAI_MEMORY", "out of memory"],
    [-3007, "EAI_NODATA", "no address"],
    [-3008, "EAI_NONAME", "unknown node or service"],
    [-3009, "EAI_OVERFLOW", "argument buffer overflow"],
    [-3014, "EAI_PROTOCOL", "resolved protocol is unknown"],
    [-3010, "EAI_SERVICE", "service not available for socket type"],
    [-3011, "EAI_SOCKTYPE", "socket type not supported"],
    [-114, "EALREADY", "connection already in progress"],
    [-9, "EBADF", "bad file descriptor"],
    [-16, "EBUSY", "resource busy or locked"],
    [-125, "ECANCELED", "operation canceled"],
    [-4080, "ECHARSET", "invalid Unicode character"],
    [-103, "ECONNABORTED", "software caused connection abort"],
    [-111, "ECONNREFUSED", "connection refused"],
    [-104, "ECONNRESET", "connection reset by peer"],
    [-89, "EDESTADDRREQ", "destination address required"],
    [-17, "EEXIST", "file already exists"],
    [-14, "EFAULT", "bad address in system call argument"],
    [-27, "EFBIG", "file too large"],
    [-113, "EHOSTUNREACH", "host is unreachable"],
    [-4, "EINTR", "interrupted system call"],
    [-22, "EINVAL", "invalid argument"],
    [-5, "EIO", "i/o error"],
    [-106, "EISCONN", "socket is already connected"],
    [-21, "EISDIR", "illegal operation on a directory"],
    [-40, "ELOOP", "too many symbolic links encountered"],
    [-24, "EMFILE", "too many open files"],
    [-90, "EMSGSIZE", "message too long"],
    [-36, "ENAMETOOLONG", "name too long"],
    [-100, "ENETDOWN", "network is down"],
    [-101, "ENETUNREACH", "network is unreachable"],
    [-23, "ENFILE", "file table overflow"],
    [-105, "ENOBUFS", "no buffer space available"],
    [-19, "ENODEV", "no such device"],
    [-2, "ENOENT", "no such file or directory"],
    [-12, "ENOMEM", "not enough memory"],
    [-64, "ENONET", "machine is not on the network"],
    [-92, "ENOPROTOOPT", "protocol not available"],
    [-28, "ENOSPC", "no space left on device"],
    [-38, "ENOSYS", "function not implemented"],
    [-107, "ENOTCONN", "socket is not connected"],
    [-20, "ENOTDIR", "not a directory"],
    [-39, "ENOTEMPTY", "directory not empty"],
    [-88, "ENOTSOCK", "socket operation on non-socket"],
    [-95, "ENOTSUP", "operation not supported on socket"],
    [-75, "EOVERFLOW", "value too large for defined data type"],
    [-1, "EPERM", "operation not permitted"],
    [-32, "EPIPE", "broken pipe"],
    [-71, "EPROTO", "protocol error"],
    [-93, "EPROTONOSUPPORT", "protocol not supported"],
    [-91, "EPROTOTYPE", "protocol wrong type for socket"],
    [-34, "ERANGE", "result too large"],
    [-30, "EROFS", "read-only file system"],
    [-108, "ESHUTDOWN", "cannot send after transport endpoint shutdown"],
    [-29, "ESPIPE", "invalid seek"],
    [-3, "ESRCH", "no such process"],
    [-110, "ETIMEDOUT", "connection timed out"],
    [-26, "ETXTBSY", "text file is busy"],
    [-18, "EXDEV", "cross-device link not permitted"],
    [-4094, "UNKNOWN", "unknown error"],
    [-4095, "EOF", "end of file"],
    [-6, "ENXIO", "no such device or address"],
    [-31, "EMLINK", "too many links"],
    [-112, "EHOSTDOWN", "host is down"],
    [-121, "EREMOTEIO", "remote I/O error"],
    [-25, "ENOTTY", "inappropriate ioctl for device"],
    [-134, "EFTYPE", "inappropriate file type or format"],
    [-84, "EILSEQ", "illegal byte sequence"],
    [-94, "ESOCKTNOSUPPORT", "socket type not supported"],
    [-61, "ENODATA", "no data available"],
    [-49, "EUNATCH", "protocol driver not attached"],
    [-8, "ENOEXEC", "exec format error"],
];

if (nativeConstants.uvErrno) {
    for (const entry of ERRNO_ENTRIES) {
        if (entry[0] > -3000) entry[0] = nativeConstants.uvErrno(entry[1]);
    }
}
export const ERRNO_TABLE = new Map(ERRNO_ENTRIES.map((entry) => [entry[0], [entry[1], entry[2]]]));

export const ERRNO = Object.fromEntries(ERRNO_ENTRIES.map(([number, name]) => [name, number]));
