import runtime from "njs:native/runtime";
import { defineGlobal, lazyGlobal } from "./globals.js";
import process from "./node/process.js";
import { builtinModules, getBuiltinModule } from "./registry.js";

defineGlobal("global", globalThis, true);
lazyGlobal("Buffer", () => runtime.load("node/buffer.js").Buffer);
defineGlobal("process", process);
if (runtime.web) lazyGlobal("console", () => getBuiltinModule("console"));
if (runtime.inlineBuiltins) {
    for (const name of builtinModules) {
        if (!name.includes("/") && !name.startsWith("_") && !(name in globalThis))
            lazyGlobal(name, () => getBuiltinModule(name));
    }
}
