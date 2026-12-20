import { send } from "./transport.js";
import { trackSession, finishSession, debug } from "./metrics.js";
import { admit } from "./memory.js";
import { constants, errorName, HTTP2_HEADER_METHOD } from "./constants.js";
import {
    kId,
    kClient,
    kScheme,
    kAuthority,
    kStreams,
    kClosed,
    kDestroyed,
    kConnecting,
    kConnected,
    kClosing,
    kDisposed,
    kPumping,
    kServer,
    kHeadersSeen,
    kHeadersSent,
    kEnded,
    kProtocolClosed,
    kWriteCallback,
    kResetSent,
    kRequestMethod,
    kResponseHeaders,
} from "./symbols.js";
import { headerMap, buildHeaderPairs, headersFromPairs, rawHeadersFromPairs } from "./headers.js";
import { toBuffer, resetTimeout, setIdleTimeout } from "./helpers.js";
import { ClientHttp2Stream, ServerHttp2Stream } from "./stream.js";
import { streamChannel, created, started } from "./diagnostics.js";
import { getDefaultSettings, getPackedSettings, getUnpackedSettings } from "../http2_settings.js";
import { initResource, runResource, destroyResource } from "../async_context.js";
import { outOfRange, abortError, codedError, invalidArgType } from "../errors.js";
import {
    validateAbortSignal,
    validateInteger,
    validateFunction,
    validateNumber,
    validateString,
    validateObject,
    validateBoolean,
} from "../validators.js";
import native from "njs:native/http2";
import EventEmitter from "../events.js";
import urlClasses from "../../url.js";
import { Buffer as BufferCtor } from "../buffer.js";
const URLClass = urlClasses.URL;
const nextTick = process.nextTick;

class Http2Session extends EventEmitter {
    constructor(id, client) {
        super();
        this[kId] = id;
        this[kClient] = Boolean(client);
        this[kStreams] = new Map();
        this._buffered = 0;
        this._headerMemory = 0;
        this._queued = 0;
        this._invalid = 0;
        trackSession(this);
        this[kScheme] = "http";
        this[kAuthority] = "";
        this[kClosed] = false;
        this[kDestroyed] = false;
        this[kConnecting] = false;
        this[kConnected] = false;
        this[kClosing] = false;
        this[kDisposed] = false;
        this[kPumping] = false;
        this.authority = "";
        this.type = this[kClient] ? 1 : 0;
        this.remoteSettings = getDefaultSettings();
        this.localSettings = getDefaultSettings();
        this._settingsQueue = [];
        this._pings = [];
        this._maxPings = 10;
        this.goawayCode = 0;
        this.goawayLastStreamID = 0;
    }

    [EventEmitter.captureRejectionSymbol](error, event, stream) {
        if (event === "stream") stream.destroy(error);
        else this.destroy(error);
    }
    get state() {
        return native._state(this[kId], 0);
    }
    get pendingSettingsAck() {
        return this._settingsQueue.length > 0;
    }
    get encrypted() {
        return this[kScheme] === "https";
    }
    get alpnProtocol() {
        return this.encrypted ? "h2" : "h2c";
    }
    get originSet() {
        return this._origins ? [...this._origins] : undefined;
    }

    setLocalWindowSize(size) {
        validateInteger(size, "windowSize", 0, 0x7fffffff);
        native._setLocalWindowSize(this[kId], size);
        this._schedule();
    }

    setNextStreamID(id) {
        validateNumber(id, "id");
        if (id <= 0 || id > 0xffffffff) throw outOfRange("id", "> 0 and <= 4294967295", id);
        native._setNextStreamID(this[kId], id);
    }

