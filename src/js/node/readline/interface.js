import { invalidArgValue, invalidArgType } from "../errors.js";
import { cursorTo, moveCursor, clearScreenDown } from "./cursor.js";
import decoder from "../string_decoder.js";
import { emitKeypressEvents, ESCAPE_CODE_TIMEOUT, kSawKeyPress, charLengthAt } from "./keypress.js";
import { firstEventParam } from "../events.js";
import { charLengthLeft, codePointWidth, stripVTControlCharacters, stringWidth } from "./width.js";
const lineIterator = Symbol("lineIterator");
import { getBuiltin } from "../../registry.js";

// Line-oriented readline module for nanojs. Non-terminal input is parsed as a
// byte stream so CR/LF/CRLF boundaries and split UTF-8 sequences are handled
// without relying on the input stream's encoding. Terminal input is decoded
// into keypress events and goes through the same line editor surface as Node:
// history, cursor movement, word/line deletion, completion, and prompts.
// Prompt rendering and the keypress parser follow Node's readline behaviour;
// persistent history files are not implemented.

const eventsModule = getBuiltin("node:events");
const EventEmitter = typeof eventsModule === "function" ? eventsModule : eventsModule.EventEmitter;
if (typeof EventEmitter !== "function") {
    throw new Error("nanojs:node:readline requires node:events.EventEmitter");
}

const DEFAULT_HISTORY_SIZE = 30;
const MAX_HISTORY_SIZE = 32;
const MULTILINE_PROMPT = "| ";
const lineEnding = /\r?\n|\r(?!\n)|\u2028|\u2029/g;

// Storage for the underscore-named compatibility accessors. Keeping the
// backing values on symbols mirrors Node, where these were symbols internally
// and the underscore properties are prototype getters/setters.
const kDecoder = Symbol("_decoder");
const kLineBuffer = Symbol("_line_buffer");
const kOldPrompt = Symbol("_oldPrompt");
const kPreviousKey = Symbol("_previousKey");
const kPrompt = Symbol("_prompt");
const kQuestionCallback = Symbol("_questionCallback");
const kSawReturnAt = Symbol("_sawReturnAt");

function useAfterClose() {
    const error = new Error("readline was closed");
    error.code = "ERR_USE_AFTER_CLOSE";
    return error;
}

function abortError() {
    const error = new Error("The operation was aborted");
    error.name = "AbortError";
    error.code = "ABORT_ERR";
    return error;
}

function abortErrorWithCause(signal) {
    const error = abortError();
    if (signal && "reason" in signal) {
        error.cause = signal.reason;
    }
    return error;
}

function isAbortSignal(value) {
    return (
        value !== null &&
        typeof value === "object" &&
        typeof value.aborted === "boolean" &&
        typeof value.addEventListener === "function" &&
        typeof value.removeEventListener === "function"
    );
}

function writeOutput(output, text) {
    if (!output || typeof output.write !== "function") return;
    output.write(text);
}

export function commonPrefix(strings) {
    if (strings.length === 0) return "";
    if (strings.length === 1) return strings[0];
    const sorted = strings.slice().sort();
    const min = sorted[0];
    const max = sorted[sorted.length - 1];
    for (let i = 0; i < min.length; i += 1) {
        if (min[i] !== max[i]) return min.slice(0, i);
    }
    return min;
}

function setLine(iface, line) {
    iface.line = line;
    iface._isMultiline = line.includes("\n");
}

function setRawMode(iface, mode) {
    const wasInRawMode = iface.input.isRaw;
    if (iface.input.isTTY !== false && typeof iface.input.setRawMode === "function") {
        iface.input.setRawMode(mode);
    }
    return wasInRawMode;
}

function moveCursorToEnd(iface) {
    iface.cursor = iface.line.length;
}

function pushKill(iface, text) {
    if (!text || iface._killRing[0] === text) return;
    iface._killRing.unshift(text);
    while (iface._killRing.length > MAX_HISTORY_SIZE) iface._killRing.pop();
}

function yank(iface) {
    if (iface._killRing.length === 0) return;
    iface._insertString(iface._killRing[0]);
}

