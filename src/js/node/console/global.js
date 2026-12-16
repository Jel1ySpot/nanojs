import { getBuiltin } from "../../registry.js";

export const singleton = Object.create(Object.create(Object.prototype));
const methods = [
    "log",
    "info",
    "debug",
    "warn",
    "error",
    "dir",
    "time",
    "timeEnd",
    "timeLog",
    "trace",
    "assert",
    "clear",
    "count",
    "countReset",
    "group",
    "groupEnd",
    "table",
    "dirxml",
    "groupCollapsed",
];

let implementation;
export function bindConsoleMethods(prototype) {
    implementation = { ...prototype };
    if (!globalInstalled) installMethods();
}
let globalInstalled = false;
function installMethods() {
    for (const name of methods) {
        const method = {
            [name](...args) {
                if (!implementation) getBuiltin("console");
                return Reflect.apply(implementation[name], singleton, args);
            },
        }[name];
        singleton[name] = method;
    }
}

// Lookup must remain safe even when there is too little stack to load a module.
export function installGlobalConsole() {
    globalInstalled = true;
    installMethods();
    const keys = [
        "Console",
        "context",
        "createTask",
        "profile",
        "profileEnd",
        "timeStamp",
        "_stdout",
        "_stderr",
        "_stdoutErrorHandler",
        "_stderrErrorHandler",
        "_ignoreErrors",
        "_times",
    ];
    for (const key of keys) {
        Object.defineProperty(singleton, key, {
            configurable: true,
            enumerable: !key.startsWith("_"),
            get() {
                return getBuiltin("console")[key];
            },
            set(value) {
                getBuiltin("console")[key] = value;
            },
        });
    }
    Object.defineProperty(singleton, Symbol.toStringTag, { value: "console", configurable: true });
    Object.defineProperty(globalThis, "console", {
        value: singleton,
        writable: true,
        configurable: true,
    });
}
