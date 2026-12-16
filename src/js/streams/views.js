// Host-specific views may require a factory instead of their legacy constructor.
const factories = new WeakMap();
export function registerViewFactory(ctor, factory) {
    factories.set(ctor, factory);
}
export function createView(ctor, buffer, offset, length) {
    const factory = factories.get(ctor);
    return factory ? factory(buffer, offset, length) : new ctor(buffer, offset, length);
}
