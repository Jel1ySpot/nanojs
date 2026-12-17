import { trackActivity, trackedHook } from "./test/activity.js";
import { rerunState } from "./test/rerun.js";
import { replayDefinition } from "./test/events.js";
import { validateRun } from "./test/options.js";
import { matchers } from "./test/assertions.js";
import { seedFor, ordered, siblingQueue } from "./test/order.js";
import { createMock } from "./test/mock.js";
import { tags as normalizeTags, tagFilters } from "./test/tags.js";
import { definition, info, trace, push, sendEvent, runFiles } from "./test/events.js";
import {
    validateObject,
    validateString,
    validateInteger,
    validateArray,
    validateFunction,
} from "./validators.js";
import runtime from "njs:native/runtime";
import { isModule } from "./module/resolution.js";
import nativeChild from "njs:native/child_process";
import { codedError, invalidArgType, invalidArgValue, outOfRange } from "./errors.js";
import { getBuiltin } from "../registry.js";

if (!globalThis.process || typeof globalThis.process.stdout !== "object") {
    throw new Error("nanojs:node:test requires the process bridge");
}

const assertModule = getBuiltin("node:assert");
const process = globalThis.process;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const sessions = new (getBuiltin("async_hooks").AsyncLocalStorage)();
const contexts = new (getBuiltin("async_hooks").AsyncLocalStorage)();
const childChannel =
    process.env.NODE_TEST_CONTEXT === "child-v8" && typeof process.send === "function";
const defaults = runtime.testOptions ?? {};
const defaultFilters = tagFilters(defaults.tags, "--experimental-test-tag-filter");
function pattern(source) {
    if (source instanceof RegExp) return source;
    const re = /^\/(.*)\/([imsu]*)$/.exec(source);
    return re ? new RegExp(re[1], re[2]) : new RegExp(source);
}
function patterns(values) {
    return values === undefined ? [] : (Array.isArray(values) ? values : [values]).map(pattern);
}
function settings(options) {
    return {
        seed: seedFor(options),
        rerun:
            options.rerunFailuresFilePath === undefined
                ? undefined
                : rerunState(options.rerunFailuresFilePath, options.cwd),
        only: options.only,
        filters: options === defaults ? defaultFilters : tagFilters(options.testTagFilters),
        include: patterns(options.testNamePatterns),
        exclude: patterns(options.testSkipPatterns),
        timeout: options.timeout,
    };
}
const defaultSettings = settings(defaults);
const now =
    typeof performance !== "undefined" && typeof performance.now === "function"
        ? () => performance.now()
        : () => Date.now();

// Keep registration on the test module. Each context wraps its own assertions
// so that plans count calls without modifying node:assert.
const assert = Object.assign({}, assertModule, matchers);
assert.register = function register(name, fn) {
    validateString(name, "name");
    if (typeof fn !== "function") {
        throw invalidArgType("fn", "function", fn);
    }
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
    return contexts.getStore() ?? activeContext ?? undefined;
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
let loading;
let importQueue = Promise.resolve();
const registration = () => sessions.getStore() ?? loading;
const currentSuite = () => registration()?.suite ?? root;
const running = new Set();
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

function recordResult(result, item, context, path = []) {
    const session = sessions.getStore();
    (session?.results ?? results).push(result);
    if (!item) return;
    const data = info(item, context, Math.max(path.length - 1, 0));
    const failed =
        result.status === "failed" || (result.status === "todo" && result.errors.length > 0);
    if (result.status === "skipped") data.skip = true;
    else if (result.status === "todo") data.todo = true;
    if (result.expectFailure) data.expectFailure = true;
    if (context?._hasChildren)
        reporterEvent("test:plan", { nesting: data.nesting + 1, count: context._childrenCount });
    const cause = result.errors[0];
    const error = failed
        ? Object.assign(new Error(cause?.message ?? String(cause)), {
              code: "ERR_TEST_FAILURE",
              failureType: cause?.failureType ?? "testCodeFailure",
              cause,
          })
        : undefined;
    data.details = { type: item.kind, error, duration_ms: result.durationMs, passed: !failed };
    (session?.settings ?? defaultSettings).rerun?.finish(data);
    result.passedOnAttempt = data.details.passed_on_attempt;
    reporterEvent("test:complete", data);
    reporterEvent(failed ? "test:fail" : "test:pass", data);
    for (const message of result.diagnostics)
        reporterEvent("test:diagnostic", { ...data, message, level: "info" });
}
function begin(item, context, path) {
    const data = info(item, context, Math.max(path.length - 1, 0));
    const saved = (sessions.getStore()?.settings ?? defaultSettings).rerun?.start(data);
    for (const kind of ["enqueue", "dequeue", "start"]) reporterEvent("test:" + kind, data);
    return saved;
}

function settleSkippedTree(node) {
    if (node.kind === "suite") {
        for (const child of node.children) settleSkippedTree(child);
    }
    if (node.resolve) {
        node.resolve();
        node.resolve = null;
    }
}

function normalizeOptions(options) {
    if (options === undefined || options === null) return {};
    if (typeof options !== "object") {
        throw invalidArgType("options", "object", options);
    }
    const copy = {};
    if (options.skip !== undefined) copy.skip = !!options.skip;
    if (options.todo !== undefined) copy.todo = typeof options.todo === "string" || !!options.todo;
    if (options.only !== undefined) copy.only = !!options.only;
    if (options.expectFailure !== undefined) {
        const expected = options.expectFailure;
        if (
            expected &&
            typeof expected === "object" &&
            !(expected instanceof RegExp) &&
            !Object.keys(expected).length
        )
            throw invalidArgValue("options.expectFailure", expected, "must not be an empty object");
        copy.expectFailure = expected === "" ? true : expected;
    }
    const { timeout, concurrency, tags, signal } = options;
    if (timeout != null) {
        if (typeof timeout !== "number") throw invalidArgType("timeout", "number", timeout);
        if (!(timeout >= 0) || (timeout > 2147483647 && timeout !== Infinity))
            throw outOfRange("timeout");
        copy.timeout = timeout;
    }
    if (concurrency != null && typeof concurrency !== "boolean") {
        if (typeof concurrency !== "number")
            throw invalidArgType("concurrency", ["number", "boolean"], concurrency);
        if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4294967295)
            throw outOfRange("concurrency");
    }
    if (tags !== undefined) copy.tags = normalizeTags(tags);
    if (concurrency != null) copy.concurrency = concurrency;
    if (signal !== undefined) {
        if (
            !signal ||
            typeof signal.addEventListener !== "function" ||
            typeof signal.aborted !== "boolean"
        )
            throw invalidArgType("signal", "AbortSignal", signal);
        copy.signal = signal;
    }
    if (options.plan !== undefined) {
        validatePlan(options.plan);
        copy.plan = options.plan;
    }
    return copy;
}

