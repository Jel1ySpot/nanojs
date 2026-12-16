// Realm-local marks shared by Web and Node objects without loading the clone implementation.
export const environmentObjects = new WeakSet();
export const markedUncloneable = new WeakSet();
export const markedUntransferable = new WeakSet();
export const transferableSignals = new WeakSet();
export const portTransfers = new WeakMap();
export const fileTransfers = new WeakMap();
export const networkTransfers = new WeakMap();
export const blockLists = new WeakMap();
export const histogramState = new WeakMap();
