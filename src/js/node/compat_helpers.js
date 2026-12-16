export function callableConstructor(ctor, beforeCall) {
    const handler = {
        apply(target, receiver, args) {
            beforeCall?.();
            const instance = Reflect.construct(target, args);
            if (receiver instanceof target) {
                Object.defineProperties(receiver, Object.getOwnPropertyDescriptors(instance));
                return receiver;
            }
            return instance;
        },
    };
    if (beforeCall)
        handler.construct = (target, args, newTarget) => {
            beforeCall();
            return Reflect.construct(target, args, newTarget);
        };
    const callable = new Proxy(ctor, handler);
    ctor.prototype.constructor = callable;
    return callable;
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
