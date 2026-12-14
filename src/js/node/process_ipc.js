(function bootstrapProcessIpc() {
    "use strict";

    const njs = globalThis.njs;
    const native = njs && njs.childProcess;
    if (!native || typeof native.ipcChildAvailable !== "function") return;
    if (!native.ipcChildAvailable()) return;

    const process = globalThis.process;
    if (!process) {
        throw new Error("nanojs:process IPC requires globalThis.process");
    }

    // Keep in sync with MAX_IPC_FRAME in src/native/node_child_process.rs.
    const MAX_IPC_MESSAGE = 4 * 1024 * 1024;

    function ipcError(code, message, cause) {
        const error = new Error(message);
        error.code = code;
        if (cause !== undefined) error.cause = cause;
        return error;
    }

    function toError(raw, fallback) {
        if (raw instanceof Error) return raw;
        const message =
            raw && typeof raw.message === "string" && raw.message.length > 0
                ? raw.message
                : fallback;
        const error = new Error(message);
        if (raw && typeof raw === "object") {
            if (raw.code !== undefined && raw.code !== null) error.code = raw.code;
            if (raw.errno !== undefined && raw.errno !== null) error.errno = raw.errno;
            if (raw.syscall !== undefined && raw.syscall !== null) error.syscall = raw.syscall;
        }
        return error;
    }

    function serializeMessage(message) {
        let text;
        try {
            text = JSON.stringify(message);
        } catch (error) {
            throw ipcError(
                "ERR_CHILD_IPC_MESSAGE_NOT_SERIALIZABLE",
                "IPC messages must be JSON-serializable: " + error.message,
                error
            );
        }
        if (typeof text !== "string") {
            throw ipcError(
                "ERR_CHILD_IPC_MESSAGE_NOT_SERIALIZABLE",
                "IPC messages must not be undefined, functions, or symbols"
            );
        }
        const size = Buffer.byteLength(text, "utf8");
        if (size > MAX_IPC_MESSAGE) {
            throw ipcError(
                "ERR_CHILD_IPC_MESSAGE_TOO_LARGE",
                "IPC message of " +
                    size +
                    " bytes exceeds the " +
                    MAX_IPC_MESSAGE +
                    " byte nanojs limit"
            );
        }
        return text;
    }

    let closed = false;
    const sendQueue = [];
    let sending = false;

    function report(error, callback) {
        if (typeof callback === "function") {
            queueMicrotask(() => callback(error));
            return;
        }
        process.emit("error", error);
    }

    function failQueuedSends(error) {
        const pending = sendQueue.splice(0);
        for (const item of pending) {
            if (item.callback) {
                queueMicrotask(() => item.callback(error));
            } else {
                queueMicrotask(() => process.emit("error", error));
            }
        }
    }

    function pumpSend() {
        if (sending || sendQueue.length === 0) return;
        if (closed || !process.connected) {
            failQueuedSends(ipcError("ERR_IPC_CHANNEL_CLOSED", "IPC channel is closed"));
            return;
        }
        const item = sendQueue.shift();
        sending = true;
        const complete = (error) => {
            sending = false;
            if (item.callback) {
                item.callback(error);
            } else if (error) {
                process.emit("error", error);
            }
            pumpSend();
        };
        try {
            native.ipcChildWrite(
                item.text,
                () => complete(null),
                (raw) => complete(toError(raw, "IPC write failed"))
            );
        } catch (error) {
            complete(error);
        }
    }

    function markDisconnected(error) {
        if (closed) return;
        closed = true;
        process.connected = false;
        failQueuedSends(error || ipcError("ERR_IPC_CHANNEL_CLOSED", "IPC channel is closed"));
        if (error) process.emit("error", error);
        process.emit("disconnect");
    }

    process.connected = true;

    const channel = {
        ref() {
            if (!closed) native.ipcChildSetRef(true);
            return this;
        },
        unref() {
            if (!closed) native.ipcChildSetRef(false);
            return this;
        },
        close() {
            process.disconnect();
        },
    };
    process.channel = channel;

    process.send = function send(message, sendHandle, options, callback) {
        if (typeof sendHandle === "function") {
            callback = sendHandle;
            sendHandle = undefined;
            options = undefined;
        } else if (typeof options === "function") {
            callback = options;
            options = undefined;
        }
        if (sendHandle !== undefined && sendHandle !== null && sendHandle !== false) {
            const error = ipcError(
                "ERR_NANOJS_UNSUPPORTED",
                "nanojs IPC supports JSON messages but not handle passing"
            );
            if (typeof callback === "function") {
                report(error, callback);
                return false;
            }
            throw error;
        }
        if (options !== undefined && options !== null && typeof options !== "object") {
            throw ipcError("ERR_INVALID_ARG_TYPE", 'The "options" argument must be an object');
        }
        if (closed || !process.connected) {
            const error = ipcError("ERR_IPC_CHANNEL_CLOSED", "IPC channel is closed");
            if (typeof callback === "function") {
                report(error, callback);
                return false;
            }
            return false;
        }
        let text;
        try {
            text = serializeMessage(message);
        } catch (error) {
            if (typeof callback === "function") {
                report(error, callback);
                return false;
            }
            throw error;
        }
        sendQueue.push({
            text,
            callback: typeof callback === "function" ? callback : null,
        });
        pumpSend();
        return true;
    };

    process.disconnect = function disconnect() {
        if (closed) return;
        closed = true;
        process.connected = false;
        failQueuedSends(ipcError("ERR_IPC_CHANNEL_CLOSED", "IPC channel is closed"));
        try {
            native.ipcChildClose();
        } catch (_) {
            // The channel may already be gone after a peer disconnect.
        }
        process.emit("disconnect");
    };

    function pump() {
        if (closed) return;
        native.ipcChildRead(
            (text) => {
                if (closed) return;
                if (text === null) {
                    markDisconnected(null);
                    return;
                }
                let message;
                try {
                    message = JSON.parse(text);
                } catch (error) {
                    markDisconnected(
                        ipcError(
                            "ERR_CHILD_IPC_INVALID_MESSAGE",
                            "IPC peer sent invalid JSON",
                            error
                        )
                    );
                    return;
                }
                process.emit("message", message);
                pump();
            },
            (raw) => {
                markDisconnected(toError(raw, "IPC read failed"));
            }
        );
    }

    pump();
})();
