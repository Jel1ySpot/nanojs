import { Interface } from "./interface.js";
import { cursorTo, moveCursor, clearLine, clearScreenDown } from "./cursor.js";
import { emitKeypressEvents } from "./keypress.js";
import { getBuiltin } from "../../registry.js";
function createInterface(input, output, completer, terminal) {
    return new Interface(input, output, completer, terminal);
}

const readline = {
    Interface,
    createInterface,
    cursorTo,
    moveCursor,
    clearLine,
    clearScreenDown,
    emitKeypressEvents,
};
Object.defineProperty(readline, "promises", {
    enumerable: true,
    configurable: true,
    get() {
        return getBuiltin("node:readline/promises");
    },
});

export default readline;