function validatePlan(count) {
    if (typeof count !== "number") throw invalidArgType("count", "number", count);
    if (!Number.isSafeInteger(count) || count < 0) throw outOfRange("count");
}

function normalizeTestArguments(name, options, fn) {
    if (typeof name === "function") {
        fn = name;
        name = undefined;
        options = undefined;
    } else if (name !== null && typeof name === "object") {
        fn = options;
        options = name;
        name = undefined;
    }
    if (typeof options === "function") {
        fn = options;
        options = undefined;
    }
    const parsed = normalizeOptions(options);
    if (options?.fn !== undefined) fn = options.fn;
    if (options?.name !== undefined) name = options.name;
    if (fn !== undefined && typeof fn !== "function") throw invalidArgType("fn", "function", fn);
    if (name === undefined) name = fn?.name || "<anonymous>";
    if (typeof name !== "string") throw invalidArgType("name", "string", name);

    return { name, options: parsed, fn };
}

function registerTest(name, options, fn, forced) {
    const parsed = normalizeTestArguments(name, options, fn);
    const merged = Object.assign({}, parsed.options, forced || {});
    const item = {
        kind: "test",
        parent: currentSuite(),
        name: parsed.name,
        options: merged,
        fn: parsed.fn,
        only: !!merged.only,
        promise: null,
        resolve: null,
    };
    return registerItem(item);
}

function registerItem(item) {
    // A suite must finish registering before any of its children can run.
    // Awaiting a nested definition must not wait for its execution.
    item.promise = new Promise((resolve) => {
        item.resolve = resolve;
    });
    definition(item, registration()?.file ?? entryPath());
    item.parent.children.push(item);
    deferredStart();
    return item.parent.parent ? Promise.resolve() : item.promise;
}

function test(name, options, fn) {
    return registerTest(name, options, fn);
}

function describe(name, options, fn) {
    const normalized = normalizeTestArguments(name, options, fn);
    name = normalized.name;
    fn = normalized.fn;
    const parsed = normalized.options;
    const item = createSuite(currentSuite(), name, parsed);
    const completion = registerItem(item);
    if (parsed.skip || !fn) return completion;
    const names = suiteChain(item)
        .map((s) => s.name)
        .filter(Boolean);
    const context = makeContext(item, names, null);
    item.context = context;
    const session = registration();
    try {
        const build = sessions.run({ ...session, suite: item }, () =>
            contexts.run(context, () => fn.call(context, context))
        );
        if (build?.then)
            item.build = Promise.resolve(build).catch((error) => {
                item.loadError = error;
            });
    } catch (error) {
        item.loadError = error;
    }
    return completion;
}