function applyCompletions(iface, lastKeypressWasTab, value, completeOn) {
    if (!value) return;
    let completions;
    if (
        Array.isArray(value) &&
        value.length === 2 &&
        Array.isArray(value[0]) &&
        typeof value[1] === "string"
    ) {
        completions = value[0];
        completeOn = value[1];
    } else if (Array.isArray(value)) {
        completions = value;
    } else {
        return;
    }
    completions = completions.filter((entry) => typeof entry === "string");
    if (completions.length === 0) return;

    const prefix = commonPrefix(completions.filter((entry) => entry !== ""));
    if (prefix.startsWith(completeOn) && prefix.length > completeOn.length) {
        iface._insertString(prefix.slice(completeOn.length));
        return;
    }
    if (!completeOn.startsWith(prefix)) {
        setLine(
            iface,
            iface.line.slice(0, iface.cursor - completeOn.length) +
                prefix +
                iface.line.slice(iface.cursor)
        );
        iface.cursor = iface.cursor - completeOn.length + prefix.length;
        iface._refreshLine();
        return;
    }
    if (!lastKeypressWasTab) return;

    iface._writeToOutput("\r\n");
    for (const completion of completions) {
        if (completion !== "") iface._writeToOutput(completion + "\r\n");
    }
    iface._writeToOutput("\r\n");
    iface._refreshLine();
}

function activateQuestion(iface, entry) {
    if (!entry) return;
    iface._oldPrompt = iface._prompt;
    iface._prompt = entry.query;
    if (iface.terminal && iface.output) {
        iface.cursor = iface.line.length;
        iface._refreshLine();
    } else {
        writeOutput(iface.output, entry.query);
    }
    iface._questionCallback = typeof entry.callback === "function" ? entry.callback : null;
}

function ttyWriteDumb(iface, s, key) {
    key = key || {};
    if (key.name === "escape") return;
    if (iface._sawReturnAt && key.name !== "enter") iface._sawReturnAt = 0;

    if (key.ctrl) {
        if (key.name === "c") {
            if (iface.listenerCount("SIGINT") > 0) iface.emit("SIGINT");
            else iface.close();
            return;
        }
        if (key.name === "d") {
            iface.close();
            return;
        }
    }

    switch (key.name) {
        case "return":
            iface._sawReturnAt = Date.now();
            iface._line();
            break;
        case "enter":
            if (iface._sawReturnAt === 0 || Date.now() - iface._sawReturnAt > iface.crlfDelay) {
                iface._line();
            }
            iface._sawReturnAt = 0;
            break;
        default:
            if (typeof s === "string" && s) {
                iface.line += s;
                iface.cursor += s.length;
                iface._writeToOutput(s);
            }
    }
}

