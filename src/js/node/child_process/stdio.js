import { Readable, Writable } from "../stream/index.js";
import { Buffer } from "../buffer.js";
import native from "njs:native/child_process";
import { getBuiltin } from "../../registry.js";
import { codeError, typeError, valueError, nativeError, STDIO_MODES } from "./options.js";
const pipes = new WeakMap();
function normalizeStdio(value) {
    if (value === undefined || value === null) return ["pipe", "pipe", "pipe"];
    if (typeof value === "string") {
        if (!STDIO_MODES.has(value)) throw valueError("Invalid stdio mode: " + value);
        if (value === "overlapped") value = "pipe";
        return [value, value, value];
    }
    if (!Array.isArray(value)) {
        throw typeError("The option 'stdio' must be a string or an array");
    }
    if (value.length > 3) {
        throw valueError("nanojs child_process supports only stdio descriptors 0, 1, and 2");
    }
    const output = ["pipe", "pipe", "pipe"];
    for (let index = 0; index < value.length; index += 1) {
        const entry = value[index];
        if (entry === undefined || entry === null) continue;
        if (entry === "overlapped" || entry === -1) {
            output[index] = "pipe";
            continue;
        }
        if (pipes.has(entry)) {
            output[index] = pipes.get(entry);
            continue;
        }
        if (
            typeof entry === "object" &&
            entry instanceof getBuiltin("net").Socket &&
            entry._handle
        ) {
            output[index] = { socket: entry._handle.id };
            continue;
        }
        const fd = typeof entry === "number" ? entry : entry.fd;
        if (Number.isInteger(fd) && fd >= 0 && fd <= 0x7fffffff) {
            output[index] = fd;
            continue;
        }
        if (!STDIO_MODES.has(entry)) {
            if (typeof entry === "object")
                throw codeError("ERR_INVALID_ARG_VALUE", "Invalid stdio stream");
            throw valueError("Invalid stdio descriptor");
        }
        output[index] = entry;
    }
    return output;
}

function modeNumber(mode) {
    if (typeof mode === "object") return mode;
    if (typeof mode === "number") return ~mode;
    if (mode === "pipe") return 0;
    if (mode === "ignore") return 1;
    return 2;
}

function pipeReadable(child, which, redirected = false) {
    let ended = false;
    let destroyed = false;
    let reading = false;

    const finish = () => {
        if (ended) return;
        ended = true;
        if (!redirected) child._streamDone(which);
    };

    const stream = new Readable({
        read() {
            if (ended || destroyed) return;

            pump();
        },
        destroy(error, callback) {
            if (!destroyed) {
                destroyed = true;
                try {
                    native.closeRead(child._njsId, which);
                } catch (_) {
                    // The child process may already have torn the handle down.
                }
                finish();
            }
            if (typeof callback === "function") callback(error);
        },
    });

    function pump() {
        if (reading || ended || destroyed) return;
        reading = true;
        native.read(child._njsId, which).then(
            (chunk) => {
                reading = false;
                if (destroyed || ended) return;
                if (chunk === null || chunk === undefined) {
                    finish();
                    stream.push(null);
                    return;
                }
                const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                if (stream.push(buffer)) pump();
            },
            (raw) => {
                reading = false;
                if (destroyed || ended) return;
                finish();
                stream.destroy(nativeError(raw, "child process read failed"));
            }
        );
    }

    stream.writable = false;
    const handle = {
        child: child._njsId,
        which,
        readStart: () => stream.read(0),
        readStop: () => stream.pause(),
    };
    stream._handle = handle;
    pipes.set(stream, handle);
    return stream;
}

function pipeWritable(child) {
    let ended = false;
    const stream = new Writable({
        write(chunk, encoding, callback) {
            if (ended) {
                callback(
                    codeError("ERR_STREAM_WRITE_AFTER_END", "Cannot write to a closed child stdin")
                );
                return;
            }
            let bytes;
            try {
                bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
            } catch (error) {
                callback(error);
                return;
            }
            native.write(child._njsId, bytes).then(
                () => callback(),
                (raw) => callback(nativeError(raw, "child process write failed"))
            );
        },
        final(callback) {
            ended = true;
            native.endStdin(child._njsId).then(
                () => callback(),
                (raw) => callback(nativeError(raw, "child process stdin close failed"))
            );
        },
        destroy(error, callback) {
            if (!ended) {
                ended = true;
                try {
                    native.closeStdin(child._njsId);
                } catch (_) {
                    // Native state is already gone.
                }
            }
            if (typeof callback === "function") callback(error);
        },
    });

    stream.readable = false;
    pipes.set(stream, { child: child._njsId, which: 0 });
    return stream;
}
// Windows overlapped sockets cannot be used as synchronous child stdio.
// Relay through the ordinary child pipes with stream backpressure. A child
// owns only its pipe, never the caller's socket.
export function redirectSocket(child, socket, index) {
    if (index === 0) {
        const input = pipeWritable(child);
        const stop = () => {
            socket.unpipe(input);
            socket.off("close", stop);
            child.off("exit", stop);
            input.destroy();
        };
        child.once("exit", stop);
        socket.once("close", stop);
        input.on("error", (error) => {
            stop();
            child.emit("error", error);
        });
        socket.pipe(input);
        return;
    }
    let finished = false;
    const done = (error) => {
        if (finished) return;
        finished = true;
        source.destroy();
        child._streamDone(index);
        if (error) child.emit("error", error);
    };
    // A peer may close after consuming the final byte but before stdout
    // reaches EOF. Only a failed write establishes a redirection error.
    const sink = new Writable({
        write(chunk, encoding, callback) {
            socket.write(chunk, callback);
        },
    });
    const source = pipeReadable(child, index, true);
    source.on("error", done);
    sink.once("finish", () => done());
    sink.once("error", done);
    source.pipe(sink);
}
export { normalizeStdio, modeNumber, pipeReadable, pipeWritable };
