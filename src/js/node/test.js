import { getBuiltin } from "../registry.js";

if (!globalThis.process || typeof globalThis.process.stdout !== "object") {
    throw new Error("nanojs:node:test requires the process bridge");
}

const assertModule = getBuiltin("node:assert");
const process = globalThis.process;
const SIGNAL = Symbol("nanojs.test.signal");
const now =
    typeof performance !== "undefined" && typeof performance.now === "function"
        ? () => performance.now()
        : () => Date.now();

// The test module exposes its own assert facade. Node's context assert adds
// `register`, `snapshot`, and `fileSnapshot` without mutating node:assert.
const assert = Object.assign({}, assertModule);
const customAssertions = Object.create(null);
assert.register = function register(name, fn) {
    if (typeof name !== "string" || name.length === 0) {
        throw new TypeError("assertion name must be a non-empty string");
    }
    if (typeof fn !== "function") {
        throw new TypeError("assertion function must be a function");
    }
    customAssertions[name] = fn;
    Object.defineProperty(assert, name, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: function registeredAssertion(...args) {
            return fn.apply(this, args);
        },
    });
};

let activeContext = null;
function getTestContext() {
    return activeContext || undefined;
}

function createSuite(parent, name, options) {
    return {
        kind: "suite",
        parent,
        name,
        options: options || {},
        children: [],
        before: [],
        after: [],
        beforeEach: [],
        afterEach: [],
        only: !!(options && options.only),
        loadError: null,
    };
}

const root = createSuite(null, "", {});
let currentSuite = root;
let started = false;
let finished = false;
let totalStart = now();
const results = [];

function suiteChain(suite) {
    const chain = [];
    let current = suite;
    while (current) {
        chain.push(current);
        current = current.parent;
    }
    return chain.reverse();
}

function containsOnly(suite) {
    for (const child of suite.children) {
        if (child.only) return true;
        if (child.kind === "suite" && containsOnly(child)) return true;
    }
    return false;
}

function selectedByOnly(child, onlyMode) {
    if (!onlyMode) return true;
    if (child.only) return true;
    if (child.kind === "suite" && containsOnly(child)) return true;
    return false;
}

function makeResult(name, status, diagnostics, errors, elapsed) {
    return {
        name,
        status,
        diagnostics: diagnostics || [],
        errors: errors || [],
        durationMs: elapsed,
    };
}

function recordResult(result) {
    results.push(result);
    let type = "test:pass";
    if (result.status === "failed") type = "test:fail";
    else if (result.status === "skipped") type = "test:skip";
    else if (result.status === "todo") type = "test:todo";
    reporterEvent(type, {
        name: result.name,
        nesting: 0,
        file: entryPath(),
        duration_ms: result.durationMs,
        details: {
            type: result.status,
            error: result.errors && result.errors.length > 0 ? result.errors[0] : undefined,
        },
    });
}

function settleSkippedTree(node) {
    if (node.kind === "test") {
        if (node.resolve) {
            node.resolve(makeResult(node.name, "skipped", [], [], 0));
            node.resolve = null;
        }
        return;
    }
    for (const child of node.children) settleSkippedTree(child);
}

function normalizeOptions(options) {
    if (options === undefined || options === null) return {};
    if (typeof options !== "object") {
        throw new TypeError("test options must be an object");
    }
    const copy = {};
    if (options.skip !== undefined) copy.skip = !!options.skip;
    if (options.todo !== undefined) copy.todo = !!options.todo;
    if (options.only !== undefined) copy.only = !!options.only;
    if (options.expectFailure !== undefined) copy.expectFailure = !!options.expectFailure;
    // concurrency, timeout, plan, and signal are accepted but intentionally
    // not implemented. See docs/test.md.
    return copy;
}

function normalizeTestArguments(name, options, fn) {
    if (typeof name !== "string") {
        throw new TypeError("test name must be a string");
    }
    if (typeof options === "function") {
        fn = options;
        options = {};
    }
    const parsed = normalizeOptions(options);
    if (fn !== undefined && typeof fn !== "function") {
        throw new TypeError("test callback must be a function");
    }
    if (fn === undefined && !parsed.skip && !parsed.todo) parsed.todo = true;
    return { options: parsed, fn };
}

