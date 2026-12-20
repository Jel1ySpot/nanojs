import { beginTiming } from "../../timing.js";
import { Parser } from "./parser.js";
import { IncomingMessage } from "./incoming.js";
import { uniqueHeaders } from "./outgoing_headers.js";
import { validateParserOptions, validateClientTimeout } from "./options.js";
import { subscribed } from "../diagnostics.js";
import { initResource, runResource, destroyResource } from "../async_context.js";
import { codedError, outOfRange } from "../errors.js";
import {
    validateObject,
    validateFunction,
    validateBoolean,
    validateInteger,
} from "../validators.js";
import EventEmitter from "../events.js";
import { getBuiltin } from "../../registry.js";

function dispatch(server, request, response) {
    const frame = initResource("HTTPINCOMINGMESSAGE", request);
    request.once("close", () => destroyResource(frame));
    runResource(
        frame,
        () => {
            subscribed("http.server.request.start")?.publish({
                request,
                response,
                socket: request.socket,
                server,
            });
            const expect = request.headers.expect;
            if (expect && request.httpVersion === "1.1") {
                if (/^100-continue$/i.test(expect)) {
                    if (server.emit("checkContinue", request, response)) return;
                    response.writeContinue();
                } else {
                    if (!server.emit("checkExpectation", request, response))
                        response.writeHead(417).end();
                    return;
                }
            }
            server.emit("request", request, response);
        },
        server,
        []
    );
}

