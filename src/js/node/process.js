import nativeStackTrace from "njs:native/stack";
import native from "njs:native/std";
import { permission, check as checkPermission } from "./permission.js";
import { parseEnv } from "./util/env.js";
import { displayError } from "./stack_hooks.js";
import { enhanceError } from "./fatal_error.js";
import { invalidArgType, invalidArgValue, codedError } from "./errors.js";
import {
    validateString,
    validateFunction,
    validateInteger,
    validateNumber,
    validateObject,
    validateArray,
} from "./validators.js";
import { getSourceMapsSupport, setSourceMapsSupport } from "./module/source_map_cache.js";
import runtime from "njs:native/runtime";
import signals from "njs:native/signals";
import { pendingFs, runInPromiseContext, runInExceptionContext } from "./async_context.js";

import fsWatch from "njs:native/fs_watch";
import njs from "../std_api.js";
import { getBuiltin, getBuiltinModule, isBuiltin, moduleLoadList } from "../registry.js";
import EventEmitter, { domainState, invokeListener } from "./events.js";

const nativeProcess = native.process;
if (runtime.stackTraceLimit !== undefined) Error.stackTraceLimit = runtime.stackTraceLimit;
// Share the exitCode accessor, streams, and environment with std-api.
const process = new (class process extends EventEmitter {
    get [Symbol.toStringTag]() {
        return "process";
    }
})();
Object.defineProperty(process, "_captureRejections", { enumerable: false });
for (const key of [
    "argv",
    "execArgv",
    "env",
    "cwd",
    "chdir",
    "exitCode",
    "nextTick",
    ...(runtime.io ? [] : ["stdout", "stderr"]),
]) {
    Object.defineProperty(process, key, Object.getOwnPropertyDescriptor(njs.process, key));
}
if (runtime.io) {
    let stdio;
    for (const key of ["stdin", "stdout", "stderr"]) {
        for (const target of [process, njs.process]) {
            Object.defineProperty(target, key, {
                enumerable: true,
                configurable: true,
                get() {
                    stdio ??= runtime.workerEnv
                        ? runtime.load("node/worker_threads/stdio.js").workerStreams()
                        : runtime.load("node/tty.js").createStdio();
                    return stdio[key];
                },
                set(value) {
                    Object.defineProperty(target, key, {
                        value,
                        enumerable: true,
                        configurable: true,
                        writable: true,
                    });
                },
            });
        }
    }
}
// Baseline reported to JavaScript bundles that gate features on a minimum Node
// version. It is not the nanojs package version and does not imply API parity:
// the supported Node surface is documented individually in README.md.
const { versions } = runtime;
let title = process.argv[0];
Object.defineProperty(process, "title", {
    configurable: true,
    enumerable: true,
    get: () => title,
    set(value) {
        const text = String(value);
        title =
            runtime.setTitle && !runtime.workerEnv && !runtime.internalLoader
                ? runtime.setTitle(text)
                : text;
    },
});
if (runtime.title != null) process.title = runtime.title;
const hostPlatform = njs.process.platform();
process.platform = hostPlatform === "windows" ? "win32" : hostPlatform;
process.arch = njs.process.arch();
process.pid = njs.process.pid();
process.ppid = njs.process.ppid();
function versionField(value) {
    return { __proto__: null, value, enumerable: true, configurable: true };
}
Object.defineProperties(process, {
    version: versionField("v" + versions.node),
    versions: versionField(versions),
    release: versionField(
        Object.defineProperties(
            {},
            {
                name: versionField("node"),
                lts: versionField("Krypton"),
            }
        )
    ),
});
process.getBuiltinModule = getBuiltinModule;
process.moduleLoadList = moduleLoadList;
if (permission)
    Object.defineProperty(process, "permission", { value: permission, enumerable: true });

process._kill = nativeProcess._kill;
const watchedSignals = new Set();

function isSignalEvent(event) {
    return typeof event === "string" && /^SIG[A-Z0-9]+$/.test(event);
}

function watchSignal(event) {
    if (
        !isSignalEvent(event) ||
        watchedSignals.has(event) ||
        typeof signals?.signal_watch !== "function"
    ) {
        return;
    }
    try {
        signals.signal_watch(event, false);
        watchedSignals.add(event);
    } catch (_) {
        // Unsupported or platform-specific signal names are ignored
        // here; `process.kill` still reports the real error.
    }
}

function unwatchSignal(event) {
    if (!watchedSignals.has(event)) return;
    watchedSignals.delete(event);
    if (typeof signals?.signal_unwatch === "function") {
        try {
            signals.signal_unwatch(event);
        } catch (_) {
            // The engine may already be shutting down.
        }
    }
}

