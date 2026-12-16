import { observeResourceFailures } from "../async_context.js";
import { getBuiltin } from "../../registry.js";
import { definition } from "./events.js";

const activity = new (getBuiltin("async_hooks").AsyncLocalStorage)();
observeResourceFailures((error) => {
    const owner = activity.getStore();
    if (!owner?.done) return false;
    const { kind, name, file, line, column } = owner.item;
    const where = getBuiltin("path").relative(process.cwd(), file) + ":" + line + ":" + column;
    const label = kind === "hook" ? "Test hook" : "Test";
    process.exitCode = 1;
    process.stdout.write(
        "Error: " +
            label +
            ' "' +
            name +
            '" at ' +
            where +
            ' generated asynchronous activity after the test ended. This activity created the error "' +
            String(error) +
            '" and would have caused the test to fail, but instead triggered an uncaughtException event.\n'
    );
    return true;
});
export async function trackActivity(item, run) {
    const owner = { item, done: false };
    try {
        return await activity.run(owner, run);
    } finally {
        owner.done = true;
    }
}
export function trackedHook(name, callback, file) {
    const item = { kind: "hook", name };
    definition(item, file);
    return function (context) {
        return trackActivity(item, () => callback.call(this, context));
    };
}
