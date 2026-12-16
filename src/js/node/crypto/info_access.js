export function legacyAccess(text) {
    if (text == null) return undefined;
    const entries = Object.create(null);
    for (const line of text.split("\n")) {
        const colon = line.indexOf(":");
        if (colon < 0) continue;
        const value = line.slice(colon + 1);
        (entries[line.slice(0, colon)] ??= []).push(
            value.startsWith('"') ? JSON.parse(value) : value
        );
    }
    return entries;
}
