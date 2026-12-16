import { invalidArgValue, invalidArgType } from "../errors.js";
import {
    validateBoolean,
    validateObject,
    validateInteger,
    validateFunction,
} from "../validators.js";
import runtime from "njs:native/runtime";
import { mockModule } from "./module_mock.js";
import { MockTimers } from "./timers.js";
export function createMock() {
    const activeMocks = [];

    function makeMockFunction(original, implementation, methodName, restore, times) {
        if (times !== undefined) validateInteger(times, "options.times", 1);
        if (implementation !== undefined) validateFunction(implementation, "implementation");
        const calls = [];
        const results = [];
        const contexts = [];
        const once = new Map();
        let current = implementation === undefined ? original : implementation;

        function mockFunction(...args) {
            const call = {
                arguments: args,
                error: undefined,
                result: undefined,
                target: new.target ? original : undefined,
                this: new.target ? undefined : this,
            };
            calls.push(call);
            contexts.push(this);
            const index = calls.length - 1;
            const next = once.get(index) ?? current;
            once.delete(index);
            if (calls.length === times) mock.restore();
            try {
                const result = new.target
                    ? Reflect.construct(
                          next,
                          args,
                          new.target === mockFunction ? original : new.target
                      )
                    : typeof next === "function"
                      ? Reflect.apply(next, this, args)
                      : undefined;
                if (new.target) call.this = result;
                call.result = result;
                results.push({ type: "return", value: result });
                return result;
            } catch (error) {
                call.error = error;
                results.push({ type: "throw", value: error });
                throw error;
            }
        }

        const mock = {
            get calls() {
                return calls;
            },
            get results() {
                return results;
            },
            get contexts() {
                return contexts;
            },
            get lastCall() {
                return calls.length > 0 ? calls[calls.length - 1] : undefined;
            },
            callCount() {
                return calls.length;
            },
            mockImplementation(fn) {
                if (typeof fn !== "function") {
                    throw new TypeError("implementation must be a function");
                }
                current = fn;
                return this;
            },
            mockImplementationOnce(fn, onCall = calls.length) {
                validateInteger(onCall, "onCall", calls.length);
                if (typeof fn !== "function") {
                    throw new TypeError("implementation must be a function");
                }
                once.set(onCall, fn);
                return this;
            },
            resetCalls() {
                calls.length = 0;
                results.length = 0;
                contexts.length = 0;
                return this;
            },
            restore() {
                current = original;
                once.clear();
                if (typeof restore === "function") restore();
            },
        };
        if (typeof original === "function") {
            Object.defineProperties(mockFunction, {
                name: { value: original.name, configurable: true },
                length: { value: original.length, configurable: true },
            });
            if (original.prototype) mockFunction.prototype = original.prototype;
        }
        if (methodName !== undefined) mock.methodName = methodName;
        Object.defineProperty(mockFunction, "mock", {
            configurable: true,
            value: mock,
        });
        activeMocks.push(mock);
        return mockFunction;
    }

    function descriptor(target, name, key) {
        if (typeof name !== "string" && typeof name !== "symbol")
            throw invalidArgType(key, ["string", "symbol"], name);
        if (target === null || (typeof target !== "object" && typeof target !== "function"))
            throw invalidArgType("object", ["object", "function"], target);
        for (let proto = target; proto; proto = Object.getPrototypeOf(proto)) {
            const desc = Object.getOwnPropertyDescriptor(proto, name);
            if (desc) return desc;
        }
    }
    function method(target, name, implementation, options, kind) {
        if (
            typeof implementation === "object" &&
            implementation !== null &&
            options === undefined
        ) {
            options = implementation;
            implementation = undefined;
        }
        if (options === undefined) options = {};
        validateObject(options, "options");
        const { getter = kind === "getter", setter = kind === "setter", times } = options;
        validateBoolean(getter, "options.getter");
        validateBoolean(setter, "options.setter");
        if (kind && options[kind] === false)
            throw invalidArgValue("options." + kind, false, "cannot be false");
        if (getter && setter)
            throw invalidArgValue("options.setter", setter, "cannot be used with 'options.getter'");
        const desc = descriptor(target, name, "methodName");
        const field = getter ? "get" : setter ? "set" : "value";
        const original = desc?.[field];
        if (typeof original !== "function")
            throw invalidArgValue("methodName", original, "must be a method");
        if (!desc.configurable && !desc.writable && Object.hasOwn(target, name))
            throw new TypeError("Cannot redefine property: " + String(name));
        const spy = makeMockFunction(
            original,
            implementation,
            name,
            () => Object.defineProperty(target, name, desc),
            times
        );
        Object.defineProperty(target, name, {
            ...desc,
            configurable: !Object.hasOwn(target, name) || desc.configurable,
            [field]: spy,
        });
        return spy;
    }
    const mock = {
        fn(original, implementation, options) {
            if (typeof original === "object" && original !== null && implementation === undefined) {
                options = original;
                original = undefined;
            }
            if (
                typeof implementation === "object" &&
                implementation !== null &&
                options === undefined
            ) {
                options = implementation;
                implementation = undefined;
            }
            if (options !== undefined) validateObject(options, "options");
            if (original === undefined) original = function original() {};
            validateFunction(original, "original");
            return makeMockFunction(original, implementation, undefined, undefined, options?.times);
        },
        method(target, name, implementation, options) {
            return method(target, name, implementation, options);
        },
        getter(target, name, implementation, options) {
            return method(target, name, implementation, options, "getter");
        },
        setter(target, name, implementation, options) {
            return method(target, name, implementation, options, "setter");
        },
        property(target, name, value) {
            const desc = descriptor(target, name, "propertyName");
            if (!desc || !("value" in desc))
                throw invalidArgValue("propertyName", name, "is not a property of the object");
            let current = arguments.length < 3 ? desc.value : value;
            const accesses = [],
                once = new Map();
            const own = Object.hasOwn(target, name);
            function record(type, value) {
                accesses.push({ __proto__: null, type, value, stack: new Error() });
            }
            const state = {
                get accesses() {
                    return accesses.slice();
                },
                accessCount() {
                    return accesses.length;
                },
                resetAccesses() {
                    accesses.length = 0;
                },
                mockImplementation(value) {
                    current = value;
                    record("set", value);
                },
                mockImplementationOnce(value, onAccess = accesses.length) {
                    validateInteger(onAccess, "onAccess", accesses.length);
                    once.set(onAccess, value);
                },
                restore() {
                    if (own) Object.defineProperty(target, name, desc);
                    else delete target[name];
                },
            };
            Object.defineProperty(target, name, {
                configurable: true,
                enumerable: desc.enumerable,
                get() {
                    const index = accesses.length;
                    const value = once.has(index) ? once.get(index) : current;
                    once.delete(index);
                    record("get", value);
                    return value;
                },
                set(value) {
                    if (!desc.writable)
                        throw invalidArgValue("propertyName", name, "is not writable");
                    state.mockImplementation(value);
                },
            });
            activeMocks.push(state);
            return { mock: state };
        },

        reset() {
            for (const item of activeMocks.splice(0).reverse()) {
                item.restore();
            }
            mock.timers.reset();
        },

        restoreAll() {
            this.reset();
        },

        timers: new MockTimers(),
    };

    if (runtime.moduleMocks)
        mock.module = function module(specifier, options) {
            const handle = mockModule(specifier, options);
            activeMocks.push(handle);
            return handle;
        };
    return mock;
}
