// Adapted from Node.js v24.24.0 lib/stream/consumers.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import * as depHelpers from "./helpers.js";
import depBuffer from "../buffer.js";
import { codedError } from "../errors.js";
function checkLock(stream) {
    if (stream?.locked && typeof stream.getReader === "function")
        throw codedError("ERR_INVALID_STATE", "Invalid state: ReadableStream is locked", TypeError);
}

const { JSONParse } = depPrimordials;

const { TextDecoder } = depHelpers;

const { Blob } = depHelpers;

const { Buffer } = depBuffer;

async function blob(stream) {
    checkLock(stream);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return new Blob(chunks);
}

async function arrayBuffer(stream) {
    const ret = await blob(stream);
    return ret.arrayBuffer();
}

async function buffer(stream) {
    return Buffer.from(await arrayBuffer(stream));
}

async function bytes(stream) {
    return new Uint8Array(await arrayBuffer(stream));
}

async function text(stream) {
    checkLock(stream);
    const dec = new TextDecoder();
    let str = "";
    for await (const chunk of stream) {
        if (typeof chunk === "string") str += chunk;
        else str += dec.decode(chunk, { stream: true });
    }

    str += dec.decode(undefined, { stream: false });
    return str;
}

async function json(stream) {
    const str = await text(stream);
    return JSONParse(str);
}

export default {
    arrayBuffer,
    blob,
    buffer,
    bytes,
    text,
    json,
};
