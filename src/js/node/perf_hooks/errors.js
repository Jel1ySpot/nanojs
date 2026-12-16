import { codedError } from "../errors.js";
function illegalConstructor() {
    return codedError("ERR_ILLEGAL_CONSTRUCTOR", "Illegal constructor", TypeError);
}

function invalidArgumentType(name, expected, received) {
    return codedError(
        "ERR_INVALID_ARG_TYPE",
        'The "' + name + '" argument must be ' + expected + ". Received " + received,
        TypeError
    );
}

function invalidArgumentValue(name, value) {
    return codedError(
        "ERR_INVALID_ARG_VALUE",
        "The argument '" + name + "' " + value + " is invalid",
        TypeError
    );
}

function invalidTimestamp(value) {
    return codedError(
        "ERR_PERFORMANCE_INVALID_TIMESTAMP",
        String(value) + " is not a valid timestamp",
        TypeError
    );
}

function missingMark(name) {
    const error = new SyntaxError('The "' + name + '" performance mark has not been set');
    error.code = "ERR_INVALID_ARG_VALUE";
    return error;
}

function invalidMeasureOptions(message) {
    return codedError("ERR_PERFORMANCE_MEASURE_INVALID_OPTIONS", message, TypeError);
}

export {
    illegalConstructor,
    invalidArgumentType,
    invalidArgumentValue,
    invalidTimestamp,
    missingMark,
    invalidMeasureOptions,
};
