(function registerUtilTypes() {
"use strict";

// `node:util/types` is the same object as `require("node:util").types` in
// Node. The predicate implementations live beside util.inspect so the default
// object, CommonJS require, and ESM named exports cannot drift.

const register = globalThis.__njs_register_builtin;
const getBuiltin = globalThis.__njs_get_builtin;
if (typeof register !== "function" || typeof getBuiltin !== "function") {
    throw new Error("nanojs:node:util/types requires the built-in registry");
}

const util = getBuiltin("node:util");
if (!util || typeof util !== "object" || !util.types) {
    throw new Error("nanojs:node:util/types requires node:util.types");
}

register("node:util/types", util.types);
})();
