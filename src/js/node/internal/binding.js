import { getBuiltin, isBuiltin } from "../../registry.js";

const bindings = new Map();

export function getBinding(name) {
    const key = String(name);
    if (bindings.has(key)) return bindings.get(key);
    let value;
    switch (key) {
        case "constants":
            value = {};
            for (const id of ["os", "fs", "crypto", "zlib"])
                if (isBuiltin(id)) value[id] = getBuiltin(id).constants;
            Object.freeze(value);
            break;
        case "buffer": {
            const { kMaxLength, kStringMaxLength } = getBuiltin("buffer");
            value = { kMaxLength, kStringMaxLength };
            break;
        }
        case "uv": {
            const { getSystemErrorName, getSystemErrorMap } = getBuiltin("util");
            value = { errname: getSystemErrorName, getErrorMap: getSystemErrorMap };
            for (const [code, [id]] of getSystemErrorMap()) value["UV_" + id] = code;
            break;
        }
        default:
            throw new Error("No such module: " + key);
    }
    bindings.set(key, value);
    return value;
}
