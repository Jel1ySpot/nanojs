import { eventAttributes } from "./node/http/event_attributes.js";
import { Blob } from "./blob.js";
import { MessageEvent } from "./messaging.js";
import web from "./web_platform.js";
import codec from "./codec.js";
import crypto from "njs:native/webcrypto";
import urls from "./url.js";
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const encode = (text) => codec.encodeString(text, "utf8");
const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
function concat(parts) {
    const out = new Uint8Array(parts.reduce((total, p) => total + p.length, 0));
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}
export { MessageEvent };
export class CloseEvent extends web.Event {
    constructor(type, init = {}) {
        super(type, init);
        this.code = Number(init.code ?? 0) & 65535;
        this.reason = String(init.reason ?? "");
        this.wasClean = !!init.wasClean;
    }
}
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE = 64 * 1024 * 1024;
const validCode = (code) =>
    (code >= 3000 && code <= 4999) ||
    (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code));
function decode(bytes) {
    return new web.TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
function frame(opcode, bytes, compressed = false) {
    const size = bytes.length;
    const offset = size < 126 ? 2 : size <= 65535 ? 4 : 10;
    const out = new Uint8Array(offset + 4 + size);
    out[0] = 128 | opcode | (compressed ? 64 : 0);
    out[1] = 128 | (offset === 2 ? size : offset === 4 ? 126 : 127);
    if (offset === 4) view(out).setUint16(2, size);
    if (offset === 10) view(out).setBigUint64(2, BigInt(size));
    const mask = crypto.randomBytes(4);
    out.set(mask, offset);
    for (let i = 0; i < size; i++) out[offset + 4 + i] = bytes[i] ^ mask[i % 4];
    return out;
}

export function createWebSocket(connect, compression) {
    class WebSocket extends web.EventTarget {
        #limit = MAX_MESSAGE;
        #compressed = false;
        #extension = "";
        #inflate;
        #socket;
        #request;
        #input = new Uint8Array();
        #fragments = [];
        #length = 0;
        #opcode = 0;
        #state = 0;
        #protocol = "";
        #url;
        #origin;
        #buffered = 0;
        #code = 1006;
        #reason = "";
        #pending = Promise.resolve();
        constructor(input, protocols = []) {
            super();
            const { URL } = urls;
            let options = {};
            if (protocols && typeof protocols === "object" && !(Symbol.iterator in protocols)) {
                options = protocols;
                protocols = options.protocols ?? [];
                this.#limit = options.maxPayload ?? MAX_MESSAGE;
                if (!Number.isSafeInteger(this.#limit) || this.#limit < 1)
                    throw new RangeError("Invalid maxPayload");
            }
            const url = new URL(input);
            if (url.protocol === "http:") url.protocol = "ws:";
            if (url.protocol === "https:") url.protocol = "wss:";
            const secure = url.protocol === "wss:";
            if (
                (!secure && url.protocol !== "ws:") ||
                url.href.includes("#") ||
                url.username ||
                url.password
            )
                throw new web.DOMException("Invalid WebSocket URL", "SyntaxError");
            const offered =
                typeof protocols === "string" ? [protocols] : Array.from(protocols, String);
            if (new Set(offered).size !== offered.length || offered.some((v) => !TOKEN.test(v)))
                throw new web.DOMException("Invalid WebSocket protocol", "SyntaxError");
            this.#url = url.href;
            this.#origin = url.origin;
            this.binaryType = "blob";
            const key = codec.bytesToBase64(crypto.randomBytes(16), false);
            const headers = Object.create(null);
            if (options.headers)
                for (const [key, raw] of options.headers[Symbol.iterator]
                    ? options.headers
                    : Object.entries(options.headers)) {
                    const name = String(key).toLowerCase(),
                        value = String(raw);
                    if (!TOKEN.test(name) || /[\r\n\0]/.test(value))
                        throw new TypeError("Invalid WebSocket header");
                    if (
                        !/^(?:connection|host|upgrade|content-length|transfer-encoding|sec-websocket-.*)$/i.test(
                            name
                        )
                    )
                        headers[name] = value;
                }
            const negotiate = compression && options.perMessageDeflate !== false;
            if (negotiate)
                headers["Sec-WebSocket-Extensions"] =
                    "permessage-deflate; client_no_context_takeover; server_no_context_takeover";
            Object.assign(headers, {
                Connection: "Upgrade",
                Upgrade: "websocket",
                "Sec-WebSocket-Key": key,
                "Sec-WebSocket-Version": "13",
            });
            if (offered.length) headers["Sec-WebSocket-Protocol"] = offered.join(", ");
            const fail = () => this.#fail();
            const receive = (data) => this.#receive(data);
            const finish = () => this.#finish();
            const upgrade = (res, socket, head) => {
                if (this.#state !== 0) {
                    socket.destroy();
                    return;
                }
                this.#socket = socket;
                const accept = codec.bytesToBase64(
                    crypto.digest("sha1", encode(key + GUID)),
                    false
                );
                const ext = res.headers["sec-websocket-extensions"];
                if (ext !== undefined) {
                    const [name, ...params] = ext
                        .toLowerCase()
                        .split(";")
                        .map((s) =>
                            s
                                .trim()
                                .replace(
                                    /^server_max_window_bits="([0-9]+)"$/,
                                    "server_max_window_bits=$1"
                                )
                        );
                    if (
                        !negotiate ||
                        name !== "permessage-deflate" ||
                        new Set(params.map((p) => p.split("=")[0])).size !== params.length ||
                        params.some(
                            (p) =>
                                ![
                                    "client_no_context_takeover",
                                    "server_no_context_takeover",
                                ].includes(p) && !/^server_max_window_bits=(?:[89]|1[0-5])$/.test(p)
                        )
                    )
                        return fail();
                    const bits = Number(
                        params
                            .find((p) => p.startsWith("server_max_window_bits="))
                            ?.split("=")[1] ?? 15
                    );
                    this.#extension = name;
                    this.#inflate = compression.inflater(
                        !params.includes("server_no_context_takeover"),
                        this.#limit,
                        bits
                    );
                }
                const protocol = res.headers["sec-websocket-protocol"] ?? "";
                if (
                    res.statusCode !== 101 ||
                    res.headers.upgrade?.toLowerCase() !== "websocket" ||
                    !res.headers.connection
                        ?.split(",")
                        .some((v) => v.trim().toLowerCase() === "upgrade") ||
                    res.headers["sec-websocket-accept"] !== accept ||
                    (offered.length ? !offered.includes(protocol) : !!protocol)
                )
                    return this.#fail();
                this.#state = 1;
                this.#protocol = protocol;
                this.dispatchEvent(new web.Event("open"));
                if (head.length) this.#receive(head);
            };
            this.#request = connect(url, headers, options, { upgrade, fail, receive, finish });
        }
        get readyState() {
            return this.#state;
        }
        get url() {
            return this.#url;
        }
        get protocol() {
            return this.#protocol;
        }
        get extensions() {
            return this.#extension;
        }
        get bufferedAmount() {
            return this.#buffered;
        }
        #finish() {
            if (this.#state === 3) return;
            this.#state = 3;
            this.dispatchEvent(
                new CloseEvent("close", {
                    code: this.#code,
                    reason: this.#reason,
                    wasClean: this.#code !== 1006,
                })
            );
        }
        #fail() {
            if (this.#state === 3) return;
            this.#state = 2;
            this.#socket?.destroy();
            this.dispatchEvent(new web.Event("error"));
            this.#finish();
        }
        #receive(data) {
            this.#input = this.#input.length ? concat([this.#input, data]) : data;
            while (this.#input.length >= 2) {
                const b = this.#input,
                    opcode = b[0] & 15,
                    final = !!(b[0] & 128);
                let size = b[1],
                    offset = 2;
                if (
                    b[0] & 48 ||
                    (b[0] & 64 && (!this.#inflate || opcode === 0 || opcode >= 8)) ||
                    b[1] & 128 ||
                    ![0, 1, 2, 8, 9, 10].includes(opcode)
                )
                    return this.#fail();
                if (opcode >= 8 && (!final || size > 125)) return this.#fail();
                if (size === 126) {
                    if (b.length < 4) return;
                    size = view(b).getUint16(2);
                    offset = 4;
                    if (size < 126) return this.#fail();
                } else if (size === 127) {
                    if (b.length < 10) return;
                    size = Number(view(b).getBigUint64(2));
                    offset = 10;
                    if (size < 65536) return this.#fail();
                }
                if (opcode < 8 && size + this.#length > this.#limit) return this.#fail();
                if (b.length < offset + size) return;
                const bytes = b.subarray(offset, offset + size);
                this.#input = b.subarray(offset + size);
                if (opcode === 8) {
                    if (size === 1) return this.#fail();
                    const code = size ? view(bytes).getUint16(0) : 1005;
                    if (size && !validCode(code)) return this.#fail();
                    try {
                        this.#reason = decode(bytes.subarray(2));
                    } catch {
                        return this.#fail();
                    }
                    this.#code = code;
                    const reply = this.#state === 1;
                    this.#state = 2;
                    this.#pending = this.#pending
                        .then(() => {
                            if (!this.#writable()) return;
                            if (reply) this.#socket.write(frame(8, bytes));
                            this.#socket.end();
                        })
                        .catch(() => this.#fail());
                    return;
                }
                if (opcode === 9) {
                    if (this.#state === 1 && this.#writable()) this.#socket.write(frame(10, bytes));
                    continue;
                }
                if (opcode === 10) continue;
                if (!!opcode === !!this.#opcode) return this.#fail();
                if (opcode) {
                    this.#opcode = opcode;
                    this.#compressed = !!(b[0] & 64);
                }
                this.#fragments.push(bytes);
                this.#length += size;
                if (!final) continue;
                let payload = this.#fragments.length === 1 ? bytes : concat(this.#fragments);
                if (this.#compressed) {
                    try {
                        payload = this.#inflate(payload);
                    } catch {
                        return this.#fail();
                    }
                }
                let message;
                if (this.#opcode === 1) {
                    try {
                        message = decode(payload);
                    } catch {
                        return this.#fail();
                    }
                } else
                    message =
                        this.binaryType === "arraybuffer"
                            ? Uint8Array.from(payload).buffer
                            : new Blob([payload]);
                this.#opcode = 0;
                this.#length = 0;
                this.#fragments = [];
                this.dispatchEvent(
                    new MessageEvent("message", { data: message, origin: this.#origin })
                );
            }
        }
        #writable() {
            return !this.#socket.destroyed && this.#socket.writable && !this.#socket.writableEnded;
        }
        send(value) {
            if (this.#state === 0)
                throw new web.DOMException("WebSocket is connecting", "InvalidStateError");
            if (this.#state !== 1) return;
            const binary =
                value instanceof ArrayBuffer || ArrayBuffer.isView(value) || value instanceof Blob;
            const bytes =
                value instanceof Blob
                    ? value
                    : !binary
                      ? encode(String(value))
                      : ArrayBuffer.isView(value)
                        ? Uint8Array.from(
                              new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
                          )
                        : Uint8Array.from(new Uint8Array(value));
            const size = bytes.size ?? bytes.length;
            this.#buffered += size;
            this.#pending = this.#pending
                .then(async () => {
                    let body =
                        bytes instanceof Blob ? new Uint8Array(await bytes.arrayBuffer()) : bytes;
                    // Local close queues its frame behind sends accepted while OPEN.
                    // A peer Close or a failed transport cancels unsent data.
                    if (this.#code !== 1006 || this.#state === 3 || !this.#writable()) {
                        this.#buffered -= size;
                        return;
                    }
                    const compressed = !!this.#extension && size > 0;
                    if (compressed) body = compression.deflate(body);
                    this.#socket.write(frame(binary ? 2 : 1, body, compressed), () => {
                        this.#buffered -= size;
                    });
                })
                .catch(() => this.#fail());
        }
        close(code, reason = "") {
            if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999))
                throw new web.DOMException("Invalid close code", "InvalidAccessError");
            const text = encode(String(reason));
            if (text.length > 123)
                throw new web.DOMException("Close reason is too long", "SyntaxError");
            if (this.#state >= 2) return;
            this.#state = 2;
            if (!this.#socket) {
                this.#request.destroy();
                queueMicrotask(() => this.#fail());
                return;
            }
            const body = new Uint8Array(code !== undefined || text.length ? 2 + text.length : 0);
            if (body.length) {
                view(body).setUint16(0, code ?? 1000);
                body.set(text, 2);
            }
            this.#pending = this.#pending
                .then(() => {
                    if (this.#writable()) this.#socket.write(frame(8, body));
                })
                .catch(() => this.#fail());
            this.#socket.setTimeout(30000, () => {
                this.#socket.destroy();
                this.#finish();
            });
        }
    }
    for (const [name, value] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }))
        for (const target of [WebSocket, WebSocket.prototype])
            Object.defineProperty(target, name, { value, enumerable: true });
    eventAttributes(WebSocket.prototype, ["open", "close", "message", "error"]);

    return WebSocket;
}