function addHook(kind, fn) {
    if (typeof fn !== "function") throw new TypeError("hook must be a function");
    const session = registration();
    fn = trackedHook(kind, fn, session?.file ?? entryPath());
    if (kind === "before" && session?.manual && !currentSuite().parent) {
        session.ready.push(invokeHook(fn, []));
        return;
    }
    currentSuite()[kind].push(fn);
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

function waitForCondition(condition, interval, timeout) {
    return new Promise((resolve, reject) => {
        let cause, retry;
        let done = false;
        const deadline = realSetTimeout(() => {
            done = true;
            if (retry !== undefined) realClearTimeout(retry);
            reject(new Error("waitFor() timed out", { cause }));
        }, timeout);
        async function check() {
            try {
                const result = await condition();
                if (done) return;
                realClearTimeout(deadline);
                resolve(result);
            } catch (error) {
                if (done) return;
                cause = error;
                retry = realSetTimeout(check, interval);
            }
        }
        check();
    });
}

function makeContext(testItem, path, parentContext) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const tags = new Set(parentContext?.tags);
    for (const suite of suiteChain(testItem?.parent))
        for (const tag of suite.options.tags || []) tags.add(tag);
    for (const tag of testItem?.options.tags || []) tags.add(tag);
    const context = {
        fullName: path.join(" > ") || "<root>",
        filePath: testItem?.entryFile ?? entryPath(),
        workerId: Number(process.env.NODE_TEST_WORKER_ID ?? 1),
        _parentId: parentContext?._id ?? testItem?.parent?.id ?? 0,
        _id: testItem?.id ?? 0,
        attempt: (registration()?.settings ?? defaultSettings).rerun?.attempt ?? 0,
        passed: false,
        tags: Object.freeze([...tags]),
        mock: createMock(),
        signal: controller?.signal,
        _controller: controller,
        _after: [],
        _beforeEach: [],
        _afterEach: [],
        beforeEach(fn) {
            if (typeof fn !== "function") throw invalidArgType("fn", "function", fn);
            this._beforeEach.push(fn);
        },
        afterEach(fn) {
            if (typeof fn !== "function") throw invalidArgType("fn", "function", fn);
            this._afterEach.push(fn);
        },
        after(fn) {
            if (typeof fn !== "function") throw invalidArgType("fn", "function", fn);
            this._after.push(fn);
        },
        waitFor(condition, options = {}) {
            if (typeof condition !== "function")
                throw invalidArgType("condition", "function", condition);
            if (!options || typeof options !== "object")
                throw invalidArgType("options", "object", options);
            const { interval = 50, timeout = 1000 } = options;
            for (const [key, value] of Object.entries({ interval, timeout })) {
                if (typeof value !== "number")
                    throw invalidArgType("options." + key, "number", value);
                if (!Number.isFinite(value) || value < 0) throw outOfRange("options." + key);
            }
            return waitForCondition(condition, interval, timeout);
        },
        name: path.length ? path[path.length - 1] : testItem?.name || "<root>",
        _plan: testItem?.options.plan,
        _count: 0,
        plan(count, options = {}) {
            validatePlan(count);
            validateObject(options, "options");
            const { wait = false } = options;
            if (typeof wait !== "boolean" && typeof wait !== "number")
                throw invalidArgType("options.wait", ["boolean", "number"], wait);
            if (typeof wait === "number") validateInteger(wait, "options.wait", 0);
            this._wait = wait;
            if (this._plan !== undefined)
                throw Object.assign(new Error("A plan already exists"), {
                    code: "ERR_TEST_FAILURE",
                });
            this._plan = count;
        },
        _fullName: path.join(" > "),
        _snapshotIndex: 0,
        _diagnostics: [],
        _pending: new Set(),
        _subtestErrors: [],
        _skip: false,
        _todo: false,
        log(message, data) {
            validateString(message, "message");
            reporterEvent("test:log", {
                ...info(testItem ?? root, this, Math.max(0, path.length - 1)),
                message,
                data,
            });
            this._diagnostics.push(message);
        },
        diagnostic(message) {
            this._diagnostics.push(String(message));
        },
        test(name, options, fn) {
            const normalized = normalizeTestArguments(name, options, fn);
            name = normalized.name;
            fn = normalized.fn;
            const parsed = normalized.options;
            if (testItem && testItem.options.expectFailure && parsed.expectFailure === undefined) {
                // Subtests created inside an `expectFailure` test inherit the
                // expectation, matching Node's parent lookup.
                parsed.expectFailure = testItem.options.expectFailure;
            }
            const child = {
                kind: "test",
                parent: testItem ? testItem.parent : currentSuite(),
                name,
                options: parsed,
                fn,
                only: false,
                promise: null,
                resolve: null,
            };
            definition(child, testItem?.entryFile ?? entryPath());
            child.promise = new Promise((resolve) => {
                child.resolve = resolve;
            });
            this._hasChildren = true;
            this._childrenCount = (this._childrenCount ?? 0) + 1;
            this._count++;
            if (this._count >= this._plan) this._resolvePlan?.();
            const childPath = path.concat(name);
            const seed = (sessions.getStore()?.settings ?? defaultSettings).seed;
            const enqueue = (this._enqueue ??= siblingQueue(seed, testItem?.options.concurrency));
            const promise = enqueue(() => {
                if (!this.signal?.aborted) return executeRuntimeTest(child, childPath, this);
                const context = makeContext(child, childPath, this);
                const error = Object.assign(
                    new Error("test did not finish before its parent and was cancelled"),
                    { failureType: "cancelledByParent", code: "ERR_TEST_FAILURE" }
                );
                begin(child, context, childPath);
                recordResult(
                    makeResult(childPath.join(" > "), "failed", [], [error], 0),
                    child,
                    context,
                    childPath
                );
                child.resolve();
            });
            this._pending.add(promise);
            promise.then(
                () => this._pending.delete(promise),
                () => this._pending.delete(promise)
            );
            return promise.then(() => undefined);
        },
        skip() {
            this._skip = true;
        },
        todo() {
            this._todo = true;
        },
    };
    context.assert = {};
    for (const [name, fn] of Object.entries(assert)) {
        if (
            ["register", "AssertionError", "CallTracker", "strict", "Assert", "options"].includes(
                name
            )
        )
            continue;
        context.assert[name] =
            typeof fn === "function"
                ? function (...args) {
                      context._count++;
                      if (context._count >= context._plan) context._resolvePlan?.();
                      return fn.apply(context, args);
                  }
                : fn;
    }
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
    running.add(context);
    activeContext = context;
    try {
        await contexts.run(context, () => hook.call(context, context));
        await waitForPending(context);
        return context;
    } finally {
        running.delete(context);
        activeContext = previous;
    }
}

