import * as fs from "./sync.js";
import { process } from "../process.js";
import {
    matchesGlobPath,
    path,
    expandGlobBraces,
    globSegmentMatches,
    hostGlobNocase,
} from "../../core.js";
import { toPath, Dirent } from "./common.js";

const windows = path.sep === "\\";
const nocase = hostGlobNocase();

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
    const emitted = new Set();
    const excludes = [];
    if (Array.isArray(settings.exclude)) {
        for (const value of settings.exclude) excludes.push(String(value));
    }
    const excludeFunction = typeof settings.exclude === "function" ? settings.exclude : null;

    function excluded(relativePath, dirent) {
        if (relativePath !== "" && relativePath !== ".") {
            if (excludeFunction && excludeFunction(relativePath, dirent)) return true;
            for (const excludePattern of excludes) {
                if (matchesGlobPath(relativePath, excludePattern, windows)) {
                    return true;
                }
            }
        }
        return false;
    }

    function emit(relativePath, absolutePath, dirent, absoluteMode) {
        const key = absoluteMode ? path.normalize(absolutePath) : relativePath || ".";
        if (emitted.has(key)) return;
        emitted.add(key);
        if (settings.withFileTypes) {
            const parent = path.dirname(absolutePath);
            const name = path.basename(absolutePath);
            results.push(makeGlobDirent(parent, name, direntKind(dirent)));
        } else results.push(key);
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
        } catch (error) {
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
            throw error;
        }
    }

    for (const expanded of expandGlobBraces(pattern.replace(/\\/g, "/"))) {
        const absolute = path.isAbsolute(expanded);
        const root = absolute ? path.parse(expanded).root : "";
        let normalized = expanded.slice(root.length);
        while (normalized.startsWith("./")) normalized = normalized.slice(2);
        normalized = normalized.replace(/\/+/g, "/").replace(/\/+$/, "");
        if (normalized === "") normalized = ".";
        const segments = normalized.split("/").filter((part) => part !== "" && part !== ".");
        const startAbsolute = path.resolve(absolute ? root : settings.cwd);
        const directoriesOnly = expanded.endsWith("/");
        const visited = segments.map(() => new Set());

        function walk(index, relativePath, absolutePath, dirent) {
            if (index === segments.length) {
                if (!directoriesOnly || dirent.isDirectory())
                    emit(relativePath, absolutePath, dirent, absolute);
                return;
            }
            if (!dirent.isDirectory() || visited[index].has(absolutePath)) return;
            visited[index].add(absolutePath);
            const segment = segments[index];
            if (segment === "..") {
                const parent = path.dirname(absolutePath);
                const relative = path.join(relativePath, "..");
                const entry = fs.statSync(parent);
                if (!excluded(relative, entry)) walk(index + 1, relative, parent, entry);
                return;
            }
            const recursive = segment === "**";
            if (recursive) walk(index + 1, relativePath, absolutePath, dirent);
            for (const entry of readEntries(absolutePath)) {
                if (
                    recursive
                        ? entry.name.startsWith(".")
                        : !globSegmentMatches(entry.name, segment, nocase, false)
                )
                    continue;
                const relative = path.join(relativePath, entry.name);
                if (excluded(relative, entry)) continue;
                const child = path.join(absolutePath, entry.name);
                if (recursive && entry.isDirectory()) walk(index, relative, child, entry);
                else if (!recursive || index === segments.length - 1)
                    walk(index + 1, relative, child, entry);
            }
        }

        const rootEntry = fs.statSync(startAbsolute, { throwIfNoEntry: false });
        if (rootEntry?.isDirectory()) walk(0, "", startAbsolute, rootEntry);
    }
    return results;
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
