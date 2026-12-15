import assert from "node:assert/strict";
import { createRequire, isBuiltin } from "node:module";
import wasi, { WASI } from "node:wasi";
const require = createRequire(import.meta.url);
assert(isBuiltin("wasi") && isBuiltin("node:wasi"));
assert.equal(wasi, require("wasi"));
assert.equal(wasi, process.getBuiltinModule("node:wasi"));
assert.equal(WASI, wasi.WASI);
assert.throws(() => new WASI(), { code: "ERR_INVALID_ARG_TYPE" });
// (import "wasi_snapshot_preview1" "proc_exit" (func (param i32)))
// (memory (export "memory") 1) (func (export "_start") i32.const 42 call 0)
// prettier-ignore
const bytes = Uint8Array.of(
    0, 97, 115, 109, 1, 0, 0, 0, 1, 8, 2, 96, 1, 127, 0, 96,
    0, 0, 2, 36, 1, 22, ...Buffer.from("wasi_snapshot_preview1"), 9, ...Buffer.from("proc_exit"), 0, 0, 3, 2, 1, 1, 5,
    3, 1, 0, 1, 7, 19, 2, 6, ...Buffer.from("memory"), 2, 0, 6, ...Buffer.from("_start"), 0, 1, 10,
    8, 1, 6, 0, 65, 42, 16, 0, 11
);
const w = new WASI({ version: "preview1" });
const { instance } = await WebAssembly.instantiate(bytes, w.getImportObject());
assert.equal(w.start(instance), 42);
assert.throws(() => w.start(instance), { code: "ERR_WASI_ALREADY_STARTED" });
const bad = new WASI({ version: "preview1" });
bad.wasiImport.proc_exit = () => {
    throw Error("from import");
};
const other = new WebAssembly.Instance(new WebAssembly.Module(bytes), bad.getImportObject());
assert.throws(() => bad.start(other), /^Error: from import$/);

// Reactor with one exported page. Keep a live view across WASI calls.
const reactor = new WebAssembly.Module(
    Uint8Array.of(
        0,
        97,
        115,
        109,
        1,
        0,
        0,
        0,
        5,
        3,
        1,
        0,
        1,
        7,
        10,
        1,
        6,
        ...Buffer.from("memory"),
        2,
        0
    )
);
for (const version of ["preview1", "unstable"]) {
    const wasi = new WASI({ version, args: ["foo", "bar"], env: { KEY: "value" } });
    const guest = new WebAssembly.Instance(reactor);
    const view = new DataView(guest.exports.memory.buffer);
    wasi.initialize(guest);
    assert.equal(wasi.wasiImport.args_sizes_get(0, 4), 0);
    assert.equal(view.getUint32(0, true), 2);
    assert.equal(view.getUint32(4, true), 8);
    assert.equal(wasi.wasiImport.environ_sizes_get(8, 12), 0);
    assert.equal(view.getUint32(8, true), 1);
    assert.equal(view.getUint32(12, true), 10);
}
