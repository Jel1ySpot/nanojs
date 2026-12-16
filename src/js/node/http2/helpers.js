import { codedError } from "../errors.js";
import { validateInteger, validateFunction } from "../validators.js";
import { Buffer as BufferCtor } from "../buffer.js";

function toBuffer(chunk, encoding) {
    if (typeof chunk === "string") return BufferCtor.from(chunk, encoding || "utf8");
    if (BufferCtor.isBuffer(chunk)) return chunk;
    if (chunk instanceof Uint8Array) return BufferCtor.from(chunk);
    if (chunk instanceof ArrayBuffer) return BufferCtor.from(chunk);
    if (ArrayBuffer.isView(chunk)) {
        return BufferCtor.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    throw codedError(
        "ERR_INVALID_ARG_TYPE",
        "The chunk must be a string, Buffer, TypedArray, or ArrayBuffer",
        TypeError
    );
}

function resetTimeout(target) {
    if (target._timer) clearTimeout(target._timer);
    target._timer = null;
    if (target.timeout && !target.destroyed && !target.closed) {
        target._timer = setTimeout(() => {
            target._timer = null;
            const session = target.session ?? target;
            if (session._queued && session._writeProgress !== target._timeoutProgress) {
                target._timeoutProgress = session._writeProgress;
                resetTimeout(target);
                return;
            }
            target.emit("timeout");
        }, target.timeout);
        target._timer.unref?.();
    }
}

function setIdleTimeout(target, msecs, callback) {
    validateInteger(msecs, "msecs", 0);
    if (callback !== undefined) {
        validateFunction(callback, "callback");
        if (msecs) target.once("timeout", callback);
        else target.off("timeout", callback);
    }
    target.timeout = msecs;
    resetTimeout(target);
    return target;
}

function socketError() {
    return codedError(
        "ERR_HTTP2_NO_SOCKET_MANIPULATION",
        "HTTP/2 sockets should not be directly manipulated (e.g. read and written)"
    );
}

export { toBuffer, resetTimeout, setIdleTimeout, socketError };