export function accept(socket) {
    const server = this;
    const pending = [];
    let handoff, draining;
    let headerTimer,
        requestTimer,
        count = 0,
        started = false,
        ended = false;
    const clear = () => {
        clearTimeout(headerTimer);
        clearTimeout(requestTimer);
        started = false;
    };
    const error = (err) => {
        clear();
        if (server.emit("clientError", err, socket)) {
            if (!socket.parser && !socket.writableEnded) socket.once("end", () => socket.end());
            return;
        }
        if (socket.writableEnded) return;
        if (!socket.writable || socket._httpMessage?.headersSent || err.code === "ECONNRESET")
            return socket.destroy();
        const status =
            err.code === "HPE_HEADER_OVERFLOW"
                ? "431 Request Header Fields Too Large"
                : err.code === "HPE_CHUNK_EXTENSIONS_OVERFLOW"
                  ? "413 Payload Too Large"
                  : err.code === "ERR_HTTP_REQUEST_TIMEOUT"
                    ? "408 Request Timeout"
                    : "400 Bad Request";
        socket.end("HTTP/1.1 " + status + "\r\nConnection: close\r\n\r\n", () =>
            socket.destroy(err)
        );
    };
    const expired = () => error(codedError("ERR_HTTP_REQUEST_TIMEOUT", "Request timeout"));
    const start = () => {
        if (started) return;
        started = true;
        socket.setTimeout?.(socket._httpMessage?._timeoutMs ?? server.timeout);
        if (server.headersTimeout) headerTimer = setTimeout(expired, server.headersTimeout).unref();
        if (server.requestTimeout)
            requestTimer = setTimeout(expired, server.requestTimeout).unref();
    };
    const idle = () => {
        if (pending.length || started || socket.destroyed) return;
        if (ended || (server._closing && socket.listenerCount("data") === 1)) socket.end();
        else
            socket.setTimeout?.(
                server.keepAliveTimeout
                    ? server.keepAliveTimeout + server.keepAliveTimeoutBuffer
                    : 0
            );
    };
    const timeout = () => {
        const req = socket.parser?.incoming;
        const requestHandled = req && !req.complete && req.emit("timeout", socket);
        const responseHandled = socket._httpMessage?.emit("timeout", socket);
        if (!server.emit("timeout", socket) && !requestHandled && !responseHandled)
            socket.destroy();
    };
    const releaseParser = () => {
        const parser = socket.parser;
        if (!parser) return;
        parser.detach();
        parser.free();
    };
    const close = () => {
        clear();
        server._httpSockets.delete(socket);
        releaseParser();
        if (draining && !draining.complete && !draining.destroyed)
            draining.destroy(codedError("ECONNRESET", "aborted"));
        for (const { request, response } of pending) {
            response._emitClose();
            if (!request.readableEnded) request.destroy(codedError("ECONNRESET", "aborted"));
        }
    };
    const handle = (request, response, drop) => {
        const record = beginTiming("http");
        response.once("finish", () => {
            record?.("HttpRequest", {
                req: { method: request.method, url: request.url, headers: request.headers },
                res: {
                    statusCode: response.statusCode,
                    statusMessage: response.statusMessage,
                    headers: response.getHeaders(),
                },
            });
            subscribed("http.server.response.finish")?.publish({
                request,
                response,
                socket,
                server,
            });
            if (!request.readableEnded && !request.destroyed && !request.readableFlowing)
                request._dump();
            response.detachSocket(socket);
            pending.shift();
            if (socket._httpQueuedBytes && pending.length) {
                socket._httpQueuedBytes = Math.max(
                    0,
                    socket._httpQueuedBytes - pending[0].response.outputSize
                );
                if (!handoff && socket._httpQueuedBytes < socket.writableHighWaterMark)
                    process.nextTick(() => socket.parser?.resume());
            }
            process.nextTick(() => response._emitClose());
            if (socket.destroyed || socket.writableEnded) return;
            if (
                !response.shouldKeepAlive ||
                /\bclose\b/i.test(response.getHeader("connection") || "")
            ) {
                // Only the parser knows which pipelined body is still in
                // progress. Finish that body, then discard all further bytes.
                const parser = socket.parser;
                clear();
                if (!handoff && parser?.incoming && !parser.incoming.complete) {
                    draining = parser.incoming;
                    draining._dump();
                    process.nextTick(() => socket.parser?.resume());
                } else {
                    releaseParser();
                }
                handoff = undefined;
                socket.resume();
                socket.end(() => {
                    if (socket.destroyed) return;
                    if (server._closing) socket.destroy();
                    else
                        socket.setTimeout?.(server.keepAliveTimeout || 5000, () =>
                            socket.destroy()
                        );
                });
            } else if (pending.length && !socket.writableEnded && !socket.destroyed)
                pending[0].response.assignSocket(socket);
            else if (handoff) handoff();
            else idle();
        });
        pending.push({ request, response });
        if (pending.length === 1) response.assignSocket(socket);
        else response._queuedConnection = socket;
        if (drop) {
            server.emit("dropRequest", request, socket);
            response.writeHead(503).end();
            return;
        }
        if (
            server.requireHostHeader &&
            request.httpVersion === "1.1" &&
            request.headers.host === undefined
        ) {
            response.writeHead(400, { Connection: "close" }).end();
            return;
        }
        dispatch(server, request, response);
    };
    const headers = (info, parser) => {
        if (socket.writableEnded) {
            releaseParser();
            socket.resume();
            return null;
        }
        clearTimeout(headerTimer);
        if (server.maxHeadersCount > 0 && info.headers.length > server.maxHeadersCount)
            throw codedError("HPE_HEADER_OVERFLOW", "Parse Error: Header overflow");
        const request = new server._IncomingMessage(socket)._receive(
            info,
            server.joinDuplicateHeaders,
            server.maxHeadersCount
        );
        if (
            !info.invalidTransfer &&
            info.upgrade &&
            (info.method === "CONNECT" || server.shouldUpgradeCallback(request))
        ) {
            const upgrade = () => {
                const deferred = parser.state === "handoff";
                const head = parser.detach();
                clear();
                server._httpSockets.delete(socket);
                if (socket._serverClose) {
                    socket.off("close", socket._serverClose);
                    socket._serverClose = null;
                    server._connections.delete(socket);
                }
                socket.off("error", error);
                socket.off("timeout", timeout);
                socket.off("close", close);
                socket.setTimeout?.(0);
                if (deferred) socket.resume();
                request.upgrade = true;
                request.complete = true;
                if (
                    !server.emit(
                        info.method === "CONNECT" ? "connect" : "upgrade",
                        request,
                        socket,
                        head
                    )
                )
                    socket.destroy();
            };
            // Queued responses cannot drain behind an unfinished head.
            // The upgrade handler may itself be responsible for ending it.
            if (pending.length && !(socket._httpQueuedBytes && !pending[0].response.finished)) {
                parser.state = "handoff";
                parser.paused = true;
                socket.pause();
                handoff = () => {
                    handoff = undefined;
                    upgrade();
                };
            } else upgrade();
            return request;
        }
        if (
            server.optimizeEmptyRequests &&
            !("content-length" in request.headers) &&
            !("transfer-encoding" in request.headers)
        ) {
            request._dumped = true;
            request.complete = true;
            request._readableState.ended = true;
            request._readableState.endEmitted = true;
            request.destroy();
        }
        const response = new server._ServerResponse(request, {
            httpValidation: server.httpValidation,
            rejectNonStandardBodyWrites: server.rejectNonStandardBodyWrites,
        });
        response._unique = server._unique;
        response._keepAliveTimeout = server.keepAliveTimeout;
        response.shouldKeepAlive = info.keepAlive;
        count++;
        response._maxRequests = server.maxRequestsPerSocket;
        response._last = server.maxRequestsPerSocket > 0 && count >= server.maxRequestsPerSocket;
        handle(
            request,
            response,
            server.maxRequestsPerSocket > 0 && count > server.maxRequestsPerSocket
        );
        if (!response.socket && response.outputSize) {
            socket._httpQueuedBytes = (socket._httpQueuedBytes ?? 0) + response.outputSize;
            if (
                socket._httpQueuedBytes >= socket.writableHighWaterMark &&
                (pending[0].response.finished ||
                    socket._httpQueuedBytes >= socket.writableHighWaterMark * 2)
            ) {
                parser.paused = true;
                socket.pause();
            }
        }
        return request;
    };
    const complete = () => {
        clear();
        if (socket.writableEnded || draining) {
            draining = undefined;
            releaseParser();
            socket.resume();
            return;
        }
        idle();
    };
    const end = () => {
        ended = true;
        if (!pending.length) socket.end();
        else if (!server.httpAllowHalfOpen && !pending[0].response.finished) socket.destroy();
    };
    server._httpSockets.add(socket);
    socket.server = server;
    socket.on("error", error);
    socket.once("close", close);
    socket.on("timeout", timeout);
    start();
    Parser.acquire(socket, { start, headers, complete, error, end }, null, server);
}

