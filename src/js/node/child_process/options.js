import { getBuiltin } from "../../registry.js";
import runtime from "njs:native/runtime";
import std from "njs:native/std";
import { Buffer } from "../buffer.js";
import { codedError, invalidArgType, invalidArgValue, outOfRange, ERRNO } from "../errors.js";
import {
    validateString,
    validateObject,
    validateBoolean,
    validateArray,
    validateAbortSignal,
} from "../validators.js";
import urlClasses from "../../url.js";
const DEFAULT_MAX_BUFFER = 1024 * 1024;
const STDIO_MODES = new Set(["pipe", "ignore", "inherit", "overlapped"]);
function codeError(code, message) {
    return codedError(code, message, TypeError);
}
function typeError(message) {
    return codeError("ERR_INVALID_ARG_TYPE", message);
}
function valueError(message) {
    return codeError("ERR_INVALID_ARG_VALUE", message);
}
function normalizeSignal(signal, probe = false) {
    if (signal == null) return "SIGTERM";
    if (probe && signal === 0) return 0;
    const signals = getBuiltin("os").constants.signals;
    if (typeof signal === "string") {
        const name = signal.toUpperCase();
        if (Object.hasOwn(signals, name)) return signals[name];
    } else if (typeof signal === "number") {
        if (Object.values(signals).includes(signal)) return signal;
    } else throw invalidArgType("signal", ["string", "number"], signal);
    throw codeError("ERR_UNKNOWN_SIGNAL", "Unknown signal: " + signal);
}
function nativeError(raw, fallbackMessage) {
    if (raw instanceof Error) return raw;
    const message =
        raw && typeof raw.message === "string" && raw.message.length > 0
            ? raw.message
            : fallbackMessage;
    const error = new Error(message);
    if (raw && typeof raw === "object") {
        if (raw.code !== undefined && raw.code !== null) error.code = raw.code;
        if (raw.errno !== undefined && raw.errno !== null) error.errno = raw.errno;
        if (raw.syscall !== undefined && raw.syscall !== null) error.syscall = raw.syscall;
        if (raw.path !== undefined && raw.path !== null) error.path = raw.path;
    }
    return error;
}

function unsupportedError(message) {
    return codeError("ERR_NANOJS_UNSUPPORTED", message);
}

