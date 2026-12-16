// wasmi calls these imports instead of addressing a private copy of shared memory.
const atomics = {
    add: Atomics.add,
    sub: Atomics.sub,
    and: Atomics.and,
    or: Atomics.or,
    xor: Atomics.xor,
    xchg: Atomics.exchange,
    cmpxchg: Atomics.compareExchange,
    load: Atomics.load,
    store: Atomics.store,
};
const arrays = { 8: Uint8Array, 16: Uint16Array, 32: Int32Array, 64: BigInt64Array };

export function memoryOperations(memory, plan, RuntimeError) {
    const segments = plan.data.map((item) => item.bytes);
    const trap = () => {
        throw new RuntimeError("memory access out of bounds");
    };
    let buffer, bytes, view;
    const typed = {};
    function refresh() {
        const next = memory.buffer;
        if (buffer === next) return;
        buffer = next;
        bytes = new Uint8Array(next);
        view = new DataView(next);
        for (const bits in arrays) typed[bits] = new arrays[bits](next);
    }
    function check(offset, length) {
        if (offset + length > bytes.length) trap();
    }
    refresh();
    for (const { offset, bytes } of plan.data) if (offset != null) check(offset, bytes.length);
    for (const [i, { offset }] of plan.data.entries()) {
        if (offset == null) continue;
        bytes.set(segments[i], offset);
        segments[i] = new Uint8Array(0);
    }
    function access({ op, arg }) {
        switch (op) {
            case "size":
                return () => memory.buffer.byteLength / 65536;
            case "grow":
                return (n) => {
                    try {
                        return memory.grow(n >>> 0);
                    } catch (error) {
                        if (error instanceof RangeError) return -1;
                        throw error;
                    }
                };
            case "drop":
                return () => {
                    segments[arg] = new Uint8Array(0);
                };
            case "fence":
                return () => Atomics.load(fence, 0);
            case "init":
            case "copy":
            case "fill":
                return (dst, src, n) => {
                    refresh();
                    dst >>>= 0;
                    src >>>= 0;
                    n >>>= 0;
                    check(dst, n);
                    if (op === "fill") return bytes.fill(src, dst, dst + n);
                    const source = op === "init" ? segments[arg] : bytes;
                    if (src + n > source.length) trap();
                    if (op === "copy") bytes.copyWithin(dst, src, src + n);
                    else bytes.set(source.subarray(src, src + n), dst);
                };
        }
        const atomic = op.includes("_atomic_");
        const wide = op.startsWith("i64");
        const width = Number(
            /(?:load|store|rmw|wait)(8|16|32|64)/.exec(op)?.[1] ??
                (wide || op.startsWith("f64") ? 64 : 32)
        );
        const size = width / 8;
        function address(base) {
            refresh();
            const offset = (base >>> 0) + arg;
            check(offset, size);
            if (!atomic) return offset;
            if (offset % size) throw new RuntimeError("unaligned atomic access");
            return offset / size;
        }
        if (op === "memory_atomic_notify")
            return (p, n) => {
                const index = address(p);
                return Atomics.notify(typed[32], index, n >>> 0);
            };
        if (op.startsWith("memory_atomic_wait"))
            return (p, value, ns) => {
                const i = address(p);
                const result = Atomics.wait(
                    typed[width],
                    i,
                    value,
                    ns < 0n ? Infinity : Number(ns) / 1e6
                );
                return result === "ok" ? 0 : result === "not-equal" ? 1 : 2;
            };
        if (atomic) {
            const name = /_(add|sub|and|or|xor|xchg|cmpxchg|load|store)/.exec(op)[1];
            const action = atomics[name];
            return (p, a, b) => {
                const index = address(p);
                if (wide && width < 64) {
                    const narrow = (v) => (v === undefined ? 0 : Number(BigInt.asUintN(width, v)));
                    return BigInt(action(typed[width], index, narrow(a), narrow(b)) >>> 0);
                }
                return action(typed[width], index, a, b);
            };
        }
        const store = op.includes("store");
        const type = op.startsWith("f")
            ? "Float"
            : width === 64
              ? "BigInt"
              : op.endsWith("_u")
                ? "Uint"
                : "Int";
        const method = (store ? "set" : "get") + type + width;
        if (store)
            return (p, value) => {
                const offset = address(p);
                view[method](
                    offset,
                    wide && width < 64 ? Number(BigInt.asIntN(width, value)) : value,
                    true
                );
            };
        return (p) => {
            const offset = address(p);
            const value = view[method](offset, true);
            return wide && width < 64 ? BigInt(value) : value;
        };
    }
    const fence = plan.ops.some((item) => item.op === "fence")
        ? new Int32Array(new SharedArrayBuffer(4))
        : null;
    return plan.ops.map(access);
}
