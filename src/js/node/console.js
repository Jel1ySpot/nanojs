import { process as processObject } from "../node.js";
import util from "./util.js";
import { getBuiltin } from "../registry.js";

// node:console. Loaded for node builds after node:util and node:process.
// The module object is a Console instance whose stdout/stderr follow the
// current process streams. node-only builds do not publish a global console;
// a WinterTC build keeps the global console created by nanojs:winter-tc.

if (
    !util ||
    typeof util.formatWithOptions !== "function" ||
    typeof util.inspect !== "function"
) {
    throw new Error("nanojs:node:console requires node:util");
}

if (!processObject) {
    throw new Error("nanojs:node:console requires node:process");
}

const kMaxGroupIndentation = 1000;
const kCounts = Symbol("counts");
const kGroupIndentationWidth = Symbol("kGroupIndentWidth");
const kGroupIndentationString = Symbol("kGroupIndent");
const kColorMode = Symbol("kColorMode");
const kIsConsole = Symbol("kIsConsole");

const optionsMap = new WeakMap();

// ---------------------------------------------------------------------------
// Errors and validation
// ---------------------------------------------------------------------------

function codedError(Constructor, code, message) {
    const error = new Constructor(message);
    error.code = code;
    return error;
}

function describeReceived(value) {
    if (typeof value === "string") return "'" + value + "'";
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    if (typeof value === "object" || typeof value === "function") {
        const name = value.constructor && value.constructor.name;
        return name ? "an instance of " + name : "an object";
    }
    return String(value);
}

function validateWritable(name, value) {
    if (!value || typeof value.write !== "function") {
        throw codedError(
            TypeError,
            "ERR_CONSOLE_WRITABLE_STREAM",
            "Console expects a writable stream instance for " + name,
        );
    }
}

function validateOneOf(value, name, allowed) {
    if (allowed.includes(value)) return;
    const rendered = allowed
        .map((item) => (typeof item === "string" ? "'" + item + "'" : String(item)))
        .join(", ");
    throw codedError(
        TypeError,
        "ERR_INVALID_ARG_VALUE",
        "The argument '" + name + "' must be one of: " + rendered +
            ". Received " + describeReceived(value),
    );
}

function validateInteger(value, name, min, max) {
    if (typeof value !== "number" || !Number.isInteger(value)) {
        throw codedError(
            RangeError,
            "ERR_OUT_OF_RANGE",
            "The value of \"" + name + "\" is out of range. It must be an integer. Received " +
                describeReceived(value),
        );
    }
    if (value < min || value > max) {
        throw codedError(
            RangeError,
            "ERR_OUT_OF_RANGE",
            "The value of \"" + name + "\" is out of range. It must be >= " + min +
                " && <= " + max + ". Received " + value,
        );
    }
}

function validateInspectOptions(value) {
    if (value === null || typeof value !== "object") {
        throw codedError(
            TypeError,
            "ERR_INVALID_ARG_TYPE",
            "The \"options.inspectOptions\" property must be of type object. Received " +
                describeReceived(value),
        );
    }
}

// ---------------------------------------------------------------------------
// Stream helpers
// ---------------------------------------------------------------------------

function addNoopErrorHandler(stream) {
    if (
        stream &&
        typeof stream.listenerCount === "function" &&
        typeof stream.once === "function" &&
        stream.listenerCount("error") === 0
    ) {
        stream.once("error", noop);
    }
}

function removeNoopErrorHandler(stream) {
    if (stream && typeof stream.removeListener === "function") {
        stream.removeListener("error", noop);
    }
}

function noop() {}

function isStackOverflowError(error) {
    return Boolean(
        error &&
        (error.name === "InternalError" ||
            error.name === "RangeError") &&
        /stack overflow/i.test(String(error.message || "")),
    );
}

function createWriteErrorHandler(instance, useStdout) {
    return function consoleWriteErrorHandler(error) {
        const stream = useStdout ? instance._stdout : instance._stderr;
        if (
            error !== null &&
            error !== undefined &&
            !(
                stream &&
                stream._writableState &&
                stream._writableState.errorEmitted
            )
        ) {
            addNoopErrorHandler(stream);
        }
    };
}

// ---------------------------------------------------------------------------
// Formatting and inspect options
// ---------------------------------------------------------------------------

