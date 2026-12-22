import cjsHooks from "njs:native/commonjs";
import std from "njs:native/std";
// ---------------------------------------------------------------------------
// POSIX path helpers shared by the CJS loader and node:path.
// ---------------------------------------------------------------------------

function normalizeParts(path) {
    const absolute = path.startsWith("/");
    const parts = [];
    const segments = path.split("/");
    for (let index = 0; index < segments.length; index++) {
        const part = segments[index];
        if (!part || part === ".") continue;
        if (part === "..") {
            if (parts.length > 0 && parts[parts.length - 1] !== "..") {
                parts.pop();
            } else if (!absolute) {
                parts.push("..");
            }
        } else {
            parts.push(part);
        }
    }
    if (absolute) return "/" + parts.join("/");
    return parts.length ? parts.join("/") : ".";
}

function currentDirectory() {
    const cwd = globalThis.process?.cwd?.() ?? std.process.cwd();
    if (std?.os.platform() !== "windows") return cwd;
    const normalized = cwd.replace(/\\/g, "/");
    return normalized.slice(normalized.indexOf("/"));
}

function isAbsolute(path) {
    cjsHooks.validateString?.(path, "path");
    return path.startsWith("/");
}

function normalizePath(path) {
    cjsHooks.validateString?.(path, "path");
    const result = normalizeParts(path);
    return result !== "/" && path.endsWith("/") ? result + "/" : result;
}

function joinPath(...parts) {
    for (let i = 0; i < parts.length; i++) cjsHooks.validateString?.(parts[i], "path");
    return normalizePath(parts.filter(Boolean).join("/"));
}

function resolvePath(...parts) {
    let resolved = "";
    for (let i = parts.length - 1; i >= -1; i--) {
        const part = i >= 0 ? parts[i] : currentDirectory();
        cjsHooks.validateString?.(part, "paths[" + i + "]");
        if (!part) continue;
        resolved = part + "/" + resolved;
        if (part.startsWith("/")) break;
    }
    return normalizeParts(resolved);
}

function dirnamePath(path) {
    cjsHooks.validateString?.(path, "path");
    const slash = path.replace(/\/+$/, "").lastIndexOf("/");
    if (slash <= 0) return path.startsWith("/") ? "/" : ".";
    if (slash === 1 && path.startsWith("/")) return "//";
    return path.slice(0, slash);
}

function basenamePath(path, ext) {
    if (ext !== undefined) cjsHooks.validateString?.(ext, "suffix");
    cjsHooks.validateString?.(path, "path");
    if (path === ext) return "";
    const stripped = path.replace(/\/+$/, "");
    const base = stripped.slice(stripped.lastIndexOf("/") + 1);
    return ext && base !== ext && base.endsWith(ext) ? base.slice(0, -ext.length) : base;
}

function extnamePath(path) {
    const base = basenamePath(path);
    const dot = base.lastIndexOf(".");
    return dot <= 0 || base === ".." ? "" : base.slice(dot);
}

function parsePath(path) {
    const root = isAbsolute(path) ? "/" : "";
    const stripped = path.replace(/\/+$/, "");
    const slash = stripped.lastIndexOf("/");
    const dir = slash > 0 ? stripped.slice(0, slash) : root;
    const base = stripped.slice(slash + 1);
    const ext = slash === 0 && base === ".." ? "." : extnamePath(base);
    return { root, dir, base, ext, name: base.slice(0, base.length - ext.length) };
}

function formatPath(object) {
    cjsHooks.validateObject?.(object, "pathObject");
    const dir = object.dir || object.root;
    const ext = object.ext || "";
    const base = object.base || (object.name || "") + (ext && ext[0] !== "." ? "." : "") + ext;
    if (!dir) return base;
    return dir === object.root ? dir + base : dir + "/" + base;
}

