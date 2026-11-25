import {
    ChildProcess,
    _forkChild,
    exec,
    execFile,
    fork,
    spawn,
} from "node:child_process";
import { createRequire, isBuiltin } from "node:module";

function check(value, message) {
    if (!value) throw new Error(message);
}

function closed(child) {
    return new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code, signal) => resolve({ code, signal }));
    });
}

function execFileAsync(file, args, options) {
    return new Promise((resolve) => {
        execFile(file, args, options, (error, stdout, stderr) => {
            resolve({ error, stdout, stderr });
        });
    });
}

function execAsync(command, options) {
    return new Promise((resolve) => {
        exec(command, options, (error, stdout, stderr) => {
            resolve({ error, stdout, stderr });
        });
    });
}

// Both CommonJS require and ESM imports must read the same registry object.
{
    const require = createRequire(import.meta.url);
    const cjs = require("node:child_process");
    check(cjs.spawn === spawn, "CJS and ESM spawn differ");
    check(cjs.execFile === execFile, "CJS and ESM execFile differ");
    check(cjs.fork === fork, "CJS and ESM fork differ");
    check(cjs._forkChild === _forkChild, "CJS and ESM _forkChild differ");
    check(typeof ChildProcess === "function", "ChildProcess export");
    check(typeof fork === "function", "fork export");
    check(typeof _forkChild === "function", "_forkChild export");
    for (const name of ["spawn", "kill", "ref", "unref"]) {
        check(
            typeof ChildProcess.prototype[name] === "function",
            `ChildProcess.prototype.${name} export`,
        );
    }
    check(
        isBuiltin("child_process") && isBuiltin("node:child_process"),
        "child_process is not registered as a built-in",
    );
}

// ChildProcess.prototype.ref()/unref() mirror Node's liveness toggles and
// return undefined instead of the child instance.
{
    const child = spawn("/bin/sh", ["-c", "printf refs"]);
    check(child.ref() === undefined, "ref return value");
    check(child.unref() === undefined, "unref return value");
    check(child.ref() === undefined, "ref after unref");
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    const result = await closed(child);
    check(result.code === 0 && stdout === "refs", `ref child ${stdout}`);
    check(child.ref() === undefined, "ref after exit");
}

// The prototype spawn() entry adopts the same high-level options on an
// existing instance instead of only existing as a placeholder.
{
    const child = new ChildProcess();
    child.spawn({ file: "/bin/sh", args: ["-c", "printf prototype"] });
    check(typeof child.pid === "number" && child.pid > 0, "prototype spawn pid");
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    const result = await closed(child);
    check(result.code === 0 && stdout === "prototype", `prototype spawn ${stdout}`);
}

// stdout, stderr, exit status, event ordering, and pipe lifecycle.
{
    const child = spawn("/bin/sh", ["-c", "printf out; printf err >&2; exit 3"]);
    check(typeof child.pid === "number" && child.pid > 0, "spawn pid");
    const events = [];
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    child.on("spawn", () => events.push("spawn"));
    child.on("exit", (code, signal) => events.push(`exit:${code}:${signal}`));
    child.stdout.on("data", (chunk) => { stdout = Buffer.concat([stdout, chunk]); });
    child.stderr.on("data", (chunk) => { stderr = Buffer.concat([stderr, chunk]); });
    const result = await closed(child);
    events.push("close");
    check(stdout.toString() === "out", `stdout ${stdout.toString()}`);
    check(stderr.toString() === "err", `stderr ${stderr.toString()}`);
    check(result.code === 3, `close code ${result.code}`);
    check(child.exitCode === 3 && child.signalCode === null, "exit properties");
    check(events[0] === "spawn", `event order ${events.join(",")}`);
    check(events.includes("exit:3:null"), `exit event ${events.join(",")}`);
    check(events[events.length - 1] === "close", `close order ${events.join(",")}`);
}