    settings(settings, callback) {
        if (this.destroyed)
            throw codedError("ERR_HTTP2_INVALID_SESSION", "The session has been destroyed");
        if (callback !== undefined) validateFunction(callback, "callback");
        if (this._settingsQueue.length >= this._maxSettings) {
            this.destroy(
                codedError(
                    "ERR_HTTP2_MAX_PENDING_SETTINGS_ACK",
                    "Maximum number of pending settings acknowledgements"
                ),
                2
            );
            return;
        }
        const data = getPackedSettings(settings);
        native._settings(this[kId], data);
        this._schedule();
        const values = getUnpackedSettings(data);
        if (values.customSettings)
            this.localSettings.customSettings = {
                ...this.localSettings.customSettings,
                ...values.customSettings,
            };
        this._settingsQueue.push({ values, callback, start: Date.now() });
    }

    get closed() {
        return this[kClosing] || this[kClosed];
    }

    get destroyed() {
        return this[kDestroyed];
    }

    get connecting() {
        return this[kConnecting];
    }

    get connected() {
        return this[kConnected];
    }
    get socket() {
        return this._socket;
    }
    _consume(id, size) {
        if (!this.destroyed) {
            native._consume(this[kId], id, size);
            this._schedule();
        }
    }
    _schedule() {
        if (this[kPumping] || this.destroyed || this.connecting || this._blocked || this._ending)
            return;
        this[kPumping] = true;
        nextTick(() => {
            this[kPumping] = false;
            this._exchange();
        });
    }
    _exchange(input) {
        if (this.destroyed || this._ending || this._transport.destroyed) return;
        // A Duplex can have received EOF before its 'end' event runs. Once
        // idle, don't start a GOAWAY write that has no reader to complete it.
        if (
            !input &&
            this[kClosing] &&
            !this[kStreams].size &&
            this._transport._readableState?.ended &&
            !this._transport.readableLength &&
            !this._transport.writableLength
        )
            return this.destroy();
        let result;
        try {
            // Dispatch incoming HEADERS and resets before WINDOW_UPDATE can
            // flush existing streams and block the transport on a large write.
            result = native._exchange(this[kId], input, !input && !this._blocked);
        } catch (err) {
            this.destroy(err);
            return;
        }
        if (result.output) {
            if (this._metrics) this._metrics.bytesWritten += result.output.length;
            this._blocked = !send(this._transport, result.output);
            if (this._queued) {
                this._writeProgress = (this._writeProgress ?? 0) + result.output.length;
                resetTimeout(this);
                for (const stream of this[kStreams].values())
                    if (stream[kWriteCallback]) resetTimeout(stream);
            }
        }
        if (input && this._metrics) this._metrics.bytesRead += input.byteLength;
        if (result.events)
            for (const event of result.events) {
                if (this.destroyed) return;
                if (this._transport.destroyed) {
                    // A JS-backed TLS read may already have processed a terminal frame.
                    const parent = this._transport._parent;
                    if (
                        parent &&
                        !parent._handle &&
                        result.events.some(
                            (item) =>
                                item.type === "error" ||
                                item.type === "termination" ||
                                (item.type === "goaway" && item.errorCode)
                        )
                    )
                        this._failure = codedError("ERR_HTTP2_ERROR", "Protocol error");
                    return;
                }
                const active = this[kStreams].get(event.streamId);
                runResource(active?._resource, this._dispatch, this, [event]);
            }
        if (this.destroyed || this._blocked || this._ending) return;
        if (input) {
            this._schedule();
            return;
        }
        if (
            this._peerEnded ||
            (result.closed && !this._goawaySent) ||
            (this[kClosing] && !this[kStreams].size && !this[kPumping])
        ) {
            this._ending = true;
            const socket = this._transport;
            socket.end(() => {
                // A local GOAWAY only closes the write half. On Winsock an
                // immediate destroy resets a peer still flushing SETTINGS.
                // The transport end listener completes the reciprocal close.
                if (
                    this._peerEnded ||
                    !socket._handle ||
                    (this[kClient] && process.platform !== "win32")
                )
                    socket.destroy();
            });
        }
    }
    _dispatch(event) {
        if (!event || typeof event.type !== "string") return;
        resetTimeout(this);
        const active = this[kStreams].get(event.streamId);
        if (active) resetTimeout(active);
        switch (event.type) {
            case "writeComplete": {
                if (!active) break;
                const callback = active[kWriteCallback];
                active[kWriteCallback] = null;
                if (callback) {
                    if (this._transport._handle) callback();
                    else setImmediate(callback);
                }
                break;
            }
            case "emptyData":
                if (++this._invalid > this._maxInvalid)
                    this.destroy(
                        codedError(
                            "ERR_HTTP2_TOO_MANY_INVALID_FRAMES",
                            "Too many invalid HTTP/2 frames"
                        )
                    );
                break;
            case "termination":
                if (!this._explicitGoaway)
                    this.destroy(codedError("ERR_HTTP2_ERROR", "Protocol error"));
                break;
            case "frameError":
                (active ?? this).emit("frameError", event.frameType, event.code, event.streamId);
                break;
            case "ready":
                if (active) {
                    if (active.pending) {
                        active.pending = false;
                        if (!active.destroyed) started(active, false, active.sentHeaders);
                    }
                    active.emit("ready");
                }
                break;
            case "origin":
                if (this._origins) {
                    for (const origin of event.origins) this._origins.add(origin);
                    if (this._origins.size > this._maxOrigins) {
                        this.destroy(codedError("ERR_HTTP2_TOO_MANY_ORIGINS", "Too many origins"));
                        break;
                    }
                    this.emit("origin", event.origins);
                }
                break;
            case "altsvc":
                this.emit("altsvc", event.alt, event.origin, event.streamId);
                break;
            case "settings": {
                const item = event.ack ? this._settingsQueue.shift() : null;
                const key = event.ack ? "localSettings" : "remoteSettings";
                const values = item?.values ?? getUnpackedSettings(event.data);
                if (values.customSettings) {
                    const custom = { ...this[key].customSettings };
                    for (const [id, value] of Object.entries(values.customSettings)) {
                        if (event.ack || this._remoteCustom?.includes(Number(id)))
                            custom[id] = value;
                    }
                    if (Object.keys(custom).length) values.customSettings = custom;
                    else delete values.customSettings;
                }
                this[key] = Object.assign(Object.create(null), this[key], values);
                item?.callback?.(null, this[key], Date.now() - item.start);
                this.emit(key, this[key]);
                break;
            }
            case "ping": {
                const data = BufferCtor.from(
                    event.data.buffer,
                    event.data.byteOffset,
                    event.data.byteLength
                );
                if (!event.ack) this.emit("ping", data);
                else {
                    const index = this._pings.findIndex((item) => item.data.equals(data));
                    if (index !== -1) {
                        const [item] = this._pings.splice(index, 1);
                        const duration = Date.now() - item.start;
                        if (this._metrics) this._metrics.pingRTT = duration;
                        item.callback(null, duration, data);
                    } else this.destroy(codedError("ERR_HTTP2_ERROR", "Protocol error"));
                }
                break;
            }
            case "headers":
                this._onHeaders(event);
                break;
            case "data": {
                if (this._invalid) this._invalid--;
                if (this._logName)
                    debug(this._logName + " handling data frame for stream " + event.streamId);
                this._consume(0, event.data.byteLength);
                const stream = this[kStreams].get(event.streamId);
                if (stream && !stream.destroyed && !stream[kEnded]) {
                    stream._receive(event.data);
                }
                break;
            }
            case "end": {
                const stream = this[kStreams].get(event.streamId);
                if (stream) this._endStream(stream);
                break;
            }
            case "streamClose": {
                const stream = this[kStreams].get(event.streamId);
                if (!stream) break;
                if (stream._logName)
                    debug(stream._logName + " closed with code " + event.errorCode);
                this._headerMemory -= stream._headerBytes ?? 0;
                this[kStreams].delete(event.streamId);
                if (this._closeWhenIdle && !this[kStreams].size) this.close();
                if (this[kClosing]) this._schedule();
                stream[kProtocolClosed] = true;
                if (!stream[kResetSent]) stream.rstCode = event.errorCode || 0;
                if (!event.errorCode && !stream._closePublished) {
                    stream._closePublished = true;
                    streamChannel(stream[kServer], "close")?.publish({ stream });
                }
                stream._abortUnfinished();
                if (event.errorCode) {
                    if (stream[kResetSent] || event.errorCode === constants.NGHTTP2_CANCEL)
                        this._endStream(stream);
                    const error = codedError(
                        "ERR_HTTP2_STREAM_ERROR",
                        "Stream closed with error code NGHTTP2_" + errorName(event.errorCode)
                    );
                    error.errno = event.errorCode;
                    // A DATA chunk from this batch may still be queued behind
                    // the job queue. Destroy after those jobs run so data is
                    // observed before the stream error and close.
                    nextTick(() => {
                        if (
                            !stream.destroyed &&
                            (!this.destroyed || this._failure?.code === "ERR_HTTP2_ERROR")
                        )
                            stream.destroy(
                                event.errorCode === constants.NGHTTP2_CANCEL ? undefined : error
                            );
                    });
                } else {
                    const finish = () => {
                        if (!stream.destroyed) stream.destroy();
                    };
                    if (!stream[kEnded]) this._endStream(stream);
                    if (
                        !stream.readableEnded &&
                        (stream.readableLength ||
                            stream.readableFlowing ||
                            stream.listenerCount("end"))
                    ) {
                        // destroy() drops the readable buffer. Wait until the
                        // buffered DATA has flowed and "end" has been emitted.
                        if (stream.readableLength) {
                            (this._unread ??= new Set()).add(stream);
                            stream.once("close", () => this._unread.delete(stream));
                        }
                        stream.once("end", finish);
                        if (!stream.readableLength) stream.read(0);
                    } else {
                        if (!stream[kServer] && !stream.readableEnded) setImmediate(finish);
                        else nextTick(finish);
                    }
                }
                break;
            }
            case "goaway": {
                this.goawayCode = event.errorCode;
                this.goawayLastStreamID = event.lastStreamId;
                const debug = event.debugData ? BufferCtor.from(event.debugData) : undefined;
                this.emit(
                    "goaway",
                    event.errorCode,
                    event.lastStreamId,
                    debug?.length ? debug : undefined
                );
                if (event.errorCode) this.destroy(null, event.errorCode);
                else this.close();
                break;
            }
            case "error": {
                const error = codedError(
                    event.code || "ERR_HTTP2_SESSION_ERROR",
                    event.message || "HTTP/2 session error"
                );
                this.destroy(error);
                break;
            }
            default:
                break;
        }
    }

