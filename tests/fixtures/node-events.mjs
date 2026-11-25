import events from "node:events";
import * as eventsNamespace from "node:events";
import {
    EventEmitter,
    EventEmitterAsyncResource,
    init,
    usingDomains,
    once,
    on,
    getEventListeners,
    listenerCount,
    getMaxListeners,
    setMaxListeners,
} from "node:events";

if (events !== EventEmitter || events.EventEmitter !== EventEmitter) {
    throw new Error("node:events default identity");
}

if (typeof EventEmitterAsyncResource !== "function") {
    throw new Error("EventEmitterAsyncResource export");
}
if (EventEmitterAsyncResource !== EventEmitter.EventEmitterAsyncResource) {
    throw new Error("EventEmitterAsyncResource identity");
}
if (typeof init !== "function" || init !== EventEmitter.init) {
    throw new Error("init export");
}
if (usingDomains !== false || EventEmitter.usingDomains !== false) {
    throw new Error("usingDomains export");
}

const maxEventTargetListeners = events.kMaxEventTargetListeners;
const maxEventTargetListenersWarned = events.kMaxEventTargetListenersWarned;
if (eventsNamespace.default !== events) throw new Error("ESM namespace default identity");
if ("kMaxEventTargetListeners" in eventsNamespace) {
    throw new Error("kMaxEventTargetListeners should not be an ESM export");
}
if ("kMaxEventTargetListenersWarned" in eventsNamespace) {
    throw new Error("kMaxEventTargetListenersWarned should not be an ESM export");
}
if (typeof maxEventTargetListeners !== "symbol") {
    throw new Error("kMaxEventTargetListeners export");
}
if (typeof maxEventTargetListenersWarned !== "symbol") {
    throw new Error("kMaxEventTargetListenersWarned export");
}
if (maxEventTargetListeners === maxEventTargetListenersWarned) {
    throw new Error("kMaxEventTargetListeners symbols are distinct");
}
if (String(maxEventTargetListeners) !== "Symbol(events.maxEventTargetListeners)") {
    throw new Error("kMaxEventTargetListeners description");
}
if (Object.keys(events).includes("kMaxEventTargetListeners")) {
    throw new Error("kMaxEventTargetListeners should be non-enumerable");
}

for (const name of ["_events", "_eventsCount", "_maxListeners"]) {
    if (!Object.prototype.hasOwnProperty.call(EventEmitter.prototype, name)) {
        throw new Error("EventEmitter.prototype missing " + name);
    }
}
if (EventEmitter.prototype._eventsCount !== 0 || EventEmitter.prototype._events !== undefined) {
    throw new Error("EventEmitter.prototype placeholders");
}

const liveEmitter = new EventEmitter();
liveEmitter.on("keep", () => {});
const liveTable = liveEmitter._events;
const liveCount = liveEmitter._eventsCount;
init.call(liveEmitter);
if (liveEmitter._events !== liveTable || liveEmitter._eventsCount !== liveCount) {
    throw new Error("init kept live event table");
}
if (liveEmitter.listenerCount("keep") !== 1) throw new Error("init lost listeners");

const initialized = new EventEmitter();
initialized._events = EventEmitter.prototype._events;
initialized._eventsCount = 4;
init.call(initialized, { captureRejections: true });
if (initialized._events === EventEmitter.prototype._events) {
    throw new Error("init did not reset shared event table");
}
if (initialized._eventsCount !== 0) throw new Error("init did not reset event count");

const asyncEmitter = new EventEmitterAsyncResource({ name: "fixture" });
if (!(asyncEmitter instanceof EventEmitter)) throw new Error("EventEmitterAsyncResource extends EventEmitter");
if (typeof asyncEmitter.asyncId !== "number" || asyncEmitter.asyncId <= 0) {
    throw new Error("EventEmitterAsyncResource asyncId");
}
if (typeof asyncEmitter.triggerAsyncId !== "number") {
    throw new Error("EventEmitterAsyncResource triggerAsyncId");
}
if (
    !asyncEmitter.asyncResource ||
    typeof asyncEmitter.asyncResource.runInAsyncScope !== "function"
) {
    throw new Error("EventEmitterAsyncResource asyncResource");
}
let asyncValue;
asyncEmitter.on("work", (value) => { asyncValue = value; });
if (!asyncEmitter.emit("work", 7)) throw new Error("EventEmitterAsyncResource emit");
if (asyncValue !== 7) throw new Error("EventEmitterAsyncResource emit value");
const asyncId = asyncEmitter.asyncId;
asyncEmitter.emitDestroy();
if (asyncEmitter.asyncId !== asyncId) throw new Error("emitDestroy changed asyncId");

const asyncNamed = new EventEmitterAsyncResource("named");
if (!asyncNamed.asyncResource) throw new Error("EventEmitterAsyncResource string name");

class AsyncChild extends EventEmitterAsyncResource {}
const asyncChild = new AsyncChild();
if (!asyncChild.asyncResource) throw new Error("EventEmitterAsyncResource subclass");

