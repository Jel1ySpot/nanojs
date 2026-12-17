import * as fs from "./sync.js";
import { process } from "../process.js";
import { matchesGlobPath, path } from "../../core.js";
import { toPath, Dirent, platformError } from "./common.js";
function expandBraces(pattern) {
    const open = pattern.indexOf("{");
    if (open < 0) return [pattern];
    let depth = 0;
    let close = -1;
    const alternatives = [];
    let start = open + 1;
    for (let index = open; index < pattern.length; index += 1) {
        const ch = pattern[index];
        if (ch === "{") {
            depth += 1;
        } else if (ch === "}") {
            depth -= 1;
            if (depth === 0) {
                alternatives.push(pattern.slice(start, index));
                close = index;
                break;
            }
        } else if (ch === "," && depth === 1) {
            alternatives.push(pattern.slice(start, index));
            start = index + 1;
        }
    }
    if (close < 0 || alternatives.length < 2) return [pattern];
    const prefix = pattern.slice(0, open);
    const suffix = pattern.slice(close + 1);
    const expanded = [];
    for (const alternative of alternatives) {
        for (const value of expandBraces(prefix + alternative + suffix)) {
            expanded.push(value);
        }
    }
    return expanded;
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const segmentCache = new Map();

function globSegmentRegExp(segment) {
    let compiled = segmentCache.get(segment);
    if (compiled !== undefined) return compiled;
    let source = "^";
    for (let index = 0; index < segment.length; index += 1) {
        const ch = segment[index];
        if (ch === "*") {
            source += "[^/]*";
        } else if (ch === "?") {
            source += "[^/]";
        } else if (ch === "[") {
            const end = segment.indexOf("]", index + 1);
            if (end < 0) {
                source += "\\[";
            } else {
                let body = segment.slice(index + 1, end);
                if (body[0] === "!") body = "^" + body.slice(1);
                source += "[" + body + "]";
                index = end;
            }
        } else {
            source += escapeRegExp(ch);
        }
    }
    compiled = new RegExp(source + "$");
    segmentCache.set(segment, compiled);
    return compiled;
}

function globSegmentMatches(name, segment) {
    if (name[0] === "." && segment[0] !== ".") return false;
    return globSegmentRegExp(segment).test(name);
}

function normalizeGlobOptions(options) {
    options = options && typeof options === "object" ? options : {};
    return {
        cwd: options.cwd === undefined ? process.cwd() : toPath(options.cwd),
        withFileTypes: Boolean(options.withFileTypes),
        exclude: options.exclude,
    };
}

function makeGlobDirent(parentPath, name, kind) {
    return new Dirent(parentPath, { name, kind });
}
export function globCollect(pattern, options) {
    const settings = normalizeGlobOptions(options);
    const results = [];
    const excludes = [];
    if (Array.isArray(settings.exclude)) {
        for (const value of settings.exclude) excludes.push(String(value));
    }
    const excludeFunction = typeof settings.exclude === "function" ? settings.exclude : null;

    function excluded(relativePath, dirent) {
        if (relativePath !== "" && relativePath !== ".") {
            if (excludeFunction && excludeFunction(relativePath, dirent)) return true;
            for (const excludePattern of excludes) {
                if (matchesGlobPath(relativePath, excludePattern, false)) {
                    return true;
                }
            }
        }
        return false;
    }

    function emit(relativePath, absolutePath, dirent, absoluteMode) {
        if (excluded(relativePath, dirent)) return;
        if (settings.withFileTypes) {
            const slash = absolutePath.lastIndexOf("/");
            const parent = slash <= 0 ? "/" : absolutePath.slice(0, slash);
            const name = slash < 0 ? absolutePath : absolutePath.slice(slash + 1);
            const kind =
                dirent && typeof dirent.isDirectory === "function"
                    ? direntKind(dirent)
                    : direntKind(statAsDirent(parent, name, absolutePath));
            results.push(makeGlobDirent(parent, name, kind));
        } else {
            results.push(
                absoluteMode
                    ? path.normalize(absolutePath)
                    : relativePath === ""
                      ? "."
                      : relativePath
            );
        }
    }

    function direntKind(dirent) {
        if (!dirent || typeof dirent.isDirectory !== "function") return "other";
        if (dirent.isDirectory()) return "dir";
        if (dirent.isFile()) return "file";
        if (dirent.isSymbolicLink()) return "symlink";
        return "other";
    }

    function readEntries(absolutePath) {
        try {
            return fs.readdirSync(absolutePath, { withFileTypes: true });
        } catch (_) {
            return [];
        }
    }

    function joinRelative(base, name) {
        return base === "" ? name : base + "/" + name;
    }

    function joinAbsolute(base, name) {
        return base.endsWith("/") ? base + name : base + "/" + name;
    }

    for (const expanded of expandBraces(pattern.replace(/\\/g, "/"))) {
        const absolute = path.isAbsolute(expanded);
        const root = absolute ? path.parse(expanded).root : "";
        let normalized = expanded.slice(root.length);
        while (normalized.startsWith("./")) normalized = normalized.slice(2);
        normalized = normalized.replace(/\/+/g, "/").replace(/\/+$/, "");
        if (normalized === "") normalized = ".";
        if (normalized.startsWith("../")) {
            throw platformError(
                "ERR_INVALID_ARG_VALUE",
                "glob patterns must not contain '..' segments",
                "glob",
                pattern
            );
        }
        const segments = normalized.split("/").filter((part) => part !== "" && part !== ".");
        const startAbsolute = (absolute ? root : settings.cwd).replace(/\\/g, "/");

        function walk(segmentIndex, relativePath, absolutePath) {
            if (segmentIndex >= segments.length) {
                const parent = absPathDirname(absolutePath);
                const name = absolutePath.slice(absolutePath.lastIndexOf("/") + 1);
                emit(
                    relativePath,
                    absolutePath,
                    statAsDirent(parent, name, absolutePath),
                    absolute
                );
                return;
            }
            const segment = segments[segmentIndex];
            if (segment === "**") {
                if (segmentIndex === segments.length - 1) {
                    emit(relativePath, absolutePath, null, absolute);
                    for (const entry of readEntries(absolutePath)) {
                        if (entry.name[0] === ".") continue;
                        const childRelative = joinRelative(relativePath, entry.name);
                        if (excluded(childRelative, entry)) continue;
                        const childAbsolute = joinAbsolute(absolutePath, entry.name);
                        emit(childRelative, childAbsolute, entry, absolute);
                        if (entry.isDirectory()) {
                            walk(segmentIndex, childRelative, childAbsolute);
                        }
                    }
                    return;
                }
                walk(segmentIndex + 1, relativePath, absolutePath);
                for (const entry of readEntries(absolutePath)) {
                    if (!entry.isDirectory()) continue;
                    if (entry.name[0] === ".") continue;
                    const childRelative = joinRelative(relativePath, entry.name);
                    if (excluded(childRelative, entry)) continue;
                    const childAbsolute = joinAbsolute(absolutePath, entry.name);
                    walk(segmentIndex, childRelative, childAbsolute);
                }
                return;
            }
            for (const entry of readEntries(absolutePath)) {
                if (!globSegmentMatches(entry.name, segment)) continue;
                const childRelative = joinRelative(relativePath, entry.name);
                if (excluded(childRelative, entry)) continue;
                const childAbsolute = joinAbsolute(absolutePath, entry.name);
                if (segmentIndex === segments.length - 1) {
                    emit(childRelative, childAbsolute, entry, absolute);
                } else if (entry.isDirectory()) {
                    walk(segmentIndex + 1, childRelative, childAbsolute);
                }
            }
        }

        walk(0, "", startAbsolute === "/" ? "/" : startAbsolute);
    }
    return results;
}

function absPathDirname(path) {
    const index = path.lastIndexOf("/");
    if (index <= 0) return "/";
    return path.slice(0, index);
}

function statAsDirent(parentPath, name, absolutePath) {
    try {
        return fs.lstatSync(absolutePath);
    } catch (_) {
        return makeGlobDirent(parentPath, name, "other");
    }
}

export function globSync(pattern, options) {
    if (typeof pattern !== "string") {
        throw new TypeError("The pattern argument must be a string");
    }
    return globCollect(pattern, options);
}

export function glob(pattern, options, callback) {
    if (typeof options === "function") {
        callback = options;
        options = {};
    }
    if (typeof callback !== "function") {
        throw new TypeError(
            'The "cb" argument must be of type function. Received ' + typeof callback
        );
    }
    let matches;
    try {
        matches = globCollect(pattern, options);
    } catch (error) {
        process.nextTick(() => callback(error));
        return;
    }
    process.nextTick(() => callback(null, matches));
}
