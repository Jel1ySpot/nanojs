import runtime from "njs:native/runtime";
import { cjsHooks, path } from "../../core.js";
import { resolveBuiltin } from "../../registry.js";
import { codedError, invalidArgValue, invalidArgType } from "../errors.js";
import { validateBoolean, validateObject } from "../validators.js";
import stack from "njs:native/stack";
import { resolveRequest, isModule } from "../module/resolution.js";
import urls from "../url.js";

const records = new Map();
const pending = new Map();
let sequence = 0;
function targets(specifier) {
    const builtin = resolveBuiltin(specifier);
    if (builtin) return [builtin];
    if (specifier.startsWith("file:")) specifier = urls.fileURLToPath(specifier);
    const parent = stack.capture
        ? stack.capture(20, false).find((frame) => path.isAbsolute(frame.scriptName ?? ""))
              ?.scriptName
        : stack.scriptFilename();
    const directory = parent ? path.dirname(parent) : process.cwd();
    const esm = resolveRequest(specifier, directory, undefined, true);
    if (path.isAbsolute(specifier) || specifier.startsWith(".")) return [esm];
    try {
        const cjs = resolveRequest(specifier, directory);
        return cjs === esm ? [esm] : [esm, cjs];
    } catch (error) {
        if (!["MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED"].includes(error.code))
            throw error;
        return [esm];
    }
}
function common(record) {
    if (record.cache && Object.hasOwn(record, "value")) return record.value;
    const value = record.hasDefault ? record.readDefault() : {};
    if (record.keys.length && (value === null || !["object", "function"].includes(typeof value)))
        throw new Error(
            "Cannot create mock because named exports cannot be applied to the provided default export."
        );
    for (const key of record.keys) value[key] = record.named[key];
    if (record.cache) record.value = value;
    return value;
}
function resolveModule(id, type) {
    const record = records.get(id);
    if (!record) return;
    if (id.endsWith(".json") && type !== "json")
        throw codedError(
            "ERR_IMPORT_ATTRIBUTE_MISSING",
            "Module needs an import attribute of type: json",
            TypeError
        );
    if (record.cache && record.url) return record.url;
    const url = "njs:mock:" + ++sequence;
    pending.set(url, { record, id });
    if (record.cache) record.url = url;
    return url;
}
function loadModule(url) {
    const { record, id } = pending.get(url);
    pending.delete(url);
    const values = Object.create(null);
    const esm = id.endsWith(".mjs") || (id.endsWith(".js") && isModule(id));
    if (esm) {
        if (record.hasDefault) values.default = record.readDefault();
    } else {
        values.default = common(record);
        if (!id.endsWith(".json")) values["module.exports"] = values.default;
    }
    for (const key of record.keys) values[key] = esm ? record.named[key] : values.default[key];
    return values;
}
export function mockModule(specifier, options = {}) {
    if (specifier instanceof urls.URL) specifier = specifier.href;
    if (typeof specifier !== "string")
        throw invalidArgType("specifier", ["string", "URL"], specifier);
    validateObject(options, "options");
    const { cache = false, namedExports, exports } = options;
    validateBoolean(cache, "options.cache");
    if (namedExports !== undefined) validateObject(namedExports, "options.namedExports");
    if (exports !== undefined) {
        validateObject(exports, "options.exports");
        for (const key of ["namedExports", "defaultExport"])
            if (Object.hasOwn(options, key))
                throw invalidArgValue(
                    "options.exports",
                    exports,
                    "cannot be used with 'options." + key + "'"
                );
    }
    const ids = targets(specifier);
    if (ids.some((id) => records.has(id)))
        throw codedError(
            "ERR_INVALID_STATE",
            "Invalid state: Cannot mock '" + specifier + "'. The module is already mocked."
        );
    const named = exports ?? namedExports ?? {};
    const record = {
        cache,
        named,
        keys: Object.keys(named).filter((key) => key !== "default"),
        hasDefault: exports
            ? Object.hasOwn(exports, "default")
            : Object.hasOwn(options, "defaultExport"),
        readDefault: () => (exports ? exports.default : options.defaultExport),
    };
    if (!records.size) {
        cjsHooks.moduleMocks = records;
        runtime.setHook("mockResolve", resolveModule);
        runtime.setHook("mockLoad", loadModule);
    }
    record.require = () => common(record);
    for (const id of ids) records.set(id, record);
    return {
        restore() {
            for (const id of ids) if (records.get(id) === record) records.delete(id);
            if (!records.size) cjsHooks.moduleMocks = undefined;
        },
    };
}
