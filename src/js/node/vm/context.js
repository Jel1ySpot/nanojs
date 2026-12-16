import { importer, validateImporter } from "./imports.js";
import native from "njs:native/vm";
import { configurePrototype } from "../prototype.js";
import { contextHandles, checkSandbox, contextOptions } from "./options.js";
export const DONT_CONTEXTIFY = Symbol("vm_context_no_contextify");
const finalizer = new FinalizationRegistry((handle) => native.destroyContext(handle));

// Use the original sandbox for descriptors and mutations, including writes from async callbacks.
function contextify(sandbox, intrinsics) {
    const proxy = new Proxy(sandbox, {
        has(target, key) {
            return Object.hasOwn(target, key) || Reflect.has(intrinsics, key);
        },
        get(target, key, receiver) {
            const value = Reflect.has(target, key)
                ? Reflect.get(target, key, receiver)
                : Reflect.get(intrinsics, key, receiver);
            if (value === target || value === intrinsics) {
                const desc = Reflect.getOwnPropertyDescriptor(target, key);
                if (desc && !desc.configurable && desc.writable === false) return value;
                return proxy;
            }
            return value;
        },
        set(target, key, value) {
            if (!Reflect.has(target, key)) {
                const desc = Reflect.getOwnPropertyDescriptor(intrinsics, key);
                if (desc && desc.writable === false) return false;
            }
            return Reflect.set(target, key, value === proxy ? target : value, target);
        },
        getOwnPropertyDescriptor(target, key) {
            const own = Reflect.getOwnPropertyDescriptor(target, key);
            if (own || !Reflect.isExtensible(target)) return own;
            const desc = Reflect.getOwnPropertyDescriptor(intrinsics, key);
            if (desc) {
                desc.configurable = true;
                desc.enumerable = false;
                if (desc.value === intrinsics) desc.value = proxy;
            }
            return desc;
        },
        ownKeys(target) {
            const keys = Reflect.ownKeys(target);
            if (!Reflect.isExtensible(target)) return keys;
            const names = new Set(keys);
            for (const key of Reflect.ownKeys(intrinsics)) if (!names.has(key)) keys.push(key);
            return keys;
        },
        deleteProperty(target, key) {
            if (Reflect.getOwnPropertyDescriptor(target, key))
                return Reflect.deleteProperty(target, key);
            return Reflect.deleteProperty(intrinsics, key);
        },
        preventExtensions() {
            return false;
        },
    });
    return proxy;
}
export function createContext(contextObject = {}, options) {
    const { codeGeneration, microtaskMode, importModuleDynamically } = contextOptions(options);
    validateImporter(importModuleDynamically);
    const bare = contextObject === DONT_CONTEXTIFY;
    if (!bare) {
        checkSandbox(contextObject);
        if (contextHandles.has(contextObject)) return contextObject;
    }
    const handle = native.createContext(codeGeneration?.wasm !== false);
    try {
        const global = native.contextGlobal(handle);
        configurePrototype(global);
        for (const key of ["performance", "queueMicrotask", "InternalError", "btoa", "atob"])
            Reflect.deleteProperty(global, key);
        if (!Object.hasOwn(global, "console"))
            Object.defineProperty(global, "console", {
                get() {
                    return globalThis.console;
                },
                configurable: true,
            });
        if (bare) contextObject = global;
        native.configureContext(
            handle,
            bare ? undefined : contextify(contextObject, global),
            codeGeneration?.strings === false,
            microtaskMode === "afterEvaluate",
            importer(importModuleDynamically, () => contextObject)
        );
        contextHandles.set(contextObject, handle);
        finalizer.register(contextObject, handle);
        return contextObject;
    } catch (error) {
        native.destroyContext(handle);
        throw error;
    }
}
