import { defineGlobal } from "./globals.js";
// The native store owns Wasm values. JS owns wrappers and callbacks so cycles
// through imports, instances and exported functions remain visible to the GC.
import { modules, sharedMemories } from "./wasm_modules.js";
import { memoryOperations } from "./wasm_threads.js";
import native from "njs:native/wasm";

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
let compilationAllowed = true;
function checkCompilation() {
    if (!compilationAllowed) throw new CompileError("Wasm code generation disallowed by embedder");
}
class Module {
    constructor(source) {
        checkCompilation();
        const data = bytes(source).slice();
        try {
            const info = native.compile(data);
            prepareModule(info);
            modules.set(this, { ...info, data });
        } catch (e) {
            throw new CompileError(e.message);
        }
    }
    static imports(module) {
        const info = requireEntry(modules, module);
        return (info.publicImports ?? info.imports).map(({ module, name, kind }) => ({
            module,
            name,
            kind,
        }));
    }
    static exports(module) {
        const info = requireEntry(modules, module);
        return (info.publicExports ?? info.exports).map(({ name, kind }) => ({ name, kind }));
    }
    static customSections(module, name) {
        const info = requireEntry(modules, module);
        const key = String(name);
        if (info.custom)
            return info.custom.filter((s) => s.name === key).map((s) => s.bytes.slice().buffer);
        return native.sections(info.module, key);
    }
}

