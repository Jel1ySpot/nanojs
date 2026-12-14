export function callableConstructor(ctor) {
    const callable = new Proxy(ctor, {
        apply(target, receiver, args) {
            return Reflect.construct(target, args);
        },
    });
    ctor.prototype.constructor = callable;
    return callable;
}

export function invalidType(name, expected) {
    const kind = name.includes(".") ? "property" : "argument";
    const type =
        expected.startsWith("a ") || expected.startsWith("an ")
            ? "of type " + expected.replace(/^an? /, "")
            : expected;
    return Object.assign(new TypeError('The "' + name + '" ' + kind + " must be " + type), {
        code: "ERR_INVALID_ARG_TYPE",
    });
}

export function outOfRange(name) {
    return Object.assign(new RangeError('The value of "' + name + '" is out of range'), {
        code: "ERR_OUT_OF_RANGE",
    });
}

export function normalizePort(value, name = "port") {
    const port =
        typeof value === "number" || (typeof value === "string" && value.trim())
            ? Number(value)
            : NaN;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw Object.assign(
            new RangeError("The argument '" + name + "' must be >= 0 and <= 65535"),
            { code: "ERR_SOCKET_BAD_PORT" }
        );
    }
    return port;
}

export function listenPort(value) {
    if (value == null) return 0;
    if (typeof value !== "number" && typeof value !== "string") {
        throw Object.assign(new TypeError("Invalid options.port"), {
            code: "ERR_INVALID_ARG_VALUE",
        });
    }
    return normalizePort(value);
}
