import { ERRNO_TABLE, invalidArgValue, codedError } from "./errors.js";
import { formatters } from "./util/format.js";
import { MIMEType, MIMEParams } from "./util/mime.js";
import { parseArgs } from "./util/parse_args.js";
import { parseEnv } from "./util/env.js";
import { INSPECT_COLORS, styleText, stripVTControlCharacters } from "./util/styles.js";
import { callbackify, promisify, promisifyCustom, inherits } from "./util/functions.js";
import { validateString } from "./validators.js";
import { deepEqual, partialEqual } from "./util/comparisons.js";
import { expanded } from "./util/expanded.js";
import { getCallSites } from "./util/call_sites.js";
import registry from "njs:native/registry";
import runtime from "njs:native/runtime";
import nativeTimers from "njs:native/timers";

import { transferableSignals } from "../clone_state.js";
import { isKeyObject } from "./key_object.js";
import webPlatform, { isCryptoKey } from "../web_platform.js";
import { getBuiltin } from "../registry.js";

const objectKeys = Object.keys;
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const tagOf = (value) => Object.prototype.toString.call(value);
const inspectCustom = Symbol.for("nodejs.util.inspect.custom");

function isObjectLike(value) {
    return value !== null && (typeof value === "object" || typeof value === "function");
}

function enumerableKeys(value) {
    const keys = Object.keys(value);
    const symbols = Object.getOwnPropertySymbols(value);
    for (let i = 0; i < symbols.length; i++) {
        const symbol = symbols[i];
        if (Object.prototype.propertyIsEnumerable.call(value, symbol)) keys.push(symbol);
    }
    return keys;
}

function circularMarker(context, value) {
    let id = context.seen.get(value);
    if (id === undefined) {
        id = ++context.counter;
        context.seen.set(value, id);
        return null;
    }
    context.references.add(value);
    return "[Circular *" + id + "]";
}

function truncateString(value, options) {
    const limit = options.maxStringLength;
    if (typeof limit === "number" && limit >= 0 && value.length > limit) {
        return value.slice(0, limit) + "... " + (value.length - limit) + " more characters";
    }
    return value;
}

function quoteString(value, options) {
    value = truncateString(value, options);
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
    let output = quote;
    for (const character of value) {
        const code = character.codePointAt(0);
        if (character === quote) output += "\\" + quote;
        else if (character === "\\") output += "\\\\";
        else if (character === "\n") output += "\\n";
        else if (character === "\r") output += "\\r";
        else if (character === "\t") output += "\\t";
        else if (character === "\b") output += "\\b";
        else if (character === "\f") output += "\\f";
        else if (code < 0x20 || code === 0x7f) {
            output += "\\x" + code.toString(16).padStart(2, "0");
        } else {
            output += character;
        }
    }
    return output + quote;
}

function formatKey(key, options) {
    if (typeof key === "symbol") return String(key);
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return key;
    return quoteString(key, options);
}

function formatNumber(value) {
    if (Object.is(value, -0)) return "-0";
    return String(value);
}