function shouldColorize(stream) {
    if (!stream || !stream.isTTY) return false;
    const env = processObject.env || {};
    if (env.FORCE_COLOR && env.FORCE_COLOR !== "0") return true;
    if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
    if (env.TERM === "dumb") return false;
    return true;
}

function getInspectColor(instance, stream) {
    const mode = instance[kColorMode];
    if (mode === "auto") return shouldColorize(stream);
    return mode === true;
}

function getInspectOptions(instance, stream) {
    const color = getInspectColor(instance, stream);
    const streamOptions = optionsMap.get(instance);
    const options = streamOptions ? streamOptions.get(stream) : undefined;
    if (options) {
        if (options.colors === undefined) options.colors = color;
        return options;
    }
    return color ? { colors: true } : {};
}

function formatArgs(instance, stream, args) {
    if (args.length === 0) return "";
    if (args.length === 1 && typeof args[0] === "string") return args[0];
    const options = getInspectOptions(instance, stream);
    return util.formatWithOptions(options, ...args);
}

function writeToConsole(instance, useStdout, string) {
    const groupIndent = instance[kGroupIndentationString];
    if (groupIndent.length !== 0) {
        if (string.indexOf("\n") !== -1) {
            string = string.replace(/\n/g, "\n" + groupIndent);
        }
        string = groupIndent + string;
    }
    string += "\n";

    const stream = useStdout ? instance._stdout : instance._stderr;
    if (!stream || typeof stream.write !== "function") {
        if (instance._ignoreErrors === false) {
            validateWritable(useStdout ? "stdout" : "stderr", stream);
        }
        return;
    }
    if (instance._ignoreErrors === false) {
        stream.write(string);
        return;
    }

    const previousListeners =
        typeof stream.listenerCount === "function"
            ? stream.listenerCount("error")
            : -1;
    try {
        if (previousListeners === 0) addNoopErrorHandler(stream);
        stream.write(
            string,
            useStdout ? instance._stdoutErrorHandler : instance._stderrErrorHandler,
        );
    } catch (error) {
        if (isStackOverflowError(error)) throw error;
    } finally {
        if (previousListeners === 0) removeNoopErrorHandler(stream);
    }
}

// ---------------------------------------------------------------------------
// Console
// ---------------------------------------------------------------------------

function Console(options /* or: stdout, stderr, ignoreErrors */) {
    if (new.target === undefined) {
        return new Console(arguments[0], arguments[1], arguments[2]);
    }

    let settings = options;
    if (!settings || typeof settings.write === "function") {
        settings = {
            stdout: settings,
            stderr: arguments[1],
            ignoreErrors: arguments[2],
        };
    }

    const stdout = settings.stdout;
    const stderr = settings.stderr === undefined ? stdout : settings.stderr;
    const ignoreErrors =
        settings.ignoreErrors === undefined ? true : settings.ignoreErrors;
    const colorMode =
        settings.colorMode === undefined ? "auto" : settings.colorMode;
    const inspectOptions = settings.inspectOptions;
    const groupIndentation = settings.groupIndentation;

    validateWritable("stdout", stdout);
    validateWritable("stderr", stderr);
    validateOneOf(colorMode, "colorMode", ["auto", true, false]);
    if (groupIndentation !== undefined) {
        validateInteger(
            groupIndentation,
            "groupIndentation",
            0,
            kMaxGroupIndentation,
        );
    }

    if (inspectOptions !== undefined) {
        validateInspectOptions(inspectOptions);
        const map =
            inspectOptions instanceof Map
                ? inspectOptions
                : new Map([
                      [stdout, inspectOptions],
                      [stderr, inspectOptions],
                  ]);
        for (const value of map.values()) {
            if (
                value &&
                value.colors !== undefined &&
                settings.colorMode !== undefined
            ) {
                throw codedError(
                    TypeError,
                    "ERR_INCOMPATIBLE_OPTION_PAIR",
                    "Option \"options.inspectOptions.color\" cannot be used in combination with option \"colorMode\"",
                );
            }
        }
        optionsMap.set(this, map);
    }

    // Bind every prototype method to this instance, matching Node's Console.
    for (const key of Object.keys(Console.prototype)) {
        const method = this[key];
        if (typeof method !== "function") continue;
        const bound = method.bind(this);
        try {
            Object.defineProperty(bound, "name", {
                value: key,
                configurable: true,
            });
        } catch (_) {}
        this[key] = bound;
    }

    Object.defineProperties(this, {
        _stdout: {
            writable: true,
            enumerable: false,
            configurable: true,
            value: stdout,
        },
        _stderr: {
            writable: true,
            enumerable: false,
            configurable: true,
            value: stderr,
        },
        _stdoutErrorHandler: {
            writable: true,
            enumerable: false,
            configurable: true,
            value: createWriteErrorHandler(this, true),
        },
        _stderrErrorHandler: {
            writable: true,
            enumerable: false,
            configurable: true,
            value: createWriteErrorHandler(this, false),
        },
        _ignoreErrors: {
            writable: true,
            enumerable: false,
            configurable: true,
            value: Boolean(ignoreErrors),
        },
        _times: {
            writable: true,
            enumerable: false,
            configurable: true,
            value: new Map(),
        },
        [kCounts]: {
            writable: true,
            enumerable: false,
            configurable: true,
            value: new Map(),
        },
        [kColorMode]: {
            writable: true,
            enumerable: false,
            configurable: true,
            value: colorMode,
        },
        [kIsConsole]: {
            writable: true,
            enumerable: false,
            configurable: true,
            value: true,
        },
        [kGroupIndentationWidth]: {
            writable: true,
            enumerable: false,
            configurable: true,
            value: groupIndentation === undefined ? 2 : groupIndentation,
        },
        [kGroupIndentationString]: {
            writable: true,
            enumerable: false,
            configurable: true,
            value: "",
        },
        [Symbol.toStringTag]: {
            writable: false,
            enumerable: false,
            configurable: true,
            value: "console",
        },
    });
}