// stdin writes, EOF, and more than one stdout read.
{
    const child = spawn("/bin/sh", ["-c", "IFS= read -r line; printf 'got:%s' \"$line\""]);
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    const result = closed(child);
    child.stdin.write("hello\n");
    child.stdin.end();
    const exit = await result;
    check(exit.code === 0, `stdin child exit ${exit.code}`);
    check(stdout === "got:hello", `stdin stdout ${JSON.stringify(stdout)}`);
}

// Large stdin writes are serialized and survive pipe backpressure.
{
    const child = spawn("cat");
    let received = 0;
    child.stdout.on("data", (chunk) => { received += chunk.length; });
    const result = closed(child);
    const payload = Buffer.alloc(131072, "x");
    child.stdin.write(payload);
    child.stdin.end();
    const exit = await result;
    check(exit.code === 0, `stdin bulk exit ${exit.code}`);
    check(received === payload.length, `stdin bulk length ${received}`);
}

// Large output exercises pipe backpressure without losing bytes.
{
    const child = spawn("/bin/sh", [
        "-c",
        "i=0; while [ $i -lt 4096 ]; do printf 0123456789abcdef; i=$((i+1)); done",
    ]);
    let length = 0;
    child.stdout.on("data", (chunk) => { length += chunk.length; });
    const result = await closed(child);
    check(result.code === 0, `large output exit ${result.code}`);
    check(length === 65536, `large output length ${length}`);
}

// A signal updates signalCode and kill() reports whether the syscall was sent.
{
    const child = spawn("/bin/sh", ["-c", "sleep 10"]);
    const result = closed(child);
    setTimeout(() => {
        check(child.kill() === true, "kill returned false");
    }, 20);
    const exit = await result;
    check(exit.code === null && exit.signal === "SIGTERM", `signal ${exit.signal}`);
    check(child.signalCode === "SIGTERM", `signalCode ${child.signalCode}`);
    check(child.kill() === false, "kill after exit must be false");
}

// Non-default signals map to their platform number and name.
{
    const child = spawn("/bin/sh", ["-c", "sleep 10"]);
    const result = closed(child);
    setTimeout(() => {
        check(child.kill("SIGKILL") === true, "SIGKILL returned false");
    }, 20);
    const exit = await result;
    check(exit.signal === "SIGKILL", `SIGKILL signal ${exit.signal}`);
}

// Numeric signals are accepted and normalized to the platform signal name.
{
    const child = spawn("/bin/sh", ["-c", "sleep 10"]);
    const result = closed(child);
    setTimeout(() => {
        check(child.kill(15) === true, "numeric SIGTERM returned false");
    }, 20);
    const exit = await result;
    check(exit.signal === "SIGTERM", `numeric signal ${exit.signal}`);
}

// Spawn failures are asynchronous error events, not synchronous throws.
{
    const child = spawn("/definitely/not/a/real/nanojs-program");
    check(child.pid === undefined, "failed spawn exposed a pid");
    const events = [];
    let error = null;
    child.on("error", (value) => { error = value; events.push("error"); });
    const result = await new Promise((resolve) => {
        child.on("close", (code, signal) => {
            events.push("close");
            resolve({ code, signal });
        });
    });
    check(error instanceof Error, "spawn error event missing");
    check(error.code === "ENOENT", `spawn error code ${error.code}`);
    check(events.join(",") === "error,close", `spawn failure order ${events.join(",")}`);
    check(result.code === null && result.signal === null, "failed close payload");
}

// execFile collects UTF-8 output and reports non-zero exits via the callback.
{
    const ok = await execFileAsync("/bin/sh", ["-c", "printf file-ok"]);
    check(ok.error === null && ok.stdout === "file-ok" && ok.stderr === "", "execFile output");

    const failed = await execFileAsync("/bin/sh", ["-c", "exit 7"]);
    check(failed.error instanceof Error, "execFile error missing");
    check(failed.error.code === 7, `execFile error code ${failed.error.code}`);

    const buffered = await execFileAsync("/bin/sh", ["-c", "printf bytes"], {
        encoding: "buffer",
    });
    check(Buffer.isBuffer(buffered.stdout) && buffered.stdout.toString() === "bytes", "execFile buffer encoding");

    const stderrResult = await execFileAsync("/bin/sh", ["-c", "printf problem >&2"]);
    check(stderrResult.error === null && stderrResult.stderr === "problem", "execFile stderr");
}

