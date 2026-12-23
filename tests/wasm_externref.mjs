// Keep these modules small enough for single-byte unsigned LEBs.
const W = WebAssembly;
const ref = 0x6f;
const section = (id, ...data) => [id, data.length, ...data];
const binary = (...parts) => Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, ...parts.flat());
const body = (...ops) => section(10, 1, ops.length + 2, 0, ...ops, 11);
const func = section(3, 1, 0);
const exportF = section(7, 1, 1, 102, 0, 0);
const identity = section(1, 1, 96, 1, ref, 1, ref);
function link(bytes, j) {
    return new W.Instance(new W.Module(bytes), { j }).exports;
}
function same(actual, expected) {
    if (!Object.is(actual, expected)) throw Error("externref mismatch");
}
function throws(Type, fn) {
    try {
        fn();
    } catch (e) {
        if (e instanceof Type) return;
        throw e;
    }
    throw Error("missing " + Type.name);
}

const pass = binary(identity, func, exportF, body(32, 0));
const { f } = link(pass);
// The explicit (ref null extern) encoding denotes the same type as externref.
const explicit = link(
    binary(section(1, 1, 96, 1, 99, ref, 1, 99, ref), func, exportF, body(32, 0))
).f;
same(explicit(f), f);
const isNull = link(binary(section(1, 1, 96, 1, ref, 1, 127), func, exportF, body(32, 0, 209))).f;
same(f(), undefined);
same(isNull(), 0);
same(link(binary(section(1, 1, 96, 0, 1, ref), func, exportF, body(208, ref))).f(), null);

const obj = {
    get callback() {
        throw Error("observed opaque value");
    },
};
const { proxy, revoke } = Proxy.revocable({}, {});
revoke();
const values = [
    obj,
    undefined,
    null,
    false,
    true,
    -0,
    NaN,
    Infinity,
    3.5,
    2n ** 100n,
    "text",
    Symbol(),
    () => 1,
    f,
    [obj],
    Promise.resolve(),
    proxy,
];
const desc = { element: "externref", initial: 1, maximum: 5 };
const table = new W.Table(desc);
const global = new W.Global({ value: "externref", mutable: true });
same(table.get(0), undefined);
same(global.value, undefined);
throws(TypeError, () => {
    new W.Global({ value: "externref" }).value = null;
});
const callback = section(2, 1, 1, 106, 1, 99, 0, 0);
const invoke = binary(
    identity,
    callback,
    func,
    section(7, 2, 1, 102, 0, 1, 1, 99, 0, 0),
    body(32, 0, 16, 0)
);
const calls = link(invoke, { c: (x) => x });
function roundtrip() {
    for (const value of values) {
        same(f(value), value);
        same(isNull(value), +(value === null));
        same(calls.f(value), value);
        same(calls.c(value), value);
        global.value = value;
        same(global.valueOf(), value);
        table.set(0, value);
        same(table.get(0), value);
    }
}
roundtrip();
table.set(0);
same(table.get(0), undefined);
same(table.grow(1, obj), 1);
same(table.grow(1), 2);
same(table.get(1), obj);
same(table.get(2), undefined);
global.value = obj;

// Import a mutable global and a table, exchange their values in Wasm, then re-export both.
const exchange = binary(
    section(1, 1, 96, 0, 1, ref),
    section(2, 2, 1, 106, 1, 116, 1, ref, 1, 1, 5, 1, 106, 1, 103, 3, ref, 1),
    func,
    section(7, 3, 1, 116, 1, 0, 1, 103, 3, 0, 1, 102, 0, 0),
    body(65, 0, 37, 0, 65, 0, 35, 0, 38, 0, 36, 0, 35, 0)
);
const e = link(exchange, { t: table, g: global });
same(e.g, global);
same(e.t, table);
same(e.f(), undefined);
same(global.value, undefined);
same(table.get(0), obj);
same(table.get(1), obj);
roundtrip();
same(table.grow(1, null), 3);
same(table.get(3), null);
same(table.grow(1), 4);
same(table.get(4), undefined);
throws(RangeError, () => table.grow(1, obj));
throws(RangeError, () => table.set(5, obj));
throws(RangeError, () => table.get(5));
throws(W.LinkError, () => link(exchange, { t: table, g: obj }));
throws(W.LinkError, () =>
    link(exchange, { t: new W.Table({ ...desc, element: "anyfunc" }), g: global })
);

// Immutable imports may be arbitrary JS values, including other WebAssembly objects.
const imported = binary(section(2, 1, 1, 106, 1, 103, 3, ref, 0), section(7, 1, 1, 103, 3, 0));
for (const g of [...values, table, new W.Memory({ initial: 0 })])
    same(link(imported, { g }).g.value, g);