Object.defineProperty(Console, Symbol.hasInstance, {
    configurable: true,
    value: function (instance) {
        return Boolean(instance && instance[kIsConsole]);
    },
});

const consoleMethods = {
    log(...args) {
        writeToConsole(this, true, formatArgs(this, this._stdout, args));
    },

    info(...args) {
        writeToConsole(this, true, formatArgs(this, this._stdout, args));
    },

    debug(...args) {
        writeToConsole(this, true, formatArgs(this, this._stdout, args));
    },

    warn(...args) {
        writeToConsole(this, false, formatArgs(this, this._stderr, args));
    },

    error(...args) {
        writeToConsole(this, false, formatArgs(this, this._stderr, args));
    },

    dir(object, options) {
        const inspectOptions = getInspectOptions(this, this._stdout);
        writeToConsole(
            this,
            true,
            util.inspect(object, {
                customInspect: false,
                ...inspectOptions,
                ...(options === undefined ? {} : options),
            }),
        );
    },

    time(label = "default") {
        label = `${label}`;
        if (this._times.has(label)) {
            emitWarning(
                "Label '" + label + "' already exists for console.time()",
            );
            return;
        }
        this._times.set(label, startTimer());
    },

    timeEnd(label = "default") {
        label = `${label}`;
        const start = this._times.get(label);
        if (start === undefined) {
            emitWarning(
                "No such label '" + label + "' for console.timeEnd()",
            );
            return;
        }
        const formatted = formatTime(elapsedMilliseconds(start));
        this.log("%s: %s", label, formatted);
        this._times.delete(label);
    },

    timeLog(label = "default", ...data) {
        label = `${label}`;
        const start = this._times.get(label);
        if (start === undefined) {
            emitWarning(
                "No such label '" + label + "' for console.timeLog()",
            );
            return;
        }
        const formatted = formatTime(elapsedMilliseconds(start));
        this.log("%s: %s", label, formatted, ...data);
    },

    trace(...args) {
        const message = formatArgs(this, this._stderr, args);
        const header = message ? "Trace: " + message : "Trace";
        let frames = "";
        try {
            const error = { name: "Trace", message };
            if (typeof Error.captureStackTrace === "function") {
                Error.captureStackTrace(error, Console.prototype.trace);
            } else {
                error.stack = new Error(message).stack;
            }
            frames = String(error.stack || "");
        } catch (_) {}
        const lines = frames.split("\n");
        while (lines.length !== 0 && !/^\s+at\s/.test(lines[0])) {
            lines.shift();
        }
        frames = lines.join("\n").replace(/\s+$/, "");
        this.error(frames ? header + "\n" + frames : header);
    },

    assert(expression, ...args) {
        if (expression) return;
        if (args.length !== 0 && typeof args[0] === "string") {
            args[0] = "Assertion failed: " + args[0];
        } else {
            args.unshift("Assertion failed");
        }
        this.warn(...args);
    },

    clear() {
        const stream = this._stdout;
        if (!stream || !stream.isTTY) return;
        const env = processObject.env || {};
        if (env.TERM === "dumb") return;
        stream.write("\x1b[1;1H");
        stream.write("\x1b[0J");
    },

    count(label = "default") {
        label = `${label}`;
        const counts = this[kCounts];
        const previous = counts.get(label);
        const count = previous === undefined ? 1 : previous + 1;
        counts.set(label, count);
        this.log(label + ": " + count);
    },

    countReset(label = "default") {
        const counts = this[kCounts];
        if (!counts.has(label)) {
            emitWarning("Count for '" + label + "' does not exist");
            return;
        }
        counts.delete(`${label}`);
    },

    group(...data) {
        if (data.length !== 0) this.log(...data);
        this[kGroupIndentationString] += " ".repeat(
            this[kGroupIndentationWidth],
        );
    },

    groupEnd() {
        const current = this[kGroupIndentationString];
        const width = this[kGroupIndentationWidth];
        this[kGroupIndentationString] = current.slice(
            0,
            current.length - width,
        );
    },

    table(tabularData, properties) {
        if (properties !== undefined && !Array.isArray(properties)) {
            throw codedError(
                TypeError,
                "ERR_INVALID_ARG_TYPE",
                "The \"properties\" argument must be an instance of Array. Received " +
                    describeReceived(properties),
            );
        }
        if (tabularData === null || typeof tabularData !== "object") {
            return this.log(tabularData);
        }

        const inspectCell = (value) => {
            const depth =
                value !== null &&
                typeof value === "object" &&
                !isArrayLike(value) &&
                Object.keys(value).length > 2
                    ? -1
                    : 0;
            return util.inspect(value, {
                depth,
                maxArrayLength: 3,
                breakLength: Infinity,
                ...getInspectOptions(this, this._stdout),
            });
        };
        const indexArray = (length) => {
            const output = [];
            for (let index = 0; index < length; index += 1) {
                output.push(inspectCell(index));
            }
            return output;
        };
        const render = (head, columns) =>
            this.log(renderTable(head, columns));

        const iteratorKind = tableIteratorKind(tabularData);
        if (iteratorKind === "map") {
            const keys = [];
            const values = [];
            let length = 0;
            for (const entry of tabularData) {
                keys.push(inspectCell(entry[0]));
                values.push(inspectCell(entry[1]));
                length += 1;
            }
            return render(
                ["(iteration index)", "Key", "Values"],
                [indexArray(length), keys, values],
            );
        }
        if (iteratorKind === "set") {
            const values = [];
            let length = 0;
            for (const value of tabularData) {
                values.push(inspectCell(value));
                length += 1;
            }
            return render(
                ["(iteration index)", "Values"],
                [indexArray(length), values],
            );
        }

        if (tabularData instanceof Map) {
            const keys = [];
            const values = [];
            let length = 0;
            for (const [key, value] of tabularData) {
                keys.push(inspectCell(key));
                values.push(inspectCell(value));
                length += 1;
            }
            return render(
                ["(iteration index)", "Key", "Values"],
                [indexArray(length), keys, values],
            );
        }

        if (tabularData instanceof Set) {
            const values = [];
            let length = 0;
            for (const value of tabularData) {
                values.push(inspectCell(value));
                length += 1;
            }
            return render(
                ["(iteration index)", "Values"],
                [indexArray(length), values],
            );
        }

        const columns = Object.create(null);
        let hasPrimitives = false;
        const primitiveValues = [];
        const indexKeys = Object.keys(tabularData);

        for (let index = 0; index < indexKeys.length; index += 1) {
            const item = tabularData[indexKeys[index]];
            const primitive =
                item === null ||
                (typeof item !== "function" && typeof item !== "object");
            if (properties === undefined && primitive) {
                hasPrimitives = true;
                primitiveValues[index] = inspectCell(item);
                continue;
            }
            const keys = properties || Object.keys(item);
            for (const key of keys) {
                if (columns[key] === undefined) columns[key] = [];
                if (
                    (primitive && properties) ||
                    !Object.prototype.hasOwnProperty.call(item, key)
                ) {
                    columns[key][index] = "";
                } else {
                    columns[key][index] = inspectCell(item[key]);
                }
            }
        }

        const head = Object.keys(columns);
        const body = head.map((key) => columns[key]);
        if (hasPrimitives) {
            head.push("Values");
            body.push(primitiveValues);
        }
        head.unshift("(index)");
        body.unshift(indexKeys);
        return render(head, body);
    },
};

