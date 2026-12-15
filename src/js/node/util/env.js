import { validateString } from "../validators.js";

export function parseEnv(content) {
    validateString(content, "content");
    const values = {};
    const lines = content.replace(/\r\n?/g, "\n").split("\n");
    for (let i = 0; i < lines.length; i++) {
        const match = /^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*)$/.exec(lines[i]);
        if (!match) continue;
        const name = match[1];
        let value = match[2];
        const quote = value[0];
        if (quote === '"' || quote === "'" || quote === "`") {
            let end = value.indexOf(quote, 1),
                j = i;
            while (end < 0 && j + 1 < lines.length) {
                const offset = value.length;
                value += "\n" + lines[++j];
                end = value.indexOf(quote, offset);
            }
            if (end >= 0) {
                value = value.slice(1, end);
                i = j;
                if (quote === '"') value = value.replace(/\\n/g, "\n");
            } else value = match[2].trimEnd();
        } else value = value.split("#", 1)[0].trimEnd();
        Object.defineProperty(values, name, {
            value,
            writable: true,
            configurable: true,
            enumerable: true,
        });
    }
    return values;
}
