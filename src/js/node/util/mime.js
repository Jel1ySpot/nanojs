import { codedError } from "../errors.js";
const MIME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MIME_QUOTED = /^[\t\u0020-\u007e\u0080-\u00ff]*$/;

function mimeSyntax(field, input, at) {
    const suffix = at === undefined ? "" : " at " + at;
    return codedError(
        "ERR_INVALID_MIME_SYNTAX",
        "The MIME syntax for " + field + " in " + JSON.stringify(input) + " is invalid" + suffix,
        TypeError
    );
}
function parseParameters(source, offset, params) {
    while (offset < source.length) {
        offset++;
        while (offset < source.length && /[\t\n\r ]/.test(source[offset])) offset++;
        const start = offset;
        while (offset < source.length && source[offset] !== "=" && source[offset] !== ";") offset++;
        if (source[offset] !== "=") continue;
        const name = source.slice(start, offset++);
        let value = "";
        if (source[offset] === '"') {
            offset++;
            while (offset < source.length) {
                const ch = source[offset++];
                if (ch === '"') break;
                if (ch === "\\" && offset < source.length) value += source[offset++];
                else value += ch;
            }
            while (offset < source.length && source[offset] !== ";") offset++;
        } else {
            const from = offset;
            while (offset < source.length && source[offset] !== ";") offset++;
            value = source.slice(from, offset).replace(/[\t\r\n ]+$/, "");
            if (!value) continue;
        }
        if (MIME_TOKEN.test(name) && MIME_QUOTED.test(value) && !params.has(name))
            params.set(name, value);
    }
}
function serializeMimeParamValue(value) {
    if (value !== "" && MIME_TOKEN.test(value)) return value;
    return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

export class MIMEParams {
    constructor() {
        this._params = new Map();
    }

    _validateName(name) {
        const value = String(name).toLowerCase();
        if (!MIME_TOKEN.test(value)) throw mimeSyntax("a parameter name", String(name));
        return value;
    }

    _validateValue(value) {
        const text = String(value);
        if (!MIME_QUOTED.test(text)) throw mimeSyntax("a parameter value", text, 1);
        return text;
    }

    get(name) {
        const value = this._params.get(String(name).toLowerCase());
        return value === undefined ? null : value;
    }

    has(name) {
        return this._params.has(String(name).toLowerCase());
    }

    set(name, value) {
        this._params.set(this._validateName(name), this._validateValue(value));
    }

    delete(name) {
        this._params.delete(String(name).toLowerCase());
    }

    entries() {
        return this._params.entries();
    }

    keys() {
        return this._params.keys();
    }

    values() {
        return this._params.values();
    }

    [Symbol.iterator]() {
        return this._params[Symbol.iterator]();
    }

    toString() {
        const parts = [];
        for (const [name, value] of this._params) {
            parts.push(name + "=" + serializeMimeParamValue(value));
        }
        return parts.join(";");
    }

    toJSON() {
        return this.toString();
    }
}

export class MIMEType {
    static parse(input) {
        const source = String(input);
        try {
            return new MIMEType(source);
        } catch (error) {
            if (error.code === "ERR_INVALID_MIME_SYNTAX") return null;
            throw error;
        }
    }
    constructor(input) {
        this._type = "";
        this._subtype = "";
        this._params = new MIMEParams();

        const source = String(input);
        const offset = source.indexOf(";");
        const essence = (offset < 0 ? source : source.slice(0, offset)).replace(
            /^[\t\n\r ]+|[\t\n\r ]+$/g,
            ""
        );
        const slash = essence.indexOf("/");
        if (slash <= 0 || slash === essence.length - 1) {
            const field = slash < 0 || slash === 0 ? "a type" : "a subtype";
            throw mimeSyntax(field, source, slash < 0 ? undefined : slash);
        }
        const type = essence.slice(0, slash);
        const subtype = essence.slice(slash + 1);
        if (!MIME_TOKEN.test(type)) throw mimeSyntax("a type", source);
        if (!MIME_TOKEN.test(subtype)) throw mimeSyntax("a subtype", source, slash + 1);
        this._type = type.toLowerCase();
        this._subtype = subtype.toLowerCase();

        if (offset !== -1) parseParameters(source, offset, this._params);
    }

    get type() {
        return this._type;
    }

    set type(value) {
        const text = String(value);
        if (!MIME_TOKEN.test(text)) throw mimeSyntax("a type", text);
        this._type = text.toLowerCase();
    }

    get subtype() {
        return this._subtype;
    }

    set subtype(value) {
        const text = String(value);
        if (!MIME_TOKEN.test(text)) throw mimeSyntax("a subtype", text);
        this._subtype = text.toLowerCase();
    }

    get essence() {
        return this._type + "/" + this._subtype;
    }

    get params() {
        return this._params;
    }

    toString() {
        const params = this._params.toString();
        return params === "" ? this.essence : this.essence + ";" + params;
    }

    toJSON() {
        return this.toString();
    }
}
