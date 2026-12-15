// The native store owns Wasm values. JS owns wrappers and callbacks so cycles
// through imports, instances and exported functions remain visible to the GC.
import { modules } from "./wasm_modules.js";
let native;
const instances = new WeakMap();
export let resources = new WeakMap();
export function isMemory(value) {
    return resources.get(value)?.kind === "memory";
}
const functions = new WeakMap();
const suspending = new WeakMap();

class CompileError extends Error {}
class LinkError extends Error {}
class RuntimeError extends Error {}
class SuspendError extends Error {}
for (const ctor of [CompileError, LinkError, RuntimeError, SuspendError]) {
    Object.defineProperty(ctor.prototype, "name", {
        value: ctor.name,
        writable: true,
        configurable: true,
    });
}
function bytes(source) {
    if (ArrayBuffer.isView(source))
        return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    if (
        source instanceof ArrayBuffer ||
        Object.prototype.toString.call(source) === "[object ArrayBuffer]"
    )
        return new Uint8Array(source);
    throw new TypeError("Expected a WebAssembly buffer source");
}
function requireEntry(map, key) {
    if (!map.has(key)) throw new TypeError("Incompatible WebAssembly object");
    return map.get(key);
}
class Module {
    constructor(source) {
        const data = bytes(source).slice();
        try {
            const info = native.compile(data);
            modules.set(this, { ...info, data });
        } catch (e) {
            throw new CompileError(e.message);
        }
    }
    static imports(module) {
        return requireEntry(modules, module).imports.map(({ module, name, kind }) => ({
            module,
            name,
            kind,
        }));
    }
    static exports(module) {
        return requireEntry(modules, module).exports.map(({ name, kind }) => ({ name, kind }));
    }
    static customSections(module, name) {
        return native.sections(requireEntry(modules, module).module, String(name));
    }
}

function uint(value) {
    const n = Math.trunc(+value);
    if (!Number.isFinite(n) || n < 0 || n > 0xffffffff)
        throw new TypeError("Invalid WebAssembly index");
    return n;
}
function limits(desc, max) {
    const initial = uint(desc.initial ?? desc.minimum);
    const maximum = desc.maximum === undefined ? undefined : uint(desc.maximum);
    if (initial > max || maximum > max || maximum < initial)
        throw new RangeError("Invalid WebAssembly limits");
    if (desc.address === "i64" || desc.shared)
        throw new TypeError("Shared and 64-bit memories are unsupported");
    return { initial, maximum };
}
function group() {
    return { machine: native.create(), callbacks: [], memories: [], functions: new Map() };
}
// Materialize standalone resources when first linked. This lets independent
// Memory, Global and Table constructors participate in a single store.
function bind(state, g) {
    if (state.g) {
        if (state.g !== g)
            throw new LinkError("Cannot combine resources from independent Wasm stores");
        return state.id;
    }
    const id = g.machine.resource(state);
    state.id = id;
    state.g = g;
    if (state.kind === "memory") g.memories.push(state);
    return id;
}
function flush(g) {
    for (const m of g.memories) if (m.buffer) g.machine.write(m.id, m.buffer);
}
function refresh(g) {
    for (const m of g.memories) if (m.buffer) m.buffer = g.machine.buffer(m.id, m.buffer);
}
class Memory {
    constructor(desc) {
        const { initial, maximum } = limits(desc, 65536);
        if (initial > 4096) throw new RangeError("WebAssembly.Memory exceeds 256 MiB");
        resources.set(this, {
            kind: "memory",
            initial,
            maximum,
            buffer: new ArrayBuffer(initial * 65536),
        });
    }
    get buffer() {
        const m = requireEntry(resources, this);
        return (m.buffer ??= m.g.machine.buffer(m.id, undefined));
    }
    grow(delta) {
        const n = uint(delta);
        const m = requireEntry(resources, this);
        if (!m.g) {
            const old = m.initial;
            if (old + n > 4096 || old + n > m.maximum)
                throw new RangeError("WebAssembly.Memory growth exceeds limit");
            const next = new ArrayBuffer((old + n) * 65536);
            new Uint8Array(next).set(new Uint8Array(m.buffer));
            native.detach(m.buffer);
            m.buffer = next;
            m.initial += n;
            return old;
        }
        if (m.buffer) m.g.machine.write(m.id, m.buffer);
        const old = m.g.machine.grow(m.id, n);
        if (m.buffer) {
            native.detach(m.buffer);
            m.buffer = undefined;
        }
        return old;
    }
}
function convert(type, v) {
    switch (type) {
        case "i32":
            return v | 0;
        case "i64":
            return BigInt.asIntN(64, v);
        case "f32":
            return Math.fround(v);
        case "f64":
            return +v;
        default:
            throw new TypeError("Unsupported WebAssembly.Global type");
    }
}
class Global {
    constructor(desc, value = desc.value === "i64" ? 0n : 0) {
        const type = String(desc.value);
        resources.set(this, {
            kind: "global",
            value: type,
            mutable: !!desc.mutable,
            initial: [convert(type, value)],
        });
    }
    get value() {
        const s = requireEntry(resources, this);
        return s.g ? s.g.machine.get(s.id, 0) : s.initial[0];
    }
    set value(value) {
        const s = requireEntry(resources, this);
        if (!s.mutable) throw new TypeError("Immutable WebAssembly.Global");
        if (s.g) s.g.machine.set(s.id, 0, [value]);
        else s.initial[0] = convert(s.value, value);
    }
    valueOf() {
        return this.value;
    }
}
class Table {
    constructor(desc, value = null) {
        if (desc.element !== "anyfunc") throw new TypeError("Only anyfunc tables are supported");
        const { initial, maximum } = limits(desc, 0xffffffff);
        if (initial > 1000000) throw new RangeError("WebAssembly.Table too large");
        resources.set(this, { kind: "table", initial, maximum });
        if (value !== null) {
            for (let i = 0; i < initial; i++) this.set(i, value);
        }
    }
    get length() {
        const s = requireEntry(resources, this);
        return s.g ? s.g.machine.size(s.id) : s.initial;
    }
    get(index) {
        const s = requireEntry(resources, this);
        const i = uint(index);
        if (i >= this.length) throw new RangeError("Table index out of bounds");
        if (!s.g) return null;
        const id = s.g.machine.get(s.id, i);
        return id === null ? null : wrapFunction(s.g, id, i);
    }
    set(index, value = null) {
        const s = requireEntry(resources, this);
        const i = uint(index);
        if (i >= this.length) throw new RangeError("Table index out of bounds");
        const fn = value === null ? null : requireEntry(functions, value);
        if (fn) bind(s, fn.g);
        if (s.g) s.g.machine.set(s.id, i, [fn?.id]);
    }
    grow(delta, value = null) {
        const s = requireEntry(resources, this);
        const n = uint(delta);
        const old = this.length;
        if (value !== null) bind(s, requireEntry(functions, value).g);
        if (s.g) s.g.machine.grow(s.id, n);
        else {
            if (old + n > 1000000 || old + n > s.maximum)
                throw new RangeError("Table growth exceeds limit");
            s.initial += n;
        }
        if (value !== null) for (let i = old; i < old + n; i++) this.set(i, value);
        return old;
    }
}

