import { getBuiltin } from "../../registry.js";
import { shellCommand } from "./shell.js";
import { spawn } from "./spawn.js";
import {
    normalizeArgv,
    normalizeCommand,
    normalizeSpawnOptions,
    validateExecOptions,
} from "./options.js";
import { validateFunction } from "../validators.js";
import { codedError } from "../errors.js";
import { Buffer } from "../buffer.js";
function runExec(file, args, options, callback, cmd = [file, ...args].join(" ")) {
    if (callback != null) validateFunction(callback, "callback");
    const { encoding, maxBuffer } = validateExecOptions(options);
    const child = spawn(file, args, { ...options, shell: false, stdio: "pipe" });
    const chunks = { stdout: [], stderr: [] };
    let failure;
    for (const name of ["stdout", "stderr"]) {
        const pipe = child[name];
        if (!pipe) continue;
        if (encoding) pipe.setEncoding(encoding);
        let size = 0;
        pipe.on("data", (chunk) => {
            if (failure) return;
            const bytes =
                typeof chunk === "string"
                    ? Buffer.byteLength(chunk, pipe.readableEncoding)
                    : chunk.length;
            if (size + bytes > maxBuffer) {
                chunks[name].push(chunk.slice(0, maxBuffer - size));
                failure = codedError(
                    "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
                    name + " maxBuffer length exceeded",
                    RangeError
                );
                child.kill(options.killSignal);
                return;
            }
            size += bytes;
            chunks[name].push(chunk);
        });
        pipe.once("error", (err) => {
            failure ??= err;
        });
    }
    child.on("error", (err) => {
        failure ??= err;
    });
    child.once("close", (code, signal) => {
        if (!callback) return;
        const output = (name) =>
            child[name]?.readableEncoding || encoding
                ? chunks[name].join("")
                : Buffer.concat(chunks[name]);
        const stdout = output("stdout"),
            stderr = output("stderr");
        if (!failure && (code !== 0 || signal))
            failure = Object.assign(new Error("Command failed: " + cmd + "\n" + stderr), {
                code: code < 0 ? getBuiltin("util").getSystemErrorName(code) : code,
                signal,
                killed: child.killed,
            });
        if (failure) failure.cmd = cmd;
        callback(failure ?? null, stdout, stderr);
    });
    return child;
}
function execFile(file, args, options, callback) {
    if (typeof args === "function") {
        callback = args;
        args = [];
        options = {};
    } else if (args != null && !Array.isArray(args) && typeof args === "object") {
        if (options != null) callback = options;
        options = args;
        args = [];
    } else if (typeof options === "function") {
        callback = options;
        options = {};
    }
    const settings = normalizeSpawnOptions(options ?? {});
    const command = normalizeCommand(file);
    const argv = normalizeArgv(args ?? []);
    if (settings.shell) {
        const [program, shellArgs] = shellCommand(command, argv, settings, true);
        return runExec(program, shellArgs, settings, callback, [command, ...argv].join(" "));
    }
    return runExec(command, argv, settings, callback);
}
function exec(command, options, callback) {
    if (typeof options === "function") {
        callback = options;
        options = {};
    }
    normalizeCommand(command, "command");
    const settings = normalizeSpawnOptions(options ?? {});
    const [program, shellArgs] = shellCommand(command, [], settings);
    return runExec(program, shellArgs, settings, callback, command);
}
for (const fn of [exec, execFile]) {
    const custom = function (...args) {
        let complete;
        const promise = new Promise((resolve, reject) => {
            complete = (error, stdout, stderr) => {
                if (error) reject(Object.assign(error, { stdout, stderr }));
                else resolve({ stdout, stderr });
            };
        });
        promise.child = fn(...args, complete);
        return promise;
    };
    Object.defineProperty(custom, "name", { value: fn.name, configurable: true });
    Object.defineProperty(fn, Symbol.for("nodejs.util.promisify.custom"), { value: custom });
}
export { exec, execFile };