// EventEmitter reports newListener before insertion and removeListener
// after removal. Release a signal only when its last listener leaves.
let multipleResolvesHook = false;
process.on("newListener", (event) => {
    if (event === "multipleResolves" && !multipleResolvesHook) {
        multipleResolvesHook = true;
        runtime.setHook("multipleResolves", (reject, promise, value) => {
            if (process.listenerCount("multipleResolves"))
                process.nextTick(() =>
                    process.emit("multipleResolves", reject ? "reject" : "resolve", promise, value)
                );
        });
    }
    watchSignal(event);
});
process.on("removeListener", (event) => {
    if (watchedSignals.has(event) && process.listenerCount(event) === 0) {
        unwatchSignal(event);
    }
});

const nativeHrtime = nativeProcess._hrtime;
process.hrtime = function hrtime(previous) {
    const now = nativeHrtime();
    if (!previous) return now;
    let seconds = now[0] - previous[0];
    let nanoseconds = now[1] - previous[1];
    if (nanoseconds < 0) {
        nanoseconds += 1e9;
        seconds -= 1;
    }
    return [seconds, nanoseconds];
};
process.hrtime.bigint = function hrtimeBigInt() {
    const now = nativeHrtime();
    return BigInt(now[0]) * 1000000000n + BigInt(now[1]);
};

process.uptime = () => nativeProcess._uptime();
process.memoryUsage = () => nativeProcess._memoryUsage();
process.memoryUsage.rss = () => nativeProcess._memoryUsage().rss;
function usage(current, previous) {
    if (!previous) return current;
    validateObject(previous, "prevValue");
    for (const key of ["user", "system"]) {
        const value = previous[key];
        validateNumber(value, "prevValue." + key);
        if (!(value >= 0 && value <= Number.MAX_SAFE_INTEGER))
            throw codedError(
                "ERR_INVALID_ARG_VALUE",
                "The property 'prevValue." + key + "' is invalid. Received " + value,
                RangeError
            );
        current[key] -= value;
    }
    return current;
}
process.cpuUsage = (previous) => usage(nativeProcess._cpuUsage(), previous);
process.chdir = function chdir(directory) {
    if (runtime.workerEnv)
        throw codedError(
            "ERR_WORKER_UNSUPPORTED_OPERATION",
            "process.chdir() is not supported in workers"
        );
    validateString(directory, "directory");
    checkPermission("fs.read", directory, directory);
    try {
        return nativeProcess.chdir(directory);
    } catch (error) {
        if (error.code) {
            const from = process.cwd();
            error.path = from;
            error.dest = directory;
            error.message = error.message.replace(
                /chdir .*$/,
                "chdir " + JSON.stringify(from).replaceAll('"', "'") + " -> '" + directory + "'"
            );
        }
        throw error;
    }
};

function currentDirectory() {
    try {
        return nativeProcess.cwd();
    } catch (error) {
        if (error.code === "ENOENT") {
            error.syscall = "uv_cwd";
            error.message =
                "ENOENT: process.cwd failed with error no such file or directory, the current working directory was likely removed without changing the working directory, uv_cwd";
        }
        throw error;
    }
}
process.cwd = currentDirectory;
if (runtime.workerEnv) {
    const counter = new Uint32Array(runtime.cwdCounter);
    const AtomicsLoad = Atomics.load;
    let epoch, cached;
    process.cwd = function cwd() {
        const current = AtomicsLoad(counter, 0);
        if (epoch !== current) {
            cached = currentDirectory();
            epoch = current;
        }
        return cached;
    };
}

process.kill = (pid, signal = "SIGTERM") => {
    if (pid != (pid | 0)) throw invalidArgType("pid", "number", pid);
    pid = pid | 0;
    if (typeof signal !== "number" || signal !== (signal | 0)) {
        signal ||= "SIGTERM";
        const names = getBuiltin("os").constants.signals;
        if (typeof signal !== "string" || !Object.hasOwn(names, signal))
            throw codedError(
                "ERR_UNKNOWN_SIGNAL",
                "Unknown signal: " +
                    (typeof signal === "string" ? signal : getBuiltin("util").inspect(signal)),
                TypeError
            );
        signal = names[signal];
    }
    // Windows cannot deliver a catchable signal via TerminateProcess.
    // Allow the main thread to handle its own shutdown requests.
    if (process.platform === "win32" && !runtime.workerEnv && pid === process.pid) {
        const name = {
            1: "SIGHUP",
            2: "SIGINT",
            3: "SIGQUIT",
            15: "SIGTERM",
            21: "SIGBREAK",
            22: "SIGABRT",
        }[signal];
        if (name && process.listenerCount(name)) {
            process.nextTick(() => process.emit(name, name, signal));
            return true;
        }
    }
    try {
        return process._kill(pid, signal);
    } catch (error) {
        if (error.code) error.message = "kill " + error.code;
        throw error;
    }
};

