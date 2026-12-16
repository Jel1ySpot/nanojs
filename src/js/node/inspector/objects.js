import { codedError } from "../errors.js";
import runtime from "njs:native/runtime";

export function commandError(message, code = -32000) {
    return codedError("ERR_INSPECTOR_COMMAND", `Inspector error ${code}: ${message}`);
}

export function invalidParams() {
    return commandError("Invalid parameters", -32602);
}

let nextId = 0;
export class Objects {
    #objects = new Map();
    #exception = 0;
    describe(value, group, byValue = false) {
        const type = typeof value;
        if (value === null) return { type, subtype: "null", value };
        if (type === "undefined") return { type };
        if (type === "string" || type === "boolean") return { type, value };
        if (type === "number" || type === "bigint") {
            const description =
                type === "bigint" ? value + "n" : Object.is(value, -0) ? "-0" : String(value);
            return Number.isFinite(value) && !Object.is(value, -0)
                ? { type, value, description }
                : { type, unserializableValue: description, description };
        }
        if (byValue) {
            if (type !== "object") throw commandError("Object couldn't be returned by value");
            try {
                return { type, value: JSON.parse(JSON.stringify(value)) };
            } catch (error) {
                throw commandError(error.message);
            }
        }
        const objectId = String(++nextId);
        const result = { type, objectId };
        if (type === "symbol") result.description = String(value);
        else if (runtime.isProxy(value))
            Object.assign(result, { subtype: "proxy", className: "Object", description: "Proxy" });
        else if (type === "function")
            Object.assign(result, {
                className: "Function",
                description: Function.prototype.toString.call(value),
            });
        else if (Array.isArray(value))
            Object.assign(result, {
                subtype: "array",
                className: "Array",
                description: `Array(${value.length})`,
            });
        else if (Error.isError(value)) {
            result.subtype = "error";
            result.className = value.name;
            result.description = Error.prototype.toString.call(value);
        } else {
            result.className = "Object";
            const proto = Object.getPrototypeOf(value);
            if (proto && !runtime.isProxy(proto)) {
                const ctor = Object.getOwnPropertyDescriptor(proto, "constructor")?.value;
                if (typeof ctor === "function" && !runtime.isProxy(ctor))
                    result.className =
                        Object.getOwnPropertyDescriptor(ctor, "name")?.value || "Object";
            }
            result.description = result.className;
        }
        this.#objects.set(objectId, { value, group });
        return result;
    }
    exception(error, group) {
        const result = this.describe(error, group);
        return {
            result,
            exceptionDetails: {
                exceptionId: ++this.#exception,
                text: "Uncaught",
                exception: result,
            },
        };
    }
    #lookup(id) {
        if (typeof id !== "string") throw invalidParams();
        const entry = this.#objects.get(id);
        if (!entry) throw commandError("Invalid remote object id");
        return entry;
    }
    release(id) {
        this.#lookup(id);
        this.#objects.delete(id);
    }
    releaseGroup(name) {
        if (typeof name !== "string") throw invalidParams();
        for (const [id, entry] of this.#objects) if (entry.group === name) this.#objects.delete(id);
    }
    properties({ objectId, ownProperties, accessorPropertiesOnly, nonIndexedPropertiesOnly }) {
        const { value, group } = this.#lookup(objectId);
        if (typeof value === "symbol") throw commandError("Value is not an object");
        const result = [];
        const seen = new Set();
        for (let obj = value; obj; obj = Object.getPrototypeOf(obj)) {
            if (runtime.isProxy(obj)) throw commandError("Cannot inspect proxy properties");
            for (const key of Reflect.ownKeys(obj)) {
                if (seen.has(key)) continue;
                seen.add(key);
                if (
                    nonIndexedPropertiesOnly &&
                    typeof key === "string" &&
                    /^(0|[1-9]\d*)$/.test(key)
                )
                    continue;
                const desc = Object.getOwnPropertyDescriptor(obj, key);
                if (!desc || (accessorPropertiesOnly && "value" in desc)) continue;
                const prop = {
                    name: String(key),
                    configurable: desc.configurable,
                    enumerable: desc.enumerable,
                    isOwn: obj === value,
                };
                if (typeof key === "symbol") prop.symbol = this.describe(key, group);
                if ("value" in desc) {
                    prop.value = this.describe(desc.value, group);
                    prop.writable = desc.writable;
                } else {
                    prop.get = this.describe(desc.get, group);
                    prop.set = this.describe(desc.set, group);
                }
                result.push(prop);
            }
            if (ownProperties) break;
        }
        return {
            result,
            internalProperties: [
                {
                    name: "[[Prototype]]",
                    value: this.describe(Object.getPrototypeOf(value), group),
                },
            ],
        };
    }
}
