(function bootstrapUrlClasses() {
"use strict";

// URL and URLSearchParams are shared by WinterTC globals and node:url. This
// bootstrap only publishes a private namespace; node-only builds therefore do
// not create Web globals.

if (
    typeof __njs_url_parse !== "function" ||
    typeof __njs_url_update !== "function" ||
    typeof __njs_url_params_parse !== "function" ||
    typeof __njs_url_params_serialize !== "function"
) {
    throw new Error("nanojs:url bootstrap requires the native URL primitives");
}

function parseUrl(input, base) {
    const parsed = arguments.length > 1
        ? __njs_url_parse(String(input), base)
        : __njs_url_parse(String(input));
    if (!parsed || parsed.ok !== true) {
        const error = new TypeError("Invalid URL");
        error.code = "ERR_INVALID_URL";
        error.input = parsed && typeof parsed.input === "string" ? parsed.input : String(input);
        throw error;
    }
    return parsed;
}

class URLSearchParams {
    constructor(init) {
        this._pairs = [];
        this._owner = null;
        if (init === undefined || init === null) return;
        if (init instanceof URLSearchParams) {
            this._pairs = init._pairs.map((pair) => [pair[0], pair[1]]);
            return;
        }
        if (typeof init === "string") {
            let input = init;
            if (input.startsWith("?")) input = input.slice(1);
            const parsed = __njs_url_params_parse(input);
            for (const pair of parsed) this._pairs.push([pair[0], pair[1]]);
            return;
        }
        if (typeof init[Symbol.iterator] === "function") {
            for (const pair of init) {
                if (!pair || typeof pair[Symbol.iterator] !== "function") {
                    throw new TypeError("URLSearchParams sequence entries must be pairs");
                }
                const values = Array.from(pair);
                if (values.length !== 2) {
                    throw new TypeError("URLSearchParams sequence entries must have two items");
                }
                this._pairs.push([String(values[0]), String(values[1])]);
            }
            return;
        }
        if (typeof init === "object") {
            for (const key of Object.keys(init)) {
                this._pairs.push([String(key), String(init[key])]);
            }
            return;
        }
        throw new TypeError("Unsupported URLSearchParams initializer");
    }

    _resetFromSearch(search) {
        const input = search.startsWith("?") ? search.slice(1) : search;
        const parsed = __njs_url_params_parse(input);
        this._pairs = [];
        for (const pair of parsed) this._pairs.push([pair[0], pair[1]]);
    }

    _changed() {
        if (this._owner) this._owner._syncSearchFromParams();
    }

    get size() {
        return this._pairs.length;
    }

    append(name, value) {
        this._pairs.push([String(name), String(value)]);
        this._changed();
    }

    delete(name, value) {
        name = String(name);
        const hasValue = arguments.length > 1;
        this._pairs = this._pairs.filter((pair) => {
            if (pair[0] !== name) return true;
            if (!hasValue) return false;
            return pair[1] !== String(value);
        });
        this._changed();
    }

    get(name) {
        name = String(name);
        for (const pair of this._pairs) if (pair[0] === name) return pair[1];
        return null;
    }

    getAll(name) {
        name = String(name);
        return this._pairs.filter((pair) => pair[0] === name).map((pair) => pair[1]);
    }

    has(name, value) {
        name = String(name);
        const hasValue = arguments.length > 1;
        return this._pairs.some(
            (pair) => pair[0] === name && (!hasValue || pair[1] === String(value)),
        );
    }

    set(name, value) {
        name = String(name);
        value = String(value);
        let replaced = false;
        const next = [];
        for (const pair of this._pairs) {
            if (pair[0] !== name) {
                next.push(pair);
            } else if (!replaced) {
                next.push([name, value]);
                replaced = true;
            }
        }
        if (!replaced) next.push([name, value]);
        this._pairs = next;
        this._changed();
    }

    sort() {
        this._pairs.sort((left, right) => {
            if (left[0] < right[0]) return -1;
            if (left[0] > right[0]) return 1;
            return 0;
        });
        this._changed();
    }

    forEach(callback, thisArg) {
        if (typeof callback !== "function") throw new TypeError("callback must be a function");
        for (const [name, value] of this._pairs.slice()) {
            callback.call(thisArg, value, name, this);
        }
    }

    *entries() {
        for (const pair of this._pairs) yield [pair[0], pair[1]];
    }

    *keys() {
        for (const pair of this._pairs) yield pair[0];
    }

    *values() {
        for (const pair of this._pairs) yield pair[1];
    }

    [Symbol.iterator]() {
        return this.entries();
    }

    toString() {
        return __njs_url_params_serialize(this._pairs);
    }
}

class URL {
    constructor(input, base) {
        if (arguments.length === 0) throw new TypeError("URL input is required");
        const parsed = base === undefined
            ? parseUrl(input)
            : parseUrl(input, String(base));
        this._data = parsed;
        this._params = null;
        this._set(parsed);
    }

    _set(parsed) {
        this._data = parsed;
        if (!this._params) {
            this._params = new URLSearchParams();
            this._params._owner = this;
        }
        this._params._resetFromSearch(parsed.search);
    }

    _update(component, value) {
        const href = __njs_url_update(this._data.href, component, String(value));
        this._set(parseUrl(href));
    }

    _syncSearchFromParams() {
        const href = __njs_url_update(
            this._data.href,
            "search",
            this._params.toString(),
        );
        this._set(parseUrl(href));
    }

    get href() {
        return this._data.href;
    }
    set href(value) {
        this._set(parseUrl(value));
    }
    get origin() {
        return this._data.origin;
    }
    get protocol() {
        return this._data.protocol;
    }
    set protocol(value) {
        this._update("protocol", value);
    }
    get username() {
        return this._data.username;
    }
    set username(value) {
        this._update("username", value);
    }
    get password() {
        return this._data.password;
    }
    set password(value) {
        this._update("password", value);
    }
    get host() {
        return this._data.host;
    }
    set host(value) {
        this._update("host", value);
    }
    get hostname() {
        return this._data.hostname;
    }
    set hostname(value) {
        this._update("hostname", value);
    }
    get port() {
        return this._data.port;
    }
    set port(value) {
        this._update("port", value);
    }
    get pathname() {
        return this._data.pathname;
    }
    set pathname(value) {
        this._update("pathname", value);
    }
    get search() {
        return this._data.search;
    }
    set search(value) {
        this._update("search", value);
    }
    get hash() {
        return this._data.hash;
    }
    set hash(value) {
        this._update("hash", value);
    }
    get searchParams() {
        return this._params;
    }

    toJSON() {
        return this.href;
    }

    toString() {
        return this.href;
    }

    static parse(input, base) {
        try {
            return base === undefined ? new URL(input) : new URL(input, base);
        } catch (_) {
            return null;
        }
    }

    static canParse(input, base) {
        try {
            if (base === undefined) {
                new URL(input);
            } else {
                new URL(input, base);
            }
            return true;
        } catch (_) {
            return false;
        }
    }
}

Object.defineProperty(globalThis, "__njs_url", {
    value: Object.freeze({ URL, URLSearchParams }),
    configurable: true,
    enumerable: false,
    writable: false,
});
})();
