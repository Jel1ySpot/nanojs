import vm from "node:vm";
import { createRequire } from "node:module";

function check(condition, message) {
    if (!condition) throw new Error(message);
}

function expectThrow(callback, label) {
    try {
        callback();
    } catch (error) {
        return error;
    }
    throw new Error(label + ": expected a synchronous throw");
}

async function expectReject(callback, label) {
    try {
        await callback();
    } catch (error) {
        return error;
    }
    throw new Error(label + ": expected a rejection");
}

function stackLocation(error, identifier) {
    const lines = String(error.stack).split("\n");
    const line = lines.find((entry) => entry.includes(identifier));
    if (!line) return null;
    const match = /:(\d+):(\d+)\)?\s*$/.exec(line);
    return match === null
        ? null
        : { line: Number(match[1]), column: Number(match[2]) };
}

// Constructor, identifier and context surface.
const implicit = new vm.SourceTextModule("export default 1;");
check(/^vm:module\(\d+\)$/.test(implicit.identifier), "default identifier");
check(implicit.context === undefined, "main module context is undefined");
check(implicit.status === "unlinked", "new module is unlinked");
check(implicit.dependencySpecifiers.length === 0, "no dependencies");

const explicit = new vm.SourceTextModule("export default 2;", {
    identifier: "explicit-id",
});
check(explicit.identifier === "explicit-id", "explicit identifier");

const sandbox = { tag: "sandbox", hits: 0 };
const context = vm.createContext(sandbox);
const inContext = new vm.SourceTextModule("export const value = tag;", {
    identifier: "context-id",
    context,
});
check(inContext.context === context, "context getter identity");

// Syntax errors come from the compiled module in the selected context.
const syntax = expectThrow(
    () => new vm.SourceTextModule("var =", { identifier: "broken-module.mjs" }),
    "syntax error",
);
check(syntax.name === "SyntaxError", "syntax error name: " + syntax.name);
check(typeof syntax.message === "string", "syntax error message");

// dependencySpecifiers follows source order, deduplicates, and covers
// re-exports while excluding dynamic import().
const specifiers = new vm.SourceTextModule(
    'import a from "./a.mjs"; import b from "./a.mjs";\n' +
        'export * from "./c.mjs";\n' +
        'export { x } from "./d.mjs";\n' +
        'const later = import("./dynamic.mjs");\n',
    { identifier: "specifiers-id" },
);
check(
    JSON.stringify(specifiers.dependencySpecifiers) ===
        JSON.stringify(["./a.mjs", "./c.mjs", "./d.mjs"]),
    "dependencySpecifiers: " + JSON.stringify(specifiers.dependencySpecifiers),
);

// Status gates.
const nsError = expectThrow(() => implicit.namespace, "namespace before link");
check(nsError.code === "ERR_VM_MODULE_STATUS", "namespace status code");
const errorGate = expectThrow(() => implicit.error, "error before failure");
check(errorGate.code === "ERR_VM_MODULE_STATUS", "error status code");
const evaluateGate = await expectReject(
    () => implicit.evaluate(),
    "evaluate before link",
);
check(evaluateGate.code === "ERR_VM_MODULE_STATUS", "evaluate status code");

// A simple graph, with an asynchronous linker, shared by two dependencies.
const depB = new vm.SourceTextModule("export const b = 2;", {
    identifier: "dep-b",
});
const depC = new vm.SourceTextModule(
    'import { b } from "dep-b"; export const c = b + 3;',
    { identifier: "dep-c" },
);
const root = new vm.SourceTextModule(
    'import { c } from "dep-c"; export const total = c + 1;',
    { identifier: "root" },
);
const linkerCalls = [];
await root.link(async (specifier, referencingModule) => {
    linkerCalls.push(referencingModule.identifier + ":" + specifier);
    await Promise.resolve();
    if (specifier === "dep-c") return depC;
    if (specifier === "dep-b") return depB;
    throw new Error("unexpected specifier " + specifier);
});
check(
    JSON.stringify(linkerCalls) ===
        JSON.stringify(["root:dep-c", "dep-c:dep-b"]),
    "linker order: " + JSON.stringify(linkerCalls),
);
check(root.status === "linked", "root linked");
check(depC.status === "linked", "dep-c linked");
check(depB.status === "linked", "dep-b linked");
check(typeof root.namespace === "object", "namespace after link");
await root.evaluate();
check(root.namespace.total === 6, "graph evaluation value");
check(root.status === "evaluated", "root evaluated");
check(depC.status === "evaluated", "dep-c evaluated");
check(depB.status === "evaluated", "dep-b evaluated");
check((await root.evaluate()) === undefined, "repeated evaluate resolves");

