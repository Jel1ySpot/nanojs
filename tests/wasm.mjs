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
const functions = { initial: 1, element: "anyfunc" };
check(new W.Table(functions).get(0) === null);
check(new W.Table(functions, null).get(0) === null);
check(new W.Table(functions, instance.exports.add).get(0) === instance.exports.add);
for (const invalid of [
    () => new W.Table(functions, undefined),
    () => new W.Table({ ...functions, initial: 0 }, undefined),
    () => table.set(0, undefined),
    () => table.grow(0, undefined),
]) {
    try {
        invalid();
        throw Error("expected anyfunc conversion to fail");
    } catch (e) {
        check(e instanceof TypeError);
    }
}
check(table.length === 1 && table.get(0) === instance.exports.add);
table.set(0);
check(table.get(0) === null && table.grow(1) === 1 && table.get(1) === null);
const externs = new W.Table({ initial: 1, element: "externref" }, undefined);
check(externs.get(0) === undefined);
externs.set(0, null);
externs.set(0, undefined);
check(
    externs.get(0) === undefined && externs.grow(1, undefined) === 1 && externs.get(1) === undefined
);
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

// The native compiler takes a snapshot and settles after the current job queue.
const input = bytes.slice();
let settled = false;
const pending = W.compile(input).then((m) => {
    settled = true;
    return m;
});
input.fill(0);
await Promise.resolve();
await Promise.resolve();
check(!settled);
check(new W.Instance(await pending).exports.add(20, 22) === 42);
try {
    await W.compile(input);
    throw Error();
} catch (e) {
    check(e instanceof W.CompileError);
}
check(
    (await Promise.all([W.compile(bytes), W.compile(bytes)])).every((m) => m instanceof W.Module)
);

// These tiny modules use only one-byte section sizes and indices.
const section = (id, ...data) => [id, data.length, ...data];
const binary = (...sections) => Uint8Array.of(...bytes.subarray(0, 8), ...sections.flat());
const functionSection = section(3, 1, 0);
const exportFunction = section(7, 1, 1, 102, 0, 0);
const body = (...ops) => section(10, 1, ops.length + 2, 0, ...ops, 11);
const returnsInt = section(1, 1, 96, 0, 1, 127);
const exportBoth = section(7, 2, 1, 109, 2, 0, 1, 102, 0, 0);
const invoke = (...sections) => new W.Instance(new W.Module(binary(...sections))).exports;
// Wide signatures and multiple return values take the general path.
const wide = invoke(
    section(1, 1, 96, 5, 127, 127, 127, 127, 127, 2, 127, 127),
    functionSection,
    exportFunction,
    body(32, 0, 32, 4)
);
check(wide.f(1, 2, 3, 4, 5).join() === "1,5");
check(wide.f(7).join() === "7,0");

// i64 address, memory.grow and a live typed view created before linking.
const mem64 = new W.Memory({ address: "i64", initial: 1n, maximum: 3n });
const before = mem64.buffer;
const view = new Int32Array(before);
view[0] = 42;
const load64 = load.slice();
load64[23] = 4;
load64[45] = 66;
const linked = new W.Instance(new W.Module(load64), { j: { m: mem64 } }).exports;
check(linked.m === mem64 && mem64.buffer === before && linked.f() === 42);
view[0] = 19;
check(linked.f() === 19);
try {
    before.transfer();
    throw Error();
} catch (e) {
    check(e instanceof TypeError);
}
try {
    mem64.grow(1);
    throw Error();
} catch (e) {
    check(e instanceof TypeError);
}
check(mem64.grow(1n) === 1n && view.length === 0 && linked.f() === 19);
const stable = mem64.buffer;
try {
    mem64.grow(2n);
    throw Error();
} catch (e) {
    check(e instanceof RangeError);
}
check(mem64.buffer === stable && stable.byteLength === 131072);
check(mem64.grow(0n) === 2n && stable.byteLength === 0);
const table64 = new W.Table({ element: "anyfunc", address: "i64", initial: 1n });
table64.set(0n, instance.exports.add);
check(table64.get(0n)(19, 23) === 42 && table64.grow(1n) === 1n && table64.length === 2n);

