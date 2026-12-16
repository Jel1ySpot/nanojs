import runtime from "njs:native/runtime";
import { codedError } from "../errors.js";
import { validateFunction } from "../validators.js";
export const USE_MAIN_CONTEXT_DEFAULT_LOADER = Symbol("vm_dynamic_import_main_context_default");
export const modules = new WeakSet();
const enabled = runtime.execArgv?.includes("--experimental-vm-modules");
export function validateImporter(callback) {
    if (callback !== undefined && callback !== USE_MAIN_CONTEXT_DEFAULT_LOADER)
        validateFunction(callback, "options.importModuleDynamically");
    return callback;
}
function missing() {
    throw codedError(
        "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING",
        "A dynamic import callback was not specified."
    );
}
function disabled() {
    throw codedError(
        "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG",
        "A dynamic import callback was invoked without --experimental-vm-modules"
    );
}
export function importer(callback, referrer) {
    if (callback === undefined) return missing;
    if (callback === USE_MAIN_CONTEXT_DEFAULT_LOADER)
        return (specifier, attributes) => runtime.importMain(specifier, attributes);
    if (!enabled) return disabled;
    return async (specifier, attributes) => {
        const value = await callback(
            specifier,
            referrer(),
            Object.assign(Object.create(null), attributes),
            "evaluation"
        );
        if (modules.has(value)) {
            if (value.status === "errored") throw value.error;
            return value.namespace;
        }
        if (
            Object.prototype.toString.call(value) === "[object Module]" &&
            Object.getPrototypeOf(value) === null
        )
            return value;
        throw codedError(
            "ERR_VM_MODULE_NOT_MODULE",
            "Provided module is not an instance of Module"
        );
    };
}
