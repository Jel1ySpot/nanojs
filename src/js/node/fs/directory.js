import * as fs from "./sync.js";
import { toPath } from "./inputs.js";
import { dirOptions } from "./listing.js";
import { codedError, invalidThis, missingArgs } from "../errors.js";
import { validateFunction } from "../validators.js";
import { getBuiltin } from "../../registry.js";

export class Dir {
    #path;
    #entries;
    #index = 0;
    #pending = 0;
    constructor(path, entries) {
        if (!entries) throw missingArgs("handle");
        this.#path = path;
        this.#entries = entries;
    }
    get path() {
        if (!(#path in this)) throw invalidThis("Dir");
        return this.#path;
    }
    #check() {
        if (!this.#entries) throw codedError("ERR_DIR_CLOSED", "Directory handle was closed");
        if (this.#pending)
            throw codedError(
                "ERR_DIR_CONCURRENT_OPERATION",
                "Cannot do synchronous work on directory handle with concurrent asynchronous operations"
            );
    }
    #request(close, callback) {
        if (callback !== undefined) validateFunction(callback, "callback");
        this.#pending++;
        const result = Promise.resolve().then(() => {
            this.#pending--;
            if (!this.#entries) throw codedError("ERR_DIR_CLOSED", "Directory handle was closed");
            if (close) {
                this.#entries = null;
                return;
            }
            return this.#entries[this.#index++] ?? null;
        });
        if (!callback) return result;
        result.then((value) => callback(null, value), callback);
    }
    read(callback) {
        return this.#request(false, callback);
    }
    close(callback) {
        return this.#request(true, callback);
    }
    readSync() {
        this.#check();
        return this.#entries[this.#index++] ?? null;
    }
    closeSync() {
        this.#check();
        this.#entries = null;
    }
    entries() {
        const dir = this;
        let finished = false;
        return {
            async next() {
                if (finished) return { done: true, value: undefined };
                const entry = await dir.read();
                if (entry !== null) return { done: false, value: entry };
                return this.return();
            },
            async return() {
                if (!finished) {
                    finished = true;
                    await dir[Symbol.asyncDispose]();
                }
                return { done: true, value: undefined };
            },
            [Symbol.asyncIterator]() {
                return this;
            },
        };
    }
    [Symbol.asyncIterator]() {
        return this.entries();
    }
    [Symbol.dispose]() {
        if (this.#entries) this.closeSync();
    }
    [Symbol.asyncDispose]() {
        return this.#entries ? this.close() : Promise.resolve();
    }
}
export function opendirSync(file, options) {
    const path = toPath(file);
    return new Dir(path, fs.readdirSync(path, dirOptions(options)));
}
export function opendir(file, options, callback) {
    if (typeof options === "function") {
        callback = options;
        options = undefined;
    }
    validateFunction(callback, "callback");
    const path = toPath(file);
    getBuiltin("fs")
        .promises.opendir(path, dirOptions(options))
        .then((dir) => callback(null, dir), callback);
}
