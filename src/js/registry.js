import bridge from "njs:native/registry";
import runtime from "njs:native/runtime";
// Per-realm records. The catalog controls availability independently of
// evaluation. QuickJS caches the implementation module, including failures.
import { cjsHooks } from "./core.js";

const { catalog, load, sync } = bridge;
const records = new Map();
const own = Object.hasOwn;
const keys = Object.keys;
export const moduleLoadList = [];
export const builtinModules = Object.freeze(catalog.filter((s) => s.enabled).map((s) => s.name));

for (const spec of catalog) {
    const record = { spec, value: undefined, keys: null, facade: false };
    records.set(spec.name, record);
    records.set(spec.id, record);
}

export function isBuiltin(name) {
    return records.get(name)?.spec.enabled === true;
}

function initialize(record) {
    if (record.value === undefined) {
        const { entry, binding, id } = record.spec;
        const value = load(entry)[binding];
        if (value === undefined) throw new Error("Missing builtin export: " + id);
        record.value = value;
        moduleLoadList.push("NativeModule " + (id.startsWith("node:") ? id.slice(5) : id));
    }
    return record.value;
}

// Internal consumers may load objects during bootstrap. Only a public load
// snapshots the export names.
export function loadedBuiltin(id) {
    return records.get(id)?.value;
}
export function getBuiltin(id) {
    const record = records.get(id);
    if (!record?.spec.enabled) throw new Error("Unavailable builtin: " + id);
    return initialize(record);
}

export function publicRecord(id) {
    const record = records.get(id);
    if (!record?.spec.enabled) throw new Error("Unavailable builtin: " + id);
    if (record.keys === null) {
        const value = initialize(record);
        record.keys = keys(value).filter((key) => key !== "default");
        record.read = (key) => (own(value, key) ? value[key] : undefined);
    }
    return record;
}

export function resolveBuiltin(name) {
    const spec = records.get(name)?.spec;
    if (!spec) return null;
    if (!spec.enabled) {
        const error = new Error("Node built-in '" + spec.id + "' requires the async-io feature");
        error.code = "ERR_NANOJS_UNAVAILABLE";
        throw error;
    }
    return spec.id;
}

export function tryBuiltin(name) {
    if (resolveBuiltin(name)) return publicRecord(name).value;
    if (runtime.node && name.startsWith("node:")) {
        const error = new Error("No such built-in module: " + name);
        error.code = "ERR_UNKNOWN_BUILTIN_MODULE";
        throw error;
    }
    return null;
}
cjsHooks.resolveBuiltin = resolveBuiltin;
cjsHooks.tryBuiltin = tryBuiltin;

export function getBuiltinModule(id) {
    if (typeof id !== "string") {
        const error = new TypeError("The 'id' argument must be a string");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    return isBuiltin(id) ? publicRecord(id).value : undefined;
}

export function syncBuiltinESMExports() {
    for (const { id } of catalog) {
        const record = records.get(id);
        if (record.facade) sync(id, record.value);
    }
}
