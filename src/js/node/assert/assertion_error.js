import { validateObject } from "../validators.js";
import { internal } from "../util.js";
import { difference } from "./diff.js";
import { path } from "../../core.js";
import std from "njs:native/std";
import { callSites } from "../util/call_sites.js";

export const settings = Symbol("options");

function display(value) {
    if (Array.isArray(value)) return "[Array]";
    if (Error.isError(value)) return internal.inspect(value).trimEnd().replaceAll("\n", "\n  ");
    if (typeof value !== "string") return internal.inspect(value);
    const lines = value.split("\n", 11);
    const text =
        lines.length > 10
            ? lines.slice(0, 10).join("\n") + "\n..."
            : value.length > 512
              ? value.slice(0, -512) + "..."
              : value;
    return internal.inspect(text, { compact: false }).replaceAll("\n", "\n  ");
}

export class AssertionError extends Error {
    constructor(options) {
        validateObject(options, "options");
        const { actual, expected, operator, message, diff = "simple", details } = options;
        super(difference(actual, expected, operator, message, diff));
        Object.defineProperty(this, "name", {
            __proto__: null,
            value: "AssertionError",
            writable: true,
            configurable: true,
        });
        this.generatedMessage = message == null;
        this.code = "ERR_ASSERTION";
        this.actual = actual;
        this.expected = expected;
        this.operator = operator;
        this.diff = diff;
        if (Array.isArray(details)) {
            for (const [index, detail] of details.entries()) {
                for (const key of ["message", "actual", "expected", "operator"])
                    this[`${key} ${index}`] = detail[key];
                this[`stack trace ${index}`] = detail.stack;
            }
        }
        const start = options.stackStartFn ?? options.stackStartFunction;
        if (typeof start === "function") Error.captureStackTrace(this, start);
        if (typeof this.stack !== "string") return;
        const frames = this.stack
            .split("\n")
            .filter(
                (line) =>
                    !line.includes("njs:internal/node/assert") ||
                    line.startsWith("    at rejects (") ||
                    line.startsWith("    at doesNotReject (")
            );
        const trace = frames.join("\n").trimEnd();
        this.stack = this.toString() + (trace ? "\n" + trace : "");
    }
    toString() {
        return `${this.name} [${this.code}]: ${this.message}`;
    }
    [Symbol.for("nodejs.util.inspect.custom")]() {
        return `${this.stack} {\n  generatedMessage: ${this.generatedMessage},\n  code: '${this.code}',\n  actual: ${display(this.actual)},\n  expected: ${display(this.expected)},\n  operator: ${display(this.operator)},\n  diff: ${display(this.diff)}\n}`;
    }
}

export function failure(
    receiver,
    actual,
    expected,
    operator,
    message,
    generated = message == null,
    stackStartFn
) {
    if (Error.isError(message)) throw message;
    const error = new AssertionError({
        actual,
        expected,
        operator,
        message,
        stackStartFn,
        diff: receiver?.[settings]?.diff,
    });
    error.generatedMessage = generated;
    return error;
}

export function expression() {
    const frame = callSites(12).find(
        (site) => !site.isNative() && !site.getFileName()?.startsWith("njs:internal/")
    );
    if (!frame) return;
    const filename = frame.getFileName(),
        row = frame.getLineNumber(),
        column = frame.getColumnNumber();
    let text;
    if (frame.isEval() || filename === "<input>") {
        text = Function.prototype.toString.call(frame.getFunction());
    } else {
        if (!filename || !path.isAbsolute(filename)) return;
        try {
            text = std.fs.readTextFileSync(filename);
        } catch (error) {
            if (["ENOENT", "EACCES", "ENOTDIR", "EISDIR", "ERR_ACCESS_DENIED"].includes(error.code))
                return;
            throw error;
        }
    }
    const lines = text.split("\n", row);
    let line = lines.at(-1);
    if (!line) return;
    let end = column;
    if (!line.slice(0, end).includes("(") && lines.at(-2)?.trimEnd().endsWith("(")) {
        line = lines.at(-2);
        end = line.length;
    }
    const boundary = Math.max(line.lastIndexOf(";", end - 1), line.lastIndexOf("{", end - 1));
    const identifier = /[\p{ID_Start}_$][\p{ID_Continue}.$]*(?:\[['"][^'"\]]+['"]\])*\s*\(/gu;
    identifier.lastIndex = boundary + 1;
    const call = identifier.exec(line);
    if (!call || call.index >= end) return;
    let depth = 0,
        quote;
    for (let i = call.index; i < line.length; i++) {
        const c = line[i];
        if (quote) {
            if (c === "\\") i++;
            else if (c === quote) quote = undefined;
        } else if (c === '"' || c === "'" || c === "`") quote = c;
        else if (c === "(") depth++;
        else if (c === ")" && --depth === 0)
            return line
                .slice(call.index, i + 1)
                .replace(
                    /[\x00-\x1f]/g,
                    (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0")
                );
    }
    return line.slice(call.index).trimEnd();
}
