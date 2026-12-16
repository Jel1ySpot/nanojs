import { codedError, invalidArgType, invalidArgValue } from "./errors.js";
import {
    contextHandles,
    checkCode,
    checkSandbox,
    isContext,
    normalizeOptions,
} from "./vm/options.js";
import { createContext, DONT_CONTEXTIFY } from "./vm/context.js";
import { Module, SourceTextModule, SyntheticModule } from "./vm/modules.js";
import native from "njs:native/vm";
import { displayFrames, rememberDiagnostic } from "./stack_trace.js";
import { cachedData, checkData } from "./vm/cache.js";
import std from "njs:native/std";

const heap = std.heap;
const DEFAULT_FILENAME = "evalmachine.<anonymous>";
import { USE_MAIN_CONTEXT_DEFAULT_LOADER, importer } from "./vm/imports.js";
function mergeOptions(base, extra) {
    return { ...base, ...extra };
}

function handleFor(contextObject) {
    checkSandbox(contextObject);
    const handle = contextHandles.get(contextObject);
    if (handle === undefined) {
        throw invalidArgType("contextifiedObject", "an vm.Context", contextObject);
    }
    return handle;
}

function execute(code, handle, options, referrer = () => undefined) {
    const callback = importer(options.importModuleDynamically, referrer);
    const {
        filename = DEFAULT_FILENAME,
        lineOffset = 0,
        columnOffset = 0,
        timeout = 0,
        displayErrors = true,
    } = options;
    const watch = options.breakOnSigint && native.sigint;
    if (watch) watch(true);
    try {
        return handle
            ? native.runInContext(
                  handle,
                  code,
                  filename,
                  lineOffset,
                  columnOffset,
                  timeout,
                  callback
              )
            : native.runInThisContext(code, filename, lineOffset, columnOffset, timeout, callback);
    } catch (error) {
        if (Error.isError(error) && typeof error.stack === "string") {
            const frame = error.stack.split("\n").find((line) => line.includes(filename + ":"));
            const position = frame
                ?.slice(frame.lastIndexOf(filename + ":") + filename.length + 1)
                .match(/^(\d+):(\d+)/);
            if (position) {
                const row = Number(position[1]);
                const source = code.split("\n")[row - lineOffset - 1];
                if (source !== undefined) {
                    const column = Math.max(0, Number(position[2]) - columnOffset - 1);
                    const caret = source.lastIndexOf("throw ", column);
                    const prefix =
                        filename +
                        ":" +
                        row +
                        "\n" +
                        source +
                        "\n" +
                        " ".repeat(caret < 0 ? Math.min(column, source.length) : caret) +
                        "^\n\n";
                    if (
                        Object.isExtensible(error) &&
                        Object.getOwnPropertyDescriptor(error, "stack")?.writable !== false
                    ) {
                        const location = source.lastIndexOf("new ", column);
                        const stack =
                            location >= 0 && location + 4 === column
                                ? error.stack.replace(
                                      frame,
                                      frame.replace(
                                          filename + ":" + row + ":" + position[2],
                                          filename + ":" + row + ":" + (Number(position[2]) - 4)
                                      )
                                  )
                                : error.stack;
                        const frames =
                            error.name === "SyntaxError"
                                ? stack
                                      .split("\n")
                                      .filter((line) => line !== frame)
                                      .join("\n")
                                : stack;
                        const diagnostic = prefix + String(error) + "\n" + displayFrames(frames);
                        rememberDiagnostic(error, diagnostic);
                        if (displayErrors) error.stack = diagnostic;
                    }
                }
            }
        }
        throw error;
    } finally {
        if (watch && watch(false))
            throw codedError(
                "ERR_SCRIPT_EXECUTION_INTERRUPTED",
                "Script execution was interrupted by `SIGINT`"
            );
    }
}
function runInContext(code, contextObject, options) {
    checkCode(code);
    return execute(code, handleFor(contextObject), normalizeOptions(options));
}

function runInNewContext(code, contextObject, options) {
    checkCode(code);
    const normalized = normalizeOptions(options);
    const sandbox = createContext(contextObject, {
        name: normalized.contextName,
        origin: normalized.contextOrigin,
        codeGeneration: options?.contextCodeGeneration,
        microtaskMode: options?.microtaskMode,
    });
    return runInContext(code, sandbox, normalized);
}

function runInThisContext(code, options) {
    checkCode(code);
    return execute(code, 0, normalizeOptions(options));
}

