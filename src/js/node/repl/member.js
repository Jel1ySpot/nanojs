// Resolve a small expression grammar without invoking accessors, calls or coercion hooks.
const token = /\s*(?:([a-zA-Z_$][\w$]*)|(\d+)|(['"`])([^'"`\\]*)\3|(\?\.|[.\[\]()+>?:]))/y;
const invalid = Symbol("invalid");
function scalar(value) {
    return typeof value === "number" || typeof value === "string";
}
export function member(source, root, property) {
    let pos = 0,
        depth = 0;
    function take(value) {
        while (/\s/.test(source[pos] ?? "")) pos++;
        if (!source.startsWith(value, pos)) return false;
        pos += value.length;
        return true;
    }
    function primary() {
        if (++depth > 64) return invalid;
        let result;
        if (take("(")) {
            result = expression();
            if (!take(")")) return invalid;
        } else if (take("[]")) result = [];
        else {
            token.lastIndex = pos;
            const match = token.exec(source);
            if (!match) return invalid;
            pos = token.lastIndex;
            if (match[1]) result = root(match[1]);
            else if (match[2]) result = Number(match[2]);
            else if (match[3] && !match[4].includes("${")) result = match[4];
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
        if (take("?")) {
            const yes = sum();
            if (!take(":")) return invalid;
            const no = sum();
            if (left === invalid || yes === invalid || no === invalid) return invalid;
            return left ? yes : no;
        }
        return left;
    }
    const result = expression();
    return pos === source.length && result !== invalid ? result : undefined;
}
