import { markedUncloneable } from "./clone_state.js";
import { createObjectURL, revokeObjectURL } from "./blob.js";
import native from "njs:native/url";
// URL and URLSearchParams are shared by WinterTC globals and node:url. This
// bootstrap only publishes a private namespace; node-only builds therefore do
// not create Web globals.

if (
    typeof native.url_parse !== "function" ||
    typeof native.url_update !== "function" ||
    typeof native.url_params_parse !== "function" ||
    typeof native.url_params_serialize !== "function"
) {
    throw new Error("nanojs:url bootstrap requires the native URL primitives");
}

function typeError(code, message) {
    return Object.assign(new TypeError(message), { code });
}

function string(value) {
    if (typeof value === "symbol") throw new TypeError("Cannot convert a Symbol value to a string");
    return String(value);
}

function parseUrl(input, base, nullable = false) {
    input = string(input);
    if (base !== undefined) base = string(base);
    const parsed = base === undefined ? native.url_parse(input) : native.url_parse(input, base);
    if (parsed.ok) return parsed;
    if (nullable) return null;
    const error = typeError("ERR_INVALID_URL", "Invalid URL");
    error.input = input;
    if (base !== undefined) error.base = base;
    throw error;
}

function requireUrl(count) {
    if (!count) throw typeError("ERR_MISSING_ARGS", 'The "url" argument must be specified');
}

function checkParams(receiver, count, required) {
    if (!paramsBrand.has(receiver)) {
        throw typeError("ERR_INVALID_THIS", 'Value of "this" must be of type URLSearchParams');
    }
    if (count < required) {
        throw typeError(
            "ERR_MISSING_ARGS",
            required === 2
                ? 'The "name" and "value" arguments must be specified'
                : 'The "name" argument must be specified'
        );
    }
}

const paramsBrand = new WeakSet();
const iteratorBrand = new WeakSet();
class URLSearchParamsIterator {
    constructor(params, kind) {
        iteratorBrand.add(this);
        this.params = params;
        this.kind = kind;
        this.index = 0;
    }
    next() {
        if (!iteratorBrand.has(this))
            throw typeError(
                "ERR_INVALID_THIS",
                'Value of "this" must be of type URLSearchParamsIterator'
            );
        const pair = this.params._pairs[this.index];
        if (!pair) return { value: undefined, done: true };
        this.index++;
        return { value: this.kind === "entries" ? pair.slice() : pair[this.kind], done: false };
    }
    [Symbol.iterator]() {
        return this;
    }
}

class URLSearchParams {
    constructor(init) {
        paramsBrand.add(this);
        markedUncloneable.add(this);
        this._pairs = [];
        this._owner = null;
        if (init === undefined) return;
        if (init === null || (typeof init !== "object" && typeof init !== "function")) {
            this._resetFromSearch(string(init));
            return;
        }
        const iterator = init[Symbol.iterator];
        if (iterator != null) {
            if (typeof iterator !== "function")
                throw typeError("ERR_ARG_NOT_ITERABLE", "Query pairs must be iterable");
            for (const pair of init) {
                const values =
                    pair !== null &&
                    (typeof pair === "object" || typeof pair === "function") &&
                    typeof pair[Symbol.iterator] === "function"
                        ? Array.from(pair)
                        : [];
                if (values.length !== 2) {
                    throw typeError(
                        "ERR_INVALID_TUPLE",
                        "Each query pair must be an iterable [name, value] tuple"
                    );
                }
                this._pairs.push([string(values[0]), string(values[1])]);
            }
            return;
        }
        for (const key of Reflect.ownKeys(init)) {
            if (Object.prototype.propertyIsEnumerable.call(init, key))
                this._pairs.push([string(key), string(init[key])]);
        }
    }

    _resetFromSearch(search) {
        const input = search.startsWith("?") ? search.slice(1) : search;
        const parsed = native.url_params_parse(input);
        this._pairs = [];
        for (const pair of parsed) this._pairs.push([pair[0], pair[1]]);
    }

    _changed() {
        if (this._owner) this._owner._syncSearchFromParams();
    }

    get size() {
        checkParams(this);
        return this._pairs.length;
    }

    append(name, value) {
        checkParams(this, arguments.length, 2);
        this._pairs.push([string(name), string(value)]);
        this._changed();
    }