    _onHeaders(event) {
        const headers = headersFromPairs(event.headers);
        const rawHeaders = rawHeadersFromPairs(event.headers);
        let stream = this[kStreams].get(event.streamId);
        if (event.push && this[kClient]) {
            stream = new ClientHttp2Stream(this, event.streamId);
            stream._headerOnly = true;
            stream._pushed = true;

            created(stream, false, headers);
            stream.end();
            this[kStreams].set(event.streamId, stream);
            this.emit("stream", stream, headers, event.flags, rawHeaders);
            return;
        }
        if (!stream && !this[kClient]) {
            const size = admit(this, event.headers);
            if (!size) {
                native._closeStream(this[kId], event.streamId, constants.NGHTTP2_ENHANCE_YOUR_CALM);
                this._schedule();
                return;
            }
            stream = new ServerHttp2Stream(this, event.streamId);
            stream._headerBytes = size;
            stream.headers = headers;
            stream.rawHeaders = rawHeaders;
            stream[kRequestMethod] = headers[HTTP2_HEADER_METHOD];
            stream[kHeadersSeen] = true;
            this[kStreams].set(event.streamId, stream);
            if (this.listenerCount("streamError"))
                stream.on("error", (error) => this.emit("streamError", error, stream));
            stream.endAfterHeaders = event.endStream;
            created(stream, true, headers);
            this.emit("stream", stream, headers, event.flags, rawHeaders);
        } else if (!stream) return;
        else if (stream[kHeadersSeen]) {
            stream.emit("trailers", headers, event.flags, rawHeaders);
        } else if (headers[":status"] < 200) {
            if (headers[":status"] === 100) stream.emit("continue");
            stream.emit("headers", headers, event.flags, rawHeaders);
        } else {
            stream[kHeadersSeen] = true;
            stream.endAfterHeaders = event.endStream;
            stream.headers = headers;
            stream.rawHeaders = rawHeaders;
            if (stream._metrics)
                stream._metrics.timeToFirstHeader = performance.now() - stream._metrics.start;
            stream[kResponseHeaders] = headers;
            if (headers[":status"] === 421)
                this._origins?.delete(
                    stream.sentHeaders[":scheme"] + "://" + stream.sentHeaders[":authority"]
                );
            streamChannel(false, "finish")?.publish({ stream, headers, flags: event.flags });
            stream.emit(stream._pushed ? "push" : "response", headers, event.flags, rawHeaders);
        }
        if (event.endStream) this._endStream(stream);
    }

