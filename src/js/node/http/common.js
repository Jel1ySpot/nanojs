import runtime from "njs:native/runtime";
import { Buffer } from "../buffer.js";
import { codedError } from "../errors.js";
import { initResource, runResource, destroyResource } from "../async_context.js";
import { TOKEN, checkInvalidHeaderChar } from "./headers.js";
import { methodCodes } from "./constants.js";
import { IncomingMessage, normalizeIncomingHeaders } from "./incoming.js";
import { Parser, maxIdle, resizePool } from "./parser.js";

const kIncomingMessage = Symbol("IncomingMessage");
const kSkipPendingData = Symbol("SkipPendingData");
const methods = methodCodes.slice();
let warned = false;
function isLenient() {
    if (runtime.insecureHTTPParser && !warned) {
        warned = true;
        process.emitWarning("Using insecure HTTP parsing");
    }
    return !!runtime.insecureHTTPParser;
}
function calculateLenientFlags(validation, insecure) {
    if (validation === "strict") return HTTPParser.kLenientNone;
    if (validation === "relaxed") return HTTPParser.kLenientHeaderValueRelaxed;
    if (validation === "insecure") return HTTPParser.kLenientAll;
    return (insecure ?? isLenient()) ? HTTPParser.kLenientAll : HTTPParser.kLenientNone;
}
function prepareError(error, parser, packet) {
    error.rawPacket = packet || parser.getCurrentBuffer();
    if (typeof error.reason === "string") error.message = "Parse Error: " + error.reason;
}

class HTTPParser {
    static REQUEST = 1;
    static RESPONSE = 2;
    static kOnMessageBegin = 0;
    static kOnHeaders = 1;
    static kOnHeadersComplete = 2;
    static kOnBody = 3;
    static kOnMessageComplete = 4;
    static kOnExecute = 5;
    static kOnTimeout = 6;
    static HPE_PAUSED = 21;
    static kLenientNone = 0;
    static kLenientHeaders = 1;
    static kLenientChunkedLength = 2;
    static kLenientKeepAlive = 4;
    static kLenientTransferEncoding = 8;
    static kLenientVersion = 16;
    static kLenientDataAfterClose = 32;
    static kLenientOptionalLFAfterCR = 64;
    static kLenientOptionalCRLFAfterChunk = 128;
    static kLenientOptionalCRBeforeLF = 256;
    static kLenientSpacesAfterChunkSize = 512;
    static kLenientHeaderValueRelaxed = 1024;
    static kLenientAll = 1023;

