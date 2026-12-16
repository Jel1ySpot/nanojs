import std from "njs:native/std";
import { path } from "../../core.js";
import url from "../url.js";
import { codedError } from "../errors.js";

function invalid(message) {
    throw codedError("ERR_PACKAGE_MAP_INVALID", message);
}
function record(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function loadMap(filename) {
    const file = std.fs.realpathSync(path.resolve(filename));
    const base = path.dirname(file);
    let data;
    try {
        data = JSON.parse(std.fs.readTextFileSync(file));
    } catch (error) {
        if (error instanceof SyntaxError) invalid("Cannot parse " + file + ": " + error.message);
        throw error;
    }
    if (!record(data?.packages)) invalid("Expected a packages object in " + file);
    const byId = new Map(),
        byPath = new Map();
    for (const [id, config] of Object.entries(data.packages)) {
        if (!record(config) || typeof config.url !== "string" || !config.url)
            invalid("Missing package URL for " + id);
        const target = config.url;
        if (
            !path.isAbsolute(target) &&
            /^[a-z][a-z0-9+.-]*:/i.test(target) &&
            !target.startsWith("file:")
        )
            invalid("unsupported URL scheme in " + target);
        const dir = path.resolve(
            base,
            target.startsWith("file:") ? url.fileURLToPath(target) : target
        );
        if (byPath.has(dir))
            invalid("Duplicate package URLs for " + byPath.get(dir).id + " and " + id + ": " + dir);
        const dependencies = config.dependencies ?? {};
        if (!record(dependencies)) invalid("Invalid dependencies for " + id);
        const entry = { id, dir, dependencies };
        byPath.set(dir, entry);
        byId.set(id, entry);
    }
    for (const pkg of byId.values())
        for (const dep of Object.values(pkg.dependencies))
            if (!byId.has(dep)) invalid("Unknown dependency " + dep + " in " + pkg.id);
    return function lookup(directory, name) {
        let dir = directory;
        for (;;) {
            const owner = byPath.get(dir);
            if (owner)
                return Object.hasOwn(owner.dependencies, name)
                    ? byId.get(owner.dependencies[name]).dir
                    : undefined;
            const parent = path.dirname(dir);
            if (parent === dir)
                throw codedError(
                    "ERR_PACKAGE_MAP_EXTERNAL_FILE",
                    "Cannot resolve " +
                        name +
                        " from " +
                        directory +
                        ": file is not within any package defined in " +
                        file
                );
            dir = parent;
        }
    };
}
