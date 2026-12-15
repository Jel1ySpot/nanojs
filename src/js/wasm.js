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
function addressIndex(value, is64, max = 0xffffffff) {
    if (!is64) return uint(value);
    if (typeof value === "number") throw new TypeError("Expected a BigInt index");
    value = BigInt(value);
    if (value < 0n || value > BigInt(max)) throw new RangeError("Invalid WebAssembly index");
    return Number(value);
}
function limits(desc, max, max64 = max) {
    const address = desc.address;
    if (address !== undefined && address !== "i32" && address !== "i64")
        throw new TypeError("Invalid WebAssembly address type");
    const is64 = address === "i64";
    if (is64) max = max64;
    if (desc.shared) throw new TypeError("Shared memories are unsupported");
    const initial = addressIndex(desc.initial ?? desc.minimum, is64, max);
    const maximum = desc.maximum === undefined ? undefined : addressIndex(desc.maximum, is64, max);
    if (initial > max || maximum > max || maximum < initial)
        throw new RangeError("Invalid WebAssembly limits");
    return { initial, maximum, is64 };
}
function group() {
    return { machine: native.create(), callbacks: [], functions: new Map() };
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
    if (state.kind === "memory" && state.buffer) native.buffer(g.machine, id, state.buffer);
    return id;
}
class Memory {
    constructor(desc) {
        const info = limits(desc, 65536, 2 ** 48);
        if (info.initial > 4096) throw new RangeError("WebAssembly.Memory exceeds 256 MiB");
        resources.set(this, { kind: "memory", ...info, buffer: undefined });
    }
    get buffer() {
        const m = requireEntry(resources, this);
        if (!m.buffer || m.buffer.detached)
            m.buffer = m.g
                ? native.buffer(m.g.machine, m.id, undefined)
                : native.standalone(m.initial * 65536);
        return m.buffer;
    }
    grow(delta) {
        const m = requireEntry(resources, this);
        const n = addressIndex(delta, m.is64);
        let old;
        if (!m.g) {
            old = m.initial;
            if (old + n > 4096 || old + n > m.maximum)
                throw new RangeError("WebAssembly.Memory growth exceeds limit");
            if (m.buffer) {
                const next = native.standalone((old + n) * 65536);
                new Uint8Array(next).set(new Uint8Array(m.buffer));
                native.detach(m.buffer);
                m.buffer = next;
            }
            m.initial += n;
        } else {
            old = m.g.machine.grow(m.id, n);
            m.buffer = undefined;
        }
        return m.is64 ? BigInt(old) : old;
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
            initial: convert(type, value),
        });
    }
    get value() {
        const s = requireEntry(resources, this);
        return s.g ? s.g.machine.get(s.id, 0) : s.initial;
    }
    set value(value) {
        const s = requireEntry(resources, this);
        if (!s.mutable) throw new TypeError("Immutable WebAssembly.Global");
        if (s.g) s.g.machine.set(s.id, 0, [value]);
        else s.initial = convert(s.value, value);
    }
    valueOf() {
        return this.value;
    }
}
class Table {
    constructor(desc, value = null) {
        if (desc.element !== "anyfunc") throw new TypeError("Only anyfunc tables are supported");
        const { initial, maximum, is64 } = limits(desc, 0xffffffff);
        if (initial > 1000000) throw new RangeError("WebAssembly.Table too large");
        resources.set(this, { kind: "table", initial, maximum, is64 });
        if (value !== null) {
            for (let i = 0; i < initial; i++) this.set(is64 ? BigInt(i) : i, value);
        }
    }
    get length() {
        const s = requireEntry(resources, this);
        const size = s.g ? s.g.machine.size(s.id) : s.initial;
        return s.is64 ? BigInt(size) : size;
    }
    get(index) {
        const s = requireEntry(resources, this);
        const i = addressIndex(index, s.is64);
        if (i >= this.length) throw new RangeError("Table index out of bounds");
        if (!s.g) return null;
        const id = s.g.machine.get(s.id, i);
        return id === null ? null : wrapFunction(s.g, id, i);
    }
    set(index, value = null) {
        const s = requireEntry(resources, this);
        const i = addressIndex(index, s.is64);
        if (i >= this.length) throw new RangeError("Table index out of bounds");
        const fn = value === null ? null : requireEntry(functions, value);
        if (fn) bind(s, fn.g);
        if (s.g) s.g.machine.set(s.id, i, [fn?.id]);
    }
    grow(delta, value = null) {
        const s = requireEntry(resources, this);
        const n = addressIndex(delta, s.is64);
        const old = Number(this.length);
        const { is64 } = s;
        if (value !== null) bind(s, requireEntry(functions, value).g);
        if (s.g) s.g.machine.grow(s.id, n);
        else {
            if (old + n > 1000000 || old + n > s.maximum)
                throw new RangeError("Table growth exceeds limit");
            s.initial += n;
        }
        if (value !== null)
            for (let i = old; i < old + n; i++) this.set(is64 ? BigInt(i) : i, value);
        return is64 ? BigInt(old) : old;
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
// The common path passes positional arguments and returns a scalar. Only a
// suspended call returns a native continuation, and only multi-values use arrays.
function execute(g, id, async, many, a, b, c, pause) {
    for (;;) {
        let step;
        try {
            step = many ? g.machine.run(id, pause, ...many) : g.machine.run(id, pause, a, b, c);
        } catch (e) {
            if (e instanceof TypeError) throw e;
            throw new RuntimeError(e.message);
        }
        if (typeof step !== "object" || Array.isArray(step)) return step;
        pause = step;
        const { fn, suspend, count, params } = g.callbacks[step.callback];
        const value = params === 0 ? fn() : params === 1 ? fn(step.args) : fn(...step.args);
        if (suspend && value instanceof Promise) {
            if (!async) throw new SuspendError("Wasm execution cannot suspend here");
            return value.then((v) =>
                execute(
                    g,
                    id,
                    true,
                    count > 1 ? results(count, v) : undefined,
                    v,
                    undefined,
                    undefined,
                    pause
                )
            );
        }
        a = value;
        many = count > 1 ? results(count, value) : undefined;
    }
}
function wrapFunction(g, id, index) {
    if (g.functions.has(id)) return g.functions.get(id);
    const { length } = g.machine.describe(id);
    const fn =
        length <= 3
            ? (a, b, c) => execute(g, id, false, undefined, a, b, c)
            : (...args) => execute(g, id, false, args);
    Object.defineProperties(fn, { length: { value: length }, name: { value: String(index) } });
    functions.set(fn, { g, id });
    g.functions.set(id, fn);
    return fn;
}
function promising(fn) {
    const { g, id } = requireEntry(functions, fn);
    return async (...args) => execute(g, id, true, args);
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
                return { fn, suspend, params: item.params, count: item.results };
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
        try {
            handles = g.machine.link(
                info.module,
                ids,
                info.exports.map((e) => e.name),
                (id, args, buffers) => {
                    for (let i = 0; i < buffers.length; i++)
                        resources.get(byKind.memory[i]).buffer = buffers[i];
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

function compiled(info) {
    const module = Object.create(Module.prototype);
    modules.set(module, info);
    return module;
}
async function compile(source) {
    const data = bytes(source);
    try {
        return compiled(await native.compileAsync(data));
    } catch (e) {
        throw new CompileError(e.message);
    }
}
async function instantiate(source, imports) {
    if (modules.has(source)) return new Instance(source, imports);
    const module = await compile(source);
    return { module, instance: new Instance(module, imports) };
}
function validate(source) {
    return native.validate(bytes(source));
}
async function compileStreaming(source) {
    const response = await source;
    if (
        !response?.ok ||
        response.headers?.get("content-type")?.toLowerCase() !== "application/wasm"
    )
        throw new TypeError("Expected a successful application/wasm response");
    if (response.bodyUsed) throw new TypeError("Response already consumed");
    const body = response.body;
    if (!body) return compile(new Uint8Array());
    const reader = body.getReader();
    let stream;
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (!done && !(value instanceof Uint8Array))
                throw new TypeError("Expected Uint8Array chunk");
            if (!done && !value.byteLength) continue;
            try {
                stream ??= native.stream();
                const info = await native.feed(stream, done ? undefined : value);
                if (done) return compiled(info);
            } catch (e) {
                throw new CompileError(e.message);
            }
        }
    } catch (e) {
        // Cancellation errors must not mask the original read/compile error.
        reader.cancel(e).catch(() => {});
        throw e;
    } finally {
        if (stream) native.close(stream);
        reader.releaseLock();
    }
}
async function instantiateStreaming(source, imports) {
    const module = await compileStreaming(source);
    return { module, instance: new Instance(module, imports) };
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
            return native.syscall(wasi, m.g.machine, m.id, name, args);
        };
    }
    return calls;
}
