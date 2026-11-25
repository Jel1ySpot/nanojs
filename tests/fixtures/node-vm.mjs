import vm from "node:vm";
import { createRequire } from "node:module";

function expectThrow(callback, label) {
    try {
        callback();
    } catch (error) {
        return error;
    }
    throw new Error("expected " + label + " to throw");
}

function check(condition, message) {
    if (!condition) throw new Error(message);
}

const sandbox = { value: 2, nested: { count: 3 } };
const context = vm.createContext(sandbox);
check(vm.isContext(context), "createContext should register a context");
check(vm.isContext(sandbox), "sandbox identity should be the context object");
check(!vm.isContext({}), "plain object should not be a context");
check(vm.createContext(context) === context, "createContext is idempotent");

check(vm.runInContext("value + nested.count", context) === 5, "sandbox globals");
check(vm.runInContext("globalThis.added = value + nested.count; added", context) === 5, "global assignment");
check(sandbox.added === 5, "new global should sync back to sandbox");

sandbox.value = 10;
check(vm.runInContext("value", context) === 10, "sandbox updates should be visible");
delete sandbox.added;
check(vm.runInContext("typeof added", context) === "undefined", "sandbox deletes should be visible");

vm.runInContext("delete globalThis.value;", context);
check(!Object.prototype.hasOwnProperty.call(sandbox, "value"), "deleted global should leave the sandbox");

globalThis.__vmMainProbe = 41;
check(vm.runInContext("typeof __vmMainProbe", context) === "undefined", "main globals must not leak into the sandbox");
check(vm.runInContext("typeof process", context) === "undefined", "Node globals must not leak into the sandbox");
check(vm.runInThisContext("1 + 2") === 3, "runInThisContext should run in the main realm");
vm.runInThisContext("globalThis.__vmMainProbe = 42;");
check(globalThis.__vmMainProbe === 42, "runInThisContext should write main globals");

const first = vm.createContext({ marker: 1 });
const second = vm.createContext({ marker: 2 });
check(vm.runInContext("marker", first) === 1, "first context isolation");
check(vm.runInContext("marker", second) === 2, "second context isolation");

sandbox.value = 10;
const doubled = vm.runInContext("(value) => value * 2", context);
check(doubled(21) === 42, "functions returned from a context should remain callable");
const script = new vm.Script("value * 2", { filename: "double.vm.js" });
check(script.runInNewContext({ value: 21 }) === 42, "Script.runInNewContext");
check(script.runInContext(context) === 20, "Script.runInContext sees sandbox value");

const syntax = expectThrow(
    () => new vm.Script("var =", { filename: "broken.vm.js" }),
    "syntax error",
);
check(syntax.name === "SyntaxError", "syntax error name: " + syntax.name);
check(
    String(syntax.message).includes("broken.vm.js") ||
        String(syntax.stack).includes("broken.vm.js"),
    "syntax error should mention its filename",
);

const runtimeError = expectThrow(
    () => vm.runInNewContext("throw new Error('vm boom')", {}, { filename: "boom.vm.js" }),
    "runtime error",
);
check(runtimeError.message === "vm boom", "runtime error message");
check(String(runtimeError.stack).includes("boom.vm.js"), "runtime error stack filename");

const lineError = expectThrow(
    () => vm.runInNewContext("throw new Error('line')", {}, {
        filename: "line.vm.js",
        lineOffset: 10,
    }),
    "line-offset error",
);
check(
    String(lineError.stack).includes("line.vm.js:11"),
    "lineOffset should shift the stack line: " + lineError.stack,
);

const timeout = expectThrow(
    () => vm.runInNewContext("while (true) {}", {}, { timeout: 40 }),
    "timeout",
);
check(timeout.code === "ERR_SCRIPT_EXECUTION_TIMEOUT", "timeout error code: " + timeout.code);
check(vm.runInNewContext("6 * 7", {}) === 42, "vm should recover after a timeout");

const nonContext = expectThrow(
    () => vm.runInContext("1", {}),
    "non-context object",
);
check(nonContext.code === "ERR_INVALID_ARG_TYPE", "non-context error code");

const require = createRequire(import.meta.url);
check(require("vm") === vm, "CJS require('vm') identity");
check(require("node:vm") === vm, "CJS require('node:vm') identity");

const dynamic = await import("node:vm");
check(dynamic.default === vm, "ESM default identity");
check(dynamic.Script === vm.Script, "ESM named Script identity");
check(dynamic.compileFunction === vm.compileFunction, "ESM named compileFunction identity");

check(typeof vm.constants.DONT_CONTEXTIFY === "symbol", "DONT_CONTEXTIFY constant");
check(
    typeof vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER === "symbol",
    "USE_MAIN_CONTEXT_DEFAULT_LOADER constant",
);

const plainContext = vm.createContext({ factor: 3 });
const compiled = vm.compileFunction("return factor * value", ["value"], {
    parsingContext: plainContext,
    filename: "compiled.vm.js",
});
check(compiled(4) === 12, "compileFunction parsingContext");
const extended = vm.compileFunction("return value", ["value"], {
    parsingContext: plainContext,
    contextExtensions: [{ name: "helper", value: 10 }],
});
check(extended(1) === 1, "compileFunction contextExtensions");
check(vm.runInContext("typeof helper", plainContext) === "undefined",
    "contextExtensions do not persist");

const bare = vm.createContext(vm.constants.DONT_CONTEXTIFY);
check(vm.isContext(bare), "DONT_CONTEXTIFY is a context");
check(vm.runInContext("1 + 2", bare) === 3, "DONT_CONTEXTIFY evaluates");
vm.runInContext("globalThis.bareValue = 9;", bare);
check(vm.runInContext("bareValue", bare) === 9, "DONT_CONTEXTIFY global persists");
check(vm.createScript("6 * 7").runInThisContext() === 42, "createScript");

const memory = await vm.measureMemory({ mode: "summary" });
check(typeof memory.total.jsMemoryEstimate === "number", "measureMemory estimate");
check(Array.isArray(memory.total.jsMemoryRange) && memory.total.jsMemoryRange.length === 2,
    "measureMemory range");
check(Array.isArray(memory.other), "measureMemory other list");
let badMode = null;
try {
    await vm.measureMemory({ mode: "nope" });
} catch (error) {
    badMode = error;
}
check(badMode && badMode.code === "ERR_INVALID_ARG_VALUE", "measureMemory mode validation");

process.stdout.write("node-vm ok\n");