// Glob matching used by `path.matchesGlob()`.  Node delegates to minimatch
// with `windowsPathsNoEscape`, so pattern backslashes are always separators,
// `*` never matches a leading dot, and double-star is special only when it is
// a complete path segment.  The implementation below keeps that surface while
// staying self-contained.
const GLOB_POSIX_CLASSES = Object.freeze({
    alnum: "A-Za-z0-9",
    alpha: "A-Za-z",
    ascii: "\\x00-\\x7f",
    blank: " \\t",
    cntrl: "\\x00-\\x1f\\x7f",
    digit: "0-9",
    graph: "\\x21-\\x7e",
    lower: "a-z",
    print: "\\x20-\\x7e",
    punct: "\\x21-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7e",
    space: "\\s",
    upper: "A-Z",
    word: "A-Za-z0-9_",
    xdigit: "A-Fa-f0-9",
});

function globTypeError(name, value) {
    const type = value === null ? "null" : typeof value;
    const suffix = type === "number" || type === "boolean" ? " (" + String(value) + ")" : "";
    const error = new TypeError(
        'The "' + name + '" argument must be of type string. Received type ' + type + suffix
    );
    error.code = "ERR_INVALID_ARG_TYPE";
    return error;
}

function validateGlobString(value, name) {
    if (typeof value !== "string") throw globTypeError(name, value);
}

function escapeGlobLiteral(character) {
    if ("\\^$.*+?()[]{}|".includes(character)) return "\\" + character;
    return character;
}

function findGlobClosingBrace(text, start) {
    let depth = 0;
    for (let index = start; index < text.length; index += 1) {
        if (text[index] === "{") depth += 1;
        else if (text[index] === "}") {
            depth -= 1;
            if (depth === 0) return index;
        }
    }
    return -1;
}

function findGlobClosingParen(text, start) {
    let depth = 1;
    let bracket = false;
    for (let index = start; index < text.length; index += 1) {
        const character = text[index];
        if (bracket) {
            if (character === "]") bracket = false;
            continue;
        }
        if (character === "[") {
            bracket = true;
        } else if (character === "(") {
            depth += 1;
        } else if (character === ")") {
            depth -= 1;
            if (depth === 0) return index;
        }
    }
    return -1;
}

function splitGlobAlternatives(text) {
    const parts = [];
    let depth = 0;
    let bracket = false;
    let start = 0;
    for (let index = 0; index < text.length; index += 1) {
        const character = text[index];
        if (bracket) {
            if (character === "]") bracket = false;
            continue;
        }
        if (character === "[") {
            bracket = true;
        } else if (character === "(") {
            depth += 1;
        } else if (character === ")") {
            depth = Math.max(0, depth - 1);
        } else if (character === "|" && depth === 0) {
            parts.push(text.slice(start, index));
            start = index + 1;
        }
    }
    parts.push(text.slice(start));
    return parts;
}

function splitGlobBraceBody(text) {
    const parts = [];
    let depth = 0;
    let bracket = false;
    let start = 0;
    for (let index = 0; index < text.length; index += 1) {
        const character = text[index];
        if (bracket) {
            if (character === "]") bracket = false;
            continue;
        }
        if (character === "[") {
            bracket = true;
        } else if (character === "{") {
            depth += 1;
        } else if (character === "}") {
            depth = Math.max(0, depth - 1);
        } else if (character === "," && depth === 0) {
            parts.push(text.slice(start, index));
            start = index + 1;
        }
    }
    parts.push(text.slice(start));
    return parts;
}