function registerTest(name, options, fn, forced) {
    const parsed = normalizeTestArguments(name, options, fn);
    const merged = Object.assign({}, parsed.options, forced || {});
    const item = {
        kind: "test",
        parent: currentSuite,
        name,
        options: merged,
        fn: parsed.fn,
        only: !!merged.only,
        promise: null,
        resolve: null,
    };
    item.promise = new Promise((resolve) => {
        item.resolve = resolve;
    });
    currentSuite.children.push(item);
    deferredStart();
    return item.promise;
}

function test(name, options, fn) {
    return registerTest(name, options, fn);
}

function describe(name, options, fn) {
    if (typeof name !== "string") {
        throw new TypeError("suite name must be a string");
    }
    if (typeof options === "function") {
        fn = options;
        options = {};
    }
    const parsed = normalizeOptions(options);
    if (typeof fn !== "function" && !parsed.skip && !parsed.todo) {
        throw new TypeError("suite callback must be a function");
    }
    const item = createSuite(currentSuite, name, parsed);
    currentSuite.children.push(item);
    deferredStart();
    if (parsed.skip || parsed.todo) return item;
    const previous = currentSuite;
    currentSuite = item;
    try {
        fn();
    } catch (error) {
        item.loadError = error;
    } finally {
        currentSuite = previous;
    }
    return item;
}

function addHook(kind, fn) {
    if (typeof fn !== "function") throw new TypeError("hook must be a function");
    currentSuite[kind].push(fn);
    deferredStart();
}

function before(fn) {
    addHook("before", fn);
}
function after(fn) {
    addHook("after", fn);
}
function beforeEach(fn) {
    addHook("beforeEach", fn);
}
function afterEach(fn) {
    addHook("afterEach", fn);
}

function makeContext(testItem, path, parentContext) {
    const context = {
        name: path.length ? path[path.length - 1] : testItem ? testItem.name : "",
        assert,
        _fullName: path.join(" > "),
        _snapshotIndex: 0,
        _diagnostics: [],
        _pending: new Set(),
        _subtestErrors: [],
        _skip: false,
        _todo: false,
        diagnostic(message) {
            this._diagnostics.push(String(message));
        },
        test(name, options, fn) {
            if (typeof options === "function") {
                fn = options;
                options = {};
            }
            const parsed = normalizeOptions(options);
            if (testItem && testItem.options.expectFailure && parsed.expectFailure === undefined) {
                // Subtests created inside an `expectFailure` test inherit the
                // expectation, matching Node's parent lookup.
                parsed.expectFailure = true;
            }
            const child = {
                kind: "test",
                parent: testItem ? testItem.parent : currentSuite,
                name,
                options: parsed,
                fn,
                only: false,
                promise: null,
                resolve: null,
            };
            child.promise = new Promise((resolve) => {
                child.resolve = resolve;
            });
            const childPath = path.concat(name);
            const promise = executeRuntimeTest(child, childPath, parentContext, this);
            this._pending.add(promise);
            promise.then(
                () => this._pending.delete(promise),
                () => this._pending.delete(promise)
            );
            return promise;
        },
        skip(message) {
            this._skip = true;
            const error = new Error(message === undefined ? "test skipped" : String(message));
            error.code = "ERR_TEST_SKIP";
            error[SIGNAL] = "skip";
            throw error;
        },
        todo(message) {
            this._todo = true;
            const error = new Error(message === undefined ? "test todo" : String(message));
            error.code = "ERR_TEST_TODO";
            error[SIGNAL] = "todo";
            throw error;
        },
    };
    return context;
}

async function waitForPending(context) {
    while (context._pending.size > 0) {
        const batch = Array.from(context._pending);
        await Promise.all(batch);
    }
}

async function invokeHook(hook, path) {
    const context = makeContext(null, path, null);
    const previous = activeContext;
    activeContext = context;
    try {
        await hook(context);
        await waitForPending(context);
        return context;
    } finally {
        activeContext = previous;
    }
}

function failedBySignal(error, signal) {
    return error && error[SIGNAL] === signal;
}