function runBody(item, context) {
    if (item.fn.length < 2) return item.fn.call(context, context);
    const { promise, resolve, reject } = Promise.withResolvers();
    let called = false;
    function done(error) {
        if (called) throw codedError("ERR_TEST_FAILURE", "Callback invoked multiple times");
        called = true;
        if (error) reject(error);
        else resolve();
    }
    const result = item.fn.call(context, context, done);
    if (typeof result?.then === "function") {
        promise.catch(() => {});
        return Promise.resolve(result).then(() => {
            throw codedError("ERR_TEST_FAILURE", "passed a callback but also returned a Promise");
        });
    }
    return promise;
}

async function runWithPlan(item, context) {
    await runBody(item, context);
    await waitForPending(context);
    if (!context._wait || context._count >= context._plan || context.signal?.aborted) return;
    let timer;
    try {
        await new Promise((resolve) => {
            context._resolvePlan = resolve;
            context.signal?.addEventListener("abort", resolve, { once: true });
            if (typeof context._wait === "number") timer = realSetTimeout(resolve, context._wait);
        });
    } finally {
        if (timer !== undefined) realClearTimeout(timer);
        context.signal?.removeEventListener("abort", context._resolvePlan);
        context._resolvePlan = undefined;
    }
}
async function invokeTest(item, context) {
    const { signal, timeout = (sessions.getStore()?.settings ?? defaultSettings).timeout } =
        item.options;
    if (!signal && !(timeout > 0 && Number.isFinite(timeout))) return runWithPlan(item, context);
    if (timeout > 0 && Number.isFinite(timeout) && !realSetTimeout)
        throw Object.assign(new Error("Test timeouts require async-io"), {
            code: "ERR_NANOJS_UNSUPPORTED",
        });
    let timer, abort;
    const cancelled = new Promise((_, reject) => {
        abort = () => {
            context._controller?.abort(signal.reason);
            reject(signal.reason);
        };
        signal?.addEventListener("abort", abort, { once: true });
        if (timeout > 0 && Number.isFinite(timeout))
            timer = realSetTimeout(() => {
                const error = Object.assign(new Error("test timed out after " + timeout + "ms"), {
                    code: "ERR_TEST_FAILURE",
                    failureType: "testTimeoutFailure",
                });
                context._controller?.abort(error);
                reject(error);
            }, timeout);
    });
    try {
        if (signal?.aborted) {
            abort();
            return await cancelled;
        }
        return await Promise.race([cancelled, runWithPlan(item, context)]);
    } finally {
        if (timer !== undefined) realClearTimeout(timer);
        signal?.removeEventListener("abort", abort);
    }
}

