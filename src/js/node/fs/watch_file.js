import { check as checkPermission } from "../permission.js";
import * as fs from "./sync.js";
import EventEmitter from "../events.js";
import { toPath, Stats } from "./common.js";
import { validateFunction, validateUint32 } from "../validators.js";
import { path as paths } from "../../core.js";
const emptyStats = () => new Stats(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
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
        if (this._previous === null)
            process.nextTick(() => {
                if (this._timer !== null) this.emit("change", emptyStats(), emptyStats());
            });
        this._timer = setInterval(
            () => {
                const current = readStatOrNull(self._path);
                const previous = self._previous;
                if (statSignature(current) === statSignature(previous)) return;
                self._previous = current;
                self.emit("change", current ?? emptyStats(), previous ?? emptyStats());
            },
            Math.max(1, this._interval)
        );
        if (!this._persistent && typeof this._timer.unref === "function") {
            this._timer.unref();
        }
        return this;
    }

    stop() {
        if (this._timer !== null) {
            clearInterval(this._timer);
            this._timer = null;
            fileWatchers.delete(this._path);
            process.nextTick(() => this.emit("stop"));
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
    validateFunction(listener, "listener");
    const path = paths.resolve(toPath(file));
    checkPermission("fs.read", path);
    const { interval = 5007, persistent = true } = options;
    validateUint32(interval, "interval");
    let watcher = fileWatchers.get(path);
    if (!watcher) {
        watcher = new StatWatcher(path, interval, persistent);
        fileWatchers.set(path, watcher);
        watcher.start();
    }
    watcher.on("change", listener);
    return watcher;
}
export function unwatchFile(file, listener) {
    const watcher = fileWatchers.get(paths.resolve(toPath(file)));
    if (!watcher) return;
    if (typeof listener === "function") watcher.off("change", listener);
    else watcher.removeAllListeners("change");
    if (!watcher.listenerCount("change")) watcher.stop();
}
