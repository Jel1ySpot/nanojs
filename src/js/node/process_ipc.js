import { registerChannel, deliverMessage, encodeMessage, decodeMessage } from "./ipc.js";
import native from "njs:native/child_process";
(function bootstrapProcessIpc() {
    "use strict";

    if (!native || typeof native.ipcChildAvailable !== "function") return;
    if (!native.ipcChildAvailable()) return;

    const process = globalThis.process;
    if (!process) {
        throw new Error("nanojs:process IPC requires globalThis.process");
    }

    // The environment snapshot predates native consumption of the descriptor.
    delete process.env.NANOJS_IPC_FD;

    const advanced = process.env.NANOJS_IPC_SERIALIZATION === "advanced";
    delete process.env.NANOJS_IPC_SERIALIZATION;
    delete process.env.NANOJS_IPC_PIPES;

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

    let closed = false;
    let disconnecting = false;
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
        if (sending) return;
        if (sendQueue.length === 0) {
            if (disconnecting && !closed) {
                native.ipcChildClose();
                markDisconnected(null);
            }
            return;
        }
        if (closed) {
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
            native.ipcChildWrite(item.text, item.handle?.id).then(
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

    registerChannel(
        process,
        (item) => {
            sendQueue.push(item);
            pumpSend();
        },
        advanced
    );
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

    // An idle fork child can exit once its last IPC listener is removed.
    // Cluster workers install their own message and disconnect listeners.
    channel.unref();
    process.on("newListener", (name) => {
        if (name === "message" || name === "disconnect") channel.ref();
    });
    process.on("removeListener", (name) => {
        if (
            (name === "message" || name === "disconnect") &&
            !process.listenerCount("message") &&
            !process.listenerCount("disconnect")
        )
            channel.unref();
    });

    process.send = function send(message, sendHandle, options, callback) {
        if (typeof sendHandle === "function") {
            callback = sendHandle;
            sendHandle = undefined;
            options = undefined;
        } else if (typeof options === "function") {
            callback = options;
            options = undefined;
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
        try {
            sendQueue.push(
                encodeMessage(
                    process,
                    message,
                    sendHandle,
                    options,
                    typeof callback === "function" ? callback : null
                )
            );
        } catch (error) {
            if (typeof callback === "function") {
                report(error, callback);
                return false;
            }
            throw error;
        }
        pumpSend();
        return true;
    };

    process.disconnect = function disconnect() {
        if (closed || disconnecting) return;
        // Reject new sends immediately, but preserve all queued frames.
        process.connected = false;
        disconnecting = true;
        pumpSend();
    };

    function pump() {
        if (closed) return;
        native.ipcChildRead().then(
            (text) => {
                if (closed) return;
                if (text === null) {
                    markDisconnected(null);
                    return;
                }
                let message;
                try {
                    message = decodeMessage(process, text);
                } catch (error) {
                    markDisconnected(
                        ipcError(
                            "ERR_CHILD_IPC_INVALID_MESSAGE",
                            "IPC peer sent an invalid message",
                            error
                        )
                    );
                    return;
                }
                deliverMessage(process, message);
                pump();
            },
            (raw) => {
                markDisconnected(toError(raw, "IPC read failed"));
            }
        );
    }

    pump();
})();
