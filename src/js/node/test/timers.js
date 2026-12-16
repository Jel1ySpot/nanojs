import { getBuiltin, isBuiltin } from "../../registry.js";
import { codedError, invalidArgValue, abortError } from "../errors.js";
import {
    validateArray,
    validateAbortSignal,
    validateObject,
    validateFunction,
    validateNumber,
    validateInteger,
    validateBoolean,
} from "../validators.js";

const defaults = [
    "Date",
    "setTimeout",
    "setImmediate",
    "setInterval",
    "scheduler.wait",
    "AbortSignal.timeout",
];
function epoch(now) {
    if (now instanceof Date) now = now.getTime();
    validateNumber(now, "now");
    if (!Number.isFinite(now) || now < 0) throw invalidArgValue("now", now);
    return now;
}
let owner;
export class MockTimers {
    #now = 0;
    #next = 1;
    #queue = new Map();
    #restore = [];
    #replace(target, name, value) {
        const descriptor = Object.getOwnPropertyDescriptor(target, name);
        this.#restore.push(() => {
            if (descriptor) Object.defineProperty(target, name, descriptor);
            else delete target[name];
        });
        target[name] = value;
    }
    #schedule(fn, delay, repeat, args) {
        validateFunction(fn, "callback");
        const id = this.#next++;
        delay = Number(delay);
        if (!Number.isFinite(delay) || delay < 0) delay = 0;
        this.#queue.set(id, {
            at: this.#now + delay,
            repeat: repeat ? Math.max(1, delay) : 0,
            fn,
            args,
        });
        return id;
    }
    async #wait(ms, value, options = {}) {
        validateObject(options, "options");
        const { signal, ref = true } = options;
        validateBoolean(ref, "options.ref");
        validateAbortSignal(signal, "options.signal");
        if (signal?.aborted) throw abortError(signal.reason);
        return new Promise((resolve, reject) => {
            const cancel = () => {
                this.#queue.delete(id);
                reject(abortError(signal.reason));
            };
            const id = this.#schedule(
                () => {
                    signal?.removeEventListener("abort", cancel);
                    resolve(value);
                },
                ms,
                false,
                []
            );
            signal?.addEventListener("abort", cancel, { once: true });
        });
    }
    enable(options = {}) {
        validateObject(options, "options");
        if (owner) throw codedError("ERR_INVALID_STATE", "MockTimers is already enabled!");
        const { apis = defaults, now = 0 } = options;
        validateArray(apis, "options.apis");
        for (const api of apis)
            if (!defaults.includes(api)) throw invalidArgValue("options.apis", api);
        this.#now = epoch(now);
        const timers = isBuiltin("timers") ? getBuiltin("timers") : undefined;
        owner = this;
        try {
            for (const api of new Set(apis)) {
                if (api === "Date") {
                    const NativeDate = Date,
                        clock = this;
                    function MockDate(...args) {
                        if (!new.target) return new NativeDate(clock.#now).toString();
                        return Reflect.construct(
                            NativeDate,
                            args.length ? args : [clock.#now],
                            new.target
                        );
                    }
                    Object.setPrototypeOf(MockDate, NativeDate);
                    MockDate.prototype = NativeDate.prototype;
                    MockDate.now = () => this.#now;
                    MockDate.isMock = true;
                    MockDate.toString = () => NativeDate.toString().replace(/\s+/g, " ");
                    this.#replace(globalThis, "Date", MockDate);
                } else if (api === "AbortSignal.timeout") {
                    if (typeof AbortSignal === "undefined") continue;
                    this.#replace(AbortSignal, "timeout", (ms) => {
                        validateInteger(ms, "delay", 0, 0xffffffff);
                        const controller = new AbortController();
                        this.#schedule(() => controller.abort(), ms, false, []);
                        return controller.signal;
                    });
                } else if (api === "scheduler.wait") {
                    if (!timers) continue;
                    this.#replace(timers.promises.scheduler, "wait", (ms, opts) =>
                        this.#wait(ms, undefined, opts)
                    );
                } else {
                    const immediate = api === "setImmediate";
                    const schedule = immediate
                        ? (fn, ...args) => this.#schedule(fn, 0, false, args)
                        : (fn, ms, ...args) => this.#schedule(fn, ms, api === "setInterval", args);
                    const clear = (id) => {
                        this.#queue.delete(Number(id));
                    };
                    for (const target of timers ? [globalThis, timers] : [globalThis]) {
                        this.#replace(target, api, schedule);
                        this.#replace(target, "clear" + api.slice(3), clear);
                    }
                    if (timers && api === "setTimeout")
                        this.#replace(timers.promises, api, (ms, value, opts) =>
                            this.#wait(ms, value, opts)
                        );
                    if (timers && immediate)
                        this.#replace(timers.promises, api, (value, opts) =>
                            this.#wait(0, value, opts)
                        );
                }
            }
        } catch (error) {
            this.reset();
            throw error;
        }
    }
    #check() {
        if (owner !== this) throw codedError("ERR_INVALID_STATE", "MockTimers is not enabled!");
    }
    setTime(value) {
        this.#check();
        this.#now = epoch(value);
    }
    tick(ms = 1) {
        this.#check();
        this.#now += epoch(ms);
        for (;;) {
            let first, id;
            for (const [key, timer] of this.#queue)
                if (timer.at <= this.#now && (!first || timer.at < first.at)) {
                    first = timer;
                    id = key;
                }
            if (!first) return;
            if (first.repeat) first.at += first.repeat;
            else this.#queue.delete(id);
            Reflect.apply(first.fn, undefined, first.args);
        }
    }
    runAll() {
        this.#check();
        let until = this.#now;
        for (const timer of this.#queue.values()) until = Math.max(until, timer.at);
        this.tick(until - this.#now);
    }
    disable() {
        this.reset();
    }
    reset() {
        if (owner !== this) return;
        owner = undefined;
        while (this.#restore.length) this.#restore.pop()();
        this.#queue.clear();
    }
    [Symbol.dispose]() {
        this.reset();
    }
}
