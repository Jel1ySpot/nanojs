import { markedUncloneable, markedUntransferable, portTransfers } from "./clone_state.js";
import { Blob, File } from "./blob.js";
import streams from "./web_streams.js";
import web from "./web_platform.js";
import runtime from "njs:native/runtime";
import codec from "./codec.js";

const { DOMException } = web;

// The graph uses integer references so cycles and shared views survive both a
// local clone and the string-only transport between MessagePort endpoints.
const views = [
    DataView,
    Uint8Array,
    Uint8ClampedArray,
    Int8Array,
    Uint16Array,
    Int16Array,
    Uint32Array,
    Int32Array,
    BigUint64Array,
    BigInt64Array,
    Float32Array,
    Float64Array,
];
if (typeof Float16Array === "function") views.push(Float16Array);
const errors = [TypeError, RangeError, ReferenceError, SyntaxError, URIError, EvalError, Error];

function fail(message = "Value could not be cloned") {
    throw new DOMException(message, "DataCloneError");
}

function invalidOptions(message) {
    throw Object.assign(new TypeError("Failed to execute 'structuredClone': " + message), {
        code: "ERR_INVALID_ARG_TYPE",
    });
}

// Each transferred stream locks the source and forwards operations through
// its reader or writer. Pulling on demand preserves backpressure.
function transferStream(stream) {
    if (stream instanceof streams.ReadableStream) {
        const reader = stream.getReader();
        return new streams.ReadableStream(
            {
                async pull(controller) {
                    const { done, value } = await reader.read();
                    if (done) controller.close();
                    else controller.enqueue(structuredClone(value));
                },
                cancel: (reason) => reader.cancel(reason),
            },
            { highWaterMark: 0 }
        );
    }
    if (stream instanceof streams.WritableStream) {
        const writer = stream.getWriter();
        return new streams.WritableStream({
            write: (chunk) => writer.write(structuredClone(chunk)),
            close: () => writer.close(),
            abort: (reason) => writer.abort(reason),
        });
    }
    return Object.create(streams.TransformStream.prototype, {
        readable: { value: transferStream(stream.readable) },
        writable: { value: transferStream(stream.writable) },
    });
}

function streamLocked(item) {
    return item instanceof streams.TransformStream
        ? item.readable.locked || item.writable.locked
        : item.locked;
}

function encode(value, transfer, sender) {
    const wire = sender !== undefined;
    const ids = new Map();
    const records = [];
    const buffers = [];
    const ports = [];
    const transfers = new Set();
    const localStreams = [];
    if (transfer !== undefined) {
        if (typeof transfer === "string" || typeof transfer?.[Symbol.iterator] !== "function")
            invalidOptions("transfer in Options cannot be converted to sequence.");
        for (const item of transfer) {
            if (wire && item === sender) fail("Transfer list contains source port");
            if (runtime.isProxy(item) || markedUntransferable.has(item))
                fail("Found invalid value in transferList");
            if (transfers.has(item)) {
                if (portTransfers.has(item)) fail("Transfer list contains duplicate MessagePort");
                if (item instanceof ArrayBuffer)
                    fail("Transfer list contains duplicate ArrayBuffer");
                fail("Transfer list contains duplicate stream");
            }
            transfers.add(item);
            if (item instanceof ArrayBuffer && !item.detached) buffers.push(item);
            else if (portTransfers.get(item)?.active()) ports.push(item);
            else if (
                !wire &&
                (item instanceof streams.ReadableStream ||
                    item instanceof streams.WritableStream ||
                    item instanceof streams.TransformStream)
            )
                localStreams.push(item);
            else fail("Found invalid value in transferList");
        }
    }

    function visit(item) {
        if (ids.has(item)) return ids.get(item);
        const id = records.length;
        records.push(null);
        if (item !== null && typeof item === "object") ids.set(item, id);
        records[id] = describe(item);
        return id;
    }

    function describe(item) {
        if (typeof item === "symbol" || typeof item === "function") fail();
        if (item === undefined) return ["undefined"];
        if (typeof item === "bigint") return ["bigint", String(item)];
        if (typeof item === "number" && (!Number.isFinite(item) || Object.is(item, -0)))
            return ["number", Object.is(item, -0) ? "-0" : String(item)];
        if (item === null || typeof item !== "object") return ["value", item];
        if (runtime.isProxy(item) || markedUncloneable.has(item)) fail();
        if (portTransfers.has(item)) {
            if (!transfers.has(item)) fail("MessagePort must be listed in transfer");
            return ["port", ports.indexOf(item)];
        }
        if (item instanceof Blob)
            return [
                "blob",
                visit(item._bytes),
                item.type,
                item instanceof File ? item.name : null,
                item.lastModified,
            ];
        if (
            item instanceof streams.ReadableStream ||
            item instanceof streams.WritableStream ||
            item instanceof streams.TransformStream
        ) {
            if (!transfers.has(item)) fail("Stream must be listed in transfer");
            return ["stream", localStreams.indexOf(item)];
        }
        if (item instanceof ArrayBuffer) {
            if (item.detached) fail("Detached ArrayBuffer");
            const bytes = new Uint8Array(item);
            return ["buffer", wire ? codec.bytesToBase64(bytes) : bytes.slice().buffer];
        }
        if (ArrayBuffer.isView(item)) {
            const kind = views.findIndex((Type) => item instanceof Type);
            if (kind < 0 || item.buffer.detached) fail();
            return [
                "view",
                kind,
                visit(item.buffer),
                item.byteOffset,
                kind === 0 ? item.byteLength : item.length,
            ];
        }
        if (item instanceof Date) return ["date", String(Date.prototype.getTime.call(item))];
        if (item instanceof RegExp) return ["regexp", item.source, item.flags];
        if (item instanceof Set) return ["set", Array.from(Set.prototype.values.call(item), visit)];
        if (item instanceof Map)
            return [
                "map",
                Array.from(Map.prototype.entries.call(item), ([k, v]) => [visit(k), visit(v)]),
            ];
        if (Error.isError(item) && item instanceof DOMException)
            return [
                "dom",
                String(item.message),
                String(item.name),
                typeof item.stack === "string" ? item.stack : undefined,
            ];
        if (Error.isError(item))
            return [
                "error",
                errors.find((Type) => item instanceof Type)?.name ?? "Error",
                String(item.message),
                typeof item.stack === "string" ? item.stack : undefined,
                Object.hasOwn(item, "cause") ? visit(item.cause) : null,
            ];
        if (
            item instanceof Boolean ||
            item instanceof Number ||
            item instanceof String ||
            item instanceof BigInt
        )
            return ["boxed", visit(item.valueOf())];
        if (
            item instanceof Symbol ||
            item instanceof Promise ||
            item instanceof WeakMap ||
            item instanceof WeakSet ||
            item instanceof WeakRef ||
            item instanceof FinalizationRegistry ||
            item instanceof SharedArrayBuffer
        )
            fail();
        const entries = [];
        const length = Array.isArray(item) ? item.length : null;
        for (const key of Object.keys(item)) {
            if (Object.hasOwn(item, key)) entries.push([key, visit(item[key])]);
        }
        return ["object", entries, length];
    }

    visit(value);
    // A getter can throw, detach a buffer or transfer a port during traversal.
    // Check transfer state again before committing any moves.
    if (
        localStreams.some(streamLocked) ||
        buffers.some((b) => b.detached) ||
        ports.some((p) => !portTransfers.get(p).active())
    )
        fail();
    const movedStreams = localStreams.map(transferStream);
    const endpoints = ports.map((p) => portTransfers.get(p).move(wire));
    for (const buffer of buffers) ArrayBuffer.prototype.transfer.call(buffer, 0);
    return { records, ports: endpoints, movedStreams };
}

