import runtime from "njs:native/runtime";
import cjsHooks from "njs:native/commonjs";
import { defineGlobal, lazyGlobal } from "./globals.js";
import process from "./node/process.js";
import { installGlobalConsole } from "./node/console/global.js";
import { builtinModules, getBuiltinModule } from "./registry.js";

import { installInspect } from "./errors.js";
installInspect((value, options) => getBuiltinModule("util").inspect(value, options));
defineGlobal("global", globalThis, true);
function alias(name, create) {
    let loaded = false,
        value;
    Object.defineProperty(globalThis, name, {
        configurable: true,
        get() {
            if (!loaded) {
                value = create();
                loaded = true;
            }
            return value;
        },
        set(next) {
            value = next;
            loaded = true;
        },
    });
}
alias("Buffer", () => runtime.load("node/buffer.js").Buffer);
alias("process", () => process);
for (const name of [
    "performance",
    "Performance",
    "PerformanceEntry",
    "PerformanceMark",
    "PerformanceMeasure",
    "PerformanceObserver",
    "PerformanceObserverEntryList",
    "PerformanceResourceTiming",
])
    lazyGlobal(name, () => getBuiltinModule("perf_hooks")[name], name === "performance");
if (runtime.io && !runtime.noWebsocket)
    for (const name of ["WebSocket", "CloseEvent"])
        lazyGlobal(name, () => getBuiltinModule("http")[name]);
if (runtime.io)
    lazyGlobal(
        "navigator",
        () => ({
            get locks() {
                return getBuiltinModule("worker_threads").locks;
            },
        }),
        true
    );
if (runtime.web) {
    installGlobalConsole();
    for (const name of [
        "TextEncoderStream",
        "TextDecoderStream",
        "CompressionStream",
        "DecompressionStream",
    ])
        lazyGlobal(name, () => getBuiltinModule("stream/web")[name]);
}
if (runtime.shadowRealm)
    lazyGlobal("ShadowRealm", () => runtime.load("node/vm/shadow_realm.js").ShadowRealm);
if (runtime.eventSource)
    lazyGlobal("EventSource", () => runtime.load("node/http/event_source.js").EventSource);
if (runtime.webStorage) {
    let storage;
    function load() {
        if (!storage) {
            storage = runtime.load("node/webstorage.js");
            process.emitWarning(
                "Web Storage is an experimental feature and might change at any time",
                "ExperimentalWarning"
            );
        }
        return storage;
    }
    lazyGlobal("Storage", () => load().Storage);
    lazyGlobal("sessionStorage", () => load().createStorage(":memory:"), true);
    lazyGlobal("localStorage", () => load().createStorage(runtime.localStorageFile), true);
}
if (runtime.inlineBuiltins) {
    // The CommonJS evaluation scope binds node:crypto independently of
    // globalThis.crypto, which remains the Web Crypto object.
    cjsHooks.inlineCrypto = () => getBuiltinModule("crypto");
    for (const name of builtinModules) {
        if (!name.includes("/") && !name.startsWith("_") && !(name in globalThis))
            lazyGlobal(name, () => getBuiltinModule(name));
    }
}
