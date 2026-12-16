// Adapted from Node.js v24.24.0 lib/internal/webstreams/encoding.js (MIT; see ../LICENSE.node).
import {
    ObjectDefineProperties,
    StringPrototypeCharCodeAt,
    StringPrototypeSlice,
} from "../stream/primordials.js";
import * as errors from "./errors.js";
import { validateObject } from "../validators.js";
import { kInspect, kEmptyObject, kEnumerableProperty } from "./helpers.js";
import { TextDecoder, TextEncoder } from "../../text_encoding.js";
import { TransformStream } from "./transformstream.js";
import { customInspect } from "./util.js";

const { ERR_INVALID_ARG_TYPE, ERR_INVALID_THIS } = errors;

const kDecodeStreamingOptions = { __proto__: null, stream: true };

class TextEncoderStream {
    #pendingHighSurrogate = null;
    #handle;
    #transform;

    constructor() {
        this.#handle = new TextEncoder();
        this.#transform = new TransformStream({
            transform: (chunk, controller) => {
                chunk = String(chunk);
                if (chunk.length === 0) return;
                if (this.#pendingHighSurrogate !== null) {
                    chunk = this.#pendingHighSurrogate + chunk;
                    this.#pendingHighSurrogate = null;
                }
                const lastCodeUnit = StringPrototypeCharCodeAt(chunk, chunk.length - 1);
                if (0xd800 <= lastCodeUnit && lastCodeUnit <= 0xdbff) {
                    this.#pendingHighSurrogate = StringPrototypeSlice(chunk, -1);
                    chunk = StringPrototypeSlice(chunk, 0, -1);
                    if (chunk.length === 0) return;
                }
                controller.enqueue(this.#handle.encode(chunk));
            },
            flush: (controller) => {
                if (this.#pendingHighSurrogate !== null) {
                    controller.enqueue(new Uint8Array([0xef, 0xbf, 0xbd]));
                }
            },
        });
    }

    get encoding() {
        if (!(#handle in this))
            throw new TypeError(
                "Cannot read private member #handle from an object whose class did not declare it"
            );
        return this.#handle.encoding;
    }

    get readable() {
        if (!(#handle in this))
            throw new TypeError(
                "Cannot read private member #handle from an object whose class did not declare it"
            );
        return this.#transform.readable;
    }

    get writable() {
        if (!(#handle in this))
            throw new TypeError(
                "Cannot read private member #handle from an object whose class did not declare it"
            );
        return this.#transform.writable;
    }

    [kInspect](depth, options) {
        if (this == null) throw new ERR_INVALID_THIS("TextEncoderStream");
        return customInspect(depth, options, "TextEncoderStream", {
            encoding: this.#handle.encoding,
            readable: this.#transform.readable,
            writable: this.#transform.writable,
        });
    }
}

class TextDecoderStream {
    #handle;
    #transform;

    constructor(encoding = "utf-8", options = kEmptyObject) {
        validateObject(options, "options", {
            nullable: true,
            allowFunction: true,
            allowArray: true,
        });
        this.#handle = new TextDecoder(encoding, options);
        this.#transform = new TransformStream({
            transform: (chunk, controller) => {
                if (chunk === undefined) {
                    throw new ERR_INVALID_ARG_TYPE("chunk", "string", chunk);
                }
                const value = this.#handle.decode(chunk, kDecodeStreamingOptions);
                if (value) controller.enqueue(value);
            },
            flush: (controller) => {
                const value = this.#handle.decode();
                if (value) controller.enqueue(value);
                controller.terminate();
            },
        });
    }

    get encoding() {
        if (!(#handle in this))
            throw new TypeError(
                "Cannot read private member #handle from an object whose class did not declare it"
            );
        return this.#handle.encoding;
    }

    get fatal() {
        if (!(#handle in this))
            throw new TypeError(
                "Cannot read private member #handle from an object whose class did not declare it"
            );
        return this.#handle.fatal;
    }

    get ignoreBOM() {
        if (!(#handle in this))
            throw new TypeError(
                "Cannot read private member #handle from an object whose class did not declare it"
            );
        return this.#handle.ignoreBOM;
    }

    get readable() {
        if (!(#handle in this))
            throw new TypeError(
                "Cannot read private member #handle from an object whose class did not declare it"
            );
        return this.#transform.readable;
    }

    get writable() {
        if (!(#handle in this))
            throw new TypeError(
                "Cannot read private member #handle from an object whose class did not declare it"
            );
        return this.#transform.writable;
    }

    [kInspect](depth, options) {
        if (this == null) throw new ERR_INVALID_THIS("TextDecoderStream");
        return customInspect(depth, options, "TextDecoderStream", {
            encoding: this.#handle.encoding,
            fatal: this.#handle.fatal,
            ignoreBOM: this.#handle.ignoreBOM,
            readable: this.#transform.readable,
            writable: this.#transform.writable,
        });
    }
}

ObjectDefineProperties(TextEncoderStream.prototype, {
    encoding: kEnumerableProperty,
    readable: kEnumerableProperty,
    writable: kEnumerableProperty,
});

ObjectDefineProperties(TextDecoderStream.prototype, {
    encoding: kEnumerableProperty,
    fatal: kEnumerableProperty,
    ignoreBOM: kEnumerableProperty,
    readable: kEnumerableProperty,
    writable: kEnumerableProperty,
});
export { TextEncoderStream, TextDecoderStream };
