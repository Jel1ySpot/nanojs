import { modules, importer, validateImporter } from "./imports.js";
import native from "njs:native/vm";
import { cachedData, checkData } from "./cache.js";
import runtime from "njs:native/runtime";
import { codedError, invalidArgType, invalidArgValue } from "../errors.js";
import {
    validateFunction,
    validateUint32,
    validateBoolean,
    validateObject,
    validateString,
} from "../validators.js";
import { checkCode, checkInteger, contextHandles, isContext, validateCache } from "./options.js";

const moduleFinalizer =
    typeof FinalizationRegistry === "function"
        ? new FinalizationRegistry((handle) => {
              try {
                  native.freeModule(handle);
              } catch (_) {
                  // The runtime may already be tearing down.
              }
          })
        : null;

function moduleError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function moduleStatusError(expected) {
    return moduleError("ERR_VM_MODULE_STATUS", "Module status " + expected);
}

function moduleNotModuleError() {
    return moduleError("ERR_VM_MODULE_NOT_MODULE", "Provided module is not an instance of Module");
}

function dependencyHandles(module, deps) {
    return deps.map((dep, index) => {
        if (module._requests[index].phase === "source")
            throw moduleError(
                "ERR_SOURCE_PHASE_NOT_DEFINED",
                "Source phase import object is not defined for module '" + dep.identifier + "'"
            );
        return dep._handle;
    });
}
function moduleDifferentContextError() {
    return moduleError(
        "ERR_VM_MODULE_DIFFERENT_CONTEXT",
        "Linked modules must use the same context"
    );
}

function isInterruptError(error) {
    return (
        error !== null &&
        typeof error === "object" &&
        error.name === "InternalError" &&
        typeof error.message === "string" &&
        error.message.toLowerCase().includes("interrupt")
    );
}

function moduleTimeoutError(timeout) {
    const error = new Error("Script execution timed out after " + timeout + "ms");
    error.code = "ERR_SCRIPT_EXECUTION_TIMEOUT";
    return error;
}

