import { invalidArgValue } from "./errors.js";
import { path, cjsMakeRequire } from "../core.js";
import urlModule from "./url.js";
import { builtinModules, isBuiltin } from "../registry.js";

function createRequire(filename) {
    let target = filename;
    if (typeof target !== "string" || !path.isAbsolute(target)) {
        try {
            target = urlModule.fileURLToPath(filename);
        } catch (error) {
            if (!(error instanceof TypeError || error instanceof URIError)) throw error;
            throw invalidArgValue(
                "filename",
                filename,
                "must be a file URL object, file URL string, or absolute path string"
            );
        }
    }
    if (target.endsWith("/") || target.endsWith(path.sep)) target += ".nanojs-createRequire.js";
    target = path.normalize(target);
    return cjsMakeRequire(target, path.dirname(target));
}

function Module(id = "", parent = null) {
    // Node's `Module` is an ordinary function, not a class: calling it without
    // `new` returns undefined instead of throwing.
    if (!(this instanceof Module)) return undefined;
    this.id = id;
    this.path = id ? path.dirname(id) : ".";
    Object.defineProperty(this, "exports", {
        value: {},
        configurable: true,
        enumerable: true,
        writable: true,
    });
    this.filename = null;
    this.loaded = false;
    this.children = [];
    this.parent = parent || null;
    this.paths = [];
}

Module.prototype.require = function require(specifier) {
    if (!this.filename) return cjsMakeRequire(this.id, this.path)(specifier);
    return createRequire(this.filename)(specifier);
};

// `require("module")` returns the constructor itself in Node, so the shared
// built-in object is the `Module` function rather than a plain namespace.
Module.createRequire = createRequire;
Module.isBuiltin = isBuiltin;
Module.builtinModules = builtinModules;

export default Module;
