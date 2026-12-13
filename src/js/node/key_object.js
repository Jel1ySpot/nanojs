// util.types can check the brand without initializing node:crypto.
export const keyObjectStates = new WeakMap();
export function isKeyObject(value) {
    return keyObjectStates.has(value);
}
