const getter = (prototype, name) =>
    Function.prototype.call.bind(Object.getOwnPropertyDescriptor(prototype, name).get);
const typed = Object.getPrototypeOf(Uint8Array.prototype);
const buffer = getter(typed, "buffer"),
    offset = getter(typed, "byteOffset"),
    length = getter(typed, "byteLength");
const viewBuffer = getter(DataView.prototype, "buffer"),
    viewOffset = getter(DataView.prototype, "byteOffset"),
    viewLength = getter(DataView.prototype, "byteLength");
const tag = getter(typed, Symbol.toStringTag);
export const resizable = getter(ArrayBuffer.prototype, "resizable");
const widths = {
    Int8Array: 1,
    Uint8Array: 1,
    Uint8ClampedArray: 1,
    Int16Array: 2,
    Uint16Array: 2,
    Int32Array: 4,
    Uint32Array: 4,
    BigInt64Array: 8,
    BigUint64Array: 8,
    Float16Array: 2,
    Float32Array: 4,
    Float64Array: 8,
};
export function elementSize(value) {
    return widths[tag(value)] ?? 1;
}
const detached = getter(ArrayBuffer.prototype, "detached");
const abLength = getter(ArrayBuffer.prototype, "byteLength"),
    sabLength = getter(SharedArrayBuffer.prototype, "byteLength");
function branded(value, read) {
    if (!value || typeof value !== "object") return false;
    try {
        read(value);
        return true;
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return false;
    }
}
export function shared(value) {
    return branded(value, sabLength);
}
export function bufferView(value, allowDetached = false) {
    const view = ArrayBuffer.isView(value);
    const dataView = view && tag(value) === undefined;
    const backing = view ? (dataView ? viewBuffer(value) : buffer(value)) : value;
    if (!view && !branded(backing, abLength) && !shared(backing)) return null;
    if (allowDetached && !shared(backing) && detached(backing)) return new Uint8Array();
    if (!view) return new Uint8Array(backing);
    return dataView
        ? new Uint8Array(backing, viewOffset(value), viewLength(value))
        : new Uint8Array(backing, offset(value), length(value));
}
