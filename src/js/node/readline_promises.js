(function registerReadlinePromises() {
"use strict";

// Promise facade over node:readline. It reuses the callback module's
// Interface, including its byte-stream parsing and terminal line editor; only
// question() gains promise settlement and AbortSignal cancellation.
//
// `Readline` is the action-queue writer added by Node 24. It is exposed only
// because this module implements its real queue/commit/rollback semantics;
// cursor helpers are methods on that class rather than module exports.

const register = globalThis.__njs_register_builtin;
const getBuiltin = globalThis.__njs_get_builtin;
if (typeof register !== "function" || typeof getBuiltin !== "function") {
    throw new Error("nanojs:node:readline/promises requires the built-in registry");
}

const readline = getBuiltin("node:readline");
const BaseInterface = readline && readline.Interface;
if (typeof BaseInterface !== "function") {
    throw new Error("nanojs:node:readline/promises requires node:readline.Interface");
}

const nextTick = typeof globalThis.process === "object" &&
    globalThis.process !== null &&
    typeof globalThis.process.nextTick === "function"
    ? globalThis.process.nextTick.bind(globalThis.process)
    : (callback) => queueMicrotask(callback);

function invalidArgType(name, expected, value) {
    const error = new TypeError(
        "The \"" + name + "\" argument must be of type " + expected +
        ". Received " + (value === null ? "null" : typeof value),
    );
    error.code = "ERR_INVALID_ARG_TYPE";
    return error;
}

function outOfRange(name, range, value) {
    const error = new RangeError(
        "The value of \"" + name + "\" is out of range. It must be " + range +
        ". Received " + String(value),
    );
    error.code = "ERR_OUT_OF_RANGE";
    return error;
}

function useAfterClose() {
    const error = new Error("readline was closed");
    error.code = "ERR_USE_AFTER_CLOSE";
    return error;
}

function validateInteger(value, name, min, max) {
    if (typeof value !== "number") throw invalidArgType(name, "number", value);
    if (!Number.isInteger(value)) throw outOfRange(name, "an integer", value);
    if (min !== undefined && (value < min || value > max)) {
        throw outOfRange(name, ">= " + min + " && <= " + max, value);
    }
}

class Interface extends BaseInterface {
    question(query, options) {
        const target = this;
        return new Promise((resolve, reject) => {
            if (target.closed) {
                reject(useAfterClose());
                return;
            }
            try {
                // The base queue owns prompt output, close rejection, and
                // AbortSignal cleanup. Supplying both resolve and reject
                // keeps a cancelled or closed question from hanging.
                target._enqueueQuestion(query, options, null, resolve, reject);
            } catch (error) {
                reject(error);
            }
        });
    }
}

const readlineState = new WeakMap();

function stateOf(target) {
    const state = readlineState.get(target);
    if (!state) throw invalidArgType("this", "Readline", target);
    return state;
}

function enqueueAction(target, data) {
    const state = stateOf(target);
    if (state.autoCommit) {
        nextTick(() => state.stream.write(data));
    } else {
        state.todo.push(data);
    }
}

class Readline {
    constructor(stream, options = undefined) {
        if (!stream || typeof stream.write !== "function") {
            throw invalidArgType("stream", "stream.Writable", stream);
        }
        let autoCommit = false;
        if (options !== undefined && options !== null) {
            if (options.autoCommit !== undefined && options.autoCommit !== null) {
                if (typeof options.autoCommit !== "boolean") {
                    throw invalidArgType("options.autoCommit", "boolean", options.autoCommit);
                }
                autoCommit = options.autoCommit;
            }
        }
        readlineState.set(this, { stream, autoCommit, todo: [] });
    }

    cursorTo(x, y = undefined) {
        validateInteger(x, "x");
        if (y !== undefined && y !== null) validateInteger(y, "y");
        const data = y === undefined || y === null
            ? "\x1b[" + (x + 1) + "G"
            : "\x1b[" + (y + 1) + ";" + (x + 1) + "H";
        enqueueAction(this, data);
        return this;
    }

    moveCursor(dx, dy) {
        if (dx || dy) {
            validateInteger(dx, "dx");
            validateInteger(dy, "dy");
            let data = "";
            if (dx < 0) data += "\x1b[" + (-dx) + "D";
            else if (dx > 0) data += "\x1b[" + dx + "C";
            if (dy < 0) data += "\x1b[" + (-dy) + "A";
            else if (dy > 0) data += "\x1b[" + dy + "B";
            if (data !== "") enqueueAction(this, data);
        }
        return this;
    }

    clearLine(dir) {
        validateInteger(dir, "dir", -1, 1);
        enqueueAction(this, dir < 0 ? "\x1b[1K" : dir > 0 ? "\x1b[0K" : "\x1b[2K");
        return this;
    }

    clearScreenDown() {
        enqueueAction(this, "\x1b[0J");
        return this;
    }

    commit() {
        const state = stateOf(this);
        return new Promise((resolve, reject) => {
            try {
                state.stream.write(state.todo.join(""), resolve);
                state.todo = [];
            } catch (error) {
                reject(error);
            }
        });
    }

    rollback() {
        stateOf(this).todo = [];
        return this;
    }
}

function createInterface(input, output, terminal, historySize) {
    return new Interface(input, output, terminal, historySize);
}

const readlinePromises = {
    Interface,
    Readline,
    createInterface,
};

// Node exposes the promise module as readline.promises on the callback
// module while keeping the two module objects distinct.
readline.promises = readlinePromises;

register("node:readline/promises", readlinePromises);
})();
