// Resolve a small expression grammar without invoking accessors, calls or coercion hooks.
const token = /\s*(?:([a-zA-Z_$][\w$]*)|(\d+n?)|(['"`])((?:\\[^\r\n]|(?!\3)[^\\\r\n])*)\3)/y;
const escapes = { n: "\n", r: "\r", t: "\t", v: "\v", f: "\f", b: "\b" };
function stringValue(match) {
    const text = match[4];
    if (match[3] === "`" && text.includes("${")) return invalid;
    if (/\\[^nrtvfb'"\\`]/.test(text)) return invalid;
    return text.replace(/\\(.)/g, (_, ch) => escapes[ch] ?? ch);
}
const invalid = Symbol("invalid");
function scalar(value) {
    return typeof value === "number" || typeof value === "string" || typeof value === "bigint";
}
function primitive(value) {
    return scalar(value) || typeof value === "boolean" || value === null;
}
export function member(source, root, property, preview) {
    // Only newly parsed records containing primitive values can be
    // displayed as a whole. A context object may have inspection hooks.
    const literals = new Set();
    let error;
    const block = preview && source.startsWith("{") && source.endsWith(";");
    let pos = 0,
        depth = 0;
    function take(value) {
        while (/\s/.test(source[pos] ?? "")) pos++;
        if (!source.startsWith(value, pos)) return false;
        pos += value.length;
        return true;
    }
    function literal() {
        const object = {};
        if (!take("}")) {
            do {
                token.lastIndex = pos;
                const key = token.exec(source);
                if (!key) return invalid;
                pos = token.lastIndex;
                const name = key[1] ?? key[2] ?? stringValue(key);
                if (name === invalid || name === "__proto__" || !take(":")) return invalid;
                const value = expression();
                if (!primitive(value)) return invalid;
                Object.defineProperty(object, name, {
                    value,
                    enumerable: true,
                    configurable: true,
                });
            } while (take(","));
            if (!take("}")) return invalid;
        }
        literals.add(object);
        return object;
    }
    function primary() {
        if (++depth > 64) return invalid;
        let result;
        if (take("(")) {
            result = expression();
            if (!take(")")) return invalid;
        } else if (preview && take("{")) result = literal();
        else if (take("[")) {
            result = [];
            if (!take("]")) {
                if (!preview) return invalid;
                const item = expression();
                if (!primitive(item) || !take("]")) return invalid;
                result.push(item);
            }
        } else {
            token.lastIndex = pos;
            const match = token.exec(source);
            if (!match) return invalid;
            pos = token.lastIndex;
            if (match[1]) result = root(match[1]);
            else if (match[2]) {
                if (/^0\d/.test(match[2])) return invalid;
                result = match[2].endsWith("n") ? BigInt(match[2].slice(0, -1)) : Number(match[2]);
            } else if (match[3]) result = stringValue(match);
            else return invalid;
        }
        while (result != null && result !== invalid) {
            const optional = take("?.");
            if (take("[")) {
                const key = expression();
                if (!scalar(key) || !take("]")) return invalid;
                result = property(result, key);
            } else if (optional || take(".")) {
                token.lastIndex = pos;
                const key = token.exec(source)?.[1];
                if (!key) return invalid;
                pos = token.lastIndex;
                result = property(result, key);
            } else if (preview && take("(")) {
                if (!primitive(result) || !take(")")) return invalid;
                const label = typeof result === "string" ? '"' + result + '"' : String(result);
                error = "TypeError: " + label + " is not a function";
                break;
            } else break;
        }
        depth--;
        return result;
    }
    function sum() {
        let left = primary();
        while (take("+")) {
            const right = primary();
            if (!scalar(left) || !scalar(right)) return invalid;
            if (
                (typeof left === "bigint" && typeof right === "number") ||
                (typeof left === "number" && typeof right === "bigint")
            ) {
                error = "TypeError: Cannot mix BigInt and number";
                return invalid;
            }
            left += right;
        }
        return left;
    }
    function expression() {
        let left = sum();
        if (take(">")) {
            const right = sum();
            if (!scalar(left) || !scalar(right)) return invalid;
            left = left > right;
        }
        if (preview && take("===")) {
            const right = sum();
            if (right === invalid || left === invalid || left === undefined || right === undefined)
                return invalid;
            left = left === right;
        }
        if (take("?")) {
            const yes = sum();
            if (!take(":")) return invalid;
            const no = sum();
            if (left === invalid || yes === invalid || no === invalid) return invalid;
            return left ? yes : no;
        }
        return left;
    }
    // Braces followed by a terminating semicolon are parsed by the REPL
    // as a statement block. A label inside it yields the expression value.
    let result;
    if (block || (preview && /^\{\s*throw\b/.test(source))) {
        take("{");
        if (!take("}")) {
            token.lastIndex = pos;
            const label = token.exec(source)?.[1];
            if (!label) return;
            pos = token.lastIndex;
            if (label !== "throw" && !take(":")) return;
            result = expression();
            if (!take("}")) return;
        }
        if (pos < source.length && source[pos] !== ";") result = expression();
    } else result = expression();
    if (preview) {
        while (result !== invalid) {
            if (take(";")) {
                if (pos === source.length) break;
            } else if (!take(",")) break;
            result = expression();
        }
        if (pos !== source.length) return;
        if (error) preview.error = error;
        preview.literal = literals.has(result);
    }
    return pos === source.length && result !== invalid ? result : undefined;
}
