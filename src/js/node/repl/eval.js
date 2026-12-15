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

function expression(code) {
    const trimmed = code.trim();
    return /^\{|^function\s*\(/.test(trimmed) ? "(" + trimmed + ")" : code;
}

export function isValidSyntax(code) {
    validateString(code, "code");
    try {
        new vm.Script(expression(code));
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
    let source = expression(code);
    const asyncExpression = /\bawait\b/.test(code) && !/\basync\b/.test(code);
    if (asyncExpression) source = "(async () => (" + source.trim().replace(/;$/, "") + "))()";
    if (this.replMode === REPL_MODE_STRICT) source = '"use strict";\n' + source;
    let result;
    try {
        const script = new vm.Script(source, { filename });
        result = this.useGlobal ? script.runInThisContext() : script.runInContext(context);
    } catch (error) {
        if (
            error.name === "SyntaxError" &&
            /(?:unexpected end|unexpected token in expression: ''|expecting ['"]?[})\]]|unterminated)/i.test(
                error.message
            )
        )
            return callback(new Recoverable(error));
        return callback(error);
    }
    if (asyncExpression) result.then((value) => callback(null, value), callback);
    else callback(null, result);
}