// -------------------------------------------------------------------
// Process configuration, diagnostics, and identity.
// -------------------------------------------------------------------

Object.defineProperty(process, "argv0", {
    value: Array.isArray(process.argv) && process.argv.length > 0 ? String(process.argv[0]) : "",
    enumerable: true,
});
if (typeof process.execPath !== "string" || process.execPath.length === 0) {
    process.execPath =
        typeof nativeProcess._execPath === "function" ? nativeProcess._execPath() : process.argv0;
}
if (process.argv.length && process.argv0 !== process.execPath)
    process.argv = [process.execPath, ...process.argv.slice(1)];
let debugPort = 9229;
Object.defineProperty(process, "debugPort", {
    configurable: true,
    enumerable: true,
    get() {
        return debugPort;
    },
    set(value) {
        const port = +value | 0;
        if (port !== 0 && (port < 1024 || port > 65535))
            throw new RangeError("process.debugPort must be 0 or in range 1024 to 65535");
        debugPort = port;
    },
});
process.domain = null;
process._exiting = false;
process._preload_modules = [];

process.availableMemory = () => nativeProcess._availableMemory();
process.constrainedMemory = () => {
    const bytes = nativeProcess._constrainedMemory();
    return bytes > 0 ? bytes : undefined;
};
process.resourceUsage = () => nativeProcess._resourceUsage();
process.threadCpuUsage = (previous) => usage(nativeProcess._threadCpuUsage(), previous);
if (typeof nativeProcess._getgroups === "function") {
    process.getgroups = () => Array.from(nativeProcess._getgroups(), Number);
    function identity(value, name, group) {
        if (typeof value === "string") {
            const id = nativeProcess._identity(value, group);
            if (id === undefined || id === null)
                throw codedError(
                    "ERR_UNKNOWN_CREDENTIAL",
                    (group ? "Group" : "User") + " identifier does not exist: " + value
                );
            return id;
        }
        if (typeof value !== "number") throw invalidArgType(name, ["number", "string"], value);
        validateInteger(value, name, 0, 0xffffffff);
        return value;
    }
    process.setgroups = (groups) => {
        validateArray(groups, "groups");
        return nativeProcess._setgroups(
            groups.map((v, i) => identity(v, "groups[" + i + "]", true))
        );
    };
    for (const key of ["setuid", "seteuid", "setgid", "setegid"])
        process[key] = function (id) {
            const number = identity(id, "id", key.includes("gid"));
            try {
                return nativeProcess["_" + key](number);
            } catch (error) {
                if (error.code === "EPERM") error.message = "EPERM, operation not permitted";
                throw error;
            }
        };
    process.initgroups = (user, extraGroup) => {
        if (!["number", "string"].includes(typeof user))
            throw invalidArgType("user", ["number", "string"], user);
        const group = identity(extraGroup, "extraGroup", true);
        return nativeProcess._initgroups(String(user), group);
    };
}
process.umask = (mask) => {
    if (mask === undefined) return nativeProcess._umask();
    if (runtime.workerEnv)
        throw codedError(
            "ERR_WORKER_UNSUPPORTED_OPERATION",
            "Setting process.umask() is not supported in workers",
            TypeError
        );
    if (typeof mask === "string") {
        if (!/^[0-7]+$/.test(mask))
            throw invalidArgValue(
                "mask",
                mask,
                "must be a 32-bit unsigned integer or an octal string"
            );
        mask = parseInt(mask, 8);
    }
    validateInteger(mask, "mask", 0, 0xffffffff);
    return nativeProcess._setUmask(mask);
};
import { execve } from "./process/per_thread.js";
process.execve = execve;
process.abort = () => {
    process._exiting = true;
    return nativeProcess._abort();
};