export function serverClass(secure, ServerResponse) {
    const Base = getBuiltin(secure ? "tls" : "net").Server;
    return class Server extends Base {
        constructor(options, listener) {
            if (typeof options === "function") {
                listener = options;
                options = {};
            }
            options ??= {};
            validateObject(options, "options");
            const validation = validateParserOptions(options);
            const setup = { ...options, allowHalfOpen: true, noDelay: options.noDelay ?? true };
            if (secure && !setup.ALPNProtocols && !setup.ALPNCallback)
                setup.ALPNProtocols = ["http/1.1"];
            super(setup);
            if (secure)
                this.on("tlsClientError", (err, socket) => {
                    if (!this.emit("clientError", err, socket)) socket.destroy();
                });
            if (secure) {
                getBuiltin("tls").convertALPNProtocols(setup.ALPNProtocols, this);
                this.ALPNCallback = setup.ALPNCallback;
            }
            for (const key of ["requireHostHeader", "rejectNonStandardBodyWrites"])
                if (options[key] !== undefined) validateBoolean(options[key], "options." + key);
            this.optimizeEmptyRequests = !!options.optimizeEmptyRequests;
            this._httpSockets = new Set();
            this._IncomingMessage = options.IncomingMessage ?? IncomingMessage;
            this._ServerResponse = options.ServerResponse ?? ServerResponse;
            this._unique = uniqueHeaders(options.uniqueHeaders);
            this.requireHostHeader = options.requireHostHeader ?? true;
            this.rejectNonStandardBodyWrites = !!options.rejectNonStandardBodyWrites;
            this.joinDuplicateHeaders = options.joinDuplicateHeaders;
            this.httpValidation = validation;
            this.insecureHTTPParser = options.insecureHTTPParser;
            this.maxHeaderSize = options.maxHeaderSize;
            this.shouldUpgradeCallback =
                options.shouldUpgradeCallback ?? (() => this.listenerCount("upgrade") > 0);
            validateFunction(this.shouldUpgradeCallback, "options.shouldUpgradeCallback");
            this.maxHeadersCount = null;
            this.maxRequestsPerSocket = 0;
            this.timeout = 0;
            this.requestTimeout = options.requestTimeout ?? 300000;
            this.headersTimeout = options.headersTimeout ?? Math.min(60000, this.requestTimeout);
            this.keepAliveTimeout = options.keepAliveTimeout ?? 5000;
            this.keepAliveTimeoutBuffer = options.keepAliveTimeoutBuffer ?? 1000;
            this.connectionsCheckingInterval = options.connectionsCheckingInterval ?? 30000;
            for (const key of [
                "requestTimeout",
                "headersTimeout",
                "keepAliveTimeout",
                "keepAliveTimeoutBuffer",
                "connectionsCheckingInterval",
            ])
                validateInteger(this[key], key, 0);
            if (this.requestTimeout && this.headersTimeout > this.requestTimeout)
                throw outOfRange("headersTimeout", "<= requestTimeout", this.headersTimeout);
            this.on(secure ? "secureConnection" : "connection", accept);
            if (listener) this.on("request", listener);
        }
        [EventEmitter.captureRejectionSymbol](err, event, req, res) {
            if (event !== "request")
                return super[EventEmitter.captureRejectionSymbol](err, event, req, res);
            if (res.headersSent) return res.destroy(err);
            for (const name of res.getHeaderNames()) res.removeHeader(name);
            res.writeHead(500).end("Internal Server Error");
        }
        close(callback) {
            this.closeIdleConnections();
            return super.close(callback);
        }
        closeAllConnections() {
            for (const s of this._httpSockets) s.destroy();
        }
        closeIdleConnections() {
            for (const s of this._httpSockets)
                if (s.writableEnded && s.writableFinished) s.destroy();
                else if (
                    s.parser &&
                    s.bytesRead > 0 &&
                    !s._httpMessage &&
                    !s.writableEnded &&
                    !s.parser.buffer.length &&
                    (!s.parser.incoming || s.parser.incoming.complete)
                )
                    s.destroy();
        }
        setTimeout(value, fn) {
            this.timeout = validateClientTimeout(value);
            if (fn) this.on("timeout", fn);
            return this;
        }
    };
}
