export const token = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const records = new WeakMap();
function check(headers, count, required) {
    if (!records.has(headers))
        throw Object.assign(new TypeError("Illegal invocation"), { code: "ERR_INVALID_THIS" });
    if (count < required) throw new TypeError(`Headers requires ${required} arguments`);
    return records.get(headers);
}
function headerName(value) {
    const text = `${value}`;
    if (!token.test(text)) throw new TypeError("Invalid header name: " + text);
    return text;
}
function headerValue(value) {
    const text = `${value}`.replace(/^[\t \r\n]+|[\t \r\n]+$/g, "");
    if (/[\r\n\0]|[^\x00-\xff]/.test(text)) throw new TypeError("Invalid header value");
    return text;
}
function store(headers, name, value, append) {
    const state = records.get(headers);
    const key = name.toLowerCase();
    const entry = append && state.map.get(key);
    if (!entry) state.map.set(key, { name, values: [value] });
    else entry.values.push(value);
    state.sorted = undefined;
}
function entries(state) {
    if (!state.sorted) {
        const sorted = [];
        for (const key of [...state.map.keys()].sort()) {
            const { values } = state.map.get(key);
            if (key === "set-cookie") for (const value of values) sorted.push([key, value]);
            else sorted.push([key, values.join(key === "cookie" ? "; " : ", ")]);
        }
        state.sorted = sorted;
    }
    return state.sorted;
}
function* iterate(state, part) {
    let i = 0;
    for (;;) {
        const pair = entries(state)[i++];
        if (!pair) return;
        yield part === undefined ? pair.slice() : pair[part];
    }
}
export class Headers {
    constructor(init = undefined) {
        records.set(this, { map: new Map() });
        if (init === undefined) return;
        if (!init || typeof init !== "object")
            throw new TypeError("Unsupported Headers initializer");
        if (init[Symbol.iterator] !== undefined) {
            for (const item of init) {
                const pair = Array.from(item);
                if (pair.length !== 2) throw new TypeError("Headers expects name/value pairs");
                this.append(pair[0], pair[1]);
            }
        } else for (const key of Object.keys(init)) this.append(key, init[key]);
    }
    append(name, value) {
        check(this, arguments.length, 2);
        store(this, headerName(name), headerValue(value), true);
    }
    set(name, value) {
        check(this, arguments.length, 2);
        store(this, headerName(name), headerValue(value), false);
    }
    delete(name) {
        const state = check(this, arguments.length, 1);
        if (state.map.delete(headerName(name).toLowerCase())) state.sorted = undefined;
    }
    get(name) {
        const state = check(this, arguments.length, 1);
        const key = headerName(name).toLowerCase();
        return state.map.get(key)?.values.join(key === "cookie" ? "; " : ", ") ?? null;
    }
    getSetCookie() {
        return check(this).map.get("set-cookie")?.values.slice() ?? [];
    }
    has(name) {
        return check(this, arguments.length, 1).map.has(headerName(name).toLowerCase());
    }
    forEach(callback, thisArg = undefined) {
        const state = check(this, arguments.length, 1);
        if (typeof callback !== "function") throw new TypeError("callback must be a function");
        for (const [name, value] of iterate(state)) callback.call(thisArg, value, name, this);
    }
    entries() {
        return iterate(check(this));
    }
    keys() {
        return iterate(check(this), 0);
    }
    values() {
        return iterate(check(this), 1);
    }
    [Symbol.for("nodejs.util.inspect.custom")](depth, options, inspect) {
        const fields = {};
        for (const { name } of check(this).map.values())
            Object.defineProperty(fields, name, { value: this.get(name), enumerable: true });
        return "Headers " + inspect(fields, options);
    }
}
Object.defineProperties(Headers.prototype, {
    [Symbol.iterator]: { value: Headers.prototype.entries, writable: true, configurable: true },
    [Symbol.toStringTag]: { value: "Headers", configurable: true },
});
