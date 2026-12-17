import vm from "../vm.js";
import util from "../util.js";
import { validateString } from "../validators.js";

export const REPL_MODE_SLOPPY = Symbol("repl-sloppy");
export const REPL_MODE_STRICT = Symbol("repl-strict");
export class Recoverable extends SyntaxError {
    constructor(err) {
        super();
        this.err = err;
    }
}

export function writer(value) {
    return util.inspect(value, writer.options);
}
writer.options = { ...util.inspect.defaultOptions, showProxy: true };
Object.defineProperty(util.inspect, "replDefaults", { value: writer.options, configurable: true });

function expression(code) {
    const trimmed = code.trim();
    return (/^\{/.test(trimmed) && !trimmed.includes(";")) || /^function\s*\(/.test(trimmed)
        ? "(" + trimmed + ")"
        : code;
}

function compile(code, options, strict = false, asyncExpression = false) {
    const prefix = strict ? '"use strict"; void 0;\n' : "";
    const source = expression(code);
    if (asyncExpression)
        return new vm.Script(
            prefix + "(async () => (" + source.trim().replace(/;$/, "") + "))()",
            options
        );
    try {
        return new vm.Script(prefix + source, options);
    } catch (error) {
        // A leading brace can also start a statement block. Retry only
        // compilation, never evaluation, so a throwing body runs once.
        if (source === code || !code.trimStart().startsWith("{") || error.name !== "SyntaxError")
            throw error;
        return new vm.Script(prefix + code, options);
    }
}

export function isValidSyntax(code) {
    validateString(code, "code");
    try {
        compile(code);
        return true;
    } catch (error) {
        if (error.name !== "SyntaxError") throw error;
        if (!/\bawait\b/.test(code)) return false;
        try {
            new vm.Script("(async () => {" + code + "\n})");
            return true;
        } catch (failure) {
            if (failure.name !== "SyntaxError") throw failure;
            return false;
        }
    }
}

export function evaluate(code, context, filename, callback) {
    const asyncExpression = /\bawait\b/.test(code) && !/\basync\b/.test(code);
    let result;
    try {
        let script;
        const prepare = Error.prepareStackTrace;
        try {
            if (prepare) Error.prepareStackTrace = undefined;
            script = compile(
                code,
                {
                    filename,
                    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
                },
                this.replMode === REPL_MODE_STRICT,
                asyncExpression
            );
        } finally {
            if (prepare) Error.prepareStackTrace = prepare;
        }
        const options = { breakOnSigint: this.breakEvalOnSigint, displayErrors: false };
        result = this.useGlobal
            ? script.runInThisContext(options)
            : script.runInContext(context, options);
    } catch (error) {
        if (
            error?.name === "SyntaxError" &&
            (/[({[]\s*$/.test(code) ||
                (this._buffer && error.message === "unexpected token in expression: ''") ||
                /(?:unexpected end|expecting ['"]?[})\]]|unterminated)/i.test(error.message) ||
                (error.message === "Invalid or unexpected token" && /\\\r?\n$/.test(code)) ||
                (error.message === "invalid property name" && /[{,]\s*$/.test(code)) ||
                (error.message === "missing formal parameter" && /[(,]\s*$/.test(code)))
        )
            return callback(new Recoverable(error));
        if (error == null) {
            this._showError(error);
            this.clearBufferedCommand();
            return this.displayPrompt();
        }
        return callback(error);
    }
    if (asyncExpression) result.then((value) => callback(null, value), callback);
    else callback(null, result);
}
