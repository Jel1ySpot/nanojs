import { Buffer } from "../buffer.js";
import { codedError } from "../errors.js";
import { subscribed } from "../diagnostics.js";
import { runResource } from "../async_context.js";
import { IncomingMessage, normalizeIncomingHeaders } from "./incoming.js";
import { beginTiming } from "../../timing.js";
import { Parser } from "./parser.js";

export function openSocket(factory, options, done) {
    let called = false;
    const complete = (err, socket) => {
        if (called) return;
        called = true;
        done(err, socket);
    };
    let socket;
    try {
        socket = factory(options, complete);
    } catch (error) {
        if (called) throw error;
        complete(error);
        return;
    }
    if (socket) complete(null, socket);
}

export function bindRequest(req, socket) {
    if (socket._httpMessage?._completed) socket._httpMessage._detach();
    req.socket = socket;
    socket._httpMessage = req;
    let keep = false;
    const record = beginTiming("http");
    const error = (err) => {
        if (req.closed || req._handlingError) return;
        req._handlingError = err;

        if (!req.res || err.code !== "HPE_INVALID_EOF_STATE") req._emitError(err);
        if (req.res && !req.res.complete && err.code === "HPE_INVALID_EOF_STATE")
            req.res.destroy(codedError("ECONNRESET", "aborted"));
        else if (req.res && !req.res.complete)
            req.res.destroy(
                Object.defineProperty(codedError("ECONNRESET", "aborted"), "cause", {
                    value: err,
                    writable: true,
                    configurable: true,
                })
            );
        req._emitClose();
    };
    const end = () => {
        if (!req.res && !req.destroyed) error(codedError("ECONNRESET", "socket hang up"));
    };
    let socketClosed = false;
    const close = () => {
        socketClosed = true;
        if (req._destroyError) req._emitError(req._destroyError);
        if (req.res && !req.res.complete) req.res.destroy(codedError("ECONNRESET", "aborted"));
        if (!req.res) end();
        if (!req.res?.complete) req._emitClose();
    };
    const information = (info) => {
        if (info.statusCode === 100) req.emit("continue");
        req.emit("information", {
            statusCode: info.statusCode,
            statusMessage: info.statusMessage,
            httpVersion: info.httpVersion,
            httpVersionMajor: 1,
            httpVersionMinor: Number(info.httpVersion[2]),
            ...normalizeIncomingHeaders(info.headers, req.joinDuplicateHeaders),
        });
    };
    const headers = (info, parser) => {
        const incoming = new IncomingMessage(socket)._receive(
            info,
            req.joinDuplicateHeaders,
            req.maxHeadersCount
        );
        incoming.req = req;
        req.res = incoming;
        record?.("HttpClient", {
            req: {
                method: req.method,
                url: req.protocol + "//" + req.getHeader("host") + req.path,
                headers: req.getHeaders(),
            },
            res: {
                statusCode: incoming.statusCode,
                statusMessage: incoming.statusMessage,
                headers: incoming.headers,
            },
        });
        if (info.upgrade) {
            const rest = parser.detach();
            incoming.complete = true;
            incoming.upgrade = true;
            req.upgradeOrConnect = true;
            incoming.push(null);
            req._detach();
            socket.emit("agentRemove");
            const event = req.method === "CONNECT" ? "connect" : "upgrade";
            if (!req.emit(event, incoming, socket, rest)) socket.destroy();
            req._emitClose();
            return incoming;
        }
        req.shouldKeepAlive = keep = info.keepAlive && req.shouldKeepAlive;
        incoming.once("end", () => {
            req._completed = true;
            req._destroyed = true;
            socket.off("timeout", timeout);
            process.nextTick(() => {
                const reusable =
                    keep &&
                    !req.aborted &&
                    !socket.readableEnded &&
                    !socket.writableEnded &&
                    !socket.writableLength &&
                    req.writableFinished &&
                    !parser.buffer.length;
                // For non-persistent requests the agent removes the socket on
                // close. Keep request observers behind that cleanup.
                if (!keep && !socketClosed) socket.once("close", () => req._emitClose());
                req._releaseSlot(reusable);
                if (keep || socketClosed) req._emitClose();
            });
        });
        incoming.once("close", () => {
            if (!incoming.readableEnded) req._emitClose();
        });
        subscribed("http.client.response.finish")?.publish({ request: req, response: incoming });
        try {
            if (!runResource(req._asyncFrame, req.emit, req, ["response", incoming]))
                incoming.resume();
        } catch (err) {
            process.nextTick(() => {
                throw err;
            });
        }
        return incoming;
    };
    const complete = () => {
        req._cleanup();
        if (!keep && !socket.writableEnded) socket.end();
    };
    const timeout = () => {
        req.res?.emit("timeout");
    };
    req.timeoutCb = () => {
        socket.off("timeout", req.timeoutCb);
        req.emit("timeout");
    };
    const connected = () => {
        if (socket._httpMessage === req && req._timeoutMs != null)
            socket.setTimeout?.(req._timeoutMs);
    };
    socket.once("error", error);
    socket.once("close", close);
    if (req._timeoutMs || socket.timeout) socket.on("timeout", req.timeoutCb);
    if (socket.connecting) socket.once("connect", connected);
    else connected();
    req._detach = () => {
        if (socket._httpMessage !== req) return;
        socket.parser?.free?.();
        req.parser = null;
        socket._httpMessage = null;
        socket.off("timeout", req.timeoutCb);
        socket.off("timeout", timeout);
        if (!socket.destroyed) socket.off("error", error);
        socket.off("close", close);
        socket.off("connect", connected);
        socket.setTimeout?.(0);
    };
    process.nextTick(() => {
        if (req.destroyed || socket.destroyed) return;
        if (req.reusedSocket && (socket.readableLength || socket._handle?.hasPendingRead?.())) {
            socket.destroy();
            error(codedError("ECONNRESET", "socket hang up"));
            return;
        }
        if (req.reusedSocket && socket._writableState && socket._readableState) {
            socket._writableState.highWaterMark = socket._readableState.highWaterMark =
                req._highWaterMark;
        }
        const parser = Parser.acquire(
            socket,
            {
                headers: (info, p) => {
                    socket.on("timeout", timeout);
                    return headers(info, p);
                },
                information,
                complete,
                error,
                end,
            },
            req.method,
            req._options
        );
        req.parser = parser;
        req.emit("socket", socket);
        if (req.destroyed || socket.destroyed) return;
        socket.resume();
        req._ready = true;
        sendPending(req);
    });
}

