// util.types can check the brand without initializing node:crypto.
export const keyObjectStates = new WeakMap();
export function equalKeys(a, b) {
    const left = keyObjectStates.get(a),
        right = keyObjectStates.get(b);
    if (!left || !right || left.type !== right.type) return false;
    const x =
        left.type === "secret"
            ? left.secret
            : left.type === "private"
              ? left.handle.exportPkcs8()
              : left.handle.exportSpki();
    const y =
        right.type === "secret"
            ? right.secret
            : right.type === "private"
              ? right.handle.exportPkcs8()
              : right.handle.exportSpki();
    if (x.length !== y.length) return false;
    let diff = 0;
    for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
    return diff === 0;
}
export function isKeyObject(value) {
    return keyObjectStates.has(value);
}