const immutable = new W.Global({ value: "externref" }, obj);
same(link(imported, { g: immutable }).g, immutable);
throws(W.LinkError, () => link(imported, { g: global }));
throws(W.LinkError, () => link(imported, { g: new W.Global({ value: "i32" }) }));

// Import resolution is positional even when two imports have the same name.
const duplicate = binary(
    section(2, 2, 1, 106, 1, 103, 3, ref, 0, 1, 106, 1, 103, 3, ref, 0),
    section(7, 3, 1, 97, 3, 0, 1, 98, 3, 1, 1, 99, 3, 1)
);
let reads = 0;
const second = new W.Global({ value: "externref" }, table);
const aliases = link(duplicate, {
    get g() {
        return reads++ ? second : obj;
    },
});
same(aliases.a.value, obj);
same(aliases.b.value, table);
same(aliases.b, second);
same(aliases.b, aliases.c);

// Module-defined globals, locals and tables default to Wasm null.
const defined = binary(
    identity,
    func,
    section(4, 1, ref, 0, 1),
    section(6, 1, ref, 1, 208, ref, 11),
    section(7, 3, 1, 116, 1, 0, 1, 103, 3, 0, 1, 102, 0, 0),
    body(35, 0, 32, 0, 36, 0)
);
const d = (await W.instantiate(defined)).instance.exports;
same(d.g.value, null);
same(d.t.get(0), null);
same(d.f(obj), null);
same(d.g.value, obj);
d.g.value = undefined;
same(d.f(null), undefined);
d.t.set(0, obj);
same(d.t.get(0), obj);
same(d.t.grow(1, obj), 1);
same(d.t.get(1), obj);
same(
    link(
        binary(section(1, 1, 96, 0, 1, ref), func, exportF, section(10, 1, 6, 1, 1, ref, 32, 0, 11))
    ).f(),
    null
);

// The old value only survives in an unexported global or table between calls.
for (const [storage, ops] of [
    [section(6, 1, ref, 1, 208, ref, 11), [35, 0, 32, 0, 36, 0]],
    [section(4, 1, ref, 0, 1), [65, 0, 37, 0, 65, 0, 32, 0, 38, 0]],
]) {
    const swap = link(binary(identity, func, storage, exportF, body(...ops))).f;
    same(swap(obj), null);
    let previous = obj;
    for (let i = 0; i < 256; ++i) {
        const next = { i };
        same(swap(next), previous);
        previous = next;
    }
    same(swap(null), previous);
}

// A start import can inspect and change the same resources as the guest.
const start = binary(
    section(1, 2, 96, 1, ref, 1, ref, 96, 0, 0),
    section(2, 2, 1, 106, 1, 99, 0, 0, 1, 106, 1, 103, 3, ref, 1),
    section(3, 1, 1),
    section(8, 1),
    body(35, 0, 16, 0, 36, 0)
);
global.value = obj;
link(start, {
    g: global,
    c(x) {
        same(x, obj);
        same(global.value, x);
        global.value = null;
        return table;
    },
});
same(global.value, table);
same(W.Module.exports(new W.Module(start)).length, 0);

// A guest reference stays live across callbacks, reentry and suspension.
const pair = binary(
    section(1, 2, 96, 1, ref, 1, ref, 96, 1, ref, 2, ref, ref),
    callback,
    section(3, 1, 1),
    section(7, 1, 1, 102, 0, 1),
    body(32, 0, 32, 0, 16, 0)
);
const inner = link(pair, { c: () => table }).f;
const [a, b] = inner(obj);
same(a, obj);
same(b, table);
if (W.Suspending) {
    let outer;
    outer = link(pair, {
        c: new W.Suspending(async (x) => {
            await Promise.resolve();
            if (x === obj) await W.promising(outer)(null);
            return table;
        }),
    }).f;
    const result = await W.promising(outer)(obj);
    same(result[0], obj);
    same(result[1], table);
}
const multi = binary(
    section(1, 1, 96, 2, ref, 127, 2, 127, ref),
    callback,
    func,
    section(7, 1, 1, 102, 0, 1),
    body(32, 0, 32, 1, 16, 0)
);
const [n, v] = link(multi, { c: (x, i) => [i, x] }).f(obj, 7);
same(n, 7);
same(v, obj);

