import { Buffer } from "../buffer.js";
import { codedError } from "../errors.js";
import { TOKEN, checkInvalidHeaderChar } from "./headers.js";
import { normalizeIncomingHeaders } from "./incoming.js";
import runtime from "njs:native/runtime";

export const maxHeaderSize = runtime.maxHttpHeaderSize ?? 16384;
const empty = Buffer.alloc(0);
const chunkExtensionLimit = 16384;

function failure(code, reason, bytesParsed) {
    return Object.assign(codedError("HPE_" + code, "Parse Error: " + reason), {
        reason,
        bytesParsed,
    });
}
function fields(lines, loose, relaxed) {
    const pairs = [];
    for (const line of lines) {
        if (!line) continue;
        if (loose && /^[ \t]/.test(line) && pairs.length) {
            pairs.at(-1)[1] += line.trimEnd();
            continue;
        }
        const colon = line.indexOf(":");
        if (colon <= 0 || !TOKEN.test(line.slice(0, colon)))
            throw failure("INVALID_HEADER_TOKEN", "Invalid header token");
        const value = line.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, "");
        if (checkInvalidHeaderChar(value, relaxed || loose))
            throw failure("INVALID_HEADER_TOKEN", "Invalid header value char");
        pairs.push([line.slice(0, colon), value]);
    }
    return pairs;
}
function parseHead(text, method, loose, relaxed) {
    const lines = text.split("\r\n");
    const first = lines.shift();
    const info = {};
    if (method) {
        const m = /^HTTP\/(1\.[01]|0\.9) (\d{3})(?: (.*))?$/.exec(first);
        if (!m) throw failure("INVALID_CONSTANT", "Expected HTTP/, RTSP/ or ICE/");
        info.httpVersion = m[1];
        info.statusCode = Number(m[2]);
        info.statusMessage = m[3] ?? "";
    } else {
        const m = /^([A-Z-]+) ([^\x00-\x20\x7f]+) HTTP\/(1\.[01])$/.exec(first);
        if (!m)
            throw failure(
                "INVALID_METHOD",
                "Invalid method encountered",
                Math.max(0, first.search(/[^A-Z-]/))
            );
        info.method = m[1];
        info.url = m[2];
        info.httpVersion = m[3];
    }
    const pairs = fields(lines, loose, relaxed);
    info.headers = pairs;
    let length,
        transfer,
        connection = "",
        upgrade = false;
    for (const [name, value] of pairs) {
        switch (name.toLowerCase()) {
            case "content-length":
                if (length !== undefined || transfer !== undefined)
                    throw failure("UNEXPECTED_CONTENT_LENGTH", "Duplicate Content-Length");
                if (!/^\d+$/.test(value) || !Number.isSafeInteger(+value))
                    throw failure("INVALID_CONTENT_LENGTH", "Invalid character in Content-Length");
                length = +value;
                break;
            case "transfer-encoding":
                if (length !== undefined)
                    throw failure(
                        "INVALID_TRANSFER_ENCODING",
                        "Transfer-Encoding can't be present with Content-Length"
                    );
                transfer = transfer === undefined ? value : transfer + "," + value;
                break;
            case "connection":
                connection += "," + value;
                break;
            case "upgrade":
                upgrade = true;
                break;
        }
    }
    const tokens = connection
        .toLowerCase()
        .split(",")
        .map((v) => v.trim());
    info.keepAlive =
        !tokens.includes("close") && (info.httpVersion === "1.1" || tokens.includes("keep-alive"));
    info.upgrade = method
        ? method === "CONNECT" || info.statusCode === 101
        : info.method === "CONNECT" || (upgrade && tokens.includes("upgrade"));
    const codings = transfer
        ?.toLowerCase()
        .split(",")
        .map((v) => v.trim());
    const chunked = codings?.at(-1) === "chunked";
    if (codings && codings.slice(0, -1).includes("chunked") && !(loose && chunked))
        throw failure("INVALID_TRANSFER_ENCODING", "Invalid `Transfer-Encoding` header value");
    info.invalidTransfer = !method && codings !== undefined && !chunked;
    const noBody =
        method &&
        (method === "HEAD" ||
            info.statusCode < 200 ||
            info.statusCode === 204 ||
            info.statusCode === 304);
    info.chunked = !noBody && chunked;
    info.remaining = noBody ? 0 : (length ?? (method ? Infinity : 0));
    if (!info.chunked && info.remaining === Infinity) info.keepAlive = false;
    return info;
}