export class Interface extends EventEmitter {
    constructor(inputOrOptions, output, completer, terminal) {
        super();

        let options;
        if (
            inputOrOptions &&
            typeof inputOrOptions === "object" &&
            (Object.prototype.hasOwnProperty.call(inputOrOptions, "input") ||
                Object.prototype.hasOwnProperty.call(inputOrOptions, "output") ||
                Object.prototype.hasOwnProperty.call(inputOrOptions, "terminal") ||
                typeof inputOrOptions.on !== "function")
        ) {
            options = inputOrOptions;
        } else {
            options = {
                input: inputOrOptions,
                output,
                completer,
                terminal,
            };
        }

        const input = options.input;
        if (!input || typeof input.on !== "function" || typeof input.resume !== "function") {
            throw invalidArgType("input", "stream.Readable", input);
        }

        const requestedCompleter = options.completer === undefined ? completer : options.completer;
        if (requestedCompleter !== undefined && typeof requestedCompleter !== "function") {
            throw invalidArgValue("completer", requestedCompleter);
        }
        const signal = options.signal;
        if (signal !== undefined && !isAbortSignal(signal)) {
            throw invalidArgType("options.signal", "AbortSignal", signal);
        }
        if (options.history !== undefined && !Array.isArray(options.history)) {
            throw invalidArgType("options.history", "Array", options.history);
        }

        this.input = input;
        this.output =
            options.output === undefined || options.output === null
                ? options.terminal
                    ? (globalThis.process && globalThis.process.stdout) || null
                    : null
                : options.output;
        this.terminal =
            options.terminal === undefined
                ? Boolean(this.output && this.output.isTTY)
                : Boolean(options.terminal);
        this.crlfDelay =
            options.crlfDelay === undefined ? 100 : Math.max(100, Number(options.crlfDelay) || 0);
        this.completer = requestedCompleter;
        this.escapeCodeTimeout = ESCAPE_CODE_TIMEOUT;
        if (options.escapeCodeTimeout !== undefined) {
            if (!Number.isFinite(options.escapeCodeTimeout))
                throw invalidArgValue("input.escapeCodeTimeout", this.escapeCodeTimeout);
            this.escapeCodeTimeout = options.escapeCodeTimeout;
        }
        this.tabSize =
            options.tabSize === undefined
                ? 8
                : Math.max(1, Math.trunc(Number(options.tabSize) || 8));
        this.isCompletionEnabled = true;
        this.closed = false;
        this.paused = false;
        this.line = "";
        this._isMultiline = false;
        this.prevRows = 0;
        this._history = options.history === undefined ? [] : options.history.slice();
        this._historySize =
            options.historySize === undefined
                ? DEFAULT_HISTORY_SIZE
                : Math.max(0, Math.trunc(Number(options.historySize) || 0));
        this._historyIndex = -1;
        this._substringSearch = null;
        this._removeHistoryDuplicates = Boolean(options.removeHistoryDuplicates);
        this._killRing = [];

        Object.defineProperties(this, {
            history: {
                configurable: true,
                enumerable: true,
                get() {
                    return this._history;
                },
                set(value) {
                    this._history = value;
                },
            },
            historyIndex: {
                configurable: true,
                enumerable: true,
                get() {
                    return this._historyIndex;
                },
                set(value) {
                    this._historyIndex = value;
                },
            },
            historySize: {
                configurable: true,
                enumerable: true,
                get() {
                    return this._historySize;
                },
            },
            isFlushing: {
                configurable: true,
                enumerable: true,
                get() {
                    return false;
                },
            },
        });

        this._prompt = options.prompt === undefined ? "> " : String(options.prompt);
        this._oldPrompt = this._prompt;
        this._line_buffer = "";
        this._decoder = null;
        this._crPending = false;
        this._crTimer = null;
        this._questions = [];
        this._sawReturnAt = 0;
        this._sawKeyPress = false;
        this._previousKey = null;
        this._questionCallback = null;

        this._onData = (chunk) => this._normalWrite(chunk);
        this._onEnd = () => this._endFromInput();
        this._onError = (error) => {
            this.emit("error", error);
        };
        this._onKeypress = (s, key) => this._ttyWrite(s, key);
        this._onResize = () => this._refreshLine();
        this._onTermEnd = () => {
            if (typeof this.line === "string" && this.line.length > 0) {
                this._onLine(this.line);
            }
            this.close();
        };

        this.input.on("error", this._onError);

        if (!this.terminal) {
            this._decoder = new decoder.StringDecoder("utf8");
            this.input.on("data", this._onData);
            this.input.on("end", this._onEnd);
        } else {
            emitKeypressEvents(this.input, this);
            this.input.on("keypress", this._onKeypress);
            this.input.on("end", this._onTermEnd);
            setRawMode(this, true);
            this.terminal = true;
            this.cursor = 0;
            if (
                this.output !== null &&
                this.output !== undefined &&
                typeof this.output.on === "function"
            ) {
                this.output.on("resize", this._onResize);
            }
        }

        if (signal) {
            const onAborted = () => this.close();
            if (signal.aborted) {
                if (
                    typeof process === "object" &&
                    process &&
                    typeof process.nextTick === "function"
                ) {
                    process.nextTick(onAborted);
                } else {
                    queueMicrotask(onAborted);
                }
            } else {
                signal.addEventListener("abort", onAborted, { once: true });
                this.once("close", () => {
                    signal.removeEventListener("abort", onAborted);
                });
            }
        }

        if (typeof input.resume === "function") input.resume();
    }

    get columns() {
        if (this.output && this.output.columns) return this.output.columns;
        return Infinity;
    }

    _setRawMode(mode) {
        return setRawMode(this, mode);
    }

    _writeToOutput(stringToWrite) {
        if (typeof stringToWrite !== "string") {
            throw invalidArgType("stringToWrite", "string", stringToWrite);
        }
        writeOutput(this.output, stringToWrite);
    }

