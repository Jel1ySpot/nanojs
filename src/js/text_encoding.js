import native from "njs:native/codec";

export class TextEncoder {
    get encoding() {
        return "utf-8";
    }

    encode(input = "") {
        return native.encode(String(input).toWellFormed());
    }

    encodeInto(source, destination) {
        source = String(source).toWellFormed();
        const view = destination instanceof Uint8Array ? destination : null;
        if (!view) throw new TypeError("encodeInto expects a Uint8Array destination");
        const encoded = native.encode(source);
        if (encoded.length <= view.length) {
            view.set(encoded);
            return { read: source.length, written: encoded.length };
        }
        let read = 0;
        let written = 0;
        for (const character of source) {
            const bytes = native.encode(character);
            if (written + bytes.length > view.length) break;
            view.set(bytes, written);
            written += bytes.length;
            read += character.length;
        }
        return { read, written };
    }
}

const empty = new Uint8Array(0);
export class TextDecoder {
    #decoder;
    #fatal;
    #ignoreBOM;
    constructor(label = "utf-8", options = {}) {
        this.#fatal = Boolean(options?.fatal);
        this.#ignoreBOM = Boolean(options?.ignoreBOM);
        const text = String(label).toWellFormed();
        this.#decoder = native.decoder(text, this.#fatal, this.#ignoreBOM);
        if (!this.#decoder)
            throw Object.assign(
                new RangeError('The "' + text.trim() + '" encoding is not supported'),
                { code: "ERR_ENCODING_NOT_SUPPORTED" }
            );
    }
    get encoding() {
        return this.#decoder.encoding;
    }
    get fatal() {
        return this.#fatal;
    }
    get ignoreBOM() {
        return this.#ignoreBOM;
    }
    decode(input, options) {
        let bytes = empty;
        if (input !== undefined) {
            if (input instanceof Uint8Array) bytes = input;
            else if (ArrayBuffer.isView(input))
                bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
            else if (
                input instanceof ArrayBuffer ||
                (typeof SharedArrayBuffer !== "undefined" && input instanceof SharedArrayBuffer)
            )
                bytes = new Uint8Array(input);
            else
                throw Object.assign(
                    new TypeError(
                        'The "input" argument must be an instance of ArrayBuffer, SharedArrayBuffer, or ArrayBufferView.'
                    ),
                    { code: "ERR_INVALID_ARG_TYPE" }
                );
        }
        const result = this.#decoder.decode(bytes, Boolean(options?.stream));
        if (result === undefined || result === null)
            throw Object.assign(
                new TypeError("The encoded data was not valid for encoding " + this.encoding),
                { code: "ERR_ENCODING_INVALID_ENCODED_DATA" }
            );
        return result;
    }
}
