(function bootstrapNodeUtil() {
"use strict";

if (typeof globalThis.__njs_register_builtin !== "function") {
    throw new Error("nanojs:node:util requires the built-in registry");
}

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const tagOf = (value) => Object.prototype.toString.call(value);
const inspectCustom = Symbol.for("nodejs.util.inspect.custom");
const promisifyCustom = Symbol.for("nodejs.util.promisify.custom");

function isObjectLike(value) {
    return value !== null && (typeof value === "object" || typeof value === "function");
}

function enumerableKeys(value) {
    const keys = Object.keys(value);
    for (const symbol of Object.getOwnPropertySymbols(value)) {
        if (Object.prototype.propertyIsEnumerable.call(value, symbol)) keys.push(symbol);
    }
    return keys;
}

function samePrimitive(left, right, strict) {
    if (Object.is(left, right)) return true;
    return !strict && left == right; // eslint-disable-line eqeqeq
}

function sameBytes(left, right) {
    const a = new Uint8Array(left.buffer || left, left.byteOffset || 0, left.byteLength);
    const b = new Uint8Array(right.buffer || right, right.byteOffset || 0, right.byteLength);
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
        if (a[index] !== b[index]) return false;
    }
    return true;
}

function pairIsActive(state, left, right) {
    const partners = state.get(left);
    return Boolean(partners && partners.has(right));
}

function markPair(state, left, right) {
    let partners = state.get(left);
    if (!partners) {
        partners = new Set();
        state.set(left, partners);
    }
    partners.add(right);
}

function unmarkPair(state, left, right) {
    const partners = state.get(left);
    if (!partners) return;
    partners.delete(right);
    if (partners.size === 0) state.delete(left);
}

function mapEntriesEqual(left, right, strict, state) {
    if (left.size !== right.size) return false;
    const rightEntries = Array.from(right.entries());
    const used = new Array(rightEntries.length).fill(false);
    for (const [leftKey, leftValue] of left.entries()) {
        let matched = false;
        for (let index = 0; index < rightEntries.length; index += 1) {
            if (used[index]) continue;
            const [rightKey, rightValue] = rightEntries[index];
            if (
                deepEqual(leftKey, rightKey, strict, state) &&
                deepEqual(leftValue, rightValue, strict, state)
            ) {
                used[index] = true;
                matched = true;
                break;
            }
        }
        if (!matched) return false;
    }
    return true;
}

function setValuesEqual(left, right, strict, state) {
    if (left.size !== right.size) return false;
    const rightValues = Array.from(right.values());
    const used = new Array(rightValues.length).fill(false);
    for (const leftValue of left.values()) {
        let matched = false;
        for (let index = 0; index < rightValues.length; index += 1) {
            if (used[index]) continue;
            if (deepEqual(leftValue, rightValues[index], strict, state)) {
                used[index] = true;
                matched = true;
                break;
            }
        }
        if (!matched) return false;
    }
    return true;
}

function deepEqual(left, right, strict, state) {
    if (Object.is(left, right)) return true;
    if (!strict && left == right) return true; // eslint-disable-line eqeqeq
    if (!isObjectLike(left) || !isObjectLike(right)) return false;
    if (typeof left === "function" || typeof right === "function") return false;

    if (!state) state = new Map();
    if (pairIsActive(state, left, right)) return true;
    markPair(state, left, right);
    try {
        return deepEqualValue(left, right, strict, state);
    } finally {
        unmarkPair(state, left, right);
    }
}

function deepEqualValue(left, right, strict, state) {
    const tagLeft = tagOf(left);
    const tagRight = tagOf(right);
    if (tagLeft !== tagRight) return false;
    if (strict && Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;

    switch (tagLeft) {
        case "[object Number]":
        case "[object String]":
        case "[object Boolean]":
        case "[object BigInt]":
        case "[object Symbol]":
            return samePrimitive(left.valueOf(), right.valueOf(), strict);
        case "[object Date]":
            return Object.is(left.getTime(), right.getTime());
        case "[object RegExp]":
            if (left.source !== right.source || left.flags !== right.flags) return false;
            return !strict || left.lastIndex === right.lastIndex;
        case "[object ArrayBuffer]":
        case "[object SharedArrayBuffer]":
            return sameBytes(left, right);
        case "[object DataView]":
            if (left.byteLength !== right.byteLength) return false;
            return sameBytes(
                new Uint8Array(left.buffer, left.byteOffset, left.byteLength),
                new Uint8Array(right.buffer, right.byteOffset, right.byteLength),
            );
        case "[object Map]":
            if (!mapEntriesEqual(left, right, strict, state)) return false;
            break;
        case "[object Set]":
            if (!setValuesEqual(left, right, strict, state)) return false;
            break;
        case "[object Error]": {
            if (left.name !== right.name || left.message !== right.message) return false;
            const leftCause = hasOwn(left, "cause");
            const rightCause = hasOwn(right, "cause");
            if (leftCause !== rightCause) return false;
            if (leftCause && !deepEqual(left.cause, right.cause, strict, state)) return false;
            const leftErrors = hasOwn(left, "errors");
            const rightErrors = hasOwn(right, "errors");
            if (leftErrors !== rightErrors) return false;
            if (leftErrors && !deepEqual(left.errors, right.errors, strict, state)) return false;
            break;
        }
        case "[object Promise]":
        case "[object WeakMap]":
        case "[object WeakSet]":
            return false;
        case "[object Array]":
            if (left.length !== right.length) return false;
            for (let index = 0; index < left.length; index += 1) {
                if (hasOwn(left, index) !== hasOwn(right, index)) return false;
            }
            break;
        default:
            if (ArrayBuffer.isView(left) && ArrayBuffer.isView(right)) {
                if (left.length !== right.length) return false;
                for (let index = 0; index < left.length; index += 1) {
                    if (!samePrimitive(left[index], right[index], strict)) return false;
                }
                return true;
            }
            break;
    }

    const leftKeys = enumerableKeys(left);
    const rightKeys = enumerableKeys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
        if (!hasOwn(right, key)) return false;
    }
    for (const key of leftKeys) {
        if (!deepEqual(left[key], right[key], strict, state)) return false;
    }
    return true;
}

function partialEqual(actual, expected, state) {
    if (Object.is(actual, expected)) return true;
    if (!isObjectLike(actual) || !isObjectLike(expected)) return false;
    if (typeof actual === "function" || typeof expected === "function") return false;

    if (!state) state = new Map();
    if (pairIsActive(state, actual, expected)) return true;
    markPair(state, actual, expected);
    try {
        return partialEqualValue(actual, expected, state);
    } finally {
        unmarkPair(state, actual, expected);
    }
}

function partialArrayMatch(actual, expected, state) {
    if (expected.length > actual.length) return false;
    let cursor = 0;
    for (let expectedIndex = 0; expectedIndex < expected.length; expectedIndex += 1) {
        let matched = false;
        for (let actualIndex = cursor; actualIndex < actual.length; actualIndex += 1) {
            if (partialEqual(actual[actualIndex], expected[expectedIndex], state)) {
                cursor = actualIndex + 1;
                matched = true;
                break;
            }
        }
        if (!matched) return false;
    }
    return true;
}

function partialEqualValue(actual, expected, state) {
    const tagActual = tagOf(actual);
    const tagExpected = tagOf(expected);
    if (tagActual !== tagExpected) return false;

    switch (tagExpected) {
        case "[object Number]":
        case "[object String]":
        case "[object Boolean]":
        case "[object BigInt]":
        case "[object Symbol]":
            return Object.is(actual.valueOf(), expected.valueOf());
        case "[object Date]":
            return Object.is(actual.getTime(), expected.getTime());
        case "[object RegExp]":
            return actual.source === expected.source && actual.flags === expected.flags;
        case "[object ArrayBuffer]":
        case "[object SharedArrayBuffer]":
            return expected.byteLength <= actual.byteLength && sameBytes(
                new Uint8Array(actual, 0, expected.byteLength),
                new Uint8Array(expected),
            );
        case "[object DataView]":
            return expected.byteLength <= actual.byteLength && sameBytes(
                new Uint8Array(actual.buffer, actual.byteOffset, expected.byteLength),
                new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength),
            );
        case "[object Map]": {
            if (expected.size > actual.size) return false;
            const actualEntries = Array.from(actual.entries());
            const used = new Array(actualEntries.length).fill(false);
            for (const [expectedKey, expectedValue] of expected.entries()) {
                let matched = false;
                for (let index = 0; index < actualEntries.length; index += 1) {
                    if (used[index]) continue;
                    const [actualKey, actualValue] = actualEntries[index];
                    if (
                        partialEqual(actualKey, expectedKey, state) &&
                        partialEqual(actualValue, expectedValue, state)
                    ) {
                        used[index] = true;
                        matched = true;
                        break;
                    }
                }
                if (!matched) return false;
            }
            return true;
        }
        case "[object Set]": {
            if (expected.size > actual.size) return false;
            const actualValues = Array.from(actual.values());
            const used = new Array(actualValues.length).fill(false);
            for (const expectedValue of expected.values()) {
                let matched = false;
                for (let index = 0; index < actualValues.length; index += 1) {
                    if (used[index]) continue;
                    if (partialEqual(actualValues[index], expectedValue, state)) {
                        used[index] = true;
                        matched = true;
                        break;
                    }
                }
                if (!matched) return false;
            }
            return true;
        }
        case "[object Error]": {
            if (actual.name !== expected.name || actual.message !== expected.message) {
                return false;
            }
            if (hasOwn(expected, "cause") &&
                !partialEqual(actual.cause, expected.cause, state)) {
                return false;
            }
            if (hasOwn(expected, "errors") &&
                !partialEqual(actual.errors, expected.errors, state)) {
                return false;
            }
            break;
        }
        case "[object Promise]":
        case "[object WeakMap]":
        case "[object WeakSet]":
            return false;
        case "[object Array]":
            if (!Array.isArray(actual) || !Array.isArray(expected)) return false;
            return partialArrayMatch(actual, expected, state);
        default:
            if (ArrayBuffer.isView(actual) && ArrayBuffer.isView(expected)) {
                if (!partialArrayMatch(actual, expected, state)) return false;
                return true;
            }
            break;
    }

    for (const key of enumerableKeys(expected)) {
        if (!partialEqual(actual[key], expected[key], state)) return false;
    }
    return true;
}

