import { callableConstructor } from "../compat_helpers.js";
import { REPLServer as Server } from "./server.js";
import { modules } from "./completer.js";
import { writer, REPL_MODE_SLOPPY, REPL_MODE_STRICT, Recoverable, isValidSyntax } from "./eval.js";

const REPLServer = callableConstructor(Server);
function start(...args) {
    return new REPLServer(...args);
}
const repl = {
    start,
    writer,
    REPLServer,
    REPL_MODE_SLOPPY,
    REPL_MODE_STRICT,
    Recoverable,
    isValidSyntax,
};
Object.defineProperty(repl, "builtinModules", { value: modules, configurable: true });
export default repl;
