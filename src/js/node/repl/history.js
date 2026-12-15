import { getBuiltin } from "../../registry.js";
export function setupHistory(path, callback) {
    const fs = getBuiltin("fs");
    try {
        fs.closeSync(fs.openSync(path, "a", 0o600));
        this.history = fs
            .readFileSync(path, "utf8")
            .split(/\r?\n/)
            .filter(Boolean)
            .slice(0, this.historySize);
    } catch (error) {
        process.nextTick(callback, error);
        return;
    }
    this.on("history", (entries) => fs.writeFileSync(path, entries.join("\n")));
    process.nextTick(callback, null, this);
}
