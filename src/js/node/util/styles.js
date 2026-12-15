import { invalidArgType, invalidArgValue } from "../errors.js";
import { validateString, validateObject, validateBoolean } from "../validators.js";
export const INSPECT_COLORS = {
    reset: [0, 0],
    bold: [1, 22],
    dim: [2, 22],
    italic: [3, 23],
    underline: [4, 24],
    blink: [5, 25],
    inverse: [7, 27],
    hidden: [8, 28],
    strikethrough: [9, 29],
    doubleunderline: [21, 24],
    black: [30, 39],
    red: [31, 39],
    green: [32, 39],
    yellow: [33, 39],
    blue: [34, 39],
    magenta: [35, 39],
    cyan: [36, 39],
    white: [37, 39],
    gray: [90, 39],
    grey: [90, 39],
    bgBlack: [40, 49],
    bgRed: [41, 49],
    bgGreen: [42, 49],
    bgYellow: [43, 49],
    bgBlue: [44, 49],
    bgMagenta: [45, 49],
    bgCyan: [46, 49],
    bgWhite: [47, 49],
    bgGray: [100, 49],
    bgGrey: [100, 49],
};
Object.assign(INSPECT_COLORS, { blackBright: [90, 39], faint: [2, 22] });

export function stripVTControlCharacters(value) {
    validateString(value, "str");
    return value.replace(
        /\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c)|(?:\x1b[\[\]]|\x9b)[0-?]*[ -/]*[@-~]/g,
        ""
    );
}
function codes(name) {
    if (typeof name === "string" && Object.hasOwn(INSPECT_COLORS, name))
        return INSPECT_COLORS[name];
    if (typeof name === "string" && name.startsWith("#")) {
        if (!/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(name))
            throw invalidArgValue("format", name, "must be a valid hex color");
        const hex = name.length === 4 ? name.slice(1).replace(/./g, "$&$&") : name.slice(1);
        return [
            "38;2;" +
                hex
                    .match(/../g)
                    .map((pair) => parseInt(pair, 16))
                    .join(";"),
            39,
        ];
    }
    throw invalidArgValue("format", name, "must be one of the supported formats");
}
export function styleText(format, text, options = {}) {
    validateString(text, "text");
    validateObject(options, "options");
    const { stream = process.stdout, validateStream = true } = options;
    validateBoolean(validateStream, "options.validateStream");
    const styles = (Array.isArray(format) ? format : [format])
        .filter((x) => x !== "none")
        .map(codes);
    if (validateStream) {
        if (typeof stream?.write !== "function")
            throw invalidArgType("options.stream", "Writable", stream);
        const { FORCE_COLOR, NO_COLOR, NODE_DISABLE_COLORS } = process.env;
        if (
            FORCE_COLOR === "0" ||
            FORCE_COLOR === "false" ||
            (FORCE_COLOR === undefined && (!stream.isTTY || NO_COLOR || NODE_DISABLE_COLORS))
        )
            return text;
    }
    for (let i = styles.length - 1; i >= 0; i--) {
        const [start, end] = styles[i],
            open = "\x1b[" + start + "m",
            close = "\x1b[" + end + "m";
        if (text.includes(close))
            text = text.replaceAll(close, (_, index) =>
                index + close.length === text.length ? close : (end === 22 ? close : "") + open
            );
        text = open + text + close;
    }
    return text;
}