    _onLine(line) {
        if (this._questions.length > 0) {
            const entry = this._questions.shift();
            const next = this._questions.length > 0 ? this._questions[0] : null;
            this._releaseQuestion(entry);
            this._questionCallback = null;
            this._prompt = this._oldPrompt;
            if (typeof entry.callback === "function") {
                entry.callback(line);
            } else if (entry.resolve) {
                entry.resolve(line);
            }
            // Only activate a question that was already queued. A callback may
            // enqueue a new question synchronously; _enqueueQuestion activates
            // that one itself, and activating it again would duplicate output.
            if (next !== null && this._questions[0] === next) {
                activateQuestion(this, next);
            }
            return;
        }
        this.emit("line", line);
    }

    _addHistory() {
        const line = this.line;
        if (line.length === 0) return "";
        if (this._historySize === 0) return line;
        if (line.trim().length === 0) return line;

        const record = line.includes("\n") ? line.split("\n").reverse().join("\r") : line;
        if (this._history.length === 0 || this._history[0] !== record) {
            if (this._removeHistoryDuplicates) {
                const index = this._history.indexOf(record);
                if (index !== -1) this._history.splice(index, 1);
            }
            this._history.unshift(record);
            while (this._history.length > this._historySize) this._history.pop();
        }
        this._historyIndex = -1;
        this.emit("history", this._history);
        return line;
    }

    _refreshLine() {
        if (!this.output || typeof this.output.write !== "function") return;

        const line = this._prompt + this.line;
        const display = this._getDisplayPos(line);
        const cursorPos = this.getCursorPos();
        const prevRows = this.prevRows || 0;

        if (prevRows > 0) moveCursor(this.output, 0, -prevRows);
        cursorTo(this.output, 0);
        clearScreenDown(this.output);

        if (this._isMultiline) {
            const lines = this.line.split("\n");
            this._writeToOutput(this._prompt + lines[0]);
            for (let index = 1; index < lines.length; index += 1) {
                this._writeToOutput("\n" + MULTILINE_PROMPT + lines[index]);
            }
        } else {
            this._writeToOutput(line);
        }

        if (display.cols === 0) this._writeToOutput(" ");

        cursorTo(this.output, cursorPos.cols);
        const diff = display.rows - cursorPos.rows;
        if (diff > 0) moveCursor(this.output, 0, -diff);
        this.prevRows = cursorPos.rows;
    }

    _normalWrite(chunk) {
        if (chunk === undefined) return;
        let string = this._decoder ? this._decoder.write(chunk) : String(chunk);
        if (this._sawReturnAt && Date.now() - this._sawReturnAt <= this.crlfDelay) {
            if (string.codePointAt(0) === 10) string = string.slice(1);
            this._sawReturnAt = 0;
        }
        if (!string) return;

        const lines =
            string.includes("\r") || string.includes("\u2028") || string.includes("\u2029")
                ? string.split(lineEnding)
                : string.split("\n");
        const lastIndex = lines.length - 1;
        if (lastIndex === 0) {
            if (this._line_buffer) this._line_buffer += string;
            else this._line_buffer = string;
            return;
        }

        this._sawReturnAt = string.endsWith("\r") ? Date.now() : 0;

        let first = lines[0];
        if (this._line_buffer) first = this._line_buffer + first;
        this._line_buffer = lines[lastIndex];
        this._onLine(first);
        for (let index = 1; index < lastIndex; index += 1) {
            this._onLine(lines[index]);
        }
    }

    _insertString(character) {
        if (!this.isCompletionEnabled) {
            if (this.cursor < this.line.length) {
                this.line =
                    this.line.slice(0, this.cursor) + character + this.line.slice(this.cursor);
            } else {
                this.line += character;
            }
            this.cursor += character.length;
            this._writeToOutput(character);
            return;
        }

        if (this.cursor < this.line.length) {
            setLine(
                this,
                this.line.slice(0, this.cursor) + character + this.line.slice(this.cursor)
            );
            this.cursor += character.length;
            this._refreshLine();
        } else {
            const oldPos = this.getCursorPos();
            this.line += character;
            this.cursor += character.length;
            const newPos = this.getCursorPos();
            if (oldPos.rows < newPos.rows) {
                this._refreshLine();
            } else {
                this._writeToOutput(character);
            }
        }
    }

