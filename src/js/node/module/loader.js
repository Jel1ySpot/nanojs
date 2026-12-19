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
        source: format === "commonjs" ? null : source,
    };
}
export async function createLoader(modules) {
    for (const module of modules) await module.initialize?.();
    const hooks = { resolve: [], load: [] };
    for (const mod of modules.reverse())
        for (const type of ["resolve", "load"])
            if (typeof mod[type] === "function") hooks[type].push(mod[type]);
    return async function dispatch(type, name, base) {
        const chain = hooks[type];
        if (!chain.length) return;
        const resolving = type === "resolve";
        const context = resolving
            ? {
                  parentURL: path.isAbsolute(base) ? urls.pathToFileURL(base).href : base,
                  conditions: importConditions.slice(),
                  importAttributes: {},
              }
            : { importAttributes: {} };
        async function next(index, input, ctx) {
            if (index === chain.length) return (resolving ? resolve : load)(input, ctx);
            let called = false;
            const result = await chain[index](input, ctx, (value, extra) => {
                called = true;
                return next(index + 1, value, extra ? { ...ctx, ...extra } : ctx);
            });
            if (!called && !result?.shortCircuit)
                throw codedError(
                    "ERR_LOADER_CHAIN_INCOMPLETE",
                    type + " hook did not call next or signal a short circuit"
                );
            return result;
        }
        const result = await next(0, name, context);
        if (resolving) {
            if (typeof result?.url !== "string" || !urls.URL.canParse(result.url))
                throw codedError(
                    "ERR_INVALID_RETURN_PROPERTY_VALUE",
                    "resolve must return an absolute URL"
                );
            return result.url;
        }
        if (result?.source == null || result.format === "commonjs" || result.format === "json")
            return;
        if (result.format !== "module")
            throw codedError(
                "ERR_UNKNOWN_MODULE_FORMAT",
                "Unsupported loader format: " + result.format
            );
        return typeof result.source === "string"
            ? result.source
            : codec.decodeBytes(result.source, "utf8");
    };
}
