import { getBuiltin } from "../../registry.js";

function fileCommand(server, file, save) {
    if (!file) {
        server.output.write('The "file" argument must be specified\n');
        return server.displayPrompt();
    }
    const fs = getBuiltin("fs");
    let source, message;
    try {
        if (save) {
            fs.writeFileSync(file, server.lines.join("\n"));
            message = `Session saved to: ${file}`;
        } else if (!fs.statSync(file).isFile()) {
            message = `Failed to load: ${file} is not a valid file`;
        } else source = fs.readFileSync(file, "utf8");
    } catch (error) {
        if (!error.code) throw error;
        message = `Failed to ${save ? "save" : "load"}: ${file}`;
    }
    if (source !== undefined) {
        if (server.terminal) server.output.write(source + "\n");
        server.clearBufferedCommand();
        return server._evaluate(source);
    }
    server.output.write(message + "\n");
    server.displayPrompt();
}
export function installCommands(server) {
    const add = (name, help, action) => server.defineCommand(name, { help, action });
    add("exit", "Exit the REPL", () => server.close());
    add("break", "Sometimes you get stuck, this gets you out", () => {
        server.clearBufferedCommand();
        server.displayPrompt();
    });
    add("clear", "Break, and also clear the local context", () => {
        server.clearBufferedCommand();
        if (!server.useGlobal) {
            server.output.write("Clearing context...\n");
            server.resetContext();
        }
        server.displayPrompt();
    });
    add("help", "Print this help message", () => {
        const names = Object.keys(server.commands).sort();
        const width = Math.max(...names.map((name) => name.length)) + 3;
        for (const name of names) {
            const { help } = server.commands[name];
            server.output.write("." + (help ? name.padEnd(width) + help : name) + "\n");
        }
        server.output.write(
            "\nPress Ctrl+C to abort current expression, Ctrl+D to exit the REPL\n"
        );
        server.displayPrompt();
    });
    add("save", "Save all evaluated commands in this REPL session to a file", (file) =>
        fileCommand(server, file, true)
    );
    add("load", "Load JS from a file into the REPL session", (file) =>
        fileCommand(server, file, false)
    );
    if (server.terminal)
        add("editor", "Enter editor mode", () => {
            server.editorMode = true;
            server.output.write("// Entering editor mode (Ctrl+D to finish, Ctrl+C to cancel)\n");
        });
}
