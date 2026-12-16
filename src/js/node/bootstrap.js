import "../node.js";
import { configurePrototype } from "./prototype.js";
import "./async_hooks.js";
import "./compat_module.js";
import "./module/import_meta.js";
import "./path_win32.js";
import { prepareExecution } from "./internal/process/pre_execution.js";
configurePrototype(globalThis);
prepareExecution();