process._rawDebug = function _rawDebug(...args) {
    nativeProcess.stderrWrite(getBuiltin("util").format(...args) + "\n");
};
process.getActiveResourcesInfo = function getActiveResourcesInfo() {
    const result = Array(fsWatch?.activeCount() ?? 0).fill("FSEventWrap");
    if (runtime.io)
        result.push(
            ...runtime.activeNetResources(),
            ...runtime.load("node/timer_refs.js").activeTimers()
        );
    for (let i = 0; i < pendingFs.count; i++) result.push("FSReqCallback");
    return result;
};
process._linkedBinding = function _linkedBinding(name) {
    checkPermission("addon", name);
    const error = new Error("No such binding was linked: " + String(name));
    error.code = "ERR_INVALID_MODULE";
    throw error;
};
process.binding = function binding(name) {
    if (permission)
        throw codedError(
            "ERR_ACCESS_DENIED",
            "process.binding() is blocked by the permission model"
        );
    return runtime.load("node/internal/binding.js").getBinding(name);
};
import { addonFunction } from "./napi.js";
addonFunction.fatalException = (err) => process._fatalException(err, false);
addonFunction.legacyWarning = () =>
    process.emitWarning(
        "Uncaught Node-API callback exception. Use --force-node-api-uncaught-exceptions-policy to route it to uncaughtException.",
        "DeprecationWarning",
        "DEP0168"
    );
addonFunction.enterDomain = (receiver) => {
    const domain = receiver?.domain;
    if (typeof domain?.enter !== "function" || typeof domain.exit !== "function") return;
    domain.enter();
    return domain;
};
addonFunction.leaveDomain = (domain) => domain?.exit();
addonFunction.forceExceptions = runtime.forceNapiExceptions === true;
process.dlopen = function dlopen(module, filename, flags = 0) {
    if (runtime.noAddons)
        throw codedError(
            "ERR_DLOPEN_DISABLED",
            "Cannot load native addon because loading addons is disabled."
        );
    checkPermission("addon");
    validateObject(module, "module");
    validateString(filename, "filename");
    validateInteger(flags, "flags", -2147483648, 2147483647);
    if (filename.includes("\0")) throw invalidArgValue("filename", filename);
    checkPermission("fs.read", filename);
    if (process.report.reportOnFatalError) {
        const directory = getBuiltin("path").resolve(process.report.directory || process.cwd());
        checkPermission("fs.write", directory);
        const os = getBuiltin("os");
        const networkInterfaces = process.report.excludeNetwork
            ? []
            : Object.entries(os.networkInterfaces()).flatMap(([name, entries]) =>
                  entries.map((entry) => ({ name, ...entry }))
              );
        // A native worker may fail while the JS thread is busy. Capture the
        // JS-owned metadata here, and collect process counters on failure.
        runtime.addonReport(
            directory,
            JSON.stringify({
                commandLine: [process.execPath, ...process.execArgv, ...process.argv.slice(1)],
                nodejsVersion: process.version,
                arch: process.arch,
                platform: process.platform,
                componentVersions: process.versions,
                release: process.release,
                osName: os.type(),
                osRelease: os.release(),
                osVersion: os.version(),
                osMachine: os.machine(),
                host: os.hostname(),
                cpus: os.cpus().map(({ model, speed, times }) => ({ model, speed, ...times })),
                networkInterfaces,
            }),
            process.report.excludeEnv,
            process.report.compact
        );
    }
    module.exports = runtime.dlopen(filename, flags, module.exports, addonFunction);
};

Object.defineProperty(process, "sourceMapsEnabled", {
    configurable: true,
    enumerable: true,
    get() {
        return getSourceMapsSupport().enabled;
    },
});
process.setSourceMapsEnabled = function setSourceMapsEnabled(value) {
    setSourceMapsSupport(value, { nodeModules: value, generatedCode: value });
};

