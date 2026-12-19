const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const [name, ...args] = process.argv.slice(1);
const cwd = process.cwd();
const bins = [];
let manifest;
for (let dir = cwd; ; ) {
    const bin = path.join(dir, "node_modules", ".bin");
    if (fs.existsSync(bin) && fs.statSync(bin).isDirectory()) bins.push(bin);
    if (!manifest) {
        const candidate = path.join(dir, "package.json");
        if (fs.existsSync(candidate)) manifest = candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
}
if (!manifest) throw Error("Can't find package.json for directory " + cwd);
const text = fs.readFileSync(manifest, "utf8");
let pkg;
try {
    pkg = JSON.parse(text.replace(/^\uFEFF/, ""));
} catch (error) {
    throw Error("Can't parse " + manifest + ": " + error.message);
}
const scripts = pkg?.scripts;
if (!scripts || typeof scripts !== "object" || Array.isArray(scripts))
    throw Error('Can\'t find "scripts" field in ' + manifest);
if (!Object.hasOwn(scripts, name) || typeof scripts[name] !== "string") {
    if (name)
        process.stderr.write(
            "Missing script: " + JSON.stringify(name) + " for " + manifest + "\n\n"
        );
    process.stderr.write("Available scripts are:\n");
    for (const [id, command] of Object.entries(scripts))
        if (typeof command === "string") process.stderr.write("  " + id + ": " + command + "\n");
    process.exitCode = name ? 1 : 9;
} else {
    const env = {
        ...process.env,
        NODE_RUN_SCRIPT_NAME: name,
        NODE_RUN_PACKAGE_JSON_PATH: manifest,
    };
    const pathKey =
        process.platform === "win32"
            ? (Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH")
            : "PATH";
    if (env[pathKey]) bins.push(env[pathKey]);
    env[pathKey] = bins.join(path.delimiter);
    const windows = process.platform === "win32";
    let child;
    const options = { cwd: path.dirname(manifest), env, stdio: "inherit" };
    if (windows) {
        // Expand data after cmd has parsed operators and percent substitutions.
        // Quote embedded quotes and trailing backslashes for the Windows CRT.
        const tail = args
            .map((arg, i) => {
                if (/[\r\n]/.test(arg))
                    throw new TypeError("Script arguments cannot contain line breaks");
                const key = "NODE_RUN_ARG_" + i;
                env[key] = '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&") + '"';
                return " !" + key + "!";
            })
            .join("");
        child = spawn(
            process.env.ComSpec || "cmd.exe",
            ["/d", args.length ? "/v:on" : "/v:off", "/s", "/c", '"' + scripts[name] + tail + '"'],
            { ...options, windowsVerbatimArguments: true }
        );
    } else {
        child = spawn("/bin/sh", ["-c", scripts[name] + ' "$@"', name, ...args], options);
    }
    const handlers = new Map();
    for (const signal of ["SIGINT", "SIGTERM"]) {
        const forward = () => {
            if (!child.pid || child.exitCode !== null) return;
            if (windows) child.kill(signal);
            else {
                // The POSIX child_process backend creates a group for the shell.
                try {
                    process.kill(-child.pid, signal);
                } catch (error) {
                    if (error.code !== "ESRCH") throw error;
                }
            }
        };
        handlers.set(signal, forward);
        process.on(signal, forward);
    }
    function cleanup() {
        for (const [signal, fn] of handlers) process.removeListener(signal, fn);
    }
    child.once("error", (error) => {
        cleanup();
        throw error;
    });
    child.once("exit", (code, signal) => {
        cleanup();
        if (signal) process.exitCode = 128 + require("node:os").constants.signals[signal];
        else process.exitCode = code;
    });
}
