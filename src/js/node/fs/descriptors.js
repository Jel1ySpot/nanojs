import runtime from "njs:native/runtime";
import native from "njs:native/std";
const opened = new Set();
export function remember(fd) {
    if (runtime.workerEnv) {
        if (runtime.trackFds === false) native.nativeFs._leaveOpen(fd);
        else if (opened.has(fd))
            process.emitWarning("File descriptor " + fd + " opened in unmanaged mode twice");
        else opened.add(fd);
    }
    return fd;
}
export function forget(fd) {
    if (runtime.workerEnv && runtime.trackFds !== false && !opened.delete(fd))
        process.emitWarning("File descriptor " + fd + " closed but not opened in unmanaged mode");
}