    delete(name, value) {
        checkParams(this, arguments.length, 1);
        name = string(name);
        const hasValue = value !== undefined;
        if (hasValue) value = string(value);
        this._pairs = this._pairs.filter((pair) => {
            if (pair[0] !== name) return true;
            if (!hasValue) return false;
            return pair[1] !== value;
        });
        this._changed();
    }

    get(name) {
        checkParams(this, arguments.length, 1);
        name = string(name);
        for (const pair of this._pairs) if (pair[0] === name) return pair[1];
        return null;
    }

    getAll(name) {
        checkParams(this, arguments.length, 1);
        name = string(name);
        return this._pairs.filter((pair) => pair[0] === name).map((pair) => pair[1]);
    }

    has(name, value) {
        checkParams(this, arguments.length, 1);
        name = string(name);
        const hasValue = value !== undefined;
        if (hasValue) value = string(value);
        return this._pairs.some((pair) => pair[0] === name && (!hasValue || pair[1] === value));
    }

    set(name, value) {
        checkParams(this, arguments.length, 2);
        name = string(name);
        value = string(value);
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
        checkParams(this);
        this._pairs.sort((left, right) => {
            if (left[0] < right[0]) return -1;
            if (left[0] > right[0]) return 1;
            return 0;
        });
        this._changed();
    }

    forEach(callback, thisArg) {
        checkParams(this);
        if (typeof callback !== "function")
            throw typeError(
                "ERR_INVALID_ARG_TYPE",
                'The "callback" argument must be of type function. Received ' + String(callback)
            );
        for (const [name, value] of this._pairs.slice()) {
            callback.call(thisArg, value, name, this);
        }
    }

    entries() {
        checkParams(this);
        return new URLSearchParamsIterator(this, "entries");
    }

    keys() {
        checkParams(this);
        return new URLSearchParamsIterator(this, 0);
    }

    values() {
        checkParams(this);
        return new URLSearchParamsIterator(this, 1);
    }

    [Symbol.iterator]() {
        return this.entries();
    }

    toString() {
        checkParams(this);
        return native.url_params_serialize(this._pairs);
    }
}

const parsedUrl = Symbol();
class URL {
    #data;
    #params;

    constructor(input, base) {
        requireUrl(arguments.length);
        const parsed = input === parsedUrl ? base : parseUrl(input, base);
        markedUncloneable.add(this);
        this.#params = new URLSearchParams();
        this.#params._owner = this;
        this.#set(parsed);
    }

    #set(parsed) {
        this.#data = parsed;
        this.#params._resetFromSearch(parsed.search);
    }

    #update(component, value) {
        const href = native.url_update(this.#data.href, component, string(value));
        this.#set(parseUrl(href));
    }

    _syncSearchFromParams() {
        const href = native.url_update(this.#data.href, "search", this.#params.toString());
        this.#set(parseUrl(href));
    }

    get href() {
        return this.#data.href;
    }
    set href(value) {
        this.#set(parseUrl(value));
    }
    get origin() {
        return this.#data.origin;
    }
    get protocol() {
        return this.#data.protocol;
    }
    set protocol(value) {
        this.#update("protocol", value);
    }
    get username() {
        return this.#data.username;
    }
    set username(value) {
        this.#update("username", value);
    }
    get password() {
        return this.#data.password;
    }
    set password(value) {
        this.#update("password", value);
    }
    get host() {
        return this.#data.host;
    }
    set host(value) {
        this.#update("host", value);
    }
    get hostname() {
        return this.#data.hostname;
    }
    set hostname(value) {
        this.#update("hostname", value);
    }
    get port() {
        return this.#data.port;
    }
    set port(value) {
        this.#update("port", value);
    }
    get pathname() {
        return this.#data.pathname;
    }
    set pathname(value) {
        this.#update("pathname", value);
    }
    get search() {
        return this.#data.search;
    }
    set search(value) {
        this.#update("search", value);
    }
    get hash() {
        return this.#data.hash;
    }
    set hash(value) {
        this.#update("hash", value);
    }
    get searchParams() {
        return this.#params;
    }

    toJSON() {
        return this.#data.href;
    }

    toString() {
        return this.#data.href;
    }

    static parse(input, base) {
        requireUrl(arguments.length);
        const parsed = parseUrl(input, base, true);
        return parsed ? new URL(parsedUrl, parsed) : null;
    }

    static canParse(input, base) {
        requireUrl(arguments.length);
        return parseUrl(input, base, true) !== null;
    }
}

Object.assign(URL, { createObjectURL, revokeObjectURL });
export default Object.freeze({ URL, URLSearchParams });
