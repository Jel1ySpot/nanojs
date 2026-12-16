import { eventAttributes } from "./event_attributes.js";
import { Buffer } from "../buffer.js";
import { Blob } from "../../blob.js";
import { MessageEvent } from "../../messaging.js";
import web from "../../web_platform.js";
import { getBuiltin } from "../../registry.js";
import { TOKEN } from "./headers.js";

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
function frame(opcode, bytes) {
    const size = bytes.length;
    const offset = size < 126 ? 2 : size <= 65535 ? 4 : 10;
    const out = Buffer.allocUnsafe(offset + 4 + size);
    out[0] = 128 | opcode;
    out[1] = 128 | (offset === 2 ? size : offset === 4 ? 126 : 127);
    if (offset === 4) out.writeUInt16BE(size, 2);
    if (offset === 10) out.writeBigUInt64BE(BigInt(size), 2);
    const mask = getBuiltin("crypto").randomBytes(4);
    out.set(mask, offset);
    for (let i = 0; i < size; i++) out[offset + 4 + i] = bytes[i] ^ mask[i % 4];
    return out;
}

export class WebSocket extends web.EventTarget {
    #socket;
    #request;
    #input = Buffer.alloc(0);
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
        const { URL } = getBuiltin("url");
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
        const offered = typeof protocols === "string" ? [protocols] : Array.from(protocols, String);
        if (new Set(offered).size !== offered.length || offered.some((v) => !TOKEN.test(v)))
            throw new web.DOMException("Invalid WebSocket protocol", "SyntaxError");
        this.#url = url.href;
        this.#origin = url.origin;
        this.binaryType = "blob";
        const crypto = getBuiltin("crypto");
        const key = crypto.randomBytes(16).toString("base64");
        const headers = {
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Key": key,
            "Sec-WebSocket-Version": "13",
        };
        if (offered.length) headers["Sec-WebSocket-Protocol"] = offered.join(", ");
        const req = (this.#request = getBuiltin(secure ? "https" : "http").get({
            hostname: url.hostname,
            port: url.port || undefined,
            path: url.pathname + url.search,
            agent: false,
            headers,
        }));
        req.once("error", () => this.#fail());
        req.once("response", (res) => {
            res.destroy();
            this.#fail();
        });
        req.once("upgrade", (res, socket, head) => {
            this.#socket = socket;
            const accept = crypto
                .createHash("sha1")
                .update(key + GUID)
                .digest("base64");
            const protocol = res.headers["sec-websocket-protocol"] ?? "";
            if (
                this.#state !== 0 ||
                res.statusCode !== 101 ||
                res.headers.upgrade?.toLowerCase() !== "websocket" ||
                !res.headers.connection
                    ?.split(",")
                    .some((v) => v.trim().toLowerCase() === "upgrade") ||
                res.headers["sec-websocket-accept"] !== accept ||
                res.headers["sec-websocket-extensions"] ||
                (offered.length ? !offered.includes(protocol) : !!protocol)
            )
                return this.#fail();
            this.#state = 1;
            this.#protocol = protocol;
            socket.on("error", () => this.#fail());
            socket.on("data", (data) => this.#receive(data));
            socket.once("end", () => socket.end());
            socket.once("close", () => this.#finish());
            this.dispatchEvent(new web.Event("open"));
            if (head.length) this.#receive(head);
        });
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
        return "";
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
        this.#input = this.#input.length ? Buffer.concat([this.#input, data]) : data;
        while (this.#input.length >= 2) {
            const b = this.#input,
                opcode = b[0] & 15,
                final = !!(b[0] & 128);
            let size = b[1],
                offset = 2;
            if (b[0] & 112 || b[1] & 128 || ![0, 1, 2, 8, 9, 10].includes(opcode))
                return this.#fail();
            if (opcode >= 8 && (!final || size > 125)) return this.#fail();
            if (size === 126) {
                if (b.length < 4) return;
                size = b.readUInt16BE(2);
                offset = 4;
                if (size < 126) return this.#fail();
            } else if (size === 127) {
                if (b.length < 10) return;
                size = Number(b.readBigUInt64BE(2));
                offset = 10;
                if (size < 65536) return this.#fail();
            }
            if (size + this.#length > MAX_MESSAGE) return this.#fail();
            if (b.length < offset + size) return;
            const bytes = b.subarray(offset, offset + size);
            this.#input = b.subarray(offset + size);
            if (opcode === 8) {
                if (size === 1) return this.#fail();
                const code = size ? bytes.readUInt16BE() : 1005;
                if (size && !validCode(code)) return this.#fail();
                try {
                    this.#reason = decode(bytes.subarray(2));
                } catch {
                    return this.#fail();
                }
                this.#code = code;
                if (this.#state === 1) this.#socket.write(frame(8, bytes));
                this.#state = 2;
                this.#socket.end();
                return;
            }
            if (opcode === 9) {
                this.#socket.write(frame(10, bytes));
                continue;
            }
            if (opcode === 10) continue;
            if (!!opcode === !!this.#opcode) return this.#fail();
            if (opcode) this.#opcode = opcode;
            this.#fragments.push(bytes);
            this.#length += size;
            if (!final) continue;
            const payload = this.#fragments.length === 1 ? bytes : Buffer.concat(this.#fragments);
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
                  ? Buffer.from(String(value))
                  : ArrayBuffer.isView(value)
                    ? Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
                    : Buffer.from(new Uint8Array(value));
        const size = bytes.size ?? bytes.length;
        this.#buffered += size;
        this.#pending = this.#pending
            .then(async () => {
                const body = bytes instanceof Blob ? Buffer.from(await bytes.arrayBuffer()) : bytes;
                if (!this.#socket.destroyed)
                    this.#socket.write(frame(binary ? 2 : 1, body), () => {
                        this.#buffered -= size;
                    });
            })
            .catch(() => this.#fail());
    }
    close(code, reason = "") {
        if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999))
            throw new web.DOMException("Invalid close code", "InvalidAccessError");
        const text = Buffer.from(String(reason));
        if (text.length > 123)
            throw new web.DOMException("Close reason is too long", "SyntaxError");
        if (this.#state >= 2) return;
        this.#state = 2;
        if (!this.#socket) {
            this.#request.destroy();
            process.nextTick(() => this.#fail());
            return;
        }
        const body = Buffer.alloc(code !== undefined || text.length ? 2 + text.length : 0);
        if (body.length) {
            body.writeUInt16BE(code ?? 1000);
            body.set(text, 2);
        }
        this.#pending.then(() => {
            if (this.#socket.writable) this.#socket.write(frame(8, body));
        });
        this.#socket.setTimeout(30000, () => this.#socket.destroy());
    }
}
for (const [name, value] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }))
    for (const target of [WebSocket, WebSocket.prototype])
        Object.defineProperty(target, name, { value, enumerable: true });
eventAttributes(WebSocket.prototype, ["open", "close", "message", "error"]);