const guest = invoke(
    section(1, 1, 96, 0, 1, 126),
    functionSection,
    section(5, 1, 4, 1),
    exportBoth,
    body(66, 0, 65, 42, 54, 2, 0, 66, 1, 64, 0)
);
const oldView = new Uint8Array(guest.m.buffer);
check(guest.f() === 1n && oldView.length === 0 && new Uint8Array(guest.m.buffer)[0] === 42);
check(guest.m.grow(1n) === 2n);
const growingTrap = invoke(
    returnsInt,
    functionSection,
    section(5, 1, 0, 1),
    exportBoth,
    body(65, 1, 64, 0, 0)
);
const oldTrap = growingTrap.m.buffer;
try {
    growingTrap.f();
    throw Error();
} catch (e) {
    check(e instanceof W.RuntimeError);
}
check(oldTrap.byteLength === 0 && growingTrap.m.buffer.byteLength === 131072);

// A grow just before an import must invalidate cached pointers before JS runs.
// The callback can reenter the store and modify the new memory.
const reenter = binary(
    section(1, 2, 96, 0, 0, 96, 0, 1, 127),
    section(2, 1, 1, 106, 1, 102, 0, 0),
    section(3, 1, 1),
    section(5, 1, 0, 1),
    section(7, 2, 1, 109, 2, 0, 1, 102, 0, 1),
    body(65, 1, 64, 0, 26, 16, 0, 65, 0, 40, 2, 0)
);
const local = new W.Instance(new W.Module(reenter), {
    j: {
        f() {
            check(previous.byteLength === 0);
            new Int32Array(local.m.buffer)[0] = 42;
        },
    },
}).exports;
const previous = local.m.buffer;
check(local.f() === 42);

// A synchronous start import sees the new allocation before link returns.
const start = binary(
    section(1, 1, 96, 0, 0),
    section(2, 2, 1, 106, 1, 102, 0, 0, 1, 106, 1, 109, 2, 0, 1),
    functionSection,
    section(8, 1),
    body(65, 1, 64, 0, 26, 16, 0)
);
const imported = new W.Memory({ initial: 1 });
const initialBuffer = imported.buffer;
new W.Instance(new W.Module(start), {
    j: {
        m: imported,
        f() {
            check(initialBuffer.byteLength === 0 && imported.buffer.byteLength === 131072);
            new Uint8Array(imported.buffer)[0] = 42;
        },
    },
});
check(new Uint8Array(imported.buffer)[0] === 42);

// i32x4.splat, i32x4.extract_lane 0.
const vector = binary(
    returnsInt,
    functionSection,
    exportFunction,
    body(65, 42, 253, 17, 253, 27, 0)
);
const { features } = await import("nanojs:runtime-info");
check(W.validate(vector) === features().includes("wasm-simd"));
if (W.validate(vector)) {
    check((await W.instantiate(vector)).instance.exports.f() === 42);
    const raw = invoke(
        section(1, 1, 96, 0, 1, 123),
        functionSection,
        exportFunction,
        body(65, 42, 253, 17)
    );
    try {
        raw.f();
        throw Error();
    } catch (e) {
        check(e instanceof TypeError);
    }
} else {
    try {
        await W.compile(vector);
        throw Error();
    } catch (e) {
        check(e instanceof W.CompileError);
    }
}

if (typeof Response !== "undefined") {
    const responseFor = (stream) =>
        new Response(stream, { headers: { "Content-Type": "application/wasm" } });
    for (const data of [new Uint8Array(), bytes.subarray(0, bytes.length - 1)]) {
        try {
            await W.compileStreaming(responseFor(data));
            throw Error();
        } catch (e) {
            check(e instanceof W.CompileError);
        }
    }
    let i = 0;
    const split = responseFor(
        new ReadableStream({
            pull(c) {
                if (i === bytes.length) c.close();
                else c.enqueue(bytes.slice(i, ++i));
            },
        })
    );
    split.arrayBuffer = () => {
        throw Error("buffered response");
    };
    check(new W.Instance(await W.compileStreaming(split)).exports.add(1, 2) === 3);
    check(split.bodyUsed && !split.body.locked);
    let cancelled = false;
    const invalid = responseFor(
        new ReadableStream({
            start(c) {
                c.enqueue(new Uint8Array(8));
            },
            cancel() {
                cancelled = true;
            },
        })
    );
    try {
        await W.compileStreaming(invalid);
        throw Error();
    } catch (e) {
        check(e instanceof W.CompileError);
    }
    check(cancelled && !invalid.body.locked);
    const failure = Error("stream failed");
    const failed = responseFor(
        new ReadableStream({
            pull(c) {
                c.error(failure);
            },
        })
    );
    try {
        await W.compileStreaming(failed);
        throw Error();
    } catch (e) {
        check(e === failure);
    }
}
