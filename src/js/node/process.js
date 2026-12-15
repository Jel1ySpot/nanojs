import native from "njs:native/std";
import { invalidArgType } from "./errors.js";
import { getSourceMapsSupport, setSourceMapsSupport } from "./module/source_map_cache.js";
import runtime from "njs:native/runtime";
import signals from "njs:native/signals";
import njs from "../std_api.js";
import { getBuiltin, getBuiltinModule, moduleLoadList } from "../registry.js";
import EventEmitter, { domainState } from "./events.js";
import { OPENSSL_VERSION } from "./openssl_version.js";

const nativeProcess = native.process;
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
                    stdio ??= runtime.load("node/tty.js").createStdio();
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
const NODE_COMPATIBILITY_VERSION = "18.0.0";
process.title = "nanojs";
process.platform = njs.process.platform();
process.arch = njs.process.arch();
process.pid = njs.process.pid();
process.ppid = njs.process.ppid();
process.version = "v" + NODE_COMPATIBILITY_VERSION;
process.versions = {
    node: NODE_COMPATIBILITY_VERSION,
    nanojs: runtime.version,
};
Object.defineProperties(process.versions, {
    openssl: { value: OPENSSL_VERSION, enumerable: true, configurable: true },
    sqlite: { value: runtime.sqliteVersion, enumerable: true, configurable: true },
});
process.release = { name: "nanojs" };
process.getBuiltinModule = getBuiltinModule;
process.moduleLoadList = moduleLoadList;

process._kill = nativeProcess._kill;
const watchedSignals = new Set();

function isSignalEvent(event) {
    return typeof event === "string" && /^SIG[A-Z0-9]+$/.test(event);
}

