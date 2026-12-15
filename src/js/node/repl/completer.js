import { builtinModules } from "../../registry.js";

function property(object, name) {
    while (object != null) {
        const descriptor = Object.getOwnPropertyDescriptor(object, name);
        if (descriptor) return descriptor.value;
        object = Object.getPrototypeOf(object);
    }
}

export function complete(line, callback) {
    const request = /require\s*\(\s*['"]([^'"]*)$/.exec(line);
    const word = request?.[1] ?? line.match(/[\w$.]*$/)[0];
    let matches;
    if (request)
        matches = builtinModules.flatMap((name) =>
            name.startsWith("node:") ? [name] : [name, "node:" + name]
        );
    else if (word.startsWith(".")) matches = Object.keys(this.commands).map((name) => "." + name);
    else {
        const parts = word.split(".");
        parts.pop();
        let object = this.context;
        for (const part of parts) object = property(object, part);
        const names = new Set();
        while (object != null) {
            for (const key of Object.getOwnPropertyNames(object)) names.add(key);
            object = Object.getPrototypeOf(object);
        }
        matches = [...names].map((name) => [...parts, name].join("."));
    }
    callback(null, [matches.filter((name) => name.startsWith(word)).sort(), word]);
}
