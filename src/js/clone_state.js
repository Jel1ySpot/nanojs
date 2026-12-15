// Realm-local marks shared by Web and Node objects without loading the clone implementation.
export const markedUncloneable = new WeakSet();
export const markedUntransferable = new WeakSet();
export const portTransfers = new WeakMap();