// Bulk instructions use the same references as the JS table API.
const bulk = link(
    binary(
        section(1, 1, 96, 1, ref, 1, 127),
        func,
        section(4, 1, ref, 1, 2, 4),
        section(7, 2, 1, 116, 1, 0, 1, 102, 0, 0),
        // prettier-ignore
        body(
            32,0,65,2,252,15,0, // table.grow
            65,0,32,0,65,1,252,17,0, // table.fill
            65,1,65,0,65,1,252,14,0,0 // table.copy
        )
    )
);
same(bulk.f(obj), 2);
for (let i = 0; i < 4; i++) same(bulk.t.get(i), obj);
same(bulk.f(undefined), -1);
same(bulk.t.get(1), undefined);
same(bulk.t.get(3), obj);

// A passive externref element segment reads an immutable imported global.
const segment = binary(
    section(1, 1, 96, 0, 0),
    section(2, 1, 1, 106, 1, 103, 3, ref, 0),
    func,
    section(4, 1, ref, 0, 2),
    section(7, 2, 1, 116, 1, 0, 1, 102, 0, 0),
    section(9, 1, 5, ref, 2, 35, 0, 11, 208, ref, 11),
    body(65, 0, 65, 0, 65, 2, 252, 12, 0, 0, 252, 13, 0)
);
const init = link(segment, { g: obj });
init.f();
same(init.t.get(0), obj);
same(init.t.get(1), null);
throws(W.RuntimeError, init.f);

// An active segment is applied during instantiation. Its bounds failure is a trap.
const active = (offset) =>
    binary(
        section(2, 1, 1, 106, 1, 103, 3, ref, 0),
        section(4, 1, ref, 0, 1),
        section(7, 1, 1, 116, 1, 0),
        section(9, 1, 6, 0, 65, offset, 11, ref, 1, 35, 0, 11)
    );
same(link(active(0), { g: obj }).t.get(0), obj);
throws(W.RuntimeError, () => link(active(1), { g: obj }));

// A data segment traps during instantiation, after import type checking.
const dataSegment = (pages) => binary(section(5, 1, 0, pages), section(11, 1, 0, 65, 0, 11, 1, 42));
link(dataSegment(1));
const overflow = dataSegment(0);
same(W.validate(overflow), true);
throws(W.RuntimeError, () => link(overflow));
try {
    await W.instantiate(overflow);
    throw Error("expected a data segment trap");
} catch (e) {
    if (!(e instanceof W.RuntimeError)) throw e;
}
const importedMemory = binary(
    section(2, 1, 1, 106, 1, 109, 2, 0, 1),
    section(11, 1, 0, 65, 0xff, 0xff, 3, 11, 2, 1, 2)
);
throws(W.LinkError, () => link(importedMemory, { m: new W.Memory({ initial: 0 }) }));
throws(W.RuntimeError, () => link(importedMemory, { m: new W.Memory({ initial: 1 }) }));

// Reading a host-initialized table64 from Wasm requires a BigInt index.
const wide = new W.Table(
    { element: "externref", address: "i64", initial: 2n, maximum: 1n << 48n },
    obj
);
const read64 = link(
    binary(
        section(1, 1, 96, 1, 126, 1, ref),
        section(2, 1, 1, 106, 1, 116, 1, ref, 4, 1),
        func,
        exportF,
        body(32, 0, 37, 0)
    ),
    { t: wide }
).f;
same(wide.length, 2n);
same(read64(1n), obj);
same(wide.grow(1n, table), 2n);
same(read64(2n), table);
wide.set(0n);
same(read64(0n), undefined);
throws(TypeError, () => wide.get(0));
throws(RangeError, () => wide.get(3n));
throws(W.RuntimeError, () => read64(3n));

// Mutation is visible even when a later guest instruction traps.
const trapped = link(
    binary(
        section(1, 1, 96, 1, ref, 0),
        func,
        section(4, 1, ref, 0, 1),
        section(7, 2, 1, 116, 1, 0, 1, 102, 0, 0),
        body(65, 0, 32, 0, 38, 0, 0)
    )
);
throws(W.RuntimeError, () => trapped.f(obj));
same(trapped.t.get(0), obj);
throws(TypeError, () => W.Table.prototype.set.call(global, 0, obj));
throws(TypeError, () => W.Global.prototype.valueOf.call(table));
throws(TypeError, () => link(multi, { c: () => ({ length: 2 }) }).f(obj, 7));
const fail = {};
try {
    link(invoke, {
        c() {
            throw fail;
        },
    }).f(obj);
    throw Error("import did not throw");
} catch (e) {
    same(e, fail);
}
if (typeof Response !== "undefined") {
    const response = new Response(defined, { headers: { "Content-Type": "application/wasm" } });
    const streamed = (await W.instantiateStreaming(response)).instance.exports;
    same(streamed.f(obj), null);
    same(streamed.g.value, obj);
}
