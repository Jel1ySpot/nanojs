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
    return String(value).toWellFormed();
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

const paramsBrand = new WeakMap();
const custom = Symbol.for("nodejs.util.inspect.custom");
function inspectList(name, parts, options) {
    const flat = parts.join(", ");
    const separator = flat.length + name.length + 5 > options.breakLength ? "\n  " : " ";
    return name + " {" + separator + parts.join("," + separator) + " }";
}
const iteratorBrand = new WeakSet();
class URLSearchParamsIterator {
    constructor(params, kind) {
        iteratorBrand.add(this);
        this.params = params;
        this.kind = kind;
        this.index = 0;
    }
    [custom](depth, options, inspect) {
        if (!iteratorBrand.has(this))
            throw typeError(
                "ERR_INVALID_THIS",
                'Value of "this" must be of type URLSearchParamsIterator'
            );
        const parts = paramsBrand
            .get(this.params)
            .pairs.slice(this.index)
            .map((pair) => inspect(this.kind === "entries" ? pair : pair[this.kind]));
        return inspectList("URLSearchParams Iterator", parts, options);
    }
    next() {
        if (!iteratorBrand.has(this))
            throw typeError(
                "ERR_INVALID_THIS",
                'Value of "this" must be of type URLSearchParamsIterator'
            );
        const pair = paramsBrand.get(this.params).pairs[this.index];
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
        paramsBrand.set(this, { pairs: [], owner: null });
        markedUncloneable.add(this);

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
                paramsBrand.get(this).pairs.push([string(values[0]), string(values[1])]);
            }
            return;
        }
        const fields = new Map();
        for (const key of Reflect.ownKeys(init)) {
            if (Object.prototype.propertyIsEnumerable.call(init, key))
                fields.set(string(key), string(init[key]));
        }
        paramsBrand.get(this).pairs = Array.from(fields);
    }

    _resetFromSearch(search) {
        const input = search.startsWith("?") ? search.slice(1) : search;
        const parsed = native.url_params_parse(input);
        paramsBrand.get(this).pairs = [];
        for (const pair of parsed) paramsBrand.get(this).pairs.push([pair[0], pair[1]]);
    }

    _changed() {
        if (paramsBrand.get(this).owner) paramsBrand.get(this).owner._syncSearchFromParams();
    }

    get size() {
        checkParams(this);
        return paramsBrand.get(this).pairs.length;
    }

    append(name, value) {
        checkParams(this, arguments.length, 2);
        paramsBrand.get(this).pairs.push([string(name), string(value)]);
        this._changed();
    }

    delete(name, value) {
        checkParams(this, arguments.length, 1);
        name = string(name);
        const hasValue = value !== undefined;
        if (hasValue) value = string(value);
        paramsBrand.get(this).pairs = paramsBrand.get(this).pairs.filter((pair) => {
            if (pair[0] !== name) return true;
            if (!hasValue) return false;
            return pair[1] !== value;
        });
        this._changed();
    }

    get(name) {
        checkParams(this, arguments.length, 1);
        name = string(name);
        for (const pair of paramsBrand.get(this).pairs) if (pair[0] === name) return pair[1];
        return null;
    }

    getAll(name) {
        checkParams(this, arguments.length, 1);
        name = string(name);
        return paramsBrand
            .get(this)
            .pairs.filter((pair) => pair[0] === name)
            .map((pair) => pair[1]);
    }

    has(name, value) {
        checkParams(this, arguments.length, 1);
        name = string(name);
        const hasValue = value !== undefined;
        if (hasValue) value = string(value);
        return paramsBrand
            .get(this)
            .pairs.some((pair) => pair[0] === name && (!hasValue || pair[1] === value));
    }

    set(name, value) {
        checkParams(this, arguments.length, 2);
        name = string(name);
        value = string(value);
        let replaced = false;
        const next = [];
        for (const pair of paramsBrand.get(this).pairs) {
            if (pair[0] !== name) {
                next.push(pair);
            } else if (!replaced) {
                next.push([name, value]);
                replaced = true;
            }
        }
        if (!replaced) next.push([name, value]);
        paramsBrand.get(this).pairs = next;
        this._changed();
    }

    sort() {
        checkParams(this);
        paramsBrand.get(this).pairs.sort((left, right) => {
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
        for (let index = 0; index < paramsBrand.get(this).pairs.length; index++) {
            const [name, value] = paramsBrand.get(this).pairs[index];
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

    [custom](depth, options, inspect) {
        checkParams(this);
        if (options.depth < 0) return "[Object]";
        if (!this.size) return "URLSearchParams {}";
        return inspectList(
            "URLSearchParams",
            paramsBrand.get(this).pairs.map(([k, v]) => inspect(k) + " => " + inspect(v)),
            options
        );
    }

    toString() {
        checkParams(this);
        return native.url_params_serialize(paramsBrand.get(this).pairs);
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
        paramsBrand.get(this.#params).owner = this;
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
        if (!(#data in this)) throw new TypeError("Receiver must be an instance of class URL");
        return this.#data.href;
    }
    set href(value) {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        this.#set(parseUrl(value));
    }
    get origin() {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        return this.#data.origin;
    }
    get protocol() {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        return this.#data.protocol;
    }
    set protocol(value) {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        this.#update("protocol", value);
    }
    get username() {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        return this.#data.username;
    }
    set username(value) {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        this.#update("username", value);
    }
    get password() {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        return this.#data.password;
    }
    set password(value) {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        this.#update("password", value);
    }
    get host() {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        return this.#data.host;
    }
    set host(value) {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        this.#update("host", value);
    }
    get hostname() {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        return this.#data.hostname;
    }
    set hostname(value) {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        this.#update("hostname", value);
    }
    get port() {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        return this.#data.port;
    }
    set port(value) {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        this.#update("port", value);
    }
    get pathname() {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        return this.#data.pathname;
    }
    set pathname(value) {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        this.#update("pathname", value);
    }
    get search() {
        if (!(#data in this)) throw new TypeError("Receiver must be an instance of class URL");
        return this.#data.search;
    }
    set search(value) {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        this.#update("search", value);
    }
    get hash() {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        return this.#data.hash;
    }
    set hash(value) {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        this.#update("hash", value);
    }
    get searchParams() {
        if (!(#data in this))
            throw new TypeError(
                "Cannot read private member #context from an object whose class did not declare it"
            );
        return this.#params;
    }

    toJSON() {
        if (!(#data in this)) throw new TypeError("Receiver must be an instance of class URL");
        return this.#data.href;
    }

    toString() {
        if (!(#data in this)) throw new TypeError("Receiver must be an instance of class URL");
        return this.#data.href;
    }

    [custom](depth, options, inspect) {
        if (!(#data in this))
            throw typeError("ERR_INVALID_THIS", 'Value of "this" must be of type URL');
        const name = this.constructor.name;
        if (depth > options.depth) return name + " {}";
        const parts = [
            "href",
            "origin",
            "protocol",
            "username",
            "password",
            "host",
            "hostname",
            "port",
            "pathname",
            "search",
            "searchParams",
            "hash",
        ].map((key) => key + ": " + inspect(this[key]));
        if (options.showHidden) {
            const { href, protocol, username, password, hostname, port } = this;
            const first = protocol.length + (href.startsWith("//", protocol.length) ? 2 : 0);
            const auth = Boolean(username || password);
            const host = first + username.length + (password ? 1 + password.length : 0);
            const end = host + Number(auth) + hostname.length;
            const hash = href.indexOf("#"),
                search = href.indexOf("?");
            const missing = 0xffffffff;
            const schemes = { "http:": 0, "https:": 2, "ws:": 3, "ftp:": 4, "wss:": 5, "file:": 6 };
            const fields = {
                href,
                protocol_end: protocol.length,
                username_end: first + username.length,
                host_start: host,
                host_end: end,
                pathname_start: end + (port ? 1 + port.length : 0),
                search_start: search < 0 || (hash >= 0 && search > hash) ? missing : search,
                hash_start: hash < 0 ? missing : hash,
                port: port ? Number(port) : missing,
                scheme_type: schemes[protocol] ?? 1,
            };
            const lines = Object.entries(fields).map(([key, value]) => key + ": " + inspect(value));
            lines.push("[hasPort]: [Getter]", "[hasSearch]: [Getter]", "[hasHash]: [Getter]");
            parts.push("Symbol(context): URLContext {\n    " + lines.join(",\n    ") + "\n  }");
        }
        return name + " {\n  " + parts.join(",\n  ") + "\n}";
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

Object.defineProperty(URLSearchParams.prototype, Symbol.iterator, {
    value: URLSearchParams.prototype.entries,
    configurable: true,
    writable: true,
});
for (const ctor of [URL, URLSearchParams, URLSearchParamsIterator]) {
    const prototype = ctor.prototype;
    Object.defineProperty(prototype, Symbol.toStringTag, {
        value: ctor === URLSearchParamsIterator ? "URLSearchParams Iterator" : ctor.name,
        configurable: true,
    });
    for (const key of Object.getOwnPropertyNames(prototype))
        if (key !== "constructor" && !key.startsWith("_"))
            Object.defineProperty(prototype, key, { enumerable: true });
}
Object.assign(URL, { createObjectURL, revokeObjectURL });
export default Object.freeze({ URL, URLSearchParams });