    _tabComplete(lastKeypressWasTab) {
        if (typeof this.completer !== "function") return;
        this.pause();
        const string = this.line.slice(0, this.cursor);
        const complete = (error, value) => {
            this.resume();
            if (error) this._writeToOutput("Tab completion error: " + String(error));
            else applyCompletions(this, lastKeypressWasTab, value, string);
        };
        if (this.completer.length >= 2) return this.completer(string, complete);
        const value = this.completer(string);
        if (value?.then) return value.then((result) => complete(null, result), complete);
        complete(null, value);
    }

    _wordLeft() {
        if (this.cursor <= 0) return;
        const leading = this.line.slice(0, this.cursor);
        const reversed = Array.from(leading).reverse().join("");
        const match = /^\s*(?:[^\w\s]+|\w+)?/.exec(reversed);
        this._moveCursor(-match[0].length);
    }

    _wordRight() {
        if (this.cursor >= this.line.length) return;
        const trailing = this.line.slice(this.cursor);
        const match = /^(?:\s+|[^\w\s]+|\w+)\s*/.exec(trailing);
        this._moveCursor(match[0].length);
    }

    _deleteLeft() {
        if (this.cursor <= 0 || this.line.length === 0) return;
        const size = charLengthLeft(this.line, this.cursor);
        this.line = this.line.slice(0, this.cursor - size) + this.line.slice(this.cursor);
        this.cursor -= size;
        this._refreshLine();
    }

    _deleteRight() {
        if (this.cursor >= this.line.length) return;
        const size = charLengthAt(this.line, this.cursor);
        this.line = this.line.slice(0, this.cursor) + this.line.slice(this.cursor + size);
        this._refreshLine();
    }

    _deleteWordLeft() {
        if (this.cursor <= 0) return;
        let leading = this.line.slice(0, this.cursor);
        const reversed = Array.from(leading).reverse().join("");
        const match = /^\s*(?:[^\w\s]+|\w+)?/.exec(reversed);
        const deleted = match[0];
        leading = leading.slice(0, leading.length - deleted.length);
        this.line = leading + this.line.slice(this.cursor);
        this.cursor = leading.length;
        pushKill(this, deleted);
        this._refreshLine();
    }

    _deleteWordRight() {
        if (this.cursor >= this.line.length) return;
        const trailing = this.line.slice(this.cursor);
        const match = /^(?:\s+|\W+|\w+)\s*/.exec(trailing);
        pushKill(this, match[0]);
        this.line = this.line.slice(0, this.cursor) + trailing.slice(match[0].length);
        this._refreshLine();
    }

    _deleteLineLeft() {
        const deleted = this.line.slice(0, this.cursor);
        setLine(this, this.line.slice(this.cursor));
        this.cursor = 0;
        pushKill(this, deleted);
        this._refreshLine();
    }

    _deleteLineRight() {
        const deleted = this.line.slice(this.cursor);
        setLine(this, this.line.slice(0, this.cursor));
        pushKill(this, deleted);
        this._refreshLine();
    }

    _line() {
        const line = this._addHistory();
        this.clearLine();
        this._onLine(line);
    }

    _historyPrev() {
        if (this._history.length === 0 || this._historyIndex >= this._history.length) {
            return;
        }
        const search = this._substringSearch || "";
        let index = this._historyIndex + 1;
        while (index < this._history.length && !this._history[index].startsWith(search)) {
            index += 1;
        }
        this._historyIndex = index;
        setLine(
            this,
            index === this._history.length
                ? search
                : this._history[index].split("\r").reverse().join("\n")
        );
        moveCursorToEnd(this);
        this._refreshLine();
    }

    _historyNext() {
        if (this._historyIndex < 0) return;
        const search = this._substringSearch || "";
        let index = this._historyIndex - 1;
        while (index >= 0 && !this._history[index].startsWith(search)) {
            index -= 1;
        }
        this._historyIndex = index;
        setLine(
            this,
            index === -1 ? search : this._history[index].split("\r").reverse().join("\n")
        );
        moveCursorToEnd(this);
        this._refreshLine();
    }

