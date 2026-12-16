const sources = new Map();
export function observe(type, begin) {
    sources.set(type, begin);
}
export function beginTiming(type) {
    return sources.get(type)?.();
}
