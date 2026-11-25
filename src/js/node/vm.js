(function bootstrapNodeVm() {
"use strict";

if (typeof globalThis.__njs_register_builtin !== "function") {
    throw new Error("nanojs:node:vm requires the built-in registry");
}
const njs = globalThis.njs;
if (!njs || !njs.vm || typeof njs.vm.createContext !== "function") {
    throw new Error("nanojs:node:vm requires the native vm bridge");
}

const native = njs.vm;
const heap = njs.heap;
const DEFAULT_FILENAME = "evalmachine.<anonymous>";
const DONT_CONTEXTIFY = Symbol("vm_context_no_contextify");
const USE_MAIN_CONTEXT_DEFAULT_LOADER = Symbol("vm_dynamic_import_main_context_default");
const contextHandles = new WeakMap();
// Realms created with DONT_CONTEXTIFY already are their own sandbox, so no
// property synchronization between two objects is needed.
const bareContexts = new WeakSet();
const finalizer = typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry((handle) => {
        try {
            native.destroyContext(handle);
        } catch (_) {
            // The runtime may already be tearing down.
        }
    })
    : null;
let nextModuleNumber = 0;
const moduleFinalizer = typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry((handle) => {
        try {
            native.freeModule(handle);
        } catch (_) {
            // The runtime may already be tearing down.
        }
    })
    : null;

function invalidArgType(name, expected, actual) {
    const type = actual === null ? "null" : typeof actual;
    const error = new TypeError(
        "The \"" + name + "\" argument must be of type " + expected +
        ". Received " + type,
    );
    error.code = "ERR_INVALID_ARG_TYPE";
    return error;
}

function invalidArgValue(name, value, reason) {
    const error = new TypeError(
        "The argument '" + name + "' " + reason + ". Received " + String(value),
    );
    error.code = "ERR_INVALID_ARG_VALUE";
    return error;
}

function outOfRange(name, range, value) {
    const error = new RangeError(
        "The value of \"" + name + "\" is out of range. It must be " + range +
        ". Received " + String(value),
    );
    error.code = "ERR_OUT_OF_RANGE";
    return error;
}

function checkCode(code) {
    if (typeof code !== "string") {
        throw invalidArgType("code", "string", code);
    }
}

function checkSandbox(sandbox) {
    if (sandbox === null || (typeof sandbox !== "object" && typeof sandbox !== "function")) {
        throw invalidArgType("contextObject", "object", sandbox);
    }
}

function checkInteger(name, value) {
    if (typeof value !== "number" || !Number.isInteger(value)) {
        throw invalidArgType(name, "integer", value);
    }
    return value;
}

function normalizeOptions(options) {
    if (options === undefined || options === null) return {};
    if (typeof options !== "object") {
        throw invalidArgType("options", "object", options);
    }
    const normalized = {};
    if (options.filename !== undefined) {
        if (typeof options.filename !== "string") {
            throw invalidArgType("options.filename", "string", options.filename);
        }
        if (options.filename.includes("\0")) {
            throw invalidArgValue("options.filename", options.filename, "must not contain null bytes");
        }
        normalized.filename = options.filename;
    }
    if (options.lineOffset !== undefined) {
        normalized.lineOffset = checkInteger("options.lineOffset", options.lineOffset);
    }
    if (options.columnOffset !== undefined) {
        normalized.columnOffset = checkInteger("options.columnOffset", options.columnOffset);
    }
    if (options.timeout !== undefined) {
        const timeout = options.timeout;
        if (typeof timeout !== "number" || !Number.isFinite(timeout)) {
            throw invalidArgType("options.timeout", "number", timeout);
        }
        if (timeout < 0) {
            throw outOfRange("options.timeout", ">= 0", timeout);
        }
        normalized.timeout = timeout;
    }
    if (options.displayErrors !== undefined) {
        normalized.displayErrors = Boolean(options.displayErrors);
    }
    // `breakOnSigint`, `cachedData`, `produceCachedData`,
    // `importModuleDynamically`, `microtaskMode`, `contextCodeGeneration`,
    // `name` and `origin` are accepted but not implemented.  They do not
    // change the script's observable JavaScript semantics here.
    return normalized;
}

function mergeOptions(base, extra) {
    return { ...base, ...extra };
}

function createContext(contextObject, _options) {
    if (contextObject === DONT_CONTEXTIFY) {
        const handle = native.createContext();
        let global;
        try {
            global = native.contextGlobal(handle);
        } catch (error) {
            native.destroyContext(handle);
            throw error;
        }
        contextHandles.set(global, handle);
        bareContexts.add(global);
        if (finalizer) finalizer.register(global, handle);
        return global;
    }
    if (contextObject === undefined) contextObject = {};
    checkSandbox(contextObject);
    if (contextHandles.has(contextObject)) return contextObject;

    const handle = native.createContext();
    try {
        native.syncIn(handle, contextObject);
    } catch (error) {
        native.destroyContext(handle);
        throw error;
    }
    contextHandles.set(contextObject, handle);
    if (finalizer) finalizer.register(contextObject, handle);
    return contextObject;
}

function isContext(value) {
    return value !== null && (typeof value === "object" || typeof value === "function") &&
        contextHandles.has(value);
}

function handleFor(contextObject) {
    checkSandbox(contextObject);
    const handle = contextHandles.get(contextObject);
    if (handle === undefined) {
        const error = new TypeError(
            "The \"contextifiedObject\" argument must be an instance of vm.Context",
        );
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    return handle;
}

function runCodeInContext(code, handle, options) {
    const filename = options.filename === undefined ? DEFAULT_FILENAME : options.filename;
    return native.runInContext(
        handle,
        code,
        filename,
        options.lineOffset === undefined ? 0 : options.lineOffset,
        options.columnOffset === undefined ? 0 : options.columnOffset,
        options.timeout === undefined ? 0 : options.timeout,
    );
}

function runInContext(code, contextObject, options) {
    checkCode(code);
    const handle = handleFor(contextObject);
    const normalized = normalizeOptions(options);
    // Keep the contextified object and the realm's global object in sync in
    // both directions around every run.  This is the observable subset of
    // Node's contextified-object behavior; builtins are never copied back.
    // DONT_CONTEXTIFY realms expose the actual global object, so it is both
    // the sandbox and the target of the copy; skip the redundant round trip.
    if (!bareContexts.has(contextObject)) native.syncIn(handle, contextObject);
    let result;
    let failure;
    try {
        result = runCodeInContext(code, handle, normalized);
    } catch (error) {
        failure = error;
    }
    if (!bareContexts.has(contextObject)) native.syncOut(handle, contextObject);
    if (failure !== undefined) throw failure;
    return result;
}

function runInNewContext(code, contextObject, options) {
    checkCode(code);
    const sandbox = contextObject === undefined || contextObject === null ? {} : contextObject;
    checkSandbox(sandbox);
    createContext(sandbox);
    return runInContext(code, sandbox, options);
}

function runInThisContext(code, options) {
    checkCode(code);
    const normalized = normalizeOptions(options);
    return native.runInThisContext(
        code,
        normalized.filename === undefined ? DEFAULT_FILENAME : normalized.filename,
        normalized.lineOffset === undefined ? 0 : normalized.lineOffset,
        normalized.columnOffset === undefined ? 0 : normalized.columnOffset,
        normalized.timeout === undefined ? 0 : normalized.timeout,
    );
}

class Script {
    constructor(code, options) {
        checkCode(code);
        this._code = code;
        this._options = normalizeOptions(options);
        const filename = this._options.filename === undefined
            ? DEFAULT_FILENAME
            : this._options.filename;
        // Node validates syntax when the Script is constructed.  QuickJS
        // compiles the source in the main realm without running it.
        native.validateSource(
            code,
            filename,
            this._options.lineOffset === undefined ? 0 : this._options.lineOffset,
            this._options.columnOffset === undefined ? 0 : this._options.columnOffset,
        );
    }

    runInContext(contextObject, options) {
        return runInContext(
            this._code,
            contextObject,
            mergeOptions(this._options, normalizeOptions(options)),
        );
    }

    runInNewContext(contextObject, options) {
        return runInNewContext(
            this._code,
            contextObject,
            mergeOptions(this._options, normalizeOptions(options)),
        );
    }

    runInThisContext(options) {
        return runInThisContext(
            this._code,
            mergeOptions(this._options, normalizeOptions(options)),
        );
    }

    get [Symbol.toStringTag]() {
        return "Script";
    }
}

function moduleError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function moduleStatusError(expected) {
    return moduleError("ERR_VM_MODULE_STATUS", "Module status " + expected);
}

function moduleNotModuleError() {
    return moduleError(
        "ERR_VM_MODULE_NOT_MODULE",
        "Provided module is not an instance of Module",
    );
}

function moduleDifferentContextError() {
    return moduleError(
        "ERR_VM_MODULE_DIFFERENT_CONTEXT",
        "Linked modules must use the same context",
    );
}

function isInterruptError(error) {
    return error !== null &&
        typeof error === "object" &&
        error.name === "InternalError" &&
        typeof error.message === "string" &&
        error.message.toLowerCase().includes("interrupt");
}

function moduleTimeoutError(timeout) {
    const error = new Error("Script execution timed out after " + timeout + "ms");
    error.code = "ERR_SCRIPT_EXECUTION_TIMEOUT";
    return error;
}

function normalizeModuleOptions(options) {
    if (options === undefined || options === null) return {};
    if (typeof options !== "object") {
        throw invalidArgType("options", "object", options);
    }
    const normalized = {};
    if (options.identifier !== undefined) {
        if (typeof options.identifier !== "string") {
            throw invalidArgType("options.identifier", "string", options.identifier);
        }
        if (options.identifier.includes("\0")) {
            throw invalidArgValue(
                "options.identifier",
                options.identifier,
                "must not contain null bytes",
            );
        }
        normalized.identifier = options.identifier;
    }
    if (options.context !== undefined) {
        if (!isContext(options.context)) {
            const error = new TypeError(
                "The \"options.context\" property must be an vm.Context. " +
                "Received an instance of " +
                (options.context === null ? "null" : options.context.constructor?.name || "Object"),
            );
            error.code = "ERR_INVALID_ARG_TYPE";
            throw error;
        }
        normalized.context = options.context;
    }
    if (options.lineOffset !== undefined) {
        normalized.lineOffset = checkInteger("options.lineOffset", options.lineOffset);
    }
    if (options.columnOffset !== undefined) {
        normalized.columnOffset = checkInteger("options.columnOffset", options.columnOffset);
    }
    if (options.importModuleDynamically !== undefined) {
        throw moduleError(
            "ERR_VM_MODULE_UNSUPPORTED_OPTION",
            "options.importModuleDynamically is not supported by nanojs vm.SourceTextModule",
        );
    }
    if (options.initializeImportMeta !== undefined) {
        throw moduleError(
            "ERR_VM_MODULE_UNSUPPORTED_OPTION",
            "options.initializeImportMeta is not supported by nanojs vm.SourceTextModule",
        );
    }
    // cachedData and produceCachedData are accepted for call-site
    // compatibility but this engine does not expose bytecode caching.
    return normalized;
}

function normalizeModuleEvaluateOptions(options) {
    if (options === undefined || options === null) return {};
    if (typeof options !== "object") {
        throw invalidArgType("options", "object", options);
    }
    const normalized = {};
    if (options.timeout !== undefined) {
        const timeout = options.timeout;
        if (typeof timeout !== "number" || !Number.isFinite(timeout)) {
            throw invalidArgType("options.timeout", "number", timeout);
        }
        if (timeout < 0) {
            throw outOfRange("options.timeout", ">= 0", timeout);
        }
        normalized.timeout = timeout;
    }
    return normalized;
}

function collectModuleGraph(root) {
    const seen = new Set();
    const stack = [root];
    while (stack.length > 0) {
        const module = stack.pop();
        if (seen.has(module)) continue;
        seen.add(module);
        if (module._deps) {
            for (const dependency of module._deps) {
                if (!seen.has(dependency)) stack.push(dependency);
            }
        }
    }
    return Array.from(seen);
}

class SourceTextModule {
    constructor(code, options) {
        checkCode(code);
        const normalized = normalizeModuleOptions(options);
        const identifier = normalized.identifier === undefined
            ? "vm:module(" + (nextModuleNumber++) + ")"
            : normalized.identifier;
        let contextObject = null;
        let contextHandle = 0;
        if (normalized.context !== undefined) {
            contextObject = normalized.context;
            contextHandle = contextHandles.get(contextObject);
        }
        const handle = native.compileModule(
            contextHandle,
            code,
            identifier,
            normalized.lineOffset === undefined ? 0 : normalized.lineOffset,
            normalized.columnOffset === undefined ? 0 : normalized.columnOffset,
        );
        this._handle = handle;
        this._identifier = identifier;
        this._context = contextObject;
        this._contextHandle = contextHandle;
        this._status = "unlinked";
        this._error = undefined;
        this._dependencies = native.moduleDependencySpecifiers(handle);
        this._deps = null;
        this._pendingDeps = null;
        this._evaluatePromise = null;
        this._evaluatingRoot = null;
        this._evaluationStarted = false;
        this._linkedOnce = false;
        if (moduleFinalizer) moduleFinalizer.register(this, handle);
    }

    get identifier() {
        return this._identifier;
    }

    get context() {
        return this._context === null ? undefined : this._context;
    }

    get status() {
        return this._status;
    }

    get dependencySpecifiers() {
        return this._dependencies;
    }

    get error() {
        if (this._status !== "errored") {
            throw moduleStatusError("must be errored");
        }
        return this._error;
    }

    get namespace() {
        if (!this._linkedOnce) {
            throw moduleStatusError("must not be unlinked or linking");
        }
        return native.moduleNamespace(this._handle);
    }

    async link(linker) {
        if (typeof linker !== "function") {
            throw invalidArgType("linker", "function", linker);
        }
        if (this._status === "linked") {
            throw moduleError(
                "ERR_VM_MODULE_ALREADY_LINKED",
                "Module has already been linked",
            );
        }
        if (this._status !== "unlinked") {
            throw moduleStatusError("must be unlinked");
        }
        await this._linkModules(linker);
    }

    async _linkModules(linker) {
        const newlyLinked = [];
        const seen = new Set();
        const fail = (module, error) => {
            module._status = "errored";
            module._error = error;
            module._pendingDeps = null;
        };
        const visit = async (module) => {
            if (seen.has(module)) return;
            seen.add(module);
            if (module._status === "linked" ||
                module._status === "evaluated" ||
                module._status === "linking") {
                return;
            }
            if (module._status === "errored") {
                throw moduleError(
                    "ERR_VM_MODULE_LINK_FAILURE",
                    "linked module has previously failed",
                );
            }
            if (module._status !== "unlinked") {
                throw moduleStatusError("must be unlinked");
            }
            module._status = "linking";
            const dependencies = [];
            for (const specifier of module._dependencies) {
                let result;
                try {
                    result = linker(specifier, module);
                } catch (error) {
                    fail(module, error);
                    throw error;
                }
                let dependency;
                try {
                    dependency = await result;
                } catch (error) {
                    fail(module, error);
                    throw error;
                }
                if (!(dependency instanceof SourceTextModule)) {
                    const error = moduleNotModuleError();
                    fail(module, error);
                    throw error;
                }
                if (dependency._context !== module._context) {
                    const error = moduleDifferentContextError();
                    fail(module, error);
                    throw error;
                }
                if (dependency._status === "errored") {
                    const error = moduleError(
                        "ERR_VM_MODULE_LINK_FAILURE",
                        "request for '" + specifier + "' resolved to an errored module",
                    );
                    error.cause = dependency._error;
                    fail(module, error);
                    throw error;
                }
                dependencies.push(dependency);
            }
            module._pendingDeps = dependencies;
            newlyLinked.push(module);
            for (const dependency of dependencies) {
                await visit(dependency);
            }
        };

        try {
            await visit(this);
        } catch (error) {
            for (const module of newlyLinked) {
                if (module._status === "linking") fail(module, error);
            }
            if (this._status === "linking") fail(this, error);
            throw error;
        }

        try {
            for (const module of newlyLinked) {
                native.setModuleDependencies(
                    module._handle,
                    module._pendingDeps.map((dependency) => dependency._handle),
                );
                module._deps = module._pendingDeps;
                module._pendingDeps = null;
            }
            native.finishLink(
                this._handle,
                newlyLinked.map((module) => module._handle),
            );
        } catch (error) {
            for (const module of newlyLinked) {
                module._deps = null;
                module._status = "errored";
                module._error = error;
            }
            this._status = "errored";
            this._error = error;
            throw error;
        }
        for (const module of newlyLinked) {
            module._status = "linked";
            module._linkedOnce = true;
        }
    }

    async evaluate(options) {
        const normalized = normalizeModuleEvaluateOptions(options);
        if (this._status === "unlinked" || this._status === "linking") {
            throw moduleStatusError("must be one of linked, evaluated, or errored");
        }
        if (this._status === "evaluating") {
            if (this._evaluatePromise) return this._evaluatePromise;
            if (this._evaluatingRoot && this._evaluatingRoot._evaluatePromise) {
                return this._evaluatingRoot._evaluatePromise;
            }
            return undefined;
        }
        if (this._status === "evaluated") {
            return undefined;
        }
        if (this._status === "errored") {
            if (this._evaluationStarted) throw this._error;
            throw moduleStatusError("must be one of linked, evaluated, or errored");
        }

        const graph = collectModuleGraph(this);
        if (this._context !== null) {
            native.syncIn(this._contextHandle, this._context);
        }
        for (const module of graph) {
            if (module._status === "linked") {
                module._status = "evaluating";
                module._evaluatingRoot = this;
            }
            module._evaluationStarted = true;
        }
        this._status = "evaluating";
        let raw;
        try {
            raw = native.evaluateModule(
                this._handle,
                normalized.timeout === undefined ? 0 : normalized.timeout,
            );
        } catch (error) {
            this._finishEvaluation(graph, error);
            return Promise.reject(error);
        }
        const timeout = normalized.timeout;
        const promise = Promise.resolve(raw).then(
            () => {
                this._finishEvaluation(graph, null);
            },
            (error) => {
                let failure = error;
                if (timeout !== undefined && isInterruptError(error)) {
                    failure = moduleTimeoutError(timeout);
                }
                this._finishEvaluation(graph, failure);
                throw failure;
            },
        );
        this._evaluatePromise = promise;
        return promise;
    }

    _finishEvaluation(graph, error) {
        for (const module of graph) {
            let status = -1;
            try {
                status = native.moduleStatus(module._handle);
            } catch (_) {
                // The context can disappear while a foreign promise settles.
            }
            if (error === null) {
                if (module._status === "evaluating" || module._status === "linked") {
                    module._status = "evaluated";
                }
                module._error = undefined;
            } else {
                let hasException = false;
                try {
                    hasException = native.moduleHasException(module._handle);
                } catch (_) {
                    hasException = true;
                }
                if (status === 5 && !hasException) {
                    module._status = "evaluated";
                    module._error = undefined;
                } else if (module._status === "evaluating" ||
                           module._status === "linked" ||
                           status === 3 || status === 4 || status === 5) {
                    module._status = "errored";
                    module._error = error;
                }
            }
            module._evaluatingRoot = null;
        }
        if (error !== null) {
            this._status = "errored";
            this._error = error;
        }
        if (this._context !== null) {
            try {
                native.syncOut(this._contextHandle, this._context);
            } catch (_) {
                // Context teardown wins over post-evaluation synchronization.
            }
        }
        this._evaluatePromise = null;
    }

    get [Symbol.toStringTag]() {
        return "Module";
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
    const normalized = normalizeOptions(options);
    let parsingContext = null;
    let handle = 0;
    let contextExtensions = [];
    if (options && options.parsingContext !== undefined) {
        if (!isContext(options.parsingContext)) {
            throw invalidArgType("options.parsingContext", "vm.Context", options.parsingContext);
        }
        parsingContext = options.parsingContext;
        handle = contextHandles.get(parsingContext);
    }
    if (options && options.contextExtensions !== undefined) {
        if (!Array.isArray(options.contextExtensions)) {
            throw invalidArgType("options.contextExtensions", "Array", options.contextExtensions);
        }
        for (const extension of options.contextExtensions) {
            if (extension === null || typeof extension !== "object") {
                throw invalidArgType("options.contextExtensions", "Array of objects", extension);
            }
            if (typeof extension.name !== "string") {
                throw invalidArgType(
                    "options.contextExtensions",
                    "objects with a string name",
                    extension,
                );
            }
            contextExtensions.push(extension);
        }
    }

    const lineOffset = normalized.lineOffset === undefined ? 0 : normalized.lineOffset;
    const columnOffset = normalized.columnOffset === undefined ? 0 : normalized.columnOffset;
    let body = code;
    if (lineOffset > 0) body = "\n".repeat(lineOffset) + body;
    if (columnOffset > 0) body = " ".repeat(columnOffset) + body;
    // Parenthesized function expression.  Keeping the parameter list and body
    // on separate lines gives QuickJS a stable source position for the body.
    const source = "(function (" + parameterNames.join(",") + "\n) {\n" + body + "\n})";
    const filename = normalized.filename === undefined ? DEFAULT_FILENAME : normalized.filename;

    const target = parsingContext === null ? globalThis : parsingContext;
    const saved = [];
    for (const extension of contextExtensions) {
        const descriptor = Object.getOwnPropertyDescriptor(target, extension.name);
        saved.push([extension.name, descriptor]);
        target[extension.name] = extension.value;
    }
    try {
        if (parsingContext === null) {
            return native.runInThisContext(source, filename, 0, 0, 0);
        }
        return native.runInContext(handle, source, filename, 0, 0, 0);
    } finally {
        for (let index = saved.length - 1; index >= 0; index -= 1) {
            const [name, descriptor] = saved[index];
            if (descriptor === undefined) delete target[name];
            else Object.defineProperty(target, name, descriptor);
        }
    }
}

function createScript(code, options) {
    return new Script(code, options);
}

function measureMemory(options) {
    if (options !== undefined && options !== null && typeof options !== "object") {
        throw invalidArgType("options", "object", options);
    }
    const mode = options && options.mode !== undefined ? options.mode : "summary";
    if (mode !== "summary" && mode !== "detailed") {
        throw invalidArgValue("options.mode", mode, "must be 'summary' or 'detailed'");
    }
    if (options && options.execution !== undefined) {
        const execution = options.execution;
        if (execution !== "default" && execution !== "eager") {
            throw invalidArgValue(
                "options.execution",
                execution,
                "must be 'default' or 'eager'",
            );
        }
    }
    if (!heap || typeof heap.statistics !== "function") {
        throw moduleError(
            "ERR_NANOJS_UNSUPPORTED",
            "vm.measureMemory requires the native heap statistics bridge",
        );
    }
    const stats = heap.statistics();
    const used = Number(stats.mallocSize) || 0;
    const limit = Number(stats.mallocLimit) || 0;
    const upper = limit > used ? limit : used;
    const entry = () => ({
        jsMemoryEstimate: used,
        jsMemoryRange: [used, upper],
    });
    return Promise.resolve({
        total: entry(),
        current: entry(),
        other: [],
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
    SourceTextModule,
    compileFunction,
    createScript,
    constants,
    measureMemory,
};

globalThis.__njs_register_builtin("node:vm", vm);
})();
