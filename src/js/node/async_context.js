export const pendingFs = { count: 0 };
let active;
let observeFailure;
export function observeResourceFailures(callback) {
    observeFailure = callback;
}
export function resourceFailure(error) {
    return observeFailure?.(error) === true;
}
export function installContext(callbacks) {
    active = callbacks;
}
export function runInExceptionContext(callback, error) {
    return active ? active.uncaught(callback, error) : callback(error);
}
export function runInPromiseContext(promise, callback, reason) {
    return active ? active.rejection(promise, callback, reason) : callback(reason, promise);
}
export function initResource(type, resource) {
    return active?.init(type, resource);
}
export function runResource(frame, callback, self, args, dispatch = false) {
    return frame
        ? active.run(frame, callback, self, args, dispatch)
        : Reflect.apply(callback, self, args);
}
export function deliverResource(frame, callback, args) {
    return frame ? active.deliver(frame, callback, args) : callback(...args);
}
export function destroyResource(frame) {
    if (frame) active.destroy(frame);
}
