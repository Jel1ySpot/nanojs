import { validateInteger } from "./validators.js";
import { getBuiltin } from "../registry.js";
import { invalidArgType } from "./errors.js";
import native from "njs:native/tty";
import signals from "njs:native/signals";
import processObject from "./process.js";
import { Readable, Writable } from "./stream/index.js";
import codec from "../codec.js";

// Loaded for node+async-io builds after node:stream. `process.stdin`,
// `process.stdout`, and `process.stderr` become real streams; isTTY and raw
// mode come from the native bridge. The host's descriptors are borrowed and
// never closed.

if (typeof Readable !== "function" || typeof Writable !== "function") {
    throw new Error("nanojs:node:tty requires node:stream");
}

function ttyError(info) {
    if (info instanceof Error) return info;
    const message =
        info && typeof info.message === "string" && info.message
            ? info.message
            : "terminal operation failed";
    const error = new Error(message);
    if (info && typeof info === "object") {
        if (typeof info.code === "string") error.code = info.code;
        if (typeof info.errno === "number") {
            error.errno = info.errno > 0 ? -info.errno : info.errno;
        }
        if (typeof info.syscall === "string") error.syscall = info.syscall;
    }
    return error;
}

function isatty(fd) {
    if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) return false;
    return Boolean(native._isatty(fd));
}

function windowSize(fd) {
    try {
        const size = native._getWindowSize(fd);
        return size && typeof size === "object" ? size : null;
    } catch (_) {
        return null;
    }
}

function windowSizeError(caught) {
    const info = caught && typeof caught === "object" ? caught : {};
    const code = typeof info.code === "string" ? info.code : "ENOTTY";
    const error = new Error("getWindowSize " + code);
    error.code = code;
    if (typeof info.errno === "number") {
        error.errno = info.errno > 0 ? -info.errno : info.errno;
    }
    error.syscall = "getWindowSize";
    return error;
}

class ReadStream extends Readable {
    constructor(fd, options) {
        super(options || {});
        this.fd = fd === undefined ? 0 : fd;
        this.isTTY = Boolean(native._isatty(this.fd));
        this.isRaw = false;
        this._type = this.isTTY ? "tty" : "pipe";
        this._njsPendingRead = false;
        this._njsReadEnded = false;
        this._njsRefed = true;
        this._njsReadId = 0;
        this._handle = {
            ref: () => this.ref(),
            unref: () => this.unref(),
            close: () =>
                this.destroy(
                    Object.assign(new Error("read EBADF"), {
                        code: "EBADF",
                        errno: -9,
                        syscall: "read",
                    })
                ),
        };
        this.on("pause", () => {
            if (this._njsReadId) native._setReadRef(this.fd, this._njsReadId, false);
        });
        this.on("resume", () => {
            if (this._njsReadId) native._setReadRef(this.fd, this._njsReadId, this._njsRefed);
        });
    }

    _read() {
        if (this._njsPendingRead || this._njsReadEnded || this.destroyed) return;
        this._njsPendingRead = true;
        const read = native._read(this.fd, 65536, this._njsRefed && !this.isPaused());
        this._njsReadId = read.readId;
        read.then(
            (chunk) => {
                this._njsPendingRead = false;
                this._njsReadId = 0;
                if (this.destroyed) return;
                if (chunk === null) {
                    this._njsReadEnded = true;
                    this.push(null);
                } else {
                    this.push(chunk);
                }
            },
            (info) => {
                this._njsPendingRead = false;
                this._njsReadId = 0;
                if (this.destroyed) return;
                const error = ttyError(info);
                if (error.code === "ECANCELLED") return;
                this.destroy(error);
            }
        );
    }

    ref() {
        this._njsRefed = true;
        if (this._njsReadId !== 0) {
            native._setReadRef(this.fd, this._njsReadId, true);
        }
        return this;
    }

    unref() {
        this._njsRefed = false;
        if (this._njsReadId !== 0) {
            native._setReadRef(this.fd, this._njsReadId, false);
        }
        return this;
    }

