import { findSourceMap, getSourceMapsSupport } from "../module/source_map_cache.js";
import { validateInteger, validateObject, validateBoolean } from "../validators.js";

const scriptIds = new Map();

export function callSites(count) {
    const limit = Error.stackTraceLimit;
    const prepare = Error.prepareStackTrace;
    try {
        Error.stackTraceLimit = count + 2;
        Error.prepareStackTrace = (_, frames) => frames;
        return new Error().stack.slice(2);
    } finally {
        Error.prepareStackTrace = prepare;
        Error.stackTraceLimit = limit;
    }
}

export function getCallSites(frameCount = 10, options = {}) {
    if (arguments.length === 1 && frameCount !== null && typeof frameCount === "object") {
        options = frameCount;
        frameCount = 10;
    }
    validateInteger(frameCount, "frameCount", 1, 200);
    validateObject(options, "options");
    const { sourceMap = getSourceMapsSupport().enabled } = options;
    validateBoolean(sourceMap, "options.sourceMap");
    const result = [];
    for (const site of callSites(frameCount)) {
        if (site.isNative()) continue;
        const filename = site.getFileName(),
            line = site.getLineNumber(),
            column = site.getColumnNumber();
        const entry = sourceMap
            ? findSourceMap(filename)?.findEntry(line - 1, column - 1)
            : undefined;
        const mapped = entry?.originalSource !== undefined;
        const columnNumber = mapped ? entry.originalColumn + 1 : column;
        if (!scriptIds.has(filename)) scriptIds.set(filename, String(scriptIds.size + 1));
        result.push({
            __proto__: null,
            functionName: entry?.name ?? site.getFunctionName() ?? "",
            scriptId: scriptIds.get(filename),
            scriptName: entry?.originalSource ?? filename,
            lineNumber: mapped ? entry.originalLine + 1 : line,
            columnNumber,
            column: columnNumber,
        });
    }
    return result;
}
