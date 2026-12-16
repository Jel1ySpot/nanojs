export function eventAttributes(prototype, names) {
    for (const name of names) {
        const handlers = new WeakMap();
        Object.defineProperty(prototype, "on" + name, {
            enumerable: true,
            configurable: true,
            get() {
                return handlers.get(this) ?? null;
            },
            set(fn) {
                const old = handlers.get(this);
                if (old) this.removeEventListener(name, old);
                handlers.delete(this);
                if (typeof fn === "function") {
                    handlers.set(this, fn);
                    this.addEventListener(name, fn);
                }
            },
        });
    }
}
