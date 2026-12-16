// Adapted from Node.js v24.24.0 lib/stream/web.js (MIT; see ../LICENSE.node).
import * as errors from "./errors.js";
import { TransformStream, TransformStreamDefaultController } from "./transformstream.js";
import {
    WritableStream,
    WritableStreamDefaultController,
    WritableStreamDefaultWriter,
} from "./writablestream.js";
import {
    ReadableStream,
    ReadableStreamDefaultReader,
    ReadableStreamBYOBReader,
    ReadableStreamBYOBRequest,
    ReadableByteStreamController,
    ReadableStreamDefaultController,
    isReadableStream,
    readableStreamTee,
} from "./readablestream.js";
import { validateBoolean } from "../validators.js";
import { ByteLengthQueuingStrategy, CountQueuingStrategy } from "./queuingstrategies.js";
import { TextEncoderStream, TextDecoderStream } from "./encoding.js";
import { CompressionStream, DecompressionStream } from "./compression.js";

const { ERR_INVALID_ARG_TYPE } = errors;

function ReadableStreamTee(stream, cloneForBranch2 = false) {
    if (!isReadableStream(stream)) {
        throw new ERR_INVALID_ARG_TYPE("stream", "ReadableStream", stream);
    }
    validateBoolean(cloneForBranch2, "cloneForBranch2");
    return readableStreamTee(stream, cloneForBranch2);
}

export default {
    ReadableStream,
    ReadableStreamTee,
    ReadableStreamDefaultReader,
    ReadableStreamBYOBReader,
    ReadableStreamBYOBRequest,
    ReadableByteStreamController,
    ReadableStreamDefaultController,
    TransformStream,
    TransformStreamDefaultController,
    WritableStream,
    WritableStreamDefaultWriter,
    WritableStreamDefaultController,
    ByteLengthQueuingStrategy,
    CountQueuingStrategy,
    TextEncoderStream,
    TextDecoderStream,
    CompressionStream,
    DecompressionStream,
};
