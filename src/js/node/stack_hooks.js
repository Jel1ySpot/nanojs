import runtime from "njs:native/runtime";
import { getSourceMapsSupport, stackMapping } from "./module/source_map_cache.js";

// Keep the default fast path until source maps or a custom formatter are enabled.
const native = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
const trace = () => runtime.load("node/stack_trace.js");
export const displayFrames = (stack) => trace().displayFrames(stack);
export const displayError = (error) => trace().displayError(error);
export function ErrorPrepareStackTrace(error, frames) {
    return trace().ErrorPrepareStackTrace(error, frames);
}
for (const name of ["inspectThrown", "mappedRejection", "errorDiagnostic"]) {
    runtime.setHook(name, (value) => trace()[name](value));
}
runtime.setHook("defaultPrepare", ErrorPrepareStackTrace);
let prepare = ErrorPrepareStackTrace;
function refresh() {
    native.set.call(
        Error,
        prepare === ErrorPrepareStackTrace && !getSourceMapsSupport().enabled ? undefined : prepare
    );
}
stackMapping.refresh = refresh;
if (getSourceMapsSupport().enabled) refresh();
Object.defineProperty(Error, "prepareStackTrace", {
    configurable: true,
    get() {
        return prepare;
    },
    set(value) {
        prepare = value;
        refresh();
    },
});