function globBraceSequence(body) {
    let match = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(body);
    if (match) {
        const start = Number(match[1]);
        const end = Number(match[2]);
        let step = match[3] === undefined ? 1 : Math.abs(Number(match[3])) || 1;
        if (end < start) step = -step;
        const width = Math.max(match[1].replace("-", "").length, match[2].replace("-", "").length);
        const padded = /^-?0\d/.test(match[1]) || /^-?0\d/.test(match[2]);
        const values = [];
        for (let value = start; step > 0 ? value <= end : value >= end; value += step) {
            if (values.length >= 1024) break;
            let text = String(Math.abs(value));
            if (padded) text = text.padStart(width, "0");
            values.push((value < 0 ? "-" : "") + text);
        }
        return values;
    }
    match = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/.exec(body);
    if (match) {
        const start = match[1].charCodeAt(0);
        const end = match[2].charCodeAt(0);
        let step = match[3] === undefined ? 1 : Math.abs(Number(match[3])) || 1;
        if (end < start) step = -step;
        const values = [];
        for (let code = start; step > 0 ? code <= end : code >= end; code += step) {
            values.push(String.fromCharCode(code));
        }
        return values;
    }
    return null;
}

function expandGlobBraces(pattern) {
    const results = [];
    function expand(text, depth) {
        if (depth > 32 || results.length > 1024) {
            results.push(text);
            return;
        }
        let search = 0;
        while (true) {
            const open = text.indexOf("{", search);
            if (open === -1) break;
            const close = findGlobClosingBrace(text, open);
            if (close === -1) break;
            const body = text.slice(open + 1, close);
            const parts = splitGlobBraceBody(body);
            if (parts.length > 1) {
                for (const part of parts) {
                    expand(text.slice(0, open) + part + text.slice(close + 1), depth + 1);
                }
                return;
            }
            const sequence = globBraceSequence(body);
            if (sequence) {
                for (const value of sequence) {
                    expand(text.slice(0, open) + value + text.slice(close + 1), depth + 1);
                }
                return;
            }
            search = close + 1;
        }
        results.push(text);
    }
    expand(pattern, 0);
    return results;
}

function compileGlobClass(text, start) {
    let index = start + 1;
    let first = true;
    let end = -1;
    while (index < text.length) {
        const character = text[index];
        if (character === "[" && text[index + 1] === ":") {
            const close = text.indexOf(":]", index + 2);
            if (close !== -1) {
                index = close + 2;
                first = false;
                continue;
            }
        }
        if (character === "]" && !first) {
            end = index;
            break;
        }
        first = false;
        index += 1;
    }
    if (end === -1) return { source: "\\[", end: start, single: null };
    const raw = text.slice(start + 1, end);
    if (raw.length === 1 && raw !== "\\") {
        return { source: escapeGlobLiteral(raw), end, single: raw };
    }
    let negated = false;
    let body = raw;
    if (body.charAt(0) === "!" || body.charAt(0) === "^") {
        negated = true;
        body = body.slice(1);
    }
    if (body === "") return { source: "\\[", end: start, single: null };
    let source = "";
    for (let cursor = 0; cursor < body.length; cursor += 1) {
        const character = body[cursor];
        if (character === "[" && body[cursor + 1] === ":") {
            const close = body.indexOf(":]", cursor + 2);
            if (close !== -1) {
                const name = body.slice(cursor + 2, close);
                const mapped = GLOB_POSIX_CLASSES[name];
                if (mapped !== undefined) {
                    source += mapped;
                    cursor = close + 1;
                    continue;
                }
            }
        }
        if (character === "\\") {
            source += "\\\\";
        } else if (character === "]") {
            source += "\\]";
        } else if (character === "^") {
            source += "\\^";
        } else {
            source += character;
        }
    }
    return { source: "[" + (negated ? "^" : "") + source + "]", end, single: null };
}

function globExtglobAt(text, index) {
    const kind = text[index];
    if (!"*?+@!".includes(kind) || text[index + 1] !== "(") return null;
    const end = findGlobClosingParen(text, index + 2);
    if (end === -1) return null;
    return { kind, body: text.slice(index + 2, end), end };
}