function circularMarker(context, value) {
    let id = context.seen.get(value);
    if (id === undefined) {
        id = ++context.counter;
        context.seen.set(value, id);
        return null;
    }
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
    let output = "'";
    for (const character of value) {
        const code = character.codePointAt(0);
        if (character === "'") output += "\\'";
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
    return output + "'";
}

function formatKey(key, options) {
    if (typeof key === "symbol") return "[" + String(key) + "]";
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return key;
    return quoteString(key, options);
}

function formatNumber(value) {
    if (Object.is(value, -0)) return "-0";
    return String(value);
}

function inspect(value, options) {
    const defaults = inspect.defaultOptions && typeof inspect.defaultOptions === "object"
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

    const context = {
        seen: new Map(),
        counter: 0,
        options,
        depthLimit: options.depth === null
            ? Infinity
            : typeof options.depth === "number" ? options.depth : 2,
        maxArrayLength: options.maxArrayLength === null
            ? Infinity
            : typeof options.maxArrayLength === "number" ? options.maxArrayLength : 100,
        maxStringLength: options.maxStringLength === null
            ? Infinity
            : typeof options.maxStringLength === "number" ? options.maxStringLength : 10000,
        sorted: options.sorted === true,
        showHidden: options.showHidden === true,
        getters: options.getters === true,
        customInspect: options.customInspect !== false,
    };

    function formatWithDepth(current, depth) {
        if (current === null) return "null";
        const kind = typeof current;
        if (kind === "undefined") return "undefined";
        if (kind === "string") return quoteString(current, context);
        if (kind === "number") return formatNumber(current);
        if (kind === "bigint") return String(current) + "n";
        if (kind === "boolean") return String(current);
        if (kind === "symbol") return String(current);
        if (kind === "function") {
            const name = current.name ? ": " + current.name : " (anonymous)";
            return "[Function" + name + "]";
        }
        if (!isObjectLike(current)) return String(current);

        if (context.customInspect && typeof current[inspectCustom] === "function") {
            try {
                return String(current[inspectCustom](depth, options, inspect));
            } catch (_) {}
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
            if (tagOf(current) === "[object RegExp]") return String(current);
            if (tagOf(current) === "[object Error]") {
                const header = (current.name || "Error") + ": " + (current.message || "");
                const keys = enumerableKeys(current);
                if (keys.length === 0) return header;
                const parts = keys.map(
                    (key) => formatKey(key, context) + ": " + formatWithDepth(current[key], depth + 1),
                );
                return header + " { " + parts.join(", ") + " }";
            }
            if (tagOf(current) === "[object ArrayBuffer]") {
                return "ArrayBuffer { byteLength: " + current.byteLength + " }";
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
                        formatWithDepth(key, depth + 1) + " => " +
                            formatWithDepth(entry, depth + 1),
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
                if (current.length === 0) return "[]";
                const limit = Math.min(current.length, context.maxArrayLength);
                const parts = [];
                for (let index = 0; index < limit; index += 1) {
                    parts.push(
                        hasOwn(current, index)
                            ? formatWithDepth(current[index], depth + 1)
                            : "<1 empty item>",
                    );
                }
                if (current.length > limit) {
                    parts.push("... " + (current.length - limit) + " more items");
                }
                return "[ " + parts.join(", ") + " ]";
            }

            const tag = tagOf(current);
            if (tag === "[object Promise]") return "Promise { <pending> }";
            if (tag === "[object WeakMap]") return "WeakMap { <items unknown> }";
            if (tag === "[object WeakSet]") return "WeakSet { <items unknown> }";

            if (depth > context.depthLimit) {
                const name = current.constructor && current.constructor.name;
                return name && name !== "Object" ? "[" + name + "]" : "[Object]";
            }

            let keys = context.showHidden
                ? Object.getOwnPropertyNames(current)
                : Object.keys(current);
            if (context.showHidden) {
                for (const symbol of Object.getOwnPropertySymbols(current)) {
                    if (context.showHidden || Object.prototype.propertyIsEnumerable.call(current, symbol)) {
                        keys.push(symbol);
                    }
                }
            } else {
                for (const symbol of Object.getOwnPropertySymbols(current)) {
                    if (Object.prototype.propertyIsEnumerable.call(current, symbol)) keys.push(symbol);
                }
            }
            if (context.sorted) {
                keys = keys.slice().sort((left, right) => String(left).localeCompare(String(right)));
            }
            const parts = [];
            for (const key of keys) {
                const descriptor = Object.getOwnPropertyDescriptor(current, key);
                if (!descriptor) continue;
                let rendered;
                if (hasOwn(descriptor, "value")) {
                    rendered = formatWithDepth(descriptor.value, depth + 1);
                } else if (!context.getters) {
                    rendered = descriptor.get && descriptor.set
                        ? "[Getter/Setter]"
                        : descriptor.get ? "[Getter]" : "[Setter]";
                } else {
                    try {
                        rendered = formatWithDepth(current[key], depth + 1);
                    } catch (error) {
                        rendered = "[Thrown: " + String(error && error.message) + "]";
                    }
                }
                parts.push(formatKey(key, context) + ": " + rendered);
            }
            if (parts.length === 0) {
                const name = current.constructor && current.constructor.name;
                return name && name !== "Object" ? name + " {}" : "{}";
            }
            const constructorName = current.constructor && current.constructor.name;
            const prefix = constructorName && constructorName !== "Object"
                ? constructorName + " "
                : "";
            return prefix + "{ " + parts.join(", ") + " }";
        } finally {
            context.seen.delete(current);
        }
    }

    return formatWithDepth(value, 0);
}

function formatValue(value, options) {
    if (typeof value === "string") return value;
    return inspect(value, options);
}

function formatWithOptions(options, template, ...args) {
    return formatTemplate(
        options && typeof options === "object" ? options : {},
        template,
        args,
    );
}

function format(template, ...args) {
    return formatTemplate({}, template, args);
}

function formatTemplate(options, template, args) {
    if (typeof template !== "string") {
        const values = [template, ...args];
        return values.map((value) => formatValue(value, options)).join(" ");
    }

    let output = "";
    let argumentIndex = 0;
    for (let index = 0; index < template.length; index += 1) {
        const character = template[index];
        if (character !== "%" || index + 1 >= template.length) {
            output += character;
            continue;
        }
        const placeholder = template[index + 1];
        if (placeholder === "%") {
            output += "%";
            index += 1;
            continue;
        }
        if (argumentIndex >= args.length) {
            output += character;
            continue;
        }
        const value = args[argumentIndex];
        argumentIndex += 1;
        index += 1;
        switch (placeholder) {
            case "s":
                output += typeof value === "object" && value !== null
                    ? inspect(value, options)
                    : String(value);
                break;
            case "d":
                if (typeof value === "bigint") output += String(value) + "n";
                else output += String(Number(value));
                break;
            case "i":
                if (typeof value === "bigint") output += String(value) + "n";
                else output += String(parseInt(value, 10));
                break;
            case "f":
                output += String(parseFloat(value));
                break;
            case "j":
                try {
                    output += JSON.stringify(value);
                } catch (_) {
                    output += "[Circular]";
                }
                break;
            case "o": {
                const inspectOptions = {};
                for (const key of Object.keys(options)) inspectOptions[key] = options[key];
                inspectOptions.showHidden = true;
                inspectOptions.depth = 4;
                output += inspect(value, inspectOptions);
                break;
            }
            case "O":
                output += inspect(value, options);
                break;
            case "c":
                break;
            default:
                output += "%" + placeholder;
        }
    }
    while (argumentIndex < args.length) {
        output += " " + formatValue(args[argumentIndex], options);
        argumentIndex += 1;
    }
    return output;
}

function promisify(original) {
    if (typeof original !== "function") {
        const error = new TypeError("The \"original\" argument must be of type function");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (typeof original[promisifyCustom] === "function") {
        return original[promisifyCustom];
    }
    function promisified(...args) {
        const receiver = this;
        return new Promise((resolve, reject) => {
            try {
                original.call(receiver, ...args, (error, value) => {
                    if (error) reject(error);
                    else resolve(value);
                });
            } catch (error) {
                reject(error);
            }
        });
    }
    return promisified;
}
promisify.custom = promisifyCustom;

function callbackify(original) {
    if (typeof original !== "function") {
        const error = new TypeError("The \"original\" argument must be of type function");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    return function callbackified(...args) {
        const callback = args.pop();
        if (typeof callback !== "function") {
            const error = new TypeError("The last argument must be of type function");
            error.code = "ERR_INVALID_ARG_TYPE";
            throw error;
        }
        let result;
        try {
            result = original.apply(this, args);
        } catch (error) {
            Promise.resolve().then(() => callback(error));
            return;
        }
        if (!result || typeof result.then !== "function") {
            const error = new TypeError(
                "The \"original\" argument must return a Promise. Received " + typeof result,
            );
            error.code = "ERR_INVALID_RETURN_VALUE";
            throw error;
        }
        result.then(
            (value) => Promise.resolve().then(() => callback(null, value)),
            (reason) => {
                let error = reason;
                if (!error) {
                    error = new Error("Promise was rejected with a falsy value");
                    error.code = "ERR_FALSY_VALUE_REJECTION";
                }
                Promise.resolve().then(() => callback(error));
            },
        );
    };
}

function deprecate(fn, message, code) {
    if (typeof fn !== "function") {
        const error = new TypeError("The \"fn\" argument must be of type function");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (typeof message !== "string") {
        const error = new TypeError("The \"msg\" argument must be of type string");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (code !== undefined && typeof code !== "string") {
        const error = new TypeError("The \"code\" argument must be of type string");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    let warned = false;
    function deprecated(...args) {
        if (!warned) {
            warned = true;
            if (typeof process !== "undefined" && process &&
                typeof process.emitWarning === "function") {
                if (code === undefined) {
                    process.emitWarning(message, "DeprecationWarning", deprecated);
                } else {
                    process.emitWarning(message, "DeprecationWarning", code, deprecated);
                }
            } else if (typeof process !== "undefined" && process && process.stderr &&
                typeof process.stderr.write === "function") {
                const label = code === undefined ? "" : "[" + code + "] ";
                process.stderr.write(
                    "(node:" + String(process.pid) + ") " + label +
                        "DeprecationWarning: " + message + "\n",
                );
            }
        }
        if (new.target) return Reflect.construct(fn, args, new.target);
        return Reflect.apply(fn, this, args);
    }
    deprecated.prototype = fn.prototype;
    return deprecated;
}

const initialDebugEnv = (typeof process !== "undefined" && process && process.env &&
    process.env.NODE_DEBUG) || "";

function debuglogEnabled(section) {
    if (!initialDebugEnv) return false;
    for (const entry of String(initialDebugEnv).split(/[\s,]+/)) {
        if (!entry) continue;
        const candidate = entry.toUpperCase();
        if (candidate === "*" || candidate === section) return true;
    }
    return false;
}

function debuglog(section, callback) {
    if (typeof section !== "string") {
        const error = new TypeError("The \"section\" argument must be of type string");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (callback !== undefined && typeof callback !== "function") {
        const error = new TypeError("The \"callback\" argument must be of type function");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const label = section.toUpperCase();
    let enabled;
    let initialised = false;
    let callbackCalled = false;
    function debugImpl(...args) {
        if (!enabled) return;
        const identifier = typeof process !== "undefined" && process && process.pid !== undefined
            ? String(process.pid)
            : "0";
        const text = args.length === 0 ? "" : format(...args);
        const line = label + " " + identifier + ": " + text + "\n";
        if (typeof process !== "undefined" && process && process.stderr &&
            typeof process.stderr.write === "function") {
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

const ERRNO_ENTRIES = [
    [-7, "E2BIG", "argument list too long"],
    [-13, "EACCES", "permission denied"],
    [-98, "EADDRINUSE", "address already in use"],
    [-99, "EADDRNOTAVAIL", "address not available"],
    [-97, "EAFNOSUPPORT", "address family not supported"],
    [-11, "EAGAIN", "resource temporarily unavailable"],
    [-3000, "EAI_ADDRFAMILY", "address family not supported"],
    [-3001, "EAI_AGAIN", "temporary failure"],
    [-3002, "EAI_BADFLAGS", "bad ai_flags value"],
    [-3013, "EAI_BADHINTS", "invalid value for hints"],
    [-3003, "EAI_CANCELED", "request canceled"],
    [-3004, "EAI_FAIL", "permanent failure"],
    [-3005, "EAI_FAMILY", "ai_family not supported"],
    [-3006, "EAI_MEMORY", "out of memory"],
    [-3007, "EAI_NODATA", "no address"],
    [-3008, "EAI_NONAME", "unknown node or service"],
    [-3009, "EAI_OVERFLOW", "argument buffer overflow"],
    [-3014, "EAI_PROTOCOL", "resolved protocol is unknown"],
    [-3010, "EAI_SERVICE", "service not available for socket type"],
    [-3011, "EAI_SOCKTYPE", "socket type not supported"],
    [-114, "EALREADY", "connection already in progress"],
    [-9, "EBADF", "bad file descriptor"],
    [-16, "EBUSY", "resource busy or locked"],
    [-125, "ECANCELED", "operation canceled"],
    [-4080, "ECHARSET", "invalid Unicode character"],
    [-103, "ECONNABORTED", "software caused connection abort"],
    [-111, "ECONNREFUSED", "connection refused"],
    [-104, "ECONNRESET", "connection reset by peer"],
    [-89, "EDESTADDRREQ", "destination address required"],
    [-17, "EEXIST", "file already exists"],
    [-14, "EFAULT", "bad address in system call argument"],
    [-27, "EFBIG", "file too large"],
    [-113, "EHOSTUNREACH", "host is unreachable"],
    [-4, "EINTR", "interrupted system call"],
    [-22, "EINVAL", "invalid argument"],
    [-5, "EIO", "i/o error"],
    [-106, "EISCONN", "socket is already connected"],
    [-21, "EISDIR", "illegal operation on a directory"],
    [-40, "ELOOP", "too many symbolic links encountered"],
    [-24, "EMFILE", "too many open files"],
    [-90, "EMSGSIZE", "message too long"],
    [-36, "ENAMETOOLONG", "name too long"],
    [-100, "ENETDOWN", "network is down"],
    [-101, "ENETUNREACH", "network is unreachable"],
    [-23, "ENFILE", "file table overflow"],
    [-105, "ENOBUFS", "no buffer space available"],
    [-19, "ENODEV", "no such device"],
    [-2, "ENOENT", "no such file or directory"],
    [-12, "ENOMEM", "not enough memory"],
    [-64, "ENONET", "machine is not on the network"],
    [-92, "ENOPROTOOPT", "protocol not available"],
    [-28, "ENOSPC", "no space left on device"],
    [-38, "ENOSYS", "function not implemented"],
    [-107, "ENOTCONN", "socket is not connected"],
    [-20, "ENOTDIR", "not a directory"],
    [-39, "ENOTEMPTY", "directory not empty"],
    [-88, "ENOTSOCK", "socket operation on non-socket"],
    [-95, "ENOTSUP", "operation not supported on socket"],
    [-75, "EOVERFLOW", "value too large for defined data type"],
    [-1, "EPERM", "operation not permitted"],
    [-32, "EPIPE", "broken pipe"],
    [-71, "EPROTO", "protocol error"],
    [-93, "EPROTONOSUPPORT", "protocol not supported"],
    [-91, "EPROTOTYPE", "protocol wrong type for socket"],
    [-34, "ERANGE", "result too large"],
    [-30, "EROFS", "read-only file system"],
    [-108, "ESHUTDOWN", "cannot send after transport endpoint shutdown"],
    [-29, "ESPIPE", "invalid seek"],
    [-3, "ESRCH", "no such process"],
    [-110, "ETIMEDOUT", "connection timed out"],
    [-26, "ETXTBSY", "text file is busy"],
    [-18, "EXDEV", "cross-device link not permitted"],
    [-4094, "UNKNOWN", "unknown error"],
    [-4095, "EOF", "end of file"],
    [-6, "ENXIO", "no such device or address"],
    [-31, "EMLINK", "too many links"],
    [-112, "EHOSTDOWN", "host is down"],
    [-121, "EREMOTEIO", "remote I/O error"],
    [-25, "ENOTTY", "inappropriate ioctl for device"],
    [-134, "EFTYPE", "inappropriate file type or format"],
    [-84, "EILSEQ", "illegal byte sequence"],
    [-94, "ESOCKTNOSUPPORT", "socket type not supported"],
    [-61, "ENODATA", "no data available"],
    [-49, "EUNATCH", "protocol driver not attached"],
    [-8, "ENOEXEC", "exec format error"],
];

const ERRNO_TABLE = new Map(
    ERRNO_ENTRIES.map((entry) => [entry[0], [entry[1], entry[2]]]),
);

function getSystemErrorName(err) {
    if (typeof err !== "number") {
        const error = new TypeError("The \"err\" argument must be of type number");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (!Number.isInteger(err) || err >= 0) {
        const error = new RangeError(
            "The value of \"err\" is out of range. It must be a negative integer. Received " +
                String(err),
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

function inherits(constructor, superConstructor) {
    if (typeof constructor !== "function") {
        throw new TypeError("The \"constructor\" argument must be of type function");
    }
    if (superConstructor === undefined) {
        throw new TypeError("The \"superConstructor\" argument is required");
    }
    Object.setPrototypeOf(constructor.prototype, superConstructor.prototype);
    constructor.super_ = superConstructor;
    return constructor;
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
    const sharedArrayBufferByteLength = typeof SharedArrayBuffer === "function"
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
        if (source === null || !/^async\b/.test(source)) return false;
        return !/^async\s+(?:function\s*)?\*/.test(source);
    };
    const isGeneratorFunction = (value) => {
        const source = functionSource(value);
        return source !== null && /^(?:function\s*)?\*/.test(source);
    };

    const generatorPrototype = Object.getPrototypeOf(
        Object.getPrototypeOf((function* () {})()),
    );
    const mapIteratorPrototype = Object.getPrototypeOf(new Map().entries());
    const setIteratorPrototype = Object.getPrototypeOf(new Set().values());

    const isArrayBuffer = (value) =>
        arrayBufferByteLength !== null && brand(arrayBufferByteLength, value);
    const isSharedArrayBuffer = (value) =>
        sharedArrayBufferByteLength !== null && brand(sharedArrayBufferByteLength, value);
    const isDataView = (value) =>
        dataViewByteLength !== null && brand(dataViewByteLength, value);
    const isBoxedPrimitive = (value) =>
        isObjectLike(value) && typeof value === "object" &&
        (brand(stringValueOf, value) || brand(numberValueOf, value) ||
            brand(booleanValueOf, value) || brand(symbolValueOf, value) ||
            (bigintValueOf !== null && brand(bigintValueOf, value)));

    // Deliberately structural limits: QuickJS exposes no side-effect-free
    // brand checks for every Web/Node class. `isProxy` uses the engine's
    // JS_IsProxy predicate exposed by the native layer; the key predicates use
    // the private brands installed by the WebCrypto and crypto bootstraps.
    // `isPromise` has no side-effect-free QuickJS brand check, so
    // `Object.create(Promise.prototype)` and a crafted object with the Promise
    // prototype and class tag are reported true; isMapIterator/isSetIterator/
    // isGeneratorObject and isModuleNamespaceObject likewise rely on
    // prototype/brand structure and can be spoofed by a crafted object that
    // copies the internal class tag.
    const isPromise = (value) => {
        if (!isObjectLike(value) || typeof value !== "object") return false;
        if (tagOf(value) !== "[object Promise]") return false;
        return value instanceof Promise;
    };
    const isProxy = (value) => {
        const predicate = globalThis.__njs_is_proxy;
        return typeof predicate === "function" ? Boolean(predicate(value)) : false;
    };
    const isCryptoKey = (value) => {
        const predicate = globalThis.__njs_is_crypto_key;
        if (typeof predicate === "function") return Boolean(predicate(value));
        const constructor = globalThis.CryptoKey;
        return typeof constructor === "function" && value instanceof constructor;
    };
    const isKeyObject = (value) => {
        const predicate = globalThis.__njs_is_key_object;
        if (typeof predicate === "function") return Boolean(predicate(value));
        try {
            const constructor = globalThis.__njs_get_builtin("node:crypto").KeyObject;
            return typeof constructor === "function" && value instanceof constructor;
        } catch (_) {
            return false;
        }
    };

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
                !length || length.enumerable !== false ||
                typeof length.value !== "number" || !Number.isInteger(length.value) ||
                length.value < 0
            ) {
                return false;
            }
            // Strict arguments expose `callee` as a poisoned accessor; sloppy
            // arguments expose it as a non-enumerable data property.
            return Object.getOwnPropertyDescriptor(value, "callee") !== undefined;
        },
        isArrayBuffer,
        isArrayBufferView(value) {
            return ArrayBuffer.isView(value);
        },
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
            return prototype !== generatorPrototype &&
                generatorPrototype.isPrototypeOf(value) &&
                typeof value.next === "function";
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
            return Boolean(descriptor) && descriptor.value === "Module" &&
                descriptor.writable === false && descriptor.enumerable === false &&
                descriptor.configurable === false;
        },
        isNativeError(value) {
            if (typeof Error.isError === "function") return Error.isError(value);
            return isObjectLike(value) && value instanceof Error &&
                tagOf(value) === "[object Error]";
        },
        isNumberObject(value) {
            return brand(numberValueOf, value);
        },
        isPromise,
        isProxy,
        isRegExp(value) {
            // RegExp.prototype is not a RegExp, but the source getter is
            // specified to answer for it instead of throwing.
            return value !== RegExp.prototype &&
                regexpSource !== null && brand(regexpSource, value);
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

function parseArgs(config) {
    config = config || {};
    const args = config.args === undefined ? [] : Array.from(config.args, String);
    const options = config.options || {};
    const strict = config.strict !== false;
    const allowPositionals = config.allowPositionals === true;
    const collectTokens = config.tokens === true;

    const longOptions = new Map();
    const shortOptions = new Map();
    const values = {};

    for (const name of Object.keys(options)) {
        const definition = options[name] || {};
        if (name.startsWith("-")) {
            const error = new TypeError("Option name must not start with a dash");
            error.code = "ERR_INVALID_ARG_VALUE";
            throw error;
        }
        if (definition.type !== "string" && definition.type !== "boolean") {
            const error = new TypeError(
                "Option \"" + name + "\" must have type \"string\" or \"boolean\"",
            );
            error.code = "ERR_INVALID_ARG_VALUE";
            throw error;
        }
        const entry = {
            name,
            type: definition.type,
            multiple: definition.multiple === true,
        };
        longOptions.set(name, entry);
        if (definition.short !== undefined) {
            if (
                typeof definition.short !== "string" ||
                definition.short.length !== 1 ||
                definition.short.startsWith("-")
            ) {
                const error = new TypeError(
                    "Option \"" + name + "\" must have a single-character short option",
                );
                error.code = "ERR_INVALID_ARG_VALUE";
                throw error;
            }
            shortOptions.set(definition.short, entry);
        }
        if (definition.default !== undefined) {
            values[name] = entry.multiple
                ? (Array.isArray(definition.default)
                    ? definition.default.slice()
                    : [definition.default])
                : definition.default;
        } else if (entry.multiple) {
            values[name] = [];
        }
    }

    const positionals = [];
    const tokens = [];
    let index = 0;
    let terminated = false;

    function assign(entry, value, rawName, inlineValue, at) {
        if (entry.multiple) {
            if (!Array.isArray(values[entry.name])) values[entry.name] = [];
            values[entry.name].push(value);
        } else {
            values[entry.name] = value;
        }
        if (collectTokens) {
            if (entry.type === "string") {
                tokens.push({
                    kind: "option",
                    name: entry.name,
                    rawName,
                    index: at,
                    value,
                    inlineValue,
                });
            } else {
                tokens.push({ kind: "option", name: entry.name, rawName, index: at });
            }
        }
    }

    function unknownOption(option) {
        if (strict) {
            const error = new TypeError("Unknown option '" + option + "'");
            error.code = "ERR_PARSE_ARGS_UNKNOWN_OPTION";
            throw error;
        }
        const name = option.replace(/^-+/, "").split("=")[0];
        values[name] = true;
        if (collectTokens) {
            tokens.push({ kind: "option", name, rawName: option, index: index });
        }
    }

    function invalidValue(entry, rawName) {
        const error = new TypeError(
            "Option '" + rawName + "' argument is missing",
        );
        error.code = "ERR_PARSE_ARGS_INVALID_OPTION_VALUE";
        throw error;
    }

    while (index < args.length) {
        const argument = args[index];
        if (terminated) {
            positionals.push(argument);
            if (collectTokens) {
                tokens.push({ kind: "positional", index, value: argument });
            }
            index += 1;
            continue;
        }
        if (argument === "--") {
            if (collectTokens) tokens.push({ kind: "option-terminator", index });
            terminated = true;
            index += 1;
            continue;
        }
        if (argument.startsWith("--") && argument.length > 2) {
            const at = index;
            const body = argument.slice(2);
            const equals = body.indexOf("=");
            const name = equals >= 0 ? body.slice(0, equals) : body;
            const inline = equals >= 0 ? body.slice(equals + 1) : null;
            const entry = longOptions.get(name);
            if (!entry) {
                unknownOption(argument);
                index += 1;
                continue;
            }
            if (entry.type === "boolean") {
                if (inline !== null) invalidValue(entry, argument);
                assign(entry, true, argument, false, at);
                index += 1;
                continue;
            }
            if (inline !== null) {
                assign(entry, inline, "--" + name, true, at);
                index += 1;
                continue;
            }
            if (index + 1 >= args.length) invalidValue(entry, argument);
            assign(entry, args[index + 1], "--" + name, false, at);
            index += 2;
            continue;
        }
        if (argument.startsWith("-") && argument.length > 1) {
            const at = index;
            const cluster = argument.slice(1);
            let consumedNext = false;
            for (let offset = 0; offset < cluster.length; offset += 1) {
                const character = cluster[offset];
                const entry = shortOptions.get(character);
                if (!entry) {
                    unknownOption("-" + character);
                    continue;
                }
                if (entry.type === "boolean") {
                    assign(entry, true, "-" + character, false, at);
                    continue;
                }
                let value = cluster.slice(offset + 1);
                let inline = true;
                if (value.startsWith("=")) value = value.slice(1);
                if (value === "") {
                    if (index + 1 >= args.length) invalidValue(entry, "-" + character);
                    value = args[index + 1];
                    consumedNext = true;
                    inline = false;
                }
                assign(entry, value, "-" + character, inline, at);
                break;
            }
            index += consumedNext ? 2 : 1;
            continue;
        }
        if (!allowPositionals && strict) {
            const error = new TypeError(
                "Unexpected argument '" + argument +
                    "'. This command does not take positional arguments",
            );
            error.code = "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL";
            throw error;
        }
        positionals.push(argument);
        if (collectTokens) {
            tokens.push({ kind: "positional", index, value: argument });
        }
        index += 1;
    }

    const result = { values, positionals };
    if (collectTokens) result.tokens = tokens;
    return result;
}

function stripVTControlCharacters(value) {
    return String(value).replace(
        // eslint-disable-next-line no-control-regex
        /[\u001b\u009b][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d\/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g,
        "",
    );
}

// ---------------------------------------------------------------------------
// ANSI styles and styleText
// ---------------------------------------------------------------------------

const INSPECT_COLORS = {
    reset: [0, 0],
    bold: [1, 22],
    dim: [2, 22],
    italic: [3, 23],
    underline: [4, 24],
    blink: [5, 25],
    inverse: [7, 27],
    hidden: [8, 28],
    strikethrough: [9, 29],
    doubleunderline: [21, 24],
    black: [30, 39],
    red: [31, 39],
    green: [32, 39],
    yellow: [33, 39],
    blue: [34, 39],
    magenta: [35, 39],
    cyan: [36, 39],
    white: [37, 39],
    gray: [90, 39],
    grey: [90, 39],
    bgBlack: [40, 49],
    bgRed: [41, 49],
    bgGreen: [42, 49],
    bgYellow: [43, 49],
    bgBlue: [44, 49],
    bgMagenta: [45, 49],
    bgCyan: [46, 49],
    bgWhite: [47, 49],
    bgGray: [100, 49],
    bgGrey: [100, 49],
};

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

function styleText(format, text, options) {
    const formats = Array.isArray(format) ? format : [format];
    const value = String(text);
    const settings = options && typeof options === "object" ? options : {};
    const stream = settings.stream || (globalThis.process && globalThis.process.stdout);
    const validateStream = settings.validateStream !== false;
    if (validateStream && stream) {
        const colorSupport = stream.isTTY === true ||
            (typeof stream.hasColors === "function" && stream.hasColors());
        if (!colorSupport) return value;
    }

    let output = value;
    for (const name of formats) {
        const style = INSPECT_COLORS[name];
        if (!style) {
            const error = new TypeError("The argument 'format' must be one of the supported formats");
            error.code = "ERR_INVALID_ARG_VALUE";
            throw error;
        }
    }
    for (let index = formats.length - 1; index >= 0; index -= 1) {
        const style = INSPECT_COLORS[formats[index]];
        output = "\u001b[" + style[0] + "m" + output + "\u001b[" + style[1] + "m";
    }
    return output;
}

// ---------------------------------------------------------------------------
// MIME types (util.MIMEType / util.MIMEParams)
// ---------------------------------------------------------------------------

const MIME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MIME_QUOTED = /^[\t\u0020-\u007e\u0080-\u00ff]*$/;

function splitMimeSegments(input) {
    const segments = [];
    let current = "";
    let quoted = false;
    let escaped = false;
    for (const character of input) {
        if (escaped) {
            current += character;
            escaped = false;
            continue;
        }
        if (character === "\\") {
            current += character;
            escaped = true;
            continue;
        }
        if (character === '"') {
            quoted = !quoted;
            current += character;
            continue;
        }
        if (character === ";" && !quoted) {
            segments.push(current);
            current = "";
            continue;
        }
        current += character;
    }
    segments.push(current);
    return segments;
}

function mimeSyntax(field, input, at) {
    const suffix = at === undefined ? "" : " at " + at;
    const error = new TypeError(
        "The MIME syntax for " + field + " in " + JSON.stringify(input) +
            " is invalid" + suffix,
    );
    error.code = "ERR_INVALID_MIME_SYNTAX";
    return error;
}

function serializeMimeParamValue(value) {
    if (value !== "" && MIME_TOKEN.test(value)) return value;
    return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

class MIMEParams {
    constructor() {
        this._params = new Map();
    }

    _validateName(name) {
        const value = String(name).toLowerCase();
        if (!MIME_TOKEN.test(value)) throw mimeSyntax("a parameter name", String(name));
        return value;
    }

    _validateValue(value) {
        const text = String(value);
        if (!MIME_QUOTED.test(text)) throw mimeSyntax("a parameter value", text, 1);
        return text;
    }

    get(name) {
        const value = this._params.get(String(name).toLowerCase());
        return value === undefined ? null : value;
    }

    has(name) {
        return this._params.has(String(name).toLowerCase());
    }

    set(name, value) {
        this._params.set(this._validateName(name), this._validateValue(value));
    }

    delete(name) {
        this._params.delete(String(name).toLowerCase());
    }

    entries() {
        return this._params.entries();
    }

    keys() {
        return this._params.keys();
    }

    values() {
        return this._params.values();
    }

    [Symbol.iterator]() {
        return this._params[Symbol.iterator]();
    }

    toString() {
        const parts = [];
        for (const [name, value] of this._params) {
            parts.push(name + "=" + serializeMimeParamValue(value));
        }
        return parts.join(";");
    }

    toJSON() {
        return this.toString();
    }
}

class MIMEType {
    constructor(input) {
        this._type = "";
        this._subtype = "";
        this._params = new MIMEParams();

        const source = String(input);
        const parts = splitMimeSegments(source);
        const essence = parts[0].trim();
        const slash = essence.indexOf("/");
        if (slash <= 0 || slash === essence.length - 1) {
            const field = slash < 0 || slash === 0 ? "a type" : "a subtype";
            throw mimeSyntax(field, source, slash < 0 ? undefined : slash);
        }
        const type = essence.slice(0, slash);
        const subtype = essence.slice(slash + 1);
        if (!MIME_TOKEN.test(type)) throw mimeSyntax("a type", source);
        if (!MIME_TOKEN.test(subtype)) throw mimeSyntax("a subtype", source, slash + 1);
        this._type = type.toLowerCase();
        this._subtype = subtype.toLowerCase();

        for (let index = 1; index < parts.length; index += 1) {
            const segment = parts[index].trim();
            if (segment === "") continue;
            const equals = segment.indexOf("=");
            if (equals < 0) continue;
            const name = segment.slice(0, equals).trim();
            let value = segment.slice(equals + 1).trim();
            if (!MIME_TOKEN.test(name)) continue;
            if (value.startsWith('"')) {
                if (!value.endsWith('"') || value.length < 2) continue;
                value = value.slice(1, -1).replace(/\\(.)/g, "$1");
            }
            this._params.set(name, value);
        }
    }

    get type() {
        return this._type;
    }

    set type(value) {
        const text = String(value);
        if (!MIME_TOKEN.test(text)) throw mimeSyntax("a type", text);
        this._type = text.toLowerCase();
    }

    get subtype() {
        return this._subtype;
    }

    set subtype(value) {
        const text = String(value);
        if (!MIME_TOKEN.test(text)) throw mimeSyntax("a subtype", text);
        this._subtype = text.toLowerCase();
    }

    get essence() {
        return this._type + "/" + this._subtype;
    }

    get params() {
        return this._params;
    }

    toString() {
        const params = this._params.toString();
        return params === "" ? this.essence : this.essence + ";" + params;
    }

    toJSON() {
        return this.toString();
    }
}

// ---------------------------------------------------------------------------
// Small util helpers shared by the Node facade
// ---------------------------------------------------------------------------

function getSystemErrorMessage(err) {
    if (typeof err !== "number") {
        const error = new TypeError("The \"err\" argument must be of type number");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (!Number.isInteger(err) || err >= 0) {
        const error = new RangeError(
            "The value of \"err\" is out of range. It must be a negative integer. Received " +
                String(err),
        );
        error.code = "ERR_OUT_OF_RANGE";
        throw error;
    }
    const entry = ERRNO_TABLE.get(err);
    return entry ? entry[1] : "Unknown system error " + String(err);
}

function errnoException(err, syscall, original) {
    if (typeof err !== "number") {
        const error = new TypeError("The \"err\" argument must be of type number. Received " + typeof err);
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const code = getSystemErrorName(err);
    const message = String(syscall) + " " + code +
        (original ? " " + original : "");
    const error = new Error(message);
    error.errno = err;
    error.code = code;
    error.syscall = String(syscall);
    return error;
}

function exceptionWithHostPort(err, syscall, address, port) {
    if (typeof err !== "number") {
        const error = new TypeError("The \"err\" argument must be of type number. Received " + typeof err);
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const code = getSystemErrorName(err);
    const suffix = port === undefined || port === null || port === ""
        ? String(address)
        : String(address) + ":" + String(port);
    const error = new Error(String(syscall) + " " + code + " " + suffix);
    error.errno = err;
    error.code = code;
    error.syscall = String(syscall);
    error.address = address;
    if (port !== undefined && port !== null && port !== "") error.port = port;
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
        const os = globalThis.__njs_get_builtin("node:os");
        const signals = os && os.constants && os.constants.signals;
        if (signals && typeof signals === "object") return signals;
    } catch (_) {
        // Fall through to the small portable table.
    }
    return {
        SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6,
        SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11,
        SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGCHLD: 17,
        SIGCONT: 18, SIGSTOP: 19, SIGTSTP: 20, SIGTTIN: 21, SIGTTOU: 22,
        SIGURG: 23, SIGXCPU: 24, SIGXFSZ: 25, SIGVTALRM: 26, SIGPROF: 27,
        SIGWINCH: 28, SIGIO: 29, SIGSYS: 31,
    };
}

function convertProcessSignalToExitCode(signal) {
    if (typeof signal !== "string") {
        const error = new TypeError("The \"signal\" argument must be of type string");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const table = getSignalTable();
    if (!Object.prototype.hasOwnProperty.call(table, signal)) {
        const error = new TypeError("The argument 'signal' must be a valid signal name");
        error.code = "ERR_INVALID_ARG_VALUE";
        throw error;
    }
    return 128 + Number(table[signal]);
}

function markPromiseAsHandled(promise) {
    if (!isObjectLike(promise) || typeof promise.then !== "function") {
        const error = new TypeError("The \"promise\" argument must be a Promise");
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

function isAbortSignal(value) {
    if (typeof globalThis.AbortSignal === "function") return value instanceof globalThis.AbortSignal;
    return isObjectLike(value) && typeof value.addEventListener === "function" &&
        typeof value.aborted === "boolean";
}

function transferableAbortSignal(signal) {
    if (!isAbortSignal(signal)) {
        const error = new TypeError("The \"signal\" argument must be an instance of AbortSignal");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    return signal;
}

function transferableAbortController() {
    if (typeof globalThis.AbortController !== "function") {
        throw new Error("AbortController is not available");
    }
    return new globalThis.AbortController();
}

async function aborted(signal, resource) {
    if (!isAbortSignal(signal)) {
        const error = new TypeError("The \"signal\" argument must be an instance of AbortSignal");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (resource === null || (typeof resource !== "object" && typeof resource !== "function")) {
        const error = new TypeError("The \"resource\" argument must be of type object");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (signal.aborted) return undefined;
    return new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
}

let traceSigIntEnabled = false;

function setTraceSigInt(enable) {
    traceSigIntEnabled = Boolean(enable);
}

// ---------------------------------------------------------------------------
// parseEnv
// ---------------------------------------------------------------------------

function parseEnvValue(raw) {
    if (raw.startsWith('"')) {
        let escaped = false;
        for (let index = 1; index < raw.length; index += 1) {
            const character = raw[index];
            if (escaped) {
                escaped = false;
                continue;
            }
            if (character === "\\") {
                escaped = true;
                continue;
            }
            if (character === '"') {
                const inner = raw.slice(1, index);
                return inner.replace(/\\(.)/g, (_, next) => {
                    if (next === "n") return "\n";
                    if (next === "r") return "\r";
                    if (next === "t") return "\t";
                    return next;
                });
            }
        }
        return raw;
    }
    if (raw.startsWith("'") || raw.startsWith("`")) {
        const quote = raw[0];
        const end = raw.indexOf(quote, 1);
        if (end !== -1) return raw.slice(1, end);
        return raw;
    }
    const comment = /\s+#/.exec(raw);
    return (comment ? raw.slice(0, comment.index) : raw).trim();
}

function parseEnv(content) {
    if (typeof content !== "string") {
        const error = new TypeError("The \"content\" argument must be of type string");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const result = {};
    for (let line of content.split(/\r?\n/)) {
        line = line.trim();
        if (line === "" || line.startsWith("#")) continue;
        if (line.startsWith("export ")) line = line.slice(7).trim();
        const equals = line.indexOf("=");
        if (equals <= 0) continue;
        const name = line.slice(0, equals).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name)) continue;
        result[name] = parseEnvValue(line.slice(equals + 1).trim());
    }
    return result;
}

// ---------------------------------------------------------------------------
// diff
// ---------------------------------------------------------------------------

function diff(actual, expected) {
    const left = String(actual);
    const right = String(expected);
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
            rows[i][j] = left[i] === right[j]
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

function getCallSites(frameCount, options) {
    if (options === undefined && frameCount !== null && typeof frameCount === "object") {
        options = frameCount;
        frameCount = 10;
    }
    if (frameCount === undefined) frameCount = 10;
    if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 200) {
        const error = new RangeError(
            "The value of \"frameCount\" is out of range. It must be >= 1 && <= 200. Received " +
                String(frameCount),
        );
        error.code = "ERR_OUT_OF_RANGE";
        throw error;
    }
    const stack = new Error().stack;
    if (typeof stack !== "string") return [];
    const frames = [];
    for (const line of stack.split("\n")) {
        const match = /^\s*at (?:(.+?) \()?(.*?):(\d+):(\d+)\)?\s*$/.exec(line);
        if (!match) continue;
        let functionName = match[1] || "";
        if (functionName === "<anonymous>") functionName = "";
        if (functionName === "getCallSites") continue;
        const frame = Object.create(null);
        frame.functionName = functionName;
        frame.scriptId = "0";
        frame.scriptName = match[2];
        frame.lineNumber = Number(match[3]);
        frame.columnNumber = Number(match[4]);
        frame.column = frame.columnNumber;
        frames.push(frame);
        if (frames.length >= frameCount) break;
    }
    return frames;
}

function makeAbortError(reason, message) {
    const error = abortError(reason);
    if (message) error.message = message;
    return error;
}

function debounce(fn, wait, options) {
    if (typeof fn !== "function") {
        const error = new TypeError("The \"fn\" argument must be of type function");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const delay = Number(wait);
    if (!Number.isInteger(delay) || delay < 0) {
        const error = new RangeError("The value of \"wait\" is out of range. Received " + String(wait));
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
        if (rejectOnCancel) rejectPending(makeAbortError(reason, "The debounced call was cancelled"));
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
        const error = new TypeError("The \"fn\" argument must be of type function");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const windowLimit = Number(limit);
    const windowInterval = Number(interval);
    if (!Number.isInteger(windowLimit) || windowLimit < 1) {
        const error = new RangeError("The value of \"limit\" is out of range. Received " + String(limit));
        error.code = "ERR_OUT_OF_RANGE";
        throw error;
    }
    if (!Number.isInteger(windowInterval) || windowInterval < 0) {
        const error = new RangeError("The value of \"interval\" is out of range. Received " + String(interval));
        error.code = "ERR_OUT_OF_RANGE";
        throw error;
    }
    const settings = options && typeof options === "object" ? options : {};
    const concurrency = settings.concurrency === undefined ? Infinity : Number(settings.concurrency);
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
    throttled.hasImmediateCapacity = () => pendingCalls.length === 0 &&
        activeCount < concurrency && hasCapacity();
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
    isDeepStrictEqual: (left, right) => deepEqual(left, right, true, null),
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
    debounce,
    throttle,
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

if (typeof globalThis.TextEncoder === "function") {
    util.TextEncoder = globalThis.TextEncoder;
} else if (typeof __njs_utf8_encode === "function") {
    util.TextEncoder = class TextEncoder {
        constructor() {
            this.encoding = "utf-8";
        }
        encode(input = "") {
            return __njs_utf8_encode(String(input));
        }
        encodeInto(source, destination) {
            if (!(destination instanceof Uint8Array)) {
                throw new TypeError("The \"destination\" argument must be a Uint8Array");
            }
            const text = String(source);
            const encoded = __njs_utf8_encode(text);
            if (encoded.length <= destination.length) {
                destination.set(encoded);
                return { read: text.length, written: encoded.length };
            }
            let read = 0;
            let written = 0;
            for (const character of text) {
                const bytes = __njs_utf8_encode(character);
                if (written + bytes.length > destination.length) break;
                destination.set(bytes, written);
                written += bytes.length;
                read += character.length;
            }
            return { read, written };
        }
    };
}

if (typeof globalThis.TextDecoder === "function") {
    util.TextDecoder = globalThis.TextDecoder;
} else if (typeof __njs_utf8_decode === "function") {
    util.TextDecoder = class TextDecoder {
        constructor(encoding = "utf-8", options = {}) {
            const label = String(encoding).trim().toLowerCase();
            if (
                label !== "utf-8" &&
                label !== "utf8" &&
                label !== "unicode-1-1-utf-8"
            ) {
                const error = new RangeError(
                    "The encoding label provided ('" + encoding + "') is invalid.",
                );
                error.code = "ERR_ENCODING_NOT_SUPPORTED";
                throw error;
            }
            this.encoding = "utf-8";
            this.fatal = Boolean(options && options.fatal);
            this.ignoreBOM = Boolean(options && options.ignoreBOM);
        }
        decode(input) {
            if (input === undefined || input === null) return "";
            let bytes;
            if (input instanceof ArrayBuffer) {
                bytes = new Uint8Array(input);
            } else if (ArrayBuffer.isView(input)) {
                bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
            } else {
                throw new TypeError(
                    "The \"input\" argument must be an ArrayBuffer or an ArrayBufferView",
                );
            }
            return __njs_utf8_decode(bytes, this.fatal, this.ignoreBOM);
        }
    };
}

Object.defineProperty(globalThis, "__njs_util_internal", {
    value: Object.freeze({
        inspect,
        format,
        deepEqual: (left, right, strict) => deepEqual(left, right, strict !== false, null),
        partialEqual: (left, right) => partialEqual(left, right, null),
        promisifyCustom,
        inspectCustom,
    }),
    configurable: true,
    enumerable: false,
    writable: false,
});

globalThis.__njs_register_builtin("node:util", util);
})();