let asyncNameError;
try {
    new EventEmitterAsyncResource({});
} catch (error) {
    asyncNameError = error;
}
if (!asyncNameError || asyncNameError.code !== "ERR_INVALID_ARG_TYPE") {
    throw new Error("EventEmitterAsyncResource name validation");
}

if (typeof EventTarget === "function") {
    const target = new EventTarget();
    setMaxListeners(3, target);
    if (getMaxListeners(target) !== 3) throw new Error("EventTarget max listeners");
    if (target[maxEventTargetListeners] !== 3) {
        throw new Error("EventTarget kMaxEventTargetListeners");
    }
    if (target[maxEventTargetListenersWarned] !== false) {
        throw new Error("EventTarget kMaxEventTargetListenersWarned");
    }
}

const emitter = new EventEmitter();
const order = [];
function first(value) {
    order.push("first:" + value);
}
function second(value) {
    order.push("second:" + value);
}
emitter.on("ping", first);
emitter.prependListener("ping", second);
if (emitter.listenerCount("ping") !== 2) throw new Error("listener count");
if (!emitter.emit("ping", 1)) throw new Error("emit return");
if (order.join(",") !== "second:1,first:1") throw new Error("listener order: " + order.join(","));

let onceCount = 0;
emitter.once("once", () => { onceCount += 1; });
emitter.emit("once");
emitter.emit("once");
if (onceCount !== 1) throw new Error("once invoked " + onceCount);

const duplicate = () => {};
emitter.on("remove", duplicate);
emitter.on("remove", duplicate);
emitter.removeListener("remove", duplicate);
if (emitter.listenerCount("remove") !== 1) throw new Error("remove last match");
emitter.removeAllListeners("remove");
if (emitter.listenerCount("remove") !== 0) throw new Error("removeAllListeners");

const symbol = Symbol("event");
let symbolCount = 0;
emitter.on(symbol, () => { symbolCount += 1; });
emitter.emit(symbol);
if (symbolCount !== 1 || !emitter.eventNames().includes(symbol)) throw new Error("symbol event");

let error;
try {
    emitter.emit("error", new Error("boom"));
} catch (thrown) {
    error = thrown;
}
if (!error || error.message !== "boom") throw new Error("unhandled error");

const errorPromise = once(emitter, "never");
emitter.emit("error", new Error("rejected"));
let rejected;
try {
    await errorPromise;
} catch (caught) {
    rejected = caught;
}
if (!rejected || rejected.message !== "rejected") throw new Error("events.once error");

const promise = once(emitter, "ready");
emitter.emit("ready", 1, 2);
const ready = await promise;
if (ready[0] !== 1 || ready[1] !== 2) throw new Error("events.once values");

if (typeof AbortController === "function") {
    const abortedController = new AbortController();
    const abortedPromise = once(emitter, "aborted", { signal: abortedController.signal });
    abortedController.abort();
    let abortFailure;
    try {
        await abortedPromise;
    } catch (error) {
        abortFailure = error;
    }
    if (!abortFailure || abortFailure.name !== "AbortError") throw new Error("events.once abort");
    if (emitter.listenerCount("aborted") !== 0) throw new Error("events.once abort cleanup");

    const closedController = new AbortController();
    const closedIterator = on(emitter, "closed", { signal: closedController.signal });
    const closedNext = closedIterator.next();
    closedController.abort();
    let closedFailure;
    try {
        await closedNext;
    } catch (error) {
        closedFailure = error;
    }
    if (!closedFailure || closedFailure.name !== "AbortError") throw new Error("events.on abort");
    if (emitter.listenerCount("closed") !== 0) throw new Error("events.on abort cleanup");
}

const iterator = on(emitter, "item");
const seen = [];
const consumer = (async () => {
    for await (const [value] of iterator) {
        seen.push(value);
        if (value === 2) break;
    }
})();
emitter.emit("item", 1);
emitter.emit("item", 2);
await consumer;
if (seen.join(",") !== "1,2") throw new Error("events.on values");
if (emitter.listenerCount("item") !== 0) throw new Error("events.on cleanup");

if (getEventListeners(emitter, "missing").length !== 0) throw new Error("getEventListeners");
const counter = new EventEmitter();
counter.on("x", first);
if (listenerCount(counter, "x") !== 1) throw new Error("static listenerCount");

class Child extends EventEmitter {
    constructor() {
        super();
        this.value = 3;
    }
}
const child = new Child();
let childValue;
child.on("read", () => { childValue = child.value; });
child.emit("read");
if (childValue !== 3) throw new Error("EventEmitter inheritance");
if (child.getMaxListeners() !== EventEmitter.defaultMaxListeners) {
    throw new Error("default max listeners");
}
child.setMaxListeners(1);
if (child.getMaxListeners() !== 1) throw new Error("max listeners");

process.stdout.write("node-events-ok\n");