function compileGlobRange(text, start) {
    let output = "";
    let index = start;
    while (index < text.length) {
        const character = text[index];
        const extglob = globExtglobAt(text, index);
        if (extglob) {
            const inner =
                "(?:" +
                splitGlobAlternatives(extglob.body)
                    .map((part) => compileGlobRange(part, 0))
                    .join("|") +
                ")";
            if (extglob.kind === "!") {
                const rest = compileGlobRange(text, extglob.end + 1);
                const guard = index === 0 ? "(?!\\.)" : "";
                output += "(?!(?:" + inner + "(?:" + rest + ")$))" + guard + "[^/]*?" + rest;
                return output;
            }
            const quantifier =
                extglob.kind === "@"
                    ? ""
                    : extglob.kind === "?"
                      ? "?"
                      : extglob.kind === "+"
                        ? "+"
                        : "*";
            output += inner + quantifier;
            index = extglob.end + 1;
            continue;
        }
        if (character === "*") {
            output += "[^/]*";
            index += 1;
            continue;
        }
        if (character === "?") {
            output += "[^/]";
            index += 1;
            continue;
        }
        if (character === "[") {
            const parsed = compileGlobClass(text, index);
            output += parsed.source;
            index = parsed.end + 1;
            continue;
        }
        output += escapeGlobLiteral(character);
        index += 1;
    }
    return output;
}

function globSegmentStartsWithDot(pattern) {
    let index = 0;
    while (index < pattern.length) {
        const character = pattern[index];
        if (character === ".") return true;
        const extglob = globExtglobAt(pattern, index);
        if (extglob) {
            if (extglob.kind !== "!") {
                for (const alternative of splitGlobAlternatives(extglob.body)) {
                    if (globSegmentStartsWithDot(alternative)) return true;
                }
            }
            if (extglob.kind === "?" || extglob.kind === "*") {
                index = extglob.end + 1;
                continue;
            }
            return false;
        }
        if (character === "[") {
            const parsed = compileGlobClass(pattern, index);
            return parsed.single === ".";
        }
        return false;
    }
    return false;
}

function globLiteralSegment(pattern) {
    if (pattern.length === 1) return pattern;
    if (
        pattern.length === 3 &&
        pattern[0] === "[" &&
        pattern[2] === "]" &&
        pattern[1] !== "!" &&
        pattern[1] !== "^"
    ) {
        return pattern[1];
    }
    return null;
}

function globSegmentMatches(name, pattern, nocase, dot) {
    if (name === pattern) return true;
    if (!dot && name.charAt(0) === "." && !globSegmentStartsWithDot(pattern)) return false;
    if (name === "." || name === "..") {
        if (globLiteralSegment(pattern) !== name) return false;
    }
    if (name === "" && /^[*?]+$/.test(pattern)) return false;
    let source;
    try {
        source = compileGlobRange(pattern, 0);
        return new RegExp("^(?:" + source + ")$", nocase ? "i" : "").test(name);
    } catch (_) {
        return false;
    }
}

function cleanGlobSegments(segments) {
    for (let index = 1; index < segments.length - 1; index += 1) {
        if (segments[index] === ".") {
            segments.splice(index, 1);
            index -= 1;
        }
    }
    return segments;
}

function collapseGlobSlashes(text, windows) {
    if (!windows) return text.replace(/\/+/g, "/");
    let prefix = "";
    if (text.startsWith("//")) prefix = "//";
    else if (text.startsWith("/")) prefix = "/";
    const rest = text.slice(prefix.length).replace(/\/+/g, "/").replace(/^\/+/, "");
    return prefix + rest;
}

function globSegments(text, windows) {
    return cleanGlobSegments(collapseGlobSlashes(text, windows).split("/"));
}

