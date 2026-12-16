import nativeUrl from "njs:native/url";
import urlClasses from "../../url.js";
import { codedError } from "../errors.js";
const { URL } = urlClasses;
const PATTERN_COMPONENTS = [
    "protocol",
    "username",
    "password",
    "hostname",
    "port",
    "pathname",
    "search",
    "hash",
];

function patternError(message) {
    const error = new TypeError(message || "Failed to construct URLPattern");
    error.code = "ERR_INVALID_URL_PATTERN";
    return error;
}

function findUnescaped(text, character, from = 0) {
    for (let index = from; index < text.length; index += 1) {
        if (text[index] === "\\") {
            index += 1;
            continue;
        }
        if (text[index] === character) return index;
    }
    return -1;
}

function findLastUnescaped(text, character) {
    let found = -1;
    for (let index = 0; index < text.length; index += 1) {
        if (text[index] === "\\") {
            index += 1;
            continue;
        }
        if (text[index] === character) found = index;
    }
    return found;
}

function isPatternModifierAt(text, index) {
    if (index === 0) return false;
    const previous = text[index - 1];
    if (
        previous === ")" ||
        previous === "}" ||
        previous === "*" ||
        previous === "+" ||
        previous === "?"
    ) {
        return true;
    }
    if (/[A-Za-z0-9_]/.test(previous)) {
        let start = index - 1;
        while (start >= 0 && /[A-Za-z0-9_]/.test(text[start])) start -= 1;
        return start >= 0 && text[start] === ":" && text[start - 1] !== "\\";
    }
    return false;
}

function splitPatternString(input) {
    let main = input;
    let hash = null;
    let search = null;
    const hashIndex = findUnescaped(main, "#");
    if (hashIndex !== -1) {
        hash = main.slice(hashIndex + 1);
        main = main.slice(0, hashIndex);
    }
    for (let index = 0; index < main.length; index += 1) {
        if (main[index] === "\\") {
            index += 1;
            continue;
        }
        if (main[index] === "?" && !isPatternModifierAt(main, index)) {
            search = main.slice(index + 1);
            main = main.slice(0, index);
            break;
        }
    }
    return { main, search, hash };
}