    _destroy(error, callback) {
        if (this.isRaw) {
            try {
                this.setRawMode(false);
            } catch (_) {
                // The descriptor may already be gone; destruction still wins.
            }
        }
        if (this._njsReadId) native._cancelRead(this.fd, this._njsReadId);
        this._njsReadId = 0;
        callback(error);
    }

    setRawMode(mode) {
        if (!this.isTTY) {
            const error = new Error("setRawMode EIO: Cannot set raw mode on a non-TTY");
            error.code = "ERR_TTY_INVALID_FD";
            throw error;
        }
        native._setRawMode(this.fd, Boolean(mode));
        this.isRaw = Boolean(mode);
        return this;
    }

    get columns() {
        const size = this.isTTY ? windowSize(this.fd) : null;
        return size ? size.columns : undefined;
    }

    get rows() {
        const size = this.isTTY ? windowSize(this.fd) : null;
        return size ? size.rows : undefined;
    }

    _njsCancelRead() {
        if (this._njsReadId) native._cancelRead(this.fd, this._njsReadId);
    }
}

function colorDepth(env) {
    const value = env && typeof env === "object" ? env : {};
    if (value.FORCE_COLOR !== undefined) {
        switch (String(value.FORCE_COLOR)) {
            case "":
            case "1":
            case "true":
                return 4;
            case "2":
                return 8;
            case "3":
                return 24;
            case "0":
            case "false":
                return 1;
            default:
                break;
        }
    }
    if (value.NODE_DISABLE_COLORS !== undefined || value.NO_COLOR !== undefined) return 1;
    if (value.TERM === "dumb") return 1;
    const term = String(value.TERM || "");
    const colorterm = String(value.COLORTERM || "").toLowerCase();
    if (colorterm === "truecolor" || colorterm === "24bit") return 24;
    if (/256color/.test(term)) return 8;
    if (
        value.TERM_PROGRAM === "iTerm.app" ||
        value.TERM_PROGRAM === "Apple_Terminal" ||
        value.TERM_PROGRAM === "Hyper"
    ) {
        return 24;
    }
    if (value.WT_SESSION || value.ConEmuANSI === "ON") return 24;
    if (value.ANSICON) return 4;
    if (processObject.platform === "win32") {
        const [major, , build] = getBuiltin("os").release().split(".").map(Number);
        if (major >= 10 && build >= 14931) return 24;
        if (major >= 10 && build >= 10586) return 8;
        return 4;
    }
    if (value.CI !== undefined)
        return value.GITHUB_ACTIONS || value.GITLAB_CI || value.TRAVIS || value.CIRCLECI ? 8 : 1;
    if (term.length > 0) return 4;
    return 1;
}

class WriteStream extends Writable {
    constructor(fd, options) {
        super(options || {});
        this.fd = fd === undefined ? 1 : fd;
        this.isTTY = Boolean(native._isatty(this.fd));
        this._type = this.isTTY ? "tty" : "pipe";
        this.readable = false;
        this._njsWindowSize = this.isTTY ? windowSize(this.fd) : null;
    }

    _write(chunk, encoding, callback) {
        try {
            const bytes = codec.bytesFrom(chunk, encoding);
            native._writeSync(this.fd, bytes);
            callback();
        } catch (caught) {
            const error = ttyError(caught);
            if (error.errno > 0) error.errno = -error.errno;

            callback(error);
        }
    }

    get columns() {
        const size = this.isTTY ? windowSize(this.fd) : null;
        return size ? size.columns : undefined;
    }

    get rows() {
        const size = this.isTTY ? windowSize(this.fd) : null;
        return size ? size.rows : undefined;
    }

    getWindowSize() {
        const size = this.isTTY ? windowSize(this.fd) : null;
        return size ? [size.columns, size.rows] : [0, 0];
    }

