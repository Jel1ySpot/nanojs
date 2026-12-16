import {
    execFile,
    execFileSync,
    execSync,
    spawn,
    spawnSync,
} from "node:child_process";

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(message + ": expected " + String(expected) + ", received " + String(actual));
    }
}

function closed(child) {
    return new Promise((resolve) => {
        child.on("error", () => {});
        child.on("close", (code, signal) => resolve({ code, signal }));
    });
}

function syncStatus() {
    const result = spawnSync("/bin/sh", ["-c", "printf out; printf err >&2; exit 3"], {encoding:"utf8"});
    assertEqual(result.status, 3, "spawnSync status");
    assertEqual(result.signal, null, "spawnSync signal");
    assertEqual(result.stdout, "out", "spawnSync stdout");
    assertEqual(result.stderr, "err", "spawnSync stderr");
    assert(typeof result.pid === "number" && result.pid > 0, "spawnSync pid");
    assert(result.error === undefined, "non-zero sync exit must not set error");
    assert(Array.isArray(result.output) && result.output.length === 3, "spawnSync output array");
    assert(result.output[0] === null, "spawnSync output[0]");
    assertEqual(result.output[1], "out", "spawnSync output[1]");
    assertEqual(result.output[2], "err", "spawnSync output[2]");
}

function syncInputAndEncoding() {
    const input = spawnSync(
        "/bin/sh",
        ["-c", "IFS= read -r line; printf 'got:%s' \"$line\""],
        { input: "hello\n",encoding:"utf8" },
    );
    assertEqual(input.status, 0, "spawnSync input status");
    assertEqual(input.stdout, "got:hello", "spawnSync input stdout");

    const buffered = spawnSync("/bin/sh", ["-c", "printf bytes"], { encoding: "buffer" });
    assert(Buffer.isBuffer(buffered.stdout), "spawnSync buffer stdout");
    assertEqual(buffered.stdout.toString(), "bytes", "spawnSync buffer contents");
    assert(Buffer.isBuffer(buffered.stderr), "spawnSync buffer stderr");
}

function syncEnvironment() {
    const result = spawnSync(
        "/bin/sh",
        ["-c", 'printf "%s:%s:%s" "$PWD" "$FOO" "${HOME-unset}"'],
        { cwd: "/tmp", env: { FOO: "bar" },encoding:"utf8" },
    );
    assertEqual(result.status, 0, "spawnSync cwd/env status");
    assertEqual(result.stdout, "/tmp:bar:unset", "spawnSync cwd/env output");
}

function syncTimeout() {
    const result = spawnSync("/bin/sh", ["-c", "sleep 2"], { timeout: 50 });
    assertEqual(result.status, null, "spawnSync timeout status");
    assertEqual(result.signal, "SIGTERM", "spawnSync timeout signal");
    assert(result.error instanceof Error, "spawnSync timeout error");
    assertEqual(result.error.code, "ETIMEDOUT", "spawnSync timeout code");
}

function syncMaxBuffer() {
    const result = spawnSync("/bin/sh", ["-c", "printf 0123456789"], { maxBuffer: 4 });
    assert(result.error instanceof Error, "spawnSync maxBuffer error");
    assertEqual(result.error.code, "ENOBUFS", "spawnSync maxBuffer code");
    assert(Buffer.isBuffer(result.stdout) && result.stdout.toString()==="0123456789", "spawnSync retains the overflowing read");
}

function syncSpawnFailure() {
    const result = spawnSync("/definitely/not/a/nanojs-program");
    assertEqual(result.pid, 0, "spawnSync missing pid");
    assertEqual(result.status, null, "spawnSync missing status");
    assertEqual(result.signal, null, "spawnSync missing signal");
    assertEqual(result.output, null, "spawnSync missing output");
    assert(result.error instanceof Error, "spawnSync missing error");
    assertEqual(result.error.code, "ENOENT", "spawnSync missing code");
    assertEqual(result.error.errno, -2, "spawnSync missing errno");
    assert(result.error.syscall.startsWith("spawnSync "), "spawnSync missing syscall");
    assertEqual(result.error.path, "/definitely/not/a/nanojs-program", "spawnSync missing path");
    assertEqual(result.stdout, undefined, "spawnSync missing stdout");
    assertEqual(result.stderr, undefined, "spawnSync missing stderr");

    let syncError = null;
    try {
        execFileSync("/definitely/not/a/nanojs-program");
    } catch (error) {
        syncError = error;
    }
    assert(syncError instanceof Error, "execFileSync missing executable must throw");
    assertEqual(syncError.code, "ENOENT", "execFileSync missing code");
    assertEqual(syncError.pid, 0, "execFileSync missing pid");
    assertEqual(syncError.output, null, "execFileSync missing output");
    assertEqual(syncError.status, null, "execFileSync missing status");
    assertEqual(syncError.signal, null, "execFileSync missing signal");
    assertEqual(syncError.stdout, undefined, "execFileSync missing stdout");
    assertEqual(syncError.stderr, undefined, "execFileSync missing stderr");
}

