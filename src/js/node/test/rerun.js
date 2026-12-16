import { getBuiltin } from "../../registry.js";
import { invalidArgValue } from "../errors.js";
import { validateString } from "../validators.js";

export function rerunState(filename, cwd = process.cwd()) {
    if (filename === undefined) return;
    validateString(filename, "options.rerunFailuresFilePath");
    const fs = getBuiltin("fs"),
        path = getBuiltin("path");
    filename = path.resolve(cwd, filename);
    let history;
    try {
        history = JSON.parse(fs.readFileSync(filename, "utf8"));
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        history = [];
    }
    if (!Array.isArray(history))
        throw invalidArgValue(
            "options.rerunFailuresFilePath",
            filename,
            "must contain an array of attempts"
        );
    const previous = history.at(-1) ?? {};
    const attempt = history.length;
    const current = Object.create(null);
    const positions = new Map(),
        active = new Map();
    return {
        filename,
        attempt,
        current,
        start(data) {
            const { file, line, column, name, parentId, testId, nesting, tags, type } = data;
            const base = path.relative(cwd, file) + ":" + line + ":" + column;
            // Reserve a slot for every sibling, including failures and replayed descendants.
            const index = positions.get(base) ?? 0;
            positions.set(base, index + 1);
            const key = index ? base + ":(" + index + ")" : base;
            const prior = previous[key];
            const record = {
                key,
                children: [],
                complete: true,
                prior: prior?.name === name ? prior : undefined,
            };
            active.set(testId, record);
            active.get(parentId)?.children.push({
                nesting,
                name,
                testId,
                parentId,
                tags,
                line,
                column,
                file,
                type,
            });
            return record.prior;
        },
        finish(data) {
            const { testId, parentId, name, details } = data;
            const record = active.get(testId);
            if (!record) return;
            active.delete(testId);
            details.attempt = attempt;
            if (!record.complete || !details.passed || data.skip) {
                const parent = active.get(parentId);
                if (parent) parent.complete = false;
                return;
            }
            const { key, children, prior } = record;
            if (prior) {
                details.passed_on_attempt = prior.passed_on_attempt;
                details.duration_ms = prior.duration_ms;
            }
            current[key] = {
                name,
                children,
                passed_on_attempt: prior?.passed_on_attempt ?? attempt,
                duration_ms: details.duration_ms,
            };
        },
        save() {
            history.push(current);
            fs.writeFileSync(filename, JSON.stringify(history, null, 2) + "\n");
        },
    };
}
