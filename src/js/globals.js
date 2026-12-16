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
    let cached;
    function assign(value) {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
        if (descriptor?.get === getter && descriptor.configurable)
            defineGlobal(name, value, descriptor.enumerable);
        else {
            cached = value;
            create = undefined;
        }
    }
    const getter = {
        ["get " + name]() {
            if (!create) return cached;
            const value = create();
            assign(value);
            return value;
        },
    }["get " + name];
    Object.defineProperty(globalThis, name, {
        configurable: true,
        enumerable,
        get: getter,
        set: assign,
    });
}
