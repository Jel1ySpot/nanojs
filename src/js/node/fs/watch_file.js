import * as fs from "./sync.js";
import EventEmitter from "../events.js";
import { toPath } from "./common.js";
const fileWatchers = new Map();

function statSignature(stat) {
    if (!stat) return null;
    return stat.dev + ":" + stat.ino + ":" + stat.size + ":" + stat.mtimeMs + ":" + stat.ctimeMs;
}

class StatWatcher extends EventEmitter {
    constructor(path, interval, persistent) {
        super();
        this._path = path;
        this._interval = interval;
        this._persistent = persistent;
        this._timer = null;
        this._previous = null;
    }

    start() {
        if (this._timer !== null) return this;
        const self = this;
        this._previous = readStatOrNull(this._path);
        this._timer = setInterval(() => {
            const current = readStatOrNull(self._path);
            const previous = self._previous;
            if (statSignature(current) === statSignature(previous)) return;
            self._previous = current;
            if (current !== null) {
                self.emit("change", current, previous === null ? current : previous);
            } else if (previous !== null) {
                self.emit("change", previous, previous);
            }
        }, this._interval);
        if (!this._persistent && typeof this._timer.unref === "function") {
            this._timer.unref();
        }
        return this;
    }

    stop() {
        if (this._timer !== null) {
            clearInterval(this._timer);
            this._timer = null;
        }
        return this;
    }

    ref() {
        if (this._timer !== null && typeof this._timer.ref === "function") {
            this._timer.ref();
        }
        return this;
    }

    unref() {
        if (this._timer !== null && typeof this._timer.unref === "function") {
            this._timer.unref();
        }
        return this;
    }
}

function readStatOrNull(path) {
    try {
        return fs.statSync(path);
    } catch (_) {
        return null;
    }
}

export function watchFile(file, options, listener) {
    if (typeof options === "function") {
        listener = options;
        options = {};
    }
    options = options && typeof options === "object" ? options : {};
    if (typeof listener !== "function") {
        throw new TypeError("The listener argument must be a function");
    }
    const path = toPath(file);
    const interval = Number(options.interval) > 0 ? Number(options.interval) : 5007;
    const watcher = new StatWatcher(path, interval, options.persistent !== false);
    watcher.on("change", listener);
    let list = fileWatchers.get(path);
    if (!list) {
        list = [];
        fileWatchers.set(path, list);
    }
    list.push(watcher);
    return watcher.start();
}

export function unwatchFile(file, listener) {
    const path = toPath(file);
    const list = fileWatchers.get(path);
    if (!list) return;
    if (typeof listener === "function") {
        const remaining = [];
        for (const watcher of list) {
            watcher.removeListener("change", listener);
            if (watcher.listenerCount("change") === 0) {
                watcher.stop();
            } else {
                remaining.push(watcher);
            }
        }
        if (remaining.length === 0) fileWatchers.delete(path);
        else fileWatchers.set(path, remaining);
        return;
    }
    for (const watcher of list) watcher.stop();
    fileWatchers.delete(path);
}
