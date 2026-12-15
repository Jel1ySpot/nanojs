import { codedError } from "./errors.js";
import bridge from "njs:native/registry";
import { path, cjsMakeRequire } from "../core.js";
import urlClasses from "../url.js";
import { builtinModules, isBuiltin } from "../registry.js";

const { URL } = urlClasses;
const { fileUrlToPath: nativeFileUrlToPath } = bridge;

function createRequireError(code, message) {
    return codedError(code, message, TypeError);
}

function fileUrlToPath(href) {
    const result = nativeFileUrlToPath(String(href));
    if (!result || result.ok !== true) {
        const code =
            result && typeof result.code === "string" ? result.code : "ERR_INVALID_ARG_VALUE";
        const message =
            result && typeof result.message === "string"
                ? result.message
                : "filename must be a file URL";
        throw createRequireError(code, message);
    }
    return result.path;
}

const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function createRequire(filename) {
    let target;
    if (typeof filename === "string") {
        if (filename.startsWith("/")) {
            target = filename;
        } else if (URL_SCHEME.test(filename)) {
            target = fileUrlToPath(filename);
        } else {
            throw createRequireError(
                "ERR_INVALID_ARG_VALUE",
                "The argument 'filename' must be an absolute path or a file URL"
            );
        }
    } else if (filename instanceof URL) {
        target = fileUrlToPath(filename.href);
    } else {
        throw createRequireError(
            "ERR_INVALID_ARG_TYPE",
            "The argument 'filename' must be a string or URL"
        );
    }
    if (target.includes("\0")) {
        throw createRequireError(
            "ERR_INVALID_ARG_VALUE",
            "The argument 'filename' must not contain null bytes"
        );
    }
    if (target.endsWith("/")) target += ".nanojs-createRequire.js";
    return cjsMakeRequire(target, path.dirname(target));
}

function Module(id = "", parent = null) {
    // Node's `Module` is an ordinary function, not a class: calling it without
    // `new` returns undefined instead of throwing.
    if (!(this instanceof Module)) return undefined;
    this.id = id;
    this.path = id ? path.dirname(id) : ".";
    this.exports = {};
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
