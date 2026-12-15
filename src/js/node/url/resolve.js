const hierarchy = /^(?:https?|wss?|ftp|file):$/i;

function split(input) {
    const [, scheme = "", authority, path, query = "", hash = ""] =
        /^([a-z][a-z\d+.-]*:)?(?:\/\/([^/?#]*))?([^?#]*)(\?[^#]*)?(#.*)?$/is.exec(input);
    return { scheme: scheme.toLowerCase(), authority, path, query, hash };
}

function removeDots(path, rooted) {
    const absolute = path.startsWith("/");
    const parts = path.split("/");
    const result = [];
    for (let i = absolute ? 1 : 0; i < parts.length; i++) {
        const part = parts[i];
        if (part === ".") continue;
        if (part === "..") {
            if (result.length && result.at(-1) !== "..") result.pop();
            else if (!rooted && !absolute) result.push(part);
        } else result.push(part);
    }
    if (result.length && /^\.{1,2}$/.test(parts.at(-1))) result.push("");
    return (absolute ? "/" : "") + result.join("/");
}

export function resolve(from, to) {
    const base = split(String(from)),
        relative = split(String(to));
    const scheme = relative.scheme || base.scheme;
    const changed = scheme !== base.scheme;
    const special = hierarchy.test(scheme);
    let { authority, path, query, hash } = relative;
    if (changed && special && authority === undefined && scheme !== "file:") {
        const parts = path.replace(/^\/+/, "").split("/");
        authority = parts.shift();
        path = "/" + parts.join("/");
    }
    if (authority !== undefined) {
        if (
            !changed &&
            base.authority?.includes("@") &&
            !authority.includes("@") &&
            base.authority.split("@").at(-1) === authority
        )
            authority = base.authority;
    } else if (!changed) {
        authority = base.authority;
        if (!path) {
            path = base.path;
            query ||= base.query;
        } else if (!path.startsWith("/"))
            path = base.path.slice(0, base.path.lastIndexOf("/") + 1) + path;
    }
    if (scheme === "file:" && authority === undefined) authority = "";
    path = removeDots(path, Boolean(scheme || authority));
    if (authority !== undefined && (path || special) && !path.startsWith("/")) path = "/" + path;
    return scheme + (authority === undefined ? "" : "//" + authority) + path + query + hash;
}