class Suspending {
    constructor(fn) {
        if (typeof fn !== "function") throw new TypeError("Expected a function");
        suspending.set(this, fn);
    }
}
function results(count, value) {
    if (count === 0) return [];
    if (count === 1) return [value];
    const list = Array.from(value);
    if (list.length !== count) throw new TypeError("Incorrect WebAssembly result count");
    return list;
}
function execute(g, id, args, async, pause) {
    for (;;) {
        flush(g);
        let step;
        try {
            step = g.machine.run(id, args, pause);
        } catch (e) {
            if (e instanceof TypeError) throw e;
            throw new RuntimeError(e.message);
        } finally {
            refresh(g);
        }
        pause = step.pause;
        if (!pause) return step.values.length > 1 ? step.values : step.values[0];
        const { fn, suspend, count } = g.callbacks[step.callback];
        const value = fn(...step.values);
        if (suspend && value instanceof Promise) {
            if (!async) throw new SuspendError("Wasm execution cannot suspend here");
            return value.then((v) => execute(g, id, results(count, v), true, pause));
        }
        args = results(count, value);
    }
}
function wrapFunction(g, id, index) {
    if (g.functions.has(id)) return g.functions.get(id);
    const { length } = g.machine.describe(id);
    const fn = (...args) => execute(g, id, args, false);
    Object.defineProperties(fn, { length: { value: length }, name: { value: String(index) } });
    functions.set(fn, { g, id });
    g.functions.set(id, fn);
    return fn;
}
function promising(fn) {
    const { g, id } = requireEntry(functions, fn);
    return async (...args) => execute(g, id, args, true);
}

