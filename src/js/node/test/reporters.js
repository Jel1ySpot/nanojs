import { getBuiltin } from "../../registry.js";

function outcome(type, data) {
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
    for await (const { type, data } of source) {
        const state = outcome(type, data);
        if (!state) continue;
        yield state === "fail" ? "X" : ".";
        if (++count % 20 === 0) yield "\n";
    }
    if (count % 20) yield "\n";
}

async function* tapReporter(source) {
    yield "TAP version 13\n";
    const numbers = [];
    for await (const { type, data } of source) {
        const depth = data.nesting ?? 0;
        const indent = "    ".repeat(depth);
        const name = data.name?.replaceAll("#", "\\#").replaceAll("\n", "\\n");
        const state = outcome(type, data);
        if (type === "test:start") yield `${indent}# Subtest: ${name}\n`;
        else if (type === "test:plan") yield `${indent}1..${data.count}\n`;
        else if (type === "test:diagnostic") yield `${indent}# ${data.message}\n`;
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
    yield '<?xml version="1.0" encoding="utf-8"?>\n';
    yield "<testsuites>\n";
    for await (const { type, data } of source) {
        const state = outcome(type, data);
        if (!state) continue;
        const time = ((duration(data) ?? 0) / 1000).toFixed(6);
        const start = `\t<testcase name="${xml(data.name)}" time="${time}" classname="${xml(data.file ?? "test")}"`;
        if (state === "pass") yield start + "/>\n";
        else {
            const body =
                state === "fail"
                    ? `<failure message="${xml(data.details?.error?.message ?? data.name)}"/>`
                    : "<skipped/>";
            yield `${start}>${body}</testcase>\n`;
        }
    }
    yield "</testsuites>\n";
}

function reporter(format) {
    return new (getBuiltin("stream").Transform)({
        writableObjectMode: true,
        transform(event, _encoding, callback) {
            callback(null, format(event));
        },
    });
}

function spec() {
    return reporter(({ type, data }) => {
        if (type === "test:stdout" || type === "test:stderr") return data.message;
        if (type === "test:diagnostic") return `ℹ ${data.message}\n`;
        const state = outcome(type, data);
        if (!state) return;
        const mark = { pass: "✔", fail: "✖", skip: "﹣", todo: "✎" }[state];
        const time = duration(data);
        return `${"  ".repeat(data.nesting ?? 0)}${mark} ${data.name}${time === undefined ? "" : ` (${time}ms)`}\n`;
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