// A linked but not evaluated binding is in its temporal dead zone.
const linkedNamespace = new vm.SourceTextModule("export const x = 1;", {
    identifier: "linked-namespace",
});
await linkedNamespace.link(() => {});
const tdzError = expectThrow(
    () => linkedNamespace.namespace.x,
    "linked namespace TDZ",
);
check(tdzError.name === "ReferenceError", "TDZ error name: " + tdzError.name);
await linkedNamespace.evaluate();
check(linkedNamespace.namespace.x === 1, "linked namespace after evaluate");

const relink = await expectReject(
    () => root.link(() => {}),
    "relink evaluated module",
);
check(relink.code === "ERR_VM_MODULE_STATUS", "relink evaluated code");

const linkedOnce = new vm.SourceTextModule("export default 1;", {
    identifier: "linked-once",
});
await linkedOnce.link(() => {});
const relinkLinked = await expectReject(
    () => linkedOnce.link(() => {}),
    "relink linked module",
);
check(
    relinkLinked.code === "ERR_VM_MODULE_ALREADY_LINKED",
    "relink linked code",
);

// Top-level await in a module graph.
const tla = new vm.SourceTextModule(
    "export const value = await Promise.resolve(9);",
    { identifier: "tla-module" },
);
await tla.link(() => {});
await tla.evaluate();
check(tla.namespace.value === 9, "top-level await value");
check(tla.status === "evaluated", "top-level await status");

const tlaSandbox = { seed: 4 };
const tlaContext = vm.createContext(tlaSandbox);
const tlaSandboxModule = new vm.SourceTextModule(
    "export const value = await Promise.resolve(seed * 2);",
    { identifier: "sandbox-tla", context: tlaContext },
);
await tlaSandboxModule.link(() => {});
await tlaSandboxModule.evaluate();
check(tlaSandboxModule.namespace.value === 8, "sandbox top-level await value");
check(
    tlaSandboxModule.status === "evaluated",
    "sandbox top-level await status",
);

// Evaluation errors keep the exact error object and identifier.
const failing = new vm.SourceTextModule(
    'export const exported = 1;\nthrow new Error("vm module boom");',
    { identifier: "failing-module.mjs" },
);
await failing.link(() => {});
const failError = await expectReject(() => failing.evaluate(), "module throw");
check(failError.message === "vm module boom", "evaluation error message");
check(failing.status === "errored", "evaluation error status");
check(failing.error === failError, "module.error is the rejection");
check(
    failing.namespace.exported === 1,
    "namespace remains available after an evaluation error",
);
check(
    String(failError.stack).includes("failing-module.mjs"),
    "evaluation error stack identifier: " + failError.stack,
);
const failAgain = await expectReject(
    () => failing.evaluate(),
    "re-evaluate errored module",
);
check(failAgain === failError, "errored evaluation is stable");

const offset = new vm.SourceTextModule('\nthrow new Error("offset");', {
    identifier: "offset-module.mjs",
    lineOffset: 10,
    columnOffset: 3,
});
await offset.link(() => {});
const offsetError = await expectReject(
    () => offset.evaluate(),
    "offset module throw",
);
const offsetLocation = stackLocation(offsetError, "offset-module.mjs");
check(offsetLocation !== null, "offset module stack location");
check(offsetLocation.line === 12, "lineOffset in stack: " + offsetLocation.line);

const baseColumn = new vm.SourceTextModule('throw new Error("column");', {
    identifier: "base-column.mjs",
});
await baseColumn.link(() => {});
const baseColumnError = await expectReject(
    () => baseColumn.evaluate(),
    "base column throw",
);
const baseColumnLocation = stackLocation(baseColumnError, "base-column.mjs");
check(baseColumnLocation !== null, "base column stack location");

const shiftedColumn = new vm.SourceTextModule('throw new Error("column");', {
    identifier: "shifted-column.mjs",
    columnOffset: 10,
});
await shiftedColumn.link(() => {});
const shiftedColumnError = await expectReject(
    () => shiftedColumn.evaluate(),
    "shifted column throw",
);
const shiftedColumnLocation = stackLocation(
    shiftedColumnError,
    "shifted-column.mjs",
);
check(shiftedColumnLocation !== null, "shifted column stack location");
check(
    shiftedColumnLocation.column - baseColumnLocation.column === 10,
    "columnOffset shift: " +
        baseColumnLocation.column +
        " -> " +
        shiftedColumnLocation.column,
);