let uncaughtCapture = null;
process.hasUncaughtExceptionCaptureCallback = function hasUncaughtExceptionCaptureCallback() {
    return uncaughtCapture !== null;
};
process.setUncaughtExceptionCaptureCallback = function setUncaughtExceptionCaptureCallback(
    callback
) {
    if (callback !== null && typeof callback !== "function") {
        throw invalidArgType("fn", ["function", "null"], callback);
    }
    if (callback !== null && uncaughtCapture !== null) {
        const error = new Error(
            "`process.setupUncaughtExceptionCapture()` was called while a capture callback was already active"
        );
        error.code = "ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET";
        throw error;
    }
    uncaughtCapture = callback;
};
process._fatalException = function _fatalException(error, fromPromise = false) {
    const origin = fromPromise ? "unhandledRejection" : "uncaughtException";
    process.emit("uncaughtExceptionMonitor", error, origin);
    if (uncaughtCapture !== null) {
        uncaughtCapture(error);
        return true;
    }
    if (runtime.abortOnUncaughtException) nativeProcess._abort();
    if (domainState.active) return domainState.active._errorHandler(error);
    if (process.emit("uncaughtException", error, origin)) return true;
    if (runtime.workerEnv) {
        runtime.load("node/worker_threads/errors.js").reportError(error);
        process.exit(1);
    }
    return false;
};
function handleFatal(error) {
    if (typeof process._fatalException !== "function") process.reallyExit(6);
    try {
        if (process._fatalException(error)) return true;
    } catch (failure) {
        if (runtime.workerEnv) {
            if (exiting) throw failure;
            runtime.load("node/worker_threads/errors.js").reportError(failure);
            process.exit(1);
        }
        const message = String(failure.message).replace(
            /^'([^']+)' is not defined$/,
            "$1 is not defined"
        );
        const fields = Object.create(null);
        for (const key of Object.keys(failure ?? {})) {
            const descriptor = Object.getOwnPropertyDescriptor(failure, key);
            if ("value" in descriptor && !["message", "stack", "name"].includes(key))
                fields[key] = descriptor.value;
        }
        const extra = Object.keys(fields).length
            ? " " + getBuiltin("util").inspect({ ...fields }, { customInspect: false }) + "\n"
            : "";
        nativeProcess.stderrWrite(
            failure.name +
                ": " +
                message +
                "\n" +
                String(failure.stack ?? "").trimEnd() +
                extra +
                "\n"
        );
        process.reallyExit(7);
    }
    enhanceError(error);
    if (!exiting && (exitFinalizers.pending || process.listenerCount("exit"))) {
        process.exitCode = 1;
        emitProcessEvent("exit", 1);
        if (process.exitCode !== 1) {
            nativeProcess.stderrWrite(String(error) + "\n" + (error?.stack ?? ""));
            process.reallyExit(process.exitCode);
        }
    }
    return false;
}
runtime.setHook("uncaughtException", (error) => runInExceptionContext(handleFatal, error));

process.openStdin = function openStdin() {
    if (!process.stdin) {
        const error = new Error("process.stdin is not available in this build");
        error.code = "ERR_NANOJS_UNAVAILABLE";
        throw error;
    }
    return process.stdin;
};
for (const name of ["ref", "unref"])
    process[name] = function (value) {
        const fn = value?.[Symbol.for("nodejs." + name)] ?? value?.[name];
        if (typeof fn === "function") fn.call(value);
    };

process.features = {
    inspector: isBuiltin("inspector"),
    debug: false,
    uv: false,
    ipv6: true,
    tls_alpn: true,
    tls_sni: true,
    tls_ocsp: true,
    tls: true,
    openssl_is_boringssl: false,
    cached_builtins: false,
    require_module: !runtime.noRequireModule,
    quic: false,
    typescript: false,
};

process.config = {
    variables: {
        napi_build_version: versions.napi,
        host_arch: process.arch,
        target_arch: process.arch,
        node_byteorder: njs.os.endianness() === "LE" ? "little" : "big",
        node_install_npm: false,
        node_builtin_shareable_builtins: [],
        node_install_corepack: false,
        node_shared: false,
        node_use_node_snapshot: false,
        node_use_amaro: false,
        ...(versions.icu ? { icu_ver_major: versions.icu.split(".", 1)[0] } : {}),
        node_use_node_code_cache: false,
        node_use_openssl: true,
        openssl_is_boringssl: false,
        node_use_sqlite: true,
        v8_enable_i18n_support: Number(typeof Intl === "object"),
    },
    target_defaults: {
        include_dirs: [],
        libraries: [],
        defines: [],
        cflags: [],
        default_configuration: "Release",
        configurations: { Release: {}, Debug: {} },
    },
};

function freezeConfig(value) {
    for (const v of Object.values(value)) if (v && typeof v === "object") freezeConfig(v);
    Object.freeze(value);
}
freezeConfig(process.config);
process.allowedNodeEnvironmentFlags = new Set(runtime.environmentFlags);

function createFinalizers(event) {
    const entries = new Set();

    function remove(entry) {
        if (!entries.delete(entry)) return;
        registry.unregister(entry);
    }

    const registry = new FinalizationRegistry(remove);
    function run() {
        if (!entries.size) return;
        const snapshot = [...entries];
        for (let i = 0; i < snapshot.length; i++) {
            const entry = snapshot[i];
            if (!entries.has(entry)) continue;
            const ref = entry.ref.deref();
            remove(entry);
            if (ref !== undefined) {
                const { callback } = entry;
                callback(ref, event);
            }
        }
    }

    return {
        run,
        get pending() {
            return entries.size > 0;
        },
        add(ref, callback) {
            validateObject(ref, "ref", { allowFunction: true });
            validateFunction(callback, "callback");
            const entry = { ref: new WeakRef(ref), callback };
            registry.register(ref, entry, entry);
            entries.add(entry);
            return () => remove(entry);
        },
        unregister(ref) {
            for (const entry of entries) {
                if (entry.ref.deref() === ref) remove(entry);
            }
        },
    };
}