function replayPass(item, context, path, saved) {
    for (const node of saved.children) {
        const child = replayDefinition(node, item.entryFile);
        const names = path.concat(child.name);
        const childContext = makeContext(child, names, context);
        const prior = begin(child, childContext, names);
        if (!prior)
            throw codedError(
                "ERR_INVALID_STATE",
                "Missing result for replayed subtest " + child.name
            );
        replayPass(child, childContext, names, prior);
    }
    context._hasChildren = saved.children.length > 0;
    context._childrenCount = saved.children.length;
    context.passed = true;
    recordResult(
        makeResult(
            path.join(" > "),
            item.options.todo ? "todo" : "passed",
            [],
            [],
            saved.duration_ms
        ),
        item,
        context,
        path
    );
    item.resolve?.();
}
function executeRuntimeTest(testItem, path, parentContext) {
    const context = makeContext(testItem, path, parentContext);
    const config = sessions.getStore()?.settings ?? defaultSettings;
    const matches = (regex) => regex.test(context.name) || regex.test(context.fullName);
    if (
        !config.filters.every((fn) => fn(context.tags)) ||
        config.exclude.some(matches) ||
        (config.include.length && !config.include.some(matches))
    ) {
        settleSkippedTree(testItem);
        return testItem.promise;
    }
    const saved = begin(testItem, context, path);
    if (saved) {
        replayPass(testItem, context, path, saved);
        return testItem.promise;
    }
    return trace(testItem, () =>
        contexts.run(context, () => executeBody(testItem, path, parentContext, context))
    );
}
async function executeBody(testItem, path, parentContext, context) {
    const fullName = path.join(" > ");
    const startedAt = now();
    if (testItem.options.skip) {
        const result = makeResult(fullName, "skipped", [], [], 0);
        recordResult(result, testItem, context, path);
        if (testItem.resolve) testItem.resolve();
        return result;
    }
    running.add(context);
    const errors = [];
    let skipped = false;
    let todo = !!testItem.options.todo;
    const hooks = suiteChain(testItem.parent);
    if (parentContext)
        hooks.push({
            owner: parentContext,
            beforeEach: parentContext._beforeEach,
            afterEach: parentContext._afterEach,
        });

    // The argument describes the child, while getTestContext observes the
    // suite or parent test that registered the hook.
    const invokeEach = (suite, hook) =>
        contexts.run(suite.owner ?? suite.context ?? context, () => hook.call(context, context));

    for (const suite of hooks) {
        for (const hook of suite.beforeEach) {
            try {
                await invokeEach(suite, hook);
            } catch (error) {
                errors.push(error);
            }
            if (errors.length || skipped) break;
        }
        if (errors.length || skipped) break;
    }

    if (!errors.length && !skipped && typeof testItem.fn === "function") {
        try {
            await trackActivity(testItem, () => invokeTest(testItem, context));
        } catch (error) {
            errors.push(error);
        }
    }
    if (context._skip) skipped = true;
    if (context._todo) todo = true;

    if (context._pending.size) await waitForPending(context);
    for (const error of context._subtestErrors) errors.push(error);

    for (const suite of hooks.slice().reverse()) {
        for (const hook of suite.afterEach) {
            try {
                await invokeEach(suite, hook);
            } catch (error) {
                errors.push(error);
            }
        }
    }

    context.passed = errors.length === 0;
    for (const hook of context._after) {
        try {
            await hook(context);
        } catch (error) {
            errors.push(error);
            context.passed = false;
        }
    }
    if (!skipped && context._plan !== undefined && context._count !== context._plan) {
        errors.push(
            Object.assign(
                new Error("Expected " + context._plan + " assertions, received " + context._count),
                { code: "ERR_TEST_FAILURE" }
            )
        );
    }
    context._controller?.abort();
    running.delete(context);
    context.mock.reset();

    const expected =
        testItem.options.expectFailure ??
        suiteChain(testItem.parent)
            .reverse()
            .find((s) => s.options.expectFailure !== undefined)?.options.expectFailure;
    const expectFailure = !!expected;
    const config =
        expected &&
        typeof expected === "object" &&
        !(expected instanceof RegExp) &&
        Object.keys(expected).every((k) => k === "label" || k === "match");
    const match = config
        ? expected.match
        : typeof expected === "string" || typeof expected === "boolean"
          ? undefined
          : expected;
    let status;
    if (skipped) status = "skipped";
    else if (todo) status = "todo";
    else if (expectFailure) {
        if (errors.length || context._hasChildren) {
            status = "passed";
            if (errors.length && match !== undefined) {
                try {
                    assertModule.throws(() => {
                        throw errors[0];
                    }, match);
                } catch (error) {
                    status = "failed";
                    errors.unshift(error);
                }
            }
        } else {
            status = "failed";
            errors.push(
                Object.assign(new Error("test was expected to fail but passed"), {
                    failureType: "expectedFailure",
                })
            );
        }
    } else if (errors.length) status = "failed";
    else status = "passed";
    const result = makeResult(fullName, status, context._diagnostics, errors, now() - startedAt);
    result.expectFailure = expectFailure;
    result.label = typeof expected === "string" ? expected : config ? expected.label : undefined;
    recordResult(result, testItem, context, path);
    if (status === "failed" && parentContext !== null) {
        parentContext._subtestErrors.push(errors[0] || new Error("subtest failed: " + fullName));
    }
    if (testItem.resolve) testItem.resolve();
    return result;
}

async function runTopLevelTest(testItem, path) {
    return executeRuntimeTest(testItem, path.concat(testItem.name), null);
}

