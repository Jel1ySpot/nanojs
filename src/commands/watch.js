const fs = require("node:fs");
const console = require("node:console");
const path = require("node:path");
const { inspect } = require("node:util");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const [config, ...argv] = process.argv.slice(1);
const { entry, command, paths, signal, tests, setup, preserve, nodeOptions, envFiles, envKeys } =
    JSON.parse(config);
if (!Object.hasOwn(require("node:os").constants.signals, signal.toUpperCase())) {
    process.stderr.write(`TypeError [ERR_UNKNOWN_SIGNAL]: Unknown signal: ${signal}\n`);
    process.exit(1);
}
const targets = new Set(),
    directories = new Map();
let child,
    debounce,
    stopping = false,
    restarting = false,
    hooks;
function changed(file) {
    if (stopping || restarting) return;
    clearTimeout(debounce);
    debounce = setTimeout(async () => {
        if (stopping) return;
        restarting = true;
        try {
            if (!preserve) console.clear();
            if (!tests) console.log("Change detected in " + inspect(file));
            await stopChild();
            if (!stopping) {
                if (!tests) console.log("Restarting " + inspect(command));
                launch();
            }
        } finally {
            restarting = false;
        }
    }, 100);
}
function observe(filename, tree = false) {
    const file = path.resolve(filename);
    if (targets.has(file)) return;
    targets.add(file);
    const directory = tree && fs.statSync(file).isDirectory() ? file : path.dirname(file);
    if (directories.has(directory)) return;
    const all = directory === file;
    const watcher = fs.watch(directory, { recursive: all }, (_, name) => {
        const changedFile = name ? path.join(directory, name) : directory;
        if (all || targets.has(changedFile)) changed(changedFile);
    });
    directories.set(directory, watcher);
}
async function stopChild() {
    const current = child;
    if (!current) return;
    const closed = once(current, "close");
    current.kill(signal);
    const force = setTimeout(() => current.kill("SIGKILL"), 5000);
    try {
        await closed;
    } finally {
        clearTimeout(force);
    }
}
function launch() {
    const env = { ...process.env };
    // Only inherited variables may override the freshly parsed environment files.
    for (const key of envKeys) delete env[key];
    if (nodeOptions !== null) env.NODE_OPTIONS = nodeOptions;
    if (!paths.length) env.WATCH_REPORT_DEPENDENCIES = "1";
    const current = (child = spawn(process.execPath, argv, {
        env,
        stdio: ["inherit", "inherit", "inherit", "ipc"],
    }));
    current.on("message", (message) => {
        if (!paths.length && Array.isArray(message?.["watch:require"])) {
            for (const file of message["watch:require"]) observe(file);
            return;
        }
        if (process.connected) process.send(message);
    });
    current.once("close", (code) => {
        if (current !== child) return;
        child = undefined;
        if (!restarting && !stopping && !tests)
            console.log(
                (code === 0 ? "Completed" : "Failed") +
                    " running " +
                    inspect(command) +
                    ". Waiting for file changes before restarting..."
            );
    });
}
async function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(debounce);
    for (const watcher of directories.values()) watcher.close();
    await stopChild();
    try {
        await hooks?.globalTeardown?.();
    } finally {
        if (process.connected) process.disconnect();
    }
}
async function start() {
    if (setup) {
        const ns = await import(require("node:url").pathToFileURL(path.resolve(setup)).href);
        hooks = ns.default ?? ns;
        await hooks.globalSetup?.();
    }
    if (paths.length) {
        for (const file of paths) observe(file, true);
    } else if (tests) observe(process.cwd(), true);
    else observe(entry);
    for (const file of envFiles) {
        if (fs.existsSync(path.dirname(path.resolve(file)))) observe(file);
    }
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    if (process.connected) {
        process.once("disconnect", stop);
        if (!setup)
            process.on("message", (message) => {
                if (child?.connected) child.send(message);
            });
    }
    launch();
}
start().catch((error) => {
    process.stderr.write(String(error) + "\n");
    process.exitCode = 1;
    return stop();
});
