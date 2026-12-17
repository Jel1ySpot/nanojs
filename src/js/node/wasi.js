import { check as checkPermission } from "./permission.js";
import { createWasi, isMemory } from "../wasm.js";
import { invalidArgType, outOfRange } from "./errors.js";

function object(value, name) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw invalidArgType(name, "object", value);
    return value;
}
function fd(value, name) {
    if (typeof value !== "number") throw invalidArgType(name, "number", value);
    if (!Number.isInteger(value) || value < 0 || value > 0x7fffffff) throw outOfRange(name);
    return value;
}
function entries(obj) {
    return Object.entries(obj).map(([key, value]) => [key, String(value)]);
}
function forbid(exports, name) {
    if (exports[name] !== undefined) {
        const value = exports[name];
        const received = typeof value === "function" ? "function " + value.name : String(value);
        throw Object.assign(
            new TypeError(
                'The "instance.exports.' +
                    name +
                    '" property must be undefined. Received ' +
                    received
            ),
            { code: "ERR_INVALID_ARG_TYPE" }
        );
    }
}
class WASI {
    #namespace;
    #calls;
    #memory;
    #exit = {};
    #code = 0;
    constructor(options = {}) {
        checkPermission("wasi");
        const {
            version,
            args = [],
            env = {},
            preopens = {},
            returnOnExit = true,
            stdin = 0,
            stdout = 1,
            stderr = 2,
        } = object(options, "options");
        if (typeof version !== "string") throw invalidArgType("options.version", "string", version);
        if (version !== "preview1" && version !== "unstable")
            throw Object.assign(new TypeError("Unsupported options.version"), {
                code: "ERR_INVALID_ARG_VALUE",
            });
        if (!Array.isArray(args)) throw invalidArgType("options.args", "Array", args);
        object(env, "options.env");
        object(preopens, "options.preopens");
        if (typeof returnOnExit !== "boolean")
            throw invalidArgType("options.returnOnExit", "boolean", returnOnExit);
        this.#namespace = version === "preview1" ? "wasi_snapshot_preview1" : "wasi_unstable";
        this.#calls = createWasi({
            legacy: version === "unstable",
            args: args.map(String),
            env: entries(env).filter(([key]) => env[key] !== undefined),
            preopens: entries(preopens),
            stdin: fd(stdin, "options.stdin"),
            stdout: fd(stdout, "options.stdout"),
            stderr: fd(stderr, "options.stderr"),
        });
        this.wasiImport = {};
        const memory = () => {
            if (!this.#memory)
                throw Object.assign(new Error("wasi.start() has not been called"), {
                    code: "ERR_WASI_NOT_STARTED",
                });
            return this.#memory;
        };
        for (const name of Object.keys(this.#calls)) {
            this.wasiImport[name] = (...args) => {
                if (!this.#calls)
                    throw Object.assign(new Error("WASI command has exited"), {
                        code: "ERR_WASI_NOT_STARTED",
                    });
                return this.#calls[name](memory(), args);
            };
        }
        this.wasiImport.proc_exit = (code) => {
            memory();
            if (!returnOnExit) {
                this.#calls = undefined;
                process.exit(code >>> 0);
            }
            this.#code = code >>> 0;
            throw this.#exit;
        };
    }
    getImportObject() {
        return { [this.#namespace]: this.wasiImport };
    }
    finalizeBindings(instance, options = {}) {
        if (this.#memory)
            throw Object.assign(new Error("WASI instance has already started"), {
                code: "ERR_WASI_ALREADY_STARTED",
            });
        const exports = object(object(instance, "instance").exports, "instance.exports");
        const memory = object(options, "options").memory ?? exports.memory;
        if (!isMemory(memory))
            throw Object.assign(
                new TypeError(
                    '"instance.exports.memory" property must be a WebAssembly.Memory object'
                ),
                { code: "ERR_INVALID_ARG_TYPE" }
            );
        this.#memory = memory;
    }
    start(instance) {
        this.finalizeBindings(instance);
        const exports = instance.exports;
        if (typeof exports._start !== "function")
            throw invalidArgType("instance.exports._start", "function", exports._start);
        forbid(exports, "_initialize");
        try {
            exports._start();
        } catch (e) {
            if (e !== this.#exit) throw e;
        } finally {
            // A command owns its descriptors until _start returns or traps.
            // Reactors initialized with initialize() retain their imports.
            this.#calls = undefined;
        }
        return this.#code;
    }
    initialize(instance) {
        this.finalizeBindings(instance);
        const exports = instance.exports;
        forbid(exports, "_start");
        if (exports._initialize !== undefined) {
            if (typeof exports._initialize !== "function")
                throw invalidArgType(
                    "instance.exports._initialize",
                    "function",
                    exports._initialize
                );
            exports._initialize();
        }
    }
}
process.nextTick(() =>
    process.emitWarning(
        "WASI is an experimental feature and might change at any time",
        "ExperimentalWarning"
    )
);
export default { WASI };