async function runSuite(suite, path) {
    await suite.build;
    if (!suite.parent) return trace(suite, () => runChildren(suite, path));
    const context = suite.context ?? makeContext(suite, path, null);
    const config = sessions.getStore()?.settings ?? defaultSettings;
    if (config.filters.length || config.include.length || config.exclude.length) {
        const selected = (node, parents) => {
            const names = parents.concat(node.name);
            const matches = (re) => re.test(names.join(" > ")) || re.test(node.name);
            if (config.exclude.some(matches)) return false;
            if (node.kind === "suite") return node.children.some((child) => selected(child, names));
            const tags = suiteChain(node.parent)
                .flatMap((parent) => parent.options.tags ?? [])
                .concat(node.options.tags ?? []);
            return (
                (!config.include.length || config.include.some(matches)) &&
                config.filters.every((test) => test(tags))
            );
        };
        if (!selected(suite, path.slice(0, -1))) {
            settleSkippedTree(suite);
            return;
        }
    }
    const start = now();
    const target = sessions.getStore()?.results ?? results;
    const offset = target.length;
    begin(suite, context, path);
    if (
        !sessions.getStore()?.manual &&
        !childChannel &&
        (!defaults.reporter || defaults.reporter === "tap")
    ) {
        for (const message of context._diagnostics) process.stdout.write("# " + message + "\n");
    }
    await trace(suite, () => runChildren(suite, path));
    const expected = suite.options.expectFailure;
    const passed = expected
        ? target.length > offset
        : !target.slice(offset).some((r) => r.status === "failed");
    const data = info(suite, context, path.length - 1);
    if (suite.options.skip) data.skip = true;
    else if (suite.options.todo) data.todo = true;
    if (expected) data.expectFailure = true;
    data.details = { type: "suite", passed, duration_ms: now() - start };
    config.rerun?.finish(data);
    if (!sessions.getStore()?.manual && !childChannel) {
        const result = makeResult(
            path.join(" > "),
            passed ? "passed" : "failed",
            [],
            [],
            data.details.duration_ms
        );
        result.suite = true;
        result.expectFailure = !!expected;
        result.label = typeof expected === "string" ? expected : expected?.label;
        target.push(result);
    }
    reporterEvent("test:complete", data);
    reporterEvent(passed ? "test:pass" : "test:fail", data);
    suite.resolve?.();
}
async function runChildren(suite, path) {
    const onlyMode = (sessions.getStore()?.settings ?? defaultSettings).only && containsOnly(suite);
    const children = ordered(
        suite.children,
        (sessions.getStore()?.settings ?? defaultSettings).seed
    );
    const selected = children.filter((child) => selectedByOnly(child, onlyMode));
    if (
        !selected.length &&
        suite === root &&
        !children.length &&
        suite.before.length === 0 &&
        suite.after.length === 0
    )
        return;
    if (suite.options.todo && children.length) {
        for (const child of children) child.options.todo = true;
    }
    if (suite.options.skip || (suite.options.todo && !children.length)) {
        const name = path.concat(suite.name).join(" > ");
        recordResult(
            makeResult(name || suite.name, suite.options.skip ? "skipped" : "todo", [], [], 0)
        );
        for (const child of children) settleSkippedTree(child);
        return;
    }
    if (!suite.loadError && selected.length === 0 && !suite.before.length && !suite.after.length) {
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
            await invokeHook(hook, path);
        } catch (error) {
            if (suite.options.todo) {
                for (const child of children) {
                    const childPath = path.concat(child.name);
                    const context = makeContext(child, childPath, null);
                    begin(child, context, childPath);
                    recordResult(
                        makeResult(child.name, "todo", [], [error], 0),
                        child,
                        context,
                        childPath
                    );
                }
                beforeFailed = true;
                break;
            }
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
        let cursor = 0;
        async function runNext() {
            while (cursor < children.length) {
                const child = children[cursor++];
                if (!selectedByOnly(child, onlyMode)) {
                    settleSkippedTree(child);
                    continue;
                }
                if (child.kind === "test") await runTopLevelTest(child, path);
                else await runSuite(child, path.concat(child.name));
            }
        }
        const limit =
            suite.options.concurrency === true ? children.length : suite.options.concurrency || 1;
        if (limit === 1) await runNext();
        else await Promise.all(Array.from({ length: Math.min(limit, children.length) }, runNext));
    } else {
        for (const child of children) settleSkippedTree(child);
    }
    for (const hook of suite.after) {
        try {
            await invokeHook(hook, path);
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
    if (defaultSettings.seed !== undefined)
        lines.push("# Randomized test order seed: " + defaultSettings.seed);
    let suites = 0;
    let pass = 0;
    let fail = 0,
        cancelled = 0;
    let skipped = 0;
    let todo = 0;
    results.forEach((result, index) => {
        const ok = result.status !== "failed";
        let directive = "";
        if (result.suite) suites++;
        else if (result.status === "skipped") {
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
        if (result.passedOnAttempt !== undefined)
            directive += " (passed on attempt " + result.passedOnAttempt + ")";
        if (result.expectFailure)
            directive =
                " # EXPECTED FAILURE" + (result.label ? " " + escapeTapName(result.label) : "");
        if (result.status === "failed" && result.errors[0]?.failureType === "testTimeoutFailure")
            cancelled++;
        lines.push(
            (ok ? "ok " : "not ok ") +
                (index + 1) +
                " - " +
                escapeTapName(result.name.split(" > ").at(-1)) +
                directive
        );
        if (ok && result.status === "passed")
            lines.push("  ---", "  duration_ms: " + result.durationMs.toFixed(3), "  ...");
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
    lines.push("# tests " + (results.length - suites));
    lines.push("# suites " + suites);
    lines.push("# pass " + pass);
    lines.push("# fail " + (fail - cancelled));
    lines.push("# cancelled " + cancelled);
    lines.push("# skipped " + skipped);
    lines.push("# todo " + todo);
    lines.push("# duration_ms " + (now() - totalStart).toFixed(3));
    if (!childChannel && (!defaults.reporter || defaults.reporter === "tap")) {
        const text = lines.join("\n") + "\n";
        if (defaults.destination && !["stdout", "stderr"].includes(defaults.destination))
            getBuiltin("fs").writeFileSync(defaults.destination, text);
        else (defaults.destination === "stderr" ? process.stderr : process.stdout).write(text);
    }
    if (defaults.reporter && defaults.reporter !== "tap") {
        for (const line of lines.slice(-8))
            reporterEvent("test:diagnostic", { nesting: 0, level: "info", message: line.slice(2) });
    }
    reporterEvent("test:plan", { count: root.children.length, nesting: 0 });
    if (fail > 0) process.exitCode = 1;

    if (defaultSettings.rerun) {
        if (childChannel) sendEvent("test:rerun", defaultSettings.rerun.current);
        else defaultSettings.rerun.save();
    }
    reporterEvent("test:summary", {
        success: fail === 0,
        counts: {
            tests: results.length - suites,
            suites,
            pass,
            fail,
            passed: pass,
            failed: fail,
            cancelled,
            skipped,
            todo,
            expectFailure: results.filter((result) => result.expectFailure).length,
        },
        duration_ms: now() - totalStart,
    });
    for (const reporter of reporters) if (!reporter.destroyed) reporter.push(null);
    if (defaults.forceExit && (!defaults.reporter || defaults.reporter === "tap"))
        process.stdout.write("", () => process.exit(process.exitCode ?? 0));
}

function deferredStart() {
    if (registration()?.manual || started || defaults.local) return;
    const start = () => {
        if (started) return;
        started = true;
        // A pending promise alone cannot keep the event loop alive.
        const pendingAtExit = () => {
            if (finished) return;
            const name = running.values().next().value?.fullName || "unfinished test";
            const error = new Error("Promise resolution is still pending at exit");
            recordResult(makeResult(name, "failed", [], [error], 0));
            finished = true;
            printTap();
        };
        process.once("exit", pendingAtExit);
        runRoot()
            .finally(() => process.removeListener("exit", pendingAtExit))
            .catch((error) => {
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
    mock.reset();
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
    const parsed = normalizeTestArguments(name, options, fn);
    return describe(parsed.name, Object.assign(parsed.options, flag), parsed.fn);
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

const mock = createMock();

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
    const context = getTestContext();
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
        throw codedError(
            "ERR_INVALID_STATE",
            "Invalid state: Cannot read snapshot '" +
                key +
                "' from '" +
                path +
                "'. Missing snapshots can be generated by rerunning the command with the " +
                "--test-update-snapshots flag.",
            Error
        );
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

function assertFileSnapshot(value, file, serializers) {
    const fs = snapshotFs();
    const serialized = serializers
        ? serializers.reduce((v, fn) => fn(v), value)
        : serializeSnapshot(value);
    if (isSnapshotUpdateMode()) {
        fs.mkdirSync(getBuiltin("path").dirname(file), { recursive: true });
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
assert.fileSnapshot = function fileSnapshot(value, file, options = {}) {
    validateString(file, "path");
    validateObject(options, "options");
    const { serializers } = options;
    if (serializers !== undefined) {
        validateArray(serializers, "options.serializers");
        serializers.forEach((fn, i) => validateFunction(fn, "options.serializers[" + i + "]"));
    }
    return assertFileSnapshot(value, file, serializers);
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
if (!defaults.local && defaults.reporter && defaults.reporter !== "tap" && !childChannel) {
    const stream = new (getBuiltin("stream").Readable)({ objectMode: true, read() {} });
    reporters.push(stream);
    const output = stream.compose(getBuiltin("node:test/reporters")[defaults.reporter]);
    const dest = defaults.destination;
    if (dest && dest !== "stdout" && dest !== "stderr") {
        const file = getBuiltin("fs").createWriteStream(dest);
        if (defaults.forceExit) file.once("finish", () => process.exit(process.exitCode ?? 0));
        output.pipe(file);
    } else {
        const target = dest === "stderr" ? process.stderr : process.stdout;
        if (defaults.forceExit)
            output.once("end", () => target.write("", () => process.exit(process.exitCode ?? 0)));
        output.pipe(target, { end: false });
    }
}

function reporterEvent(type, data) {
    const stream = sessions.getStore()?.stream;
    if (stream) {
        const { entryFile, ...local } = data;
        if (type === "test:pass" || type === "test:fail") {
            if (data.details?.type === "suite") sessions.getStore().suites++;
            if (!data.nesting) sessions.getStore().top++;
        }
        return push(stream, type, local);
    }
    if (childChannel) sendEvent(type, data);
    for (const reporter of reporters) push(reporter, type, data);
}
async function runLocal(stream, files, options, config) {
    const path = getBuiltin("path");
    const cwd = path.resolve(options.cwd ?? process.cwd());
    const suite = createSuite(null, "", {});
    const session = {
        manual: true,
        suite,
        stream,
        settings: config,
        results: [],
        ready: [],
        suites: 0,
        top: 0,
    };
    config.only = options.only ?? true;
    if (defaults.local) {
        for (const key of ["before", "after", "beforeEach", "afterEach", "children"])
            suite[key].push(...root[key].splice(0));
        for (const child of suite.children) child.parent = suite;
    }
    const started = now();
    await sessions.run(session, async () => {
        for (const hook of suite.before.splice(0)) await invokeHook(hook, []);
        for (const name of files) {
            const file = path.resolve(cwd, name);
            session.file = file;
            try {
                const load = async () => {
                    loading = session;
                    try {
                        if (file.endsWith(".cjs") || (file.endsWith(".js") && !isModule(file)))
                            getBuiltin("module").createRequire(file)(file);
                        else await runtime.importMain(file, {});
                    } finally {
                        loading = undefined;
                    }
                };
                const prior = importQueue;
                let release;
                importQueue = new Promise((resolve) => {
                    release = resolve;
                });
                try {
                    await prior;
                    await load();
                } finally {
                    release();
                }
                await Promise.all(session.ready.splice(0));
            } catch (cause) {
                const item = { name, kind: "test", parent: suite };
                definition(item, file);
                item.file = file;
                const data = info(item, null, 0);
                reporterEvent("test:enqueue", data);
                data.details = { type: "test", error: cause, passed: false };
                reporterEvent("test:fail", data);
                session.results.push(makeResult(name, "failed", [], [cause], 0));
            }
        }
        await runSuite(suite, []);
        const failed = session.results.filter((result) => result.status === "failed").length;
        const passed = session.results.filter((result) => result.status === "passed").length;
        reporterEvent("test:plan", { count: session.top, nesting: 0 });
        const counts = {
            tests: session.results.length,
            suites: session.suites,
            pass: passed,
            fail: failed,
            cancelled: 0,
            skipped: session.results.filter((r) => r.status === "skipped").length,
            todo: session.results.filter((r) => r.status === "todo").length,
        };
        const duration_ms = now() - started;
        for (const [name, value] of Object.entries({ ...counts, duration_ms }))
            reporterEvent("test:diagnostic", {
                level: "info",
                nesting: 0,
                message: name + " " + value,
            });
        reporterEvent("test:summary", {
            success: !failed,
            counts: { ...counts, passed, failed },
            duration_ms,
        });
    });
}
function discover(cwd, inside = false) {
    const files = [];
    const path = getBuiltin("path");
    for (const entry of getBuiltin("fs")
        .readdirSync(cwd, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        const file = path.join(cwd, entry.name);
        if (entry.isDirectory() && ![".git", "node_modules", "target", "deps"].includes(entry.name))
            files.push(...discover(file, inside || /^(?:test|tests)$/.test(entry.name)));
        if (
            entry.isFile() &&
            /\.[cm]?js$/.test(entry.name) &&
            (inside || /^(?:test(?:-|\.)|.*[._-]test\.|.*\.spec\.)/.test(entry.name))
        )
            files.push(file);
    }
    return files;
}
function run(options) {
    if (options !== undefined) validateObject(options, "options");
    options ??= {};
    validateRun(options);
    const config = settings({
        ...defaults,
        ...options,
        testTagFilters: options.testTagFilters ?? defaults.tags,
    });
    const { Readable } = getBuiltin("stream");
    class TestsStream extends Readable {
        constructor() {
            super({ objectMode: true });
        }
        _read() {}
    }
    const stream = new TestsStream();
    if (options.globPatterns) {
        const fs = getBuiltin("fs");
        const files = new Set();
        for (const pattern of options.globPatterns)
            for (const name of fs.globSync(pattern, { cwd: options.cwd })) files.add(name);
        options = { ...options, files: [...files] };
    }
    if (options.files === undefined && options.cwd !== undefined) {
        let files;
        try {
            files = discover(options.cwd);
        } catch (error) {
            if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
            files = [];
        }
        options = { ...options, files };
    }
    if (options.files !== undefined) {
        if (!nativeChild)
            throw Object.assign(new Error("File runs require async-io"), {
                code: "ERR_NANOJS_UNSUPPORTED",
            });
        if (process.env.NODE_TEST_CONTEXT === "child-v8") {
            process.emitWarning(
                "node:test run() is being called recursively within a test file. Skipping running files."
            );
            stream.push(null);
            return stream;
        }
        const shard = options.shard;
        const files = ordered(
            shard
                ? options.files.filter((_, i) => i % shard.total === shard.index - 1)
                : options.files,
            config.seed
        );
        const execute = options.isolation === "none" ? runLocal : runFiles;
        process.nextTick(async () => {
            try {
                if (options.signal?.aborted) {
                    stream.push(null);
                    return;
                }
                if (options.coverage)
                    process.emitWarning(
                        "coverage could not be collected: the V8 inspector is unavailable"
                    );
                let hooks;
                if (options.globalSetupPath) {
                    const file = getBuiltin("path").resolve(
                        options.cwd ?? process.cwd(),
                        options.globalSetupPath
                    );
                    const ns = await runtime.importMain(file, {});
                    hooks = ns.default ?? ns;
                    await hooks.globalSetup?.();
                }
                try {
                    if (config.seed !== undefined)
                        push(stream, "test:diagnostic", {
                            nesting: 0,
                            level: "info",
                            message: "Randomized test order seed: " + config.seed,
                        });
                    if (options.setup) await options.setup(stream);
                    await execute(stream, files, options, config);
                    config.rerun?.save();
                } finally {
                    await hooks?.globalTeardown?.();
                }
                stream.push(null);
            } catch (error) {
                stream.destroy(error);
            }
        });
        return stream;
    }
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