// Linker rejections set status/error and evaluating the failed module
// returns the same rejection.
const linkerFailure = new Error("linker rejected");
const failedLink = new vm.SourceTextModule('import "./missing.mjs";', {
    identifier: "failed-link",
});
const rejected = await expectReject(
    () => failedLink.link(() => Promise.reject(linkerFailure)),
    "linker rejection",
);
check(rejected === linkerFailure, "linker rejection propagates");
check(failedLink.status === "errored", "linker rejection status");
check(failedLink.error === linkerFailure, "linker rejection error");
const failedNamespace = expectThrow(
    () => failedLink.namespace,
    "namespace after link failure",
);
check(
    failedNamespace.code === "ERR_VM_MODULE_STATUS",
    "namespace after link failure code",
);
const failedLinkEvaluate = await expectReject(
    () => failedLink.evaluate(),
    "evaluate failed link",
);
check(
    failedLinkEvaluate.code === "ERR_VM_MODULE_STATUS",
    "failed link evaluation status code",
);

const okDependency = new vm.SourceTextModule(
    "globalThis.dependencyRan = 1; export const ok = 1;",
    { identifier: "ok-dependency" },
);
const badDependency = new vm.SourceTextModule(
    'throw new Error("dependency boom");',
    { identifier: "bad-dependency" },
);
const failingGraph = new vm.SourceTextModule(
    'import { ok } from "ok-dependency";\n' +
        'import "./bad-dependency";\n' +
        "export const value = ok;",
    { identifier: "failing-graph" },
);
await failingGraph.link((specifier) =>
    specifier === "ok-dependency" ? okDependency : badDependency,
);
const graphError = await expectReject(
    () => failingGraph.evaluate(),
    "dependency failure",
);
check(graphError.message === "dependency boom", "dependency failure message");
check(failingGraph.status === "errored", "root status after dependency failure");
check(
    badDependency.status === "errored",
    "bad dependency status: " + badDependency.status,
);
check(
    okDependency.status === "evaluated",
    "ok dependency status: " + okDependency.status,
);
check(
    failingGraph.error === graphError && badDependency.error === graphError,
    "dependency failure error identity",
);
check(globalThis.dependencyRan === 1, "dependency ran before failure");

// Invalid linker results and cross-context links produce the Node codes.
const notModule = new vm.SourceTextModule('import "./x.mjs";', {
    identifier: "not-module",
});
const notModuleError = await expectReject(
    () => notModule.link(() => ({})),
    "linker non-module",
);
check(notModuleError.code === "ERR_VM_MODULE_NOT_MODULE", "not-module code");
check(notModule.status === "errored", "not-module status");

const otherSandbox = { tag: "other" };
const otherContext = vm.createContext(otherSandbox);
const different = new vm.SourceTextModule('import "./x.mjs";', {
    identifier: "different-context",
});
const differentError = await expectReject(
    () =>
        different.link(
            () =>
                new vm.SourceTextModule("export default 1;", {
                    context: otherContext,
                }),
        ),
    "cross context link",
);
check(
    differentError.code === "ERR_VM_MODULE_DIFFERENT_CONTEXT",
    "different-context code",
);

// Cycles are a valid module graph.
const cycleA = new vm.SourceTextModule(
    'import { b } from "cycle-b"; export const a = 1;\n' +
        "export function readB() { return b; }",
    { identifier: "cycle-a" },
);
const cycleB = new vm.SourceTextModule(
    'import { a } from "cycle-a"; export const b = 2;\n' +
        "export function readA() { return a; }",
    { identifier: "cycle-b" },
);
await cycleA.link((specifier) => (specifier === "cycle-b" ? cycleB : cycleA));
check(cycleA.status === "linked", "cycle a linked");
check(cycleB.status === "linked", "cycle b linked");
await cycleA.evaluate();
check(cycleA.namespace.readB() === 2, "cycle reads b");
check(cycleB.namespace.readA() === 1, "cycle reads a");

