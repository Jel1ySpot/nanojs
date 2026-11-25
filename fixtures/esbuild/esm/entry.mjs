import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Buffer } from "node:buffer";
import module from "node:module";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { text as consumeText } from "node:stream/consumers";
import { inspect } from "node:util";
import { isDate, isPromise } from "node:util/types";
import https from "node:https";
import { value, extra } from "./dep.mjs";

if (typeof https.get !== "function" || !module.isBuiltin("https")) {
    throw new Error("https builtin");
}

const require = module.createRequire(import.meta.url);
const fs = require("node:fs");
const file = process.argv[2];
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const url = new URL("https://example.com/a path?x=1");
url.searchParams.set("y", "2");

await new Promise((resolve) => setTimeout(resolve, 1));
await writeFile(file, Buffer.from(encoder.encode(value + ":" + extra + ":" + url.searchParams.toString())));
const text = await readFile(file, "utf8");
if (decoder.decode(encoder.encode(text)) !== text) throw new Error("codec mismatch");
if (!fs.existsSync(file)) throw new Error("createRequire builtin");
const digest = createHash("sha256").update("bundle").digest("hex");
if (digest !== "1e6ed65d77d6364eeaed5a745ba5c4985ae2b700dd85d7cf7f027bdf294a33fc") {
    throw new Error("crypto digest: " + digest);
}
const chunks = [];
const streamed = await new Promise((resolve, reject) => {
    const stream = Readable.from(["ab", "cd"]);
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk).toString("utf8")));
    stream.on("end", () => resolve(chunks.join("")));
    stream.on("error", reject);
});
if (streamed !== "abcd") throw new Error("stream chunks");
const consumed = await consumeText(Readable.from(["ab", "cd"]));
if (consumed !== "abcd") throw new Error("stream consumers: " + consumed);
if (!isDate(new Date()) || isDate("not-a-date")) throw new Error("util/types isDate");
if (!isPromise(Promise.resolve()) || isPromise({})) throw new Error("util/types isPromise");
const rendered = inspect({ bundle: value, count: 2 });
if (rendered !== "{ bundle: 'bundle', count: 2 }" && rendered !== "{ bundle: \"bundle\", count: 2 }") {
    throw new Error("util inspect: " + rendered);
}
console.log("esm", text, path.basename(file));
