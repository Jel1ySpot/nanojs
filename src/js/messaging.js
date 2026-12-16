import web from "./web_platform.js";
import { portTransfers } from "./clone_state.js";
import { cloneMessage } from "./structured_clone.js";

function checkPort(value, name) {
    if (!portTransfers.has(value))
        throw new TypeError(
            "MessageEvent constructor: Expected eventInitDict." +
                name +
                ' ("' +
                JSON.stringify(value) +
                '") to be an instance of MessagePort.'
        );
    return value;
}

export class MessageEvent extends web.Event {
    #data;
    #origin;
    #lastEventId;
    #source;
    #ports;
    get data() {
        return this.#data;
    }
    get origin() {
        return this.#origin;
    }
    get lastEventId() {
        return this.#lastEventId;
    }
    get source() {
        return this.#source;
    }
    get ports() {
        return this.#ports;
    }
    constructor(type, init = {}) {
        super(type, init);
        this.#data = init.data ?? null;
        this.#origin = init.origin === undefined ? "" : String(init.origin);
        this.#lastEventId = init.lastEventId === undefined ? "" : String(init.lastEventId);
        this.#source = init.source ?? null;
        if (this.source !== null) checkPort(this.source, "source");
        const ports = init.ports === undefined ? [] : init.ports;
        if (typeof ports?.[Symbol.iterator] !== "function")
            throw new TypeError(
                "MessageEvent constructor: eventInitDict.ports (" +
                    String(ports) +
                    ") is not iterable."
            );
        this.#ports = Object.freeze(
            Array.from(ports, (port, index) => checkPort(port, "ports[" + index + "]"))
        );
    }
}

export function transferList(options) {
    return options?.[Symbol.iterator] ? options : options?.transfer;
}

export class PortEvents extends web.EventTarget {
    get onmessage() {
        return this._onmessage ?? null;
    }
    set onmessage(handler) {
        if (this.onmessage) this.removeEventListener("message", this.onmessage);
        this._onmessage = typeof handler === "function" ? handler : null;
        if (this.onmessage) {
            this.addEventListener("message", this.onmessage);
            this.start?.();
        }
    }

    get onmessageerror() {
        return this._onmessageerror ?? null;
    }
    set onmessageerror(handler) {
        if (this.onmessageerror) this.removeEventListener("messageerror", this.onmessageerror);
        this._onmessageerror = typeof handler === "function" ? handler : null;
        if (this.onmessageerror) this.addEventListener("messageerror", this.onmessageerror);
    }
}

// WinterTC has no worker threads. Queue messages on the receiving endpoint
// until it is started, including messages pending when it changes owners.
const token = Symbol();
export class MessagePort extends PortEvents {
    #endpoint;
    #started = false;
    constructor(key, endpoint) {
        super();
        if (key !== token) throw new TypeError("Illegal constructor");
        this.#endpoint = endpoint;
        endpoint.owner = this;
        portTransfers.set(this, {
            active: () => this.#endpoint !== null,
            move: () => {
                this.#endpoint = null;
                return new MessagePort(token, endpoint);
            },
        });
    }
    postMessage(value, options) {
        const peer = this.#endpoint?.peer;
        if (!peer?.owner) return;
        const transfer = Array.from(transferList(options) ?? []);
        if (transfer.includes(this))
            throw new DOMException("Cannot transfer sending port", "DataCloneError");
        peer.queue.push(cloneMessage(value, transfer));
        peer.owner.#schedule();
    }
    start() {
        this.#started = true;
        this.#schedule();
    }
    #schedule() {
        const endpoint = this.#endpoint;
        if (!this.#started || !endpoint?.queue.length || endpoint.pending) return;
        endpoint.pending = true;
        setTimeout(() => {
            endpoint.pending = false;
            const port = endpoint.owner;
            if (!port || !port.#started) return;
            const event = new MessageEvent("message", endpoint.queue.shift());
            port.#schedule();
            port.dispatchEvent(event);
        }, 0);
    }
    close() {
        if (!this.#endpoint) return;
        this.#endpoint.owner = null;
        this.#endpoint.queue.length = 0;
        this.#endpoint = null;
    }
}

export class MessageChannel {
    constructor() {
        const first = { queue: [] };
        const second = { queue: [], peer: first };
        first.peer = second;
        this.port1 = new MessagePort(token, first);
        this.port2 = new MessagePort(token, second);
    }
}