function spawnError(file, args, raw, sync = false) {
    const syscall = (sync ? "spawnSync " : "spawn ") + file;
    const error = Object.assign(new Error(syscall + " " + raw.code), {
        errno: raw.errno == null ? ERRNO[raw.code] : -Math.abs(raw.errno),
        code: raw.code,
        syscall,
        path: file,
        spawnargs: args,
    });
    return error;
}
export function launchArgs(file, args, config) {
    if (
        !runtime.permissions ||
        file !== process.execPath ||
        args.some((arg) => arg === "--permission" || arg === "--permission-audit") ||
        /(?:^|\s)--permission(?:-audit)?(?:\s|$)/.test(
            (config.env ?? process.env).NODE_OPTIONS ?? ""
        )
    )
        return args;
    const inherited = (runtime.forkExecArgv ?? runtime.execArgv).filter(
        (arg) =>
            arg === "--permission" || arg === "--permission-audit" || arg.startsWith("--allow-")
    );
    return inherited.concat(args);
}
function normalizeArguments(args, options) {
    if (args == null || Array.isArray(args))
        return { args: args ?? [], options: options === undefined ? {} : options };
    validateObject(args, "args");
    return { args: [], options: args };
}
function normalizeSpawnOptions(options) {
    validateObject(options, "options");
    const config = { __proto__: null, ...options };
    for (const key of ["detached", "windowsHide", "windowsVerbatimArguments"])
        if (config[key] != null) validateBoolean(config[key], "options." + key);
    for (const key of ["uid", "gid"])
        if (config[key] != null && config[key] !== (config[key] | 0))
            throw invalidArgType("options." + key, "int32", config[key]);
    if (config.argv0 != null) {
        validateString(config.argv0, "options.argv0");
        checkNul(config.argv0, "options.argv0");
    }
    if (config.shell != null && typeof config.shell !== "boolean") {
        validateString(config.shell, "options.shell");
        checkNul(config.shell, "options.shell");
    }
    if (config.timeout != null && (!Number.isSafeInteger(config.timeout) || config.timeout < 0))
        throw outOfRange("timeout", "an unsigned integer", config.timeout);
    if (config.killSignal != null) normalizeSignal(config.killSignal);
    if (config.serialization !== undefined && !["json", "advanced"].includes(config.serialization))
        throw invalidArgValue(
            "options.serialization",
            config.serialization,
            "must be one of: undefined, 'json', 'advanced'"
        );
    validateAbortSignal(config.signal, "options.signal");
    return config;
}
function asPath(value) {
    return value instanceof urlClasses.URL ? getBuiltin("url").fileURLToPath(value) : value;
}
function normalizeCommand(value, name = "file") {
    validateString(value, name);
    if (!value) throw invalidArgValue(name, value, "cannot be empty");
    checkNul(value, name);
    return value;
}
function checkNul(value, name) {
    if (value.includes("\0"))
        throw invalidArgValue(name, value, "must be a string without null bytes");
}
function normalizeArgv(args) {
    validateArray(args, "args");
    return args.map((arg, i) => {
        const value = String(arg);
        checkNul(value, "args[" + i + "]");
        return value;
    });
}
function normalizeCwd(cwd) {
    if (cwd == null || cwd === "") return null;
    cwd = asPath(cwd);
    if (Buffer.isBuffer(cwd)) cwd = cwd.toString();
    validateString(cwd, "options.cwd");
    checkNul(cwd, "options.cwd");
    return cwd;
}
function normalizeEnv(env) {
    if ((runtime.workerEnv || runtime.sharedEnv) && env == null) env = process.env;
    if (env === undefined || env === null) return null;
    if (typeof env !== "object" || Array.isArray(env)) {
        throw typeError("The option 'env' must be an object");
    }
    const pairs = [];
    for (const key in env) {
        const value = env[key];
        if (value === undefined) continue;
        const text = String(value);
        if (key.length === 0) throw valueError("Environment variable names must not be empty");
        if (key.includes("=") || key.includes("\0")) {
            throw valueError("Environment variable names must not contain '=' or null bytes");
        }
        if (text.includes("\0")) {
            throw valueError("Environment variable values must not contain null bytes");
        }
        pairs.push([key, text]);
    }
    return pairs;
}

function validateExecOptions(options, sync = false) {
    const enc = Object.hasOwn(options, "encoding") ? options.encoding : sync ? null : "utf8";
    const encoding = Buffer.isEncoding(enc) ? enc : null;
    const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
    if (typeof maxBuffer !== "number" || !(maxBuffer >= 0))
        throw outOfRange("options.maxBuffer", "a positive number", maxBuffer);
    return { encoding, maxBuffer, timeout: options.timeout ?? 0 };
}
function quoteShellArg(argument) {
    const text = String(argument);
    if (text.length === 0) return "''";
    return "'" + text.replace(/'/g, "'\\''") + "'";
}

function shellInvocation(shell) {
    const platform =
        std.process && typeof std.process.platform === "function"
            ? std.process.platform()
            : "linux";
    const windows = platform === "windows" || platform === "win32";
    if (typeof shell === "string" && shell.length > 0) {
        if (windows) return { file: shell, args: ["/d", "/s", "/c"] };
        return { file: shell, args: ["-c"] };
    }
    if (windows) {
        const comspec = process.env && process.env.ComSpec ? process.env.ComSpec : "cmd.exe";
        return { file: comspec, args: ["/d", "/s", "/c"] };
    }
    return { file: "/bin/sh", args: ["-c"] };
}

function shellLine(file, args) {
    const parts = [file, ...args];
    return parts.map(quoteShellArg).join(" ");
}

function shellSpawnLine(file, args) {
    // spawn(..., { shell: true }) treats the command itself as shell source;
    // only the argument list is quoted.
    if (args.length === 0) return file;
    return file + " " + args.map(quoteShellArg).join(" ");
}

export {
    asPath,
    normalizeArguments,
    normalizeCommand,
    normalizeArgv,
    normalizeCwd,
    normalizeEnv,
    normalizeSpawnOptions,
    normalizeSignal,
    validateExecOptions,
    nativeError,
    spawnError,
    unsupportedError,
    typeError,
    valueError,
    codeError,
    checkNul,
    shellLine,
    shellSpawnLine,
    shellInvocation,
    STDIO_MODES,
};
