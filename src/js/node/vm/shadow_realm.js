import { createContext, DONT_CONTEXTIFY } from "./context.js";
import { SourceTextModule } from "./modules.js";
import vm from "../vm.js";
import { getBuiltin } from "../../registry.js";
import urls from "../url.js";
import { path } from "../../core.js";

// Construct callable wrappers in the destination realm, never exposing the source function.
const wrapperSource = `(function makeWrapper(target, wrap, unwrap) {
    "use strict";
    const wrapper = {
        wrapped(...args) {
            try {
                return wrap(Reflect.apply(target, unwrap(this), args.map(unwrap)));
            } catch (error) {
                throw new TypeError(String(error));
            }
        },
    }.wrapped;
    Object.defineProperties(wrapper, {
        name: { value: target.name, configurable: true },
        length: { value: target.length, configurable: true },
    });
    return wrapper;
})`;
const makeWrapper = vm.runInThisContext(wrapperSource);
function bridge(inner) {
    const copy = (value, make, forward, back) => {
        if (typeof value === "function") return make(value, forward, back);
        if (value !== null && typeof value === "object")
            throw new TypeError(
                "Only primitives and callable values can cross a ShadowRealm boundary"
            );
        return value;
    };
    const into = (value) => copy(value, inner, into, out);
    const out = (value) => copy(value, makeWrapper, out, into);
    return out;
}
function resolve(name, base) {
    if (name.startsWith("node:")) throw new TypeError("No such built-in module: " + name);
    if (!/^(?:file:|\/|\.{1,2}\/)/.test(name))
        throw new TypeError("Cannot find package '" + name + "'");
    return new urls.URL(name, base).href;
}
export class ShadowRealm {
    #context = createContext(DONT_CONTEXTIFY);
    #modules = new Map();
    #evaluate;
    #wrap;
    #linking = Promise.resolve();
    constructor() {
        const context = this.#context;
        delete context.console;
        const init = vm.runInContext(
            `(()=>{
 Error.prepareStackTrace=(error,frames)=>String(error)+frames.map(frame=>'\\n    at '+frame).join('');
 return {evaluate:function(source){return (0,eval)(source)},make:${wrapperSource}};
 })()`,
            context
        );
        this.#evaluate = init.evaluate;
        this.#wrap = bridge(init.make);
    }
    evaluate(source) {
        if (typeof source !== "string") throw new TypeError("ShadowRealm source must be a string");
        let value;
        try {
            value = Reflect.apply(this.#evaluate, undefined, [source]);
        } catch (error) {
            if (error instanceof this.#context.SyntaxError) throw new SyntaxError(error.message);
            throw new TypeError("ShadowRealm evaluate threw (" + String(error) + ")");
        }
        return this.#wrap(value);
    }
    #module(url) {
        if (!this.#modules.has(url)) {
            const source = getBuiltin("fs").readFileSync(urls.fileURLToPath(url), "utf8");
            const module = new SourceTextModule(source, {
                identifier: url,
                context: this.#context,
                initializeImportMeta(meta) {
                    meta.url = url;
                },
            });
            this.#modules.set(url, module);
        }
        return this.#modules.get(url);
    }
    async importValue(specifier, exportName) {
        if (typeof exportName !== "string") throw new TypeError("Export name must be a string");
        try {
            const base = urls.pathToFileURL(path.join(process.cwd(), "[shadow]")).href;
            const module = this.#module(resolve(String(specifier), base));
            const link = this.#linking.then(() => {
                if (module.status === "unlinked")
                    return module.link((name, parent) =>
                        this.#module(resolve(name, parent.identifier))
                    );
            });
            this.#linking = link.catch(() => undefined);
            await link;
            await module.evaluate();
            if (!Object.hasOwn(module.namespace, exportName))
                throw new TypeError("Unknown export " + exportName);
            return this.#wrap(module.namespace[exportName]);
        } catch (error) {
            throw new TypeError(String(error));
        }
    }
}