function inspect(value, options) {
    const defaults =
        inspect.defaultOptions && typeof inspect.defaultOptions === "object"
            ? inspect.defaultOptions
            : {};
    if (options === null || options === undefined) {
        options = Object.assign({}, defaults);
    } else if (typeof options === "boolean") {
        options = Object.assign({}, defaults, { showHidden: options });
    } else if (typeof options === "object") {
        options = Object.assign({}, defaults, options);
    } else {
        options = Object.assign({}, defaults);
    }

    if (options.compact === false) return expanded(value, options, inspect);
    const context = {
        seen: new Map(),
        references: new Set(),
        functionCount: 0,
        counter: 0,
        visits: 0,
        options,
        depthLimit:
            options.depth === null
                ? Infinity
                : typeof options.depth === "number"
                  ? options.depth
                  : 2,
        maxArrayLength:
            options.maxArrayLength === null
                ? Infinity
                : typeof options.maxArrayLength === "number"
                  ? options.maxArrayLength
                  : 100,
        maxStringLength:
            options.maxStringLength === null
                ? Infinity
                : typeof options.maxStringLength === "number"
                  ? options.maxStringLength
                  : 10000,
        sorted: options.sorted === true,
        showHidden: options.showHidden === true,
        getters: options.getters === true,
        customInspect: options.customInspect !== false,
    };

    const style = (text, kind) => {
        if (!options.colors) return text;
        const codes = INSPECT_COLORS[INSPECT_STYLES[kind]];
        return codes ? "\x1b[" + codes[0] + "m" + text + "\x1b[" + codes[1] + "m" : text;
    };
    function group(current, depth, prefix, parts, bracket = false) {
        const reference = context.references.has(current)
            ? "<ref *" + context.seen.get(current) + "> "
            : "";
        const begin = reference + prefix + (bracket ? "[" : "{"),
            end = bracket ? "]" : "}";
        if (!parts.length) return begin + end;
        const flat = begin + " " + parts.join(", ") + " " + end;
        if (!flat.includes("\n") && flat.length + depth * 2 + 2 < (options.breakLength ?? 80))
            return flat;
        const indent = "  ".repeat(depth);
        return (
            begin + "\n" + indent + "  " + parts.join(",\n" + indent + "  ") + "\n" + indent + end
        );
    }
    function formatWithDepth(current, depth) {
        if (depth > 100 || ++context.visits > 100000) return "[Object]";
        if (current === null) return style("null", "null");
        const kind = typeof current;
        if (kind === "undefined") return style("undefined", kind);
        if (kind === "string") return style(quoteString(current, context), kind);
        if (kind === "number")
            return options.colors
                ? "\x1b[33m" + formatNumber(current) + "\x1b[39m"
                : formatNumber(current);
        if (kind === "bigint") return style(String(current) + "n", kind);
        if (kind === "boolean") return style(String(current), kind);
        if (kind === "symbol") return style(String(current), kind);
        if (registry.isProxy(current)) {
            let target;
            try {
                target = registry.proxyField(current, false);
            } catch (error) {
                if (error instanceof TypeError) return "<Revoked Proxy>";
                throw error;
            }
            if (!options.showProxy) return formatWithDepth(target, depth);
            const marker = circularMarker(context, current);
            if (marker) return marker;
            try {
                return group(
                    current,
                    depth,
                    "Proxy ",
                    [
                        formatWithDepth(target, depth + 1),
                        formatWithDepth(registry.proxyField(current, true), depth + 1),
                    ],
                    true
                );
            } finally {
                context.seen.delete(current);
            }
        }
        if (kind === "function") {
            const name = current.name ? ": " + current.name : " (anonymous)";
            const label = style("[Function" + name + "]", "special");
            if (
                !context.showHidden ||
                !current.prototype ||
                current.prototype.constructor !== current
            )
                return label;
            const id = ++context.functionCount;
            return group(current, depth, "<ref *" + id + "> " + label + " ", [
                "[length]: " + current.length,
                "[name]: " + quoteString(current.name, context),
                "[prototype]: { [constructor]: [Circular *" + id + "] }",
            ]);
        }
        if (!isObjectLike(current)) return String(current);

        if (tagOf(current) === "[object Module]" && Object.getPrototypeOf(current) === null) {
            const parts = [];
            for (const key of Object.getOwnPropertyNames(current)) {
                let item;
                try {
                    item = current[key];
                } catch (error) {
                    if (!(error instanceof ReferenceError)) throw error;
                    parts.push(key + ": <uninitialized>");
                    continue;
                }
                parts.push(key + ": " + formatWithDepth(item, depth + 1));
            }
            return "[Module: null prototype] { " + parts.join(", ") + " }";
        }
        if (context.customInspect && typeof current[inspectCustom] === "function") {
            const remaining = options.depth === null ? null : context.depthLimit - depth;
            const result = current[inspectCustom](remaining, options, inspect);
            if (typeof result === "string")
                return depth ? result.replaceAll("\n", "\n" + "  ".repeat(depth)) : result;
            if (result !== current) return formatWithDepth(result, depth);
        }

        const marker = circularMarker(context, current);
        if (marker) return marker;

        try {
            if (ArrayBuffer.isView(current) && !(current instanceof DataView)) {
                const name = current.constructor ? current.constructor.name : "TypedArray";
                if (current.length === 0) return name + "(0) []";
                const limit = Math.min(current.length, context.maxArrayLength);
                const parts = [];
                for (let index = 0; index < limit; index += 1) {
                    parts.push(formatWithDepth(current[index], depth + 1));
                }
                if (current.length > limit) {
                    parts.push("... " + (current.length - limit) + " more items");
                }
                return name + "(" + current.length + ") [ " + parts.join(", ") + " ]";
            }

            if (tagOf(current) === "[object Date]") {
                return isNaN(current.getTime()) ? "Invalid Date" : current.toISOString();
            }
            if (tagOf(current) === "[object RegExp]") return style(String(current), "regexp");
            if (current instanceof Error && !Error.isError(current))
                return "[" + Error.prototype.toString.call(current) + "]";
            if (tagOf(current) === "[object Error]") {
                const header = (current.name || "Error") + ": " + (current.message || "");
                const keys = enumerableKeys(current);
                if (keys.length === 0) {
                    const stack = current.stack;
                    return typeof stack === "string" && stack
                        ? stack.startsWith("    at ")
                            ? header + "\n" + stack
                            : stack
                        : header;
                }
                const parts = keys.map(
                    (key) =>
                        formatKey(key, context) + ": " + formatWithDepth(current[key], depth + 1)
                );
                return header + " { " + parts.join(", ") + " }";
            }
            if (
                current instanceof ArrayBuffer ||
                (typeof SharedArrayBuffer !== "undefined" && current instanceof SharedArrayBuffer)
            ) {
                const view = new Uint8Array(
                    current,
                    0,
                    Math.min(current.byteLength, context.maxArrayLength)
                );
                const hex = Array.from(view, (x) => x.toString(16).padStart(2, "0")).join(" ");
                return (
                    current.constructor.name +
                    " { [Uint8Contents]: <" +
                    hex +
                    ">, [byteLength]: " +
                    current.byteLength +
                    " }"
                );
            }
            if (current instanceof Map) {
                if (depth > context.depthLimit) return "[Map]";
                if (current.size === 0) return "Map(0) {}";
                const parts = [];
                let count = 0;
                for (const [key, entry] of current.entries()) {
                    if (count >= context.maxArrayLength) {
                        parts.push("... " + (current.size - count) + " more items");
                        break;
                    }
                    parts.push(
                        formatWithDepth(key, depth + 1) + " => " + formatWithDepth(entry, depth + 1)
                    );
                    count += 1;
                }
                return "Map(" + current.size + ") { " + parts.join(", ") + " }";
            }
            if (current instanceof Set) {
                if (depth > context.depthLimit) return "[Set]";
                if (current.size === 0) return "Set(0) {}";
                const parts = [];
                let count = 0;
                for (const entry of current.values()) {
                    if (count >= context.maxArrayLength) {
                        parts.push("... " + (current.size - count) + " more items");
                        break;
                    }
                    parts.push(formatWithDepth(entry, depth + 1));
                    count += 1;
                }
                return "Set(" + current.size + ") { " + parts.join(", ") + " }";
            }

            if (Array.isArray(current)) {
                if (depth > context.depthLimit) return "[Array]";
                const parts = [];
                let cursor = 0;
                const gap = (n) => {
                    if (n) parts.push("<" + n + " empty item" + (n === 1 ? "" : "s") + ">");
                };
                const extra = [];
                for (const key of objectKeys(current)) {
                    if (String(key >>> 0) !== key || Number(key) >= current.length) {
                        extra.push(key);
                        continue;
                    }
                    if (parts.length >= context.maxArrayLength) break;
                    gap(Number(key) - cursor);
                    parts.push(formatWithDepth(current[key], depth + 1));
                    cursor = Number(key) + 1;
                }
                if (cursor < current.length && parts.length >= context.maxArrayLength)
                    parts.push(
                        "... " +
                            (current.length - cursor) +
                            (current.length - cursor === 1 ? " more item" : " more items")
                    );
                else gap(current.length - cursor);
                if (context.showHidden) parts.push("[length]: " + current.length);
                for (const key of extra)
                    parts.push(
                        formatKey(key, context) + ": " + formatWithDepth(current[key], depth + 1)
                    );
                const name = current.constructor?.name;
                return group(
                    current,
                    depth,
                    name && name !== "Array" ? name + "(" + current.length + ") " : "",
                    parts,
                    true
                );
            }

            const tag = tagOf(current);
            if (current === Promise.prototype) return "Object [Promise] {}";
            if (tag === "[object Promise]") {
                const state = runtime.promiseDetails(current);
                return state.length
                    ? "Promise { " +
                          (state[0] ? "<rejected> " : "") +
                          formatWithDepth(state[1], depth + 1) +
                          " }"
                    : "Promise { <pending> }";
            }
            if (tag === "[object WeakMap]") return "WeakMap { <items unknown> }";
            if (tag === "[object WeakSet]") return "WeakSet { <items unknown> }";

            if (depth > context.depthLimit) {
                if (Object.getPrototypeOf(current) === null)
                    return "[Object: null prototype]" + (Object.keys(current).length ? "" : " {}");
                const name = current.constructor && current.constructor.name;
                return name && name !== "Object" ? "[" + name + "]" : "[Object]";
            }

            let keys = context.showHidden
                ? Object.getOwnPropertyNames(current)
                : objectKeys(current);
            if (context.showHidden) {
                for (const symbol of Object.getOwnPropertySymbols(current)) {
                    if (
                        context.showHidden ||
                        Object.prototype.propertyIsEnumerable.call(current, symbol)
                    ) {
                        keys.push(symbol);
                    }
                }
            } else {
                for (const symbol of Object.getOwnPropertySymbols(current)) {
                    if (Object.prototype.propertyIsEnumerable.call(current, symbol))
                        keys.push(symbol);
                }
            }
            if (context.sorted) {
                keys = keys
                    .slice()
                    .sort((left, right) => String(left).localeCompare(String(right)));
            }
            const parts = [];
            function property(key, descriptor, hidden) {
                const label = hidden ? "[" + String(key) + "]" : formatKey(key, context);
                let rendered;
                if (hasOwn(descriptor, "value"))
                    rendered = formatWithDepth(descriptor.value, depth + 1);
                else {
                    const accessor = descriptor.get
                        ? descriptor.set
                            ? "Getter/Setter"
                            : "Getter"
                        : "Setter";
                    rendered = "[" + accessor + "]";
                    if (context.getters && descriptor.get) {
                        try {
                            const value = Reflect.apply(descriptor.get, current, []);
                            const result = formatWithDepth(value, depth + 1);
                            rendered =
                                value !== null && typeof value === "object"
                                    ? rendered + " " + result
                                    : "[" + accessor + ": " + result + "]";
                        } catch (error) {
                            rendered =
                                "[" + accessor + ": <Inspection threw (" + error.message + ")>]";
                        }
                    }
                }
                parts.push(label + ": " + rendered);
            }
            for (const key of keys) {
                const descriptor = Object.getOwnPropertyDescriptor(current, key);
                if (descriptor) property(key, descriptor, !descriptor.enumerable);
            }
            const proto = Object.getPrototypeOf(current);
            if (context.showHidden && proto && proto !== Object.prototype) {
                for (const key of Object.getOwnPropertyNames(proto)) {
                    if (hasOwn(current, key)) continue;
                    const descriptor = Object.getOwnPropertyDescriptor(proto, key);
                    if (descriptor?.get) property(key, descriptor, true);
                }
            }
            const name = proto?.constructor?.name;
            const prefix =
                proto === null
                    ? "[" + (registry.detachedCtorName(current) || "Object") + ": null prototype] "
                    : name && name !== "Object"
                      ? name + " "
                      : "";
            return group(current, depth, prefix, parts);
        } finally {
            context.seen.delete(current);
        }
    }

    return formatWithDepth(value, 0);
}

