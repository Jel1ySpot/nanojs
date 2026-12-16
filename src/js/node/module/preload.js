import Module from "../module_base.js";
import { cjsMakeRequire } from "../../core.js";
import { nodeModulePaths } from "./resolution.js";

let parent;
export function preloadParent(filename) {
    return parent?.source === filename ? parent.module : undefined;
}
export function isPreloading() {
    return parent !== undefined;
}
export function preload(filename, cwd, names) {
    const module = new Module("internal/preload");
    module.paths = nodeModulePaths(cwd);
    const require = cjsMakeRequire(filename, cwd);
    parent = { source: filename, module };
    try {
        for (const name of names) require(name);
    } finally {
        parent = undefined;
    }
}