    _getDisplayPos(value) {
        let offset = 0;
        const column = this.columns;
        let rows = 0;
        const string = stripVTControlCharacters(value);

        for (const character of string) {
            if (character === "\n") {
                rows += Math.ceil(offset / column) || 1;
                offset = this._isMultiline ? MULTILINE_PROMPT.length : 0;
                continue;
            }
            if (character === "\t") {
                offset += this.tabSize - (offset % this.tabSize);
                continue;
            }
            const width = codePointWidth(character.codePointAt(0));
            if (width >= 2) {
                if ((offset + 1) % column === 0) offset += 1;
                offset += 2;
            } else {
                offset += width;
            }
        }

        const cols = offset % column;
        rows += (offset - cols) / column;
        return { cols, rows };
    }

    _getCursorPos() {
        return this.getCursorPos();
    }

    getCursorPos() {
        return this._getDisplayPos(this._prompt + this.line.slice(0, this.cursor || 0));
    }

    _moveCursor(delta) {
        if (delta === 0) return;
        const oldPos = this.getCursorPos();
        this.cursor += delta;
        if (this.cursor < 0) this.cursor = 0;
        else if (this.cursor > this.line.length) this.cursor = this.line.length;

        const newPos = this.getCursorPos();
        if (oldPos.rows === newPos.rows) {
            moveCursor(this.output, newPos.cols - oldPos.cols, 0);
        } else {
            this._refreshLine();
        }
    }

    _ttyWrite(s, key) {
        if (
            this.terminal &&
            globalThis.process &&
            globalThis.process.env &&
            globalThis.process.env.TERM === "dumb"
        ) {
            return ttyWriteDumb(this, s, key);
        }
        const previousKey = this._previousKey;
        key = key || {};
        this._previousKey = key;

        if ((key.name === "up" || key.name === "down") && !key.ctrl && !key.meta && !key.shift) {
            if (this._substringSearch === null && !this._isMultiline) {
                this._substringSearch = this.line.slice(0, this.cursor);
            }
        } else if (this._substringSearch !== null) {
            this._substringSearch = null;
            if (this._history.length === this._historyIndex) {
                this._historyIndex = -1;
            }
        }

        if (key.name === "escape") return;

        if (key.ctrl && key.shift) {
            switch (key.name) {
                case "backspace":
                    this._deleteLineLeft();
                    break;
                case "delete":
                    this._deleteLineRight();
                    break;
            }
        } else if (key.ctrl) {
            switch (key.name) {
                case "c":
                    if (this.listenerCount("SIGINT") > 0) {
                        this.emit("SIGINT");
                    } else {
                        this.close();
                    }
                    break;
                case "h":
                    this._deleteLeft();
                    break;
                case "d":
                    if (this.cursor === 0 && this.line.length === 0) {
                        this.close();
                    } else if (this.cursor < this.line.length) {
                        this._deleteRight();
                    }
                    break;
                case "u":
                    this._deleteLineLeft();
                    break;
                case "k":
                    this._deleteLineRight();
                    break;
                case "a":
                    this._moveCursor(-Infinity);
                    break;
                case "e":
                    this._moveCursor(Infinity);
                    break;
                case "b":
                    this._moveCursor(-charLengthLeft(this.line, this.cursor));
                    break;
                case "f":
                    this._moveCursor(charLengthAt(this.line, this.cursor));
                    break;
                case "l":
                    if (this.output) {
                        cursorTo(this.output, 0, 0);
                        clearScreenDown(this.output);
                    }
                    this._refreshLine();
                    break;
                case "n":
                    this._historyNext();
                    break;
                case "p":
                    this._historyPrev();
                    break;
                case "y":
                    yank(this);
                    break;
                case "w":
                case "backspace":
                    this._deleteWordLeft();
                    break;
                case "delete":
                    this._deleteWordRight();
                    break;
                case "left":
                    this._wordLeft();
                    break;
                case "right":
                    this._wordRight();
                    break;
            }
        } else if (key.meta) {
            switch (key.name) {
                case "b":
                    this._wordLeft();
                    break;
                case "f":
                    this._wordRight();
                    break;
                case "d":
                case "delete":
                    this._deleteWordRight();
                    break;
                case "backspace":
                    this._deleteWordLeft();
                    break;
                case "y":
                    yank(this);
                    break;
            }
        } else {
            if (this._sawReturnAt && key.name !== "enter") this._sawReturnAt = 0;

            switch (key.name) {
                case "return":
                    this._sawReturnAt = Date.now();
                    this._line();
                    break;
                case "enter":
                    if (
                        this._sawReturnAt === 0 ||
                        Date.now() - this._sawReturnAt > this.crlfDelay
                    ) {
                        this._line();
                    }
                    this._sawReturnAt = 0;
                    break;
                case "backspace":
                    this._deleteLeft();
                    break;
                case "delete":
                    this._deleteRight();
                    break;
                case "left":
                    this._moveCursor(-charLengthLeft(this.line, this.cursor));
                    break;
                case "right":
                    this._moveCursor(charLengthAt(this.line, this.cursor));
                    break;
                case "home":
                    this._moveCursor(-Infinity);
                    break;
                case "end":
                    this._moveCursor(Infinity);
                    break;
                case "up":
                    this._historyPrev();
                    break;
                case "down":
                    this._historyNext();
                    break;
                case "tab":
                    if (typeof this.completer === "function" && this.isCompletionEnabled) {
                        this._tabComplete(previousKey !== null && previousKey.name === "tab");
                        break;
                    }
                // falls through
                default:
                    if (typeof s === "string" && s) {
                        lineEnding.lastIndex = 0;
                        let nextMatch;
                        let lastIndex = 0;
                        while ((nextMatch = lineEnding.exec(s)) !== null) {
                            this._insertString(s.slice(lastIndex, nextMatch.index));
                            lastIndex = lineEnding.lastIndex;
                            this._line();
                            lineEnding.lastIndex = lastIndex;
                        }
                        this._insertString(s.slice(lastIndex));
                    }
            }
        }
    }