class Script {
    constructor(code, options) {
        checkCode(code);
        this._code = code;
        for (const match of code.matchAll(/^[ \t]*\/\/[#@]\s*sourceMappingURL=([^\s]+)\s*$/gm))
            this.sourceMapURL = match[1];
        this._options = normalizeOptions(options);
        const filename =
            this._options.filename === undefined ? DEFAULT_FILENAME : this._options.filename;
        // Node validates syntax when the Script is constructed.  QuickJS
        // compiles the source in the main realm without running it.
        native.validateSource(
            code,
            filename,
            this._options.lineOffset === undefined ? 0 : this._options.lineOffset,
            this._options.columnOffset === undefined ? 0 : this._options.columnOffset
        );
        checkData(this, code, options);
    }
    createCachedData() {
        return cachedData(this, this._code);
    }

    runInContext(contextObject, options) {
        return execute(
            this._code,
            handleFor(contextObject),
            mergeOptions(this._options, normalizeOptions(options, false)),
            () => this
        );
    }
    runInNewContext(contextObject, options) {
        if (typeof this?.runInContext !== "function")
            throw new TypeError("this.runInContext is not a function");
        return this.runInContext(
            createContext(contextObject, {
                name: options?.contextName,
                origin: options?.contextOrigin,
                codeGeneration: options?.contextCodeGeneration,
                microtaskMode: options?.microtaskMode,
            }),
            options
        );
    }
    runInThisContext(options) {
        return execute(
            this._code,
            0,
            mergeOptions(this._options, normalizeOptions(options, false)),
            () => this
        );
    }
    get [Symbol.toStringTag]() {
        return "Script";
    }
}

function compileFunction(code, params, options) {
    checkCode(code);
    if (params === undefined) params = [];
    if (!Array.isArray(params)) {
        throw invalidArgType("params", "Array", params);
    }
    const parameterNames = [];
    for (const param of params) {
        if (typeof param !== "string") {
            throw invalidArgType("params", "Array of strings", params);
        }
        parameterNames.push(param);
    }
    if (options !== undefined && options !== null && typeof options !== "object") {
        throw invalidArgType("options", "object", options);
    }
    const normalized = normalizeOptions(options, false);
    let parsingContext = null;
    let handle = 0;
    let contextExtensions = [];
    if (options && options.parsingContext !== undefined) {
        if (!contextHandles.has(options.parsingContext)) {
            throw invalidArgType("options.parsingContext", "Context", options.parsingContext);
        }
        parsingContext = options.parsingContext;
        handle = contextHandles.get(parsingContext);
    }
    if (options && options.contextExtensions !== undefined) {
        if (!Array.isArray(options.contextExtensions)) {
            throw invalidArgType("options.contextExtensions", "Array", options.contextExtensions);
        }
        for (let i = 0; i < options.contextExtensions.length; i++) {
            const extension = options.contextExtensions[i];
            if (extension === null || typeof extension !== "object")
                throw invalidArgType("options.contextExtensions[" + i + "]", "object", extension);
            contextExtensions.push(extension);
        }
    }
    let source = "(function (" + parameterNames.join(", ") + ") {\n" + code + "\n})";
    if (!native.validateFunction(source)) throw new SyntaxError("Unexpected token '}'");
    if (contextExtensions.length) {
        const scopes = contextExtensions.map((_, index) => "with(scopes[" + index + "]){").join("");
        source =
            "(function(scopes){" +
            scopes +
            "return " +
            source +
            ";" +
            "}".repeat(contextExtensions.length) +
            "})";
    }
    let fn = execute(
        source,
        handle,
        { ...normalized, filename: normalized.filename ?? "<anonymous>", columnOffset: 0 },
        () => fn
    );
    if (contextExtensions.length) fn = fn(contextExtensions);
    native.markFunction(fn, normalized.columnOffset ?? 0);
    checkData(fn, source, options);
    return fn;
}

function createScript(code, options) {
    return new Script(code, options);
}

let warnedMemory = false;
function measureMemory(options) {
    if (options !== undefined && (options === null || typeof options !== "object")) {
        throw invalidArgType("options", "object", options);
    }
    const mode = options && options.mode !== undefined ? options.mode : "summary";
    if (mode !== "summary" && mode !== "detailed") {
        throw invalidArgValue("options.mode", mode, "must be 'summary' or 'detailed'");
    }
    if (options && options.execution !== undefined) {
        const execution = options.execution;
        if (execution !== "default" && execution !== "eager") {
            throw invalidArgValue("options.execution", execution, "must be 'default' or 'eager'");
        }
    }
    if (!heap || typeof heap.statistics !== "function") {
        throw codedError(
            "ERR_NANOJS_UNSUPPORTED",
            "vm.measureMemory requires the native heap statistics bridge"
        );
    }
    if (!warnedMemory) {
        warnedMemory = true;
        process.emitWarning(
            "vm.measureMemory is an experimental feature and might change at any time",
            "ExperimentalWarning"
        );
    }
    const used = heap.statistics().mallocSize;
    const [current, ...others] = native.memoryByContext();
    const shared = Math.max(0, used - current - others.reduce((a, b) => a + b, 0));
    const entry = (bytes) => ({ jsMemoryEstimate: bytes, jsMemoryRange: [bytes, bytes + shared] });
    return Promise.resolve({
        total: { jsMemoryEstimate: used, jsMemoryRange: [used, used] },
        current: entry(current),
        other: mode === "detailed" ? others.map(entry) : [],
    });
}

const constants = Object.create(null);
constants.USE_MAIN_CONTEXT_DEFAULT_LOADER = USE_MAIN_CONTEXT_DEFAULT_LOADER;
constants.DONT_CONTEXTIFY = DONT_CONTEXTIFY;
Object.freeze(constants);

const vm = {
    createContext,
    isContext,
    runInContext,
    runInNewContext,
    runInThisContext,
    Script,
    Module,
    SyntheticModule,
    SourceTextModule,
    compileFunction,
    createScript,
    constants,
    measureMemory,
};

export default vm;
