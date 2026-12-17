import stack from "njs:native/stack";
import { codedError } from "../errors.js";
import { findSourceMap, getSourceMapsSupport } from "../module/source_map_cache.js";
import { validateInteger, validateObject, validateBoolean } from "../validators.js";

const scriptIds = new Map();

export function getCallSites(frameCount = 10, options = {}) {
    if (arguments.length === 1 && frameCount !== null && typeof frameCount === "object") {
        options = frameCount;
        frameCount = 10;
    }
    validateInteger(frameCount, "frameCount", 1, 200);
    validateObject(options, "options");
    const { sourceMap = getSourceMapsSupport().enabled } = options;
    validateBoolean(sourceMap, "options.sourceMap");
    if (!stack.capture)
        throw codedError("ERR_METHOD_NOT_IMPLEMENTED", "util.getCallSites requires a full build");
    const result = [];
    for (const site of stack.capture(frameCount, false)) {
        const { scriptName: filename, lineNumber: line, columnNumber: column } = site;
        const entry =
            sourceMap && filename
                ? findSourceMap(filename)?.findEntry(line - 1, column - 1)
                : undefined;
        const mapped = entry?.originalSource !== undefined;
        const columnNumber = mapped ? entry.originalColumn + 1 : column;
        if (!scriptIds.has(filename)) scriptIds.set(filename, String(scriptIds.size + 1));
        result.push({
            __proto__: null,
            functionName: entry?.name ?? site.functionName ?? "",
            scriptId: scriptIds.get(filename),
            scriptName: entry?.originalSource ?? filename,
            lineNumber: mapped ? entry.originalLine + 1 : line,
            columnNumber,
            column: columnNumber,
        });
    }
    return result;
}