function uint(value) {
    const n = Math.trunc(+value);
    if (!Number.isFinite(n) || n < 0 || n > 0xffffffff)
        throw new TypeError("Invalid WebAssembly index");
    return n;
}
function uint64(value) {
    if (typeof value === "number") throw new TypeError("Expected a BigInt index");
    value = BigInt(value);
    if (value < 0n || value > 0xffffffffffffffffn) throw new TypeError("Invalid WebAssembly index");
    return value;
}
function addressIndex(value, is64, max = 0xffffffff) {
    if (!is64) return uint(value);
    value = uint64(value);
    if (value > BigInt(max)) throw new RangeError("Invalid WebAssembly index");
    return Number(value);
}
function limits(desc, max, max64 = max) {
    const address = desc.address;
    if (address !== undefined && address !== "i32" && address !== "i64")
        throw new TypeError("Invalid WebAssembly address type");
    const is64 = address === "i64";
    if (is64) max = max64;
    const requested = desc.initial;
    const initial = addressIndex(requested === undefined ? desc.minimum : requested, is64, max);
    const limit = desc.maximum;
    const maximum =
        limit === undefined
            ? undefined
            : typeof max === "bigint"
              ? uint64(limit)
              : addressIndex(limit, is64, max);
    if (initial > max || maximum > max || maximum < initial)
        throw new RangeError("Invalid WebAssembly limits");
    return { initial, maximum, is64 };
}
function group(module) {
    return {
        machine: native.create(module),
        callbacks: new Map(),
        nextCallback: 0,
        functions: new Map(),
        failed: false,
    };
}
// A wrapper can outlive its table entry. Keep the identity cache weak so it
// does not itself keep a trapped instance and its imports alive.
const collectedFunctions = new FinalizationRegistry(({ group, id }) => {
    const g = group.deref();
    if (g && !g.functions.get(id)?.deref()) {
        g.functions.delete(id);
        sweep(g);
    }
});
function sweep(g) {
    if (!g.failed) return;
    const [pending, released] = g.machine.sweep();
    g.failed = pending;
    for (const id of released) g.callbacks.delete(id);
}
// Materialize standalone resources when first linked. This lets independent
// Memory, Global and Table constructors participate in a single store.
function bind(state, g, attempt) {
    if (state.shared)
        throw new LinkError("Guest access to shared WebAssembly memory requires threads support");
    if (state.g) {
        if (state.g !== g)
            throw new LinkError("Cannot combine resources from independent Wasm stores");
        return state.id;
    }
    const id = g.machine.resource(state, attempt);
    state.id = id;
    state.g = g;
    if (state.kind === "table") delete state.entries;
    if (state.kind === "global") delete state.initial;
    if (state.kind === "memory" && state.buffer) {
        native.buffer(g.machine, id, state.buffer);
        state.reservation = undefined;
    }
    return id;
}
class Memory {
    constructor(desc) {
        const info = limits(desc, 65536, 2 ** 48);
        if (info.initial > 4096) throw new RangeError("WebAssembly.Memory exceeds 256 MiB");
        if (desc.shared) {
            if (!native.sharedView)
                throw new TypeError("Shared WebAssembly memory requires worker support");
            if (info.maximum === undefined)
                throw new TypeError(
                    "WebAssembly.Memory(): If shared is true, maximum property should be defined."
                );
            const storage = native.wasmStorage(Math.min(info.maximum, 4096) * 65536);
            const pages = new Int32Array(new SharedArrayBuffer(4));
            pages[0] = info.initial;
            registerShared(this, storage, info.is64, pages, info.maximum);
        } else {
            const reservation = native.reserve?.(info.is64);
            resources.set(this, {
                kind: "memory",
                ...info,
                reservation,
                buffer: reservation
                    ? reservation.view(info.initial)
                    : native.standalone(info.initial * 65536),
            });
        }
    }
    get buffer() {
        const m = requireEntry(resources, this);
        if (m.shared) {
            const size = Atomics.load(m.pages, 0) * 65536;
            if (m.buffer?.byteLength !== size)
                m.buffer = Object.freeze(native.wasmPrefix(m.storage, size));
            return m.buffer;
        }
        if (!m.buffer || m.buffer.detached) m.buffer = native.buffer(m.g.machine, m.id, undefined);
        return m.buffer;
    }
    grow(delta) {
        const m = requireEntry(resources, this);
        const n = addressIndex(delta, m.is64);
        if (m.shared) {
            for (;;) {
                const old = Atomics.load(m.pages, 0);
                if (old + n > m.storage.byteLength / 65536)
                    throw new RangeError("WebAssembly.Memory growth exceeds limit");
                if (Atomics.compareExchange(m.pages, 0, old, old + n) !== old) continue;
                m.buffer = undefined;
                return m.is64 ? BigInt(old) : old;
            }
        }
        let old;
        if (!m.g) {
            old = m.initial;
            if (old + n > 4096 || old + n > m.maximum)
                throw new RangeError("WebAssembly.Memory growth exceeds limit");
            const next = m.reservation
                ? m.reservation.view(old + n)
                : native.standalone((old + n) * 65536);
            if (!m.reservation) new Uint8Array(next).set(new Uint8Array(m.buffer));
            native.detach(m.buffer);
            m.buffer = next;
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
        case "externref":
            return v;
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
function resource(value, kind) {
    const state = requireEntry(resources, value);
    if (state.kind !== kind) throw new TypeError("Incompatible WebAssembly object");
    return state;
}
function globalValue(global) {
    const s = resource(global, "global");
    return s.g ? s.g.machine.get(s.id, 0) : s.initial;
}
class Global {
    constructor(desc, value = undefined) {
        const mutable = !!desc.mutable;
        const type = String(desc.value);
        if (value === undefined && type !== "externref") value = type === "i64" ? 0n : 0;
        resources.set(this, {
            kind: "global",
            value: type,
            mutable,
            initial: convert(type, value),
        });
    }
    get value() {
        return globalValue(this);
    }
    set value(value) {
        const s = resource(this, "global");
        if (!s.mutable) throw new TypeError("Immutable WebAssembly.Global");
        if (s.g) s.g.machine.set(s.id, 0, [value]);
        else s.initial = convert(s.value, value);
    }
    valueOf() {
        return globalValue(this);
    }
}
function tableFunction(value, supplied) {
    return !supplied || value === null ? null : requireEntry(functions, value);
}
function tableValue(s, value, supplied) {
    if (s.element === "externref") return value;
    const fn = tableFunction(value, supplied);
    if (!fn) return null;
    bind(s, fn.g);
    return fn.id;
}
function tableSize(s) {
    return s.g ? s.g.machine.size(s.id) : s.initial;
}
class Table {
    constructor(desc, value = undefined) {
        const element = String(desc.element);
        if (element !== "anyfunc" && element !== "externref")
            throw new TypeError("Invalid WebAssembly table element");
        const { initial, maximum, is64 } = limits(desc, 0xffffffff, 0xffffffffffffffffn);
        if (initial > 1000000) throw new RangeError("WebAssembly.Table too large");
        const s = { kind: "table", element, initial, maximum, is64 };
        if (element === "externref") {
            s.entries = new Array(initial).fill(value);
        } else {
            const fn = tableFunction(value, arguments.length > 1);
            if (fn) {
                s.fill = fn.id;
                bind(s, fn.g);
            }
        }
        resources.set(this, s);
    }
    get length() {
        const s = resource(this, "table");
        const size = tableSize(s);
        return s.is64 ? BigInt(size) : size;
    }
    get(index) {
        const s = resource(this, "table");
        const i = addressIndex(index, s.is64);
        if (i >= tableSize(s)) throw new RangeError("Table index out of bounds");
        if (!s.g) return s.entries ? s.entries[i] : null;
        const value = s.g.machine.get(s.id, i);
        return s.element === "externref" || value === null ? value : wrapFunction(s.g, value, i);
    }
    set(index, value = undefined) {
        const s = resource(this, "table");
        const i = addressIndex(index, s.is64);
        if (i >= tableSize(s)) throw new RangeError("Table index out of bounds");
        const entry = tableValue(s, value, arguments.length > 1);
        if (s.g) {
            s.g.machine.set(s.id, i, [entry]);
            if (s.element === "anyfunc") sweep(s.g);
        } else if (s.entries) s.entries[i] = entry;
    }
    grow(delta, value = undefined) {
        const s = resource(this, "table");
        const n = addressIndex(delta, s.is64);
        const entry = tableValue(s, value, arguments.length > 1);
        let old;
        if (s.g) old = s.g.machine.grow(s.id, n, entry);
        else {
            old = s.initial;
            if (old + n > 1000000 || old + n > s.maximum)
                throw new RangeError("Table growth exceeds limit");
            if (s.entries) {
                s.entries.length = old + n;
                s.entries.fill(entry, old);
            }
            s.initial += n;
        }
        return s.is64 ? BigInt(old) : old;
    }
}

class Suspending {
    constructor(fn) {
        if (typeof fn !== "function") throw new TypeError("Expected a function");
        suspending.set(this, fn);
    }
}
function results(count, value) {
    if (count < 2) return undefined;
    const list = [...value];
    if (list.length !== count) throw new TypeError("Incorrect WebAssembly result count");
    return list;
}
async function resume(g, id, pause, count, promise) {
    let value, many;
    try {
        value = await promise;
        many = results(count, value);
    } catch (e) {
        g.machine.cancel(pause);
        sweep(g);
        throw e;
    }
    return execute(g, id, "promising", many, value, undefined, undefined, pause);
}
// An externref result may be any JS value, including arrays and revoked proxies.
// Only the native continuation brand distinguishes a suspended call.
function execute(g, id, mode, many, a, b, c, pause) {
    const start = mode === "start";
    for (;;) {
        let step;
        try {
            step = many
                ? g.machine.run(id, pause, start, ...many)
                : g.machine.run(id, pause, start, a, b, c);
        } catch (e) {
            if (e instanceof TypeError) throw e;
            throw new RuntimeError(e.message);
        } finally {
            sweep(g);
        }
        if (typeof step !== "object" || step === null || !native.isPause(step)) return step;
        pause = step;
        const { fn, suspend, count, params } = g.callbacks.get(step.callback);
        try {
            a = params === 0 ? fn() : params === 1 ? fn(step.args) : fn(...step.args);
            if (suspend && a instanceof Promise) {
                if (mode !== "promising")
                    throw new SuspendError("Wasm execution cannot suspend here");
                return resume(g, id, pause, count, a);
            }
            many = results(count, a);
        } catch (e) {
            g.machine.cancel(pause);
            sweep(g);
            throw e;
        }
    }
}
function wrapFunction(g, id, index) {
    const cached = g.functions.get(id)?.deref();
    if (cached) return cached;
    const { length, lease } = g.machine.describe(id);
    const fn =
        length <= 3
            ? (a, b, c) => execute(g, id, "call", undefined, a, b, c)
            : (...args) => execute(g, id, "call", args);
    Object.defineProperties(fn, { length: { value: length }, name: { value: String(index) } });
    functions.set(fn, { g, id, lease });
    g.functions.set(id, new WeakRef(fn));
    collectedFunctions.register(fn, { group: new WeakRef(g), id });
    return fn;
}
function promising(fn) {
    requireEntry(functions, fn);
    return async (...args) => {
        const { g, id } = requireEntry(functions, fn);
        return execute(g, id, "promising", args);
    };
}

function registerShared(memory, storage, is64, pages, maximum) {
    const state = { kind: "memory", shared: true, storage, pages, maximum, is64 };
    resources.set(memory, state);
    sharedMemories.set(memory, state);
    return memory;
}
export function restoreSharedMemory(storage, is64, pages, maximum) {
    return registerShared(Object.create(Memory.prototype), storage, is64, pages, maximum);
}
function sharedImport(imports, item, initial, maximum, is64) {
    const namespace = imports?.[item.module];
    if (namespace == null) throw new TypeError("Missing import module " + item.module);
    const memory = namespace[item.name];
    const state = sharedMemories.get(memory);
    if (
        !state ||
        state.is64 !== is64 ||
        Atomics.load(state.pages, 0) < initial ||
        state.maximum > maximum
    )
        throw new LinkError("Incompatible shared WebAssembly memory");
    return memory;
}
function linkShared(info, imports) {
    const memories = info.sharedMemories.map(({ pages, is64 }, i) => {
        const item = info.imports[i];
        if (item) return sharedImport(imports, item, pages, pages, is64);
        const initial = is64 ? BigInt(pages) : pages;
        return new Memory({
            initial,
            maximum: initial,
            shared: true,
            address: is64 ? "i64" : "i32",
        });
    });
    for (const { index, offset, bytes } of info.segments) {
        if (offset + bytes.length > memories[index].buffer.byteLength)
            throw new RuntimeError("WebAssembly data segment is out of bounds");
    }
    for (const { index, offset, bytes } of info.segments)
        new Uint8Array(memories[index].buffer).set(bytes, offset);
    const exports = Object.create(null);
    for (const { name, index } of info.exports) exports[name] = memories[index];
    return Object.freeze(exports);
}

class Instance {
    constructor(module, imports) {
        const info = requireEntry(modules, module);
        if (
            imports !== undefined &&
            (imports === null || (typeof imports !== "object" && typeof imports !== "function"))
        )
            throw new TypeError("Expected import object");
        if (info.sharedMemories) {
            instances.set(this, linkShared(info, imports));
            return;
        }
        const plan = info.threaded;
        let g, memory;
        const byKind = { function: [], memory: [], global: [], table: [] };
        const inputs = [];
        for (const item of info.publicImports ?? info.imports) {
            if (plan && item === plan.import) {
                memory = sharedImport(imports, item, plan.initial, plan.maximum, false);
                continue;
            }
            const ns = imports?.[item.module];
            if (!ns || (typeof ns !== "object" && typeof ns !== "function"))
                throw new TypeError("Missing import module " + item.module);
            let value = ns[item.name];
            if (item.kind === "function") {
                const suspend = suspending.has(value);
                const fn = suspend ? suspending.get(value) : value;
                if (typeof fn !== "function") throw new LinkError("Expected function " + item.name);
                byKind.function.push(undefined);
                inputs.push({ fn, suspend, params: item.params, count: item.results });
                continue;
            }
            if (
                item.kind === "global" &&
                !item.mutable &&
                resources.get(value)?.kind !== "global"
            ) {
                if (
                    item.value !== "externref" &&
                    typeof value !== (item.value === "i64" ? "bigint" : "number")
                )
                    throw new LinkError("Invalid global import");
                value = new Global(item, value);
                byKind.global.push(value);
                inputs.push({ owned: resources.get(value) });
                continue;
            }
            const state = resources.get(value);
            if (state?.kind !== item.kind) throw new LinkError("Invalid " + item.kind + " import");
            g ??= state.g;
            byKind[item.kind].push(value);
            inputs.push(state);
        }
        g ??= group(info.module);
        const ids = [];
        function register(callback) {
            const id = g.nextCallback++;
            g.callbacks.set(id, callback);
            return id;
        }
        // Bind caller-owned resources first. Their state, including guest
        // writes before a trap, outlives a failed instantiation.
        for (const s of inputs) if (s.kind) bind(s, g);
        const attempt = g.machine.begin();
        if (plan) {
            memory ??= new Memory({ shared: true, initial: plan.initial, maximum: plan.maximum });
            const operations = memoryOperations(memory, plan, RuntimeError);
            for (const [i, fn] of operations.entries()) {
                const item = info.imports[i];
                ids.push(register({ fn, params: item.params, count: item.results }));
            }
        }
        for (const s of inputs)
            ids.push(s.fn ? register(s) : s.owned ? bind(s.owned, g, attempt) : s.id);
        const exports = Object.create(null);
        let handles;
        try {
            handles = g.machine.link(
                info.module,
                ids,
                info.exports.map((e) => e.name),
                attempt
            );
            if (info.start) execute(g, handles.pop(), "start", []);
        } catch (e) {
            g.machine.discard(attempt);
            g.failed = true;
            if (handles) throw e;
            if (e.name === "RuntimeError") throw new RuntimeError(e.message);
            throw new LinkError(e.message);
        } finally {
            sweep(g);
        }
        let handle = 0;
        for (const { name, kind, index } of info.publicExports ?? info.exports) {
            if (plan && kind === "memory") {
                exports[name] = memory;
                continue;
            }
            const id = handles[handle++];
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

function prepareModule(info) {
    if ((info.sharedMemories || info.threaded) && !native.sharedView)
        throw new CompileError("Shared WebAssembly memory requires worker support");
    const plan = info.threaded;
    if (!plan) return;
    info.publicImports = info.imports.slice(plan.ops.length);
    if (plan.import) info.publicImports.splice(plan.import.index, 0, plan.import);
    info.publicExports = info.exports.map((item) =>
        item.kind === "function" ? { ...item, index: item.index - plan.ops.length } : item
    );
    for (const alias of plan.aliases) info.publicExports.splice(alias.index, 0, alias);
}
function compiled(info) {
    prepareModule(info);
    const module = Object.create(Module.prototype);
    modules.set(module, info);
    return module;
}
async function compile(source) {
    checkCompilation();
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
    return native.validate(bytes(source), !!native.sharedView);
}
async function compileStreaming(source) {
    checkCompilation();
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

export function install(shared, allow = true) {
    compilationAllowed = allow;
    if (shared) resources = shared;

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
    defineGlobal("WebAssembly", api);
}

export function createWasi(options) {
    const wasi = native.wasiCreate(options);
    const calls = {};
    for (const name of native.wasiNames) {
        const direct = native.wasiCalls?.[name];
        calls[name] = (memory, args) => {
            const m = requireEntry(resources, memory);
            if (!m.shared) bind(m, m.g ?? group());
            const owner = m.shared ? memory.buffer : m.g.machine;
            return direct
                ? direct(wasi, owner, m.id, args)
                : native.syscall(wasi, owner, m.id, name, args);
        };
    }
    return calls;
}