function matchGlobSegments(file, pattern, nocase, dot) {
    const memo = new Map();
    function match(fileIndex, patternIndex) {
        const key = fileIndex + ":" + patternIndex;
        if (memo.has(key)) return memo.get(key);
        let result;
        if (patternIndex === pattern.length) {
            result =
                fileIndex === file.length ||
                (fileIndex === file.length - 1 && file[fileIndex] === "");
        } else if (pattern[patternIndex] === "**") {
            const trailing = patternIndex === pattern.length - 1;
            result = trailing ? false : match(fileIndex, patternIndex + 1);
            if (!result) {
                for (let index = fileIndex; index < file.length; index += 1) {
                    const segment = file[index];
                    if (
                        segment === "." ||
                        segment === ".." ||
                        (!dot && segment.charAt(0) === ".")
                    ) {
                        break;
                    }
                    if (match(index + 1, patternIndex + 1)) {
                        result = true;
                        break;
                    }
                }
            }
        } else if (fileIndex >= file.length) {
            result = false;
        } else {
            result =
                globSegmentMatches(file[fileIndex], pattern[patternIndex], nocase, dot) &&
                match(fileIndex + 1, patternIndex + 1);
        }
        memo.set(key, result);
        return result;
    }
    return match(0, 0);
}

function hostGlobNocase() {
    const platform = std?.os.platform();
    return platform === "windows" || platform === "macos";
}

function matchesGlobPath(path, pattern, windows) {
    validateGlobString(path, "path");
    validateGlobString(pattern, "pattern");
    if (pattern.length === 0) return path.length === 0;
    const normalizedPattern = collapseGlobSlashes(pattern.replace(/\\/g, "/"), windows);
    const normalizedPath = windows ? path.replace(/\\/g, "/") : path;
    const nocase = hostGlobNocase();
    for (const expanded of expandGlobBraces(normalizedPattern)) {
        if (
            matchGlobSegments(
                globSegments(normalizedPath, windows),
                globSegments(expanded, windows),
                nocase,
                false
            )
        ) {
            return true;
        }
    }
    return false;
}

const posixPath = {
    resolve: resolvePath,
    normalize: normalizePath,
    isAbsolute,
    join: joinPath,
    relative(from, to) {
        const fromParts = resolvePath(from).split("/").filter(Boolean);
        const toParts = resolvePath(to).split("/").filter(Boolean);
        let common = 0;
        while (
            common < fromParts.length &&
            common < toParts.length &&
            fromParts[common] === toParts[common]
        ) {
            common += 1;
        }
        const up = new Array(fromParts.length - common).fill("..");
        return up.concat(toParts.slice(common)).join("/");
    },
    dirname: dirnamePath,
    basename: basenamePath,
    extname: extnamePath,
    parse: parsePath,
    format: formatPath,
    matchesGlob(path, pattern) {
        return matchesGlobPath(path, pattern, false);
    },
    sep: "/",
    delimiter: ":",
    toNamespacedPath(path) {
        return path;
    },
};
posixPath._makeLong = posixPath.toNamespacedPath;
posixPath.posix = posixPath;
export { posixPath, matchesGlobPath, expandGlobBraces, globSegmentMatches, hostGlobNocase };
export let path = posixPath;
export function installWin32Path(win32) {
    posixPath.win32 = win32;
    if (std.os.platform() === "windows") path = win32;
}

// ---------------------------------------------------------------------------
// CommonJS loader. The Rust loader resolves built-ins and bridges; this layer
// supplies module/exports/require semantics and the on-disk cache.
// ---------------------------------------------------------------------------

const cjsCache = Object.create(null);
let cjsMain = null;

function cjsError(message, code, path) {
    const error = new Error(message);
    if (code) error.code = code;
    if (path) error.path = path;
    return error;
}

function cjsIsFile(path) {
    const fs = std?.fs;
    if (!fs || typeof fs.statSync !== "function") return false;
    try {
        return fs.statSync(path, true).isFile;
    } catch (error) {
        if (error.code === "ERR_ACCESS_DENIED") throw error;
        return false;
    }
}