    _endFromInput() {
        if (this.closed) return;
        const tail = this._decoder ? this._decoder.end() : "";
        if (tail) this._normalWrite(tail);
        if (this._line_buffer.length > 0) {
            const line = this._line_buffer;
            this._line_buffer = "";
            this._onLine(line);
        }
        this.close();
    }

    _releaseQuestion(entry) {
        if (!entry || !entry.signal) return;
        try {
            entry.signal.removeEventListener("abort", entry.onAbort);
        } catch (_) {
            // A user-provided signal may throw from its listener management;
            // the question still has to settle.
        }
        entry.signal = null;
        entry.onAbort = null;
    }

    _cancelQuestion(entry, error) {
        const index = this._questions.indexOf(entry);
        if (index === -1) return false;
        const active = index === 0;
        this._questions.splice(index, 1);
        this._releaseQuestion(entry);
        if (entry.reject) entry.reject(error);
        if (active) {
            this._prompt = this._oldPrompt;
            this._questionCallback = null;
            writeOutput(this.output, "\r\n");
            if (this._questions.length > 0) {
                activateQuestion(this, this._questions[0]);
            }
        }
        return true;
    }

    _enqueueQuestion(query, options, callback, resolve, reject) {
        const signal = options && options.signal;
        if (signal !== undefined && !isAbortSignal(signal)) {
            const error = invalidArgType("options.signal", "AbortSignal", signal);
            if (reject) {
                reject(error);
                return null;
            }
            throw error;
        }
        if (signal && signal.aborted) {
            if (reject) reject(abortErrorWithCause(signal));
            return null;
        }
        const entry = {
            query: String(query),
            callback,
            resolve,
            reject,
            signal: signal || null,
            onAbort: null,
        };
        if (signal) {
            entry.onAbort = () => {
                this._cancelQuestion(entry, abortErrorWithCause(signal));
            };
            signal.addEventListener("abort", entry.onAbort, { once: true });
        }
        this._questions.push(entry);
        if (this._questions.length === 1) {
            try {
                activateQuestion(this, entry);
            } catch (error) {
                this._questions.pop();
                this._releaseQuestion(entry);
                throw error;
            }
        }
        return entry;
    }

    question(query, options, callback) {
        if (typeof options === "function") {
            callback = options;
            options = undefined;
        }
        if (this.closed) throw useAfterClose();
        const hasCallback = typeof callback === "function";
        let promise;
        let resolve = null;
        let reject = null;
        if (!hasCallback) {
            promise = new Promise((onResolve, onReject) => {
                resolve = onResolve;
                reject = onReject;
            });
        }
        try {
            this._enqueueQuestion(query, options, hasCallback ? callback : null, resolve, reject);
        } catch (error) {
            if (hasCallback) throw error;
            reject(error);
        }
        return promise;
    }

