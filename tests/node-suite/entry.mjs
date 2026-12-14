import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// Node's test/common enumerates structuredClone in its global leak allowlist.
// Provide a serializer-based clone only while loading that helper.
process.argv.splice(1, 1);
const file = process.argv[1];
if (!("structuredClone" in globalThis)) {
    const { serialize, deserialize } = require("node:v8");
    globalThis.structuredClone = (value) => deserialize(serialize(value));
    try {
        require(require("node:path").resolve(file, "../../common"));
    } finally {
        delete globalThis.structuredClone;
    }
}
if (file.endsWith(".mjs")) {
    await import(file);
} else {
    require("node:module").runMain(file);
}
