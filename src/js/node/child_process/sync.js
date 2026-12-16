import {
    launchArgs,
    normalizeArguments,
    normalizeCommand,
    normalizeArgv,
    normalizeCwd,
    normalizeEnv,
    normalizeSpawnOptions,
    normalizeSignal,
    validateExecOptions,
    spawnError,
    nativeError,
    typeError,
    shellInvocation,
    shellSpawnLine,
} from "./options.js";
import { check as checkPermission } from "../permission.js";
import { normalizeStdio, modeNumber } from "./stdio.js";
import { Buffer } from "../buffer.js";
import native from "njs:native/child_process";
function syncInput(value) {
    if (value === undefined || value === null) return null;
    if (typeof value === "string") return Buffer.from(value);
    if (Buffer.isBuffer(value)) return value;
    if (ArrayBuffer.isView(value)) {
        return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
    if (value instanceof ArrayBuffer) return Buffer.from(value);
    throw typeError(
        "The option 'input' must be a string, Buffer, TypedArray, DataView, or ArrayBuffer"
    );
}

function spawnSyncInternal(file, argv, settings) {
    checkPermission("child", file);
    const checked = validateExecOptions(settings, true);
    const stdio = normalizeStdio(settings.stdio);
    const input = syncInput(settings.input);
    const killSignal = normalizeSignal(
        settings.killSignal === undefined ? "SIGTERM" : settings.killSignal
    );
    const raw = native.spawnSync({
        file,
        argv0: settings.argv0,
        uid: settings.uid,
        gid: settings.gid,
        detached: !!settings.detached,
        args: launchArgs(file, argv, settings),
        cwd: normalizeCwd(settings.cwd),
        env: normalizeEnv(settings.env),
        stdin: modeNumber(stdio[0]),
        stdout: modeNumber(stdio[1]),
        stderr: modeNumber(stdio[2]),
        input: input,
        timeout: checked.timeout,
        maxBuffer: checked.maxBuffer,
        killSignal: killSignal,
    });

    const decode = (bytes) => {
        const buffer = Buffer.from(bytes);
        return checked.encoding === null || checked.encoding === "buffer"
            ? buffer
            : buffer.toString(checked.encoding);
    };
    const stdout = stdio[1] === "pipe" && raw.ok ? decode(raw.stdout) : null;
    const stderr = stdio[2] === "pipe" && raw.ok ? decode(raw.stderr) : null;
    const result = {
        // Node reports a zero pid and a null output array when the executable
        // cannot be launched, unlike a command that ran and exited.
        pid: raw.ok ? raw.pid : 0,
        output: raw.ok
            ? [null, stdout === null ? null : stdout, stderr === null ? null : stderr]
            : null,
        stdout: stdout,
        stderr: stderr,
        status: raw.ok ? raw.status : null,
        signal: raw.ok ? raw.signal : null,
    };

    if (!raw.ok) {
        const error = spawnError(file, argv, raw.error, true);
        result.stdout = undefined;
        result.stderr = undefined;
        result.error = error;
        return result;
    }
    if (raw.timedOut || raw.maxBufferExceeded) {
        result.error = spawnError(
            file,
            argv,
            { code: raw.timedOut ? "ETIMEDOUT" : "ENOBUFS" },
            true
        );
    } else if (raw.waitError) {
        result.error = nativeError(raw.waitError, "Failed to wait for " + file);
    }
    return result;
}

function attachSyncOutput(error, result) {
    error.status = result.status;
    error.signal = result.signal;
    error.pid = result.pid;
    error.output = result.output;
    error.stdout = result.stdout === null ? undefined : result.stdout;
    error.stderr = result.stderr === null ? undefined : result.stderr;
    return error;
}

function throwSyncFailure(file, argv, result) {
    if (result.error) throw attachSyncOutput(result.error, result);
    if (result.status !== 0 || result.signal !== null) {
        const error = new Error(
            "Command failed: " +
                [file, ...argv].join(" ") +
                (result.stderr?.length ? "\n" + result.stderr : "")
        );
        throw attachSyncOutput(error, result);
    }
    return result;
}

function spawnSync(command, args, options) {
    const normalized = normalizeArguments(args, options);
    const file = normalizeCommand(command);
    const argv = normalizeArgv(normalized.args);
    const config = normalizeSpawnOptions(normalized.options);
    let spawnFile = file;
    let spawnArgs = argv;
    if (config.shell != null && config.shell !== false) {
        const shell = shellInvocation(config.shell);
        spawnFile = shell.file;
        spawnArgs = shell.args.concat([shellSpawnLine(file, argv)]);
    }
    return spawnSyncInternal(spawnFile, spawnArgs, config);
}

function execFileSync(file, args, options) {
    const normalized = normalizeArguments(args, options ?? {});
    const result = spawnSync(file, normalized.args, normalized.options);
    return throwSyncFailure(file, normalized.args, result).stdout;
}
function execSync(command, options) {
    normalizeCommand(command, "command");
    const settings = normalizeSpawnOptions(options ?? {});
    const shell = shellInvocation(settings.shell);
    return throwSyncFailure(
        command,
        [],
        spawnSyncInternal(shell.file, shell.args.concat([command]), settings)
    ).stdout;
}
export { execSync, execFileSync, spawnSync };
