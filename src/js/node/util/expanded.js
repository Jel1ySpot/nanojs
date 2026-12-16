import registry from "njs:native/registry";
const identifier = /^[A-Za-z_$][\w$]*$/;
const isIndex = (key) =>
    typeof key === "string" && String(key >>> 0) === key && key !== "4294967295";

export function expanded(value, options, inspect) {
    const active = new Map();
    let next = 0;
    function format(item, depth) {
        if (typeof item === "string" && item.length > 70 && item.includes("\n")) {
            const lines = item.match(/[^\n]*\n|[^\n]+$/g);
            return lines
                .map((line) => inspect(line, { ...options, compact: true }))
                .join(" +\n" + "  ".repeat(depth + 1));
        }
        if (registry.isProxy(item) && !options.showProxy) {
            let target;
            try {
                target = registry.proxyField(item, false);
            } catch (error) {
                if (error instanceof TypeError) return "<Revoked Proxy>";
                throw error;
            }
            return format(target, depth);
        }
        if (item === null || typeof item !== "object" || registry.isProxy(item)) {
            return inspect(item, { ...options, compact: true });
        }
        if (active.has(item)) {
            if (!active.get(item)) active.set(item, ++next);
            return `[Circular *${active.get(item)}]`;
        }
        if (depth > (options.depth ?? Infinity)) return "[Object]";
        active.set(item, 0);
        const result = body(item, depth);
        const ref = active.get(item);
        active.delete(item);
        return ref ? `<ref *${ref}> ${result}` : result;
    }
    function body(item, depth) {
        const child = (value) => format(value, depth + 1);
        const proto = Object.getPrototypeOf(item);
        const name = proto?.constructor?.name;
        const tag = Object.prototype.toString.call(item);
        const props = [];
        const parts = [];
        let prefix =
            proto === null ? "[Object: null prototype]" : name && name !== "Object" ? name : "";
        let open = "{",
            close = "}",
            scalar = false;
        if (tag === "[object Arguments]") prefix = "[Arguments]";
        if (tag === "[object URL]") props.push("href: " + child(item.href));
        let names = Object.keys(item);
        if (Array.isArray(item) || (ArrayBuffer.isView(item) && !(item instanceof DataView))) {
            open = "[";
            close = "]";
            if (Array.isArray(item)) prefix = name === "Array" ? "" : `${name}(${item.length})`;
            else prefix = `${name}(${item.length})` + (name === "Buffer" ? " [Uint8Array]" : "");
            let position = 0;
            const gap = (n) => {
                if (n) parts.push(`<${n} empty item${n === 1 ? "" : "s"}>`);
            };
            const limit = options.maxArrayLength ?? Infinity;
            for (const key of names) {
                if (!isIndex(key)) continue;
                if (parts.length >= limit) break;
                gap(Number(key) - position);
                parts.push(child(item[key]));
                position = Number(key) + 1;
            }
            if (parts.length >= limit && item.length > position)
                parts.push(`... ${item.length - position} more items`);
            else gap(item.length - position);
            names = names.filter((key) => !isIndex(key));
        } else if (Error.isError(item)) {
            scalar = true;
            prefix = `[${Error.prototype.toString.call(item)}]`;
            for (const key of ["cause", "errors"])
                if (Object.hasOwn(item, key) && !names.includes(key))
                    props.push(`[${key}]: ${child(item[key])}`);
        } else if (tag === "[object Date]" || tag === "[object RegExp]") {
            const date = tag === "[object Date]";
            try {
                const text = date
                    ? Number.isNaN(Date.prototype.getTime.call(item))
                        ? "Invalid Date"
                        : Date.prototype.toISOString.call(item)
                    : RegExp.prototype.toString.call(item);
                prefix = (name && name !== (date ? "Date" : "RegExp") ? name + " " : "") + text;
                scalar = true;
            } catch (error) {
                if (!(error instanceof TypeError)) throw error;
            }
        } else if (item instanceof Map || item instanceof Set) {
            prefix = `${name}(${item.size})`;
            if (item instanceof Map)
                for (const [key, val] of item) parts.push(`${child(key)} => ${child(val)}`);
            else for (const entry of item) parts.push(child(entry));
            if (options.sorted) parts.sort();
        } else if (item instanceof WeakMap || item instanceof WeakSet) {
            parts.push("<items unknown>");
        } else if (tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]") {
            const bytes = new Uint8Array(item);
            props.push(
                `[Uint8Contents]: <${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(" ")}>`,
                `byteLength: ${bytes.length}`
            );
        }
        for (const symbol of Object.getOwnPropertySymbols(item))
            if (Object.prototype.propertyIsEnumerable.call(item, symbol)) names.push(symbol);
        for (const key of names) {
            const descriptor = Object.getOwnPropertyDescriptor(item, key);
            if (!descriptor) continue;
            const label =
                typeof key === "symbol" ? String(key) : identifier.test(key) ? key : child(key);
            let text;
            if ("value" in descriptor) text = child(descriptor.value);
            else {
                const accessor = descriptor.get
                    ? descriptor.set
                        ? "Getter/Setter"
                        : "Getter"
                    : "Setter";
                text = `[${accessor}]`;
                if (options.getters && descriptor.get) {
                    try {
                        text = `[${accessor}: ${child(item[key])}]`;
                    } catch (error) {
                        text = `[${accessor}: <Inspection threw (${error.message})>]`;
                    }
                }
            }
            props.push(`${label}: ${text}`);
        }
        if (options.sorted) props.sort();
        parts.push(...props);
        if (!parts.length && scalar) return prefix;
        const start = (prefix ? prefix + " " : "") + open;
        if (!parts.length) return start + close;
        const indent = "  ".repeat(depth);
        return (
            start + "\n" + indent + "  " + parts.join(",\n" + indent + "  ") + "\n" + indent + close
        );
    }
    return format(value, 0);
}
