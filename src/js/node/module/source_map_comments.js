// Look for directives in comment tokens, not in the source text of strings,
// regular expressions, or template chunks. Template substitutions contain JS.
export function sourceDirectives(source) {
    const directives = Object.create(null);
    const token = /[\w$]+|\+\+|--|\S/g;
    const newline = /[\r\n\u2028\u2029]/g;
    if (source.startsWith("#!")) token.lastIndex = newline.exec(source)?.index ?? source.length;
    const templateDepths = [];
    let depth = 0;
    let expression = true;
    let match;
    while ((match = token.exec(source))) {
        const word = match[0];
        let i = token.lastIndex;
        if (word === "/" && (source[i] === "/" || source[i] === "*")) {
            const block = source[i] === "*";
            newline.lastIndex = i + 1;
            const end = block
                ? source.indexOf("*/", i + 1)
                : (newline.exec(source)?.index ?? source.length);
            if (end < 0) break;
            if (source[i + 1] === "#" || source[i + 1] === "@") {
                const directive = /^[ \t]*(source(?:Mapping)?URL)=(\S+)[ \t]*$/.exec(
                    source.slice(i + 2, end)
                );
                if (directive) directives[directive[1]] = directive[2];
            }
            token.lastIndex = end + (block ? 2 : 1);
            continue;
        }
        if (word === "`" || (word === "}" && templateDepths.at(-1) === depth)) {
            if (word === "}") templateDepths.pop();
            expression = false;
            while (i < source.length) {
                const char = source[i++];
                if (char === "\\") i++;
                else if (char === "`") break;
                else if (char === "$" && source[i] === "{") {
                    templateDepths.push(depth);
                    expression = true;
                    i++;
                    break;
                }
            }
            token.lastIndex = i;
            continue;
        }
        if (word === '"' || word === "'" || (word === "/" && expression)) {
            let inClass = false;
            while (i < source.length) {
                const char = source[i++];
                if (char === "\\") i++;
                else if (char === word && !inClass) break;
                else if (word === "/") {
                    if (char === "[") inClass = true;
                    else if (char === "]") inClass = false;
                    else if (char === "\n" || char === "\r") break;
                }
            }
            token.lastIndex = i;
            expression = false;
            continue;
        }
        if (word === "{") depth++;
        if (word === "}") depth--;
        expression =
            /^(?:[({\[=,:;!?&|+*%~^<>\/-]|return|throw|case|typeof|void|delete|yield|await|in|of|instanceof)$/.test(
                word
            );
    }
    return directives;
}