function cjsResolveDefault(specifier, fromDirectory) {
    // Bare package names must not match siblings or the running bundle itself.
    const relative =
        specifier === "." ||
        specifier === ".." ||
        specifier.startsWith("./") ||
        specifier.startsWith("../") ||
        (path.sep === "\\" && (specifier.startsWith(".\\") || specifier.startsWith("..\\")));
    if (!relative && !path.isAbsolute(specifier)) {
        throw cjsError(
            "Cannot find module '" + specifier + "' from '" + fromDirectory + "'",
            "MODULE_NOT_FOUND"
        );
    }
    const base = relative ? path.join(fromDirectory, specifier) : path.normalize(specifier);
    const candidates = [
        base,
        base + ".js",
        base + ".cjs",
        base + ".json",
        path.join(base, "index.js"),
        path.join(base, "index.cjs"),
        path.join(base, "index.json"),
    ];
    let denied;
    for (const candidate of candidates) {
        try {
            if (cjsIsFile(candidate)) return std.fs.realpathSync(candidate);
        } catch (error) {
            if (error.code !== "ERR_ACCESS_DENIED") throw error;
            denied ??= error;
        }
    }
    if (denied) throw denied;
    throw cjsError(
        "Cannot find module '" + specifier + "' from '" + fromDirectory + "'",
        "MODULE_NOT_FOUND",
        base
    );
}

function cjsResolve(specifier, fromDirectory, parentFilename, options, details) {
    if (typeof cjsHooks.resolve === "function")
        return cjsHooks.resolve(specifier, fromDirectory, parentFilename, options, details);
    const archived =
        options?.paths === undefined && cjsHooks.packageResolve?.(parentFilename ?? "", specifier);
    return archived || cjsResolveDefault(specifier, fromDirectory);
}

export { cjsHooks };

function cjsBuiltin(specifier) {
    const value = cjsHooks.tryBuiltin?.(specifier);
    if (value == null && specifier.startsWith("node:")) {
        throw cjsError(
            "Unsupported Node built-in module '" + specifier + "'",
            "ERR_UNSUPPORTED_BUILTIN",
            specifier
        );
    }
    return value ?? null;
}

function cjsRead(filename) {
    const archived = cjsHooks.packageRead?.(filename);
    if (archived != null) return archived;
    const fs = std?.fs;
    if (!fs || typeof fs.readTextFileSync !== "function") {
        throw cjsError(
            "Cannot load CommonJS module '" +
                filename +
                "': reading files requires the std-api feature",
            "ERR_NANOJS_UNAVAILABLE",
            filename
        );
    }
    return fs.readTextFileSync(filename);
}

