import * as fs from "./sync.js";
import { process } from "../process.js";
import { toPath } from "./common.js";
function dirClosedError(path) {
    const error = new Error("Directory handle is closed");
    error.code = "ERR_DIR_CLOSED";
    error.path = path;
    return error;
}

export class Dir {
    constructor(path, entries) {
        this.path = path;
        this._entries = entries || [];
        this._index = 0;
        this._closed = false;
    }

    read() {
        let entry;
        try {
            entry = this.readSync();
        } catch (error) {
            return Promise.reject(error);
        }
        return Promise.resolve(entry);
    }

    readSync() {
        if (this._closed) throw dirClosedError(this.path);
        if (this._index >= this._entries.length) return null;
        return this._entries[this._index++];
    }

    close() {
        this._closed = true;
        return Promise.resolve();
    }

    closeSync() {
        this._closed = true;
    }

    entries() {
        return this[Symbol.asyncIterator]();
    }

    [Symbol.asyncIterator]() {
        const dir = this;
        return {
            async next() {
                const value = dir.readSync();
                return { value: value === null ? undefined : value, done: value === null };
            },
            async return() {
                dir.closeSync();
                return { value: undefined, done: true };
            },
        };
    }
}

if (typeof Symbol.dispose === "symbol") {
    Dir.prototype[Symbol.dispose] = function dispose() {
        this.closeSync();
    };
}
if (typeof Symbol.asyncDispose === "symbol") {
    Dir.prototype[Symbol.asyncDispose] = function asyncDispose() {
        return this.close();
    };
}

export function opendirSync(file, options) {
    const path = toPath(file);
    const entries = fs.readdirSync(path, { withFileTypes: true });
    return new Dir(path, entries);
}

export function opendir(file, options, callback) {
    if (typeof options === "function") {
        callback = options;
        options = {};
    }
    if (typeof callback !== "function") {
        throw new TypeError("The callback argument must be a function");
    }
    const path = toPath(file);
    let dir;
    try {
        dir = opendirSync(path, options);
    } catch (error) {
        process.nextTick(() => callback(error));
        return;
    }
    process.nextTick(() => callback(null, dir));
}