function watchSignal(event, refed) {
    if (
        !isSignalEvent(event) ||
        watchedSignals.has(event) ||
        typeof signals?.signal_watch !== "function"
    ) {
        return;
    }
    try {
        signals.signal_watch(event, refed !== false);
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
process.on("newListener", (event) => watchSignal(event, true));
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
process.cpuUsage = function cpuUsage(previous) {
    const current = nativeProcess._cpuUsage();
    if (!previous) return current;
    return {
        user: Math.max(0, current.user - (previous.user || 0)),
        system: Math.max(0, current.system - (previous.system || 0)),
    };
};
process.kill = (pid, signal = "SIGTERM") => process._kill(pid, signal);

// -------------------------------------------------------------------
// Process configuration, diagnostics, and identity.
// -------------------------------------------------------------------

process.argv0 =
    Array.isArray(process.argv) && process.argv.length > 0 ? String(process.argv[0]) : "";
if (typeof process.execPath !== "string" || process.execPath.length === 0) {
    process.execPath =
        typeof nativeProcess._execPath === "function" ? nativeProcess._execPath() : process.argv0;
}
process.debugPort = 9229;
process.domain = null;
process._exiting = false;
process._preload_modules = [];

process.availableMemory = () => nativeProcess._availableMemory();
process.constrainedMemory = () => {
    const bytes = nativeProcess._constrainedMemory();
    return bytes > 0 ? bytes : undefined;
};
process.resourceUsage = () => nativeProcess._resourceUsage();
process.threadCpuUsage = () => nativeProcess._threadCpuUsage();
process.getgroups = () => {
    const groups = typeof nativeProcess._getgroups === "function" ? nativeProcess._getgroups() : [];
    return Array.from(groups, (group) => Number(group));
};
process.setgroups = (groups) => {
    if (!Array.isArray(groups)) {
        throw new TypeError("The 'groups' argument must be an array");
    }
    return nativeProcess._setgroups(groups);
};
process.setuid = (uid) => nativeProcess._setuid(uid);
process.seteuid = (euid) => nativeProcess._seteuid(euid);
process.setgid = (gid) => nativeProcess._setgid(gid);
process.setegid = (egid) => nativeProcess._setegid(egid);
process.initgroups = (user, extraGroup) => nativeProcess._initgroups(String(user), extraGroup);
process.umask = (mask) => {
    if (mask === undefined) return nativeProcess._umask();
    const value = typeof mask === "string" ? parseInt(mask, 8) : Number(mask);
    if (!Number.isFinite(value) || value < 0 || value > 0o777) {
        const error = new RangeError("The argument 'mask' must be an integer between 0 and 0o777");
        error.code = "ERR_OUT_OF_RANGE";
        throw error;
    }
    return nativeProcess._setUmask(Math.trunc(value));
};
process.execve = (file, args, env) => {
    if (typeof file !== "string" || file.length === 0) {
        const error = new TypeError("The 'file' argument must be a non-empty string");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (!Array.isArray(args)) {
        const error = new TypeError("The 'args' argument must be an array");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    let entries;
    if (env === undefined || env === null) {
        entries = Object.keys(process.env).map((key) => key + "=" + process.env[key]);
    } else if (typeof env === "object") {
        entries = Object.keys(env).map((key) => key + "=" + env[key]);
    } else {
        const error = new TypeError("The 'env' argument must be an object");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    return nativeProcess._execve(file, args.map(String), entries);
};
process.abort = () => {
    process._exiting = true;
    return nativeProcess._abort();
};

process._debugEnd = function _debugEnd() {};
process._debugProcess = function _debugProcess() {};
process._startProfilerIdleNotifier = function _startProfilerIdleNotifier() {};
process._stopProfilerIdleNotifier = function _stopProfilerIdleNotifier() {};
process._tickCallback = function _tickCallback() {};
process._rawDebug = function _rawDebug(...args) {
    process.stderr.write(args.map(String).join(" ") + "\n");
};
process._getActiveHandles = function _getActiveHandles() {
    return [process.stdin, process.stdout, process.stderr].filter(
        (stream) => stream !== undefined && stream !== null && !stream.destroyed
    );
};
process._getActiveRequests = function _getActiveRequests() {
    return [];
};
process.getActiveResourcesInfo = function getActiveResourcesInfo() {
    return [];
};
process._linkedBinding = function _linkedBinding(name) {
    const error = new Error("No such binding was linked: " + String(name));
    error.code = "ERR_INVALID_MODULE";
    throw error;
};
process.binding = function binding(name) {
    throw new Error("No such module: " + String(name));
};
process.dlopen = function dlopen() {
    throw new Error("process.dlopen() is not supported by nanojs");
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
    return process.emit("uncaughtException", error, origin);
};
runtime.setHook("uncaughtException", process._fatalException);

process.openStdin = function openStdin() {
    if (!process.stdin) {
        const error = new Error("process.stdin is not available in this build");
        error.code = "ERR_NANOJS_UNAVAILABLE";
        throw error;
    }
    return process.stdin;
};
process.ref = function ref() {
    return process;
};
process.unref = function unref() {
    return process;
};

process.features = {
    inspector: false,
    debug: false,
    uv: false,
    ipv6: true,
    tls_alpn: true,
    tls_sni: true,
    tls_ocsp: true,
    tls: true,
    openssl_is_boringssl: false,
    cached_builtins: false,
    require_module: true,
    quic: false,
    typescript: false,
};

process.config = {
    variables: {
        host_arch: process.arch,
        target_arch: process.arch,
        node_byteorder: njs.os.endianness() === "LE" ? "little" : "big",
        node_install_npm: false,
        node_install_corepack: false,
        node_shared: false,
        node_use_node_snapshot: false,
        node_use_node_code_cache: false,
        node_use_openssl: true,
        openssl_is_boringssl: false,
        node_use_sqlite: true,
        v8_enable_i18n_support: 0,
        napi_build_version: "0",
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

// Node exposes the flags accepted through NODE_OPTIONS. nanojs does not
// consume them, but exposing the set keeps feature detection working.
process.allowedNodeEnvironmentFlags = new Set([
    "--abort-on-uncaught-exception",
    "--allow-addons",
    "--allow-fs-read",
    "--allow-fs-write",
    "--enable-source-maps",
    "--experimental-json-modules",
    "--experimental-loader",
    "--experimental-specifier-resolution",
    "--experimental-vm-modules",
    "--experimental-wasm-modules",
    "--force-context-aware",
    "--inspect",
    "--inspect-brk",
    "--inspect-port",
    "--max-old-space-size",
    "--no-addons",
    "--no-deprecation",
    "--no-experimental-fetch",
    "--no-experimental-require-module",
    "--no-experimental-strip-types",
    "--no-force-async-hooks-checks",
    "--no-warnings",
    "--openssl-config",
    "--pending-deprecation",
    "--preserve-symlinks",
    "--preserve-symlinks-main",
    "--prof-process",
    "--redirect-warnings",
    "--report-compact",
    "--report-directory",
    "--report-filename",
    "--report-on-fatalerror",
    "--report-on-signal",
    "--report-signal",
    "--report-uncaught-exception",
    "--require",
    "--secure-heap",
    "--secure-heap-min",
    "--throw-deprecation",
    "--title",
    "--tls-cipher-list",
    "--trace-atomics-wait",
    "--trace-deprecation",
    "--trace-event-categories",
    "--trace-event-file-pattern",
    "--trace-events-enabled",
    "--trace-exit",
    "--trace-sigint",
    "--trace-sync-io",
    "--trace-tls",
    "--trace-uncaught",
    "--trace-warnings",
    "--track-heap-objects",
    "--unhandled-rejections",
    "--use-bundled-ca",
    "--use-largepages",
    "--use-openssl-ca",
    "--v8-pool-size",
    "--zero-fill-buffers",
]);

const finalizationRegistry =
    typeof FinalizationRegistry === "function"
        ? new FinalizationRegistry(({ ref, callback }) => {
              try {
                  callback(ref);
              } catch (error) {
                  process.nextTick(() => {
                      throw error;
                  });
              }
          })
        : null;
const finalizationTargets = new WeakMap();
const beforeExitFinalizers = new Set();
process.finalization = {
    register(target, ref, callback) {
        if ((typeof target !== "object" && typeof target !== "function") || target === null) {
            throw new TypeError("The 'target' argument must be an object");
        }
        if (typeof callback !== "function") {
            throw new TypeError("The 'callback' argument must be a function");
        }
        if (finalizationRegistry === null) return;
        finalizationTargets.set(target, true);
        finalizationRegistry.register(target, { ref, callback }, target);
    },
    registerBeforeExit(target, ref, callback) {
        if ((typeof target !== "object" && typeof target !== "function") || target === null) {
            throw new TypeError("The 'target' argument must be an object");
        }
        if (typeof callback !== "function") {
            throw new TypeError("The 'callback' argument must be a function");
        }
        beforeExitFinalizers.add({ target, ref, callback });
    },
    unregister(target) {
        if ((typeof target !== "object" && typeof target !== "function") || target === null) {
            throw new TypeError("The 'target' argument must be an object");
        }
        const existed = finalizationTargets.has(target);
        if (existed) finalizationTargets.delete(target);
        if (finalizationRegistry === null) return existed;
        return finalizationRegistry.unregister(target) || existed;
    },
};

if (runtime.noWarnings) process.noProcessWarnings = true;

function emitWarning(warning, type, code, ctor) {
    let detail;
    if (type !== null && typeof type === "object") {
        const options = type;
        type = options.type;
        code = options.code;
        ctor = options.ctor;
        detail = options.detail;
    }
    let error;
    if (warning instanceof Error) {
        error = warning;
    } else {
        error = new Error(String(warning));
        error.name = typeof type === "string" && type.length > 0 ? type : "Warning";
    }
    if (code !== undefined && code !== null) error.code = String(code);
    if (detail !== undefined) error.detail = String(detail);
    if (
        ctor !== undefined &&
        typeof ctor === "function" &&
        !(warning instanceof Error) &&
        Object.getPrototypeOf(error) !== ctor.prototype
    ) {
        Object.setPrototypeOf(error, ctor.prototype);
    }
    if (process.emit("warning", error)) return;
    if (process.noProcessWarnings || process.env.NODE_NO_WARNINGS === "1") return;
    process.stderr.write(
        "(node:" +
            process.pid +
            ") " +
            (error.code ? "[" + error.code + "] " : "") +
            error.name +
            ": " +
            error.message +
            "\n" +
            (error.detail ? error.detail + "\n" : "")
    );
}
process.emitWarning = emitWarning;

function parseEnvFile(text) {
    const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
    const values = Object.create(null);
    for (let index = 0; index < lines.length; index += 1) {
        let line = lines[index].trim();
        if (line.length === 0 || line.startsWith("#")) continue;
        if (line.startsWith("export ")) line = line.slice(7).trimStart();
        const separator = line.indexOf("=");
        if (separator <= 0) continue;
        const key = line.slice(0, separator).trim();
        if (key.length === 0) continue;
        let value = line.slice(separator + 1).trim();
        const quote = value[0];
        if (quote === "'" || quote === '"' || quote === "`") {
            value = value.slice(1);
            let complete = false;
            while (true) {
                const end = value.indexOf(quote);
                if (end !== -1) {
                    value = value.slice(0, end);
                    complete = true;
                    break;
                }
                if (index + 1 >= lines.length) break;
                value += "\n" + lines[++index];
            }
            if (!complete) value = value.slice(0, -1);
            if (quote === '"') {
                value = value
                    .replace(/\\n/g, "\n")
                    .replace(/\\r/g, "\r")
                    .replace(/\\t/g, "\t")
                    .replace(/\\\\/g, "\\")
                    .replace(/\\"/g, '"');
            }
        } else {
            const comment = value.search(/\s#/);
            if (comment !== -1) value = value.slice(0, comment).trimEnd();
        }
        values[key] = value;
    }
    return values;
}

process.loadEnvFile = function loadEnvFile(path) {
    const filename = path === undefined || path === null ? ".env" : String(path);
    let text;
    try {
        text = getBuiltin("node:fs").readFileSync(filename, "utf8");
    } catch (cause) {
        const error = new Error(
            "Failed to load environment file: " + filename + " (" + cause.message + ")"
        );
        error.code = cause.code || "ENOENT";
        error.path = filename;
        throw error;
    }
    const values = parseEnvFile(text);
    for (const key of Object.keys(values)) process.env[key] = values[key];
};

function buildReport(error) {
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
            stack: error && error.stack ? String(error.stack).split("\n") : [],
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
    directory: process.cwd(),
    filename:
        "report." + new Date().toISOString().replace(/[:.]/g, "-") + "." + process.pid + ".json",
    compact: false,
    excludeNetwork: false,
    excludeEnv: false,
    signal: "SIGUSR2",
    reportOnFatalError: false,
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
        let target;
        if (typeof filename === "string") {
            target = filename;
        } else {
            const directory = String(process.report.directory || ".");
            const name = String(process.report.filename || "report.json");
            const absolute = name.startsWith("/") || /^[A-Za-z]:[\\/]/.test(name);
            target = absolute
                ? name
                : directory.endsWith("/")
                  ? directory + name
                  : directory + "/" + name;
        }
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
    if (arguments.length !== 0) {
        process.exitCode = code;
    }
    if (!exiting) {
        exiting = true;
        process._exiting = true;
        try {
            process.emit("exit", process.exitCode || 0);
        } catch (error) {
            try {
                process.stderr.write(String((error && error.stack) || error) + "\n");
            } catch (_) {
                // stderr may already be gone; exit still proceeds.
            }
        }
        for (const { ref, callback } of beforeExitFinalizers) {
            try {
                callback(ref);
            } catch (_) {
                // Finalizers must not prevent the process from exiting.
            }
        }
    }
    // Resolve the effective status after listeners and finalizers run,
    // matching Node's reallyExit(process.exitCode || 0) call.
    return nativeExit();
};
process.reallyExit = function reallyExit(code) {
    process._exiting = true;
    // Raw native exit: no exit event and no exitCode assignment.
    return nativeExit(code | 0);
};
// The native event loop asks these hooks to deliver Node's process
// lifecycle and rejection events on the JS-owning thread.
runtime.setHook("processEvent", function emitProcessEvent(name, arg) {
    return process.emit(name, arg);
});
runtime.setHook("unhandledRejection", function emitUnhandledRejection(reason, promise) {
    const mode = runtime.unhandledRejections ?? "throw";
    if (mode === "strict" && !process._fatalException(reason, true)) return false;
    const handled = process.emit("unhandledRejection", reason, promise);
    if (mode === "throw") return handled || process._fatalException(reason, true);
    if (mode === "none" || (handled && mode !== "warn")) return true;
    process.emitWarning(String(reason?.stack ?? reason), "UnhandledPromiseRejectionWarning");
    if (mode === "warn-with-error-code") process.exitCode = 1;
    return true;
});
runtime.setHook("signal", function onSignal(name) {
    if (name === "SIGWINCH") {
        for (const stream of [process.stdout, process.stderr]) {
            if (stream && typeof stream._refreshSize === "function") {
                stream._refreshSize();
            }
        }
    }
    process.emit(name);
});

export { process };
export default process;