const exitFinalizers = createFinalizers("exit");
const beforeExitFinalizers = createFinalizers("beforeExit");
process.finalization = {
    register(ref, callback) {
        return exitFinalizers.add(ref, callback);
    },
    registerBeforeExit(ref, callback) {
        return beforeExitFinalizers.add(ref, callback);
    },
    unregister(ref) {
        validateObject(ref, "ref", { allowFunction: true });
        exitFinalizers.unregister(ref);
        beforeExitFinalizers.unregister(ref);
    },
};

if (runtime.noWarnings || process.env.NODE_NO_WARNINGS === "1") process.noProcessWarnings = true;
if (process.env.NODE_PENDING_DEPRECATION === "1") runtime.pendingDeprecation = true;

function emitWarning(warning, type, code, ctor) {
    let detail;
    if (typeof type === "function") {
        ctor = type;
        type = undefined;
    } else if (type !== null && typeof type === "object" && !Array.isArray(type)) {
        ({ type, code, ctor, detail } = type);
    }
    if (typeof code === "function") {
        ctor = code;
        code = undefined;
    }
    if (type !== undefined) validateString(type, "type");
    if (code !== undefined) validateString(code, "code");
    if (typeof warning !== "string" && !(warning instanceof Error))
        throw invalidArgType("warning", ["string", "Error"], warning);
    const error = typeof warning === "string" ? new Error(warning) : warning;
    if (typeof warning === "string") error.name = type || "Warning";
    if (code !== undefined) error.code = code;
    if (typeof detail === "string") error.detail = detail;
    if (typeof warning === "string" && Error.captureStackTrace) {
        Error.captureStackTrace(error, ctor ?? emitWarning);
        if (typeof error.stack === "string" && error.stack.startsWith("    at "))
            error.stack = Error.prototype.toString.call(error) + "\n" + error.stack;
    }
    if (
        runtime.disableWarnings?.includes(error.code) ||
        runtime.disableWarnings?.includes(error.name)
    )
        return;
    if (error.name === "DeprecationWarning") {
        if (process.noDeprecation) return;
        if (process.throwDeprecation)
            return process.nextTick(() => {
                throw error;
            });
    }
    process.nextTick(deliverWarning, error);
}
function deliverWarning(error) {
    process.emit("warning", error);
}
process.on("warning", writeWarning);
let showedWarningHint = false;
function writeWarning(error) {
    if (!Error.isError(error)) return;
    if (process.noProcessWarnings) return;
    let output =
        "(node:" +
        process.pid +
        ") " +
        (error.code ? "[" + error.code + "] " : "") +
        (runtime.traceWarnings ? displayError(error) : Error.prototype.toString.call(error)) +
        "\n";
    if (error.detail) output += error.detail + "\n";
    if (!runtime.traceWarnings && !showedWarningHint) {
        showedWarningHint = true;
        output += "(Use `nanojs --trace-warnings ...` to show where the warning was created)\n";
    }
    const destination = runtime.redirectWarnings ?? process.env.NODE_REDIRECT_WARNINGS;
    if (destination) getBuiltin("fs").appendFileSync(destination, output);
    else process.stderr.write(output);
}
process.emitWarning = emitWarning;
if (runtime.permissions) {
    for (const key of ["read", "write"]) {
        if (runtime.permissions[key].some((path) => path.includes(",")))
            emitWarning(
                "The --allow-fs-" +
                    key +
                    " CLI flag has changed. Pass each path with a separate flag; commas are part of the path."
            );
    }
    const flags = [
        "addons",
        "child-process",
        "net",
        "inspector",
        "wasi",
        "worker",
        "openssl-store",
    ];
    flags.forEach((name, i) => {
        const flag = "--allow-" + name;
        if (runtime.execArgv.includes(flag))
            emitWarning(
                "The flag " +
                    flag +
                    " must be used with extreme caution. It could invalidate the permission model.",
                "SecurityWarning",
                "PERM000" + (i + 1)
            );
    });
}
process.loadEnvFile = function loadEnvFile(file = ".env") {
    const text = getBuiltin("fs").readFileSync(file, "utf8");
    const values = parseEnv(text);
    for (const key of Object.keys(values))
        if (!Object.hasOwn(process.env, key)) process.env[key] = values[key];
};
function buildReport(error) {
    const providedStack = error?.stack;
    const memory = process.memoryUsage();
    const usage = process.resourceUsage();
    const report = {
        header: {
            reportVersion: 3,
            event: "JavaScript API",
            trigger: "GetReport",
            filename: process.execPath,
            dumpEventTime: new Date().toISOString(),
            dumpEventTimeStamp: Date.now(),
            processId: process.pid,
            threadId: 0,
            cwd: process.cwd(),
            commandLine: process.argv.join(" "),
            nodejsVersion: process.version,
            glibcVersionRuntime: "",
            glibcVersionCompiler: "",
            wordSize: 64,
            arch: process.arch,
            platform: process.platform,
        },
        resourceUsage: usage,
        javascriptHeap: {
            totalMemory: memory.heapTotal,
            executableMemory: 0,
            totalCommittedMemory: memory.heapTotal,
            availableMemory: process.availableMemory(),
            totalAvailableMemory: memory.heapTotal,
            mallocedMemory: memory.external,
            peakMallocedMemory: memory.external,
            numberOfNativeContexts: 1,
            numberOfDetachedContexts: 0,
        },
        javascriptStack: {
            message: error && error.message ? String(error.message) : "",
            stack:
                error == null
                    ? nativeStackTrace.trace().trimEnd().split("\n").filter(Boolean)
                    : providedStack == null
                      ? []
                      : String(providedStack).split("\n"),
        },
        nativeStack: [],
        systemInfo: {
            version: njs.os.release(),
            machine: njs.os.arch(),
        },
        workers: [],
        sharedObjects: [],
        libuv: [],
        userLimits: {},
    };
    return report;
}