// Two isolated vm contexts can own independent module graphs; module global
// writes synchronize back only to their own sandbox.
const firstSandbox = { tag: "first", value: 1 };
const secondSandbox = { tag: "second", value: 2 };
const firstContext = vm.createContext(firstSandbox);
const secondContext = vm.createContext(secondSandbox);

const firstDep = new vm.SourceTextModule(
    "export const label = tag + ':dep';",
    { identifier: "first-dep", context: firstContext },
);
const firstMain = new vm.SourceTextModule(
    'import { label } from "./dep"; export const out = label;\n' +
        "globalThis.moduleGlobal = value + 10;",
    { identifier: "first-main", context: firstContext },
);
await firstMain.link(() => firstDep);
await firstMain.evaluate();
check(firstMain.namespace.out === "first:dep", "first context module value");
check(firstSandbox.moduleGlobal === 11, "first sandbox global sync");
check(firstSandbox.tag === "first", "first sandbox tag intact");

const secondDep = new vm.SourceTextModule(
    "export const label = tag + ':dep';",
    { identifier: "second-dep", context: secondContext },
);
const secondMain = new vm.SourceTextModule(
    'import { label } from "./dep"; export const out = label;',
    { identifier: "second-main", context: secondContext },
);
await secondMain.link(() => secondDep);
await secondMain.evaluate();
check(secondMain.namespace.out === "second:dep", "second context module value");
check(
    vm.runInContext("typeof moduleGlobal", secondContext) === "undefined",
    "module globals stay in their sandbox",
);
check(
    vm.runInContext("tag", firstContext) === "first",
    "first sandbox remains isolated",
);

const secondRejection = new Error("second context rejection");
const secondFailed = new vm.SourceTextModule('import "./nope";', {
    identifier: "second-failed",
    context: secondContext,
});
const secondFailure = await expectReject(
    () => secondFailed.link(() => Promise.reject(secondRejection)),
    "second context linker rejection",
);
check(secondFailure === secondRejection, "second context rejection identity");
check(secondFailed.status === "errored", "second context failure status");
check(secondFailed.error === secondRejection, "second context failure error");

const secondThrown = new vm.SourceTextModule(
    'throw new Error("second context boom");',
    { identifier: "second-thrown", context: secondContext },
);
await secondThrown.link(() => {});
const secondEvalError = await expectReject(
    () => secondThrown.evaluate(),
    "second context evaluation throw",
);
check(secondEvalError.message === "second context boom", "second context error");
check(secondThrown.status === "errored", "second context thrown status");

// A synchronous infinite loop is interrupted by the evaluate timeout.
const spinning = new vm.SourceTextModule("while (true) {}", {
    identifier: "spinning-module",
});
await spinning.link(() => {});
const timeoutError = await expectReject(
    () => spinning.evaluate({ timeout: 25 }),
    "evaluate timeout",
);
check(
    timeoutError.code === "ERR_SCRIPT_EXECUTION_TIMEOUT",
    "timeout code: " + timeoutError.code,
);
check(spinning.status === "errored", "timeout status");

const dynamicOption = new vm.SourceTextModule("export const load = () => import('x')", {
    importModuleDynamically: () => depB,
});
await dynamicOption.link(() => {});
await dynamicOption.evaluate();
if (process.execArgv.includes('--experimental-vm-modules')) {
    check(await dynamicOption.namespace.load() === depB.namespace, "dynamic import identity");
} else {
    const error = await expectReject(() => dynamicOption.namespace.load(), "missing flag");
    check(error.code === "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG", "dynamic option code");
}
const metaModule = new vm.SourceTextModule("export default import.meta;", {
    initializeImportMeta(meta, owner) {
        check(owner === metaModule, "metadata owner");
        meta.key = 42;
    },
});
metaModule.linkRequests([]);
metaModule.instantiate();
await metaModule.evaluate();
check(metaModule.namespace.default.key === 42, "initialized import metadata");

// ESM and CommonJS access the same vm object and constructor.
const require = createRequire(import.meta.url);
check(require("vm") === vm, "CJS require('vm') identity");
check(require("node:vm") === vm, "CJS require('node:vm') identity");
check(
    require("node:vm").SourceTextModule === vm.SourceTextModule,
    "CJS SourceTextModule identity",
);
const dynamic = await import("node:vm");
check(dynamic.default === vm, "ESM default identity");
check(
    dynamic.default.SourceTextModule === vm.SourceTextModule,
    "ESM SourceTextModule identity",
);

process.stdout.write("node-vm-modules ok\n");
