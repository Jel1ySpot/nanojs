import { getBuiltin } from "../../registry.js";
import native from "njs:native/std";
import { invalidState, operationFailed, outOfRange, codedError } from "../errors.js";
import {
    validateBoolean,
    validateObject,
    validateInteger,
    validateAbortSignal,
} from "../validators.js";
import utils from "../stream_iter/utils.js";

const { nativeFs } = native;
const locked = new WeakSet();
export const isLocked = (handle) => locked.has(handle);
const defaultChunk = 128 * 1024;
function acquire(handle, options) {
    if (handle.fd < 0) throw invalidState("The FileHandle is closed");
    if (locked.has(handle)) throw invalidState("The FileHandle is locked");
    validateObject(options, "options");
    const { autoClose = false, start = -1, limit = -1, chunkSize = defaultChunk, signal } = options;
    validateBoolean(autoClose, "options.autoClose");
    if (start !== -1) validateInteger(start, "options.start", 0);
    if (limit !== -1) validateInteger(limit, "options.limit", 1);
    validateInteger(chunkSize, "options.chunkSize", 1);
    validateAbortSignal(signal, "options.signal");
    locked.add(handle);
    return { autoClose, pos: start, remaining: limit, chunkSize, signal };
}
function advance(state, n) {
    if (state.pos >= 0) state.pos += n;
    if (state.remaining > 0) state.remaining -= n;
}
function readSize(state) {
    return state.remaining < 0 ? state.chunkSize : Math.min(state.chunkSize, state.remaining);
}

export function installIterators(FileHandle, closeSync) {
    function reader(handle, args, sync) {
        const { transforms, options = {} } = utils.parsePullArgs(args);
        const state = acquire(handle, options);
        function* batches() {
            try {
                while (state.remaining !== 0) {
                    state.signal?.throwIfAborted();
                    const bytes = nativeFs._readSync(handle.fd, readSize(state), state.pos);
                    if (!bytes.length) return;
                    advance(state, bytes.length);
                    yield [bytes];
                }
            } finally {
                locked.delete(handle);
                if (state.autoClose) closeSync(handle);
            }
        }
        async function* asyncBatches() {
            try {
                while (state.remaining !== 0) {
                    state.signal?.throwIfAborted();
                    const bytes = await nativeFs._read(handle.fd, readSize(state), state.pos);
                    if (!bytes.length) return;
                    advance(state, bytes.length);
                    yield [bytes];
                }
            } finally {
                locked.delete(handle);
                if (state.autoClose) await handle.close();
            }
        }
        const source = sync ? batches() : asyncBatches();
        if (!transforms.length) return source;
        const stream = getBuiltin("stream/iter");
        return sync
            ? stream.pullSync(source, ...transforms)
            : stream.pull(source, ...transforms, options);
    }
    FileHandle.prototype.pull = function pull(...args) {
        return reader(this, args, false);
    };
    FileHandle.prototype.pullSync = function pullSync(...args) {
        return reader(this, args, true);
    };
    FileHandle.prototype.writer = function writer(options = {}) {
        const handle = this,
            state = acquire(handle, options);
        let total = 0,
            closed = false,
            failure,
            ending,
            pending;
        function release() {
            locked.delete(handle);
            closed = true;
        }
        function account(n) {
            advance(state, n);
            total += n;
        }
        function checkSignal(opts) {
            validateObject(opts, "options");
            validateAbortSignal(opts.signal, "options.signal");
            opts.signal?.throwIfAborted();
        }
        function denied() {
            return (
                failure ??
                codedError("ERR_INVALID_STATE", "Invalid state: The writer is closed", TypeError)
            );
        }
        function fits(size) {
            return state.remaining < 0 || size <= state.remaining;
        }
        async function writeAll(chunks, opts, method) {
            if (closed) throw denied();
            checkSignal(opts);
            let size = 0;
            for (const chunk of chunks) size += chunk.byteLength;
            if (!fits(size)) throw outOfRange(method, "<= " + state.remaining + " bytes", size);
            for (const chunk of chunks) {
                let offset = 0;
                while (offset < chunk.length) {
                    const { bytesWritten } = await handle.write(
                        chunk,
                        offset,
                        chunk.length - offset,
                        state.pos
                    );
                    if (!bytesWritten) throw operationFailed("write made no progress");
                    account(bytesWritten);
                    offset += bytesWritten;
                    opts.signal?.throwIfAborted();
                }
            }
        }
        function schedule(chunks, opts, method) {
            if (closed || ending) return Promise.reject(denied());
            const send = () => writeAll(chunks, opts, method);
            const result = pending ? pending.then(send) : send();
            pending = result;
            const settle = () => {
                if (pending === result) pending = undefined;
            };
            result.then(settle, settle);
            return result;
        }
        function writeSync(chunks) {
            if (closed || ending || pending) return false;
            let size = 0;
            for (const chunk of chunks) size += chunk.length;
            if (!fits(size) || size > state.chunkSize) return false;
            for (const chunk of chunks) {
                let offset = 0;
                while (offset < chunk.length) {
                    const n = nativeFs._writeSync(handle.fd, chunk.subarray(offset), state.pos);
                    if (!n) throw operationFailed("write made no progress");
                    account(n);
                    offset += n;
                }
            }
            return true;
        }
        return {
            __proto__: null,
            write(chunk, opts = {}) {
                return schedule([utils.toUint8Array(chunk)], opts, "write");
            },
            writev(chunks, opts = {}) {
                return schedule(utils.convertChunks(chunks), opts, "writev");
            },
            writeSync(chunk) {
                return writeSync([utils.toUint8Array(chunk)]);
            },
            writevSync(chunks) {
                return writeSync(utils.convertChunks(chunks));
            },
            end(opts = {}) {
                if (failure) return Promise.reject(failure);
                if (ending) return ending;
                if (closed) return Promise.resolve(total);
                try {
                    checkSignal(opts);
                } catch (error) {
                    return Promise.reject(error);
                }
                return (ending = (async () => {
                    try {
                        if (pending) await pending;
                        if (failure) throw failure;
                        return total;
                    } finally {
                        release();
                        if (state.autoClose) await handle.close();
                    }
                })());
            },
            endSync() {
                if (failure || pending) return -1;
                if (!closed) {
                    release();
                    if (state.autoClose) closeSync(handle);
                }
                return total;
            },
            fail(reason) {
                if (closed) return;
                failure = reason ?? invalidState("Failed");
                release();
                if (state.autoClose) closeSync(handle);
            },
            [Symbol.dispose]() {
                this.fail();
            },
            async [Symbol.asyncDispose]() {
                if (ending) await ending;
                else this.fail();
            },
        };
    };
}