const idle = [];
export let maxIdle = 1000;
export function resizePool(limit) {
    maxIdle = limit;
    if (idle.length > limit) idle.length = limit;
}
export class Parser {
    static acquire(socket, owner, method, options) {
        const parser = idle.pop();
        if (!parser) return new Parser(socket, owner, method, options);
        parser.attach(socket, owner, method, options);
        return parser;
    }
    constructor(socket, owner, method, options) {
        this.attach(socket, owner, method, options);
    }
    attach(socket, owner, method, options) {
        this.paused = false;
        this.busy = false;
        this.socket = socket;
        this.owner = owner;
        this.method = method;
        this.limit = options.maxHeaderSize || maxHeaderSize;
        this.loose = options.httpValidation === "insecure";
        this.relaxed = options.httpValidation === "relaxed";
        this.state = "head";
        this.buffer = empty;
        this.incoming = null;
        if (!socket) return;
        this.data = (chunk) => this.feed(chunk);
        this.eof = () => this.end();
        socket.parser = this;
        socket.on("end", this.eof);
        socket.on("data", this.data);
    }
    close() {
        if (this.owner) this.detach();
        this.incoming = null;
        this.owner = null;
        this.socket = null;
    }
    free() {
        if (!this.owner) return;
        this.close();
        if (!this.busy && idle.length < maxIdle) idle.push(this);
    }
    detach() {
        if (this.socket) {
            this.socket.off("data", this.data);
            this.socket.off("end", this.eof);
            if (this.socket.parser === this) this.socket.parser = null;
        }
        this.state = "detached";
        const rest = this.buffer;
        this.buffer = empty;
        return rest;
    }
    feed(chunk) {
        if (this.state === "detached") return;
        if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
        if (chunk.length)
            this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
        if (this.busy) return;
        this.busy = true;
        try {
            while (
                this.state !== "detached" &&
                !this.socket?.destroyed &&
                this.step(chunk.length)
            ) {}
        } catch (error) {
            if (!error.code?.startsWith("HPE_")) throw error;
            error.bytesParsed ??= chunk.length;
            error.rawPacket = chunk;
            if (!this.method && error.code === "HPE_INVALID_METHOD" && !this.incoming) {
                this.buffer = empty;
                this.state = "head";
            } else this.detach();
            this.owner.error(error);
        } finally {
            this.busy = false;
        }
    }
    resume() {
        if (!this.paused || this.state === "handoff") return;
        this.paused = false;
        this.socket?.resume();
        this.feed(empty);
    }
    finish(trailers = []) {
        const msg = this.incoming;
        if (this.owner.body) {
            this.state = "head";
            this.incoming = null;
            this.owner.complete(msg, trailers);
            return true;
        }
        if (trailers.length) {
            const t = normalizeIncomingHeaders(trailers, msg.joinDuplicateHeaders);
            msg.trailers = t.headers;
            msg.rawTrailers = t.rawHeaders;
        }
        msg.complete = true;
        this.state = this.method ? "done" : "head";
        msg.once("end", () => {
            if (this.incoming === msg) this.incoming = null;
        });
        this.owner.complete(msg);
        if (!msg.destroyed) msg.push(null);
        return true;
    }
    step(packetLength) {
        const buf = this.buffer;
        if (this.paused || !buf.length || this.incoming?.req?.aborted) return false;
        if (this.state === "done") {
            if (buf[0] === 13 && buf[1] === 10) {
                this.buffer = buf.subarray(2);
                return true;
            }
            if (buf.toString("latin1", 0, 5) === "HTTP/") {
                this.socket.destroy();
                return false;
            }
            throw failure("INVALID_CONSTANT", "Expected HTTP/, RTSP/ or ICE/");
        }
        if (this.state === "head") {
            if (!this.method && buf[0] === 13 && buf[1] === 10) {
                this.buffer = buf.subarray(2);
                return true;
            }
            this.owner.start?.();
            const i = buf.indexOf("\r\n\r\n");
            if ((i < 0 ? buf.length : i) > this.limit)
                throw failure("HEADER_OVERFLOW", "Header overflow");
            const text = buf.toString("latin1", 0, i < 0 ? buf.length : i);
            if (/\r[^\n]/.test(text))
                throw failure("LF_EXPECTED", "Missing expected LF after header value");
            if (/(^|[^\r])\n/.test(text))
                throw failure("CR_EXPECTED", "Missing expected CR after header value");
            if (this.method && buf.length >= 5 && !text.startsWith("HTTP/"))
                throw failure("INVALID_CONSTANT", "Expected HTTP/, RTSP/ or ICE/");
            if (!this.method && /^[A-Z-]*[^A-Z -]/.test(text))
                throw failure(
                    "INVALID_METHOD",
                    "Invalid method encountered",
                    text.search(/[^A-Z-]/)
                );
            if (
                !this.method &&
                /^[A-Z-]+ [^\r\n]*\r\n/.test(text) &&
                !/^[A-Z-]+ [^ ]+ HTTP\/1\.[01]\r\n/.test(text)
            )
                throw failure("INVALID_METHOD", "Invalid method encountered", 1);
            if (i < 0) return false;
            let info;
            try {
                info = parseHead(text, this.method, this.loose, this.relaxed);
            } catch (error) {
                error.bytesParsed ??= i;
                throw error;
            }
            const rest = buf.subarray(i + 4);
            this.buffer = rest;
            if (this.method && info.statusCode < 200 && info.statusCode !== 101) {
                this.owner.information(info);
                return true;
            }
            this.state = info.chunked ? "size" : "body";
            this.remaining = info.remaining;
            this.incoming = this.owner.headers(info, this);
            // Node dispatches the headers before checking the final request coding.
            // Count only the bytes consumed from the current packet, excluding the body.
            if (info.invalidTransfer)
                throw failure(
                    "INVALID_TRANSFER_ENCODING",
                    "Request has invalid `Transfer-Encoding`",
                    Math.max(0, packetLength - rest.length)
                );
            if (this.state === "detached" || this.state === "handoff") return false;
            if (this.state === "body" && !this.remaining) return this.finish();
            return true;
        }
        if (this.state === "size") {
            const i = buf.indexOf("\r\n");
            if ((i < 0 ? buf.length : i) > chunkExtensionLimit)
                throw failure("CHUNK_EXTENSIONS_OVERFLOW", "Chunk extensions overflow");
            if (i < 0) return false;
            const line = buf.toString("latin1", 0, i);
            const match = /^([\da-f]+)(?:;[^\r\n]*)?$/i.exec(line);
            if (!match || !Number.isSafeInteger((this.remaining = parseInt(match[1], 16))))
                throw failure("INVALID_CHUNK_SIZE", "Invalid character in chunk size");
            this.buffer = buf.subarray(i + 2);
            this.state = this.remaining ? "chunk" : "trailers";
            return true;
        }
        if (this.state === "trailers") {
            const i = buf[0] === 13 && buf[1] === 10 ? 0 : buf.indexOf("\r\n\r\n");
            if ((i < 0 ? buf.length : i) > this.limit)
                throw failure("HEADER_OVERFLOW", "Header overflow");
            if (i < 0) return false;
            const trailers = fields(
                buf.toString("latin1", 0, i).split("\r\n"),
                this.loose,
                this.relaxed
            );
            this.buffer = buf.subarray(i ? i + 4 : 2);
            return this.finish(trailers);
        }
        if (this.state === "delimiter") {
            if (buf.length < 2) return false;
            if (buf[0] !== 13 || buf[1] !== 10)
                throw failure("LF_EXPECTED", "Invalid chunk delimiter");
            this.buffer = buf.subarray(2);
            this.state = "size";
            return true;
        }
        const n = Math.min(this.remaining, buf.length);
        this.buffer = buf.subarray(n);
        this.remaining -= n;
        const msg = this.incoming;
        if (this.owner.body) this.owner.body(buf.subarray(0, n));
        else if (!msg.destroyed && !msg._dumped && !msg.push(buf.subarray(0, n))) {
            this.paused = true;
            this.socket.pause();
        }
        if (!this.remaining) {
            if (this.state === "body") return this.finish();
            this.state = "delimiter";
        }
        return true;
    }
    end() {
        if (this.state === "body" && this.remaining === Infinity) this.finish();
        if (this.state === "done" || this.state === "detached" || this.state === "handoff") return;
        if (this.state !== "head" || this.buffer.length)
            this.owner.error(failure("INVALID_EOF_STATE", "Invalid EOF state"));
        else this.owner.end?.();
    }
}
