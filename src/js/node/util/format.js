import { displayError } from "../stack_hooks.js";
import { getSourceMapsSupport } from "../module/source_map_cache.js";
import { validateObject } from "../validators.js";
export function formatters(inspect) {
    function numeric(value, options) {
        const text = Object.is(value, -0) ? "-0" : String(value);
        const formatted =
            (options.numericSeparator ?? inspect.defaultOptions.numericSeparator) &&
            !text.includes("e")
                ? text.replace(/\B(?=(\d{3})+(?!\d))/g, "_")
                : text;
        return formatted + (typeof value === "bigint" ? "n" : "");
    }
    function formatValue(value, options) {
        if (typeof value === "string") return value;
        if (Error.isError(value) && typeof value.stack === "string") return displayError(value);
        return inspect(value, options);
    }

    function formatWithOptions(options, template, ...args) {
        validateObject(options, "inspectOptions");
        return arguments.length < 2 ? "" : formatTemplate(options, template, args);
    }

    function format(template, ...args) {
        return arguments.length === 0 ? "" : formatTemplate({}, template, args);
    }

    function formatTemplate(options, template, args) {
        if (!args.length && Error.isError(template) && !getSourceMapsSupport().enabled) {
            const stack = template.stack;
            if (typeof stack === "string") return stack;
        }
        if (typeof template !== "string") {
            const values = [template, ...args];
            return values.map((value) => formatValue(value, options)).join(" ");
        }

        if (!args.length) return template;
        let output = "";
        let argumentIndex = 0;
        for (let index = 0; index < template.length; index += 1) {
            const character = template[index];
            if (character !== "%" || index + 1 >= template.length) {
                output += character;
                continue;
            }
            const placeholder = template[index + 1];
            if (placeholder === "%") {
                output += "%";
                index += 1;
                continue;
            }
            if (argumentIndex >= args.length) {
                output += character;
                continue;
            }
            if (!"sdifjoOc".includes(placeholder)) {
                output += character;
                continue;
            }
            const value = args[argumentIndex];
            argumentIndex += 1;
            index += 1;
            switch (placeholder) {
                case "s":
                    if (typeof value === "number" || typeof value === "bigint")
                        output += numeric(value, options);
                    else if (typeof value !== "object" || value === null) output += String(value);
                    else if (
                        !(value instanceof Date) &&
                        !Array.isArray(value) &&
                        (typeof value[Symbol.toPrimitive] === "function" ||
                            (typeof value.toString === "function" &&
                                value.toString !== Object.prototype.toString))
                    )
                        output += String(value);
                    else output += inspect(value, { ...options, depth: 0, colors: false });
                    break;
                case "d":
                case "i":
                case "f": {
                    const number =
                        typeof value === "symbol"
                            ? NaN
                            : typeof value === "bigint" && placeholder !== "f"
                              ? value
                              : placeholder === "d"
                                ? Number(value)
                                : placeholder === "i"
                                  ? parseInt(value)
                                  : parseFloat(value);
                    output += numeric(number, options);
                    break;
                }
                case "j":
                    try {
                        output += JSON.stringify(value);
                    } catch (error) {
                        if (
                            !(error instanceof TypeError) ||
                            !/circular|cyclic/i.test(error.message)
                        )
                            throw error;
                        output += "[Circular]";
                    }
                    break;
                case "o": {
                    const inspectOptions = {};
                    for (const key of Object.keys(options)) inspectOptions[key] = options[key];
                    inspectOptions.showHidden = true;
                    inspectOptions.depth = 4;
                    output += inspect(value, inspectOptions);
                    break;
                }
                case "O":
                    output += inspect(value, options);
                    break;
                case "c":
                    break;
                default:
                    output += "%" + placeholder;
            }
        }
        while (argumentIndex < args.length) {
            output += " " + formatValue(args[argumentIndex], options);
            argumentIndex += 1;
        }
        return output;
    }

    return { format, formatWithOptions };
}