    prompt(preserveCursor) {
        if (this.closed) throw useAfterClose();
        if (this.paused) this.resume();
        if (
            this.terminal &&
            globalThis.process &&
            globalThis.process.env &&
            globalThis.process.env.TERM !== "dumb"
        ) {
            if (!preserveCursor) this.cursor = 0;
            this._refreshLine();
        } else {
            this._writeToOutput(this._prompt);
        }
    }

    setPrompt(prompt) {
        this._prompt = String(prompt);
    }

    getPrompt() {
        return this._prompt;
    }

    write(data, key) {
        if (this.closed) throw useAfterClose();
        if (this.paused) this.resume();
        if (this.terminal) this._ttyWrite(data, key);
        else this._normalWrite(data);
    }

    clearLine() {
        this._moveCursor(Infinity);
        this._writeToOutput("\r\n");
        setLine(this, "");
        this.cursor = 0;
        this.prevRows = 0;
    }

    pause() {
        if (this.paused || this.closed) return this;
        this.paused = true;
        if (typeof this.input.pause === "function") this.input.pause();
        this.emit("pause");
        return this;
    }

    resume() {
        if (!this.paused || this.closed) return this;
        this.paused = false;
        if (typeof this.input.resume === "function") this.input.resume();
        this.emit("resume");
        return this;
    }

    close() {
        if (this.closed) return;
        this.pause();
        if (this.closed) return;
        this.closed = true;
        if (this.terminal) {
            try {
                setRawMode(this, false);
            } catch (_) {
                // The input may already be gone; closing still wins.
            }
        }
        this._line_buffer = "";
        this._crPending = false;
        if (this._crTimer !== null && typeof clearTimeout === "function") {
            clearTimeout(this._crTimer);
        }
        this._crTimer = null;

        if (typeof this.input.removeListener === "function") {
            this.input.removeListener("data", this._onData);
            this.input.removeListener("end", this._onEnd);
            this.input.removeListener("error", this._onError);
            this.input.removeListener("keypress", this._onKeypress);
            this.input.removeListener("end", this._onTermEnd);
        }
        if (this.output && typeof this.output.removeListener === "function") {
            this.output.removeListener("resize", this._onResize);
        }
        if (typeof this.input._njsCancelRead === "function") {
            this.input._njsCancelRead();
        }

        const pending = this._questions.splice(0);
        for (let i = 0; i < pending.length; i++) {
            const entry = pending[i];
            this._releaseQuestion(entry);
            if (entry.reject) entry.reject(abortError());
        }
        this._questionCallback = null;
        this._prompt = this._oldPrompt;
        this.emit("close");
    }

    [Symbol.asyncIterator]() {
        return (this[lineIterator] ??= EventEmitter.on(this, "line", {
            highWaterMark: 1024,
            close: ["close"],
            [firstEventParam]: true,
        }));
    }
}

// Node keeps these underscore properties as prototype accessors for backward
// compatibility. Backing storage uses symbols so instance keys stay tidy.
Object.defineProperties(Interface.prototype, {
    _decoder: {
        configurable: true,
        get() {
            return this[kDecoder];
        },
        set(value) {
            this[kDecoder] = value;
        },
    },
    _line_buffer: {
        configurable: true,
        get() {
            return this[kLineBuffer];
        },
        set(value) {
            this[kLineBuffer] = value;
        },
    },
    _oldPrompt: {
        configurable: true,
        get() {
            return this[kOldPrompt];
        },
        set(value) {
            this[kOldPrompt] = value;
        },
    },
    _previousKey: {
        configurable: true,
        get() {
            return this[kPreviousKey];
        },
        set(value) {
            this[kPreviousKey] = value;
        },
    },
    _prompt: {
        configurable: true,
        get() {
            return this[kPrompt];
        },
        set(value) {
            this[kPrompt] = value;
        },
    },
    _questionCallback: {
        configurable: true,
        get() {
            return this[kQuestionCallback];
        },
        set(value) {
            this[kQuestionCallback] = value;
        },
    },
    _sawKeyPress: {
        configurable: true,
        get() {
            return this[kSawKeyPress];
        },
        set(value) {
            this[kSawKeyPress] = value;
        },
    },
    _sawReturnAt: {
        configurable: true,
        get() {
            return this[kSawReturnAt];
        },
        set(value) {
            this[kSawReturnAt] = value;
        },
    },
});
