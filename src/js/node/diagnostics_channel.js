// Node-compatible `node:diagnostics_channel` subset.
//
// Channel identity, subscription ordering, snapshot iteration, subscriber
// exception isolation, store binding and the public TracingChannel helpers
// follow Node 24.  Differences from Node are deliberate and limited:
//   * the channel registry is a strong `Map`, so an unpublished channel keeps
//     its identity for the lifetime of the process (Node uses weak references
//     once the last subscriber/store is removed; identity is otherwise equal);
//   * subscriber/transform failures are re-thrown through `process.nextTick`
//     so they surface as an uncaught job, the native `process.on(
//     "uncaughtException")` routing does not exist in nanojs;
//   * native channel activation notifications and native system diagnostics
//     events are not emitted: only channels created and published by user code
//     are supported (see README).
//
// Store binding is intentionally stateless here: `bindStore` accepts the
// caller's `AsyncLocalStorage` instance and `runStores` nests its `run`
// calls, exactly like Node.  No ALS instance is created or owned internally.
(function bootstrapNodeDiagnosticsChannel() {
"use strict";

if (typeof globalThis.__njs_register_builtin !== "function") {
    throw new Error("nanojs:node:diagnostics_channel requires the built-in registry");
}

// Node keeps this registry weakly; a strong Map preserves identity for the
// lifetime of the process, which is observable only after a channel has
// become unreachable and been garbage-collected in Node.
const channels = new Map();

function describeReceived(value) {
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    const type = typeof value;
    if (type === "string") return "type string ('" + value + "')";
    if (type === "number" || type === "bigint" || type === "boolean") {
        return "type " + type + " (" + String(value) + ")";
    }
    if (type === "symbol") return "type symbol (" + String(value) + ")";
    if (type === "function") return "function " + (value.name || "");
    const constructor = value.constructor;
    return "an instance of " + (constructor && constructor.name ? constructor.name : "Object");
}

function invalidArgType(name, expected, value) {
    const error = new TypeError(
        "The \"" + name + "\" argument must be " + expected +
        ". Received " + describeReceived(value),
    );
    error.code = "ERR_INVALID_ARG_TYPE";
    return error;
}

function invalidArgTypeProperty(name, expected, value) {
    const error = new TypeError(
        "The \"" + name + "\" property must be " + expected +
        ". Received " + describeReceived(value),
    );
    error.code = "ERR_INVALID_ARG_TYPE";
    return error;
}

function validateFunction(value, name) {
    if (typeof value !== "function") {
        throw invalidArgType(name, "of type function", value);
    }
}

// Node reports subscriber and transform failures through
// `triggerUncaughtException` on the next tick.  nanojs has no
// `uncaughtException` listeners, so scheduling a throwing job is the closest
// observable behavior: the current publish/runStores continues, and the error
// surfaces as an uncaught job after the current turn.
function rethrowAsync(error) {
    if (typeof process !== "undefined" && process &&
        typeof process.nextTick === "function") {
        process.nextTick(function throwScheduledError() {
            throw error;
        });
        return;
    }
    queueMicrotask(function throwScheduledError() {
        throw error;
    });
}

function defaultTransform(data) {
    return data;
}

function wrapStoreRun(store, data, next, transform) {
    return function runWithStore() {
        let context;
        try {
            context = transform === undefined ? defaultTransform(data) : transform(data);
        } catch (error) {
            rethrowAsync(error);
            return next();
        }
        return store.run(context, next);
    };
}

// Node swaps the channel's prototype between the inactive `Channel` shape and
// the active `ActiveChannel` shape.  This keeps inactive channels allocation
// free while `instanceof Channel` still works through `Symbol.hasInstance`.
class ActiveChannel {
    subscribe(subscription) {
        validateFunction(subscription, "subscription");
        this._subscribers = this._subscribers.slice();
        this._subscribers.push(subscription);
    }

    unsubscribe(subscription) {
        const index = this._subscribers.indexOf(subscription);
        if (index === -1) return false;

        const before = this._subscribers.slice(0, index);
        const after = this._subscribers.slice(index + 1);
        this._subscribers = before;
        this._subscribers.push(...after);

        maybeMarkInactive(this);
        return true;
    }

    bindStore(store, transform) {
        // A strong Map entry matches Node's store identity: rebinding the same
        // store replaces its transform instead of stacking another entry.
        this._stores.set(store, transform);
    }

    unbindStore(store) {
        if (!this._stores.has(store)) return false;

        this._stores.delete(store);
        maybeMarkInactive(this);
        return true;
    }

    get hasSubscribers() {
        return true;
    }

    publish(data) {
        const subscribers = this._subscribers;
        for (let index = 0; index < (subscribers ? subscribers.length : 0); index += 1) {
            try {
                const onMessage = subscribers[index];
                onMessage(data, this.name);
            } catch (error) {
                rethrowAsync(error);
            }
        }
    }

    runStores(data, fn, thisArg, ...args) {
        let run = () => {
            this.publish(data);
            return Reflect.apply(fn, thisArg, args);
        };

        for (const entry of this._stores.entries()) {
            run = wrapStoreRun(entry[0], data, run, entry[1]);
        }

        return run();
    }
}

function markActive(channel) {
    Object.setPrototypeOf(channel, ActiveChannel.prototype);
    channel._subscribers = [];
    channel._stores = new Map();
}

function maybeMarkInactive(channel) {
    if (channel._subscribers.length > 0 || channel._stores.size > 0) return;

    Object.setPrototypeOf(channel, Channel.prototype);
    channel._subscribers = undefined;
    channel._stores = undefined;
}

class Channel {
    constructor(name) {
        this._subscribers = undefined;
        this._stores = undefined;
        this.name = name;
        // Present for shape compatibility with Node's Channel.
        this._index = undefined;

        // Node's constructor registers the new instance unconditionally, so a
        // direct `new Channel(name)` replaces an existing registry entry.
        channels.set(name, this);
    }

    static [Symbol.hasInstance](instance) {
        // Node performs Object.getPrototypeOf without an object check; this
        // propagates the same TypeError for null and undefined.
        const prototype = Object.getPrototypeOf(instance);
        return prototype === Channel.prototype ||
            prototype === ActiveChannel.prototype;
    }

    subscribe(subscription) {
        validateFunction(subscription, "subscription");
        markActive(this);
        this.subscribe(subscription);
    }

    unsubscribe() {
        return false;
    }

    bindStore(store, transform) {
        markActive(this);
        this.bindStore(store, transform);
    }

    unbindStore() {
        return false;
    }

    get hasSubscribers() {
        return false;
    }

    publish() {
    }

    runStores(data, fn, thisArg, ...args) {
        return Reflect.apply(fn, thisArg, args);
    }
}

function channel(name) {
    const existing = channels.get(name);
    if (existing !== undefined) return existing;

    if (typeof name !== "string" && typeof name !== "symbol") {
        throw invalidArgType("channel", "one of type string or symbol", name);
    }

    return new Channel(name);
}

function subscribe(name, subscription) {
    return channel(name).subscribe(subscription);
}

function unsubscribe(name, subscription) {
    return channel(name).unsubscribe(subscription);
}

function hasSubscribers(name) {
    const target = channels.get(name);
    if (target === undefined) return false;
    return target.hasSubscribers;
}

const traceEvents = [
    "start",
    "end",
    "asyncStart",
    "asyncEnd",
    "error",
];

function assertChannel(value, name) {
    // `instanceof` intentionally routes through Channel[Symbol.hasInstance],
    // matching Node's TypeError for undefined/null properties.
    if (!(value instanceof Channel)) {
        throw invalidArgTypeProperty(name, "an instance of Channel", value);
    }
}

function tracingChannelFrom(nameOrChannels, eventName) {
    if (typeof nameOrChannels === "string") {
        return channel("tracing:" + nameOrChannels + ":" + eventName);
    }

    if (typeof nameOrChannels === "object" && nameOrChannels !== null) {
        const target = nameOrChannels[eventName];
        assertChannel(target, "nameOrChannels." + eventName);
        return target;
    }

    throw invalidArgType(
        "nameOrChannels",
        "of type string or an instance of TracingChannel or Object",
        nameOrChannels,
    );
}

function arrayAt(array, index) {
    const length = array.length;
    let relative = Number(index);
    if (Number.isNaN(relative)) {
        relative = 0;
    } else if (relative !== Infinity && relative !== -Infinity) {
        relative = Math.trunc(relative);
    }
    const position = relative < 0 ? length + relative : relative;
    if (!(position >= 0 && position < length)) return undefined;
    return array[position];
}

class TracingChannel {
    constructor(nameOrChannels) {
        for (let index = 0; index < traceEvents.length; index += 1) {
            const eventName = traceEvents[index];
            Object.defineProperty(this, eventName, {
                __proto__: null,
                value: tracingChannelFrom(nameOrChannels, eventName),
            });
        }
    }

    get hasSubscribers() {
        return this.start?.hasSubscribers ||
            this.end?.hasSubscribers ||
            this.asyncStart?.hasSubscribers ||
            this.asyncEnd?.hasSubscribers ||
            this.error?.hasSubscribers;
    }

    subscribe(handlers) {
        for (let index = 0; index < traceEvents.length; index += 1) {
            const eventName = traceEvents[index];
            if (!handlers[eventName]) continue;
            this[eventName]?.subscribe(handlers[eventName]);
        }
    }

    unsubscribe(handlers) {
        let done = true;

        for (let index = 0; index < traceEvents.length; index += 1) {
            const eventName = traceEvents[index];
            if (!handlers[eventName]) continue;
            if (!this[eventName]?.unsubscribe(handlers[eventName])) {
                done = false;
            }
        }

        return done;
    }

    traceSync(fn, context = {}, thisArg, ...args) {
        if (!this.hasSubscribers) {
            return Reflect.apply(fn, thisArg, args);
        }

        const { start, end, error } = this;

        return start.runStores(context, () => {
            try {
                const result = Reflect.apply(fn, thisArg, args);
                context.result = result;
                return result;
            } catch (caught) {
                context.error = caught;
                error.publish(context);
                throw caught;
            } finally {
                end.publish(context);
            }
        });
    }

    tracePromise(fn, context = {}, thisArg, ...args) {
        if (!this.hasSubscribers) {
            return Reflect.apply(fn, thisArg, args);
        }

        const { start, end, asyncStart, asyncEnd, error } = this;

        function reject(caught) {
            context.error = caught;
            error.publish(context);
            asyncStart.publish(context);
            // Node publishes asyncEnd from the reaction itself, before the
            // caller's continuation runs.
            asyncEnd.publish(context);
            return Promise.reject(caught);
        }

        function resolve(result) {
            context.result = result;
            asyncStart.publish(context);
            asyncEnd.publish(context);
            return result;
        }

        return start.runStores(context, () => {
            try {
                let promise = Reflect.apply(fn, thisArg, args);
                // Convert thenables to native promises, as Node does.
                if (!(promise instanceof Promise)) {
                    promise = Promise.resolve(promise);
                }
                return Promise.prototype.then.call(promise, resolve, reject);
            } catch (caught) {
                context.error = caught;
                error.publish(context);
                throw caught;
            } finally {
                end.publish(context);
            }
        });
    }

    traceCallback(fn, position = -1, context = {}, thisArg, ...args) {
        if (!this.hasSubscribers) {
            return Reflect.apply(fn, thisArg, args);
        }

        const { start, end, asyncStart, asyncEnd, error } = this;

        function wrappedCallback(err, result) {
            if (err) {
                context.error = err;
                error.publish(context);
            } else {
                context.result = result;
            }

            // Arrow function: `this` and `arguments` belong to
            // wrappedCallback, so the caller's callback sees the same
            // receiver and the complete argument list Node forwards.
            asyncStart.runStores(context, () => {
                try {
                    return Reflect.apply(callback, this, arguments);
                } finally {
                    asyncEnd.publish(context);
                }
            });
        }

        const callback = arrayAt(args, position);
        validateFunction(callback, "callback");
        args.splice(position, 1, wrappedCallback);

        return start.runStores(context, () => {
            try {
                return Reflect.apply(fn, thisArg, args);
            } catch (caught) {
                context.error = caught;
                error.publish(context);
                throw caught;
            } finally {
                end.publish(context);
            }
        });
    }
}

function tracingChannel(nameOrChannels) {
    return new TracingChannel(nameOrChannels);
}

const diagnosticsChannel = {
    channel,
    hasSubscribers,
    subscribe,
    tracingChannel,
    unsubscribe,
    Channel,
};

globalThis.__njs_register_builtin("node:diagnostics_channel", diagnosticsChannel);
})();
