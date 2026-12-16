// Workers serialize a module's original bytes and compile in the destination
// realm. Native stores, instances and callbacks stay on the owning thread.
export const modules = new WeakMap();
export const sharedMemories = new WeakMap();
