// Compare structured frames in a module and in code that outlives its creator.
const previous = Error.prepareStackTrace;
Error.prepareStackTrace = (_, frames) => frames;
function capture() {
    const target = {};
    Error.captureStackTrace(target, capture);
    return target.stack[0];
}
function regular() {
    return capture();
}
function makeFunctions() {
    return [
        eval("(function nested() { return capture(); })"),
        new Function("capture", "return capture();"),
        (0, eval)("(capture) => capture()"),
    ];
}
try {
    const frame = regular();
    if (frame.isEval() || frame.getEvalOrigin() !== undefined) throw Error("module marked as eval");
    if (frame.getFileName() !== __filename || frame.getFunctionName() !== "regular") {
        throw Error("unexpected module frame: " + frame.getFileName());
    }
    for (const fn of makeFunctions()) {
        const generated = fn(capture);
        const origin = generated.getEvalOrigin();
        if (!generated.isEval() || !origin.includes("makeFunctions") || !origin.includes(__filename)) {
            throw Error("missing eval origin: " + origin);
        }
    }
} finally {
    Error.prepareStackTrace = previous;
}
