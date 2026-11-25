(function registerTty() {
"use strict";

// Loaded for node+async-io builds after node:stream. `process.stdin`,
// `process.stdout`, and `process.stderr` become real streams; isTTY and raw
// mode come from the native bridge. The host's descriptors are borrowed and
// never closed.

const njs = globalThis.njs;
const register = globalThis.__njs_register_builtin;
const getBuiltin = globalThis.__njs_get_builtin;
const codec = globalThis.__njs_codec;
if (typeof register !== "function" || typeof getBuiltin !== "function") {
    throw new Error("nanojs:node:tty requires the built-in registry");
}
if (!njs || !njs.tty || !codec) {
    throw new Error("nanojs:node:tty requires the async-io native bridge");
}

const stream = getBuiltin("node:stream");
const Readable = stream.Readable;
const Writable = stream.Writable;
if (typeof Readable !== "function" || typeof Writable !== "function") {
    throw new Error("nanojs:node:tty requires node:stream");
}

const native = njs.tty;

function ttyError(info) {
    if (info instanceof Error) return info;
    const message = info && typeof info.message === "string" && info.message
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

function invalidArgType(name, expected, value) {
    const error = new TypeError(
        "The \"" + name + "\" argument must be of type " + expected +
        ". Received " + (value === null ? "null" : typeof value),
    );
    error.code = "ERR_INVALID_ARG_TYPE";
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
    }

    _read() {
        if (this._njsPendingRead || this._njsReadEnded || this.destroyed) return;
        this._njsPendingRead = true;
        this._njsReadId = native._read(
            this.fd,
            65536,
            this._njsRefed,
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
            },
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
        native._cancelRead(this.fd);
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
        native._cancelRead(this.fd);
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
    if (term.length > 0) return 4;
    return 1;
}

class WriteStream extends Writable {
    constructor(fd, options) {
        super(options || {});
        this.fd = fd === undefined ? 1 : fd;
        this.isTTY = Boolean(native._isatty(this.fd));
        this._type = this.isTTY ? "tty" : "pipe";
        this._njsWindowSize = this.isTTY ? windowSize(this.fd) : null;
    }

    _write(chunk, encoding, callback) {
        try {
            const bytes = codec.bytesFrom(chunk, encoding);
            native._writeSync(this.fd, bytes);
            callback();
        } catch (caught) {
            const error = ttyError(caught);
            if (error.code === "EPIPE" && (this.fd === 1 || this.fd === 2)) {
                callback();
                return;
            }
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
        if (!previous ||
            previous.columns !== size.columns ||
            previous.rows !== size.rows) {
            this.emit("resize");
        }
    }

    getColorDepth(env) {
        return colorDepth(env === undefined ? processObject.env || {} : env);
    }

    hasColors(depth, env) {
        if (depth !== null && typeof depth === "object") {
            env = depth;
            depth = undefined;
        }
        const available = this.getColorDepth(env);
        if (depth === undefined) return available > 1;
        return available >= Number(depth);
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

const processObject = globalThis.process;
if (processObject) {
    const stdin = new ReadStream(0);
    const stdout = new WriteStream(1);
    const stderr = new WriteStream(2);
    processObject.stdin = stdin;
    processObject.stdout = stdout;
    processObject.stderr = stderr;
    njs.process.stdin = stdin;
    njs.process.stdout = stdout;
    njs.process.stderr = stderr;
    if (
        stdout.isTTY &&
        typeof globalThis.__njs_signal_watch === "function"
    ) {
        try {
            // The TTY watcher must not keep an otherwise idle process alive.
            globalThis.__njs_signal_watch("SIGWINCH", false);
        } catch (_) {
            // Resize events are best-effort on platforms without SIGWINCH.
        }
    }
}

const tty = {
    isatty,
    ReadStream,
    WriteStream,
};

register("node:tty", tty);
})();