// execFile without a callback returns the same ChildProcess class.
{
    const child = execFile("/bin/sh", ["-c", "printf no-callback"]);
    check(child instanceof ChildProcess, "execFile without callback");
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    const result = await closed(child);
    check(result.code === 0 && stdout === "no-callback", `execFile manual ${stdout}`);
}

// execFile reports a spawn failure through its callback exactly once.
{
    const result = await execFileAsync("/definitely/not/a/real/nanojs-program");
    check(result.error instanceof Error, "execFile spawn error missing");
    check(result.error.code === "ENOENT", `execFile spawn code ${result.error.code}`);
    check(result.stdout === "" && result.stderr === "", "execFile spawn output");
}

// exec uses the platform shell and quotes nothing on its own.
{
    const result = await execAsync('printf "shell ok"');
    check(result.error === null && result.stdout === "shell ok", `exec output ${result.stdout}`);
}

// spawn with shell: true treats the command as shell source and quotes args.
{
    const child = spawn("printf '%s'", ["shell spawn"], { shell: true });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    const result = await closed(child);
    check(result.code === 0, `spawn shell exit ${result.code}`);
    check(stdout === "shell spawn", `spawn shell stdout ${JSON.stringify(stdout)}`);
}

// execFile with shell: true quotes every argument for the shell.
{
    const result = await execFileAsync("echo", ["a b", "c'd"], { shell: true });
    check(result.error === null, `shell execFile error ${result.error}`);
    check(result.stdout === "a b c'd\n", `shell execFile stdout ${JSON.stringify(result.stdout)}`);
}

// maxBuffer kills the child and reports the exact code.
{
    const result = await execFileAsync(
        "/bin/sh",
        ["-c", "printf 0123456789"],
        { maxBuffer: 4 },
    );
    check(result.error instanceof Error, "maxBuffer error missing");
    check(
        result.error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        `maxBuffer code ${result.error.code}`,
    );

    const stderrResult = await execFileAsync(
        "/bin/sh",
        ["-c", "printf 0123456789 >&2"],
        { maxBuffer: 4 },
    );
    check(
        stderrResult.error && stderrResult.error.message.includes("stderr"),
        `stderr maxBuffer message ${stderrResult.error && stderrResult.error.message}`,
    );
}

// Timeout kills the child and reports ETIMEDOUT.
{
    const result = await execFileAsync(
        "/bin/sh",
        ["-c", "sleep 5"],
        { timeout: 50 },
    );
    check(result.error instanceof Error, "timeout error missing");
    check(result.error.code === "ETIMEDOUT", `timeout code ${result.error.code}`);
    check(result.error.signal === "SIGTERM", `timeout signal ${result.error.signal}`);
}

// cwd and an explicit env replace the inherited environment.
{
    const child = spawn(
        "/bin/sh",
        ["-c", 'printf "%s:%s:%s" "$PWD" "$FOO" "${HOME-unset}"'],
        { cwd: "/tmp", env: { FOO: "bar" } },
    );
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    const result = await closed(child);
    check(result.code === 0, "cwd/env exit");
    check(stdout === "/tmp:bar:unset", `cwd/env ${JSON.stringify(stdout)}`);
}

// stdio: ignore removes the corresponding JS streams.
{
    const child = spawn("/bin/sh", ["-c", "printf hidden"], {
        stdio: ["ignore", "ignore", "ignore"],
    });
    check(child.stdin === null && child.stdout === null && child.stderr === null, "stdio streams");
    const result = await closed(child);
    check(result.code === 0, `stdio ignore exit ${result.code}`);
}

// Unknown signal names fail synchronously with ERR_UNKNOWN_SIGNAL.
{
    let code = null;
    try {
        spawn("/bin/sh", ["-c", "exit 0"]).kill("SIGNOTREAL");
    } catch (error) {
        code = error.code;
    }
    check(code === "ERR_UNKNOWN_SIGNAL", `unknown signal ${code}`);
}

process.stdout.write("node-child_process-ok\n");
