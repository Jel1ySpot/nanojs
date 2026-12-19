import runtime from "njs:native/runtime";
export { resolveURL };
import urls from "../url.js";
import { path, cjsHooks } from "../../core.js";
import { resolveBuiltin, getBuiltin } from "../../registry.js";
import { resolveURL } from "./import_meta.js";
import { importConditions, isModule } from "./resolution.js";
import { codedError } from "../errors.js";
import codec from "../../codec.js";

function resolve(specifier, context) {
    const builtin = resolveBuiltin(specifier);
    if (builtin) return { url: builtin };
    return { url: resolveURL(specifier, context.parentURL) };
}
function load(url) {
    if (url.startsWith("node:")) return { format: "builtin" };
    if (!url.startsWith("file:")) return { format: "module" };
    const filename = urls.fileURLToPath(url);
    const kind = cjsHooks.packageKind?.(filename);
    if (kind != null) return { format: ["module", "commonjs", "json"][kind] };
    const source = getBuiltin("fs").readFileSync(filename);
    const format = filename.endsWith(".json")
        ? "json"
        : filename.endsWith(".cjs") ||
            ((filename.endsWith(".js") || !path.extname(filename)) &&
                !isModule(filename, cjsHooks.moduleSyntax(codec.decodeBytes(source, "utf8"))))
          ? "commonjs"
          : "module";
    return {
        format,
        source,
    };
}
function contextFor(type, serialized) {
    const { base, ...extra } = JSON.parse(serialized);
    const context = { conditions: importConditions.slice(), ...extra };
    if (type === "resolve" && base)
        context.parentURL = path.isAbsolute(base) ? urls.pathToFileURL(base).href : base;
    return context;
}
function checkChain(type, called, result) {
    if (!called && !result?.shortCircuit)
        throw codedError(
            "ERR_LOADER_CHAIN_INCOMPLETE",
            type + " hook did not call next or signal a short circuit"
        );
    return result;
}
function encode(type, result) {
    if (type === "resolve") {
        if (typeof result?.url !== "string" || !urls.URL.canParse(result.url))
            throw codedError(
                "ERR_INVALID_RETURN_PROPERTY_VALUE",
                "resolve must return an absolute URL"
            );
        return result.url;
    }
    if (result?.format === "builtin" || (result?.source == null && !result?.format)) return;
    if (!["module", "commonjs", "json"].includes(result.format))
        throw codedError(
            "ERR_UNKNOWN_MODULE_FORMAT",
            "Unsupported loader format: " + result.format
        );
    if (result.source == null) return result.format;
    const source =
        typeof result.source === "string"
            ? result.source
            : codec.decodeBytes(result.source, "utf8");
    return result.format + "\n" + source;
}

export function installSync(resolveHooks, loadHooks) {
    // A require() hook can turn a CommonJS file into ESM. Supply that
    // one result to the synchronous import without running its hooks twice.
    let pending;
    cjsHooks.requireTransformed = (filename, result) => {
        const previous = pending;
        pending = { filename, url: urls.pathToFileURL(filename).href, result };
        try {
            return cjsHooks.requireEsm(filename);
        } finally {
            pending = previous;
        }
    };
    runtime.setHook("esmHooks", (type, name, base) => {
        if (
            pending &&
            type === "resolve" &&
            name === pending.filename &&
            JSON.parse(base).base === ""
        )
            return pending.url;
        if (pending && type === "load" && name === pending.url) return encode(type, pending.result);
        const hooks = type === "resolve" ? resolveHooks : loadHooks;
        if (!hooks.length) return cjsHooks.loaderNext?.(type, name, base);
        function next(i, input, ctx) {
            if (i < 0) {
                const encoded = cjsHooks.loaderNext?.(type, input, JSON.stringify(ctx));
                if (encoded == null) return (type === "resolve" ? resolve : load)(input, ctx);
                if (type === "resolve") return { url: encoded };
                const split = encoded.indexOf("\n");
                return split < 0
                    ? { format: encoded }
                    : { format: encoded.slice(0, split), source: encoded.slice(split + 1) };
            }
            let called = false;
            const result = hooks[i][type](input, ctx, (value, extra) => {
                called = true;
                return next(i - 1, value, extra ? { ...ctx, ...extra } : ctx);
            });
            if (typeof result?.then === "function")
                throw codedError(
                    "ERR_INVALID_RETURN_VALUE",
                    type + " hook must return synchronously"
                );
            return checkChain(type, called, result);
        }
        return encode(type, next(hooks.length - 1, name, contextFor(type, base)));
    });
}
export async function createLoader(modules, importHook) {
    const hooks = { resolve: [], load: [] };
    async function add(mod, data) {
        await mod.initialize?.(data);
        for (const type of ["resolve", "load"])
            if (typeof mod[type] === "function") hooks[type].unshift(mod[type]);
    }
    for (const module of modules) await add(module);
    return async function dispatch(type, name, base) {
        if (type === "register") return add(await importHook(name), JSON.parse(base).data);
        const chain = hooks[type];
        if (!chain.length) return;
        async function next(index, input, ctx) {
            if (index === chain.length) return (type === "resolve" ? resolve : load)(input, ctx);
            let called = false;
            const result = await chain[index](input, ctx, (value, extra) => {
                called = true;
                return next(index + 1, value, extra ? { ...ctx, ...extra } : ctx);
            });
            return checkChain(type, called, result);
        }
        return encode(type, await next(0, name, contextFor(type, base)));
    };
}