    _endStream(stream) {
        if (stream[kEnded]) return;
        stream[kEnded] = true;
        if (!stream.destroyed) {
            stream.push(null);
            if (
                !stream.readableLength &&
                (stream[kServer] || stream.readableFlowing || stream.listenerCount("end"))
            )
                stream.read(0);
        }
    }
    close(callback) {
        if (callback !== undefined) {
            validateFunction(callback, "callback");
            this.once("close", callback);
        }
        if (this.closed || this.destroyed) return;
        this[kClosing] = true;
        if (this.connecting) {
            for (const stream of this[kStreams].values()) {
                stream[kProtocolClosed] = true;
                if (!stream.destroyed)
                    stream.destroy(
                        codedError(
                            "ERR_HTTP2_GOAWAY_SESSION",
                            "New streams cannot be created after receiving a GOAWAY"
                        )
                    );
            }
            return this.destroy();
        }
        if (!this._goawaySent) this.goaway();
        this._schedule();
    }
    destroy(error, code) {
        if (this.destroyed) return;
        if (typeof error === "number") {
            code = error;
            error = null;
        }
        if (code && !error)
            error = codedError("ERR_HTTP2_SESSION_ERROR", "Session closed with error code " + code);
        this[kDestroyed] = true;
        this._destroyCode = code;
        this._failure = error;
        this._destroyStreams();
        const socket = this._transport;
        if (
            code &&
            !this.goawayCode &&
            !socket.destroyed &&
            !socket.writableEnded &&
            !this.connecting
        ) {
            native._goaway(this[kId], code, 0, undefined);
            const { output } = native._exchange(this[kId], undefined, true);
            if (output) socket.end(output, () => socket.destroy());
            else socket.destroy();
        } else if (!error && !this.connecting && socket.writable && !socket.writableLength) {
            // Finish an idle transport's write half so a Duplex peer can
            // acknowledge EOF. A blocked write must still be cancelled.
            socket.end(() => socket.destroy());
        } else socket.destroy();
        nextTick(() => this._finalizeClose());
    }
    goaway(code = 0, lastStreamID = 0, opaqueData) {
        if (this.destroyed)
            throw codedError("ERR_HTTP2_INVALID_SESSION", "The session has been destroyed");
        validateNumber(code, "code");
        validateNumber(lastStreamID, "lastStreamID");
        if (opaqueData !== undefined && !ArrayBuffer.isView(opaqueData))
            throw invalidArgType("opaqueData", ["Buffer", "TypedArray", "DataView"], opaqueData);
        native._goaway(
            this[kId],
            code,
            lastStreamID,
            opaqueData === undefined ? undefined : toBuffer(opaqueData)
        );
        this._explicitGoaway = code !== 0;
        this._goawaySent = true;
        this._schedule();
    }
    _transportError(error) {
        // Once a local GOAWAY has ended the last stream, the receive
        // side no longer consumes frames. A reset in place of the peer
        // FIN completes that close. This does not apply to active streams,
        // failed writes or a remote reset during normal operation.
        if (
            this._ending &&
            this[kClosing] &&
            this._goawaySent &&
            !this[kStreams].size &&
            !this._failure &&
            error.syscall === "read" &&
            error.code === "ECONNRESET"
        ) {
            this._peerEnded = true;
            this.destroy();
            return;
        }
        this.destroy(error);
    }
    _finalizeClose() {
        if (this[kDisposed]) return;
        this[kDisposed] = true;
        const transportClosedFirst = !this.destroyed;
        this[kClosed] = this[kClosing];
        this[kDestroyed] = true;
        this[kConnecting] = false;
        this[kConnected] = false;
        if (this._timer) clearTimeout(this._timer);
        finishSession(this);
        native._disposeSession(this[kId]);
        this._socket = undefined;
        for (const item of this._pings.splice(0))
            nextTick(() =>
                item.callback(codedError("ERR_HTTP2_PING_CANCEL", "HTTP2 ping cancelled"))
            );
        if (transportClosedFirst) this._destroyStreams();
        nextTick(() => {
            if (this._failure) this.emit("error", this._failure);
            this.emit("close");
        });
    }
    _destroyStreams() {
        // SETTINGS callbacks acknowledge a peer ACK. Pings have a separate
        // cancellation contract handled when the transport closes.
        this._settingsQueue.length = 0;
        const error = this._failure;
        if (error && this._unread) for (const stream of this._unread) stream.destroy(error);
        for (const stream of this[kStreams].values()) {
            stream[kProtocolClosed] = true;
            if (stream.destroyed) {
                stream.session = undefined;
                continue;
            }
            stream.rstCode = this._destroyCode ?? constants.NGHTTP2_CANCEL;
            stream._abortUnfinished();
            if (stream.pending) {
                const cancel = codedError(
                    "ERR_HTTP2_STREAM_CANCEL",
                    "The pending stream has been canceled" +
                        (error ? " (caused by: " + error.message + ")" : "")
                );
                if (error) cancel.cause = error;
                stream.destroy(cancel);
            } else {
                if (!error) {
                    this._endStream(stream);
                    if (!stream.writableEnded) stream.end();
                }
                stream.destroy(error);
            }
            stream.session = undefined;
        }
        this[kStreams].clear();
    }
    ref() {
        this._transport.ref?.();
        return this;
    }
    unref() {
        this._transport.unref?.();
        return this;
    }
    setTimeout(msecs, callback) {
        return setIdleTimeout(this, msecs, callback);
    }
    ping(payload, callback) {
        if (typeof payload === "function") {
            callback = payload;
            payload = undefined;
        }
        if (payload !== undefined && !ArrayBuffer.isView(payload))
            throw invalidArgType(
                "payload",
                "an instance of Buffer, TypedArray, or DataView",
                payload
            );
        if (payload !== undefined && payload.byteLength !== 8)
            throw codedError(
                "ERR_HTTP2_PING_LENGTH",
                "HTTP2 ping payload must be 8 bytes",
                RangeError
            );
        validateFunction(callback, "callback");
        const resource = initResource("HTTP2PING", { callback });
        const original = callback;
        callback = (...args) => {
            try {
                return runResource(resource, original, this, args);
            } finally {
                destroyResource(resource);
            }
        };
        if (this.destroyed || this._pings.length >= this._maxPings) {
            nextTick(() => callback(codedError("ERR_HTTP2_PING_CANCEL", "HTTP2 ping cancelled")));
            return false;
        }
        const data =
            payload === undefined
                ? BufferCtor.alloc(8)
                : BufferCtor.from(new Uint8Array(payload.buffer, payload.byteOffset, 8));
        if (payload === undefined) data.writeDoubleBE(Date.now());
        native._ping(this[kId], data);
        this._schedule();
        this._pings.push({ data, callback, start: Date.now() });
        return true;
    }
}
class ClientHttp2Session extends Http2Session {
    constructor(id, authority) {
        super(id, true);
        this[kAuthority] = authority;
        this.authority = authority;
    }
    request(headers, options) {
        if (!this[kClient]) {
            throw codedError(
                "ERR_HTTP2_INVALID_SESSION",
                "Client requests cannot be created on a server session"
            );
        }
        if (this.closed || this.destroyed) {
            const stream = new ClientHttp2Stream(this, undefined);
            stream[kProtocolClosed] = true;
            const err = this.destroyed
                ? codedError("ERR_HTTP2_INVALID_SESSION", "The session has been destroyed")
                : codedError(
                      "ERR_HTTP2_GOAWAY_SESSION",
                      "New streams cannot be created after receiving a GOAWAY"
                  );
            nextTick(() => stream.destroy(err));
            return stream;
        }
        const opts = options ?? {};
        validateObject(opts, "options");
        validateAbortSignal(opts.signal, "options.signal");
        for (const field of ["endStream", "exclusive", "silent"])
            if (opts[field] !== undefined) validateBoolean(opts[field], "options." + field);
        if (opts.parent !== undefined) validateNumber(opts.parent, "options.parent");
        const input = headerMap(headers);
        input[":method"] ??= "GET";
        if (input[":method"] === "CONNECT" && !input[":protocol"]) {
            if (!input[":authority"])
                throw codedError(
                    "ERR_HTTP2_CONNECT_AUTHORITY",
                    ":authority header is required for CONNECT requests"
                );
            for (const key of ["scheme", "path"])
                if (input[":" + key] !== undefined)
                    throw codedError(
                        "ERR_HTTP2_CONNECT_" + key.toUpperCase(),
                        "The :" + key + " header is forbidden for CONNECT requests"
                    );
        } else {
            if (input.host === undefined) input[":authority"] ??= this[kAuthority];
            input[":scheme"] ??= this[kScheme];
            input[":path"] ??= "/";
        }
        const pairs = buildHeaderPairs(input, [":method"], this._strictSingle);
        const end = opts.endStream ?? ["GET", "HEAD", "DELETE"].includes(input[":method"]);
        if (
            /[\x00-\x20\x7f]/.test(input[":path"] ?? "") ||
            (end && Number(input["content-length"]) > 0)
        ) {
            const stream = new ClientHttp2Stream(this);
            stream[kProtocolClosed] = true;
            stream.rstCode = constants.NGHTTP2_PROTOCOL_ERROR;
            nextTick(() =>
                stream.destroy(
                    codedError(
                        "ERR_HTTP2_STREAM_ERROR",
                        "Stream closed with error code NGHTTP2_PROTOCOL_ERROR"
                    )
                )
            );
            return stream;
        }
        let id;
        try {
            id = native._request(this[kId], pairs, !!end && !opts.waitForTrailers);
        } catch (error) {
            if (error.code !== "ERR_HTTP2_OUT_OF_STREAMS") throw error;
            const stream = new ClientHttp2Stream(this);
            stream[kProtocolClosed] = true;
            nextTick(() => stream.destroy(codedError(error.code, error.message)));
            return stream;
        }
        const stream = new ClientHttp2Stream(this, id);
        this[kStreams].set(id, stream);
        this._schedule();
        stream.sentHeaders = input;
        stream[kRequestMethod] = input[":method"];
        stream[kHeadersSent] = true;
        stream._waitForTrailers = !!opts.waitForTrailers;
        stream._headerOnly = !!end && !opts.waitForTrailers;
        stream.pending = this.connecting;
        if (stream.pending && !end) {
            stream.cork();
            stream.once("ready", () => stream.uncork());
        }
        created(stream, false, input);
        if (opts.signal) {
            const { signal } = opts;
            const abort = () => stream.destroy(abortError(signal.reason));
            if (signal.aborted) nextTick(abort);
            else {
                signal.addEventListener("abort", abort, { once: true });
                stream.once("close", () => signal.removeEventListener("abort", abort));
            }
        }
        if (end) stream.end();
        return stream;
    }
}
class ServerHttp2Session extends Http2Session {
    origin(...origins) {
        if (!origins.length) return;
        let size = 0;
        const values = origins.map((value) => {
            if (typeof value !== "string" && typeof value?.origin !== "string")
                throw invalidArgType("origin", "string or URL", value);
            const origin = new URLClass(value).origin;
            if (origin === "null")
                throw codedError(
                    "ERR_HTTP2_INVALID_ORIGIN",
                    "HTTP/2 ORIGIN frames require a valid origin",
                    TypeError
                );
            size += 2 + BufferCtor.byteLength(origin);
            return origin;
        });
        if (size > 16382)
            throw codedError(
                "ERR_HTTP2_ORIGIN_LENGTH",
                "HTTP/2 ORIGIN frames are limited to 16382 bytes",
                TypeError
            );
        native._origin(this[kId], values);
        this._schedule();
    }
    altsvc(alt, originOrStream) {
        validateString(alt, "alt");
        if (/[^\t\x20-\x7e\x80-\xff]/.test(alt))
            throw codedError("ERR_INVALID_CHAR", "Invalid character in alt", TypeError);
        let id = 0,
            origin = "";
        if (typeof originOrStream === "number") {
            if (
                !Number.isInteger(originOrStream) ||
                originOrStream <= 0 ||
                originOrStream > 0xffffffff
            )
                throw codedError(
                    "ERR_OUT_OF_RANGE",
                    'The value of "originOrStream" is out of range. It must be > 0 && < 4294967296. Received ' +
                        originOrStream,
                    RangeError
                );
            id = originOrStream;
            if (!this[kStreams].has(id)) return;
        } else {
            if (typeof originOrStream === "string") origin = new URLClass(originOrStream).origin;
            else if (typeof originOrStream?.origin === "string") origin = originOrStream.origin;
            else
                throw invalidArgType(
                    "originOrStream",
                    "a URL, string or stream ID",
                    originOrStream
                );
            if (!origin || origin === "null")
                throw codedError(
                    "ERR_HTTP2_ALTSVC_INVALID_ORIGIN",
                    "HTTP/2 ALTSVC frames require a valid origin",
                    TypeError
                );
        }
        if (BufferCtor.byteLength(origin) + BufferCtor.byteLength(alt) > 16382)
            throw codedError(
                "ERR_HTTP2_ALTSVC_LENGTH",
                "HTTP/2 ALTSVC frames are limited to 16382 bytes",
                TypeError
            );
        native._altsvc(this[kId], id, origin, alt);
        this._schedule();
    }