process.report = {
    directory: "",
    filename:
        "report." + new Date().toISOString().replace(/[:.]/g, "-") + "." + process.pid + ".json",
    compact: false,
    excludeNetwork: false,
    excludeEnv: false,
    signal: "SIGUSR2",
    reportOnFatalError: !!runtime.reportOnFatalError,
    reportOnSignal: false,
    reportOnUncaughtException: false,
    getReport(error) {
        return buildReport(error);
    },
    writeReport(filename, error) {
        if (filename !== null && typeof filename === "object") {
            error = filename;
            filename = undefined;
        }
        const directory = process.report.directory;
        const name = filename ?? process.report.filename;
        const target = directory ? getBuiltin("path").resolve(directory, name) : name;
        const resource =
            !filename && !directory && !getBuiltin("path").isAbsolute(name)
                ? process.cwd()
                : target;
        checkPermission("fs.write", resource, resource);
        const report = buildReport(error);
        if (report.header) report.header.filename = target;
        const text = process.report.compact
            ? JSON.stringify(report)
            : JSON.stringify(report, null, 2) + "\n";
        getBuiltin("node:fs").writeFileSync(target, text, "utf8");
        return target;
    },
};

if (typeof nativeProcess._uid === "function") {
    process.getuid = () => nativeProcess._uid();
    process.geteuid = () => nativeProcess._euid();
    process.getgid = () => nativeProcess._gid();
    process.getegid = () => nativeProcess._egid();
    // Keep nanojs identity shortcuts available on the default object.
    for (const name of ["uid", "euid", "gid", "egid"]) {
        Object.defineProperty(process, name, {
            configurable: true,
            get: process["get" + name],
        });
    }
}

const nativeExit = njs.process.exit;
let exiting = false;
process.exit = function exit(code) {
    if (runtime.traceExit && !exiting)
        process.stderr.write(
            "(node:" +
                process.pid +
                (runtime.workerEnv ? ", thread:" + getBuiltin("worker_threads").threadId : "") +
                ") WARNING: Exited the environment with code " +
                (code ?? process.exitCode ?? 0) +
                "\n" +
                nativeStackTrace.trace(undefined, true)
        );
    if (arguments.length !== 0) {
        process.exitCode = code;
    }
    if (!exiting) {
        try {
            emitProcessEvent("exit", process.exitCode || 0);
        } catch (error) {
            try {
                process.stderr.write(String((error && error.stack) || error) + "\n");
            } catch (_) {
                // stderr may already be gone; exit still proceeds.
            }
        }
    }
    // Resolve the effective status after listeners and finalizers run,
    // matching Node's reallyExit(process.exitCode || 0) call.
    return process.reallyExit(process.exitCode ?? 0);
};
process.reallyExit = function reallyExit(code) {
    process._exiting = true;
    // Raw native exit: no exit event and no exitCode assignment.
    return nativeExit(code | 0);
};
// The native event loop asks these hooks to deliver Node's process
// lifecycle and rejection events on the JS-owning thread.
runtime.setHook("pendingAwaitStatus", () => njs.process.exitCode ?? 13);
function emitProcessEvent(name, arg) {
    let finalizers;
    if (name === "exit") {
        if (exiting) return;
        exiting = process._exiting = true;
        finalizers = exitFinalizers;
    } else if (name === "beforeExit") {
        finalizers = beforeExitFinalizers;
    }
    if (!finalizers?.pending) return process.emit(name, arg);
    // Finalizers and public listeners belong to the same emission. Changes
    // to the listener list during finalization apply to the next emission.
    const listeners = process.rawListeners(name);
    finalizers.run();
    const args = [arg];
    for (let i = 0; i < listeners.length; i++) invokeListener(process, name, args, listeners[i]);
    return listeners.length > 0;
}
runtime.setHook("processEvent", emitProcessEvent);
const rejected = new WeakMap();
let rejectionId = 0;
const rejectionExplanation =
    "This error originated either by throwing inside of an async function without a catch block, or by rejecting a promise which was not handled with .catch().";
