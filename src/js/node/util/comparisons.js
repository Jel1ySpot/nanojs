import bridge from "njs:native/registry";
import { isKeyObject, equalKeys } from "../key_object.js";
import { cryptoKeyStates } from "../../web_platform.js";

const has = Object.hasOwn;
const tag = Object.prototype.toString;
const enumerable = Object.prototype.propertyIsEnumerable;
const typedKind = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(Uint8Array.prototype),
    Symbol.toStringTag
).get;
const unbox = new Map(
    [Number, String, Boolean, BigInt, Symbol].map((type) => [
        `[object ${type.name}]`,
        type.prototype.valueOf,
    ])
);
const index = (key) => typeof key === "string" && String(key >>> 0) === key && key !== "4294967295";

function keys(value, strict, indexed) {
    if (indexed && bridge.plainTypedArray(value)) return [];
    const names = Object.keys(value);
    const result = !indexed
        ? names
        : ArrayBuffer.isView(value) && names.length === value.length
          ? []
          : names.filter((key) => !index(key));
    if (strict)
        for (const symbol of Object.getOwnPropertySymbols(value)) {
            if (enumerable.call(value, symbol)) result.push(symbol);
        }
    return result;
}

function bytes(view) {
    return ArrayBuffer.isView(view)
        ? new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
        : new Uint8Array(view);
}

function sequence(actual, expected, state) {
    if (actual.length < expected.length) return false;
    let cursor = 0;
    for (const value of expected) {
        while (cursor < actual.length && !compare(actual[cursor], value, state)) cursor++;
        if (cursor++ === actual.length) return false;
    }
    return true;
}

function entries(actual, expected, map, state) {
    if (state.partial ? actual.size < expected.size : actual.size !== expected.size) return false;
    const remaining = new Set(actual.keys());
    const equalValue = (a, b) => !map || compare(actual.get(a), expected.get(b), state);
    for (const key of expected.keys()) {
        if (remaining.has(key) && equalValue(key, key)) {
            remaining.delete(key);
            continue;
        }
        let matched = false;
        for (const other of remaining) {
            if (compare(other, key, state) && equalValue(other, key)) {
                remaining.delete(other);
                matched = true;
                break;
            }
        }
        if (!matched) return false;
    }
    return true;
}

function kind(value) {
    if (Array.isArray(value)) return "[object Array]";
    if (ArrayBuffer.isView(value)) return typedKind.call(value) ?? "DataView";
    if (Error.isError(value) || value instanceof Error) return "[object Error]";
    const name = tag.call(value);
    if (name === "[object Array]" || name === "[object Error]") return "Object";
    return name;
}

function intrinsicEqual(get, a, b) {
    try {
        return Object.is(get.call(a), get.call(b));
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return false;
    }
}

function objects(a, b, state) {
    const { strict, partial, skipPrototype } = state;
    if (
        strict &&
        !partial &&
        !skipPrototype &&
        Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)
    )
        return false;
    if (
        a === globalThis ||
        b === globalThis ||
        a === globalThis.process ||
        b === globalThis.process
    )
        return false;
    const type = kind(a);
    if (type !== kind(b)) return false;
    if (isKeyObject(a) || isKeyObject(b)) return equalKeys(a, b);
    if (cryptoKeyStates.has(a) || cryptoKeyStates.has(b)) {
        if (!cryptoKeyStates.has(a) || !cryptoKeyStates.has(b)) return false;
        if (!compare(cryptoKeyStates.get(a), cryptoKeyStates.get(b), state)) return false;
    }
    let indexed = false;
    if (unbox.has(type)) {
        if (!intrinsicEqual(unbox.get(type), a, b)) return false;
    } else if (Array.isArray(a)) {
        if (partial) {
            if (a.length < b.length) return false;
            // Sparse arrays can have billions of holes but only a few entries.
            const ai = Object.keys(a).filter(index),
                bi = Object.keys(b).filter(index);
            if (bi.length !== b.length || ai.length !== a.length) {
                if (
                    !sequence(
                        ai.map((k) => a[k]),
                        bi.map((k) => b[k]),
                        state
                    )
                )
                    return false;
            } else if (!sequence(a, b, state)) return false;
            indexed = true;
        } else if (a.length !== b.length) return false;
    } else if (
        ArrayBuffer.isView(a) ||
        type === "[object ArrayBuffer]" ||
        type === "[object SharedArrayBuffer]"
    ) {
        indexed = ArrayBuffer.isView(a);
        if (partial && a.byteLength !== b.byteLength) {
            const numeric = indexed && type !== "DataView";
            if (!sequence(numeric ? a : bytes(a), numeric ? b : bytes(b), state)) return false;
        } else if (!strict && type.startsWith("Float")) {
            if (a.length !== b.length) return false;
            for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
        } else if (a.byteLength !== b.byteLength || !bridge.equalBytes(bytes(a), bytes(b)))
            return false;
    } else
        switch (type) {
            case "[object Date]":
                if (!intrinsicEqual(Date.prototype.getTime, a, b)) return false;
                break;
            case "[object RegExp]":
                if (
                    !intrinsicEqual(
                        Object.getOwnPropertyDescriptor(RegExp.prototype, "source").get,
                        a,
                        b
                    ) ||
                    a.flags !== b.flags ||
                    a.lastIndex !== b.lastIndex
                )
                    return false;
                break;
            case "[object Map]":
            case "[object Set]":
                if (!entries(a, b, type === "[object Map]", state)) return false;
                break;
            case "[object Error]":
                if (
                    a.name !== b.name ||
                    ((!partial || has(b, "message")) && a.message !== b.message)
                )
                    return false;
                for (const key of ["cause", "errors"]) {
                    if (partial && !has(b, key)) continue;
                    if (
                        has(a, key) !== has(b, key) ||
                        (has(b, key) && !compare(a[key], b[key], state))
                    )
                        return false;
                }
                break;
            case "[object URL]":
                if (a.href !== b.href) return false;
                break;
            case "[object WeakMap]":
            case "[object WeakSet]":
                return false;
            case "[object Promise]":
                if (bridge.isPromise(a) || (!bridge.isProxy(a) && !bridge.isProxy(b))) return false;
                break;
        }
    const expected = keys(b, strict, indexed);
    if (!partial && expected.length !== keys(a, strict, indexed).length) return false;
    for (const key of expected) if (!enumerable.call(a, key)) return false;
    for (const key of expected) if (!compare(a[key], b[key], state)) return false;
    return true;
}

function compare(a, b, state) {
    if (Object.is(a, b)) return true;
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
        return (
            !state.strict &&
            (a === null || typeof a !== "object") &&
            (b === null || typeof b !== "object") &&
            a == b
        );
    }
    const active = (state.active ??= new Map());
    const previous = active.get(a);
    if (previous === b) return true;
    if (previous !== undefined) return false;
    const reverse = (state.reverse ??= new Map());
    if (reverse.has(b)) return false;
    active.set(a, b);
    reverse.set(b, a);
    try {
        return objects(a, b, state);
    } finally {
        active.delete(a);
        reverse.delete(b);
    }
}

export function deepEqual(actual, expected, strict = true, skipPrototype = false) {
    return compare(actual, expected, { strict, skipPrototype, partial: false });
}

export function partialEqual(actual, expected) {
    return compare(actual, expected, { strict: true, partial: true });
}