function encodePattern(value, component) {
    let text = String(value);
    if (component === "protocol") {
        if (text.endsWith(":")) text = text.slice(0, -1);
        return text.toLowerCase();
    }
    if (component === "hostname") {
        const lower = text.toLowerCase();
        if (/^[^:*(){}]+$/.test(lower)) {
            const ascii = nativeUrl.url_domain_to_ascii(lower);
            if (ascii !== "") return ascii.toLowerCase();
        }
        return lower;
    }
    if (component === "search" && text.startsWith("?")) text = text.slice(1);
    if (component === "hash" && text.startsWith("#")) text = text.slice(1);
    if (
        component === "username" ||
        component === "password" ||
        component === "pathname" ||
        component === "search" ||
        component === "hash"
    ) {
        text = text
            .replace(/[^\x21-\x7e]/gu, (character) => encodeURIComponent(character))
            .replace(/["<>`]/g, (character) => encodeURIComponent(character));
    }
    return text;
}

function resolvePatternPath(basePath, inputPath) {
    if (inputPath === "") return basePath || "/";
    if (inputPath.startsWith("/")) return normalizePatternPath(inputPath);
    const directory =
        basePath && basePath.endsWith("/")
            ? basePath
            : basePath
              ? basePath.slice(0, basePath.lastIndexOf("/") + 1)
              : "/";
    return normalizePatternPath(directory + inputPath);
}

function normalizePatternPath(value) {
    const trailing = value.endsWith("/");
    const output = [];
    for (const segment of value.split("/")) {
        if (segment === "" || segment === ".") continue;
        if (segment === "..") output.pop();
        else output.push(segment);
    }
    const normalized = "/" + output.join("/");
    return trailing && normalized !== "/" ? normalized + "/" : normalized;
}

function splitAuthority(authority) {
    let rest = authority;
    let username = "*";
    let password = "*";
    const at = findLastUnescaped(rest, "@");
    if (at !== -1) {
        const userinfo = rest.slice(0, at);
        rest = rest.slice(at + 1);
        const colon = findUnescaped(userinfo, ":");
        if (colon === -1) {
            username = userinfo;
            password = "*";
        } else {
            username = userinfo.slice(0, colon);
            password = userinfo.slice(colon + 1);
        }
    }

    let hostname = rest;
    let port = "*";
    if (rest.startsWith("[")) {
        const end = rest.indexOf("]");
        if (end !== -1) {
            hostname = rest.slice(0, end + 1);
            const tail = rest.slice(end + 1);
            if (tail.startsWith(":")) port = tail.slice(1);
        }
    } else {
        const colon = rest.lastIndexOf(":");
        if (colon > 0) {
            const candidate = rest.slice(colon + 1);
            if (
                candidate === "*" ||
                candidate === "" ||
                /^\d+$/.test(candidate) ||
                /^:[A-Za-z_][A-Za-z0-9_]*$/.test(candidate)
            ) {
                hostname = rest.slice(0, colon);
                port = candidate;
            }
        }
    }
    return { username, password, hostname, port };
}

function toBaseURL(value) {
    if (value instanceof URL) return value;
    try {
        return new URL(String(value));
    } catch (_) {
        throw patternError();
    }
}

function valueFromBase(base, component) {
    switch (component) {
        case "protocol":
            return base.protocol.slice(0, -1);
        case "username":
            return base.username;
        case "password":
            return base.password;
        case "hostname":
            return base.hostname;
        case "port":
            return base.port;
        case "pathname":
            return base.pathname;
        case "search":
            return base.search.startsWith("?") ? base.search.slice(1) : base.search;
        case "hash":
            return base.hash.startsWith("#") ? base.hash.slice(1) : base.hash;
        default:
            return "*";
    }
}

function parsePatternString(input, base) {
    const { main, search, hash } = splitPatternString(input);
    const components = {
        protocol: "*",
        username: "*",
        password: "*",
        hostname: "*",
        port: "*",
        pathname: "*",
        search: search === null ? "*" : search,
        hash: hash === null ? "*" : hash,
    };

    const scheme = /^([A-Za-z][A-Za-z0-9+.-]*|\*):/.exec(main);
    if (scheme) {
        components.protocol = scheme[1];
        const rest = main.slice(scheme[0].length);
        if (rest.startsWith("//")) {
            const slash = rest.indexOf("/", 2);
            const authority = slash === -1 ? rest.slice(2) : rest.slice(2, slash);
            const authorityParts = splitAuthority(authority);
            Object.assign(components, authorityParts);
            if (slash === -1) {
                components.pathname = search === null && hash === null ? "*" : "/";
            } else {
                components.pathname = rest.slice(slash);
            }
        } else {
            components.pathname = rest === "" ? "*" : rest;
        }
        return components;
    }

    if (!base) throw patternError();

    if (main.startsWith("//")) {
        components.protocol = valueFromBase(base, "protocol");
        const slash = main.indexOf("/", 2);
        const authority = slash === -1 ? main.slice(2) : main.slice(2, slash);
        Object.assign(components, splitAuthority(authority));
        if (slash === -1) {
            components.pathname = search === null && hash === null ? "*" : "/";
        } else {
            components.pathname = main.slice(slash);
        }
        return components;
    }

    components.protocol = valueFromBase(base, "protocol");
    components.username = "*";
    components.password = "*";
    components.hostname = valueFromBase(base, "hostname");
    components.port = valueFromBase(base, "port");
    components.pathname = resolvePatternPath(base.pathname, main);
    if (search === null) {
        components.search = main === "" ? valueFromBase(base, "search") : "*";
    }
    if (hash === null) {
        components.hash = main === "" && search === null ? valueFromBase(base, "hash") : "*";
    }
    return components;
}

function normalizePatternInput(input, baseURL) {
    if (input === undefined || input === null) {
        const components = {};
        for (const component of PATTERN_COMPONENTS) components[component] = "*";
        return components;
    }
    if (typeof input === "string") {
        const base = baseURL === undefined || baseURL === null ? null : toBaseURL(baseURL);
        const parsed = parsePatternString(input, base);
        for (const component of PATTERN_COMPONENTS) {
            parsed[component] = encodePattern(parsed[component], component);
        }
        return parsed;
    }
    if (typeof input !== "object") throw patternError();

    let base = baseURL === undefined || baseURL === null ? null : toBaseURL(baseURL);
    if (input.baseURL !== undefined) base = toBaseURL(input.baseURL);

    const components = {};
    let stopped = false;
    for (const component of PATTERN_COMPONENTS) {
        let value = input[component];
        if (value === undefined) {
            const inherits =
                base && !stopped && component !== "username" && component !== "password";
            value = inherits ? valueFromBase(base, component) : "*";
        } else {
            if (component !== "username" && component !== "password") stopped = true;
        }
        if (component === "pathname" && base && input.pathname !== undefined) {
            value = resolvePatternPath(base.pathname, String(value));
        }
        components[component] = encodePattern(value, component);
    }
    return components;
}

function sanitizeRegExpGroup(source) {
    let output = "";
    for (let index = 0; index < source.length; index += 1) {
        const character = source[index];
        if (character === "\\") {
            output += character;
            if (index + 1 < source.length) {
                output += source[index + 1];
                index += 1;
            }
            continue;
        }
        if (character === "[" && !source.slice(index).startsWith("[:")) {
            const end = source.indexOf("]", index);
            if (end !== -1) {
                output += source.slice(index, end + 1);
                index = end;
                continue;
            }
        }
        if (character === "(" && source[index + 1] !== "?") output += "(?:";
        else output += character;
    }
    return output;
}

function compilePattern(pattern, component, ignoreCase) {
    const delimiter = component === "pathname" ? "/" : component === "hostname" ? "." : null;
    const mappings = [];
    let index = 0;
    let groupIndex = 0;
    let hasRegExpGroups = false;

    function readModifier() {
        const character = pattern[index];
        if (character === "?" || character === "+" || character === "*") {
            index += 1;
            return character;
        }
        return null;
    }

    function wrap(source, modifier) {
        if (modifier === "?") return "(?:" + source + ")?";
        if (modifier === "+") return "(?:" + source + ")+";
        if (modifier === "*") return "(?:" + source + ")*";
        return source;
    }

    function parseSequence(stop) {
        let output = "";
        while (index < pattern.length) {
            const character = pattern[index];
            if (stop !== null && character === stop) {
                index += 1;
                break;
            }
            if (character === "\\") {
                index += 1;
                if (index < pattern.length) {
                    output += escapeRegExp(pattern[index]);
                    index += 1;
                }
                continue;
            }
            if (character === "*") {
                index += 1;
                const modifier = readModifier();
                const capture = "g" + groupIndex;
                groupIndex += 1;
                mappings.push({ capture, group: String(mappings.length) });
                output += wrap("(?<" + capture + ">.*)", modifier);
                continue;
            }
            if (character === ":") {
                index += 1;
                const start = index;
                while (index < pattern.length && /[A-Za-z0-9_]/.test(pattern[index])) index += 1;
                const name = pattern.slice(start, index);
                if (name === "") {
                    output += ":";
                    continue;
                }
                const modifier = readModifier();
                const capture = "g" + groupIndex;
                groupIndex += 1;
                mappings.push({ capture, group: name });
                const body =
                    delimiter === null ? "(.+?)" : "([^" + escapeRegExp(delimiter) + "]+?)";
                output += wrap("(?<" + capture + ">" + body.slice(1, -1) + ")", modifier);
                continue;
            }
            if (character === "(") {
                let depth = 1;
                let source = "";
                index += 1;
                while (index < pattern.length && depth > 0) {
                    const next = pattern[index];
                    if (next === "\\") {
                        source += next;
                        index += 1;
                        if (index < pattern.length) {
                            source += pattern[index];
                            index += 1;
                        }
                        continue;
                    }
                    if (next === "(") depth += 1;
                    else if (next === ")") {
                        depth -= 1;
                        if (depth === 0) {
                            index += 1;
                            break;
                        }
                    }
                    source += next;
                    index += 1;
                }
                const modifier = readModifier();
                const capture = "g" + groupIndex;
                groupIndex += 1;
                mappings.push({ capture, group: String(mappings.length) });
                hasRegExpGroups = true;
                output += wrap("(?<" + capture + ">" + sanitizeRegExpGroup(source) + ")", modifier);
                continue;
            }
            if (character === "{") {
                index += 1;
                const inner = parseSequence("}");
                const modifier = readModifier();
                output += wrap(inner, modifier);
                continue;
            }
            output += escapeRegExp(character);
            index += 1;
        }
        return output;
    }

    const source = parseSequence(null);
    return {
        regex: new RegExp("^" + source + "$", ignoreCase ? "i" : ""),
        mappings,
        hasRegExpGroups,
    };
}

function escapeRegExp(character) {
    return /[\\^$.*+?()[\]{}|]/.test(character) ? "\\" + character : character;
}

function patternInputComponents(input, baseURL) {
    if (input === undefined || input === null) return null;
    if (typeof input === "string") {
        const values = {
            protocol: "",
            username: "",
            password: "",
            hostname: "",
            port: "",
            pathname: "",
            search: "",
            hash: "",
        };
        try {
            const url = baseURL === undefined ? new URL(input) : new URL(input, baseURL);
            values.protocol = url.protocol.slice(0, -1);
            values.username = url.username;
            values.password = url.password;
            values.hostname = url.hostname;
            values.port = url.port;
            values.pathname = url.pathname;
            values.search = url.search.startsWith("?") ? url.search.slice(1) : url.search;
            values.hash = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
        } catch (_) {
            if (baseURL !== undefined) return null;
            const { main, search, hash } = splitPatternString(input);
            values.pathname = main;
            values.search = search === null ? "" : search;
            values.hash = hash === null ? "" : hash;
        }
        return { values, inputs: baseURL === undefined ? [input] : [input, baseURL] };
    }
    if (typeof input !== "object") return null;

    const values = {
        protocol: "",
        username: "",
        password: "",
        hostname: "",
        port: "",
        pathname: "",
        search: "",
        hash: "",
    };
    let base = null;
    if (input.baseURL !== undefined) {
        try {
            base = toBaseURL(input.baseURL);
        } catch (_) {
            return null;
        }
        for (const component of PATTERN_COMPONENTS) {
            values[component] = valueFromBase(base, component);
        }
    }
    for (const component of PATTERN_COMPONENTS) {
        if (input[component] !== undefined) values[component] = String(input[component]);
    }
    if (values.protocol.endsWith(":")) values.protocol = values.protocol.slice(0, -1);
    if (values.search.startsWith("?")) values.search = values.search.slice(1);
    if (values.hash.startsWith("#")) values.hash = values.hash.slice(1);
    if (base && input.pathname !== undefined && !values.pathname.startsWith("/")) {
        values.pathname = resolvePatternPath(base.pathname, values.pathname);
    }
    if (!base && input.hostname !== undefined) {
        const protocol = values.protocol || "http";
        const auth =
            values.username || values.password
                ? values.username + (values.password ? ":" + values.password : "") + "@"
                : "";
        const host = values.hostname + (values.port ? ":" + values.port : "");
        let pathname = values.pathname || "/";
        if (!pathname.startsWith("/")) pathname = "/" + pathname;
        const search = values.search ? "?" + values.search : "";
        const hash = values.hash ? "#" + values.hash : "";
        try {
            const url = new URL(protocol + "://" + auth + host + pathname + search + hash);
            values.protocol = url.protocol.slice(0, -1);
            values.username = url.username;
            values.password = url.password;
            values.hostname = url.hostname;
            values.port = url.port;
            values.pathname = url.pathname;
            values.search = url.search.slice(1);
            values.hash = url.hash.slice(1);
        } catch (_) {
            return null;
        }
    }
    return { values, inputs: [input] };
}

const state = new WeakMap();
const fields = ["baseURL", ...PATTERN_COMPONENTS.slice().sort()];
function patternState(value) {
    const data = state.get(value);
    if (!data) throw new TypeError("Illegal invocation");
    return data;
}
function dictionary(input, message) {
    if (typeof input === "string") return input;
    if (input == null) return {};
    if (typeof input !== "object") throw codedError("ERR_INVALID_ARG_TYPE", message, TypeError);
    const value = {};
    for (const field of fields) {
        const part = input[field];
        if (part !== undefined) value[field] = String(part);
    }
    return value;
}
export function URLPattern(input = undefined, baseURL, options) {
    if (!new.target)
        throw codedError(
            "ERR_CONSTRUCT_CALL_REQUIRED",
            "Cannot call constructor without `new`",
            TypeError
        );
    input = dictionary(input, "Input must be an object or a string");
    if (arguments.length < 3 && typeof baseURL !== "string") {
        if (baseURL != null && typeof baseURL !== "object")
            throw codedError(
                "ERR_INVALID_ARG_TYPE",
                "second argument must be a string or object",
                TypeError
            );
        options = baseURL;
        baseURL = undefined;
    } else if (arguments.length >= 3) baseURL = String(baseURL);
    if (options != null && typeof options !== "object")
        throw codedError("ERR_INVALID_ARG_TYPE", "options must be an object", TypeError);
    const ignoreCase = Boolean(options?.ignoreCase);
    if (typeof input !== "string" && baseURL !== undefined) throw patternError();
    const components = normalizePatternInput(input, baseURL);
    const compiled = {};
    let hasRegExpGroups = false;
    for (const key of PATTERN_COMPONENTS) {
        compiled[key] = compilePattern(components[key], key, ignoreCase);
        hasRegExpGroups ||= compiled[key].hasRegExpGroups;
    }
    state.set(this, { compiled, components, hasRegExpGroups });
}
function match(pattern, input, baseURL, collect) {
    const { compiled } = patternState(pattern);
    input = dictionary(input, "URLPattern input needs to be a string or an object");
    if (baseURL !== undefined) {
        if (baseURL !== null && typeof baseURL !== "string")
            throw codedError("ERR_INVALID_ARG_TYPE", "baseURL must be a string", TypeError);
        if (typeof input !== "string")
            throw codedError(
                "ERR_OPERATION_FAILED",
                "Failed to " + (collect ? "exec" : "test") + " URLPattern",
                TypeError
            );
        if (baseURL === null) return null;
    }
    const parsed = patternInputComponents(input, baseURL);
    if (!parsed) return null;
    const result = collect ? Object.create(null) : true;
    for (let i = 1; i < fields.length; i++) {
        const key = fields[i],
            value = parsed.values[key],
            part = compiled[key];
        if (!collect) {
            if (!part.regex.test(value)) return null;
            continue;
        }
        const captures = part.regex.exec(value);
        if (!captures) return null;
        const groups = {};
        for (const { group, capture } of part.mappings)
            Object.defineProperty(groups, group, {
                value: captures.groups?.[capture],
                enumerable: true,
                configurable: true,
                writable: true,
            });
        result[key] = { groups, input: value };
        if (key === "hostname") result.inputs = parsed.inputs;
    }
    return result;
}
for (const key of PATTERN_COMPONENTS)
    Object.defineProperty(URLPattern.prototype, key, {
        enumerable: true,
        get() {
            return patternState(this).components[key];
        },
    });
Object.defineProperties(URLPattern.prototype, {
    [Symbol.toStringTag]: { value: "URLPattern", configurable: true },
    hasRegExpGroups: {
        enumerable: true,
        get() {
            return patternState(this).hasRegExpGroups;
        },
    },
});
Object.assign(URLPattern.prototype, {
    exec(input = undefined, baseURL) {
        return match(this, input, baseURL, true);
    },
    test(input = undefined, baseURL) {
        return match(this, input, baseURL, false) !== null;
    },
});