function rejectionError(reason) {
    if (Error.isError(reason)) return reason;
    const text = reason !== null && typeof reason === "object" ? "#<Object>" : String(reason);
    const error = new Error(
        rejectionExplanation + ' The promise rejected with the reason "' + text + '".'
    );
    Object.defineProperty(error, "name", {
        value: "UnhandledPromiseRejection",
        writable: true,
        configurable: true,
    });
    error.code = "ERR_UNHANDLED_REJECTION";
    return error;
}
runtime.setHook("afterTicks", function processTicksAndRejections() {
    return runtime.drainMicrotasks();
});
runtime.setHook("rejectionHandled", function handledRejection(promise, stack) {
    const id = rejected.get(promise);
    if (id === undefined) return;
    rejected.delete(promise);
    if (!process.emit("rejectionHandled", promise)) {
        const warning = new Error(
            "Promise rejection was handled asynchronously (rejection id: " + id + ")"
        );
        warning.name = "PromiseRejectionHandledWarning";
        if (stack && typeof warning.stack === "string")
            warning.stack = warning.stack.trimEnd() + "\n" + stack;
        process.emitWarning(warning);
    }
});
runtime.setHook("unhandledRejection", (reason, promise) =>
    runInPromiseContext(promise, emitUnhandledRejection, reason)
);
function emitUnhandledRejection(reason, promise) {
    const mode = runtime.unhandledRejections ?? "throw";
    const id = ++rejectionId;
    rejected.set(promise, id);
    if (mode === "strict" && !process._fatalException(rejectionError(reason), true)) return false;
    const handled = process.emit("unhandledRejection", reason, promise);
    if (mode === "throw") return handled || process._fatalException(rejectionError(reason), true);
    if (mode === "none" || (handled && mode !== "warn")) return true;
    const stack = Error.isError(reason) ? displayError(reason) : reason?.stack;
    process.emitWarning(
        typeof stack === "string" ? stack : String(reason),
        "UnhandledPromiseRejectionWarning"
    );
    const warning = new Error(
        "Unhandled promise rejection. " +
            rejectionExplanation +
            " To terminate the node process on unhandled promise rejection, use the CLI flag `--unhandled-rejections=strict` (see https://nodejs.org/api/cli.html#cli_unhandled_rejections_mode). (rejection id: " +
            id +
            ")"
    );
    warning.name = "UnhandledPromiseRejectionWarning";
    if (typeof stack === "string") warning.stack = stack;
    process.emitWarning(warning);
    if (mode === "warn-with-error-code") process.exitCode = 1;
    return true;
}
runtime.setHook("signal", function onSignal(name, number) {
    if (name === "SIGWINCH") {
        for (const stream of [process.stdout, process.stderr]) {
            if (stream?.isTTY && typeof stream._refreshSize === "function") {
                stream._refreshSize();
            }
        }
    }
    process.emit(name, name, number);
});

if (runtime.workerEnv) {
    const unavailable = (member) => {
        throw codedError(
            "ERR_WORKER_UNSUPPORTED_OPERATION",
            "process." + member + " is not supported in workers",
            TypeError
        );
    };
    for (const key of [
        "abort",
        "chdir",
        "send",
        "disconnect",
        "setuid",
        "seteuid",
        "setgid",
        "setegid",
        "setgroups",
        "initgroups",
    ]) {
        if (key === "send" || key === "disconnect" || key in process)
            process[key] = Object.assign(() => unavailable(key + "()"), { disabled: true });
    }
    if (process.env.NODE_CHANNEL_FD !== undefined) {
        for (const key of ["channel", "connected"])
            Object.defineProperty(process, key, {
                get() {
                    return unavailable(key);
                },
            });
    }
}
export { process };
export default process;
