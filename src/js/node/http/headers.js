import { codedError, invalidArgValue } from "../errors.js";
import { validateObject, validateOneOf } from "../validators.js";

export function earlyHints(hints) {
    validateObject(hints, "hints");
    if (hints.link == null) return;
    const links = Array.isArray(hints.link) ? hints.link : [hints.link];
    if (!links.length) return;
    for (const link of links)
        if (
            typeof link !== "string" ||
            !/^<[^<>\r\n]*>(?:;\s*[^;=\s]+(?:=(?:"[^"\r\n]*"|[^;\s]+))?)*$/.test(link)
        )
            throw invalidArgValue(
                "hints",
                link,
                'must be an array or string of format "</styles.css>; rel=preload; as=style"'
            );
    const { link, ...others } = hints;
    return { Link: links.join(", "), ...others };
}
export const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export const INVALID_HEADER_CHARS = /[^\t\x20-\x7e\x80-\xff]/;
export const RELAXED_INVALID_CHARS = /[\x00\r\n\u0100-\uffff]/;

export function isValidHeaderName(name) {
    return typeof name === "string" && TOKEN.test(name);
}

export function validateHeaderName(name, label = "Header name") {
    if (!isValidHeaderName(name))
        throw codedError(
            "ERR_INVALID_HTTP_TOKEN",
            label + ' must be a valid HTTP token ["' + String(name) + '"]',
            TypeError
        );
}

export function isValidHeaderValue(value, options = undefined) {
    let invalid = INVALID_HEADER_CHARS;
    if (options !== undefined) {
        validateObject(options, "options");
        const mode = options.httpValidation;
        if (mode !== undefined)
            validateOneOf(mode, "options.httpValidation", ["strict", "relaxed"]);
        if (mode === "relaxed") invalid = RELAXED_INVALID_CHARS;
    }
    return value !== undefined && typeof value !== "symbol" && !invalid.test(value);
}

export function checkInvalidHeaderChar(value, relaxed = false) {
    return (relaxed ? RELAXED_INVALID_CHARS : INVALID_HEADER_CHARS).test(value);
}

export function validateHeaderValue(name, value) {
    validateOutgoingValue(name, value, false);
}

export function validateOutgoingValue(name, value, relaxed) {
    if (value === undefined)
        throw codedError(
            "ERR_HTTP_INVALID_HEADER_VALUE",
            'Invalid value "undefined" for header "' + name + '"',
            TypeError
        );
    if (checkInvalidHeaderChar(value, relaxed))
        throw codedError(
            "ERR_INVALID_CHAR",
            'Invalid character in header content ["' + name + '"]',
            TypeError
        );
}
