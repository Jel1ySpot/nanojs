import {
    environmentObjects,
    markedUncloneable,
    transferableSignals,
    histogramState,
    blockLists,
    markedUntransferable,
    portTransfers,
    networkTransfers,
    fileTransfers,
} from "./clone_state.js";
import { modules as wasmModules, sharedMemories } from "./wasm_modules.js";
import { Blob, File, isFileBlob } from "./blob.js";
import streams from "./web_streams.js";
import { keyObjectStates } from "./node/key_object.js";
import web, { isCryptoKey } from "./web_platform.js";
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
                    try {
                        const { done, value } = await reader.read();
                        if (done) {
                            reader.releaseLock();
                            controller.close();
                        } else controller.enqueue(structuredClone(value));
                    } catch (error) {
                        reader.releaseLock();
                        throw error;
                    }
                },
                cancel: (reason) => reader.cancel(reason).finally(() => reader.releaseLock()),
            },
            { highWaterMark: 0 }
        );
    }
    if (stream instanceof streams.WritableStream) {
        const writer = stream.getWriter();
        return new streams.WritableStream({
            write: (chunk) => writer.write(structuredClone(chunk)),
            close: () => writer.close().finally(() => writer.releaseLock()),
            abort: (reason) => writer.abort(reason).finally(() => writer.releaseLock()),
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

function encode(value, transfer, sender, worker, BufferType) {
    const wire = sender !== undefined;
    const ids = new Map();
    const records = [];
    const buffers = [];
    const ports = [];
    const transfers = new Set();
    const network = [];
    function movable(value) {
        const handle = networkTransfers.get(value);
        const id = handle.handle();
        if (!wire || !id)
            throw Object.assign(
                new Error("The handle cannot be transferred in its current state"),
                { code: "ERR_WORKER_HANDLE_NOT_TRANSFERABLE" }
            );
        return id;
    }
    const signals = [];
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
            else if (transferableSignals.has(item)) continue;
            else if (networkTransfers.has(item)) {
                movable(item);
                network.push(item);
            } else if (portTransfers.get(item)?.active()) ports.push(item);
            else if (portTransfers.has(item))
                fail("MessagePort in transfer list is already detached");
            else if (worker && fileTransfers.has(item)) {
                if (!fileTransfers.get(item).active())
                    fail("Cannot transfer FileHandle while in use");
                worker.files.push(item);
            } else if (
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
        if (typeof item === "symbol") fail(String(item) + " could not be cloned.");
        if (typeof item === "function") fail();
        if (item === undefined) return ["undefined"];
        if (typeof item === "bigint") return ["bigint", String(item)];
        if (typeof item === "number" && (!Number.isFinite(item) || Object.is(item, -0)))
            return ["number", Object.is(item, -0) ? "-0" : String(item)];
        if (item === null || typeof item !== "object") return ["value", item];
        if (networkTransfers.has(item)) {
            if (!transfers.has(item)) fail("Socket must be listed in transferList");
            return ["network", network.indexOf(item)];
        }
        if (worker && fileTransfers.has(item)) {
            if (!transfers.has(item)) fail("FileHandle must be listed in transferList");
            const { data, deserializeInfo } = fileTransfers.get(item).describe();
            if (deserializeInfo !== "internal/fs/promises:FileHandle")
                return ["unsupportedTransfer", String(deserializeInfo)];
            return ["file", worker.files.indexOf(item), data];
        }
        if ((worker || (!wire && runtime.sharedView)) && item instanceof SharedArrayBuffer) {
            if (item.growable) fail("Growable shared buffers are unsupported");
            return ["shared", worker ? worker.buffers.push(item) - 1 : runtime.sharedView(item)];
        }
        if (sharedMemories.has(item)) {
            const state = sharedMemories.get(item);
            if (worker || (!wire && runtime.sharedView))
                return [
                    "wasmMemory",
                    visit(state.storage),
                    state.is64,
                    visit(state.pages),
                    state.maximum,
                ];
            fail();
        }
        if (worker && wasmModules.has(item))
            return ["wasm", codec.bytesToBase64(wasmModules.get(item).data)];
        if (
            (runtime.isProxy(item) && !environmentObjects.has(item)) ||
            (markedUncloneable.has(item) && !(item instanceof ArrayBuffer))
        )
            fail();
        if (portTransfers.has(item)) {
            if (!transfers.has(item))
                fail(
                    "Object that needs transfer was found in message but not listed in transferList"
                );
            return ["port", ports.indexOf(item)];
        }
        if (blockLists.has(item) && !BufferType) {
            const state = blockLists.get(item);
            return ["blockList", worker ? worker.buffers.push(state) - 1 : state];
        }
        if (transferableSignals.has(item)) {
            if (!transfers.has(item))
                fail(
                    "Object that needs transfer was found in message but not listed in transferList"
                );
            if (item.aborted) return ["aborted", visit(item.reason)];
            return ["abortSignal", signals.push(item) - 1];
        }
        if (histogramState.has(item))
            return [
                "histogram",
                runtime.load("node/perf_hooks/histogram.js").describeHistogram(item),
            ];
        if (keyObjectStates.has(item)) {
            const { type, secret, handle } = keyObjectStates.get(item);
            const bytes =
                type === "secret"
                    ? secret
                    : type === "private"
                      ? handle.exportPkcs8()
                      : handle.exportSpki();
            return ["keyObject", type, codec.bytesToBase64(bytes)];
        }
        if (isCryptoKey(item))
            return ["cryptoKey", runtime.load("webcrypto.js").encodeCryptoKey(item)];
        if (isFileBlob(item))
            throw Object.assign(new Error("Invalid state: File-backed Blobs are not cloneable"), {
                code: "ERR_INVALID_STATE",
            });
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
            if (BufferType?.isBuffer(item)) return ["nodeBuffer", codec.bytesToBase64(item)];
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
        localStreams.some(
            (item) =>
                streamLocked(item) ||
                (item instanceof streams.TransformStream &&
                    (transfers.has(item.readable) || transfers.has(item.writable)))
        ) ||
        worker?.files.some((file) => !fileTransfers.get(file).active()) ||
        buffers.some((b) => b.detached) ||
        ports.some((p) => !portTransfers.get(p).active())
    )
        fail();
    const handles = network.map(movable);
    const sockets = network.map((value, index) => {
        const move = networkTransfers.get(value);
        const token = runtime.load("node/worker_threads.js").moveNetwork(move.kind, handles[index]);
        move.detach();
        return token;
    });
    const movedStreams = localStreams.map(transferStream);
    const endpoints = ports.map((p) => portTransfers.get(p).move(wire));
    for (let index = 0; index < signals.length; index++) {
        const signal = signals[index];
        const { MessageChannel } = runtime.load("node/worker_threads.js").default;
        const { port1, port2 } = new MessageChannel();
        const notify = () => {
            try {
                port1.postMessage(signal.reason);
            } finally {
                port1.close();
            }
        };
        if (signal.aborted) notify();
        else {
            signal.addEventListener("abort", notify, { once: true });
            port1.once("close", () => signal.removeEventListener("abort", notify));
            port1.unref();
        }
        endpoints.push(portTransfers.get(port2).move(wire));
    }
    for (let i = 0; i < buffers.length; i++) ArrayBuffer.prototype.transfer.call(buffers[i], 0);
    return {
        records,
        ports: endpoints,
        movedStreams,
        sockets,
        signalCount: signals.length || undefined,
    };
}

function decode(
    { records, ports, movedStreams, sockets, signalCount },
    worker,
    realm = globalThis,
    BufferType
) {
    const signalPorts = signalCount ? ports.splice(ports.length - signalCount) : undefined;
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
                result = realm.Object(read(a));
                break;
            case "unsupportedTransfer":
                if (a.includes("/") && !a.startsWith("internal/"))
                    throw new Error("Missing internal module '" + a + "'");
                throw new Error("Unknown deserialize spec " + a);
            case "file":
                result = worker.openFile(worker.files[a], b);
                break;
            case "shared":
                result = worker ? worker.buffers[a] : a;
                break;
            case "wasmMemory":
                result = runtime.load("wasm.js").restoreSharedMemory(read(a), b, read(c), d);
                break;
            case "wasm":
                result = new WebAssembly.Module(codec.base64ToBytes(a));
                break;
            case "network":
                result = runtime.load("node/worker_threads.js").takeNetwork(sockets[a]);
                break;
            case "aborted":
            case "abortSignal": {
                const controller = new web.AbortController();
                results[id] = result = controller.signal;
                transferableSignals.add(result);
                if (kind === "aborted") controller.abort(read(a));
                else {
                    const port = signalPorts[a];
                    port.once("message", (reason) => {
                        controller.abort(reason);
                        port.close();
                    });
                    port.unref();
                }
                break;
            }
            case "port":
                return ports[a];
            case "stream":
                return movedStreams[a];
            case "keyObject": {
                const crypto = runtime.load("node/crypto/keys.js");
                const bytes = codec.base64ToBytes(b);
                result =
                    a === "secret"
                        ? crypto.createSecretKey(bytes)
                        : a === "private"
                          ? crypto.createPrivateKey({ key: bytes, type: "pkcs8", format: "der" })
                          : crypto.createPublicKey({ key: bytes, type: "spki", format: "der" });
                break;
            }
            case "blockList":
                result = runtime
                    .load("node/net/blocklist.js")
                    .restoreBlockList(worker ? worker.buffers[a] : a);
                break;
            case "histogram":
                result = runtime.load("node/perf_hooks/histogram.js").restoreHistogram(a);
                break;
            case "cryptoKey":
                result = runtime.load("webcrypto.js").decodeCryptoKey(a);
                break;
            case "blob":
                result =
                    c === null
                        ? new Blob([read(a)], { type: b })
                        : new File([read(a)], c, { type: b, lastModified: d });
                break;
            case "buffer":
                result = typeof a === "string" ? realm.Uint8Array.fromBase64(a).buffer : a;
                break;
            case "nodeBuffer":
                result = BufferType.from(a, "base64");
                break;
            case "view":
                result = new realm[views[a].name](read(b), c, d);
                break;
            case "regexp":
                result = new realm.RegExp(a, b);
                break;
            case "date":
                result = new realm.Date(Number(a));
                break;
            case "dom":
                result = new DOMException(a, b);
                Object.defineProperty(result, "stack", {
                    value: c,
                    writable: true,
                    configurable: true,
                });
                break;
            case "error":
                const ErrorType = errors.find((Type) => Type.name === a) ?? Error;
                results[id] = result = new ErrorType(b);
                Object.defineProperty(result, "stack", {
                    value: c,
                    writable: true,
                    configurable: true,
                });
                if (d !== null)
                    Object.defineProperty(result, "cause", {
                        value: read(d),
                        writable: true,
                        configurable: true,
                    });
                break;
            case "set":
                results[id] = result = new realm.Set();
                for (const v of a) result.add(read(v));
                break;
            case "map":
                results[id] = result = new realm.Map();
                for (const [k, v] of a) result.set(read(k), read(v));
                break;
            case "object":
                results[id] = result = b === null ? new realm.Object() : new realm.Array(b);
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

export function encodeProcessMessage(value, BufferType) {
    return JSON.stringify(encode(value, undefined, null, undefined, BufferType));
}
export function decodeProcessMessage(text, BufferType) {
    return decode(JSON.parse(text), undefined, globalThis, BufferType).data;
}

export function prepareWorkerData(value, transfer) {
    const worker = { files: [], buffers: [] };
    const graph = encode(value, transfer, null, worker);
    return {
        data: JSON.stringify(graph),
        descriptors: worker.files.map((file) => file.fd),
        buffers: worker.buffers,
        commit() {
            for (const file of worker.files) fileTransfers.get(file).move();
        },
    };
}
export function decodeWorkerData(text, takePort, worker) {
    const graph = JSON.parse(text);
    graph.ports = graph.ports.map(takePort);
    return decode(graph, worker).data;
}
export function encodeMessage(value, transfer, sender, bridge) {
    const worker = { files: [], buffers: [] };
    const graph = encode(value, transfer, sender, worker);
    if (worker.files.length) {
        graph.files = bridge.stageFiles(worker.files.map((file) => file.fd));
        for (const file of worker.files) fileTransfers.get(file).move();
    }
    return { graph: JSON.stringify(graph), buffers: worker.buffers };
}

export function decodeMessage(payload, takePort, realm, openFile) {
    const graph = JSON.parse(payload.graph);
    const files = graph.files && new Set(graph.files);
    try {
        if (
            realm &&
            graph.records.some(([kind]) =>
                [
                    "blockList",
                    "histogram",
                    "keyObject",
                    "cryptoKey",
                    "file",
                    "network",
                    "blob",
                    "wasm",
                    "wasmMemory",
                ].includes(kind)
            )
        )
            throw Object.assign(new Error("Message target context unavailable"), {
                code: "ERR_MESSAGE_TARGET_CONTEXT_UNAVAILABLE",
            });
        if (graph.ports.length || realm)
            graph.ports = realm
                ? realm.Array.from(graph.ports, takePort)
                : graph.ports.map(takePort);
        return decode(
            graph,
            {
                buffers: payload.buffers,
                files: graph.files,
                openFile(token, path) {
                    files.delete(token);
                    return openFile(token, path, false);
                },
            },
            realm
        );
    } finally {
        if (files) for (const token of files) openFile(token, undefined, true);
    }
}
