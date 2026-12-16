import runtime from "njs:native/runtime";
import { validateString, validateBoolean, validateObject, validateArray } from "../validators.js";
import { invalidArgType, invalidArgValue, codedError } from "../errors.js";

function definitions(options) {
    validateObject(options, "options");
    const aliases = new Map();
    for (const [name, option] of Object.entries(options)) {
        const key = "options." + name;
        validateObject(option, key);
        const { type, short, multiple = false, default: fallback } = option;
        if (type !== "string" && type !== "boolean")
            throw invalidArgType(key + ".type", "('string|boolean')", type);
        validateBoolean(multiple, key + ".multiple");
        if (short !== undefined) {
            validateString(short, key + ".short");
            if (short.length !== 1)
                throw invalidArgValue(key + ".short", short, "must be a single character");
            if (!aliases.has(short)) aliases.set(short, name);
        }
        if (fallback === undefined) continue;
        const validate = type === "string" ? validateString : validateBoolean;
        if (multiple) {
            validateArray(fallback, key + ".default");
            for (let i = 0; i < fallback.length; i++)
                validate(fallback[i], key + ".default[" + i + "]");
        } else validate(fallback, key + ".default");
    }
    return aliases;
}

export function parseArgs(config = {}) {
    validateObject(config, "config");
    const {
        strict = true,
        allowPositionals = !strict,
        allowNegative = false,
        options = {},
        tokens: collect = false,
    } = config;
    validateBoolean(strict, "strict");
    validateBoolean(allowPositionals, "allowPositionals");
    validateBoolean(allowNegative, "allowNegative");
    validateBoolean(collect, "tokens");
    const args =
        config.args === undefined
            ? process.argv.slice(runtime.inlineBuiltins ? 1 : 2)
            : config.args;
    validateArray(args, "args");
    const aliases = definitions(options);
    const values = Object.create(null),
        positionals = [],
        tokens = collect ? [] : undefined;
    const definition = (name) => (Object.hasOwn(options, name) ? options[name] : undefined);
    let terminated = false;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i],
            index = i;
        validateString(arg, "args[" + i + "]");
        if (!terminated && arg === "--") {
            terminated = true;
            tokens?.push({ kind: "option-terminator", index });
            continue;
        }
        if (terminated || arg.length < 2 || arg[0] !== "-") {
            if (!allowPositionals)
                throw codedError(
                    "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL",
                    "Unexpected argument '" +
                        arg +
                        "'. This command does not take positional arguments",
                    TypeError
                );
            positionals.push(arg);
            tokens?.push({ kind: "positional", index, value: arg });
            continue;
        }
        const long = arg[1] === "-";
        const equals = long ? arg.indexOf("=", 2) : -1;
        for (let offset = long ? 2 : 1; offset < arg.length; offset++) {
            let rawName = long ? (equals < 0 ? arg : arg.slice(0, equals)) : "-" + arg[offset];
            let name = long ? rawName.slice(2) : (aliases.get(arg[offset]) ?? arg[offset]);
            let option = definition(name),
                negative = false;
            if (long && allowNegative && name.startsWith("no-") && !option) {
                const positive = name.slice(3);
                if (definition(positive)?.type === "boolean" || !strict) {
                    name = positive;
                    option = definition(name);
                    negative = true;
                }
            }
            if (strict && !option)
                throw codedError(
                    "ERR_PARSE_ARGS_UNKNOWN_OPTION",
                    "Unknown option '" +
                        rawName +
                        "'" +
                        (allowPositionals
                            ? ". To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- " +
                              JSON.stringify(rawName)
                            : ""),
                    TypeError
                );
            let inlineValue, value;
            const string = option?.type === "string";
            if (equals >= 0 || (!long && string && offset + 1 < arg.length)) {
                value = arg.slice(long ? equals + 1 : offset + 1);
                inlineValue = true;
                if (strict && !string)
                    throw codedError(
                        "ERR_PARSE_ARGS_INVALID_OPTION_VALUE",
                        "Option '" + rawName + "' does not take an argument",
                        TypeError
                    );
            } else if (string) {
                if (i + 1 < args.length) {
                    value = args[++i];
                    inlineValue = false;
                    validateString(value, "args[" + i + "]");
                    if (strict && value.length > 1 && value.startsWith("-")) {
                        const hint =
                            "'--" + name + "=-XYZ'" + (long ? "" : " or '" + rawName + "-XYZ'");
                        throw codedError(
                            "ERR_PARSE_ARGS_INVALID_OPTION_VALUE",
                            "Option '" +
                                rawName +
                                "' argument is ambiguous.\nDid you forget to specify the option argument for '" +
                                rawName +
                                "'?\nTo specify an option argument starting with a dash use " +
                                hint +
                                ".",
                            TypeError
                        );
                    }
                } else if (strict)
                    throw codedError(
                        "ERR_PARSE_ARGS_INVALID_OPTION_VALUE",
                        "Option '" + rawName + "' argument is missing",
                        TypeError
                    );
            }
            tokens?.push({ kind: "option", name, rawName, index, value, inlineValue });
            if (name !== "__proto__") {
                const result = value ?? !negative;
                if (option?.multiple) (values[name] ??= []).push(result);
                else values[name] = result;
            }
            if (long || string) break;
        }
    }
    for (const [name, option] of Object.entries(options))
        if (name !== "__proto__" && option.default !== undefined && !Object.hasOwn(values, name))
            values[name] = option.default;
    return collect ? { values, positionals, tokens } : { values, positionals };
}
