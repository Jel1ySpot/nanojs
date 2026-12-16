import runtime from "njs:native/runtime";
import EventEmitter from "../events.js";
import { getBuiltin } from "../../registry.js";
import { check } from "../permission.js";
import { codedError } from "../errors.js";
import { validateString, validateFunction, validateObject } from "../validators.js";
import { Objects, commandError, invalidParams } from "./objects.js";

const listeners = new Set();
const context = { id: 1, origin: "", name: `nanojs[${process.pid}]`, auxData: { isDefault: true } };
const indirectEval = globalThis.eval;
function unavailable(feature) {
    throw codedError("ERR_INSPECTOR_NOT_AVAILABLE", `${feature} is not available in QuickJS`);
}
function deliver(callback, error, result) {
    if (!callback) return;
    try {
        callback(error, result);
    } catch (failure) {
        process.emitWarning(Error.isError(failure) ? failure : String(failure));
    }
}
class Session extends EventEmitter {
    #objects;
    #domains = new Set();
    #pending = new Set();
    #notify = (domain, event, data) => {
        if (!this.#domains.has(domain)) return;
        const method = domain + "." + event;
        const params =
            domain === "Runtime" && event === "consoleAPICalled"
                ? {
                      ...data,
                      args: data.args.map((value) => this.#objects.describe(value, "console")),
                  }
                : data;
        const message = { method, params };
        this.emit(method, message);
        this.emit("inspectorNotification", message);
    };
    connect() {
        check("inspector", "Connect");
        if (this.#objects)
            throw codedError(
                "ERR_INSPECTOR_ALREADY_CONNECTED",
                "The inspector session is already connected"
            );
        this.#objects = new Objects();
    }
    connectToMainThread() {
        if (!runtime.workerEnv)
            throw codedError("ERR_INSPECTOR_NOT_WORKER", "Current thread is not a worker");
        unavailable("Cross-thread inspection");
    }
    disconnect() {
        listeners.delete(this.#notify);
        this.#domains.clear();
        this.#objects = undefined;
        const pending = this.#pending;
        this.#pending = new Set();
        for (const done of pending) done(commandError("Inspected target navigated or closed"));
    }
    #evaluate(params) {
        const { expression, objectGroup, returnByValue, awaitPromise, contextId } = params;
        if (typeof expression !== "string") throw invalidParams();
        if (contextId !== undefined && contextId !== context.id)
            throw commandError("Cannot find context with specified id");
        for (const key of Object.keys(params)) {
            if (
                ![
                    "expression",
                    "objectGroup",
                    "returnByValue",
                    "awaitPromise",
                    "contextId",
                ].includes(key)
            )
                throw commandError(`Unsupported evaluation option: ${key}`, -32602);
        }
        const objects = this.#objects;
        let value;
        try {
            value = indirectEval(expression);
        } catch (error) {
            return objects.exception(error, objectGroup);
        }
        const describe = (v) => ({ result: objects.describe(v, objectGroup, returnByValue) });
        if (!awaitPromise) return describe(value);
        return Promise.resolve(value).then(describe, (error) =>
            objects.exception(error, objectGroup)
        );
    }
    #dispatch(method, params) {
        switch (method) {
            case "Runtime.evaluate":
                return this.#evaluate(params);
            case "Runtime.getProperties":
                return this.#objects.properties(params);
            case "Runtime.releaseObject":
                this.#objects.release(params.objectId);
                return {};
            case "Runtime.releaseObjectGroup":
                this.#objects.releaseGroup(params.objectGroup);
                return {};
            case "Runtime.discardConsoleEntries":
                this.#objects.releaseGroup("console");
                return {};
            case "Runtime.getHeapUsage": {
                const stats = getBuiltin("v8").getHeapStatistics();
                return {
                    usedSize: stats.used_heap_size,
                    totalSize: stats.total_heap_size,
                    backingStorageSize: stats.external_memory,
                };
            }
        }
        const action = /^(Runtime|Network|DOMStorage)\.(enable|disable)$/.exec(method);
        if (!action) throw commandError(`'${method}' wasn't found`, -32601);
        const domain = action[1];
        if (action[2] === "enable") {
            if (!this.#domains.has(domain)) {
                this.#domains.add(domain);
                listeners.add(this.#notify);
                if (domain === "Runtime")
                    this.#notify(domain, "executionContextCreated", {
                        context: { ...context, auxData: { ...context.auxData } },
                    });
            }
        } else {
            this.#domains.delete(domain);
            if (!this.#domains.size) listeners.delete(this.#notify);
        }
        return {};
    }
    post(method, params, callback) {
        validateString(method, "method");
        if (!callback && typeof params === "function") {
            callback = params;
            params = undefined;
        }
        if (params) validateObject(params, "params");
        if (callback) validateFunction(callback, "callback");
        if (!this.#objects)
            throw codedError("ERR_INSPECTOR_NOT_CONNECTED", "Session is not connected");
        check("inspector", "Connect");
        let result;
        try {
            result = this.#dispatch(method, params ?? {});
        } catch (error) {
            return deliver(callback, error);
        }
        if (!(result instanceof Promise)) return deliver(callback, null, result);
        const pending = this.#pending;
        const done = (err, response) => {
            if (pending.delete(done)) deliver(callback, err, response);
        };
        pending.add(done);
        result.then(
            (value) => done(null, value),
            (err) => done(err)
        );
    }
}
function broadcast(domain, event, data) {
    for (const notify of [...listeners]) notify(domain, event, data);
}
function events(domain, names) {
    return Object.fromEntries(
        names.split(" ").map((name) => [name, (params) => broadcast(domain, name, params)])
    );
}
const inspectorConsole = {};
for (const name of "debug error info log warn dir dirxml table trace group groupCollapsed groupEnd clear count countReset assert time timeLog timeEnd timeStamp".split(
    " "
)) {
    inspectorConsole[name] = (...args) => {
        if (name === "assert" && args.shift()) return;
        if (!listeners.size) return;
        const type =
            {
                warn: "warning",
                group: "startGroup",
                groupCollapsed: "startGroupCollapsed",
                groupEnd: "endGroup",
            }[name] ?? name;
        broadcast("Runtime", "consoleAPICalled", {
            type,
            args,
            timestamp: Date.now(),
            executionContextId: context.id,
        });
    };
}
const inspector = {
    open() {
        check("inspector", "StartIoThread");
        unavailable("Remote debugging");
    },
    close() {
        unavailable("Remote debugging");
    },
    url() {
        return undefined;
    },
    waitForDebugger() {
        throw codedError("ERR_INSPECTOR_NOT_ACTIVE", "Inspector is not active");
    },
    console: inspectorConsole,
    Session,
    Network: events(
        "Network",
        "requestWillBeSent responseReceived loadingFinished loadingFailed dataSent dataReceived webSocketCreated webSocketClosed webSocketHandshakeResponseReceived"
    ),
    NetworkResources: {
        put() {
            unavailable("Inspector network resources");
        },
    },
    DOMStorage: events(
        "DOMStorage",
        "domStorageItemAdded domStorageItemRemoved domStorageItemUpdated domStorageItemsCleared registerStorage"
    ),
};
class PromiseSession extends Session {
    post(method, params) {
        return new Promise((resolve, reject) =>
            super.post(method, params, (error, result) => (error ? reject(error) : resolve(result)))
        );
    }
}
Object.defineProperty(PromiseSession, "name", { value: "Session" });
export const promises = { ...inspector, Session: PromiseSession };
export default inspector;
