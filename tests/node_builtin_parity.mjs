// Run with Node 24 on Linux: node tests/node_builtin_parity.mjs ./target/release/nanojs
// The probe runs inside nanojs and reports only the active build's public names.
import { builtinModules, createRequire, isBuiltin } from "node:module";
const require = createRequire(import.meta.url);

async function inspect(name) {
    const id = name === "nanojs" ? "nanojs:std" : name.startsWith("node:") ? name : "node:" + name;
    const value = require(name);
    const ns = await import(id);
    if (
        !isBuiltin(name) ||
        !isBuiltin(id) ||
        ns !== (await import(name)) ||
        ns.default !== value ||
        require(id) !== value ||
        process.getBuiltinModule(id) !== value
    ) {
        throw new Error("Module identity mismatch for " + name);
    }
    const types = Object.create(null);
    for (const key of Object.keys(ns)) {
        if (key !== "default" && !Object.is(ns[key], value[key])) {
            throw new Error("Named binding mismatch for " + name + "." + key);
        }
        types[key] = typeof ns[key];
    }
    return {
        types,
        keys: Object.keys(value),
        shape: [
            Object.prototype.toString.call(value),
            Object.getPrototypeOf(value)?.constructor?.name,
            typeof value === "function" ? value.name : null,
            Object.prototype.toString.call(ns),
            Object.getPrototypeOf(ns) === null,
            Object.isExtensible(ns),
        ],
    };
}

if (process.versions.nanojs) {
    const result = Object.create(null);
    for (const name of builtinModules) result[name] = await inspect(name);
    process.stdout.write(JSON.stringify(result));
} else {
    const assert = require("node:assert/strict");
    const { execFileSync } = require("node:child_process");
    assert.equal(process.versions.node.split(".")[0], "24", "run with Node 24");
    const output = execFileSync(process.argv[2] || "./target/release/nanojs", [process.argv[1]]);
    const records = Object.entries(JSON.parse(output));
    assert(records.length > 0);
    let modules = 0;
    let count = 0;
    for (const [name, actual] of records) {
        if (name === "nanojs") {
            // Runtime extension. inspect() also checks both spellings and object identity.
            assert.deepEqual(actual.types, {
                compile: "function",
                compileFile: "function",
                default: "object",
                fs: "object",
                heap: "object",
                os: "object",
                process: "object",
            });
            continue;
        }
        assert(builtinModules.includes(name), "unexpected public spelling " + name);
        modules++;
        const expected = await inspect(name);
        assert.deepEqual(actual.shape, expected.shape, name);
        for (const key of expected.keys) assert(actual.keys.includes(key), name + "." + key);
        for (const [key, type] of Object.entries(expected.types)) {
            assert.equal(actual.types[key], type, name + "." + key);
            count++;
        }
    }
    console.log(
        "Node " +
            process.version +
            " matched " +
            modules +
            " built-ins, " +
            count +
            " exports checked (see README for allowed differences)."
    );
}
