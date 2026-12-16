import { getBuiltin } from "../../registry.js";

function outcome(type, data) {
    if (!["test:pass", "test:fail", "test:skip", "test:todo"].includes(type)) return;
    if (type === "test:skip" || data.skip) return "skip";
    if (type === "test:todo" || data.todo) return "todo";
    if (type === "test:pass") return "pass";
    if (type === "test:fail") return "fail";
}

function duration(data) {
    return data.details?.duration_ms ?? data.duration_ms;
}

async function* dot(source) {
    let count = 0;
    const failures = [];
    for await (const { type, data } of source) {
        const state = outcome(type, data);
        if (!state) continue;
        if (state === "fail") failures.push("✖ " + data.name + "\n");
        yield state === "fail" ? "X" : ".";
        if (++count % 20 === 0) yield "\n";
    }
    if (count % 20) yield "\n";
    if (failures.length) yield "\nFailed tests:\n\n" + failures.join("");
}

async function* tapReporter(source) {
    yield "TAP version 13\n";
    const numbers = [];
    for await (const { type, data } of source) {
        const depth = data.nesting ?? 0;
        const indent = "    ".repeat(depth);
        const name = data.name?.replaceAll("#", "\\#").replaceAll("\n", "\\n");
        const state = outcome(type, data);
        if (type === "test:stdout" || type === "test:stderr") yield data.message;
        else if (type === "test:start") yield `${indent}# Subtest: ${name}\n`;
        else if (type === "test:plan") yield `${indent}1..${data.count}\n`;
        else if (type === "test:diagnostic" || type === "test:log")
            yield `${indent}# ${data.message}\n`;
        else if (state) {
            numbers.length = depth + 1;
            const number = (numbers[depth] = data.testNumber ?? (numbers[depth] ?? 0) + 1);
            const directive =
                state === "skip" || state === "todo" ? ` # ${state.toUpperCase()}` : "";
            yield `${indent}${type === "test:fail" ? "not ok" : "ok"} ${number} - ${name}${directive}\n`;
            const details = [];
            if (duration(data) !== undefined) details.push(`duration_ms: ${duration(data)}`);
            const error = data.details?.error;
            if (error) details.push(`error: ${JSON.stringify(error.message)}`);
            if (details.length)
                yield ["---", ...details, "..."]
                    .map((line) => indent + "  " + line + "\n")
                    .join("");
        }
    }
}

function xml(value) {
    return String(value)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
}

async function* junitReporter(source) {
    yield '<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n';
    const items = new Map();
    function render(item, classname) {
        const { data, state, children, timestamp } = item;
        const time = ((duration(data) ?? 0) / 1000).toFixed(6);
        const name = xml(data.name);
        if (children.length || data.details?.type === "suite") {
            const failures = children.filter((child) => child.state === "fail").length;
            const skipped = children.filter(
                (child) => child.state === "skip" || child.state === "todo"
            ).length;
            const cases = children.map((child) => render(child, data.name)).join("");
            return (
                '<testsuite name="' +
                name +
                '" time="' +
                time +
                '" tests="' +
                children.length +
                '" failures="' +
                failures +
                '" skipped="' +
                skipped +
                '" timestamp="' +
                timestamp +
                '">\n' +
                cases +
                "</testsuite>\n"
            );
        }
        const start =
            '<testcase name="' + name + '" time="' + time + '" classname="' + xml(classname) + '"';
        if (state === "pass") return start + "/>\n";
        const error = data.details?.error;
        const body =
            state === "fail"
                ? '<failure type="' +
                  xml(error?.failureType ?? "testCodeFailure") +
                  '" message="' +
                  xml(error?.message ?? data.name) +
                  '"/>'
                : "<skipped/>";
        return start + ">" + body + "</testcase>\n";
    }
    for await (const { type, data } of source) {
        if (type === "test:log" || type === "test:diagnostic") {
            yield "<!-- " + xml(data.message).replaceAll("--", "- -") + " -->\n";
            continue;
        }
        if (type === "test:start")
            items.set(data.testId, { children: [], timestamp: new Date().toISOString() });
        const state = outcome(type, data);
        if (!state) continue;
        const item = items.get(data.testId) ?? {
            children: [],
            timestamp: new Date().toISOString(),
        };
        items.delete(data.testId);
        Object.assign(item, { data, state });
        const parent = items.get(data.parentId);
        if (parent) parent.children.push(item);
        else yield render(item, "test");
    }
    yield "</testsuites>\n";
}

function reporter(format) {
    return new (getBuiltin("stream").Transform)({
        writableObjectMode: true,
        readableObjectMode: true,
        transform(event, _encoding, callback) {
            callback(null, format(event));
        },
    });
}

function spec() {
    const failures = [],
        diagnostics = [],
        starts = new Map();
    return reporter(({ type, data }) => {
        if (type === "test:summary" && !data.file) {
            if (failures.length) diagnostics.push("\n✖ failing tests:\n", ...failures);
            return diagnostics.join("");
        }
        if (type === "test:diagnostic" && !data.nesting) {
            diagnostics.push("ℹ " + data.message + "\n");
            return;
        }
        if (type === "test:start") {
            starts.set(data.testId, data);
            const parent = starts.get(data.parentId);
            if (parent) {
                starts.delete(data.parentId);
                return "  ".repeat(parent.nesting ?? 0) + "▶ " + parent.name + "\n";
            }
        }
        if (type === "test:stdout" || type === "test:stderr") return data.message;
        if (type === "test:diagnostic" || type === "test:log") return `ℹ ${data.message}\n`;
        const state = outcome(type, data);
        if (!state) return;
        starts.delete(data.testId);
        const mark = { pass: "✔", fail: "✖", skip: "﹣", todo: "✎" }[state];
        if (state === "fail") failures.push("✖ " + data.name + "\n");
        if (state === "fail" && data.details.error)
            return (
                mark +
                " " +
                data.name +
                "\n  " +
                String(data.details.error.cause ?? data.details.error) +
                "\n"
            );
        const time = duration(data);
        const prior = data.details?.passed_on_attempt;
        const replay = prior === undefined ? "" : " (passed on attempt " + prior + ")";
        return `${"  ".repeat(data.nesting ?? 0)}${mark} ${data.name}${time === undefined ? "" : ` (${time}ms)`}${replay}\n`;
    });
}

function lcov() {
    return reporter(({ type, data }) => {
        if (type !== "test:coverage") return;
        const lines = [];
        for (const file of data.summary.files) {
            lines.push("TN:", `SF:${file.path}`);
            for (const fn of file.functions) lines.push(`FN:${fn.line},${fn.name}`);
            for (const fn of file.functions) lines.push(`FNDA:${fn.count},${fn.name}`);
            lines.push(`FNF:${file.totalFunctionCount}`, `FNH:${file.coveredFunctionCount}`);
            for (const [index, branch] of file.branches.entries())
                lines.push(`BRDA:${branch.line},0,${index},${branch.count}`);
            lines.push(`BRF:${file.totalBranchCount}`, `BRH:${file.coveredBranchCount}`);
            for (const line of file.lines) lines.push(`DA:${line.line},${line.count}`);
            lines.push(`LF:${file.totalLineCount}`, `LH:${file.coveredLineCount}`, "end_of_record");
        }
        return lines.join("\n") + "\n";
    });
}

export default { dot, junit: junitReporter, spec, tap: tapReporter, lcov };
