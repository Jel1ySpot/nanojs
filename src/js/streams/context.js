// Optional hooks supplied by the host that tracks asynchronous execution.
export let frames;
export let hooksEnabled;
export function installContext(provider, enabled) {
    frames = provider;
    hooksEnabled = enabled;
}