function validateRequest(value, resolving) {
    if (typeof value !== "string") {
        const arg = resolving ? "request" : "id";
        if (cjsHooks.validateString) cjsHooks.validateString(value, arg);
        const error = new TypeError('The "' + arg + '" argument must be of type string');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (!resolving && value.length === 0) {
        const error = new TypeError("The argument 'id' must be a non-empty string. Received ''");
        error.code = "ERR_INVALID_ARG_VALUE";
        throw error;
    }
}

function cjsMakeRequire(filename, dirname) {
    function load(specifier) {
        validateRequest(specifier, false);
        if (cjsHooks.moduleMocks) {
            const mock = cjsHooks.moduleMocks.get(cjsHooks.resolveBuiltin(specifier) ?? specifier);
            if (mock) return mock.require();
        }
        const details = cjsHooks.hasResolveHooks?.() ? {} : undefined;
        if (!details) {
            if (!specifier.startsWith("node:") && cjsCache[specifier])
                return cjsCache[specifier].exports;
            const builtin = cjsBuiltin(specifier);
            if (builtin != null) return builtin;
        }
        const resolved = cjsResolve(specifier, dirname, filename, undefined, details);
        const mock = cjsHooks.moduleMocks?.get(resolved);
        if (mock) return mock.require();
        const resolvedBuiltin = cjsBuiltin(resolved);
        if (resolvedBuiltin != null) return resolvedBuiltin;
        return cjsLoadResolved(resolved, filename, undefined, resolved, details);
    }
    const require = function require(specifier) {
        const trace = cjsHooks.requireTrace;
        return trace?.hasSubscribers
            ? trace.traceSync(
                  load,
                  { parentFilename: filename, id: specifier },
                  undefined,
                  specifier
              )
            : load(specifier);
    };
    require.resolve = function resolve(specifier, options) {
        validateRequest(specifier, true);
        if (!cjsHooks.hasResolveHooks?.() && cjsHooks.resolveBuiltin?.(specifier)) return specifier;
        return cjsResolve(specifier, dirname, filename, options);
    };
    if (cjsHooks.resolveLookupPaths) {
        require.resolve.paths = function paths(request) {
            validateRequest(request, true);
            return cjsHooks.resolveLookupPaths(request, { filename, path: dirname });
        };
    }
    if (cjsHooks.extensions) require.extensions = cjsHooks.extensions;
    require.cache = cjsCache;
    Object.defineProperty(require, "main", {
        value: cjsMain,
        writable: true,
        enumerable: true,
        configurable: true,
    });
    return require;
}

function cjsEvaluate(module, source, parent, entry = false, cacheKey = module.filename) {
    const dirname = path.dirname(module.filename);
    const require = cjsMakeRequire(module.filename, dirname);
    module.require = require;
    module.parent = parent || null;
    try {
        if (typeof source === "string") cjsHooks.sourceMap?.(source, module.filename);
        let wrapper = source;
        if (typeof source !== "function") {
            try {
                wrapper = cjsHooks.compile(
                    source,
                    module.filename,
                    cjsHooks.wrap?.(source),
                    entry ? cjsHooks.inlineCrypto?.() : undefined
                );
            } catch (error) {
                if (error instanceof SyntaxError && typeof error.stack === "string") {
                    const line = error.stack.split("\n")[0];
                    const match = line.match(/:(\d+):(\d+)\)?$/);
                    if (match) {
                        const excerpt = source.split("\n")[Number(match[1]) - 1];
                        const offset = Number(match[2]) - 1;
                        if (excerpt !== undefined)
                            error.stack =
                                module.filename +
                                ":" +
                                match[1] +
                                "\n" +
                                excerpt +
                                "\n" +
                                " ".repeat(Math.max(0, Math.min(offset, excerpt.length))) +
                                "^\n\n" +
                                String(error) +
                                "\n" +
                                error.stack;
                    }
                }
                throw error;
            }
        }
        wrapper.call(module.exports, module.exports, require, module, module.filename, dirname);
        module.loaded = true;
        cjsHooks.finishLoading?.(module);
        return module.exports;
    } catch (error) {
        delete cjsCache[cacheKey];
        throw error;
    }
}

// node:module installs this hook so cache entries are real `Module` values.
// Without the hook (for example a build where the compatibility bootstrap did
// not run), the loader keeps its plain record shape.
function cjsModuleRecord(filename, parentFilename, exports, loaded) {
    if (typeof cjsHooks.createModule === "function") {
        const module = cjsHooks.createModule(filename, parentFilename);
        module.exports = exports;
        module.loaded = loaded;
        return module;
    }
    return {
        id: filename,
        filename,
        exports,
        loaded,
        children: [],
        parent: parentFilename ? cjsCache[parentFilename] || null : null,
        paths: [],
    };
}

export function cjsRequireModule(filename, supplied) {
    if (cjsHooks.requireModule === false)
        throw cjsError(
            "require() of ES Module " +
                filename +
                " not supported. Instead change the require to a dynamic import() which is available in all CommonJS modules.",
            "ERR_REQUIRE_ESM"
        );
    const namespace = cjsHooks.requireEsm(filename, supplied?.source);
    const exports = Object.hasOwn(namespace, "module.exports")
        ? namespace["module.exports"]
        : namespace;
    return exports;
}

