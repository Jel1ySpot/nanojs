import { getBuiltin } from "../../registry.js";
import { validateFunction } from "../validators.js";

const disabled =
    "\nPersistent history support disabled. Set the NODE_REPL_HISTORY environment\nvariable to a valid, user-writable path to enable.\n";
const failed =
    "\nError: Could not open history file.\nREPL session history will not be persisted.\n";
export function setupHistory(options, callback) {
    const settings =
        options !== null && typeof options === "object" ? options : { filePath: options };
    callback ??= settings.onHistoryFileLoaded;
    if (callback !== undefined) validateFunction(callback, "callback");
    if (settings.size !== undefined && Number.isInteger(+settings.size) && +settings.size >= 0)
        this._historySize = +settings.size;
    if (settings.removeHistoryDuplicates !== undefined)
        this._removeHistoryDuplicates = !!settings.removeHistoryDuplicates;
    const fs = getBuiltin("fs");
    const manager = (this.historyManager = { isFlushing: false });
    const loaded = () => callback?.(null, this);
    if (!this.terminal || !this.historySize) return process.nextTick(loaded);
    const disable = (reason) => {
        if (reason) {
            this.output.write(reason);
            this.displayPrompt();
        }
        const previous = this._historyPrev;
        this._historyPrev = function () {
            this._historyPrev = previous;
            if (this.history.length) return previous.call(this);
            this.output.write(disabled);
            this.displayPrompt();
        };
        process.nextTick(loaded);
    };
    let file = settings.filePath ?? process.env.NODE_REPL_HISTORY;
    if (file === undefined) {
        let home;
        try {
            home = getBuiltin("os").homedir();
        } catch (error) {
            if (!Error.isError(error)) throw error;
        }
        if (!home)
            return disable(
                "\nError: Could not get the home directory.\nREPL session history will not be persisted.\n"
            );
        file = getBuiltin("path").join(home, ".node_repl_history");
    }
    if (!file.trim()) return disable();
    process.nextTick(() => {
        let text;
        try {
            fs.closeSync(fs.openSync(file, "a", 0o600));
            text = fs.readFileSync(file, "utf8");
        } catch (error) {
            if (!error.code) throw error;
            return disable(failed);
        }
        const pending = this.history.length;
        const entries = this.history.concat(text.split(/\r?\n/).filter(Boolean));
        this.history = (this._removeHistoryDuplicates ? [...new Set(entries)] : entries).slice(
            0,
            this.historySize
        );
        const flush = () => {
            manager.isFlushing = true;
            try {
                fs.writeFileSync(file, this.history.join("\n"));
            } finally {
                manager.isFlushing = false;
            }
            this.emit("flushHistory");
        };
        if (pending) flush();
        this.on("history", flush);
        loaded();
    });
}