const { format, formatWithOptions } = formatters(inspect);

function deprecate(fn, message, code) {
    if (typeof fn !== "function") {
        const error = new TypeError('The "fn" argument must be of type function');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (typeof message !== "string") {
        const error = new TypeError('The "msg" argument must be of type string');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (code !== undefined) validateString(code, "code");
    let warned = false;
    function deprecated(...args) {
        if (!warned) {
            warned = true;
            if (
                typeof process !== "undefined" &&
                process &&
                typeof process.emitWarning === "function"
            ) {
                if (code === undefined) {
                    process.emitWarning(message, "DeprecationWarning", deprecated);
                } else {
                    process.emitWarning(message, "DeprecationWarning", code, deprecated);
                }
            } else if (
                typeof process !== "undefined" &&
                process &&
                process.stderr &&
                typeof process.stderr.write === "function"
            ) {
                const label = code === undefined ? "" : "[" + code + "] ";
                process.stderr.write(
                    "(node:" +
                        String(process.pid) +
                        ") " +
                        label +
                        "DeprecationWarning: " +
                        message +
                        "\n"
                );
            }
        }
        if (new.target) return Reflect.construct(fn, args, new.target);
        return Reflect.apply(fn, this, args);
    }
    deprecated.prototype = fn.prototype;
    return deprecated;
}

const initialDebugEnv = runtime.debugEnv ?? globalThis.process?.env?.NODE_DEBUG ?? "";

function debuglogEnabled(section) {
    if (!initialDebugEnv) return false;
    for (const entry of String(initialDebugEnv).split(/[\s,]+/)) {
        if (!entry) continue;
        const candidate = entry.toUpperCase();
        if (
            candidate === section ||
            (candidate.includes("*") &&
                new RegExp(
                    "^" +
                        candidate
                            .split("*")
                            .map((part) => RegExp.escape(part))
                            .join(".*") +
                        "$"
                ).test(section))
        )
            return true;
    }
    return false;
}

function debuglog(section, callback) {
    if (typeof section !== "string") {
        const error = new TypeError('The "section" argument must be of type string');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (callback !== undefined && typeof callback !== "function") {
        const error = new TypeError('The "callback" argument must be of type function');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const label = section.toUpperCase();
    let enabled;
    let initialised = false;
    let callbackCalled = false;
    function debugImpl(...args) {
        if (!enabled) return;
        const identifier =
            typeof process !== "undefined" && process && process.pid !== undefined
                ? String(process.pid)
                : "0";
        const colors = process.env.FORCE_COLOR === "true" || Number(process.env.FORCE_COLOR) > 0;
        const text = formatWithOptions({ colors }, ...args);
        const line = label + " " + inspect(Number(identifier), { colors }) + ": " + text + "\n";
        if (
            typeof process !== "undefined" &&
            process &&
            process.stderr &&
            typeof process.stderr.write === "function"
        ) {
            process.stderr.write(line);
        }
    }
    function initialise() {
        if (initialised) return;
        initialised = true;
        enabled = debuglogEnabled(label);
        Object.defineProperty(debugImpl, "enabled", {
            enumerable: true,
            configurable: true,
            get() {
                return enabled;
            },
        });
    }
    function logger(...args) {
        if (!initialised) {
            initialise();
            if (callback && !callbackCalled) {
                callbackCalled = true;
                callback(debugImpl);
            }
        } else if (!enabled) {
            return undefined;
        }
        if (!enabled) return undefined;
        return debugImpl(...args);
    }
    Object.defineProperty(logger, "enabled", {
        enumerable: true,
        configurable: true,
        get() {
            initialise();
            return enabled;
        },
    });
    return logger;
}

function getSystemErrorName(err) {
    if (typeof err !== "number") {
        const error = new TypeError('The "err" argument must be of type number');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (!Number.isInteger(err) || err >= 0) {
        const error = new RangeError(
            'The value of "err" is out of range. It must be a negative integer. Received ' +
                String(err)
        );
        error.code = "ERR_OUT_OF_RANGE";
        throw error;
    }
    const entry = ERRNO_TABLE.get(err);
    return entry ? entry[0] : "Unknown system error " + String(err);
}

function getSystemErrorMap() {
    return new Map(ERRNO_TABLE);
}

function makeTypes() {
    const getter = (prototype, name) => {
        if (!prototype) return null;
        const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
        return descriptor && typeof descriptor.get === "function" ? descriptor.get : null;
    };
    const brand = (intrinsic, value) => {
        if (!isObjectLike(value)) return false;
        try {
            intrinsic.call(value);
            return true;
        } catch (_) {
            return false;
        }
    };

    const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
    const typedArrayTag = getter(typedArrayPrototype, Symbol.toStringTag);
    const typedArrayName = (value) => {
        if (!ArrayBuffer.isView(value) || typedArrayTag === null) return null;
        try {
            return typedArrayTag.call(value);
        } catch (_) {
            return null;
        }
    };

    const dataViewByteLength = getter(DataView.prototype, "byteLength");
    const arrayBufferByteLength = getter(ArrayBuffer.prototype, "byteLength");
    const sharedArrayBufferByteLength =
        typeof SharedArrayBuffer === "function"
            ? getter(SharedArrayBuffer.prototype, "byteLength")
            : null;
    const mapSize = getter(Map.prototype, "size");
    const setSize = getter(Set.prototype, "size");
    const weakMapHas = WeakMap.prototype.has;
    const weakSetHas = WeakSet.prototype.has;
    const dateGetTime = Date.prototype.getTime;
    const regexpSource = getter(RegExp.prototype, "source");
    const stringValueOf = String.prototype.valueOf;
    const numberValueOf = Number.prototype.valueOf;
    const booleanValueOf = Boolean.prototype.valueOf;
    const symbolValueOf = Symbol.prototype.valueOf;
    const bigintValueOf = typeof BigInt === "function" ? BigInt.prototype.valueOf : null;

    const functionSource = (value) => {
        if (typeof value !== "function") return null;
        try {
            return Function.prototype.toString.call(value);
        } catch (_) {
            return null;
        }
    };
    const isAsyncFunction = (value) => {
        const source = functionSource(value);
        return (
            source !== null &&
            /^async\b/.test(source) &&
            (!/^async\s*\(/.test(source) || source.includes("=>"))
        );
    };
    const isGeneratorFunction = (value) => {
        const source = functionSource(value);
        return source !== null && /^(?:async\s*)?(?:function\s*)?\*/.test(source);
    };

    const generatorPrototype = Object.getPrototypeOf(Object.getPrototypeOf((function* () {})()));
    const mapIteratorPrototype = Object.getPrototypeOf(new Map().entries());
    const setIteratorPrototype = Object.getPrototypeOf(new Set().values());

    const isArrayBuffer = (value) =>
        arrayBufferByteLength !== null && brand(arrayBufferByteLength, value);
    const isSharedArrayBuffer = (value) =>
        sharedArrayBufferByteLength !== null && brand(sharedArrayBufferByteLength, value);
    const isDataView = (value) => dataViewByteLength !== null && brand(dataViewByteLength, value);
    const isBoxedPrimitive = (value) =>
        isObjectLike(value) &&
        typeof value === "object" &&
        (brand(stringValueOf, value) ||
            brand(numberValueOf, value) ||
            brand(booleanValueOf, value) ||
            brand(symbolValueOf, value) ||
            (bigintValueOf !== null && brand(bigintValueOf, value)));

    const isPromise = registry.isPromise;
    const isProxy = registry.isProxy;

    const types = {
        isAnyArrayBuffer(value) {
            return isArrayBuffer(value) || isSharedArrayBuffer(value);
        },
        isArgumentsObject(value) {
            if (!isObjectLike(value) || typeof value !== "object") return false;
            if (tagOf(value) !== "[object Arguments]") return false;
            if (Object.getPrototypeOf(value) !== Object.prototype) return false;
            const length = Object.getOwnPropertyDescriptor(value, "length");
            if (
                !length ||
                length.enumerable !== false ||
                typeof length.value !== "number" ||
                !Number.isInteger(length.value) ||
                length.value < 0
            ) {
                return false;
            }
            // Strict arguments expose `callee` as a poisoned accessor; sloppy
            // arguments expose it as a non-enumerable data property.
            return Object.getOwnPropertyDescriptor(value, "callee") !== undefined;
        },
        isArrayBuffer,
        isArrayBufferView: ArrayBuffer.isView,
        isAsyncFunction,
        isBigInt64Array(value) {
            return typedArrayName(value) === "BigInt64Array";
        },
        isBigIntObject(value) {
            return bigintValueOf !== null && brand(bigintValueOf, value);
        },
        isBigUint64Array(value) {
            return typedArrayName(value) === "BigUint64Array";
        },
        isBooleanObject(value) {
            return brand(booleanValueOf, value);
        },
        isBoxedPrimitive,
        isCryptoKey,
        isDataView,
        isDate(value) {
            return brand(dateGetTime, value);
        },
        // QuickJS does not expose external values to JavaScript, so every
        // value reachable by user code is a non-external value.
        isExternal: () => false,
        isFloat16Array(value) {
            return typedArrayName(value) === "Float16Array";
        },
        isFloat32Array(value) {
            return typedArrayName(value) === "Float32Array";
        },
        isFloat64Array(value) {
            return typedArrayName(value) === "Float64Array";
        },
        isGeneratorFunction,
        isGeneratorObject(value) {
            if (!isObjectLike(value) || typeof value !== "object") return false;
            if (tagOf(value) !== "[object Generator]") return false;
            const prototype = Object.getPrototypeOf(value);
            return (
                prototype !== generatorPrototype &&
                generatorPrototype.isPrototypeOf(value) &&
                typeof value.next === "function"
            );
        },
        isInt8Array(value) {
            return typedArrayName(value) === "Int8Array";
        },
        isInt16Array(value) {
            return typedArrayName(value) === "Int16Array";
        },
        isInt32Array(value) {
            return typedArrayName(value) === "Int32Array";
        },
        isKeyObject,
        isMap(value) {
            return mapSize !== null && brand(mapSize, value);
        },
        isMapIterator(value) {
            return isObjectLike(value) && Object.getPrototypeOf(value) === mapIteratorPrototype;
        },
        isModuleNamespaceObject(value) {
            if (!isObjectLike(value) || typeof value !== "object") return false;
            if (tagOf(value) !== "[object Module]") return false;
            if (Object.getPrototypeOf(value) !== null || Object.isExtensible(value)) {
                return false;
            }
            const descriptor = Object.getOwnPropertyDescriptor(value, Symbol.toStringTag);
            return (
                Boolean(descriptor) &&
                descriptor.value === "Module" &&
                descriptor.writable === false &&
                descriptor.enumerable === false &&
                descriptor.configurable === false
            );
        },
        isNativeError(value) {
            if (typeof Error.isError === "function") return Error.isError(value);
            return (
                isObjectLike(value) && value instanceof Error && tagOf(value) === "[object Error]"
            );
        },
        isNumberObject(value) {
            return brand(numberValueOf, value);
        },
        isPromise,
        isProxy,
        isRegExp(value) {
            // RegExp.prototype is not a RegExp, but the source getter is
            // specified to answer for it instead of throwing.
            return (
                value !== RegExp.prototype && regexpSource !== null && brand(regexpSource, value)
            );
        },
        isSet(value) {
            return setSize !== null && brand(setSize, value);
        },
        isSetIterator(value) {
            return isObjectLike(value) && Object.getPrototypeOf(value) === setIteratorPrototype;
        },
        isSharedArrayBuffer,
        isStringObject(value) {
            return brand(stringValueOf, value);
        },
        isSymbolObject(value) {
            return brand(symbolValueOf, value);
        },
        isTypedArray(value) {
            return ArrayBuffer.isView(value) && !isDataView(value);
        },
        isUint8Array(value) {
            return typedArrayName(value) === "Uint8Array";
        },
        isUint8ClampedArray(value) {
            return typedArrayName(value) === "Uint8ClampedArray";
        },
        isUint16Array(value) {
            return typedArrayName(value) === "Uint16Array";
        },
        isUint32Array(value) {
            return typedArrayName(value) === "Uint32Array";
        },
        isWeakMap(value) {
            if (!isObjectLike(value)) return false;
            try {
                weakMapHas.call(value, {});
                return true;
            } catch (_) {
                return false;
            }
        },
        isWeakSet(value) {
            if (!isObjectLike(value)) return false;
            try {
                weakSetHas.call(value, {});
                return true;
            } catch (_) {
                return false;
            }
        },
    };
    return types;
}

const types = makeTypes();

const INSPECT_STYLES = Object.assign(Object.create(null), {
    special: "cyan",
    number: "yellow",
    bigint: "yellow",
    boolean: "yellow",
    undefined: "grey",
    null: "bold",
    string: "green",
    symbol: "green",
    date: "magenta",
    regexp: "red",
    module: "underline",
});

const INSPECT_DEFAULT_OPTIONS = {
    showHidden: false,
    depth: 2,
    colors: false,
    customInspect: true,
    showProxy: false,
    maxArrayLength: 100,
    maxStringLength: 10000,
    breakLength: 80,
    compact: 3,
    sorted: false,
    getters: false,
    numericSeparator: false,
};

// ---------------------------------------------------------------------------
// Small util helpers shared by the Node facade
// ---------------------------------------------------------------------------

function getSystemErrorMessage(err) {
    if (typeof err !== "number") {
        const error = new TypeError('The "err" argument must be of type number');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (!Number.isInteger(err) || err >= 0) {
        const error = new RangeError(
            'The value of "err" is out of range. It must be a negative integer. Received ' +
                String(err)
        );
        error.code = "ERR_OUT_OF_RANGE";
        throw error;
    }
    const entry = ERRNO_TABLE.get(err);
    return entry ? entry[1] : "Unknown system error " + String(err);
}

function errnoException(err, syscall, original) {
    if (typeof err !== "number") {
        const error = new TypeError(
            'The "err" argument must be of type number. Received ' + typeof err
        );
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const code = getSystemErrorName(err);
    const message = String(syscall) + " " + code + (original ? " " + original : "");
    const error = new Error(message);
    error.errno = err;
    error.code = code;
    error.syscall = String(syscall);
    return error;
}

function exceptionWithHostPort(err, syscall, address, port, additional) {
    if (typeof err !== "number") {
        const error = new TypeError(
            'The "err" argument must be of type number. Received ' + typeof err
        );
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const code = getSystemErrorName(err);
    const suffix = address ? " " + address + (port ? ":" + port : "") : "";
    const error = new Error(
        syscall + " " + code + suffix + (additional ? " - Local (" + additional + ")" : "")
    );
    error.errno = err;
    error.code = code;
    error.syscall = String(syscall);
    error.address = address;
    if (port) error.port = port;
    return error;
}

function extend(target, ...sources) {
    return Object.assign(target, ...sources);
}

function isArray(value) {
    return Array.isArray(value);
}

function toUSVString(value) {
    const input = String(value);
    let output = "";
    for (let index = 0; index < input.length; index += 1) {
        const code = input.charCodeAt(index);
        if (code >= 0xd800 && code <= 0xdbff) {
            const next = input.charCodeAt(index + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                output += input[index] + input[index + 1];
                index += 1;
            } else {
                output += "\ufffd";
            }
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            output += "\ufffd";
        } else {
            output += input[index];
        }
    }
    return output;
}

function getSignalTable() {
    try {
        const os = getBuiltin("node:os");
        const signals = os && os.constants && os.constants.signals;
        if (signals && typeof signals === "object") return signals;
    } catch (_) {
        // Fall through to the small portable table.
    }
    return {
        SIGHUP: 1,
        SIGINT: 2,
        SIGQUIT: 3,
        SIGILL: 4,
        SIGTRAP: 5,
        SIGABRT: 6,
        SIGBUS: 7,
        SIGFPE: 8,
        SIGKILL: 9,
        SIGUSR1: 10,
        SIGSEGV: 11,
        SIGUSR2: 12,
        SIGPIPE: 13,
        SIGALRM: 14,
        SIGTERM: 15,
        SIGCHLD: 17,
        SIGCONT: 18,
        SIGSTOP: 19,
        SIGTSTP: 20,
        SIGTTIN: 21,
        SIGTTOU: 22,
        SIGURG: 23,
        SIGXCPU: 24,
        SIGXFSZ: 25,
        SIGVTALRM: 26,
        SIGPROF: 27,
        SIGWINCH: 28,
        SIGIO: 29,
        SIGSYS: 31,
    };
}

function convertProcessSignalToExitCode(signal) {
    const table = getSignalTable();
    if (typeof signal !== "string" || !hasOwn(table, signal))
        throw invalidArgValue("signal", signal, "must be a valid signal name");
    return 128 + table[signal];
}

function markPromiseAsHandled(promise) {
    if (!isObjectLike(promise) || typeof promise.then !== "function") {
        const error = new TypeError('The "promise" argument must be a Promise');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    Promise.prototype.then.call(promise, undefined, () => {});
}

function abortError(reason) {
    const error = new Error(reason === undefined ? "The operation was aborted" : String(reason));
    error.name = "AbortError";
    error.code = "ABORT_ERR";
    return error;
}

const { AbortSignal, AbortController } = webPlatform;

function isAbortSignal(value) {
    return value instanceof AbortSignal;
}

function transferableAbortSignal(signal) {
    if (!isAbortSignal(signal)) {
        const error = new TypeError('The "signal" argument must be an instance of AbortSignal');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    transferableSignals.add(signal);
    return signal;
}

function transferableAbortController() {
    const controller = new AbortController();
    transferableSignals.add(controller.signal);
    return controller;
}

async function aborted(signal, resource) {
    if (!isAbortSignal(signal)) {
        const error = new TypeError('The "signal" argument must be an instance of AbortSignal');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (resource === null || (typeof resource !== "object" && typeof resource !== "function")) {
        const error = new TypeError('The "resource" argument must be of type object');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (signal.aborted) return undefined;
    return new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
}

function traceInterrupt() {
    const process = getBuiltin("process");
    if (process.listenerCount("SIGINT") > 1) return;
    process.stderr.write(
        "KEYBOARD_INTERRUPT: Script execution was interrupted by SIGINT\n" +
            new Error().stack +
            "\n"
    );
    process.off("SIGINT", traceInterrupt);
    process.kill(process.pid, "SIGINT");
}
function setTraceSigInt(enable) {
    if (runtime.workerEnv)
        throw codedError(
            "ERR_WORKER_UNSUPPORTED_OPERATION",
            "Calling util.setTraceSigInt is not supported in workers"
        );
    const process = getBuiltin("process");
    process.off("SIGINT", traceInterrupt);
    if (enable) process.on("SIGINT", traceInterrupt);
}

function diff(actual, expected) {
    const left = actual,
        right = expected;
    for (const [name, items] of [
        ["actual", left],
        ["expected", right],
    ]) {
        if (Array.isArray(items)) {
            for (let i = 0; i < items.length; i++) validateString(items[i], name + "[" + i + "]");
        } else validateString(items, name);
    }
    if (left === right) return [];
    const width = right.length + 1;
    const rows = new Array(left.length + 1);
    for (let i = 0; i <= left.length; i += 1) {
        rows[i] = new Int32Array(width);
        rows[i][right.length] = 0;
    }
    for (let j = 0; j <= right.length; j += 1) rows[left.length][j] = 0;
    for (let i = left.length - 1; i >= 0; i -= 1) {
        for (let j = right.length - 1; j >= 0; j -= 1) {
            rows[i][j] =
                left[i] === right[j]
                    ? rows[i + 1][j + 1] + 1
                    : Math.max(rows[i + 1][j], rows[i][j + 1]);
        }
    }
    const output = [];
    let i = 0;
    let j = 0;
    while (i < left.length || j < right.length) {
        if (i < left.length && j < right.length && left[i] === right[j]) {
            output.push([0, left[i]]);
            i += 1;
            j += 1;
        } else if (j >= right.length || (i < left.length && rows[i + 1][j] >= rows[i][j + 1])) {
            output.push([1, left[i]]);
            i += 1;
        } else {
            output.push([-1, right[j]]);
            j += 1;
        }
    }
    return output;
}

// ---------------------------------------------------------------------------
// getCallSites / debounce / throttle
// ---------------------------------------------------------------------------

function makeAbortError(reason, message) {
    const error = abortError(reason);
    if (message) error.message = message;
    return error;
}

function debounce(fn, wait, options) {
    if (typeof fn !== "function") {
        const error = new TypeError('The "fn" argument must be of type function');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const delay = Number(wait);
    if (!Number.isInteger(delay) || delay < 0) {
        const error = new RangeError(
            'The value of "wait" is out of range. Received ' + String(wait)
        );
        error.code = "ERR_OUT_OF_RANGE";
        throw error;
    }
    const settings = options && typeof options === "object" ? options : {};
    const leading = settings.leading === true;
    const rejectOnCancel = settings.rejectOnCancel === true;
    const signal = settings.signal;

    let timeout = null;
    let pendingArgs = null;
    let pendingCalls = [];
    let refed = true;
    let lastCall = null;

    function rejectPending(error) {
        const calls = pendingCalls;
        pendingCalls = [];
        for (const call of calls) call.reject(error);
    }

    function clearTimer() {
        if (timeout !== null) {
            clearTimeout(timeout);
            timeout = null;
        }
    }

    function cancel(reason) {
        clearTimer();
        pendingArgs = null;
        if (rejectOnCancel)
            rejectPending(makeAbortError(reason, "The debounced call was cancelled"));
        else rejectPending(makeAbortError(reason));
    }

    function invoke(args, calls) {
        let result;
        try {
            result = fn.apply(debounced, args);
        } catch (error) {
            for (const call of calls) call.reject(error);
            return;
        }
        for (const call of calls) call.resolve(result);
    }

    function invokePending() {
        const args = pendingArgs;
        pendingArgs = null;
        const calls = pendingCalls;
        pendingCalls = [];
        if (calls.length !== 0) invoke(args, calls);
    }

    function flush() {
        if (pendingCalls.length === 0) return;
        clearTimer();
        invokePending();
    }

    function debounced(...args) {
        if (signal && signal.aborted) {
            const error = makeAbortError(signal.reason);
            return Promise.reject(error);
        }
        const invokeNow = leading && timeout === null;
        if (timeout !== null) {
            clearTimer();
            if (pendingCalls.length !== 0) {
                markPromiseAsHandled(pendingCalls[pendingCalls.length - 1].promise);
                if (rejectOnCancel) {
                    rejectPending(makeAbortError(undefined, "The debounced call was superseded"));
                }
            }
        }
        timeout = setTimeout(() => {
            timeout = null;
            invokePending();
        }, delay);
        if (!refed && typeof timeout.unref === "function") timeout.unref();

        const call = {};
        call.promise = new Promise((resolve, reject) => {
            call.resolve = resolve;
            call.reject = reject;
        });
        lastCall = call.promise;
        if (invokeNow) invoke(args, [call]);
        else {
            pendingCalls.push(call);
            pendingArgs = args;
        }
        return call.promise;
    }

    debounced.cancel = cancel;
    debounced.flush = flush;
    debounced.ref = () => {
        refed = true;
        if (timeout && typeof timeout.ref === "function") timeout.ref();
        return debounced;
    };
    debounced.unref = () => {
        refed = false;
        if (timeout && typeof timeout.unref === "function") timeout.unref();
        return debounced;
    };
    Object.defineProperty(debounced, "pending", {
        configurable: true,
        enumerable: false,
        get() {
            return pendingCalls.length === 0 ? null : lastCall;
        },
    });
    Object.defineProperty(debounced, "pendingCount", {
        configurable: true,
        enumerable: false,
        get() {
            return pendingCalls.length;
        },
    });
    Object.defineProperty(debounced, "length", { configurable: true, value: fn.length });
    Object.defineProperty(debounced, "name", { configurable: true, value: fn.name });
    if (signal) {
        signal.addEventListener("abort", () => cancel(signal.reason), { once: true });
    }
    return debounced;
}

function throttle(fn, limit, interval, options) {
    if (typeof fn !== "function") {
        const error = new TypeError('The "fn" argument must be of type function');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const windowLimit = Number(limit);
    const windowInterval = Number(interval);
    if (!Number.isInteger(windowLimit) || windowLimit < 1) {
        const error = new RangeError(
            'The value of "limit" is out of range. Received ' + String(limit)
        );
        error.code = "ERR_OUT_OF_RANGE";
        throw error;
    }
    if (!Number.isInteger(windowInterval) || windowInterval < 0) {
        const error = new RangeError(
            'The value of "interval" is out of range. Received ' + String(interval)
        );
        error.code = "ERR_OUT_OF_RANGE";
        throw error;
    }
    const settings = options && typeof options === "object" ? options : {};
    const concurrency =
        settings.concurrency === undefined ? Infinity : Number(settings.concurrency);
    const maxPending = settings.maxPending === undefined ? Infinity : Number(settings.maxPending);
    const overflow = settings.overflow === "drop" ? "drop" : "queue";
    const signal = settings.signal;

    let activeCount = 0;
    let pendingCalls = [];
    let windowStart = -1;
    let windowCount = 0;
    let timer = null;
    let refed = true;
    let abortErrorValue = null;

    function now() {
        return Date.now();
    }

    function pendingCount() {
        return pendingCalls.length;
    }

    function rejectAll(error) {
        const calls = pendingCalls;
        pendingCalls = [];
        for (const call of calls) call.reject(error);
    }

    function abort() {
        if (abortErrorValue === null) abortErrorValue = makeAbortError(signal && signal.reason);
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        rejectAll(abortErrorValue);
    }

    function hasCapacity() {
        const current = now();
        if (windowStart < 0 || current - windowStart >= windowInterval) {
            windowStart = current;
            windowCount = 0;
        }
        return windowCount < windowLimit;
    }

    function schedule() {
        if (timer !== null || pendingCalls.length === 0 || activeCount >= concurrency) return;
        if (hasCapacity()) {
            drain();
            return;
        }
        const delay = Math.max(0, windowStart + windowInterval - now());
        timer = setTimeout(() => {
            timer = null;
            drain();
        }, delay);
        if (!refed && typeof timer.unref === "function") timer.unref();
    }

    function invoke(call) {
        activeCount += 1;
        let result;
        try {
            result = Promise.resolve(fn.apply(throttled, call.args));
        } catch (error) {
            result = Promise.reject(error);
        }
        call.resolve(result);
        const settle = () => {
            activeCount -= 1;
            drain();
        };
        result.then(settle, settle);
    }

    function drain() {
        if (signal && signal.aborted) {
            abort();
            return;
        }
        while (pendingCalls.length !== 0 && activeCount < concurrency && hasCapacity()) {
            windowCount += 1;
            invoke(pendingCalls.shift());
        }
        schedule();
    }

    function throttled(...args) {
        if (signal && signal.aborted) {
            if (abortErrorValue === null) abort();
            return Promise.reject(abortErrorValue);
        }
        const canInvoke = pendingCalls.length === 0 && activeCount < concurrency && hasCapacity();
        if (!canInvoke && (overflow === "drop" || pendingCount() >= maxPending)) {
            const error = new Error("The operation was throttled");
            error.code = "ERR_THROTTLED";
            const promise = Promise.reject(error);
            markPromiseAsHandled(promise);
            return promise;
        }
        const call = { args };
        call.promise = new Promise((resolve, reject) => {
            call.resolve = resolve;
            call.reject = reject;
        });
        if (canInvoke) {
            windowCount += 1;
            invoke(call);
        } else {
            pendingCalls.push(call);
            schedule();
        }
        return call.promise;
    }

    throttled.cancel = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        rejectAll(makeAbortError());
    };
    throttled.hasImmediateCapacity = () =>
        pendingCalls.length === 0 && activeCount < concurrency && hasCapacity();
    throttled.ref = () => {
        refed = true;
        if (timer && typeof timer.ref === "function") timer.ref();
        return throttled;
    };
    throttled.unref = () => {
        refed = false;
        if (timer && typeof timer.unref === "function") timer.unref();
        return throttled;
    };
    Object.defineProperty(throttled, "pending", {
        configurable: true,
        enumerable: false,
        get() {
            return pendingCalls.length === 0 ? null : pendingCalls[pendingCalls.length - 1].promise;
        },
    });
    Object.defineProperty(throttled, "pendingCount", {
        configurable: true,
        enumerable: false,
        get: pendingCount,
    });
    Object.defineProperty(throttled, "activeCount", {
        configurable: true,
        enumerable: false,
        get() {
            return activeCount;
        },
    });
    Object.defineProperty(throttled, "length", { configurable: true, value: fn.length });
    Object.defineProperty(throttled, "name", { configurable: true, value: fn.name });
    if (signal) {
        signal.addEventListener("abort", abort, { once: true });
    }
    return throttled;
}

const util = {
    format,
    formatWithOptions,
    inspect,
    isDeepStrictEqual: (left, right, options) =>
        deepEqual(left, right, true, options === true || options?.skipPrototype === true),
    isPartialDeepStrictEqual: partialEqual,
    promisify,
    callbackify,
    deprecate,
    debuglog,
    getSystemErrorName,
    getSystemErrorMap,
    getSystemErrorMessage,
    inherits,
    types,
    parseEnv,
    parseArgs,
    stripVTControlCharacters,
    styleText,
    diff,
    ...(nativeTimers ? { debounce, throttle } : {}),
    getCallSites,
    markPromiseAsHandled,
    toUSVString,
    transferableAbortSignal,
    transferableAbortController,
    aborted,
    convertProcessSignalToExitCode,
    setTraceSigInt,
    isArray,
    MIMEType,
    MIMEParams,
    _errnoException: errnoException,
    _exceptionWithHostPort: exceptionWithHostPort,
    _extend: extend,
    debug: debuglog,
};
inspect.custom = inspectCustom;
inspect.defaultOptions = INSPECT_DEFAULT_OPTIONS;
inspect.colors = INSPECT_COLORS;
inspect.styles = INSPECT_STYLES;
util.inspect.custom = inspectCustom;
util.promisify.custom = promisifyCustom;

util.TextEncoder = webPlatform.TextEncoder;
util.TextDecoder = webPlatform.TextDecoder;

export const internal = Object.freeze({
    inspect,
    format,
    deepEqual,
    partialEqual,
    promisifyCustom,
    inspectCustom,
});

export default util;
export { types };
