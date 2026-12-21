import { Interface } from "../readline/interface.js";
import vm from "../vm.js";
import Module from "../module_base.js";
import { getBuiltin } from "../../registry.js";
import { codedError } from "../errors.js";
import { validateFunction } from "../validators.js";
import { evaluate, Recoverable, writer, REPL_MODE_SLOPPY } from "./eval.js";
import { complete, modules } from "./completer.js";
import { setupHistory } from "./history.js";
import { showPreview, clearPreview } from "./preview.js";
import { installCommands } from "./commands.js";

let evaluationId = 0;
function automatic(context, name, value, assigned) {
    Object.defineProperty(context, name, {
        configurable: true,
        get: value,
        set(next) {
            Object.defineProperty(context, name, {
                value: next,
                writable: true,
                configurable: true,
                enumerable: false,
            });
            assigned?.();
        },
    });
}
export class REPLServer extends Interface {
    constructor(options = {}, stream, customEval, useGlobal, ignoreUndefined, replMode) {
        if (typeof options === "string")
            options = {
                prompt: options,
                stream,
                eval: customEval,
                useGlobal,
                ignoreUndefined,
                replMode,
            };
        if (options.breakEvalOnSigint && options.eval)
            throw codedError(
                "ERR_INVALID_REPL_EVAL_CONFIG",
                'Cannot specify both "breakEvalOnSigint" and "eval" for REPL',
                TypeError
            );
        const input = options.input ?? options.stream ?? process.stdin;
        const output = options.output ?? options.stream ?? process.stdout;
        super({ ...options, input, output, prompt: options.prompt ?? "> " });
        this._preview = !!this.terminal && (options.preview ?? !options.eval);
        this.inputStream = input;
        this.outputStream = output;
        this.useGlobal = !!options.useGlobal;
        this.ignoreUndefined = !!options.ignoreUndefined;
        this.replMode = options.replMode ?? REPL_MODE_SLOPPY;
        this.useColors = options.useColors ?? Boolean(this.terminal && output.isTTY);
        this._standalone = !!options.standalone;
        this.breakEvalOnSigint = !!options.breakEvalOnSigint;
        this._domain = getBuiltin("domain").create();
        this._domain.on("error", (error) => {
            this._showError(error);
            this.displayPrompt();
        });
        this.eval = this._domain.bind(options.eval ?? evaluate);
        this.writer = options.writer;
        if (!options.writer) {
            const settings = Object.create(writer.options);
            settings.colors = this.useColors;
            this.writer = (value) =>
                getBuiltin("util").inspect(value, { ...writer.options, ...settings });
            this.writer.options = settings;
        }
        if (options.completer) {
            const fn = options.completer;
            this.complete =
                fn.length > 1 ? fn : (line, callback) => callback(null, fn.call(this, line));
        }
        this.completer = this.complete.bind(this);
        this.commands = Object.create(null);
        this.lines = [];
        this.context = this.createContext();
        const guard = (name) => {
            if (name === "uncaughtException" && process.domain === this._domain)
                throw codedError(
                    "ERR_INVALID_REPL_INPUT",
                    "Listeners for `uncaughtException` cannot be used in the REPL",
                    TypeError
                );
        };
        if (!this._standalone) process.on("newListener", guard);
        this.clearBufferedCommand();
        installCommands(this);
        this.on("line", (line) => this._submit(line ?? ""));
        this.once("close", () => {
            process.off("newListener", guard);
            process.nextTick(() => this.emit("exit"));
        });
        this.displayPrompt();
    }
    _submit(line) {
        if (this.editorMode) {
            this._buffer += line + "\n";
            const indent = line.match(/^[ \t]*/)[0];
            if (indent && this._sawKeyPress) this._insertString(indent);
            return;
        }
        const match = /^\.([a-zA-Z][\w-]*)\s*(.*)$/.exec(line.trim());
        if (match) {
            const command = this.commands[match[1]];
            if (command) return command.action.call(this, match[2]);
            this.output.write("Invalid REPL keyword\n");
            return this.displayPrompt();
        }
        this._evaluate(line);
    }
    _ttyWrite(data, key) {
        if (this.editorMode && key?.ctrl && (key.name === "d" || key.name === "c")) {
            const source = this._buffer + this.line;
            this.clearBufferedCommand();
            this.clearLine();
            if (key.name === "d") return this._evaluate(source);
            if (!source)
                this.output.write("(To exit, press Ctrl+C again or Ctrl+D or type .exit)\n");
            return this.displayPrompt();
        }
        if (this._preview) clearPreview(this, key);
        const result = super._ttyWrite(data, key);
        if (this._preview) showPreview(this);
        return result;
    }
    _showError(error, code) {
        this.lastError = error;
        if (this._standalone && process.emit("uncaughtException", error, "uncaughtException"))
            return;
        if (error?.code === "ERR_INVALID_REPL_INPUT")
            this.output.write("Uncaught:\n" + String(error) + "\n");
        else if (Error.isError(error)) {
            const fields = { ...error };
            delete fields.domain;
            delete fields.domainThrown;
            if (error.code === "MODULE_NOT_FOUND" && !fields.requireStack)
                fields.requireStack = [this.context.module.id];
            const keys = Object.keys(fields);
            const priority = ["errno", "code", "syscall", "path"];
            const order = (key) =>
                priority.includes(key) ? priority.indexOf(key) : priority.length;
            keys.sort((left, right) => order(left) - order(right));
            const details = keys.length
                ? " {\n  " +
                  keys.map((key) => key + ": " + this.writer(fields[key])).join(",\n  ") +
                  "\n}"
                : "";
            const frames =
                typeof error.stack === "string"
                    ? error.stack.split("\n").filter((line) => /^\s+at .*REPL\d+:/.test(line))
                    : [];
            const entry = frames.pop();
            if (error.syscall && typeof error.stack === "string") {
                const api = error.stack
                    .split("\n")
                    .find((line) => line.includes("njs:internal/node/fs/"));
                if (api) frames.unshift(api.replace(/at (\w+) /, "at Object.$1 "));
            }
            if (code && error.name === "SyntaxError") {
                const position = entry?.match(/:(\d+):(\d+)\)?$/);
                const text = position && code.split("\n")[Number(position[1]) - 1];
                if (text)
                    this.output.write(
                        text +
                            "\n" +
                            " ".repeat(
                                Math.max(0, Math.min(text.length, Number(position[2]) - 1))
                            ) +
                            "^\n\n"
                    );
            }
            const locations = frames.map((line) =>
                line
                    .trim()
                    .slice(3)
                    .replace(/^<anonymous> \((.*)\)$/, "$1")
            );
            const formatted =
                typeof Error.prepareStackTrace === "function"
                    ? Error.prepareStackTrace(error, locations)
                    : String(error) + locations.map((line) => "\n    at " + line).join("");
            this.output.write("Uncaught " + formatted + details + "\n");
        } else this.output.write("Uncaught " + this.writer(error) + "\n");
    }
    _evaluate(line) {
        const code = this._buffer + line + "\n";
        this.lines.push(line);
        this.eval(code, this.context, "REPL" + ++evaluationId, (error, value, source = code) => {
            if (error instanceof Recoverable) this._buffer = code;
            else {
                this.clearBufferedCommand();
                if (error != null) this._showError(error, source);
                else if (code.trim() && (!this.ignoreUndefined || value !== undefined)) {
                    this.last = value;
                    const text =
                        value === this.lastError &&
                        Error.isError(value) &&
                        !Object.keys(value).length
                            ? "[" + String(value) + "]"
                            : this.writer(value);
                    this.output.write(text + "\n");
                }
            }
            this.displayPrompt();
        });
    }
    createContext() {
        this._loaders = new Map();
        const context = this.useGlobal
            ? globalThis
            : vm.createContext(vm.constants.DONT_CONTEXTIFY);
        let cwd;
        try {
            cwd = process.cwd();
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
            cwd = getBuiltin("path").dirname(process.execPath);
        }
        const filename = getBuiltin("path").join(cwd, "repl");
        const module = new Module("<repl>");
        module.paths = Module._nodeModulePaths(cwd);
        Object.defineProperties(context, {
            require: {
                value: Module.createRequire(filename),
                configurable: true,
                writable: true,
                enumerable: !this.useGlobal,
            },
            module: {
                value: module,
                configurable: true,
                writable: true,
                enumerable: !this.useGlobal,
            },
        });
        if (!this.useGlobal) {
            Object.defineProperty(context, "console", {
                value: new (getBuiltin("console").Console)(this.output),
                writable: true,
                configurable: true,
            });
            context.global = context;
            for (const key of Object.keys(globalThis)) {
                if (!Object.hasOwn(context, key))
                    Object.defineProperty(
                        context,
                        key,
                        Object.getOwnPropertyDescriptor(globalThis, key)
                    );
            }
            for (const key of [
                "process",
                "Buffer",
                "setImmediate",
                "setTimeout",
                "setInterval",
                "clearImmediate",
                "clearTimeout",
                "clearInterval",
                "queueMicrotask",
                "URL",
                "URLSearchParams",
                "TextEncoder",
                "TextDecoder",
                "CustomEvent",
                "Event",
                "AbortController",
                "AbortSignal",
            ])
                context[key] = globalThis[key];
        }
        for (const name of modules) {
            if (
                !/^[a-zA-Z_$][\w$]*$/.test(name) ||
                Object.hasOwn(context, name) ||
                name === "domain"
            )
                continue;
            const load = () => getBuiltin(name);
            this._loaders.set(name, load);
            automatic(context, name, load);
        }
        for (const [name, last, assigned, label] of [
            ["_", "last", "underscoreAssigned", "Expression"],
            ["_error", "lastError", "underscoreErrAssigned", "Expression"],
        ]) {
            automatic(
                context,
                name,
                () => this[last],
                () => {
                    if (context !== this.context) return;
                    this[assigned] = true;
                    this.output.write(`${label} assignment to ${name} now disabled.\n`);
                }
            );
        }
        return context;
    }
    resetContext() {
        this.underscoreAssigned = this.underscoreErrAssigned = false;
        this.lines = [];
        this.context = this.createContext();
        this.emit("reset", this.context);
        return this.context;
    }
    clearBufferedCommand() {
        this.editorMode = false;
        this._buffer = "";
    }
    displayPrompt(preserveCursor) {
        if (this.closed) return;
        if (this._buffer) this.output.write("| ");
        else this.prompt(preserveCursor);
    }
    defineCommand(keyword, command) {
        if (typeof command === "function") command = { action: command };
        validateFunction(command?.action, "cmd.action");
        this.commands[keyword] = command;
    }
}
REPLServer.prototype.complete = complete;
REPLServer.prototype.setupHistory = setupHistory;