class Instance {
    constructor(module, imports) {
        const info = requireEntry(modules, module);
        if (
            imports !== undefined &&
            (imports === null || (typeof imports !== "object" && typeof imports !== "function"))
        )
            throw new TypeError("Expected import object");
        let g;
        const byKind = { function: [], memory: [], global: [], table: [] };
        const inputs = info.imports.map((item) => {
            const ns = imports?.[item.module];
            if (!ns || (typeof ns !== "object" && typeof ns !== "function"))
                throw new TypeError("Missing import module " + item.module);
            let value = ns[item.name];
            if (item.kind === "function") {
                const suspend = suspending.has(value);
                const fn = suspend ? suspending.get(value) : value;
                if (typeof fn !== "function") throw new LinkError("Expected function " + item.name);
                byKind.function.push(undefined);
                return { fn, suspend, count: item.results };
            }
            if (item.kind === "global" && !item.mutable && !resources.has(value)) {
                if (typeof value !== (item.value === "i64" ? "bigint" : "number"))
                    throw new LinkError("Invalid global import");
                value = new Global(item, value);
            }
            const state = resources.get(value);
            if (state?.kind !== item.kind) throw new LinkError("Invalid " + item.kind + " import");
            g ??= state.g;
            byKind[item.kind].push(value);
            return state;
        });
        g ??= group();
        const ids = inputs.map((s) => (s.fn ? g.callbacks.push(s) - 1 : bind(s, g)));
        const exports = Object.create(null);
        let handles,
            callbackFailed = false;
        flush(g);
        try {
            handles = g.machine.link(
                info.module,
                ids,
                info.exports.map((e) => e.name),
                (id, args) => {
                    const { fn, count } = g.callbacks[id];
                    try {
                        return results(count, fn(...args));
                    } catch (e) {
                        callbackFailed = true;
                        throw e;
                    }
                }
            );
        } catch (e) {
            if (callbackFailed) throw e;
            if (e.name === "RuntimeError") throw new RuntimeError(e.message);
            throw new LinkError(e.message);
        } finally {
            refresh(g);
        }
        for (const [i, { name, kind, index }] of info.exports.entries()) {
            const id = handles[i];
            let value = byKind[kind][index];
            if (!value) {
                if (kind === "function") value = wrapFunction(g, id, index);
                else {
                    value = Object.create(
                        { memory: Memory, global: Global, table: Table }[kind].prototype
                    );
                    const state = { kind, g, id, buffer: undefined, ...g.machine.describe(id) };
                    if (kind === "memory") g.memories.push(state);
                    resources.set(value, state);
                }
                byKind[kind][index] = value;
            }
            exports[name] = value;
        }
        instances.set(this, Object.freeze(exports));
    }
    get exports() {
        return requireEntry(instances, this);
    }
}

async function compile(source) {
    return new Module(source);
}
async function instantiate(source, imports) {
    if (modules.has(source)) return new Instance(source, imports);
    const module = new Module(source);
    return { module, instance: new Instance(module, imports) };
}
function validate(source) {
    const data = bytes(source);
    try {
        native.compile(data);
        return true;
    } catch (e) {
        if (e instanceof TypeError) throw e;
        return false;
    }
}
async function stream(source) {
    const response = await source;
    if (
        !response?.ok ||
        response.headers?.get("content-type")?.toLowerCase() !== "application/wasm"
    )
        throw new TypeError("Expected a successful application/wasm response");
    return response.arrayBuffer();
}
async function compileStreaming(source) {
    return compile(await stream(source));
}
async function instantiateStreaming(source, imports) {
    return instantiate(await stream(source), imports);
}

export function install(bindings, shared) {
    if (shared) resources = shared;
    native = bindings;
    const api = {
        Module,
        Instance,
        Memory,
        Table,
        Global,
        CompileError,
        LinkError,
        RuntimeError,
        SuspendError,
        Suspending,
        compile,
        instantiate,
        validate,
        compileStreaming,
        instantiateStreaming,
        promising,
    };
    for (const ctor of [Module, Instance, Memory, Table, Global, Suspending])
        Object.defineProperty(ctor.prototype, Symbol.toStringTag, {
            value: "WebAssembly." + ctor.name,
            configurable: true,
        });
    Object.defineProperty(api, Symbol.toStringTag, { value: "WebAssembly", configurable: true });
    Object.defineProperty(globalThis, "WebAssembly", {
        value: api,
        writable: true,
        configurable: true,
    });
}

export function createWasi(options) {
    const wasi = native.wasiCreate(options);
    const calls = {};
    for (const name of native.wasiNames) {
        calls[name] = (memory, args) => {
            const m = requireEntry(resources, memory);
            bind(m, m.g ?? group());
            flush(m.g);
            try {
                return native.syscall(wasi, m.g.machine, m.id, name, args);
            } finally {
                refresh(m.g);
            }
        };
    }
    return calls;
}