Console.prototype.log = consoleMethods.log;
Console.prototype.info = consoleMethods.info;
Console.prototype.debug = consoleMethods.debug;
Console.prototype.warn = consoleMethods.warn;
Console.prototype.error = consoleMethods.error;
Console.prototype.dir = consoleMethods.dir;
Console.prototype.time = consoleMethods.time;
Console.prototype.timeEnd = consoleMethods.timeEnd;
Console.prototype.timeLog = consoleMethods.timeLog;
Console.prototype.trace = consoleMethods.trace;
Console.prototype.assert = consoleMethods.assert;
Console.prototype.clear = consoleMethods.clear;
Console.prototype.count = consoleMethods.count;
Console.prototype.countReset = consoleMethods.countReset;
Console.prototype.group = consoleMethods.group;
Console.prototype.groupEnd = consoleMethods.groupEnd;
Console.prototype.table = consoleMethods.table;
Console.prototype.dirxml = Console.prototype.log;
Console.prototype.groupCollapsed = Console.prototype.group;

// ---------------------------------------------------------------------------
// Inspector-style module methods
// ---------------------------------------------------------------------------

// Node exposes these on the module console (and on consoles returned by
// context()) but not on Console.prototype. nanojs has no inspector backend,
// so profile/profileEnd/timeStamp validate their optional labels and are
// otherwise inert, matching Node without a connected inspector.
function validateOptionalLabel(label) {
    if (label !== undefined) `${label}`;
}

