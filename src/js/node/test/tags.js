import { invalidArgValue } from "../errors.js";
import { validateString, validateArray } from "../validators.js";
let warned = false;
function warn() {
    if (warned) return;
    warned = true;
    process.emitWarning(
        "Test tags is an experimental feature and might change at any time",
        "ExperimentalWarning"
    );
}
export function tags(input) {
    validateArray(input, "options.tags");
    if (input.length) warn();
    const names = new Set();
    for (let i = 0; i < input.length; i++) {
        const key = `options.tags[${i}]`,
            value = input[i];
        validateString(value, key);
        if (!value) throw invalidArgValue(key, value, "must not be empty");
        if (/[\s&|!()*]/.test(value)) throw invalidArgValue(key, value);
        if (/^(?:and|or|not)$/i.test(value))
            throw invalidArgValue(key, value, "must not be the reserved word " + value);
        names.add(value.toLowerCase());
    }
    return Object.freeze([...names]);
}
function parse(text, key) {
    validateString(text, key);
    const tokens = [...text.matchAll(/&&|\|\||[!()&|]|[^\s!()&|]+/g)];
    let index = 0;
    function error(reason) {
        const value = tokens[index];
        throw invalidArgValue(
            key,
            text,
            `${reason ?? `unexpected token '${value?.[0] ?? "EOF"}'`} at position ${value?.index ?? text.length}`
        );
    }
    function take(re) {
        if (!tokens[index] || !re.test(tokens[index][0])) return false;
        index++;
        return true;
    }
    function atom() {
        if (take(/^(?:not|!)$/i)) {
            const sub = atom();
            return (values) => !sub(values);
        }
        if (take(/^\($/)) {
            const sub = or();
            if (!take(/^\)$/)) error("expected ')'");
            return sub;
        }
        const value = tokens[index]?.[0].toLowerCase();
        if (!value || /^(?:and|or|[&|)]+)$/.test(value)) error();
        index++;
        if (!value.includes("*")) return (values) => values.includes(value);
        const pattern = new RegExp(
            "^" +
                value
                    .split("*")
                    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
                    .join(".*") +
                "$"
        );
        return (values) => values.some((tag) => pattern.test(tag));
    }
    function and() {
        const parts = [atom()];
        while (take(/^(?:and|&&)$/i)) parts.push(atom());
        return (values) => parts.every((fn) => fn(values));
    }
    function or() {
        const parts = [and()];
        while (take(/^(?:or|\|\|)$/i)) parts.push(and());
        return (values) => parts.some((fn) => fn(values));
    }
    const match = or();
    if (index !== tokens.length) error();
    return match;
}
export function tagFilters(filters, key = "options.testTagFilters") {
    if (filters === undefined) return [];
    if (typeof filters === "string") filters = [filters];
    validateArray(filters, key);
    if (filters.length) warn();
    return filters.map((text, i) => parse(text, `${key}[${i}]`));
}
