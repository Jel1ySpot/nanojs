// Intrinsics for values without a public QuickJS C accessor. The anchor is
// weakly keyed, including for frozen objects and non-extensible proxies.
import runtime from "njs:native/runtime";
import { markedUntransferable } from "../clone_state.js";
const anchors = new WeakMap();
const deref = Function.call.bind(WeakRef.prototype.deref);
const get = Function.call.bind(WeakMap.prototype.get);
const set = Function.call.bind(WeakMap.prototype.set);
const keyFor = Symbol.keyFor;
const weak = WeakRef;
const objectKeys = Reflect.ownKeys;
const descriptor = Object.getOwnPropertyDescriptor;
const prototype = Object.getPrototypeOf;

export function addonFunction(dispatch) {
    return function (...args) {
        return dispatch(this, new.target, ...args);
    };
}

Object.assign(addonFunction, {
    anchor(value, token) {
        const entries = get(anchors, value);
        if (entries) entries.push(token);
        else set(anchors, value, [token]);
    },
    weak(value) {
        if (typeof value === "symbol" && keyFor(value) !== undefined) return value;
        return new weak(value);
    },
    deref(value) {
        return typeof value === "symbol" ? value : deref(value);
    },
    keys(value, own, filter, stringify) {
        const keys = new Set();
        const result = [];
        for (let obj = value; obj; obj = own ? null : prototype(obj)) {
            for (const name of objectKeys(obj)) {
                if (keys.has(name)) continue;
                keys.add(name);
                if (typeof name === "symbol" ? filter & 16 : filter & 8) continue;
                if (filter & 7) {
                    const d = descriptor(obj, name);
                    if (
                        !d ||
                        (filter & 1 && !d.writable) ||
                        (filter & 2 && !d.enumerable) ||
                        (filter & 4 && !d.configurable)
                    )
                        continue;
                }
                const index =
                    typeof name === "string" &&
                    String(name >>> 0) === name &&
                    name !== "4294967295";
                result.push(index && !stringify ? Number(name) : name);
            }
        }
        return result;
    },
    asyncInit(obj, name) {
        return runtime.load("node/async_hooks.js").addonHooks.init(obj, name);
    },
    asyncEnter(frame) {
        return runtime.load("node/async_hooks.js").addonHooks.enter(frame);
    },
    asyncLeave(prior) {
        return runtime.load("node/async_hooks.js").addonHooks.leave(prior);
    },
    asyncDestroy(frame) {
        return runtime.load("node/async_hooks.js").addonHooks.destroy(frame);
    },
    protect(value) {
        markedUntransferable.add(value);
    },
    shared(length) {
        return new SharedArrayBuffer(length);
    },
    isShared(value) {
        return typeof SharedArrayBuffer === "function" && value instanceof SharedArrayBuffer;
    },
    arrayBuffer(length) {
        return new ArrayBuffer(length);
    },
    detached(value) {
        return value.detached;
    },
    buffer(value, offset, length) {
        return Buffer.from(value, offset, length);
    },
    dataView(value, offset, length) {
        return new DataView(value, offset, length);
    },
    isView(value) {
        return ArrayBuffer.isView(value) && value instanceof DataView;
    },
    viewInfo(value) {
        const prop = (name) => Reflect.apply(descriptor(DataView.prototype, name).get, value, []);
        return [prop("buffer"), prop("byteOffset"), prop("byteLength")];
    },
    freeze: Object.freeze,
    seal: Object.seal,
    symbol: Symbol,
    symbolFor: Symbol.for,
    dateValue: Function.call.bind(Date.prototype.getTime),
    bigint: BigInt,
    hex(value) {
        return (value < 0n ? -value : value).toString(16);
    },
    negative(value) {
        return value < 0n;
    },
    negate(value) {
        return -value;
    },
});