async function executeRuntimeTest(testItem, path, parentContext) {
    const fullName = path.join(" > ");
    const startedAt = now();
    if (testItem.options.skip) {
        const result = makeResult(fullName, "skipped", [], [], 0);
        recordResult(result);
        if (testItem.resolve) testItem.resolve(result);
        return result;
    }
    const context = makeContext(testItem, path, parentContext);
    const previousContext = activeContext;
    activeContext = context;
    const errors = [];
    let skipped = false;
    let todo = !!testItem.options.todo || typeof testItem.fn !== "function";
    const hooks = parentContext === null ? suiteChain(testItem.parent) : [];

    for (const suite of hooks) {
        for (const hook of suite.beforeEach) {
            try {
                const hookContext = await invokeHook(hook, path);
                context._diagnostics.push(...hookContext._diagnostics);
            } catch (error) {
                if (failedBySignal(error, "skip")) skipped = true;
                else if (failedBySignal(error, "todo")) todo = true;
                else errors.push(error);
            }
            if (errors.length || skipped) break;
        }
        if (errors.length || skipped) break;
    }

    if (!errors.length && !skipped && typeof testItem.fn === "function") {
        try {
            await testItem.fn(context);
        } catch (error) {
            if (failedBySignal(error, "skip")) skipped = true;
            else if (failedBySignal(error, "todo")) todo = true;
            else errors.push(error);
        }
    }
    if (context._skip) skipped = true;
    if (context._todo) todo = true;

    try {
        await waitForPending(context);
    } catch (error) {
        errors.push(error);
    }
    for (const error of context._subtestErrors) errors.push(error);

    if (parentContext === null) {
        for (const suite of hooks.slice().reverse()) {
            for (const hook of suite.afterEach) {
                try {
                    const hookContext = await invokeHook(hook, path);
                    context._diagnostics.push(...hookContext._diagnostics);
                } catch (error) {
                    errors.push(error);
                }
            }
        }
    }

    activeContext = previousContext;
    // Node restores test mocks and the fake timers once each test finishes.
    mock.reset();

    const inheritedExpectFailure = suiteChain(testItem.parent).some(
        (suite) => suite.options.expectFailure
    );
    const expectFailure = !!testItem.options.expectFailure || inheritedExpectFailure;
    let status;
    if (skipped) status = "skipped";
    else if (todo) status = "todo";
    else if (expectFailure) {
        if (errors.length) {
            status = "passed";
            context._diagnostics.push("EXPECTED FAILURE");
        } else {
            status = "failed";
            errors.push(new Error("test was expected to fail but passed"));
        }
    } else if (errors.length) status = "failed";
    else status = "passed";
    const result = makeResult(fullName, status, context._diagnostics, errors, now() - startedAt);
    result.expectFailure = expectFailure;
    recordResult(result);
    if (status === "failed" && parentContext !== null) {
        parentContext._subtestErrors.push(errors[0] || new Error("subtest failed: " + fullName));
    }
    if (testItem.resolve) testItem.resolve(result);
    return result;
}

async function runTopLevelTest(testItem, path) {
    return executeRuntimeTest(testItem, path.concat(testItem.name), null);
}

async function runSuite(suite, path) {
    const onlyMode = containsOnly(suite);
    const children = suite.children;
    const selected = children.filter((child) => selectedByOnly(child, onlyMode));
    if (suite.options.skip || suite.options.todo) {
        const name = path.concat(suite.name).join(" > ");
        recordResult(
            makeResult(name || suite.name, suite.options.skip ? "skipped" : "todo", [], [], 0)
        );
        for (const child of children) settleSkippedTree(child);
        return;
    }
    if (selected.length === 0) {
        for (const child of children) settleSkippedTree(child);
        return;
    }
    if (suite.loadError) {
        recordResult(
            makeResult(path.concat(suite.name).join(" > "), "failed", [], [suite.loadError], 0)
        );
        for (const child of children) settleSkippedTree(child);
        return;
    }
    let beforeFailed = false;
    for (const hook of suite.before) {
        try {
            await invokeHook(hook, path.concat(suite.name || "before"));
        } catch (error) {
            recordResult(
                makeResult(
                    path.concat(suite.name, "before").filter(Boolean).join(" > "),
                    "failed",
                    [],
                    [error],
                    0
                )
            );
            beforeFailed = true;
        }
    }
    if (!beforeFailed) {
        for (const child of children) {
            if (!selectedByOnly(child, onlyMode)) {
                settleSkippedTree(child);
                continue;
            }
            if (child.kind === "test") {
                await runTopLevelTest(child, path);
            } else {
                await runSuite(child, path.concat(child.name));
            }
        }
    } else {
        for (const child of children) settleSkippedTree(child);
    }
    for (const hook of suite.after) {
        try {
            await invokeHook(hook, path.concat(suite.name || "after"));
        } catch (error) {
            recordResult(
                makeResult(
                    path.concat(suite.name, "after").filter(Boolean).join(" > "),
                    "failed",
                    [],
                    [error],
                    0
                )
            );
        }
    }
}

