(function bootstrapNodePathWin32() {
"use strict";

// Windows path semantics on every host. The implementation follows Node's
// lib/path.js win32 branch, but keeps the default `node:path` object POSIX
// shaped: `path === path.posix`, while `path.win32` and the canonical
// `node:path/win32` built-in expose this object.

if (typeof globalThis.__njs_get_builtin !== "function") {
    throw new Error("nanojs:node:path/win32 requires the built-in registry");
}
if (typeof globalThis.__njs_register_builtin !== "function") {
    throw new Error("nanojs:node:path/win32 requires the built-in registry");
}

const posix = globalThis.__njs_get_builtin("node:path");
if (!posix || typeof posix.dirname !== "function") {
    throw new Error("nanojs:node:path/win32 requires node:path");
}

const CHAR_UPPERCASE_A = 65;
const CHAR_LOWERCASE_A = 97;
const CHAR_UPPERCASE_Z = 90;
const CHAR_LOWERCASE_Z = 122;
const CHAR_DOT = 46;
const CHAR_FORWARD_SLASH = 47;
const CHAR_BACKWARD_SLASH = 92;
const CHAR_COLON = 58;
const CHAR_QUESTION_MARK = 63;

const WINDOWS_RESERVED_NAMES = [
    "CON", "PRN", "AUX", "NUL",
    "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    "COM\u00b9", "COM\u00b2", "COM\u00b3",
    "LPT\u00b9", "LPT\u00b2", "LPT\u00b3",
];

function invalidArgType(name, expected, actual) {
    const error = new TypeError(
        "The \"" + name + "\" argument must be " + expected +
            ". Received type " + (actual === null ? "null" : typeof actual),
    );
    error.code = "ERR_INVALID_ARG_TYPE";
    return error;
}

function validateString(value, name) {
    if (typeof value !== "string") {
        throw invalidArgType(name, "of type string", value);
    }
}

function isPathSeparator(code) {
    return code === CHAR_FORWARD_SLASH || code === CHAR_BACKWARD_SLASH;
}

function isWindowsDeviceRoot(code) {
    return (code >= CHAR_UPPERCASE_A && code <= CHAR_UPPERCASE_Z) ||
        (code >= CHAR_LOWERCASE_A && code <= CHAR_LOWERCASE_Z);
}

function isWindowsReservedName(path, colonIndex) {
    const devicePart = path.slice(0, colonIndex).toUpperCase();
    return WINDOWS_RESERVED_NAMES.includes(devicePart);
}

// Resolves . and .. elements in a path with directory names.
function normalizeString(path, allowAboveRoot, separator) {
    let res = "";
    let lastSegmentLength = 0;
    let lastSlash = -1;
    let dots = 0;
    let code = 0;
    for (let index = 0; index <= path.length; index += 1) {
        if (index < path.length) code = path.charCodeAt(index);
        else if (isPathSeparator(code)) break;
        else code = CHAR_FORWARD_SLASH;
        if (isPathSeparator(code)) {
            if (lastSlash === index - 1 || dots === 1) {
                // Skip repeated separators and single dots.
            } else if (dots === 2) {
                if (
                    res.length < 2 ||
                    lastSegmentLength !== 2 ||
                    res.charCodeAt(res.length - 1) !== CHAR_DOT ||
                    res.charCodeAt(res.length - 2) !== CHAR_DOT
                ) {
                    if (res.length > 2) {
                        const lastSlashIndex = res.lastIndexOf(separator);
                        if (lastSlashIndex === -1) {
                            res = "";
                            lastSegmentLength = 0;
                        } else {
                            res = res.slice(0, lastSlashIndex);
                            lastSegmentLength =
                                res.length - 1 - res.lastIndexOf(separator);
                        }
                        lastSlash = index;
                        dots = 0;
                        continue;
                    } else if (res.length !== 0) {
                        res = "";
                        lastSegmentLength = 0;
                        lastSlash = index;
                        dots = 0;
                        continue;
                    }
                }
                if (allowAboveRoot) {
                    res += res.length > 0 ? separator + ".." : "..";
                    lastSegmentLength = 2;
                }
            } else {
                if (res.length > 0) {
                    res += separator + path.slice(lastSlash + 1, index);
                } else {
                    res = path.slice(lastSlash + 1, index);
                }
                lastSegmentLength = index - lastSlash - 1;
            }
            lastSlash = index;
            dots = 0;
        } else if (code === CHAR_DOT && dots !== -1) {
            dots += 1;
        } else {
            dots = -1;
        }
    }
    return res;
}

function formatExt(ext) {
    return ext ? (ext[0] === "." ? "" : ".") + ext : "";
}

function format(pathObject) {
    if (pathObject === null || typeof pathObject !== "object") {
        throw invalidArgType("pathObject", "an object", pathObject);
    }
    const dir = pathObject.dir || pathObject.root;
    const base = pathObject.base ||
        (pathObject.name || "") + formatExt(pathObject.ext);
    if (!dir) return base;
    return dir === pathObject.root ? dir + base : dir + "\\" + base;
}

function resolve(...args) {
    let resolvedDevice = "";
    let resolvedTail = "";
    let resolvedAbsolute = false;

    for (let index = args.length - 1; index >= -1; index -= 1) {
        let path;
        if (index >= 0) {
            path = args[index];
            validateString(path, "paths[" + index + "]");
            if (path.length === 0) continue;
        } else if (resolvedDevice.length === 0) {
            path = currentDirectory();
        } else {
            // Drive-specific cwd; nanojs exposes only the process cwd.
            path = currentDirectory();
            if (
                path.slice(0, 2).toLowerCase() !== resolvedDevice.toLowerCase() &&
                path.charCodeAt(2) === CHAR_BACKWARD_SLASH
            ) {
                path = resolvedDevice + "\\";
            }
        }

        const len = path.length;
        let rootEnd = 0;
        let device = "";
        let isAbsolute = false;
        const code = path.charCodeAt(0);

        if (len === 1) {
            if (isPathSeparator(code)) {
                rootEnd = 1;
                isAbsolute = true;
            }
        } else if (isPathSeparator(code)) {
            isAbsolute = true;
            if (isPathSeparator(path.charCodeAt(1))) {
                let cursor = 2;
                let last = cursor;
                while (cursor < len && !isPathSeparator(path.charCodeAt(cursor))) {
                    cursor += 1;
                }
                if (cursor < len && cursor !== last) {
                    const firstPart = path.slice(last, cursor);
                    last = cursor;
                    while (cursor < len && isPathSeparator(path.charCodeAt(cursor))) {
                        cursor += 1;
                    }
                    if (cursor < len && cursor !== last) {
                        last = cursor;
                        while (cursor < len && !isPathSeparator(path.charCodeAt(cursor))) {
                            cursor += 1;
                        }
                        if (cursor === len || cursor !== last) {
                            if (firstPart !== "." && firstPart !== "?") {
                                device = "\\\\" + firstPart + "\\" + path.slice(last, cursor);
                                rootEnd = cursor;
                            } else {
                                device = "\\\\" + firstPart;
                                rootEnd = 4;
                            }
                        }
                    }
                }
            } else {
                rootEnd = 1;
            }
        } else if (isWindowsDeviceRoot(code) && path.charCodeAt(1) === CHAR_COLON) {
            device = path.slice(0, 2);
            rootEnd = 2;
            if (len > 2 && isPathSeparator(path.charCodeAt(2))) {
                isAbsolute = true;
                rootEnd = 3;
            }
        }

        if (device.length > 0) {
            if (resolvedDevice.length > 0) {
                if (device.toLowerCase() !== resolvedDevice.toLowerCase()) continue;
            } else {
                resolvedDevice = device;
            }
        }

        if (resolvedAbsolute) {
            if (resolvedDevice.length > 0) break;
        } else {
            resolvedTail = path.slice(rootEnd) + "\\" + resolvedTail;
            resolvedAbsolute = isAbsolute;
            if (isAbsolute && resolvedDevice.length > 0) break;
        }
    }

    resolvedTail = normalizeString(resolvedTail, !resolvedAbsolute, "\\");
    return resolvedAbsolute
        ? resolvedDevice + "\\" + resolvedTail
        : (resolvedDevice + resolvedTail) || ".";
}

function normalize(path) {
    validateString(path, "path");
    const len = path.length;
    if (len === 0) return ".";
    let rootEnd = 0;
    let device;
    let isAbsolute = false;
    const code = path.charCodeAt(0);

    if (len === 1) {
        return code === CHAR_FORWARD_SLASH ? "\\" : path;
    }

    if (isPathSeparator(code)) {
        isAbsolute = true;
        if (isPathSeparator(path.charCodeAt(1))) {
            let cursor = 2;
            let last = cursor;
            while (cursor < len && !isPathSeparator(path.charCodeAt(cursor))) {
                cursor += 1;
            }
            if (cursor < len && cursor !== last) {
                const firstPart = path.slice(last, cursor);
                last = cursor;
                while (cursor < len && isPathSeparator(path.charCodeAt(cursor))) {
                    cursor += 1;
                }
                if (cursor < len && cursor !== last) {
                    last = cursor;
                    while (cursor < len && !isPathSeparator(path.charCodeAt(cursor))) {
                        cursor += 1;
                    }
                    if (cursor === len || cursor !== last) {
                        if (firstPart === "." || firstPart === "?") {
                            device = "\\\\" + firstPart;
                            rootEnd = 4;
                            const colonIndex = path.indexOf(":");
                            const possibleDevice = path.slice(4, colonIndex + 1);
                            if (isWindowsReservedName(possibleDevice, possibleDevice.length - 1)) {
                                device = "\\\\?\\" + possibleDevice;
                                rootEnd = 4 + possibleDevice.length;
                            }
                        } else if (cursor === len) {
                            return "\\\\" + firstPart + "\\" + path.slice(last) + "\\";
                        } else {
                            device = "\\\\" + firstPart + "\\" + path.slice(last, cursor);
                            rootEnd = cursor;
                        }
                    }
                }
            }
        } else {
            rootEnd = 1;
        }
    } else {
        const colonIndex = path.indexOf(":");
        if (colonIndex > 0) {
            if (isWindowsDeviceRoot(code) && colonIndex === 1) {
                device = path.slice(0, 2);
                rootEnd = 2;
                if (len > 2 && isPathSeparator(path.charCodeAt(2))) {
                    isAbsolute = true;
                    rootEnd = 3;
                }
            } else if (isWindowsReservedName(path, colonIndex)) {
                device = path.slice(0, colonIndex + 1);
                rootEnd = colonIndex + 1;
            }
        }
    }

    let tail = rootEnd < len
        ? normalizeString(path.slice(rootEnd), !isAbsolute, "\\")
        : "";
    if (tail.length === 0 && !isAbsolute) tail = ".";
    if (tail.length > 0 && isPathSeparator(path.charCodeAt(len - 1))) tail += "\\";
    if (!isAbsolute && device === undefined && path.includes(":")) {
        if (
            tail.length >= 2 &&
            isWindowsDeviceRoot(tail.charCodeAt(0)) &&
            tail.charCodeAt(1) === CHAR_COLON
        ) {
            return ".\\" + tail;
        }
        let colonIndex = path.indexOf(":");
        do {
            if (
                colonIndex === len - 1 ||
                isPathSeparator(path.charCodeAt(colonIndex + 1))
            ) {
                return ".\\" + tail;
            }
        } while ((colonIndex = path.indexOf(":", colonIndex + 1)) !== -1);
    }
    const finalColon = path.indexOf(":");
    if (isWindowsReservedName(path, finalColon)) {
        return ".\\" + (device === undefined ? "" : device) + tail;
    }
    if (device === undefined) {
        return isAbsolute ? "\\" + tail : tail;
    }
    return isAbsolute ? device + "\\" + tail : device + tail;
}

function isAbsolute(path) {
    validateString(path, "path");
    const len = path.length;
    if (len === 0) return false;
    const code = path.charCodeAt(0);
    return isPathSeparator(code) ||
        (len > 2 &&
            isWindowsDeviceRoot(code) &&
            path.charCodeAt(1) === CHAR_COLON &&
            isPathSeparator(path.charCodeAt(2)));
}

function join(...args) {
    if (args.length === 0) return ".";
    const parts = [];
    for (const arg of args) {
        validateString(arg, "path");
        if (arg.length > 0) parts.push(arg);
    }
    if (parts.length === 0) return ".";
    let joined = parts.join("\\");
    let needsReplace = true;
    let slashCount = 0;
    const firstPart = parts[0];
    if (isPathSeparator(firstPart.charCodeAt(0))) {
        slashCount += 1;
        if (firstPart.length > 1 && isPathSeparator(firstPart.charCodeAt(1))) {
            slashCount += 1;
            if (firstPart.length > 2) {
                if (isPathSeparator(firstPart.charCodeAt(2))) {
                    slashCount += 1;
                } else {
                    needsReplace = false;
                }
            }
        }
    }
    if (needsReplace) {
        while (
            slashCount < joined.length &&
            isPathSeparator(joined.charCodeAt(slashCount))
        ) {
            slashCount += 1;
        }
        if (slashCount >= 2) joined = "\\" + joined.slice(slashCount);
    }

    const partsForReservedCheck = [];
    let part = "";
    for (let index = 0; index < joined.length; index += 1) {
        if (joined[index] === "\\") {
            if (part) partsForReservedCheck.push(part);
            part = "";
            while (index + 1 < joined.length && joined[index + 1] === "\\") {
                index += 1;
            }
        } else {
            part += joined[index];
        }
    }
    if (part) partsForReservedCheck.push(part);
    if (partsForReservedCheck.some((value) => {
        const colonIndex = value.indexOf(":");
        return colonIndex !== -1 && isWindowsReservedName(value, colonIndex);
    })) {
        let result = "";
        for (const character of joined) {
            result += character === "/" ? "\\" : character;
        }
        return result;
    }
    return normalize(joined);
}

function relative(from, to) {
    validateString(from, "from");
    validateString(to, "to");
    if (from === to) return "";

    const fromOrig = resolve(from);
    const toOrig = resolve(to);
    if (fromOrig === toOrig) return "";

    from = fromOrig.toLowerCase();
    to = toOrig.toLowerCase();
    if (from === to) return "";

    if (fromOrig.length !== from.length || toOrig.length !== to.length) {
        const fromSplit = fromOrig.split("\\");
        const toSplit = toOrig.split("\\");
        if (fromSplit[fromSplit.length - 1] === "") fromSplit.pop();
        if (toSplit[toSplit.length - 1] === "") toSplit.pop();
        const fromLen = fromSplit.length;
        const toLen = toSplit.length;
        const length = Math.min(fromLen, toLen);
        let index = 0;
        for (; index < length; index += 1) {
            if (fromSplit[index].toLowerCase() !== toSplit[index].toLowerCase()) break;
        }
        if (index === 0) return toOrig;
        if (index === length) {
            if (toLen > length) return toSplit.slice(index).join("\\");
            if (fromLen > length) {
                return "..\\".repeat(fromLen - 1 - index) + "..";
            }
            return "";
        }
        return "..\\".repeat(fromLen - index) + toSplit.slice(index).join("\\");
    }

    let fromStart = 0;
    while (fromStart < from.length && from.charCodeAt(fromStart) === CHAR_BACKWARD_SLASH) {
        fromStart += 1;
    }
    let fromEnd = from.length;
    while (fromEnd - 1 > fromStart && from.charCodeAt(fromEnd - 1) === CHAR_BACKWARD_SLASH) {
        fromEnd -= 1;
    }
    const fromLen = fromEnd - fromStart;

    let toStart = 0;
    while (toStart < to.length && to.charCodeAt(toStart) === CHAR_BACKWARD_SLASH) {
        toStart += 1;
    }
    let toEnd = to.length;
    while (toEnd - 1 > toStart && to.charCodeAt(toEnd - 1) === CHAR_BACKWARD_SLASH) {
        toEnd -= 1;
    }
    const toLen = toEnd - toStart;

    const length = Math.min(fromLen, toLen);
    let lastCommonSep = -1;
    let index = 0;
    for (; index < length; index += 1) {
        const fromCode = from.charCodeAt(fromStart + index);
        if (fromCode !== to.charCodeAt(toStart + index)) break;
        if (fromCode === CHAR_BACKWARD_SLASH) lastCommonSep = index;
    }
    if (index !== length) {
        if (lastCommonSep === -1) return toOrig;
    } else {
        if (toLen > length) {
            if (to.charCodeAt(toStart + index) === CHAR_BACKWARD_SLASH) {
                return toOrig.slice(toStart + index + 1);
            }
            if (index === 2) return toOrig.slice(toStart + index);
        }
        if (fromLen > length) {
            if (from.charCodeAt(fromStart + index) === CHAR_BACKWARD_SLASH) {
                lastCommonSep = index;
            } else if (index === 2) {
                lastCommonSep = 3;
            }
        }
        if (lastCommonSep === -1) lastCommonSep = 0;
    }

    let out = "";
    for (index = fromStart + lastCommonSep + 1; index <= fromEnd; index += 1) {
        if (
            index === fromEnd ||
            from.charCodeAt(index) === CHAR_BACKWARD_SLASH
        ) {
            out += out.length === 0 ? ".." : "\\..";
        }
    }
    toStart += lastCommonSep;
    if (out.length > 0) return out + toOrig.slice(toStart, toEnd);
    if (toOrig.charCodeAt(toStart) === CHAR_BACKWARD_SLASH) toStart += 1;
    return toOrig.slice(toStart, toEnd);
}

function toNamespacedPath(path) {
    if (typeof path !== "string" || path.length === 0) return path;
    const resolvedPath = resolve(path);
    if (resolvedPath.length <= 2) return path;
    if (resolvedPath.charCodeAt(0) === CHAR_BACKWARD_SLASH) {
        if (resolvedPath.charCodeAt(1) === CHAR_BACKWARD_SLASH) {
            const code = resolvedPath.charCodeAt(2);
            if (code !== CHAR_QUESTION_MARK && code !== CHAR_DOT) {
                return "\\\\?\\UNC\\" + resolvedPath.slice(2);
            }
        }
    } else if (
        isWindowsDeviceRoot(resolvedPath.charCodeAt(0)) &&
        resolvedPath.charCodeAt(1) === CHAR_COLON &&
        resolvedPath.charCodeAt(2) === CHAR_BACKWARD_SLASH
    ) {
        return "\\\\?\\" + resolvedPath;
    }
    return resolvedPath;
}

function dirname(path) {
    validateString(path, "path");
    const len = path.length;
    if (len === 0) return ".";
    let rootEnd = -1;
    let offset = 0;
    const code = path.charCodeAt(0);

    if (len === 1) return isPathSeparator(code) ? path : ".";

    if (isPathSeparator(code)) {
        rootEnd = offset = 1;
        if (isPathSeparator(path.charCodeAt(1))) {
            let cursor = 2;
            let last = cursor;
            while (cursor < len && !isPathSeparator(path.charCodeAt(cursor))) {
                cursor += 1;
            }
            if (cursor < len && cursor !== last) {
                last = cursor;
                while (cursor < len && isPathSeparator(path.charCodeAt(cursor))) {
                    cursor += 1;
                }
                if (cursor < len && cursor !== last) {
                    last = cursor;
                    while (cursor < len && !isPathSeparator(path.charCodeAt(cursor))) {
                        cursor += 1;
                    }
                    if (cursor === len) return path;
                    if (cursor !== last) rootEnd = offset = cursor + 1;
                }
            }
        }
    } else if (isWindowsDeviceRoot(code) && path.charCodeAt(1) === CHAR_COLON) {
        rootEnd = len > 2 && isPathSeparator(path.charCodeAt(2)) ? 3 : 2;
        offset = rootEnd;
    }

    let end = -1;
    let matchedSlash = true;
    for (let index = len - 1; index >= offset; index -= 1) {
        if (isPathSeparator(path.charCodeAt(index))) {
            if (!matchedSlash) {
                end = index;
                break;
            }
        } else {
            matchedSlash = false;
        }
    }
    if (end === -1) {
        if (rootEnd === -1) return ".";
        end = rootEnd;
    }
    return path.slice(0, end);
}

function basename(path, suffix) {
    if (suffix !== undefined) validateString(suffix, "suffix");
    validateString(path, "path");
    let start = 0;
    let end = -1;
    let matchedSlash = true;

    if (
        path.length >= 2 &&
        isWindowsDeviceRoot(path.charCodeAt(0)) &&
        path.charCodeAt(1) === CHAR_COLON
    ) {
        start = 2;
    }

    if (suffix !== undefined && suffix.length > 0 && suffix.length <= path.length) {
        if (suffix === path) return "";
        let extIndex = suffix.length - 1;
        let firstNonSlashEnd = -1;
        for (let index = path.length - 1; index >= start; index -= 1) {
            const code = path.charCodeAt(index);
            if (isPathSeparator(code)) {
                if (!matchedSlash) {
                    start = index + 1;
                    break;
                }
            } else {
                if (firstNonSlashEnd === -1) {
                    matchedSlash = false;
                    firstNonSlashEnd = index + 1;
                }
                if (extIndex >= 0) {
                    if (code === suffix.charCodeAt(extIndex)) {
                        if (--extIndex === -1) end = index;
                    } else {
                        extIndex = -1;
                        end = firstNonSlashEnd;
                    }
                }
            }
        }
        if (start === end) end = firstNonSlashEnd;
        else if (end === -1) end = path.length;
        return path.slice(start, end);
    }
    for (let index = path.length - 1; index >= start; index -= 1) {
        if (isPathSeparator(path.charCodeAt(index))) {
            if (!matchedSlash) {
                start = index + 1;
                break;
            }
        } else if (end === -1) {
            matchedSlash = false;
            end = index + 1;
        }
    }
    return end === -1 ? "" : path.slice(start, end);
}

function extname(path) {
    validateString(path, "path");
    let start = 0;
    let startDot = -1;
    let startPart = 0;
    let end = -1;
    let matchedSlash = true;
    let preDotState = 0;

    if (
        path.length >= 2 &&
        path.charCodeAt(1) === CHAR_COLON &&
        isWindowsDeviceRoot(path.charCodeAt(0))
    ) {
        start = startPart = 2;
    }

    for (let index = path.length - 1; index >= start; index -= 1) {
        const code = path.charCodeAt(index);
        if (isPathSeparator(code)) {
            if (!matchedSlash) {
                startPart = index + 1;
                break;
            }
            continue;
        }
        if (end === -1) {
            matchedSlash = false;
            end = index + 1;
        }
        if (code === CHAR_DOT) {
            if (startDot === -1) startDot = index;
            else if (preDotState !== 1) preDotState = 1;
        } else if (startDot !== -1) {
            preDotState = -1;
        }
    }
    if (
        startDot === -1 ||
        end === -1 ||
        preDotState === 0 ||
        (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1)
    ) {
        return "";
    }
    return path.slice(startDot, end);
}

function parse(path) {
    validateString(path, "path");
    const ret = { root: "", dir: "", base: "", ext: "", name: "" };
    if (path.length === 0) return ret;

    const len = path.length;
    let rootEnd = 0;
    let code = path.charCodeAt(0);

    if (len === 1) {
        if (isPathSeparator(code)) {
            ret.root = ret.dir = path;
            return ret;
        }
        ret.base = ret.name = path;
        return ret;
    }
    if (isPathSeparator(code)) {
        rootEnd = 1;
        if (isPathSeparator(path.charCodeAt(1))) {
            let cursor = 2;
            let last = cursor;
            while (cursor < len && !isPathSeparator(path.charCodeAt(cursor))) {
                cursor += 1;
            }
            if (cursor < len && cursor !== last) {
                last = cursor;
                while (cursor < len && isPathSeparator(path.charCodeAt(cursor))) {
                    cursor += 1;
                }
                if (cursor < len && cursor !== last) {
                    last = cursor;
                    while (cursor < len && !isPathSeparator(path.charCodeAt(cursor))) {
                        cursor += 1;
                    }
                    if (cursor === len) rootEnd = cursor;
                    else if (cursor !== last) rootEnd = cursor + 1;
                }
            }
        }
    } else if (isWindowsDeviceRoot(code) && path.charCodeAt(1) === CHAR_COLON) {
        if (len <= 2) {
            ret.root = ret.dir = path;
            return ret;
        }
        rootEnd = 2;
        if (isPathSeparator(path.charCodeAt(2))) {
            if (len === 3) {
                ret.root = ret.dir = path;
                return ret;
            }
            rootEnd = 3;
        }
    }
    if (rootEnd > 0) ret.root = path.slice(0, rootEnd);

    let startDot = -1;
    let startPart = rootEnd;
    let end = -1;
    let matchedSlash = true;
    let index = path.length - 1;
    let preDotState = 0;

    for (; index >= rootEnd; index -= 1) {
        code = path.charCodeAt(index);
        if (isPathSeparator(code)) {
            if (!matchedSlash) {
                startPart = index + 1;
                break;
            }
            continue;
        }
        if (end === -1) {
            matchedSlash = false;
            end = index + 1;
        }
        if (code === CHAR_DOT) {
            if (startDot === -1) startDot = index;
            else if (preDotState !== 1) preDotState = 1;
        } else if (startDot !== -1) {
            preDotState = -1;
        }
    }

    if (end !== -1) {
        if (
            startDot === -1 ||
            preDotState === 0 ||
            (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1)
        ) {
            ret.base = ret.name = path.slice(startPart, end);
        } else {
            ret.name = path.slice(startPart, startDot);
            ret.base = path.slice(startPart, end);
            ret.ext = path.slice(startDot, end);
        }
    }

    if (startPart > 0 && startPart !== rootEnd) {
        ret.dir = path.slice(0, startPart - 1);
    } else {
        ret.dir = ret.root;
    }
    return ret;
}

function currentDirectory() {
    const njs = globalThis.njs;
    if (njs && njs.process && typeof njs.process.cwd === "function") {
        try {
            return njs.process.cwd();
        } catch (_) {
            return "/";
        }
    }
    return "/";
}

const win32 = {
    resolve,
    normalize,
    isAbsolute,
    join,
    relative,
    toNamespacedPath,
    dirname,
    basename,
    extname,
    format,
    parse,
    matchesGlob(path, pattern) {
        return globalThis.__njs_path_matches_glob(path, pattern, true);
    },
    sep: "\\",
    delimiter: ";",
    win32: null,
    posix: null,
};
win32.win32 = win32;
win32.posix = posix;
win32._makeLong = win32.toNamespacedPath;
posix.win32 = win32;
if (posix.posix === undefined) posix.posix = posix;
if (posix._makeLong === undefined) posix._makeLong = posix.toNamespacedPath;

globalThis.__njs_register_builtin("node:path/win32", win32);
})();
