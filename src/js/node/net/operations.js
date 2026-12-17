import native from "njs:native/net";
// TCP, TLS and UDP share the native error record and completion convention.
export function socketOperations(fallback = "socket operation failed") {
    function nodeError(info) {
        if (info instanceof Error) return info;
        const message =
            info && typeof info.message === "string" && info.message ? info.message : fallback;
        const error = new Error(message);
        if (info && typeof info === "object") {
            if (typeof info.code === "string") error.code = info.code;
            if (info.errno !== undefined) error.errno = info.errno;
            if (typeof info.syscall === "string") error.syscall = info.syscall;
            if (info.address !== undefined) error.address = info.address;
            if (info.port !== undefined) error.port = info.port;
        }
        return error;
    }

    function nativeCall(fn, args, onResolve, onReject) {
        let result;
        try {
            result = fn(...args);
        } catch (error) {
            return onReject(error);
        }
        if (result === true) onResolve();
        else result.then(onResolve, (info) => onReject(nodeError(info)));
    }
    async function nativePromise(fn, args) {
        try {
            return await fn(...args);
        } catch (info) {
            throw nodeError(info);
        }
    }

    return { nodeError, nativeCall, nativePromise };
}

export const { nativeCall, nativePromise, nodeError } = socketOperations();
export function invalidArgument(message, code) {
    return Object.assign(new TypeError(message), { code });
}
export class SocketHandle {
    constructor(id, info) {
        this.id = id;
        this.info = info;
        this.closed = false;
    }
    close(callback) {
        if (!this.closed) {
            native._destroy(this.id);
            this.closed = true;
        }
        if (callback) native._queueClose(callback);
    }
    get writeQueueSize() {
        return this.closed ? 0 : native._writeQueueSize(this.id);
    }
    get fd() {
        return process.platform === "win32" ? -1 : native._descriptor(this.id);
    }
    getpeername(out) {
        const { remoteAddress: address, remoteFamily: family, remotePort: port } = this.info;
        Object.assign(out, { address, family, port });
    }
    setNoDelay(enable) {
        native._setNoDelay(this.id, enable);
    }
    setKeepAlive(enable, delay, interval, count) {
        native._setKeepAlive(this.id, enable, delay * 1000, interval, count);
    }
    peerEnded() {
        return !this.closed && native._peerEnded?.(this.id);
    }
    hasPendingRead() {
        return native._hasPendingRead(this.id);
    }
}
