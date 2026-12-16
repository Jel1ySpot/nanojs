export function charLengthLeft(str, index) {
    if (index <= 0) return 0;
    if (
        (index > 1 && str.codePointAt(index - 2) >= 0x10000) ||
        str.codePointAt(index - 1) >= 0x10000
    ) {
        return 2;
    }
    return 1;
}

export function stripVTControlCharacters(text) {
    return String(text).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
}

export function codePointWidth(codePoint) {
    if (codePoint === 0) return 0;
    if (codePoint < 32 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
    if (
        (codePoint >= 0x0300 && codePoint <= 0x036f) ||
        (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
        (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
        (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
        (codePoint >= 0xfe20 && codePoint <= 0xfe2f)
    ) {
        return 0;
    }
    if (
        (codePoint >= 0x1100 && codePoint <= 0x115f) ||
        codePoint === 0x2329 ||
        codePoint === 0x232a ||
        (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
        (codePoint >= 0x3040 && codePoint <= 0xa4cf) ||
        (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
        (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
        (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
        (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
        (codePoint >= 0xff00 && codePoint <= 0xff60) ||
        (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
        (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
        (codePoint >= 0x1f900 && codePoint <= 0x1f9ff) ||
        (codePoint >= 0x20000 && codePoint <= 0x3fffd)
    ) {
        return 2;
    }
    return 1;
}

export function stringWidth(text) {
    let width = 0;
    for (const character of stripVTControlCharacters(text)) {
        width += codePointWidth(character.codePointAt(0));
    }
    return width;
}
