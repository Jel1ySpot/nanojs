import asyncHooks, {
    createHook,
    executionAsyncId,
    triggerAsyncId,
    executionAsyncResource,
    asyncWrapProviders,
    AsyncLocalStorage,
    AsyncResource,
} from "node:async_hooks";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function check(condition, message) {
    if (!condition) throw new Error(message);
}

function expectThrow(callback, label) {
    try {
        callback();
    } catch (error) {
        return error;
    }
    throw new Error("expected " + label + " to throw");
}

const hasTimers = typeof setTimeout === "function";

// ---------------------------------------------------------------------------
// Hook lifecycle and promise events
// ---------------------------------------------------------------------------

expectThrow(() => createHook(null), "createHook(null)");
expectThrow(() => createHook({ before: 1 }), "non-function hook callback");

// ---------------------------------------------------------------------------
// Provider table and root execution resource
// ---------------------------------------------------------------------------

check(Object.getPrototypeOf(asyncWrapProviders) === null, "provider table prototype");
check(Object.isFrozen(asyncWrapProviders), "provider table frozen");
check(asyncWrapProviders.NONE === 0, "provider NONE");
check(asyncWrapProviders.PROMISE === 27, "provider PROMISE");
check(Object.keys(asyncWrapProviders).length === 68, "provider table size");

const rootResource = executionAsyncResource();
check(rootResource !== null && typeof rootResource === "object", "root execution resource");
check(executionAsyncResource() === rootResource, "root resource identity");

const events = [];
const hook = createHook({
    init(asyncId, type, triggerAsyncId, resource) {
        events.push({ event: "init", asyncId, type, triggerAsyncId, resource });
    },
    before(asyncId) {
        events.push({ event: "before", asyncId });
    },
    after(asyncId) {
        events.push({ event: "after", asyncId });
    },
    destroy(asyncId) {
        events.push({ event: "destroy", asyncId });
    },
    promiseResolve(asyncId) {
        events.push({ event: "resolve", asyncId });
    },
});
hook.enable();

const resolved = Promise.resolve(1);
check(await resolved === 1, "await Promise.resolve");
await Promise.resolve();

const promiseInit = events.find((entry) => entry.event === "init" && entry.type === "PROMISE");
check(promiseInit, "promise init event");
check(promiseInit.asyncId > 0, "promise async id");
check(promiseInit.resource === resolved, "promise init resource is the promise");
check(events.some((entry) => entry.event === "resolve"), "promiseResolve event");

let promiseResource;
await Promise.resolve(2).then((value) => {
    promiseResource = executionAsyncResource();
    return value + 1;
});
check(promiseResource instanceof Promise, "promise execution resource");
check(events.some((entry) => entry.event === "before"), "promise before event");
check(events.some((entry) => entry.event === "after"), "promise after event");

hook.disable();
const pausedCount = events.length;
await Promise.resolve(3);
check(events.length === pausedCount, "disabled hooks must not receive promise events");

// ---------------------------------------------------------------------------
// AsyncLocalStorage
// ---------------------------------------------------------------------------

const storage = new AsyncLocalStorage();
check(storage.getStore() === undefined, "empty store");
storage.run("sync", () => {
    check(storage.getStore() === "sync", "sync store");
    const contextResource = executionAsyncResource();
    check(contextResource !== null && typeof contextResource === "object", "ALS execution resource");
    storage.run("nested", () => {
        check(storage.getStore() === "nested", "nested store");
    });
    check(storage.getStore() === "sync", "nested store restoration");
});
check(storage.getStore() === undefined, "store after run");

let afterAwait;
const awaitedResult = await storage.run("awaited", async () => {
    check(storage.getStore() === "awaited", "store at async start");
    await Promise.resolve();
    afterAwait = storage.getStore();
    return afterAwait;
});
check(afterAwait === "awaited", "store after await: " + afterAwait);
check(awaitedResult === "awaited", "await result");

let caught;
try {
    await storage.run("error", async () => {
        await Promise.resolve();
        throw new Error("als boom");
    });
} catch (error) {
    caught = error;
}
check(caught && caught.message === "als boom", "ALS error propagation");
storage.run("after-error", () => {
    check(storage.getStore() === "after-error", "store after error");
});

const entered = [];
storage.enterWith("entered");
entered.push(storage.getStore());
await Promise.resolve();
entered.push(storage.getStore());
check(entered[0] === "entered" && entered[1] === "entered", "enterWith");
storage.disable();
check(storage.getStore() === undefined, "disable");