    #parser;
    #frame;
    #error;
    #packet;
    #stream;
    #data;
    #end;
    #timeout;
    #begun = false;
    initialize(type, resource, maxHeaderSize, flags = 0) {
        if (type !== HTTPParser.REQUEST && type !== HTTPParser.RESPONSE)
            throw codedError("ERR_INVALID_ARG_VALUE", "Invalid HTTP parser type", TypeError);
        this.free();
        const response = type === HTTPParser.RESPONSE;
        this.#frame = initResource(
            response ? "HTTPCLIENTREQUEST" : "HTTPINCOMINGMESSAGE",
            resource
        );
        this.#parser = Parser.acquire(null, this, response ? "GET" : null, {
            maxHeaderSize,
            insecureHTTPParser: !!(flags & HTTPParser.kLenientHeaders),
            httpValidation:
                flags & HTTPParser.kLenientHeaders
                    ? "insecure"
                    : flags & HTTPParser.kLenientHeaderValueRelaxed
                      ? "relaxed"
                      : "strict",
        });
    }
    start() {
        if (this.#begun) return;
        this.#begun = true;
        this[HTTPParser.kOnMessageBegin]?.();
    }
    headers(info, parser) {
        const [major, minor] = info.httpVersion.split(".").map(Number);
        const method = info.method === undefined ? undefined : methodCodes.indexOf(info.method);
        if (method === -1) throw codedError("HPE_INVALID_METHOD", "Invalid method encountered");
        const skip = this[HTTPParser.kOnHeadersComplete]?.(
            major,
            minor,
            info.headers.flat(),
            method,
            info.url,
            info.statusCode,
            info.statusMessage,
            info.upgrade,
            info.keepAlive
        );
        if (skip === 2 || info.upgrade) {
            this.#packet = parser.detach();
            this.complete(this.incoming, []);
        } else if (skip) {
            parser.remaining = 0;
            parser.state = "body";
        }
        return this.incoming;
    }
    information(info) {
        this.headers(info, this.#parser);
        this.complete(this.incoming, []);
    }
    body(chunk) {
        this[HTTPParser.kOnBody]?.(chunk);
    }
    complete(message, trailers) {
        this.#begun = false;
        if (trailers.length) this[HTTPParser.kOnHeaders]?.(trailers.flat(), "");
        this[HTTPParser.kOnMessageComplete]?.();
    }
    error(error) {
        error.bytesParsed ??= 0;
        this.#error = error;
    }
    execute(chunk) {
        if (!this.#parser) throw codedError("ERR_INVALID_STATE", "HTTP parser is not initialized");
        this.#packet = chunk;
        this.#error = undefined;
        runResource(this.#frame, this.#parser.feed, this.#parser, [chunk]);
        if (this.#error) return this.#error;
        return this.#parser?.state === "detached"
            ? chunk.length - this.#packet.length
            : chunk.length;
    }
    finish() {
        if (this.#parser && !this.#error)
            runResource(this.#frame, this.#parser.end, this.#parser, []);
        return this.#error;
    }
    pause() {
        this.#parser.paused = true;
        this.#stream?.pause();
    }
    resume() {
        this.#stream?.resume();
        runResource(this.#frame, this.#parser.resume, this.#parser, []);
    }
    getCurrentBuffer() {
        return this.#packet ? Buffer.from(this.#packet) : Buffer.alloc(0);
    }
    consume(stream) {
        this.unconsume();
        this.#stream = stream;
        this._consumed = true;
        this.#data = (chunk) => {
            const result = this.execute(chunk);
            this[HTTPParser.kOnExecute]?.(result);
        };
        this.#end = () => {
            const error = this.finish();
            if (error) this[HTTPParser.kOnExecute]?.(error);
        };
        this.#timeout = () => this[HTTPParser.kOnTimeout]?.();
        stream.on("data", this.#data);
        stream.on("end", this.#end);
        stream.on("timeout", this.#timeout);
    }
    unconsume() {
        if (!this.#stream) return;
        this.#stream.off("data", this.#data);
        this.#stream.off("end", this.#end);
        this.#stream.off("timeout", this.#timeout);
        this.#stream = undefined;
        this._consumed = false;
    }
    remove() {
        this.unconsume();
        this.#parser?.detach();
    }
    free() {
        this.unconsume();
        this.#parser?.free();
        this.#parser = this.#packet = this.#error = undefined;
        this.#begun = false;
        const frame = this.#frame;
        this.#frame = undefined;
        destroyResource(frame);
    }
    close() {
        this.free();
        this.socket = this.incoming = this.outgoing = this.onIncoming = null;
    }
}

function onHeaders(headers, url) {
    const capacity = this.maxHeaderPairs - this._headers.length;
    this._headers.push(
        ...(this.maxHeaderPairs > 0 ? headers.slice(0, Math.max(0, capacity)) : headers)
    );
    this._url += url;
}
function onHeadersComplete(
    major,
    minor,
    headers,
    method,
    url,
    statusCode,
    statusMessage,
    upgrade,
    keep
) {
    const Ctor = this.socket?.server?.[kIncomingMessage] ?? IncomingMessage;
    const incoming = (this.incoming = new Ctor(this.socket));
    incoming.httpVersionMajor = major;
    incoming.httpVersionMinor = minor;
    incoming.httpVersion = `${major}.${minor}`;
    incoming.joinDuplicateHeaders =
        this.socket?.server?.joinDuplicateHeaders || this.joinDuplicateHeaders;
    incoming.url = url ?? this._url;
    incoming.upgrade = upgrade;
    headers ??= this._headers;
    this._headers = [];
    this._url = "";
    incoming._addHeaderLines(
        headers,
        this.maxHeaderPairs > 0 ? Math.min(headers.length, this.maxHeaderPairs) : headers.length
    );
    if (method !== undefined) incoming.method = methodCodes[method];
    else {
        incoming.statusCode = statusCode;
        incoming.statusMessage = statusMessage;
    }
    return this.onIncoming(incoming, keep);
}
function onBody(chunk) {
    const message = this.incoming;
    if (message && !message[kSkipPendingData] && !message._dumped && !message.push(chunk))
        this.socket?.pause();
}
function onComplete() {
    const message = this.incoming;
    if (!message || message[kSkipPendingData]) return;
    if (this._headers.length) {
        const pairs = [];
        for (let i = 0; i < this._headers.length; i += 2)
            pairs.push([this._headers[i], this._headers[i + 1]]);
        const trailers = normalizeIncomingHeaders(pairs, message.joinDuplicateHeaders);
        message.trailers = trailers.headers;
        message.rawTrailers = trailers.rawHeaders;
        this._headers = [];
    }
    message.complete = true;
    message.push(null);
    this.socket?.resume();
}
function reset(parser) {
    parser._headers = [];
    parser._url = "";
    parser.maxHeaderPairs = 2000;
    parser._consumed = parser.joinDuplicateHeaders = false;
    parser.socket = parser.incoming = parser.outgoing = parser.onIncoming = null;
    parser[HTTPParser.kOnHeaders] = onHeaders;
    parser[HTTPParser.kOnHeadersComplete] = onHeadersComplete;
    parser[HTTPParser.kOnBody] = onBody;
    parser[HTTPParser.kOnMessageComplete] = onComplete;
    parser[HTTPParser.kOnMessageBegin] =
        parser[HTTPParser.kOnExecute] =
        parser[HTTPParser.kOnTimeout] =
            null;
    return parser;
}
const parsers = {
    name: "parsers",
    ctor: () => reset(new HTTPParser()),
    get max() {
        return maxIdle;
    },
    set max(value) {
        resizePool(value);
    },
    list: [],
    alloc() {
        return this.list.pop() ?? this.ctor();
    },
    free(parser) {
        if (this.list.length >= this.max) return false;
        this.list.push(parser);
        return true;
    },
};
function freeParser(parser, request, socket) {
    if (parser) {
        parser.close();
        parsers.free(reset(parser));
    }
    if (request) request.parser = null;
    if (socket) socket.parser = null;
}
export default {
    _checkInvalidHeaderChar: checkInvalidHeaderChar,
    _checkIsHttpToken: (value) => TOKEN.test(value),
    chunkExpression: /(?:^|\W)chunked(?:$|\W)/i,
    continueExpression: /(?:^|\W)100-continue(?:$|\W)/i,
    CRLF: "\r\n",
    freeParser,
    methods,
    parsers,
    kIncomingMessage,
    HTTPParser,
    isLenient,
    calculateLenientFlags,
    prepareError,
    kSkipPendingData,
};