function escapeTapName(name) {
    return String(name).replace(/\\/g, "\\\\").replace(/#/g, "\\#").replace(/\r?\n/g, " ");
}

function yamlString(value) {
    const text = String(value);
    return JSON.stringify(text.length > 2000 ? text.slice(0, 2000) + "..." : text);
}

function errorMessage(error) {
    if (error && typeof error.message === "string") return error.message;
    return String(error);
}

function errorStack(error) {
    if (error && typeof error.stack === "string" && error.stack.length > 0) return error.stack;
    return errorMessage(error);
}

function printTap() {
    const lines = ["TAP version 13"];
    let pass = 0;
    let fail = 0;
    let skipped = 0;
    let todo = 0;
    results.forEach((result, index) => {
        const ok = result.status !== "failed";
        let directive = "";
        if (result.status === "skipped") {
            skipped += 1;
            directive = " # SKIP";
        } else if (result.status === "todo") {
            todo += 1;
            directive = " # TODO";
        } else if (result.status === "passed") {
            pass += 1;
        } else {
            fail += 1;
        }
        lines.push(
            (ok ? "ok " : "not ok ") + (index + 1) + " - " + escapeTapName(result.name) + directive
        );
        for (const diagnostic of result.diagnostics) {
            lines.push("# " + diagnostic);
        }
        if (!ok && result.errors.length > 0) {
            const error = result.errors[0];
            lines.push("  ---");
            lines.push("  message: " + yamlString(errorMessage(error)));
            if (error && typeof error.code === "string") {
                lines.push("  code: " + yamlString(error.code));
            }
            const stack = errorStack(error).split(/\r?\n/);
            lines.push("  stack: |-");
            for (const line of stack) lines.push("    " + line);
            if (result.errors.length > 1) {
                lines.push("  errors: " + result.errors.length);
            }
            lines.push("  ...");
        }
    });
    lines.push("1.." + results.length);
    lines.push("# tests " + results.length);
    lines.push("# pass " + pass);
    lines.push("# fail " + fail);
    lines.push("# cancelled 0");
    lines.push("# skipped " + skipped);
    lines.push("# todo " + todo);
    lines.push("# duration_ms " + (now() - totalStart).toFixed(3));
    process.stdout.write(lines.join("\n") + "\n");
    if (fail > 0) process.exitCode = 1;

    reporterEvent("test:summary", {
        counts: {
            tests: results.length,
            suites: 0,
            pass,
            fail,
            cancelled: 0,
            skipped,
            todo,
            expectFailure: results.filter((result) => result.expectFailure).length,
        },
        duration_ms: now() - totalStart,
    });
    for (const reporter of reporters) {
        try {
            reporter.push(null);
        } catch (_) {
            // The reporter was already ended by its consumer.
        }
    }
}

function deferredStart() {
    const start = () => {
        if (started) return;
        started = true;
        runRoot().catch((error) => {
            recordResult(makeResult("nanojs:test runner", "failed", [], [error], 0));
            if (!finished) {
                finished = true;
                printTap();
            }
        });
    };
    if (typeof setTimeout === "function") {
        setTimeout(start, 0);
    } else if (typeof queueMicrotask === "function") {
        queueMicrotask(start);
    } else {
        start();
    }
}

async function runRoot() {
    totalStart = now();
    await runSuite(root, []);
    // Give promise jobs and a macrotask turn a chance to settle before the
    // final report. Tests registered after this point are not collected.
    if (typeof setTimeout === "function") {
        await new Promise((resolve) => setTimeout(resolve, 0));
    } else {
        await Promise.resolve();
    }
    finished = true;
    printTap();
}

test.skip = function skipTest(name, options, fn) {
    return registerTest(name, options, fn, { skip: true });
};
test.todo = function todoTest(name, options, fn) {
    return registerTest(name, options, fn, { todo: true });
};
test.only = function onlyTest(name, options, fn) {
    return registerTest(name, options, fn, { only: true });
};
function describeModifier(name, options, fn, flag) {
    if (typeof options === "function") {
        fn = options;
        options = {};
    }
    return describe(name, Object.assign(normalizeOptions(options), flag), fn);
}

describe.skip = function skipSuite(name, options, fn) {
    return describeModifier(name, options, fn, { skip: true });
};
describe.todo = function todoSuite(name, options, fn) {
    return describeModifier(name, options, fn, { todo: true });
};
describe.only = function onlySuite(name, options, fn) {
    return describeModifier(name, options, fn, { only: true });
};
describe.expectFailure = function expectFailureSuite(name, options, fn) {
    return describeModifier(name, options, fn, { expectFailure: true });
};

function expectFailure(name, options, fn) {
    return registerTest(name, options, fn, { expectFailure: true });
}

// ---------------------------------------------------------------------------
// Mocking (test.mock)
// ---------------------------------------------------------------------------

const activeMocks = [];

function makeMockFunction(original, implementation, methodName, restore) {
    const calls = [];
    const results = [];
    const contexts = [];
    const once = [];
    let current = implementation === undefined ? original : implementation;

    function mockFunction(...args) {
        const call = {
            arguments: args,
            error: undefined,
            result: undefined,
            target: this,
        };
        calls.push(call);
        contexts.push(this);
        const next = once.length > 0 ? once.shift() : current;
        try {
            const result = typeof next === "function" ? next.apply(this, args) : undefined;
            call.result = result;
            results.push({ type: "return", value: result });
            return result;
        } catch (error) {
            call.error = error;
            results.push({ type: "throw", value: error });
            throw error;
        }
    }

    const mock = {
        get calls() {
            return calls;
        },
        get results() {
            return results;
        },
        get contexts() {
            return contexts;
        },
        get lastCall() {
            return calls.length > 0 ? calls[calls.length - 1] : undefined;
        },
        callCount() {
            return calls.length;
        },
        mockImplementation(fn) {
            if (typeof fn !== "function") {
                throw new TypeError("implementation must be a function");
            }
            current = fn;
            return this;
        },
        mockImplementationOnce(fn) {
            if (typeof fn !== "function") {
                throw new TypeError("implementation must be a function");
            }
            once.push(fn);
            return this;
        },
        resetCalls() {
            calls.length = 0;
            results.length = 0;
            contexts.length = 0;
            return this;
        },
        restore() {
            if (typeof restore === "function") restore();
        },
    };
    if (methodName !== undefined) mock.methodName = methodName;
    Object.defineProperty(mockFunction, "mock", {
        configurable: true,
        value: mock,
    });
    activeMocks.push(mock);
    return mockFunction;
}

function assertMockTarget(target, methodName, kind) {
    if (target === null || (typeof target !== "object" && typeof target !== "function")) {
        throw new TypeError("target must be an object");
    }
    if (typeof methodName !== "string" || methodName.length === 0) {
        throw new TypeError("methodName must be a non-empty string");
    }
    if (kind === "method" && typeof target[methodName] !== "function") {
        throw new TypeError(
            "The argument 'methodName' must be a method. Received " + typeof target[methodName]
        );
    }
}

const mock = {
    fn(original, implementation) {
        if (implementation === undefined && typeof original !== "function") {
            implementation = original;
            original = undefined;
        }
        return makeMockFunction(original, implementation);
    },

    method(target, methodName, implementation) {
        assertMockTarget(target, methodName, "method");
        const original = target[methodName];
        const fn = implementation === undefined ? original : implementation;
        const mockFn = makeMockFunction(original, fn, methodName, () => {
            target[methodName] = original;
        });
        target[methodName] = mockFn;
        return mockFn;
    },

    getter(target, propertyName, implementation) {
        assertMockTarget(target, propertyName, "getter");
        const descriptor = Object.getOwnPropertyDescriptor(target, propertyName);
        const original = descriptor && descriptor.get ? descriptor.get : undefined;
        const getter = makeMockFunction(original, implementation, propertyName, () => {
            if (descriptor) Object.defineProperty(target, propertyName, descriptor);
            else delete target[propertyName];
        });
        Object.defineProperty(target, propertyName, {
            configurable: true,
            enumerable: descriptor ? descriptor.enumerable : true,
            get: getter,
            set: descriptor && descriptor.set ? descriptor.set : undefined,
        });
        return getter;
    },

    setter(target, propertyName, implementation) {
        assertMockTarget(target, propertyName, "setter");
        const descriptor = Object.getOwnPropertyDescriptor(target, propertyName);
        const original = descriptor && descriptor.set ? descriptor.set : undefined;
        const setter = makeMockFunction(original, implementation, propertyName, () => {
            if (descriptor) Object.defineProperty(target, propertyName, descriptor);
            else delete target[propertyName];
        });
        Object.defineProperty(target, propertyName, {
            configurable: true,
            enumerable: descriptor ? descriptor.enumerable : true,
            get: descriptor && descriptor.get ? descriptor.get : undefined,
            set: setter,
        });
        return setter;
    },

    property(target, propertyName, value) {
        assertMockTarget(target, propertyName, "property");
        let current = value;
        const descriptor = Object.getOwnPropertyDescriptor(target, propertyName);
        const getter = makeMockFunction(descriptor && descriptor.get, () => current, propertyName);
        const setter = makeMockFunction(
            descriptor && descriptor.set,
            (next) => {
                current = next;
            },
            propertyName
        );
        Object.defineProperty(target, propertyName, {
            configurable: true,
            enumerable: descriptor ? descriptor.enumerable : true,
            get: getter,
            set: setter,
        });
        const restore = () => {
            if (descriptor) Object.defineProperty(target, propertyName, descriptor);
            else delete target[propertyName];
        };
        getter.mock.restore = restore;
        return getter;
    },

    reset() {
        for (const item of activeMocks.splice(0).reverse()) {
            try {
                item.restore();
            } catch (_) {
                // Restoring one mock must not block the others.
            }
        }
        mockTimers.disable();
    },

    restoreAll() {
        this.reset();
    },

    timers: null,
};

const mockTimers = {
    _active: false,
    _now: 0,
    _nextId: 1,
    _queue: [],
    _originals: null,

    enable() {
        if (this._active) return;
        this._active = true;
        this._now = Date.now();
        this._nextId = 1;
        this._queue = [];
        this._originals = {
            setTimeout: globalThis.setTimeout,
            clearTimeout: globalThis.clearTimeout,
            setInterval: globalThis.setInterval,
            clearInterval: globalThis.clearInterval,
            setImmediate: globalThis.setImmediate,
            clearImmediate: globalThis.clearImmediate,
            DateNow: Date.now,
        };
        const schedule = (callback, delay, args, repeat) => {
            if (typeof callback !== "function") {
                throw new TypeError("callback must be a function");
            }
            const id = this._nextId++;
            let ms = Number(delay);
            if (!Number.isFinite(ms) || ms < 0) ms = 0;
            this._queue.push({ id, at: this._now + ms, delay: ms, args, repeat, callback });
            return id;
        };
        globalThis.setTimeout = (callback, delay, ...args) =>
            schedule(callback, delay, args, false);
        globalThis.setInterval = (callback, delay, ...args) =>
            schedule(callback, delay, args, true);
        globalThis.setImmediate = (callback, ...args) => schedule(callback, 0, args, false);
        const clear = (id) => {
            const index = this._queue.findIndex((timer) => timer.id === Number(id));
            if (index !== -1) this._queue.splice(index, 1);
        };
        globalThis.clearTimeout = clear;
        globalThis.clearInterval = clear;
        globalThis.clearImmediate = clear;
        Date.now = () => this._now;
    },

    disable() {
        if (!this._active) return;
        this._active = false;
        const originals = this._originals;
        if (!originals) return;
        globalThis.setTimeout = originals.setTimeout;
        globalThis.clearTimeout = originals.clearTimeout;
        globalThis.setInterval = originals.setInterval;
        globalThis.clearInterval = originals.clearInterval;
        globalThis.setImmediate = originals.setImmediate;
        globalThis.clearImmediate = originals.clearImmediate;
        Date.now = originals.DateNow;
        this._originals = null;
        this._queue = [];
    },

    reset() {
        this._queue = [];
        this.disable();
    },

    tick(ms) {
        if (!this._active) return;
        const advance = Math.max(0, Number(ms) || 0);
        const target = this._now + advance;
        for (;;) {
            this._queue.sort((left, right) => left.at - right.at || left.id - right.id);
            const timer = this._queue[0];
            if (!timer || timer.at > target) break;
            this._queue.shift();
            this._now = timer.at;
            if (timer.repeat) {
                timer.at = this._now + (timer.delay || 0);
                this._queue.push(timer);
            }
            timer.callback(...timer.args);
        }
        this._now = target;
    },

    runAll() {
        if (!this._active) return;
        for (;;) {
            this._queue.sort((left, right) => left.at - right.at || left.id - right.id);
            const timer = this._queue[0];
            if (!timer) break;
            this.tick(Math.max(0, timer.at - this._now));
            if (this._queue.indexOf(timer) !== -1 && timer.repeat) {
                // A repeating timer never drains; run one turn and stop.
                break;
            }
        }
    },
};

mock.timers = mockTimers;

// ---------------------------------------------------------------------------
// Snapshots (test.snapshot)
// ---------------------------------------------------------------------------

let snapshotSerializers = [];
let snapshotPathResolver = null;

function entryPath() {
    const argv = process && Array.isArray(process.argv) ? process.argv : [];
    return argv.length > 1 ? String(argv[1]) : "nanojs-test.js";
}

function isSnapshotUpdateMode() {
    if (process && process.env && process.env.NANOJS_TEST_UPDATE_SNAPSHOTS === "1") {
        return true;
    }
    const argv = process && Array.isArray(process.argv) ? process.argv : [];
    return argv.indexOf("--test-update-snapshots") !== -1;
}

function snapshotFilePath(file) {
    const source = file || entryPath();
    if (typeof snapshotPathResolver === "function") {
        const resolved = snapshotPathResolver(source);
        if (typeof resolved === "string" && resolved.length > 0) return resolved;
    }
    return source + ".snapshot";
}

function snapshotFs() {
    let fs;
    try {
        fs = getBuiltin("node:fs");
    } catch (_) {
        fs = null;
    }
    if (!fs || typeof fs.readFileSync !== "function" || typeof fs.writeFileSync !== "function") {
        throw new Error("node:fs is required to read or write snapshots");
    }
    return fs;
}

function readSnapshotFile(path) {
    let text;
    try {
        text = snapshotFs().readFileSync(path, "utf8");
    } catch (_) {
        return new Map();
    }
    const entries = new Map();
    const pattern = /exports\[`((?:[^`\\]|\\.)*)`\] = `([\s\S]*?)`;/g;
    let match;
    while ((match = pattern.exec(text)) !== null) {
        const key = match[1].replace(/\\`/g, "`").replace(/\\\\/g, "\\");
        entries.set(key, match[2].trim());
    }
    return entries;
}