function cjsLoadResolved(filename, parentFilename, supplied, cacheKey = filename, details) {
    cjsHooks.reportDependency?.(filename);
    if (cjsCache[cacheKey]) {
        const cached = cjsCache[cacheKey];
        if (cached.loaded === false) cjsHooks.circular?.(cached);
        return cached.exports;
    }
    const extension = path.extname(filename);
    let ext = extension;
    const kind = cjsHooks.packageKind?.(filename);
    const hooked =
        supplied ??
        (typeof cjsHooks.load === "function" ? cjsHooks.load(filename, details) : undefined);
    if (hooked && typeof hooked.format === "string")
        ext =
            hooked.format === "module"
                ? ".mjs"
                : hooked.format === "commonjs"
                  ? ".cjs"
                  : "." + hooked.format;
    else if (
        kind === 0 ||
        (kind == null && (ext === ".js" || !ext) && cjsHooks.isModule?.(filename))
    )
        ext = ".mjs";
    // Load hooks normalize source to text. A bytecode facade supplies the
    // already compiled CommonJS wrapper directly.
    let hookedSource = hooked?.source ?? undefined;
    if (kind == null && extension === ".njc" && hookedSource === undefined) {
        const result = cjsHooks.requireNjc(filename, hooked?.format, (id) => ({
            exports: cjsRequireModule(id),
        }));
        if (typeof result !== "function") {
            cjsCache[cacheKey] = cjsModuleRecord(filename, parentFilename, result.exports, true);
            return result.exports;
        }
        hookedSource = result;
    }
    if (
        !hooked?.format &&
        hookedSource === undefined &&
        cjsHooks.loadExtension &&
        ext !== ".mjs" &&
        (kind == null || ext === ".node")
    ) {
        const module = cjsModuleRecord(filename, parentFilename, {}, false);
        cjsCache[cacheKey] = module;
        module.parent?.children.push(module);
        try {
            return cjsHooks.loadExtension(module, filename);
        } catch (error) {
            delete cjsCache[cacheKey];
            throw error;
        }
    }
    if (ext === ".node")
        throw cjsError("Native addons require the Node loader", "ERR_DLOPEN_DISABLED", filename);
    if (ext === ".json") {
        const source = hookedSource !== undefined ? hookedSource : cjsRead(filename);
        let exports;
        try {
            exports = JSON.parse(source);
        } catch (error) {
            throw cjsError(
                "Invalid JSON in '" + filename + "': " + error.message,
                "ERR_INVALID_JSON",
                filename
            );
        }
        const module = cjsModuleRecord(filename, parentFilename, exports, true);
        cjsCache[cacheKey] = module;
        return exports;
    }
    if (ext === ".mjs") {
        const exports = cjsRequireModule(
            filename,
            hooked?.format === "module" ? hooked : undefined
        );
        cjsCache[cacheKey] = cjsModuleRecord(filename, parentFilename, exports, true);
        return exports;
    }
    // Failed reads must not leave an empty module in the cache.
    const source = hookedSource !== undefined ? hookedSource : cjsRead(filename);
    const module = cjsModuleRecord(filename, parentFilename, {}, false);
    cjsCache[cacheKey] = module;
    if (module.parent) module.parent.children.push(module);
    return cjsEvaluate(module, source, module.parent, false, cacheKey);
}

function cjsExecuteEntry(source, filename) {
    if (cjsCache[filename] && cjsCache[filename].loaded) {
        return cjsCache[filename].exports;
    }
    const module = cjsCache[filename] || cjsModuleRecord(filename, null, {}, false);
    cjsCache[filename] = module;
    module.id = ".";
    cjsMain = module;
    return cjsEvaluate(module, source, null, true);
}

function cjsLoadEntry(filename, source, url, fromDisk) {
    return cjsLoadResolved(
        filename,
        null,
        source === undefined ? undefined : { format: "commonjs", source },
        source !== undefined && !fromDisk && /[?#]/.test(url) ? url : filename
    );
}

export { cjsMakeRequire, cjsCache, cjsResolve, cjsResolveDefault, cjsEvaluate };
export { cjsExecuteEntry, cjsLoadEntry };