    _refreshSize() {
        let size;
        try {
            size = native._getWindowSize(this.fd);
        } catch (caught) {
            this.emit("error", windowSizeError(caught));
            return;
        }
        if (!size || typeof size !== "object") {
            this.emit("error", windowSizeError(null));
            return;
        }
        const previous = this._njsWindowSize;
        this._njsWindowSize = { columns: size.columns, rows: size.rows };
        if (!previous || previous.columns !== size.columns || previous.rows !== size.rows) {
            this.emit("resize");
        }
    }

    getColorDepth(env) {
        return colorDepth(env === undefined ? processObject.env || {} : env);
    }

    hasColors(count = 16, env) {
        if (count !== null && typeof count === "object" && env === undefined) {
            env = count;
            count = 16;
        }
        validateInteger(count, "count", 2);
        return 2 ** this.getColorDepth(env) >= count;
    }

    cursorTo(x, y, callback) {
        return cursorTo(this, x, y, callback);
    }

    moveCursor(dx, dy, callback) {
        return moveCursor(this, dx, dy, callback);
    }

    clearLine(dir, callback) {
        return clearLine(this, dir, callback);
    }

    clearScreenDown(callback) {
        return clearScreenDown(this, callback);
    }
}

// Node installs `isTTY` on the prototype because a WriteStream can only be
// constructed for a terminal. nanojs also accepts borrowed non-TTY
// descriptors, whose constructor still creates an own boolean property.
WriteStream.prototype.isTTY = true;

function checkOutputStream(target) {
    if (!target || typeof target.write !== "function") {
        throw invalidArgType("stream", "stream.Writable", target);
    }
}

function cursorTo(target, x, y, callback) {
    checkOutputStream(target);
    if (typeof y === "function") {
        callback = y;
        y = undefined;
    }
    const column = Math.trunc(Number(x));
    if (!Number.isFinite(column)) throw invalidArgType("x", "number", x);
    let code;
    if (y === undefined) {
        code = "\x1b[" + (column + 1) + "G";
    } else {
        const row = Math.trunc(Number(y));
        if (!Number.isFinite(row)) throw invalidArgType("y", "number", y);
        code = "\x1b[" + (row + 1) + ";" + (column + 1) + "H";
    }
    return target.write(code, callback);
}

function moveCursor(target, dx, dy, callback) {
    checkOutputStream(target);
    const x = Math.trunc(Number(dx));
    const y = Math.trunc(Number(dy));
    if (!Number.isFinite(x)) throw invalidArgType("dx", "number", dx);
    if (!Number.isFinite(y)) throw invalidArgType("dy", "number", dy);
    let code = "";
    if (x !== 0) code += "\x1b[" + Math.abs(x) + (x < 0 ? "D" : "C");
    if (y !== 0) code += "\x1b[" + Math.abs(y) + (y < 0 ? "A" : "B");
    if (code === "") return true;
    return target.write(code, callback);
}

function clearLine(target, dir, callback) {
    checkOutputStream(target);
    const direction = Number(dir);
    let code;
    if (direction < 0) code = "\x1b[1K";
    else if (direction > 0) code = "\x1b[0K";
    else code = "\x1b[2K";
    return target.write(code, callback);
}

function clearScreenDown(target, callback) {
    checkOutputStream(target);
    return target.write("\x1b[0J", callback);
}

// ---------------------------------------------------------------------------
// process stdio
// ---------------------------------------------------------------------------

export function createStdio() {
    const stdin = new ReadStream(0);
    // The process owns these descriptors even after a stream destroy request.
    function destroy(error, done) {
        done(error);
        this._undestroy();
    }
    const stdout = new WriteStream(1, { destroy });
    const stderr = new WriteStream(2, { destroy });
    if (stdout.isTTY && signals) {
        try {
            // The TTY watcher must not keep an otherwise idle process alive.
            signals.signal_watch("SIGWINCH", false);
        } catch (_) {
            // Resize events are best-effort on platforms without SIGWINCH.
        }
    }
    return { stdin, stdout, stderr };
}

const tty = {
    isatty,
    ReadStream,
    WriteStream,
};

export default tty;