function writeSnapshotFile(path, entries) {
    const fs = snapshotFs();
    const lines = [];
    for (const [key, value] of entries) {
        const escapedKey = key.replace(/\\/g, "\\\\").replace(/`/g, "\\`");
        const escapedValue = value
            .replace(/\\/g, "\\\\")
            .replace(/`/g, "\\`")
            .replace(/\$\{/g, "\\${");
        lines.push("exports[`" + escapedKey + "`] = `");
        lines.push(escapedValue);
        lines.push("`;");
        lines.push("");
    }
    fs.writeFileSync(path, lines.join("\n"));
}

function serializeSnapshot(value) {
    for (const serializer of snapshotSerializers) {
        const result = serializer(value);
        if (typeof result === "string") return result;
    }
    const json = JSON.stringify(value, null, 2);
    return json === undefined ? String(value) : json;
}

function snapshotKey(context) {
    const name =
        context && context._fullName ? context._fullName : (context && context.name) || "test";
    const index = context ? ++context._snapshotIndex : 1;
    return name + " " + index;
}

function assertSnapshot(value) {
    const context = activeContext;
    const path = snapshotFilePath();
    const entries = readSnapshotFile(path);
    const key = snapshotKey(context);
    const serialized = serializeSnapshot(value);
    const existing = entries.get(key);
    if (existing === undefined) {
        if (isSnapshotUpdateMode()) {
            entries.set(key, serialized);
            writeSnapshotFile(path, entries);
            return;
        }
        const error = new Error(
            "Invalid state: Cannot read snapshot '" +
                key +
                "' from '" +
                path +
                "'. Missing snapshots can be generated by rerunning the command with the " +
                "--test-update-snapshots flag."
        );
        error.code = "ERR_INVALID_STATE";
        throw error;
    }
    if (existing !== serialized) {
        if (isSnapshotUpdateMode()) {
            entries.set(key, serialized);
            writeSnapshotFile(path, entries);
            return;
        }
        const error = new assertModule.AssertionError({
            message:
                "snapshot does not match\n--- expected\n+++ actual\n" +
                "expected: " +
                existing +
                "\nactual: " +
                serialized,
            actual: serialized,
            expected: existing,
            operator: "snapshot",
        });
        throw error;
    }
}

function assertFileSnapshot(value, file) {
    const fs = snapshotFs();
    const serialized = serializeSnapshot(value);
    if (isSnapshotUpdateMode()) {
        fs.writeFileSync(file, serialized);
        return;
    }
    let existing;
    try {
        existing = fs.readFileSync(file, "utf8");
    } catch (cause) {
        const error = new Error(
            "Invalid state: Cannot read snapshot file '" +
                file +
                "'. Missing snapshots can be generated by rerunning the command with the " +
                "--test-update-snapshots flag."
        );
        error.code = "ERR_INVALID_STATE";
        error.cause = cause;
        throw error;
    }
    if (existing !== serialized) {
        throw new assertModule.AssertionError({
            message:
                "snapshot does not match\n--- expected\n+++ actual\n" +
                "expected: " +
                existing +
                "\nactual: " +
                serialized,
            actual: serialized,
            expected: existing,
            operator: "snapshot",
        });
    }
}

assert.snapshot = function snapshot(value) {
    return assertSnapshot(value);
};
assert.fileSnapshot = function fileSnapshot(value, file) {
    if (typeof file !== "string" || file.length === 0) {
        throw new TypeError("file must be a non-empty string");
    }
    return assertFileSnapshot(value, file);
};

const snapshot = {
    setDefaultSnapshotSerializers(serializers) {
        if (!Array.isArray(serializers)) {
            throw new TypeError("serializers must be an array");
        }
        snapshotSerializers = serializers.slice();
    },
    setResolveSnapshotPath(resolver) {
        if (resolver !== null && resolver !== undefined && typeof resolver !== "function") {
            throw new TypeError("resolver must be a function");
        }
        snapshotPathResolver = resolver || null;
    },
};

// ---------------------------------------------------------------------------
// Programmatic reporter (test.run)
// ---------------------------------------------------------------------------

const reporters = [];

function reporterEvent(type, data) {
    const event = { type, data };
    for (const reporter of reporters) {
        try {
            reporter.push(event);
            if (typeof reporter.emit === "function") reporter.emit(type, event);
        } catch (_) {
            // A consumer that has already ended must not break the runner.
        }
    }
}

function run(options) {
    if (options !== undefined && (options === null || typeof options !== "object")) {
        throw new TypeError("options must be an object");
    }
    let Readable = null;
    try {
        const streamModule = getBuiltin("node:stream");
        Readable = streamModule && streamModule.Readable;
    } catch (_) {
        Readable = null;
    }
    if (typeof Readable !== "function") {
        throw new Error("node:stream is required by test.run()");
    }
    const stream = new Readable({
        objectMode: true,
        read() {},
    });
    if (finished) {
        reportAlreadyFinished(stream);
        return stream;
    }
    reporters.push(stream);
    deferredStart();
    return stream;
}

function reportAlreadyFinished(stream) {
    const schedule =
        typeof setTimeout === "function"
            ? (callback) => setTimeout(callback, 0)
            : (callback) => queueMicrotask(callback);
    schedule(() => {
        stream.push({ type: "test:summary", data: { counts: { tests: results.length } } });
        stream.push(null);
    });
}

const it = test;
const suite = describe;
const skip = test.skip;
const todo = test.todo;
const only = test.only;

test.test = test;
test.describe = describe;
test.it = it;
test.suite = suite;
test.skip = test.skip;
test.todo = test.todo;
test.only = test.only;
test.expectFailure = expectFailure;
test.getTestContext = getTestContext;
test.mock = mock;
test.run = run;
test.snapshot = snapshot;
test.before = before;
test.after = after;
test.beforeEach = beforeEach;
test.afterEach = afterEach;
test.assert = assert;

export default test;
