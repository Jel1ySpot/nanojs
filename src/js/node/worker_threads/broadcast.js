import native from "njs:native/worker_threads";
import { MessageEvent, PortEvents } from "../../messaging.js";
import { encodeMessage, decodeMessage } from "../../structured_clone.js";
import { codedError } from "../errors.js";
import web from "../../web_platform.js";

const channels = new WeakSet();
function check(channel) {
    if (!channels.has(channel))
        throw codedError(
            "ERR_INVALID_THIS",
            "Value of 'this' must be of type BroadcastChannel",
            TypeError
        );
}
export class BroadcastChannel extends PortEvents {
    constructor(name) {
        super();
        if (!arguments.length)
            throw codedError(
                "ERR_MISSING_ARGS",
                'The "name" argument must be specified',
                TypeError
            );
        if (typeof name === "symbol")
            throw new TypeError("Cannot convert a Symbol value to a string");
        this._name = `${name}`;
        this._id = native.createBroadcast(this._name);
        this._refed = true;
        this._closed = false;
        channels.add(this);
        this.#pump().catch((error) =>
            queueMicrotask(() => {
                throw error;
            })
        );
    }
    get name() {
        check(this);
        return this._name;
    }
    [Symbol.for("nodejs.util.inspect.custom")](depth, options, inspect) {
        check(this);
        if (depth < 0) return "BroadcastChannel";
        return "BroadcastChannel " + inspect({ name: this.name, active: !this._closed }, options);
    }
    postMessage(message) {
        check(this);
        if (!arguments.length)
            throw codedError(
                "ERR_MISSING_ARGS",
                'The "message" argument must be specified',
                TypeError
            );
        if (this._closed)
            throw new web.DOMException("BroadcastChannel is closed.", "InvalidStateError");
        native.postBroadcast(this._id, encodeMessage(message, undefined, null, native));
    }
    close() {
        check(this);
        if (this._closed) return;
        this._closed = true;
        native.closeBroadcast(this._id);
    }
    ref() {
        check(this);
        this._refed = true;
        if (!this._closed) native.setBroadcastRef(this._id, true);
        return this;
    }
    unref() {
        check(this);
        this._refed = false;
        if (!this._closed) native.setBroadcastRef(this._id, false);
        return this;
    }
    async #pump() {
        while (!this._closed) {
            let raw = await native.nextBroadcastEvent(this._id, this._refed);
            while (raw != null && !this._closed) {
                let event;
                try {
                    event = new MessageEvent("message", {
                        data: decodeMessage(raw, undefined).data,
                    });
                } catch (error) {
                    event = new MessageEvent("messageerror", { data: error });
                }
                this.dispatchEvent(event);
                if (!this._closed) raw = native.tryReceiveBroadcast(this._id);
            }
            if (raw === null) break;
        }
    }
}
