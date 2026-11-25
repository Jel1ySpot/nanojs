// Real inotify-backed fs.watch / fs.promises.watch checks.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function check(value, message) {
    if (!value) throw new Error(message);
}

function log(message) {
    process.stdout.write(message + "\n");
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, label, timeout = 2000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await delay(10);
    }
    throw new Error("timed out waiting for " + label);
}

function closeWatcher(watcher) {
    return new Promise((resolve) => {
        watcher.once("close", resolve);
        watcher.close();
    });
}

const base = path.join(
    os.tmpdir(),
    "nanojs-fs-watch-" + process.pid + "-" + Math.floor(Math.random() * 1_000_000),
);
fs.mkdirSync(base, { recursive: true });

// Missing paths fail synchronously like Node.
let missing = null;
try {
    fs.watch(path.join(base, "missing.txt"));
} catch (error) {
    missing = error;
}
check(missing !== null, "fs.watch must throw for a missing path");
check(missing.code === "ENOENT", "missing path code: " + missing.code);
check(missing.syscall === "watch", "missing path syscall: " + missing.syscall);

// Directory watch: listener receives eventType/filename, close stops delivery.
{
    const events = [];
    const watcher = fs.watch(base, (eventType, filename) => {
        events.push([eventType, String(filename), typeof filename]);
    });
    const extra = [];
    watcher.on("change", (eventType, filename) => {
        extra.push([eventType, String(filename)]);
    });
    check(watcher.hasRef() === true, "watcher defaults to referenced");
    check(watcher.unref() === watcher, "unref returns watcher");
    check(watcher.hasRef() === false, "unref clears watcher reference");
    check(watcher.ref() === watcher, "ref returns watcher");
    check(watcher.hasRef() === true, "ref restores watcher reference");

    await delay(40);
    fs.writeFileSync(path.join(base, "a.txt"), "hello");
    await waitFor(
        () => events.some((event) => event[0] === "change" && event[1] === "a.txt"),
        "change a.txt",
    );
    fs.appendFileSync(path.join(base, "a.txt"), " world");
    await waitFor(
        () => events.filter((event) => event[0] === "change" && event[1] === "a.txt").length >= 2,
        "second change a.txt",
    );
    fs.renameSync(path.join(base, "a.txt"), path.join(base, "b.txt"));
    await waitFor(
        () => events.some((event) => event[0] === "rename" && event[1] === "b.txt"),
        "rename b.txt",
    );
    fs.unlinkSync(path.join(base, "b.txt"));
    await waitFor(
        () => events.some((event) => event[0] === "rename" && event[1] === "b.txt"),
        "unlink b.txt",
    );
    check(extra.length > 0, "shared 'change' event did not receive events");
    check(
        extra.some((event) => event[0] === "rename"),
        "shared 'change' event did not forward rename eventType",
    );
    check(
        events.every((event) => typeof event[1] === "string"),
        "utf8 encoding did not produce string filenames",
    );

    await closeWatcher(watcher);
    const before = events.length;
    fs.writeFileSync(path.join(base, "after-close.txt"), "x");
    await delay(120);
    check(events.length === before, "events delivered after watcher.close()");
}

// Buffer filenames.
{
    const events = [];
    const watcher = fs.watch(base, { encoding: "buffer" }, (eventType, filename) => {
        events.push([eventType, filename]);
    });
    await delay(40);
    fs.writeFileSync(path.join(base, "buffer.txt"), "x");
    await waitFor(
        () => events.some((event) => event[1] && Buffer.isBuffer(event[1]) && event[1].toString() === "buffer.txt"),
        "buffer filename",
    );
    check(Buffer.isBuffer(events[0][1]), "encoding: 'buffer' did not produce a Buffer");
    await closeWatcher(watcher);
}

// Single-file watch.
{
    const file = path.join(base, "watched.txt");
    fs.writeFileSync(file, "one");
    const events = [];
    const watcher = fs.watch(file, (eventType, filename) => {
        events.push([eventType, String(filename)]);
    });
    await delay(40);
    fs.writeFileSync(file, "two");
    await waitFor(
        () => events.some((event) => event[0] === "change" && event[1] === "watched.txt"),
        "file change",
    );
    fs.renameSync(file, path.join(base, "watched-moved.txt"));
    await waitFor(
        () => events.some((event) => event[0] === "rename" && event[1] === "watched.txt"),
        "file rename",
    );
    await closeWatcher(watcher);
}

// Recursive watching adds subdirectories discovered at runtime.
{
    const recursiveBase = path.join(base, "recursive");
    fs.mkdirSync(recursiveBase, { recursive: true });
    const events = [];
    const watcher = fs.watch(recursiveBase, { recursive: true }, (eventType, filename) => {
        events.push([eventType, String(filename)]);
    });
    await delay(40);
    fs.mkdirSync(path.join(recursiveBase, "sub"));
    await waitFor(
        () => events.some((event) => event[0] === "rename" && event[1] === "sub"),
        "recursive sub directory",
    );
    await delay(40);
    fs.writeFileSync(path.join(recursiveBase, "sub", "deep.txt"), "deep");
    await waitFor(
        () => events.some((event) => event[1] === "sub/deep.txt"),
        "recursive nested file",
    );
    fs.mkdirSync(path.join(recursiveBase, "sub", "deeper"));
    await delay(40);
    fs.writeFileSync(path.join(recursiveBase, "sub", "deeper", "z.txt"), "z");
    await waitFor(
        () => events.some((event) => event[1] === "sub/deeper/z.txt"),
        "recursive deeper file",
    );
    await closeWatcher(watcher);
}

// fs.promises.watch async iterator and cleanup on break.
{
    const events = [];
    const iterator = fs.promises.watch(base, { encoding: "utf8" });
    const consumer = (async () => {
        for await (const event of iterator) {
            events.push([event.eventType, String(event.filename)]);
            break;
        }
    })();
    await delay(40);
    fs.writeFileSync(path.join(base, "promise.txt"), "x");
    await Promise.race([consumer, delay(2000)]);
    check(events.length === 1, "promises.watch delivered " + events.length + " events");
    const afterBreak = events.length;
    fs.writeFileSync(path.join(base, "after-break.txt"), "x");
    await delay(120);
    check(events.length === afterBreak, "promises.watch kept delivering after break");
}

// AbortSignal support is only available in WinterTC builds.
if (typeof AbortController === "function") {
    {
        const controller = new AbortController();
        let closed = false;
        const watcher = fs.watch(base, { signal: controller.signal }, () => {});
        watcher.on("close", () => {
            closed = true;
        });
        await delay(30);
        controller.abort();
        await delay(60);
        check(closed === true, "fs.watch signal abort did not emit close");
    }

    {
        const controller = new AbortController();
        const iterator = fs.promises.watch(base, { signal: controller.signal });
        let abortError = null;
        const consumer = (async () => {
            try {
                for await (const _event of iterator) {
                    throw new Error("unexpected event after abort setup");
                }
            } catch (error) {
                abortError = error;
            }
        })();
        await delay(30);
        controller.abort();
        await Promise.race([consumer, delay(1000)]);
        check(abortError !== null, "promises.watch abort did not reject");
        check(abortError.name === "AbortError", "abort error name: " + abortError.name);
        check(abortError.code === "ABORT_ERR", "abort error code: " + abortError.code);
    }
}

// An unref'd watcher must not keep the process alive by itself.
fs.rmSync(base, { recursive: true, force: true });
const finalWatcher = fs.watch(os.tmpdir(), { persistent: false }, () => {});
check(finalWatcher.hasRef() === false, "persistent:false watcher is referenced");
log("node-fs-watch OK");
