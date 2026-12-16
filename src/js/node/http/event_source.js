import web from "../../web_platform.js";
import urls from "../../url.js";
import { MessageEvent } from "../../messaging.js";
import { eventAttributes } from "./event_attributes.js";

let warned = false;
export class EventSource extends web.EventTarget {
    #url;
    #credentials;
    #state = 0;
    #retry = 3000;
    #lastId = "";
    #controller;
    #timer;
    constructor(url, options = {}) {
        super();
        if (!arguments.length)
            throw new TypeError("EventSource constructor: 1 argument required, but 0 found.");
        try {
            this.#url = new urls.URL(String(url));
        } catch (error) {
            throw new web.DOMException(String(error), "SyntaxError");
        }
        this.#credentials = !!options?.withCredentials;
        if (!warned) {
            warned = true;
            process.emitWarning(
                "EventSource is experimental, expect them to change at any time.",
                "Warning",
                "UNDICI-ES"
            );
        }
        this.#connect();
    }
    get readyState() {
        return this.#state;
    }
    get url() {
        return this.#url.href;
    }
    get withCredentials() {
        return this.#credentials;
    }
    close() {
        this.#state = 2;
        clearTimeout(this.#timer);
        this.#controller?.abort();
    }
    async #connect() {
        const headers = { accept: "text/event-stream", "cache-control": "no-cache" };
        if (this.#lastId) headers["last-event-id"] = this.#lastId;
        this.#controller = new web.AbortController();
        const { signal } = this.#controller;
        let response;
        try {
            response = await fetch(this.url, {
                headers,
                signal,
                credentials: this.#credentials ? "include" : "same-origin",
            });
            if (signal.aborted) return;
            if (
                response.status !== 200 ||
                response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
                    "text/event-stream"
            ) {
                this.close();
                this.dispatchEvent(new web.Event("error"));
                return;
            }
            this.#state = 1;
            this.dispatchEvent(new web.Event("open"));
            if (!signal.aborted) await this.#read(response, signal);
        } catch (error) {
            if (signal.aborted) return;
            if (!(error instanceof TypeError) && !response) throw error;
        }
        if (signal.aborted) return;
        this.#state = 0;
        this.dispatchEvent(new web.Event("error"));
        if (!signal.aborted) this.#timer = setTimeout(() => this.#connect(), this.#retry);
    }
    async #read(response, signal) {
        const origin = new urls.URL(response.url || this.url).origin;
        const decoder = new web.TextDecoder();
        let line = "",
            cr = false,
            type = "",
            data = [],
            id = this.#lastId;
        const consume = () => {
            if (!line) {
                this.#lastId = id;
                if (data.length)
                    this.dispatchEvent(
                        new MessageEvent(type || "message", {
                            data: data.join("\n"),
                            origin,
                            lastEventId: id,
                        })
                    );
                type = "";
                data = [];
                return;
            }
            const colon = line.indexOf(":");
            const field = colon < 0 ? line : line.slice(0, colon);
            const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
            if (field === "data") data.push(value);
            else if (field === "event") type = value;
            else if (field === "id" && !value.includes("\0")) id = value;
            else if (field === "retry" && /^\d+$/.test(value))
                this.#retry = Math.min(Number(value), 0x7fffffff);
        };
        for await (const chunk of response.body) {
            const text = decoder.decode(chunk, { stream: true });
            let start = 0;
            for (let i = 0; i < text.length; i++) {
                const ch = text[i];
                if (cr) {
                    cr = false;
                    if (ch === "\n") {
                        start = i + 1;
                        continue;
                    }
                }
                if (ch !== "\n" && ch !== "\r") continue;
                line += text.slice(start, i);
                consume();
                if (signal.aborted) return;
                line = "";
                start = i + 1;
                cr = ch === "\r";
            }
            line += text.slice(start);
        }
    }
}
for (const [name, value] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSED: 2 }))
    for (const target of [EventSource, EventSource.prototype])
        Object.defineProperty(target, name, { enumerable: true, value });
for (const name of ["readyState", "url", "withCredentials", "close"])
    Object.defineProperty(EventSource.prototype, name, { enumerable: true });
eventAttributes(EventSource.prototype, ["open", "error", "message"]);