if (hasTimers) {
    const timerEvents = [];
    let timerResource;
    const timerHook = createHook({
        init(asyncId, type, triggerAsyncId, resource) {
            if (type === "Timeout") {
                timerEvents.push({ event: "init", asyncId, triggerAsyncId });
                timerResource = resource;
            }
        },
        destroy(asyncId) {
            timerEvents.push({ event: "destroy", asyncId });
        },
    });
    timerHook.enable();
    const timerStore = await storage.run("timer", () => new Promise((resolve, reject) => {
        setTimeout(() => {
            try {
                check(
                    executionAsyncResource() === timerResource,
                    "timer execution resource",
                );
                resolve(storage.getStore());
            } catch (error) {
                reject(error);
            }
        }, 1);
    }));
    check(timerStore === "timer", "timer store: " + timerStore);
    await new Promise((resolve) => setTimeout(resolve, 1));
    timerHook.disable();
    check(
        timerEvents.some((entry) => entry.event === "init" && entry.triggerAsyncId > 0),
        "Timeout init event",
    );
    check(timerEvents.some((entry) => entry.event === "destroy"), "Timeout destroy event");

    const [first, second] = await Promise.all([
        storage.run("first", async () => {
            await new Promise((resolve) => setTimeout(resolve, 8));
            return storage.getStore();
        }),
        storage.run("second", async () => {
            await new Promise((resolve) => setTimeout(resolve, 1));
            return storage.getStore();
        }),
    ]);
    check(first === "first", "parallel first store: " + first);
    check(second === "second", "parallel second store: " + second);
}

await new Promise((resolve, reject) => {
    storage.run("tick", () => {
        process.nextTick(() => {
            try {
                check(storage.getStore() === "tick", "nextTick store");
                resolve();
            } catch (error) {
                reject(error);
            }
        });
    });
});

// ---------------------------------------------------------------------------
// AsyncResource
// ---------------------------------------------------------------------------

// Root-level async code can retain the last settled promise's async id until
// the next callback because QuickJS exposes no post-job hook.  `disable()`
// clears all live stores, so the resource checks below exercise a clean root.
storage.disable();
check(storage.getStore() === undefined, "disabled root store");

const trigger = executionAsyncId();
const resource = new AsyncResource("TestResource");
check(resource.asyncId() > 0, "resource async id");
check(resource.triggerAsyncId() === trigger, "resource trigger id");

let insideId = 0;
let insideStore;
let insideResource;
resource.runInAsyncScope(() => {
    insideId = executionAsyncId();
    insideStore = storage.getStore();
    insideResource = executionAsyncResource();
});
check(insideId === resource.asyncId(), "runInAsyncScope execution id");
check(insideStore === undefined, "resource created outside a store");
check(insideResource === resource, "runInAsyncScope execution resource");

let resourceStore;
storage.run("resource-parent", () => {
    const child = new AsyncResource("ChildResource");
    child.runInAsyncScope(() => {
        resourceStore = storage.getStore();
    });
    child.emitDestroy();
});
check(resourceStore === "resource-parent", "resource inherits store");

let boundResult;
storage.run("bound-store", () => {
    const bound = AsyncResource.bind(function boundCallback(value) {
        return [this && this.tag, value, storage.getStore()];
    }, "BoundResource", { tag: "bound-this" });
    boundResult = bound(7);
});
check(boundResult[0] === "bound-this" && boundResult[1] === 7, "AsyncResource.bind arguments");
check(boundResult[2] === "bound-store", "AsyncResource.bind store");

// ---------------------------------------------------------------------------
// Promise-based filesystem I/O inherits the store where the call was made
// ---------------------------------------------------------------------------

if (fs.promises && typeof fs.promises.readFile === "function") {
    const directory = path.join(
        os.tmpdir(),
        "nanojs-async-hooks-" + process.pid + "-" + Date.now(),
    );
    fs.mkdirSync(directory, { recursive: true });
    try {
        const file = path.join(directory, "value.txt");
        fs.writeFileSync(file, "file-ok");
        const result = await storage.run("fs", async () => {
            const text = await fs.promises.readFile(file, "utf8");
            return [text, storage.getStore()];
        });
        check(result[0] === "file-ok", "fs text");
        check(result[1] === "fs", "fs store: " + result[1]);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

// ---------------------------------------------------------------------------
// Module identity
// ---------------------------------------------------------------------------

const require = createRequire(import.meta.url);
check(require("async_hooks") === asyncHooks, "CJS require('async_hooks') identity");
check(require("node:async_hooks") === asyncHooks, "CJS require('node:async_hooks') identity");
check(
    asyncHooks.executionAsyncResource === executionAsyncResource,
    "CJS executionAsyncResource identity",
);
check(
    asyncHooks.asyncWrapProviders === asyncWrapProviders,
    "CJS asyncWrapProviders identity",
);

process.stdout.write("node-async-hooks ok\n");