function profile(...args) {
    validateOptionalLabel(args[0]);
}

function profileEnd(...args) {
    validateOptionalLabel(args[0]);
}

function timeStamp(...args) {
    validateOptionalLabel(args[0]);
}

function installInspectorMethods(target) {
    Object.defineProperties(target, {
        profile: {
            writable: true,
            enumerable: true,
            configurable: true,
            value: profile,
        },
        profileEnd: {
            writable: true,
            enumerable: true,
            configurable: true,
            value: profileEnd,
        },
        timeStamp: {
            writable: true,
            enumerable: true,
            configurable: true,
            value: timeStamp,
        },
    });
    return target;
}

function context(name) {
    // Node coerces the name, so Symbol still throws its conversion TypeError.
    `${name}`;

    const child = new Console({
        stdout: this._stdout,
        stderr: this._stderr,
        ignoreErrors: this._ignoreErrors,
        groupIndentation: this[kGroupIndentationWidth],
    });
    // Share the parent's color mode and inspect options without re-running
    // constructor validation against options that logging may have mutated.
    child[kColorMode] = this[kColorMode];
    const inspectOptions = optionsMap.get(this);
    if (inspectOptions !== undefined) optionsMap.set(child, inspectOptions);
    return installInspectorMethods(child);
}

function createTask(...args) {
    const name = args[0];
    if (typeof name !== "string" || name.length === 0) {
        throw new Error("First argument must be a non-empty string.");
    }

    const asyncHooks = getBuiltin("node:async_hooks");
    const snapshot =
        asyncHooks &&
        asyncHooks.AsyncLocalStorage &&
        typeof asyncHooks.AsyncLocalStorage.snapshot === "function"
            ? asyncHooks.AsyncLocalStorage.snapshot()
            : null;

    return {
        run(...runArgs) {
            const callback = runArgs[0];
            if (typeof callback !== "function") {
                throw new Error("First argument must be a function.");
            }
            return snapshot === null ? callback() : snapshot(callback);
        },
    };
}

// ---------------------------------------------------------------------------
// Timing and warnings
// ---------------------------------------------------------------------------

function performanceNow() {
    if (
        typeof performance !== "undefined" &&
        typeof performance.now === "function"
    ) {
        return performance.now();
    }
    return Date.now();
}

