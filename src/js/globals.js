// WebIDL constructors are non-enumerable. Global operations opt in to enumeration.
export function defineGlobal(name, value, enumerable = false) {
    Object.defineProperty(globalThis, name, {
        value,
        writable: true,
        configurable: true,
        enumerable,
    });
}

// A write before first access supersedes the default without loading it.
export function lazyGlobal(name, create, enumerable = false) {
    Object.defineProperty(globalThis, name, {
        configurable: true,
        enumerable,
        get() {
            const value = create();
            defineGlobal(name, value, enumerable);
            return value;
        },
        set(value) {
            defineGlobal(name, value, enumerable);
        },
    });
}