function normalizeModuleOptions(options) {
    if (options === undefined) return {};
    validateObject(options, "options");
    const normalized = {};
    if (options.identifier !== undefined) {
        if (typeof options.identifier !== "string") {
            throw invalidArgType("options.identifier", "string", options.identifier);
        }
        if (options.identifier.includes("\0")) {
            throw invalidArgValue(
                "options.identifier",
                options.identifier,
                "must not contain null bytes"
            );
        }
        normalized.identifier = options.identifier;
    }
    if (options.context !== undefined) {
        if (!isContext(options.context)) {
            const error = new TypeError(
                'The "options.context" property must be an vm.Context. ' +
                    "Received an instance of " +
                    (options.context === null
                        ? "null"
                        : options.context.constructor?.name || "Object")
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
    validateCache(options);
    normalized.importModuleDynamically = validateImporter(options.importModuleDynamically);
    if (options.initializeImportMeta !== undefined) {
        validateFunction(options.initializeImportMeta, "options.initializeImportMeta");
        normalized.initializeImportMeta = options.initializeImportMeta;
    }
    return normalized;
}

function normalizeModuleEvaluateOptions(options) {
    if (options === undefined) return {};
    validateObject(options, "options");
    const normalized = {};
    if (options.timeout !== undefined) {
        validateUint32(options.timeout, "options.timeout", true);
        normalized.timeout = options.timeout;
    }
    if (options.breakOnSigint !== undefined)
        validateBoolean(options.breakOnSigint, "options.breakOnSigint");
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

const counters = new WeakMap();
function checkModule(value) {
    if (!modules.has(value))
        throw codedError("ERR_INVALID_THIS", "Value of 'this' must be of type Module", TypeError);
}
function nextIdentifier(context) {
    const realm = context ?? globalThis;
    const count = counters.get(realm) ?? 0;
    counters.set(realm, count + 1);
    return "vm:module(" + count + ")";
}
class Module {
    constructor(code, options, names, callback) {
        if (new.target === Module) throw new TypeError("Module is not a constructor");
        modules.add(this);
        if (!names) checkCode(code);
        const normalized = normalizeModuleOptions(options);
        const identifier =
            normalized.identifier === undefined
                ? nextIdentifier(normalized.context)
                : normalized.identifier;
        let contextObject = null;
        let contextHandle = 0;
        if (normalized.context !== undefined) {
            contextObject = normalized.context;
            contextHandle = contextHandles.get(contextObject);
        }
        const handle = names
            ? native.synthetic(contextHandle, identifier, names)
            : native.compileModule(
                  contextHandle,
                  code,
                  identifier,
                  normalized.lineOffset === undefined ? 0 : normalized.lineOffset,
                  normalized.columnOffset === undefined ? 0 : normalized.columnOffset,
                  importer(normalized.importModuleDynamically, () => this)
              );
        this._handle = handle;
        this._identifier = identifier;
        this._context = contextObject;
        this._contextHandle = contextHandle;
        this._status = "unlinked";
        this._error = undefined;
        this._dependencies = Object.freeze(native.moduleDependencySpecifiers(handle));
        this._requests = Object.freeze(
            this._dependencies.map((specifier, i) =>
                Object.freeze({
                    __proto__: null,
                    specifier,
                    attributes: Object.freeze(
                        Object.assign(Object.create(null), native.moduleAttributes(handle, i))
                    ),
                    phase: native.sourcePhase(handle, i) ? "source" : "evaluation",
                })
            )
        );
        this._deps = null;
        this._pendingDeps = null;
        this._evaluatePromise = null;
        this._evaluatingRoot = null;
        this._evaluationStarted = false;
        this._linkedOnce = false;
        if (moduleFinalizer) moduleFinalizer.register(this, handle);
        if (names) {
            native.setInitializer(handle, () => callback.call(this));
            native.finishLink(handle, [handle]);
            this._status = "linked";
            this._linkedOnce = true;
            this._deps = [];
        } else if (normalized.initializeImportMeta) {
            const initialize = normalized.initializeImportMeta;
            native.setInitializer(handle, (meta) => initialize(meta, this));
        }
    }

    get identifier() {
        checkModule(this);
        return this._identifier;
    }

    get context() {
        checkModule(this);
        return this._context === null ? undefined : this._context;
    }

    get status() {
        checkModule(this);
        return this._status;
    }

    get error() {
        checkModule(this);
        if (this._status !== "errored") {
            throw moduleStatusError("must be errored");
        }
        return this._error;
    }

    get namespace() {
        checkModule(this);
        if (!this._linkedOnce) {
            throw moduleStatusError("must not be unlinked or linking");
        }
        return native.moduleNamespace(this._handle);
    }

    async link(linker) {
        checkModule(this);
        if (typeof linker !== "function") {
            throw invalidArgType("linker", "function", linker);
        }
        if (this._status === "linked") {
            throw moduleError("ERR_VM_MODULE_ALREADY_LINKED", "Module has already been linked");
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
            if (
                module._status === "linked" ||
                module._status === "evaluated" ||
                module._status === "linking"
            ) {
                return;
            }
            if (module._status === "errored") {
                throw moduleError(
                    "ERR_VM_MODULE_LINK_FAILURE",
                    "linked module has previously failed"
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
                    const request = module._requests[dependencies.length];
                    result = linker(specifier, module, {
                        attributes: request.attributes,
                        assert: request.attributes,
                        phase: request.phase,
                    });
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
                if (!modules.has(dependency)) {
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
                        "request for '" + specifier + "' resolved to an errored module"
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
                    dependencyHandles(module, module._pendingDeps)
                );
                module._deps = module._pendingDeps;
                module._pendingDeps = null;
            }
            native.finishLink(
                this._handle,
                newlyLinked.map((module) => module._handle)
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

    evaluate(options) {
        try {
            checkModule(this);
            return this._evaluate(options);
        } catch (error) {
            return Promise.reject(error);
        }
    }
    _evaluate(options) {
        const normalized = normalizeModuleEvaluateOptions(options);
        if (this._status === "unlinked" || this._status === "linking") {
            throw moduleStatusError("must be one of linked, evaluated, or errored");
        }
        if (this._status === "evaluating") {
            if (this._evaluatePromise) return this._evaluatePromise;
            if (this._evaluatingRoot && this._evaluatingRoot._evaluatePromise) {
                return this._evaluatingRoot._evaluatePromise;
            }
            throw moduleStatusError("must be one of linked, evaluated, or errored");
        }
        if (this._status === "evaluated") {
            if (this._contextHandle)
                native.checkpoint(this._contextHandle, normalized.timeout ?? 0);
            return Promise.resolve();
        }
        if (this._status === "errored") {
            if (this._evaluationStarted) throw this._error;
            throw moduleStatusError("must be one of linked, evaluated, or errored");
        }

        const graph = collectModuleGraph(this);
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
                normalized.timeout === undefined ? 0 : normalized.timeout
            );
        } catch (error) {
            this._finishEvaluation(graph, error);
            return Promise.reject(error);
        }
        const details = runtime.promiseDetails(raw);
        if (details.length) {
            const error = details[0] ? details[1] : null;
            this._finishEvaluation(graph, error);
            if (error && normalized.timeout !== undefined && isInterruptError(error)) {
                raw.catch(() => {});
                this._error = moduleTimeoutError(normalized.timeout);
                throw this._error;
            }
            if (this._contextHandle) {
                if (details[0]) {
                    raw.catch(() => {});
                    return Promise.reject(details[1]);
                }
                return Promise.resolve();
            }
            return raw;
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
            }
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
                } else if (
                    module._status === "evaluating" ||
                    module._status === "linked" ||
                    status === 3 ||
                    status === 4 ||
                    status === 5
                ) {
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
        this._evaluatePromise = null;
    }

    [Symbol.for("nodejs.util.inspect.custom")](depth, options, inspect) {
        checkModule(this);
        const name = this.constructor.name;
        if (depth < 0) return "[" + name + "]";
        return (
            name +
            " {\n  status: " +
            inspect(this.status) +
            ",\n  identifier: " +
            inspect(this.identifier) +
            ",\n  context: " +
            inspect(this.context) +
            "\n}"
        );
    }
    get [Symbol.toStringTag]() {
        return "Module";
    }
}

class SourceTextModule extends Module {
    #source;
    constructor(code, options) {
        super(code, options);
        this.#source = code;
        if (options?.cachedData !== undefined) {
            checkData(this, code, options, true);
            if (this.cachedDataRejected)
                throw moduleError(
                    "ERR_VM_MODULE_CACHED_DATA_REJECTED",
                    "cachedData buffer was rejected"
                );
        }
    }
    createCachedData() {
        if (this._evaluationStarted)
            throw moduleError(
                "ERR_VM_MODULE_CANNOT_CREATE_CACHED_DATA",
                "Cached data cannot be created for a module which has been evaluated"
            );
        return cachedData(this, this.#source, true);
    }
    get dependencySpecifiers() {
        checkModule(this);
        return this._dependencies;
    }
    get moduleRequests() {
        checkModule(this);
        return this._requests;
    }
    hasTopLevelAwait() {
        checkModule(this);
        return native.hasTla(this._handle);
    }
    hasAsyncGraph() {
        checkModule(this);
        if (!this._linkedOnce) throw moduleStatusError("must be instantiated");
        return collectModuleGraph(this).some((module) => native.hasTla(module._handle));
    }
    linkRequests(dependencies) {
        checkModule(this);
        if (!Array.isArray(dependencies)) throw invalidArgType("modules", "Array", dependencies);
        if (this._status !== "unlinked") throw moduleStatusError("must be unlinked");
        if (dependencies.length !== this._requests.length)
            throw moduleError(
                "ERR_MODULE_LINK_MISMATCH",
                "Expected " + this._requests.length + " modules, got " + dependencies.length
            );
        for (const dep of dependencies) {
            if (!modules.has(dep)) throw moduleNotModuleError();
            if (dep._context !== this._context) throw moduleDifferentContextError();
        }
        const mapped = new Map();
        for (let i = 0; i < this._requests.length; i++) {
            const { specifier, attributes } = this._requests[i];
            const key = JSON.stringify([specifier, Object.entries(attributes).sort()]);
            if (mapped.has(key) && mapped.get(key) !== dependencies[i])
                throw moduleError(
                    "ERR_MODULE_LINK_MISMATCH",
                    "Conflicting modules for " + specifier
                );
            mapped.set(key, dependencies[i]);
        }
        this._deps = dependencies.slice();
    }
    instantiate() {
        checkModule(this);
        if (this._linkedOnce) return;
        if (!this._deps) throw moduleError("ERR_VM_MODULE_LINK_FAILURE", "module is not linked");
        const pending = collectModuleGraph(this).filter((m) => !m._linkedOnce);
        for (const m of pending) {
            if (!m._deps && m._dependencies.length)
                throw moduleError(
                    "ERR_VM_MODULE_LINK_FAILURE",
                    "request for '" +
                        m._dependencies[0] +
                        "' can not be resolved on module '" +
                        m.identifier +
                        "' that is not linked"
                );
            native.setModuleDependencies(m._handle, dependencyHandles(m, m._deps ?? []));
        }
        native.finishLink(
            this._handle,
            pending.map((m) => m._handle)
        );
        for (const m of pending) {
            m._status = "linked";
            m._linkedOnce = true;
        }
    }
}
class SyntheticModule extends Module {
    #names;
    constructor(names, callback, options) {
        if (!Array.isArray(names) || names.some((name) => typeof name !== "string"))
            throw invalidArgType("exportNames", "an Array of unique strings", names);
        const seen = new Set();
        for (const name of names) {
            if (seen.has(name)) throw invalidArgValue("exportNames." + name, name, "is duplicated");
            seen.add(name);
        }
        validateFunction(callback, "evaluateCallback");
        super(undefined, options, names, callback);
        this.#names = seen;
    }
    link() {
        checkModule(this);
    }
    setExport(name, value) {
        checkModule(this);
        validateString(name, "name");
        if (!this.#names.has(name))
            throw new ReferenceError("Export '" + name + "' is not defined in module");
        native.setExport(this._handle, name, value);
    }
}
export { Module, SourceTextModule, SyntheticModule };