function startTimer() {
    if (typeof processObject.hrtime === "function") {
        return processObject.hrtime();
    }
    return performanceNow();
}

function elapsedMilliseconds(start) {
    if (Array.isArray(start) && typeof processObject.hrtime === "function") {
        const elapsed = processObject.hrtime(start);
        return elapsed[0] * 1000 + elapsed[1] / 1e6;
    }
    return performanceNow() - start;
}

function pad(value) {
    return String(value).padStart(2, "0");
}

function formatTime(milliseconds) {
    let ms = milliseconds;
    let hours = 0;
    let minutes = 0;
    let seconds = 0;

    if (ms >= 1000) {
        if (ms >= 60 * 1000) {
            if (ms >= 60 * 60 * 1000) {
                hours = Math.floor(ms / (60 * 60 * 1000));
                ms %= 60 * 60 * 1000;
            }
            minutes = Math.floor(ms / (60 * 1000));
            ms %= 60 * 1000;
        }
        seconds = ms / 1000;
    }

    if (hours !== 0 || minutes !== 0) {
        const parts = seconds.toFixed(3).split(".");
        const wholeSeconds = parts[0];
        const fraction = parts[1];
        const prefix = hours !== 0 ? hours + ":" + pad(minutes) : String(minutes);
        return (
            prefix + ":" + pad(wholeSeconds) + "." + fraction +
            " (" + (hours !== 0 ? "h:m" : "") + "m:ss.mmm)"
        );
    }
    if (seconds !== 0) return seconds.toFixed(3) + "s";
    return String(Number(ms.toFixed(3))) + "ms";
}

function emitWarning(message) {
    if (typeof processObject.emitWarning === "function") {
        processObject.emitWarning(message);
        return;
    }
    const stream = processObject.stderr;
    if (stream && typeof stream.write === "function") {
        try {
            stream.write("Warning: " + message + "\n");
        } catch (_) {}
    }
}

// ---------------------------------------------------------------------------
// Table rendering (mirrors Node's internal/cli_table output)
// ---------------------------------------------------------------------------

const tableChars = {
    middleMiddle: "\u2500",
    rowMiddle: "\u253c",
    topRight: "\u2510",
    topLeft: "\u250c",
    leftMiddle: "\u251c",
    topMiddle: "\u252c",
    bottomRight: "\u2518",
    bottomLeft: "\u2514",
    bottomMiddle: "\u2534",
    rightMiddle: "\u2524",
    left: "\u2502 ",
    right: " \u2502",
    middle: " \u2502 ",
};

function isArrayLike(value) {
    return Array.isArray(value) || ArrayBuffer.isView(value);
}

function tableIteratorKind(value) {
    if (
        value === null ||
        typeof value !== "object" ||
        typeof value.next !== "function"
    ) {
        return null;
    }
    const tag = Object.prototype.toString.call(value);
    if (tag === "[object Map Iterator]") return "map";
    if (tag === "[object Set Iterator]") return "set";
    return null;
}

