import { callableConstructor } from "../compat_helpers.js";
import { REPLServer as Server } from "./server.js";
import { writer, REPL_MODE_SLOPPY, REPL_MODE_STRICT, Recoverable, isValidSyntax } from "./eval.js";

const REPLServer = callableConstructor(Server);
function start(...args) {
    return new REPLServer(...args);
}
export default {
    start,
    writer,
    REPLServer,
    REPL_MODE_SLOPPY,
    REPL_MODE_STRICT,
    Recoverable,
    isValidSyntax,
};