export function sendPending(req) {
    if (!req._ready || !req._sent || req.destroyed || req._finishedWrite) return;
    const socket = req.socket;
    const parts = [];
    if (!req._headerWritten) {
        req._headerWritten = true;
        subscribed("http.client.request.start")?.publish({ request: req });
        parts.push(Buffer.from(req._header, "latin1"));
    }
    for (const chunk of req._chunks) {
        if (!chunk.length) continue;
        if (req.chunkedEncoding)
            parts.push(Buffer.from(chunk.length.toString(16) + "\r\n"), chunk, Buffer.from("\r\n"));
        else parts.push(chunk);
    }
    req._chunks.length = 0;
    req._length = 0;
    const last = req._ended;
    if (last) {
        req._finishedWrite = true;
        if (req.chunkedEncoding)
            parts.push(
                Buffer.from(
                    "0\r\n" +
                        req._trailers.map(([k, v]) => k + ": " + v + "\r\n").join("") +
                        "\r\n",
                    "latin1"
                )
            );
    }
    const callbacks = req._writeCallbacks.splice(0);
    const done = (err) => {
        for (const callback of callbacks) callback(err);
        if (err) {
            req._writeFailure = err;
            if (last) req._sendCallback?.(err);
            if (!req.destroyed && !socket.destroyed) req.destroy(err);
            return;
        }
        req._scheduleDrain();
        if (last) {
            req._emitFinish();
            req._sendCallback?.();
        }
    };
    if (!parts.length) {
        if (last || callbacks.length) process.nextTick(done);
        return;
    }
    socket.write(parts.length === 1 ? parts[0] : Buffer.concat(parts), done);
}
