import { path } from "../../core.js";
import { getBuiltin } from "../../registry.js";
import { subscribed } from "../diagnostics.js";
import stack from "njs:native/stack";

let nextId = 1;
export function replayDefinition(node, entryFile) {
    return {
        ...node,
        kind: node.type ?? "test",
        options: { tags: node.tags },
        entryFile,
        id: nextId++,
    };
}
export function definition(item, file) {
    const site = stack.capture
        ? stack.capture(14, false).find((frame) => path.isAbsolute(frame.scriptName ?? ""))
        : stack.sourcePosition();
    item.id = nextId++;
    item.file = site?.scriptName ?? stack.scriptFilename() ?? file;
    item.entryFile = file;
    item.line = site?.lineNumber;
    item.column = site?.columnNumber;
}
export function info(item, context, nesting) {
    return {
        name: item.name,
        type: item.kind,
        testId: item.id,
        parentId: context?._parentId ?? item.parent?.id ?? 0,
        file: item.file,
        entryFile: item.entryFile,
        line: item.line,
        column: item.column,
        nesting,
        tags: context?.tags ?? [],
    };
}
export function trace(item, execute) {
    const data = { name: item.name || "<root>", type: item.kind };
    const start = subscribed("tracing:node.test:start");
    const run = async () => {
        try {
            const result = await execute();
            if (result?.status === "failed")
                subscribed("tracing:node.test:error")?.publish({
                    ...data,
                    error: result.errors[0],
                });
            return result;
        } catch (error) {
            subscribed("tracing:node.test:error")?.publish({ ...data, error });
            throw error;
        } finally {
            subscribed("tracing:node.test:end")?.publish(data);
        }
    };
    return start ? start.runStores(data, run) : run();
}
export function sendEvent(type, data) {
    const error = data.details?.error;
    if (error)
        data = {
            ...data,
            details: {
                ...data.details,
                error: {
                    message: error.message,
                    stack: error.stack,
                    code: error.code,
                    failureType: error.failureType,
                    name: error.name,
                },
            },
        };
    process.send({ type, data });
}
export function push(stream, type, data) {
    if (stream.destroyed) return;
    stream.push({ type, data });
    stream.emit(type, data);
}
// Starts carry declaration order. Sibling results may arrive in completion order.
function publishFile(stream, events) {
    const children = new Map(),
        ends = new Map();
    for (const event of events) {
        const { type, data } = event;
        if (type === "test:start") {
            let group = children.get(data.parentId);
            if (!group) children.set(data.parentId, (group = []));
            group.push(data.testId);
        } else if (type === "test:pass" || type === "test:fail") ends.set(data.testId, event);
    }
    const positions = new Map();
    for (let event of events) {
        if (event.type === "test:pass" || event.type === "test:fail") {
            const { parentId } = event.data,
                group = children.get(parentId);
            if (group?.length > 1) {
                const position = positions.get(parentId) ?? 0;
                const next = ends.get(group[position]);
                if (next) {
                    positions.set(parentId, position + 1);
                    event = next;
                }
            }
        }
        push(stream, event.type, event.data);
    }
}
export async function runFiles(stream, files, options, config) {
    const { fork } = getBuiltin("child_process");
    const path = getBuiltin("path");
    const cwd = path.resolve(options.cwd ?? process.cwd());
    const counts = { tests: 0, suites: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 };
    let top = 0;
    const started = Date.now();
    let index = 0,
        cursor = 0;
    const outcomes = new Map();
    const flags = [...(options.execArgv ?? [])];
    if (config.rerun) flags.push("--test-rerun-failures=" + config.rerun.filename);
    for (const [key, flag] of [
        ["testTagFilters", "experimental-test-tag-filter"],
        ["testNamePatterns", "test-name-pattern"],
        ["testSkipPatterns", "test-skip-pattern"],
    ]) {
        const values = options[key];
        if (values !== undefined)
            for (const filter of Array.isArray(values) ? values : [values])
                flags.push("--" + flag + "=" + filter);
    }
    if (Number.isFinite(options.timeout)) flags.push("--test-timeout=" + options.timeout);
    if (options.only) flags.push("--test-only");
    if (options.forceExit) flags.push("--test-force-exit");
    if (config.seed !== undefined) flags.push("--test-random-seed=" + config.seed);
    async function worker(workerId) {
        while (index < files.length && !stream.destroyed && !options.signal?.aborted) {
            const order = index++;
            const name = files[order];
            const pending = [];
            const file = path.resolve(cwd, name);
            const item = {
                name,
                type: "test",
                file,
                entryFile: file,
                nesting: 0,
                tags: [],
                testId: nextId++,
                parentId: 0,
                line: 1,
                column: 1,
            };
            push(stream, "test:enqueue", item);
            push(stream, "test:dequeue", item);
            let received = false,
                failed = false;
            const ids = new Map();
            function id(value) {
                if (!value) return 0;
                if (!ids.has(value)) ids.set(value, nextId++);
                return ids.get(value);
            }
            const result = await new Promise((resolve, reject) => {
                const child = fork(file, options.argv ?? [], {
                    cwd,
                    silent: true,
                    execArgv: flags,
                    env: {
                        ...(options.env ?? process.env),
                        NODE_TEST_CONTEXT: "child-v8",
                        NODE_TEST_WORKER_ID: String(workerId),
                    },
                });
                const cancel = () => {
                    if (!child.killed) child.kill();
                };
                if (options.signal?.aborted) cancel();
                else options.signal?.addEventListener("abort", cancel, { once: true });
                const timer = Number.isFinite(options.timeout)
                    ? setTimeout(cancel, options.timeout + 1000)
                    : undefined;
                stream.once("close", cancel);
                for (const key of ["stdout", "stderr"])
                    child[key]?.on("data", (chunk) =>
                        push(stream, "test:" + key, { file, message: chunk.toString() })
                    );
                child.on("message", (event) => {
                    if (
                        process.connected &&
                        process.env.WATCH_REPORT_DEPENDENCIES === "1" &&
                        event?.["watch:require"]
                    ) {
                        process.send(event);
                        return;
                    }
                    if (!event?.type?.startsWith("test:") || !event.data) return;
                    const { type, data } = event;
                    if (type === "test:rerun") {
                        Object.assign(config.rerun.current, data);
                        return;
                    }
                    if (type === "test:summary") {
                        pending.push({ type, data: { ...data, file } });
                        return;
                    }
                    if (type === "test:plan" && !data.nesting) return;
                    if (data.testId) data.testId = id(data.testId);
                    if (data.parentId) data.parentId = id(data.parentId);
                    if (data.details?.error) {
                        const e = data.details.error;
                        data.details.error = Object.assign(new Error(e.message), e);
                    }
                    if (type === "test:pass" || type === "test:fail") {
                        if (!data.nesting) top++;
                        received = true;
                        failed ||= type === "test:fail" && !data.todo;
                        if (data.details.type === "suite") counts.suites++;
                        else {
                            counts.tests++;
                            counts[
                                data.skip
                                    ? "skipped"
                                    : data.todo
                                      ? "todo"
                                      : type === "test:fail"
                                        ? "failed"
                                        : "passed"
                            ]++;
                        }
                    }
                    if (
                        type === "test:enqueue" ||
                        type === "test:dequeue" ||
                        type === "test:log" ||
                        type === "test:complete"
                    )
                        push(stream, type, data);
                    else pending.push({ type, data });
                });
                child.once("error", reject);
                child.once("close", (code, signal) => {
                    clearTimeout(timer);
                    options.signal?.removeEventListener("abort", cancel);
                    stream.off("close", cancel);
                    resolve({ code, signal });
                });
            });
            if (!received || (!failed && result.code !== 0)) {
                const error =
                    result.code === 0
                        ? undefined
                        : Object.assign(new Error("test file failed: " + file), {
                              code: "ERR_TEST_FAILURE",
                              failureType: "testCodeFailure",
                              exitCode: result.code,
                              signal: result.signal,
                          });
                counts.tests++;
                top++;
                counts[error ? "failed" : "passed"]++;
                push(stream, "test:start", item);
                const data = { ...item, details: { type: "test", error } };
                push(stream, "test:complete", data);
                pending.push({ type: error ? "test:fail" : "test:pass", data });
            } else {
                pending.push({
                    type: "test:complete",
                    data: { ...item, details: { type: "test", passed: !failed } },
                });
            }
            outcomes.set(order, pending);
            while (outcomes.has(cursor)) {
                publishFile(stream, outcomes.get(cursor));
                outcomes.delete(cursor++);
            }
        }
    }
    const concurrency =
        options.concurrency === true || options.concurrency === undefined
            ? getBuiltin("os").availableParallelism()
            : options.concurrency || 1;
    await Promise.all(
        Array.from({ length: Math.min(concurrency, files.length) }, (_, i) => worker(i + 1))
    );
    const duration_ms = Date.now() - started;
    push(stream, "test:plan", { nesting: 0, count: top });
    for (const [name, count] of Object.entries({ ...counts, duration_ms }))
        push(stream, "test:diagnostic", {
            nesting: 0,
            level: "info",
            message: (name === "passed" ? "pass" : name === "failed" ? "fail" : name) + " " + count,
        });
    push(stream, "test:summary", { counts, success: counts.failed === 0, duration_ms });
}