function decode({ records, ports, movedStreams }) {
    const results = [];
    function read(id) {
        if (Object.hasOwn(results, id)) return results[id];
        const [kind, a, b, c, d] = records[id];
        let result;
        switch (kind) {
            case "undefined":
                return undefined;
            case "value":
                return a;
            case "number":
                return Number(a);
            case "bigint":
                return BigInt(a);
            case "boxed":
                result = Object(read(a));
                break;
            case "port":
                return ports[a];
            case "stream":
                return movedStreams[a];
            case "blob":
                result =
                    c === null
                        ? new Blob([read(a)], { type: b })
                        : new File([read(a)], c, { type: b, lastModified: d });
                break;
            case "buffer":
                result = typeof a === "string" ? codec.base64ToBytes(a).buffer : a;
                break;
            case "view":
                result = new views[a](read(b), c, d);
                break;
            case "regexp":
                result = new RegExp(a, b);
                break;
            case "date":
                result = new Date(Number(a));
                break;
            case "dom":
                result = new DOMException(a, b);
                result.stack = c;
                break;
            case "error":
                const ErrorType = errors.find((Type) => Type.name === a) ?? Error;
                results[id] = result = new ErrorType(b);
                result.stack = c;
                if (d !== null)
                    Object.defineProperty(result, "cause", {
                        value: read(d),
                        writable: true,
                        configurable: true,
                    });
                break;
            case "set":
                results[id] = result = new Set();
                for (const v of a) result.add(read(v));
                break;
            case "map":
                results[id] = result = new Map();
                for (const [k, v] of a) result.set(read(k), read(v));
                break;
            case "object":
                results[id] = result = b === null ? {} : new Array(b);
                for (const [key, v] of a)
                    Object.defineProperty(result, key, {
                        value: read(v),
                        enumerable: true,
                        writable: true,
                        configurable: true,
                    });
                break;
            default:
                fail();
        }
        results[id] = result;
        return result;
    }
    return { data: read(0), ports };
}

export function structuredClone(value, options = undefined) {
    if (!arguments.length)
        throw Object.assign(new TypeError("The value argument must be specified"), {
            code: "ERR_MISSING_ARGS",
        });
    if (options != null && typeof options !== "object" && typeof options !== "function")
        invalidOptions("Options cannot be converted to a dictionary");
    return cloneMessage(value, options?.transfer).data;
}

export function cloneMessage(value, transfer) {
    return decode(encode(value, transfer));
}

export function encodeMessage(value, transfer, sender) {
    return JSON.stringify(encode(value, transfer, sender));
}

export function decodeMessage(text, takePort) {
    const graph = JSON.parse(text);
    graph.ports = graph.ports.map(takePort);
    return decode(graph);
}
