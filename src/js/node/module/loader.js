import runtime from "njs:native/runtime";
export { resolveURL };
import urls from "../url.js";
import { path, cjsHooks } from "../../core.js";
import { resolveBuiltin, getBuiltin } from "../../registry.js";
import { resolveURL, dataSource } from "./import_meta.js";
import { importConditions, isModule } from "./resolution.js";
import { codedError } from "../errors.js";
import codec from "../../codec.js";

function resolve(specifier, context) {
    const builtin = resolveBuiltin(specifier);
    if (builtin) return { url: builtin };
    return { url: resolveURL(specifier, context.parentURL) };
}
export function sourceText(source) {
    if (typeof source === "string") return source;
    if (source instanceof ArrayBuffer) source = new Uint8Array(source);
    else if (ArrayBuffer.isView(source))
        source = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    else
        throw codedError(
            "ERR_INVALID_RETURN_PROPERTY_VALUE",
            "load must return source text or bytes"
        );
    return codec.decodeBytes(source, "utf8");
}
export function load(url, context) {
    if (url.startsWith("node:") || resolveBuiltin(url))
        return { format: context.format ?? "builtin" };
    if (url.startsWith("data:"))
        return { format: context.format ?? "module", source: dataSource(url) };
    if (!url.startsWith("file:"))
        throw codedError("ERR_UNSUPPORTED_ESM_URL_SCHEME", "No default loader for " + url);
    const filename = urls.fileURLToPath(url);
    const kind = cjsHooks.packageKind?.(filename);
    if (kind != null) return { format: context.format ?? ["module", "commonjs", "json"][kind] };
    if (path.extname(filename) === ".njc") return { format: context.format };
    const source = getBuiltin("fs").readFileSync(filename);
    const format =
        context.format ??
        (filename.endsWith(".json")
            ? "json"
            : filename.endsWith(".cjs") ||
                ((filename.endsWith(".js") || !path.extname(filename)) &&
                    !isModule(filename, cjsHooks.moduleSyntax(sourceText(source))))
              ? "commonjs"
              : "module");
    return { format, source };
}
function contextFor(type, serialized) {
    const { base, ...extra } = JSON.parse(serialized);
    const context = { conditions: importConditions.slice(), ...extra };
    if (type === "resolve" && base)
        context.parentURL = path.isAbsolute(base) ? urls.pathToFileURL(base).href : base;
    return context;
}
export function checkChain(type, called, result) {
    if (!called && !result?.shortCircuit)
        throw codedError(
            "ERR_LOADER_CHAIN_INCOMPLETE",
            type + " hook did not call next or signal a short circuit"
        );
    return result;
}
function encode(type, result, original) {
    if (type === "resolve") {
        if (typeof result?.url !== "string" || !urls.URL.canParse(result.url))
            throw codedError(
                "ERR_INVALID_RETURN_PROPERTY_VALUE",
                "resolve must return an absolute URL"
            );
        const { url, format, importAttributes } = result;
        return JSON.stringify({ url, format, importAttributes });
    }
    if (result?.format == null && result?.source == null) return;
    const format = result.format;
    if (!["module", "commonjs", "json", "builtin"].includes(format))
        throw codedError("ERR_UNKNOWN_MODULE_FORMAT", "Unsupported loader format: " + format);
    const source = result.source == null ? undefined : sourceText(result.source);
    return JSON.stringify({
        format,
        source,
        shortCircuit: result.shortCircuit,
        fromDisk: format === "commonjs" && original !== undefined && source === original,
    });
}

// Preserve the original file text across both chains, including a hook
// returning a shallow copy or mutating the Buffer obtained from nextLoad.
function downstream(type, input, context, chain, encoded) {
    const result =
        encoded == null
            ? (type === "resolve" ? resolve : load)(input, context)
            : JSON.parse(encoded);
    if (
        type === "load" &&
        input === chain.url &&
        result.format === "commonjs" &&
        (encoded == null || result.fromDisk) &&
        result.source != null
    )
        chain.original = sourceText(result.source);
    if (encoded != null) delete result.fromDisk;
    return result;
}
export function runSync(hooks, type, name, context, last) {
    function next(i, input, ctx) {
        if (i < 0) return last(input, ctx);
        let called = false;
        const result = hooks[i][type](input, ctx, (value, extra) => {
            called = true;
            return next(i - 1, value, extra ? { ...ctx, ...extra } : ctx);
        });
        if (typeof result?.then === "function")
            throw codedError("ERR_INVALID_RETURN_VALUE", type + " hook must return synchronously");
        return checkChain(type, called, result);
    }
    return next(hooks.length - 1, name, context);
}
export function installSync(resolveHooks, loadHooks) {
    runtime.setHook("esmHooks", (type, name, base) => {
        const hooks = type === "resolve" ? resolveHooks : loadHooks;
        if (!hooks.length) return cjsHooks.loaderNext?.(type, name, base);
        const chain = { url: name };
        const result = runSync(hooks, type, name, contextFor(type, base), (input, ctx) =>
            downstream(
                type,
                input,
                ctx,
                chain,
                cjsHooks.loaderNext?.(type, input, JSON.stringify(ctx))
            )
        );
        return encode(type, result, chain.original);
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
        const info = { url: name };
        async function next(index, input, ctx) {
            if (index === chain.length) return downstream(type, input, ctx, info);
            let called = false;
            const result = await chain[index](input, ctx, (value, extra) => {
                called = true;
                return next(index + 1, value, extra ? { ...ctx, ...extra } : ctx);
            });
            return checkChain(type, called, result);
        }
        return encode(type, await next(0, name, contextFor(type, base)), info.original);
    };
}
