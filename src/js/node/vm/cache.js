import { Buffer } from "../buffer.js";
import native from "njs:native/vm";

const cache = new WeakMap();
export function cachedData(owner, source, module = false) {
    let compiled = cache.get(owner);
    if (!compiled) {
        compiled = native.cachedData(source, module);
        cache.set(owner, compiled);
    }
    return Buffer.from(compiled);
}
export function checkData(owner, source, options, module = false) {
    if (options?.cachedData === undefined && !options?.produceCachedData) return;
    const compiled = cachedData(owner, source, module);
    if (options.cachedData !== undefined) {
        const { buffer, byteOffset, byteLength } = options.cachedData;
        owner.cachedDataRejected = !compiled.equals(Buffer.from(buffer, byteOffset, byteLength));
    }
    if (options.produceCachedData) {
        owner.cachedDataProduced = true;
        owner.cachedData = compiled;
    }
}
