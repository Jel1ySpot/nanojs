// Exercise the actual constructors without relying on the WinterTC globals.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { URL, pathToFileURL, fileURLToPath } from "node:url";
import fs from "node:fs";
import { TextEncoder, TextDecoder, transferableAbortController, aborted } from "node:util";
import { TextEncoderStream, WritableStream } from "node:stream/web";
import { Readable } from "node:stream";

const require = createRequire(new URL(import.meta.url));
const file = pathToFileURL(fileURLToPath(import.meta.url));
assert.strictEqual(require("node:fs"), fs);
assert.ok(fs.readFileSync(file, "utf8").includes("node-private-web"));
const fd = fs.openSync(file, "r");
fs.closeSync(fd);
const controller = transferableAbortController();
const done = aborted(controller.signal, {});
controller.abort();
await done;
assert.strictEqual(controller.signal.reason.name, "AbortError");
const encoder = new TextEncoderStream();
const writer = encoder.writable.getWriter();
const read = encoder.readable.getReader().read();
await writer.write("日本語");
assert.strictEqual(new TextDecoder().decode((await read).value), "日本語");
await writer.close();
const sink = new WritableStream({
    start(c) { assert.ok(c.signal && typeof c.signal.addEventListener === "function"); },
});
await sink.abort();
const values = await Readable.from([1]).map((n, { signal }) => {
    assert.strictEqual(signal.aborted, false);
    return n;
}).toArray();
assert.deepStrictEqual(values, [1]);

if (process.argv[2] === "private") {
    for (const name of ["TextEncoder", "TextDecoder", "URL", "URLSearchParams", "Event",
        "EventTarget", "AbortController", "AbortSignal", "ReadableStream", "WritableStream",
        "TransformStream", "Blob", "File", "fetch", "console"]) {
        assert.strictEqual(typeof globalThis[name], "undefined", name);
    }
} else {
    assert.strictEqual(TextEncoder, globalThis.TextEncoder);
    assert.strictEqual(TextDecoder, globalThis.TextDecoder);
    assert.strictEqual(URL, globalThis.URL);
    assert.ok(controller instanceof globalThis.AbortController);
}
process.stdout.write("node-private-web ok\n");