    constructor(id, server) {
        super(id, false);
        this.server = server;
        this[kAuthority] =
            server && typeof server.address === "function" && server.address()
                ? String(server.address().address) + ":" + String(server.address().port)
                : "";
        this.authority = this[kAuthority];
        this[kConnected] = true;
        this[kScheme] = server?._secure ? "https" : "http";
        this.on("stream", (stream, headers, flags, raw) => {
            if (!server) return;
            server.emit("stream", stream, headers, flags, raw);
            if (
                !server.listenerCount("connect") &&
                !server.listenerCount("request") &&
                !server.listenerCount("checkContinue") &&
                !server.listenerCount("checkExpectation")
            )
                return;
            const req = new server._Request(stream, headers);
            const res = new server._Response(stream);
            res.req = req;
            if (headers[":method"] === "CONNECT") {
                if (!server.emit("connect", req, res)) res.writeHead(405).end();
                return;
            }
            if (headers.expect === "100-continue") {
                if (server.emit("checkContinue", req, res)) return;
                res.writeContinue();
            } else if (headers.expect) {
                if (!server.emit("checkExpectation", req, res)) res.writeHead(417).end();
                return;
            }
            server.emit("request", req, res);
        });
    }
}

export { Http2Session, ClientHttp2Session, ServerHttp2Session };
