import readline from "../readline.js";
import vm from "../vm.js";
import Module from "../module_base.js";
import { getBuiltin } from "../../registry.js";
import { validateFunction } from "../validators.js";
import { evaluate, Recoverable, writer, REPL_MODE_SLOPPY } from "./eval.js";
import { complete } from "./completer.js";
import { setupHistory } from "./history.js";

export class REPLServer extends readline.Interface {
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
        const input = options.input ?? options.stream ?? process.stdin;
        const output = options.output ?? options.stream ?? process.stdout;
        super({ ...options, input, output, prompt: options.prompt ?? "> " });
        this.inputStream = input;
        this.outputStream = output;
        this.useGlobal = !!options.useGlobal;
        this.ignoreUndefined = !!options.ignoreUndefined;
        this.replMode = options.replMode ?? REPL_MODE_SLOPPY;
        this.useColors = options.useColors ?? this.terminal;
        this.eval = options.eval ?? evaluate;
        this.writer = options.writer ?? writer;
        this.completer = options.completer ?? this.complete.bind(this);
        this.commands = Object.create(null);
        this.context = this.createContext();
        this.lines = [];
        this.clearBufferedCommand();
        this.defineCommand("exit", {
            help: "Exit the REPL",
            action() {
                this.close();
            },
        });
        this.defineCommand("break", {
            help: "Sometimes you get stuck, this gets you out",
            action() {
                this.clearBufferedCommand();
                this.displayPrompt();
            },
        });
        this.defineCommand("clear", {
            help: "Break, and also clear the local context",
            action() {
                this.clearBufferedCommand();
                if (!this.useGlobal) this.resetContext();
                this.displayPrompt();
            },
        });
        this.defineCommand("help", {
            help: "Print this help message",
            action() {
                for (const key of Object.keys(this.commands).sort())
                    this.output.write("." + key + "\t" + (this.commands[key].help ?? "") + "\n");
                this.displayPrompt();
            },
        });
        this.defineCommand("save", {
            help: "Save all evaluated commands to a file",
            action(path) {
                getBuiltin("fs").writeFileSync(path, this.lines.join("\n") + "\n");
                this.displayPrompt();
            },
        });
        this.defineCommand("load", {
            help: "Load JS from a file into the REPL session",
            action(path) {
                this._evaluate(getBuiltin("fs").readFileSync(path, "utf8"));
            },
        });
        this.on("line", (line) => {
            const match = /^\.([a-zA-Z]+)\s*(.*)$/.exec(line.trim());
            if (match) {
                const command = this.commands[match[1]];
                if (command) return command.action.call(this, match[2]);
                this.output.write("Invalid REPL keyword\n");
                return this.displayPrompt();
            }
            if (!line.trim() && !this._buffer) return this.displayPrompt();
            this._evaluate(line);
        });
        this.once("close", () => this.emit("exit"));
        this.displayPrompt();
    }
    _evaluate(line) {
        this.lines.push(line);
        const code = this._buffer + line + "\n";
        this.eval(code, this.context, "REPL" + this.lines.length, (error, value) => {
            if (error instanceof Recoverable) this._buffer = code;
            else {
                this.clearBufferedCommand();
                if (error) {
                    this.lastError = this.context._error = error;
                    this.output.write("Uncaught " + String(error) + "\n");
                } else if (!this.ignoreUndefined || value !== undefined) {
                    this.last = this.context._ = value;
                    this.output.write(this.writer(value) + "\n");
                }
            }
            this.displayPrompt();
        });
    }
    createContext() {
        const require = Module.createRequire(process.cwd() + "/repl");
        if (this.useGlobal) {
            globalThis.require = require;
            return globalThis;
        }
        return vm.createContext({
            require,
            process,
            console: globalThis.console,
            Buffer: globalThis.Buffer,
        });
    }
    resetContext() {
        this.context = this.createContext();
        this.emit("reset", this.context);
        return this.context;
    }
    clearBufferedCommand() {
        this._buffer = "";
    }
    displayPrompt(preserveCursor) {
        if (this._buffer) this.output.write("... ");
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