const ANSI_PATTERN = /\u001b\[[0-9;]*[A-Za-z]/g;

function isCombiningCodePoint(code) {
    return (
        (code >= 0x0300 && code <= 0x036f) ||
        (code >= 0x1ab0 && code <= 0x1aff) ||
        (code >= 0x1dc0 && code <= 0x1dff) ||
        (code >= 0x200b && code <= 0x200f) ||
        (code >= 0x20d0 && code <= 0x20ff) ||
        (code >= 0xfe20 && code <= 0xfe2f) ||
        code === 0xfeff
    );
}

function isWideCodePoint(code) {
    return (
        (code >= 0x1100 && code <= 0x115f) ||
        code === 0x2329 ||
        code === 0x232a ||
        (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
        (code >= 0xac00 && code <= 0xd7a3) ||
        (code >= 0xf900 && code <= 0xfaff) ||
        (code >= 0xfe10 && code <= 0xfe19) ||
        (code >= 0xfe30 && code <= 0xfe6f) ||
        (code >= 0xff00 && code <= 0xff60) ||
        (code >= 0xffe0 && code <= 0xffe6) ||
        (code >= 0x1f300 && code <= 0x1faff) ||
        (code >= 0x20000 && code <= 0x3fffd)
    );
}

function stringWidth(value) {
    const text = String(value).replace(ANSI_PATTERN, "");
    let width = 0;
    for (const character of text) {
        const code = character.codePointAt(0);
        if (code < 32 || (code >= 0x7f && code < 0xa0)) continue;
        if (isCombiningCodePoint(code)) continue;
        width += isWideCodePoint(code) ? 2 : 1;
    }
    return width;
}

function renderTableRow(row, widths) {
    let output = tableChars.left;
    for (let index = 0; index < row.length; index += 1) {
        const cell = row[index] === undefined ? "" : String(row[index]);
        const needed = widths[index] - stringWidth(cell);
        output += cell + " ".repeat(Math.ceil(needed));
        if (index !== row.length - 1) output += tableChars.middle;
    }
    return output + tableChars.right;
}

function renderTable(head, columns) {
    const rows = [];
    const widths = head.map((value) => stringWidth(value));
    let longestColumn = 0;
    for (const column of columns) {
        if (column.length > longestColumn) longestColumn = column.length;
    }

    for (let index = 0; index < head.length; index += 1) {
        const column = columns[index];
        for (let rowIndex = 0; rowIndex < longestColumn; rowIndex += 1) {
            if (rows[rowIndex] === undefined) rows[rowIndex] = [];
            const cell =
                column &&
                Object.prototype.hasOwnProperty.call(column, rowIndex)
                    ? column[rowIndex]
                    : "";
            rows[rowIndex][index] = cell;
            const counted = stringWidth(cell);
            if (counted > widths[index]) widths[index] = counted;
        }
    }

    const divider = widths.map((width) =>
        tableChars.middleMiddle.repeat(width + 2),
    );

    let result =
        tableChars.topLeft +
        divider.join(tableChars.topMiddle) +
        tableChars.topRight + "\n" +
        renderTableRow(head, widths) + "\n" +
        tableChars.leftMiddle +
        divider.join(tableChars.rowMiddle) +
        tableChars.rightMiddle + "\n";
    for (const row of rows) {
        result += renderTableRow(row, widths) + "\n";
    }
    result +=
        tableChars.bottomLeft +
        divider.join(tableChars.bottomMiddle) +
        tableChars.bottomRight;
    return result;
}

// ---------------------------------------------------------------------------
// Module object
// ---------------------------------------------------------------------------

function currentStdout() {
    return processObject.stdout;
}

function currentStderr() {
    return processObject.stderr;
}

const consoleObject = new Console({
    stdout: currentStdout(),
    stderr: currentStderr(),
});

// The singleton has its own bound methods and an ordinary object
// prototype. Console[Symbol.hasInstance] recognizes the shared brand.
Object.setPrototypeOf(consoleObject, Object.create(Object.prototype));

// Node's global console reads process.stdout/stderr lazily so that replacing
// process streams is reflected. Do the same for the module singleton.
let stdoutOverride;
let stderrOverride;
Object.defineProperties(consoleObject, {
    _stdout: {
        enumerable: false,
        configurable: true,
        get() {
            return stdoutOverride || currentStdout();
        },
        set(value) {
            stdoutOverride = value;
        },
    },
    _stderr: {
        enumerable: false,
        configurable: true,
        get() {
            return stderrOverride || currentStderr();
        },
        set(value) {
            stderrOverride = value;
        },
    },
});

consoleObject.Console = Console;
consoleObject.createTask = createTask;
installInspectorMethods(consoleObject);

// Node's module console methods stay bound when detached (the registry's
// global console binds its methods too), so context() must not depend on a
// call-site receiver.
const boundContext = context.bind(consoleObject);
Object.defineProperty(boundContext, "name", {
    value: "context",
    configurable: true,
});
Object.defineProperty(consoleObject, "context", {
    writable: true,
    enumerable: true,
    configurable: true,
    value: boundContext,
});

// Keep WinterTC's object and output sinks, sharing Node's placeholder formatter.
if (globalThis.console) {
    for (const name of ["log", "info", "debug", "warn", "error"]) {
        const write = globalThis.console[name];
        globalThis.console[name] = (...args) => {
            if (args.length > 1 && typeof args[0] === "string" && args[0].includes("%")) {
                write(util.format(...args));
            } else {
                write(...args);
            }
        };
    }
}

export default consoleObject;
