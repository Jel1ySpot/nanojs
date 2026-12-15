function check(ok) {
    if (!ok) throw Error("wasm assertion failed");
}
const W = WebAssembly;
// prettier-ignore
const bytes = Uint8Array.of(
    0, 97, 115, 109, 1, 0, 0, 0, 1, 7, 1, 96, 2, 127, 127, 1,
    127, 3, 2, 1, 0, 7, 7, 1, 3, 97, 100, 100, 0, 0, 10, 9,
    1, 7, 0, 32, 0, 32, 1, 106, 11
);
check(W.validate(bytes) && !W.validate(bytes.subarray(1)));
const module = await W.compile(bytes);
check(W.Module.exports(module)[0].name === "add");
const instance = await W.instantiate(module);
check(instance.exports.add(20, 22) === 42);
check((await W.instantiate(bytes)).instance.exports.add(3, 4) === 7);
const memory = new W.Memory({ initial: 1, maximum: 2 });
const original = memory.buffer;
new Uint8Array(original)[0] = 5;
check(memory.grow(1) === 1 && original.byteLength === 0 && new Uint8Array(memory.buffer)[0] === 5);
const global = new W.Global({ value: "i64", mutable: true }, 7n);
global.value++;
check(global.value === 8n);
// prettier-ignore
const imports = Uint8Array.of(
    0, 97, 115, 109, 1, 0, 0, 0, 1, 6, 1, 96, 1, 127, 1, 127,
    2, 8, 1, 1, 106, 2, 102, 110, 0, 0, 3, 2, 1, 0, 7, 5,
    1, 1, 102, 0, 1, 10, 8, 1, 6, 0, 32, 0, 16, 0, 11
);
const run = (fn) => new W.Instance(new W.Module(imports), { j: { fn } }).exports.f;
check(run((x) => x + 1)(41) === 42);
const sentinel = {};
try {
    run(() => {
        throw sentinel;
    })(1);
    throw Error();
} catch (e) {
    check(e === sentinel);
}
try {
    new W.Module(bytes.subarray(1));
    throw Error();
} catch (e) {
    check(e instanceof W.CompileError);
}
const table = new W.Table({ initial: 1, element: "anyfunc" });
table.set(0, instance.exports.add);
check(table.get(0) === instance.exports.add);
const asyncFn = run(new W.Suspending(async (x) => x + 1));
check((await W.promising(asyncFn)(41)) === 42);
// Import memory as j.m, re-export it and load its first i32.
// prettier-ignore
const load = Uint8Array.of(
    0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 2,
    8, 1, 1, 106, 1, 109, 2, 0, 1, 3, 2, 1, 0, 7, 9, 2,
    1, 109, 2, 0, 1, 102, 0, 0, 10, 9, 1, 7, 0, 65, 0, 40,
    2, 0, 11
);
const { exports } = new W.Instance(new W.Module(load), { j: { m: memory } });
check(exports.m === memory && exports.f() === 5);
new Uint8Array(memory.buffer)[0] = 9;
check(exports.f() === 9);
// prettier-ignore
const trap = Uint8Array.of(
    0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2,
    1, 0, 7, 5, 1, 1, 102, 0, 0, 10, 5, 1, 3, 0, 0, 11
);
try {
    new W.Instance(new W.Module(trap)).exports.f();
    throw Error();
} catch (e) {
    check(e instanceof W.RuntimeError);
}
// A re-exported import calls JS without a guest stack frame.
const direct = Uint8Array.of(...imports.subarray(0, 26), 7, 5, 1, 1, 102, 0, 0);
check(new W.Instance(new W.Module(direct), { j: { fn: (x) => x + 1 } }).exports.f(41) === 42);
const tagged = new W.Module(Uint8Array.of(...bytes, 0, 4, 1, 120, 42, 99));
check(new Uint8Array(W.Module.customSections(tagged, "x")[0])[0] === 42);
check(W.Module.imports(new W.Module(imports))[0].name === "fn");
try {
    run(42);
    throw Error();
} catch (e) {
    check(e instanceof W.LinkError);
}
if (typeof Response !== "undefined") {
    const response = new Response(bytes, { headers: { "Content-Type": "application/wasm" } });
    const streamed = await W.instantiateStreaming(Promise.resolve(response));
    check(streamed.instance.exports.add(40, 2) === 42);
}