function syncStdio() {
    const result = spawnSync("/bin/sh", ["-c", "printf hidden"], {
        stdio: ["ignore", "ignore", "ignore"],
    });
    assertEqual(result.status, 0, "spawnSync ignore status");
    assertEqual(result.stdout, null, "spawnSync ignore stdout");
    assertEqual(result.stderr, null, "spawnSync ignore stderr");
    assertEqual(result.output[1], null, "spawnSync ignore output[1]");
}

function execFileSyncTests() {
    assertEqual(
        execFileSync("/bin/sh", ["-c", "printf file-ok"], {encoding:"utf8"}),
        "file-ok",
        "execFileSync stdout",
    );
    const buffered = execFileSync("/bin/sh", ["-c", "printf bytes"], { encoding: "buffer" });
    assert(Buffer.isBuffer(buffered), "execFileSync buffer");
    assertEqual(buffered.toString(), "bytes", "execFileSync buffer contents");

    let error = null;
    try {
        execFileSync("/bin/sh", ["-c", "printf x; printf y >&2; exit 5"], {encoding:"utf8"});
    } catch (value) {
        error = value;
    }
    assert(error instanceof Error, "execFileSync non-zero must throw");
    assertEqual(error.status, 5, "execFileSync throw status");
    assertEqual(error.signal, null, "execFileSync throw signal");
    assertEqual(error.stdout, "x", "execFileSync throw stdout");
    assertEqual(error.stderr, "y", "execFileSync throw stderr");
    assert(error.pid > 0, "execFileSync throw pid");
}

function execSyncTests() {
    assertEqual(execSync("printf sync-ok",{encoding:"utf8"}), "sync-ok", "execSync stdout");
    assertEqual(execSync("printf %s from-input", { input: "ignored",encoding:"utf8" }), "from-input", "execSync args");
    let error = null;
    try {
        execSync("printf o; printf e >&2; exit 2",{encoding:"utf8"});
    } catch (value) {
        error = value;
    }
    assert(error instanceof Error, "execSync non-zero must throw");
    assertEqual(error.status, 2, "execSync status");
    assertEqual(error.stdout, "o", "execSync stdout on error");
    assertEqual(error.stderr, "e", "execSync stderr on error");
}

async function abortTest() {
    const controller = new AbortController();
    const child = spawn("/bin/sh", ["-c", "sleep 5"], { signal: controller.signal });
    let error = null;
    child.on("error", (value) => {
        error = value;
    });
    const closePromise = closed(child);
    assert(typeof child.pid === "number" && child.pid > 0, "abort child pid");
    controller.abort();
    const result = await closePromise;
    assert(error !== null, "aborted child must emit error");
    assertEqual(error.name, "AbortError", "abort error name");
    assertEqual(error.code, "ABORT_ERR", "abort error code");
    assertEqual(result.signal, "SIGTERM", "abort exit signal");

    const preAborted = new AbortController();
    preAborted.abort();
    const preChild = spawn("/bin/sh", ["-c", "printf never"], {
        signal: preAborted.signal,
    });
    let preError = null;
    preChild.on("error", (value) => {
        preError = value;
    });
    await closed(preChild);
    assertEqual(preError && preError.code, "ABORT_ERR", "pre-aborted spawn code");
    assert(typeof preChild.pid === "number", "pre-aborted spawn starts before cancellation");

    const execController = new AbortController();
    const execResult = await new Promise((resolve) => {
        execFile(
            "/bin/sh",
            ["-c", "sleep 5"],
            { signal: execController.signal },
            (value, stdout, stderr) => resolve({ value, stdout, stderr }),
        );
        setTimeout(() => execController.abort(), 20);
    });
    assertEqual(execResult.value && execResult.value.name, "AbortError", "execFile abort error");
    assertEqual(execResult.stdout, "", "execFile abort stdout");
}

async function main() {
    syncStatus();
    syncInputAndEncoding();
    syncEnvironment();
    syncTimeout();
    syncMaxBuffer();
    syncSpawnFailure();
    syncStdio();
    execFileSyncTests();
    execSyncTests();
    if (typeof AbortController === "function") await abortTest();
    process.stdout.write("node-child-extra-ok\n");
}

await main();
