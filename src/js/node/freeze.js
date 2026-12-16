import { getBuiltin } from "../registry.js";
import { singleton } from "./console/global.js";

// Prototype methods must still be shadowable by derived objects.
function enableOverrides(proto) {
    for (const key of Reflect.ownKeys(proto)) {
        const desc = Object.getOwnPropertyDescriptor(proto, key);
        if (!desc.configurable || !desc.writable) continue;
        const value = desc.value;
        function getter() {
            return value;
        }
        Object.defineProperty(getter, "value", { value });
        Object.defineProperty(proto, key, {
            configurable: true,
            enumerable: desc.enumerable,
            get: getter,
            set(next) {
                if (this === proto)
                    throw new TypeError("Cannot assign to read only property " + String(key));
                Object.defineProperty(this, key, {
                    value: next,
                    writable: true,
                    enumerable: true,
                    configurable: true,
                });
            },
        });
    }
}

export function freezeIntrinsics() {
    // Materialize the console's lazy descriptors before they become non-configurable.
    if (globalThis.console === singleton) getBuiltin("console");
    const prototypes = new Set();
    const pending = [JSON, Math, Reflect, Intl, globalThis.Atomics];
    for (const ctor of [
        Object,
        Function,
        Boolean,
        Symbol,
        Number,
        BigInt,
        String,
        RegExp,
        Date,
        Array,
        Map,
        Set,
        WeakMap,
        WeakSet,
        Promise,
        Error,
        EvalError,
        RangeError,
        ReferenceError,
        SyntaxError,
        TypeError,
        URIError,
        AggregateError,
        ArrayBuffer,
        DataView,
        Int8Array,
        Uint8Array,
        Uint8ClampedArray,
        Int16Array,
        Uint16Array,
        Int32Array,
        Uint32Array,
        Float32Array,
        Float64Array,
        BigInt64Array,
        BigUint64Array,
        globalThis.WeakRef,
        globalThis.FinalizationRegistry,
        globalThis.SharedArrayBuffer,
        globalThis.Iterator,
        Object.getPrototypeOf(Uint8Array),
        Object.getPrototypeOf(async function () {}).constructor,
        Object.getPrototypeOf(function* () {}).constructor,
        Object.getPrototypeOf(async function* () {}).constructor,
    ]) {
        if (ctor) {
            prototypes.add(ctor.prototype);
            pending.push(ctor);
        }
    }
    for (const iter of [
        [][Symbol.iterator](),
        ""[Symbol.iterator](),
        new Map().keys(),
        new Set().keys(),
        (function* () {})(),
        (async function* () {})(),
    ]) {
        const proto = Object.getPrototypeOf(iter);
        prototypes.add(proto);
        pending.push(proto);
    }
    for (const proto of prototypes) enableOverrides(proto);
    if (globalThis.console) Object.freeze(globalThis.console);
    const seen = new Set();
    while (pending.length) {
        const value = pending.pop();
        if (
            value === null ||
            (typeof value !== "object" && typeof value !== "function") ||
            seen.has(value)
        )
            continue;
        seen.add(value);
        pending.push(Object.getPrototypeOf(value));
        for (const key of Reflect.ownKeys(value)) {
            const desc = Object.getOwnPropertyDescriptor(value, key);
            pending.push(desc.value, desc.get, desc.set);
        }
        Object.freeze(value);
    }
}
