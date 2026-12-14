const nativeCall = globalThis.__njs_intl_call;
delete globalThis.__njs_intl_call;
if (typeof nativeCall !== "function") {
    throw new Error("nanojs:Intl bootstrap requires the native call bridge");
}

const IntrinsicTypeError = TypeError;
const IntrinsicRangeError = RangeError;
const IntrinsicError = Error;
const IntrinsicSyntaxError = SyntaxError;
const errorConstructors = {
    TypeError: IntrinsicTypeError,
    RangeError: IntrinsicRangeError,
    Error: IntrinsicError,
    SyntaxError: IntrinsicSyntaxError,
};

const localeSlots = new WeakMap();
const registry = Object.create(null);
const fallbackSymbol = Symbol("IntlLegacyConstructedSymbol");
const intrinsicSort = Array.prototype.sort;
const intrinsicIndexOf = Array.prototype.indexOf;
const hasOwn = Object.prototype.hasOwnProperty;

function appendArray(list, value) {
    Object.defineProperty(list, list.length, {
        value: value,
        writable: true,
        enumerable: true,
        configurable: true,
    });
}

function copyArrayPart(list, start, end) {
    const result = [];
    for (let index = start; index < end; index += 1) {
        appendArray(result, list[index]);
    }
    return result;
}

function joinArray(list, separator) {
    let result = "";
    for (let index = 0; index < list.length; index += 1) {
        if (index !== 0) result += separator;
        result += list[index];
    }
    return result;
}

function isObject(value) {
    return value !== null && (typeof value === "object" || typeof value === "function");
}

function toPrimitive(value, hint) {
    if (!isObject(value)) return value;
    const exotic = value[Symbol.toPrimitive];
    if (exotic !== undefined && exotic !== null) {
        if (typeof exotic !== "function") {
            throw new IntrinsicTypeError("Cannot convert object to primitive value");
        }
        const result = exotic.call(value, hint);
        if (isObject(result)) {
            throw new IntrinsicTypeError("Cannot convert object to primitive value");
        }
        return result;
    }
    const first = hint === "string" ? "toString" : "valueOf";
    const second = first === "toString" ? "valueOf" : "toString";
    let method = value[first];
    if (typeof method === "function") {
        const result = method.call(value);
        if (!isObject(result)) return result;
    }
    method = value[second];
    if (typeof method === "function") {
        const result = method.call(value);
        if (!isObject(result)) return result;
    }
    throw new IntrinsicTypeError("Cannot convert object to primitive value");
}

function toString(value, where) {
    if (typeof value === "symbol") {
        throw new IntrinsicTypeError("Cannot convert a Symbol value to a string");
    }
    let primitive = value;
    if (isObject(value)) {
        primitive = toPrimitive(value, "string");
        if (typeof primitive === "symbol") {
            throw new IntrinsicTypeError("Cannot convert a Symbol value to a string");
        }
    }
    return String(primitive);
}

function toObject(value, where) {
    if (value === null || value === undefined) {
        throw new IntrinsicTypeError(where + " called on null or undefined");
    }
    return Object(value);
}

// Node/V8 accepts primitive option bags (ToObject), unlike GetOptionsObject.
function options(value) {
    if (value === undefined) return Object.create(null);
    if (value === null) throw new IntrinsicTypeError("Cannot convert undefined or null to object");
    return Object(value);
}

function call(group, op, args) {
    if (typeof group !== "string" || typeof op !== "string") {
        throw new IntrinsicTypeError("Intl backend call requires string group and operation");
    }
    if (args === undefined) args = [];
    if (!Array.isArray(args)) {
        throw new IntrinsicTypeError("Intl backend arguments must be an array");
    }
    const values = [];
    for (let index = 0; index < args.length; index += 1) {
        const value = args[index];
        if (typeof value !== "string") {
            throw new IntrinsicTypeError("Intl backend arguments must be strings");
        }
        // Avoid Array.prototype numeric setters installed by hostile code.
        Object.defineProperty(values, index, {
            value: value,
            writable: true,
            enumerable: true,
            configurable: true,
        });
    }
    const response = JSON.parse(nativeCall(group, op, values));
    if (
        response !== null &&
        typeof response === "object" &&
        !Array.isArray(response) &&
        hasOwn.call(response, "$error")
    ) {
        const detail = response.$error;
        const name = detail && typeof detail.name === "string" ? detail.name : "Error";
        const message = detail && typeof detail.message === "string" ? detail.message : "";
        const constructor = errorConstructors[name] || IntrinsicError;
        throw new constructor(message);
    }
    return response;
}

function utf16Hex(value) {
    if (typeof value !== "string") {
        throw new IntrinsicTypeError("Intl text bridge requires a string");
    }
    const digits = "0123456789abcdef";
    let out = "";
    for (let index = 0; index < value.length; index += 1) {
        const unit = value.charCodeAt(index);
        out += digits[(unit >> 12) & 15];
        out += digits[(unit >> 8) & 15];
        out += digits[(unit >> 4) & 15];
        out += digits[unit & 15];
    }
    return out;
}

function stringOption(options, key, allowed, fallback, where) {
    let value = options[key];
    if (value === undefined) return fallback;
    value = toString(value, key);
    if (allowed !== undefined && intrinsicIndexOf.call(allowed, value) === -1) {
        throw new IntrinsicRangeError(
            "Value " +
                value +
                " out of range for " +
                (where === undefined ? "locale" : where) +
                " options property " +
                key
        );
    }
    return value;
}

function booleanOption(options, key, fallback) {
    const value = options[key];
    if (value === undefined) return fallback;
    return Boolean(value);
}

function numberOption(options, key, min, max, fallback) {
    let value = options[key];
    if (value === undefined) return fallback;
    value = Number(value);
    if (!Number.isFinite(value)) {
        throw new IntrinsicRangeError(
            "Value " + value + " out of range for locale options property " + key
        );
    }
    if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
        throw new IntrinsicRangeError(
            "Value " + value + " out of range for locale options property " + key
        );
    }
    return Math.floor(value);
}

const ALPHA = /^[A-Za-z]+$/;
const ALNUM = /^[A-Za-z0-9]+$/;
const DIGITS = /^[0-9]+$/;

function isLanguageSubtag(value) {
    return (
        (value.length >= 2 && value.length <= 3 && ALPHA.test(value)) ||
        (value.length >= 5 && value.length <= 8 && ALPHA.test(value))
    );
}

function isScriptSubtag(value) {
    return value.length === 4 && ALPHA.test(value);
}

function isRegionSubtag(value) {
    return (value.length === 2 && ALPHA.test(value)) || (value.length === 3 && DIGITS.test(value));
}

function isVariantSubtag(value) {
    return (
        (value.length >= 5 && value.length <= 8 && ALNUM.test(value)) ||
        (value.length === 4 && DIGITS.test(value[0]) && ALNUM.test(value))
    );
}

function isPrivateUseSubtag(value) {
    return value.length >= 1 && value.length <= 8 && ALNUM.test(value);
}

function isExtensionSubtag(value) {
    return value.length >= 2 && value.length <= 8 && ALNUM.test(value);
}

function isTypeSubtag(value) {
    return value.length >= 3 && value.length <= 8 && ALNUM.test(value);
}

function isFieldSubtag(value) {
    return value.length === 2 && ALPHA.test(value[0]) && DIGITS.test(value[1]);
}

// Structural validation per the ECMA-402 Unicode locale identifier grammar.
// Duplicate variants and repeated extension singletons are invalid; duplicate
// Unicode keywords are left to CLDR canonicalization, which keeps the first
// value (matching V8).
function isStructurallyValidLanguageTag(tag) {
    if (typeof tag !== "string" || tag.length === 0) return false;
    const subtags = tag.split("-");
    for (let index = 0; index < subtags.length; index += 1) {
        const value = subtags[index];
        if (value.length === 0 || value.length > 8 || !ALNUM.test(value)) return false;
    }

    let index = 0;
    if (!isLanguageSubtag(subtags[index])) return false;
    index += 1;
    if (index < subtags.length && isScriptSubtag(subtags[index])) index += 1;
    if (index < subtags.length && isRegionSubtag(subtags[index])) index += 1;

    const variants = Object.create(null);
    while (index < subtags.length && isVariantSubtag(subtags[index])) {
        const variant = subtags[index].toLowerCase();
        if (variants[variant]) return false;
        variants[variant] = true;
        index += 1;
    }

    const singletons = Object.create(null);
    while (index < subtags.length) {
        const singleton = subtags[index];
        if (singleton.length !== 1) return false;
        const key = singleton.toLowerCase();
        if (key === "x") {
            index += 1;
            if (index >= subtags.length) return false;
            while (index < subtags.length) {
                if (!isPrivateUseSubtag(subtags[index])) return false;
                index += 1;
            }
            return true;
        }
        if (singletons[key]) return false;
        singletons[key] = true;
        index += 1;
        if (key === "u") {
            const start = index;
            while (
                index < subtags.length &&
                subtags[index].length >= 3 &&
                subtags[index].length <= 8 &&
                ALNUM.test(subtags[index])
            ) {
                index += 1;
            }
            while (
                index < subtags.length &&
                subtags[index].length === 2 &&
                ALNUM.test(subtags[index][0]) &&
                ALPHA.test(subtags[index][1])
            ) {
                index += 1;
                while (index < subtags.length && isTypeSubtag(subtags[index])) {
                    index += 1;
                }
            }
            if (index === start) return false;
        } else if (key === "t") {
            const start = index;
            let sawField = false;
            if (index < subtags.length && isLanguageSubtag(subtags[index])) {
                index += 1;
                if (index < subtags.length && isScriptSubtag(subtags[index])) index += 1;
                if (index < subtags.length && isRegionSubtag(subtags[index])) index += 1;
                const tlangVariants = Object.create(null);
                while (index < subtags.length && isVariantSubtag(subtags[index])) {
                    const variant = subtags[index].toLowerCase();
                    if (tlangVariants[variant]) return false;
                    tlangVariants[variant] = true;
                    index += 1;
                }
            }
            while (index < subtags.length && isFieldSubtag(subtags[index])) {
                index += 1;
                sawField = true;
                let fields = 0;
                while (index < subtags.length && isTypeSubtag(subtags[index])) {
                    index += 1;
                    fields += 1;
                }
                if (fields === 0) return false;
            }
            if (index === start) return false;
            if (!sawField && index === start) return false;
        } else {
            let count = 0;
            while (index < subtags.length && isExtensionSubtag(subtags[index])) {
                index += 1;
                count += 1;
            }
            if (count === 0) return false;
        }
    }
    return true;
}

function parseLocaleTag(tag) {
    const subtags = tag.split("-");
    let index = 0;
    const state = {
        language: subtags[index++],
        script: undefined,
        region: undefined,
        variants: [],
        attributes: [],
        keywords: new Map(),
        extensionGroups: [],
        privateUse: null,
    };
    if (index < subtags.length && isScriptSubtag(subtags[index])) {
        state.script = subtags[index++];
    }
    if (index < subtags.length && isRegionSubtag(subtags[index])) {
        state.region = subtags[index++];
    }
    while (index < subtags.length && isVariantSubtag(subtags[index])) {
        appendArray(state.variants, subtags[index++]);
    }
    while (index < subtags.length) {
        const singleton = subtags[index++].toLowerCase();
        if (singleton === "x") {
            state.privateUse = copyArrayPart(subtags, index, subtags.length);
            index = subtags.length;
            break;
        }
        const parts = [];
        while (index < subtags.length && subtags[index].length >= 2) {
            appendArray(parts, subtags[index++]);
        }
        appendArray(state.extensionGroups, { singleton: singleton, parts: parts });
        if (singleton === "u") {
            let position = 0;
            while (position < parts.length && parts[position].length >= 3) {
                appendArray(state.attributes, parts[position]);
                position += 1;
            }
            while (position < parts.length) {
                const key = parts[position].toLowerCase();
                position += 1;
                const type = [];
                while (position < parts.length && parts[position].length >= 3) {
                    appendArray(type, parts[position]);
                    position += 1;
                }
                if (!state.keywords.has(key)) {
                    state.keywords.set(key, type.length ? joinArray(type, "-") : undefined);
                }
            }
        }
    }
    return state;
}

const LANGUAGE_ALIASES = {
    sh: { language: "sr", script: "Latn" },
    tl: { language: "fil" },
    cmn: { language: "zh" },
    ji: { language: "yi" },
    jw: { language: "jv" },
};

const SCRIPT_ALIASES = {
    qaai: "Zinh",
};

function canonicalizeLanguageTag(tag) {
    if (!isStructurallyValidLanguageTag(tag)) {
        throw new IntrinsicRangeError("Incorrect locale information provided");
    }
    const canonical = call("locale", "canonical", [tag]);
    if (typeof canonical !== "string") {
        throw new IntrinsicRangeError("Incorrect locale information provided");
    }
    const state = parseLocaleTag(canonical);
    const alias = LANGUAGE_ALIASES[state.language.toLowerCase()];
    if (alias !== undefined) {
        state.language = alias.language;
        if (alias.script !== undefined && state.script === undefined) {
            state.script = alias.script;
        }
    }
    if (state.script !== undefined) {
        const mapped = SCRIPT_ALIASES[state.script.toLowerCase()];
        if (mapped !== undefined) state.script = mapped;
    }
    // ICU turns a `yes` value into the boolean shorthand for every key.  ECMA
    // only treats yes as an alias for true on the collation boolean keys.
    const originalKeywords = parseLocaleTag(tag).keywords;
    const YES_TRUE_KEYS = { kb: true, kc: true, kh: true, kk: true, kn: true };
    originalKeywords.forEach(function (value, key) {
        if (value === undefined) return;
        if (!state.keywords.has(key) || state.keywords.get(key) !== undefined) {
            return;
        }
        const normalized = value.toLowerCase();
        if (normalized === "true") return;
        if (normalized === "yes" && YES_TRUE_KEYS[key]) return;
        state.keywords.set(key, normalized);
    });
    // Transformed extensions keep CLDR keyword aliases (for example
    // `m0-names` canonicalizes to `m0-prprname` in V8).
    for (let groupIndex = 0; groupIndex < state.extensionGroups.length; groupIndex += 1) {
        const group = state.extensionGroups[groupIndex];
        if (group.singleton !== "t") continue;
        const parts = group.parts;
        let position = 0;
        if (position < parts.length && isLanguageSubtag(parts[position])) {
            position += 1;
            if (position < parts.length && isScriptSubtag(parts[position])) position += 1;
            if (position < parts.length && isRegionSubtag(parts[position])) position += 1;
            const variantStart = position;
            while (position < parts.length && isVariantSubtag(parts[position])) {
                position += 1;
            }
            if (position - variantStart > 1) {
                const variants = copyArrayPart(parts, variantStart, position);
                intrinsicSort.call(variants);
                for (let index = 0; index < variants.length; index += 1) {
                    parts[variantStart + index] = variants[index];
                }
            }
        }
        const fieldStart = position;
        const fields = [];
        while (position < parts.length) {
            const key = parts[position];
            position += 1;
            const values = [key];
            while (position < parts.length && parts[position].length >= 3) {
                appendArray(values, call("locale", "type", [key, parts[position]]));
                position += 1;
            }
            appendArray(fields, values);
        }
        if (fields.length > 1) {
            intrinsicSort.call(fields, function (left, right) {
                return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0;
            });
            let cursor = fieldStart;
            for (let index = 0; index < fields.length; index += 1) {
                for (let part = 0; part < fields[index].length; part += 1) {
                    parts[cursor] = fields[index][part];
                    cursor += 1;
                }
            }
            parts.length = cursor;
        }
    }
    let rebuilt = state.language;
    if (state.script !== undefined) rebuilt += "-" + state.script;
    if (state.region !== undefined) rebuilt += "-" + state.region;
    for (let index = 0; index < state.variants.length; index += 1) {
        rebuilt += "-" + state.variants[index];
    }
    for (let index = 0; index < state.extensionGroups.length; index += 1) {
        const group = state.extensionGroups[index];
        if (group.singleton === "u") {
            rebuilt += "-u" + unicodeExtensionSuffix(state);
        } else {
            rebuilt += "-" + group.singleton;
            if (group.parts.length) rebuilt += "-" + joinArray(group.parts, "-");
        }
    }
    if (state.privateUse !== null) {
        rebuilt += "-x";
        if (state.privateUse.length) rebuilt += "-" + joinArray(state.privateUse, "-");
    }
    return rebuilt;
}

function toLength(value) {
    // ToNumber rejects BigInt and Symbol via unary plus.
    let number = +value;
    if (!(number > 0)) return 0;
    if (number === Infinity) return Number.MAX_SAFE_INTEGER;
    number = Math.floor(number);
    return number > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : number;
}

function localeSlotTag(value) {
    if (!isObject(value)) return undefined;
    const state = localeSlots.get(value);
    return state === undefined ? undefined : buildLocaleTag(state);
}

function listFromTag(value, tag) {
    const result = [];
    Object.defineProperty(result, 0, {
        value: canonicalizeLanguageTag(tag),
        writable: true,
        enumerable: true,
        configurable: true,
    });
    return result;
}

function canonicalizeLocaleList(locales) {
    if (locales === undefined) return [];
    if (typeof locales === "string") {
        // Primitive strings and Intl.Locale objects are single locales, not
        // array-like sequences.
        return listFromTag(locales, locales);
    }
    const slotTag = localeSlotTag(locales);
    if (slotTag !== undefined) {
        return listFromTag(locales, slotTag);
    }
    const object = toObject(locales, "Intl.getCanonicalLocales");
    const length = toLength(object.length);
    const seen = Object.create(null);
    const result = [];
    for (let index = 0; index < length; index += 1) {
        if (!(index in object)) continue;
        const value = object[index];
        let tag;
        if (typeof value === "string") {
            tag = value;
        } else {
            const stored = localeSlotTag(value);
            if (stored !== undefined) {
                tag = stored;
            } else if (isObject(value)) {
                tag = toString(value, "locale");
            } else {
                throw new IntrinsicTypeError("Language ID should be string or object.");
            }
        }
        const canonical = canonicalizeLanguageTag(tag);
        if (!seen[canonical]) {
            seen[canonical] = true;
            Object.defineProperty(result, result.length, {
                value: canonical,
                writable: true,
                enumerable: true,
                configurable: true,
            });
        }
    }
    return result;
}

function resolveLocale(locales, optionsValue, service) {
    const requested = canonicalizeLocaleList(locales);
    let matcher = "best fit";
    if (optionsValue !== undefined) {
        const bag = options(optionsValue);
        matcher = stringOption(bag, "localeMatcher", ["lookup", "best fit"], "best fit", service);
    }
    const args = [matcher];
    for (let index = 0; index < requested.length; index += 1) {
        Object.defineProperty(args, args.length, {
            value: requested[index],
            writable: true,
            enumerable: true,
            configurable: true,
        });
    }
    return call("locale", "resolve", args);
}

function supportedLocales(locales, optionsValue, service) {
    const requested = canonicalizeLocaleList(locales);
    if (optionsValue !== undefined) {
        const bag = options(optionsValue);
        stringOption(bag, "localeMatcher", ["lookup", "best fit"], "best fit", service);
    }
    return call("locale", "supported", requested);
}

function canonicalizeUnicodeType(key, value) {
    if (!/^[A-Za-z0-9]{3,8}(?:-[A-Za-z0-9]{3,8})*$/.test(value)) {
        throw new IntrinsicRangeError("Incorrect locale information provided");
    }
    const canonical = canonicalizeLanguageTag("und-u-" + key + "-" + value.toLowerCase());
    const parsed = parseLocaleTag(canonical);
    const mapped = parsed.keywords.get(key);
    return mapped === undefined ? value.toLowerCase() : mapped;
}

function weekdayToUValue(value) {
    const text = toString(value, "firstDayOfWeek").toLowerCase();
    // The "true" boolean value is represented as a valueless keyword.
    if (text === "true") return undefined;
    if (text.length === 1 && text >= "0" && text <= "7") {
        return ["sun", "mon", "tue", "wed", "thu", "fri", "sat", "sun"][+text];
    }
    if (!/^[a-z0-9]{3,8}(?:-[a-z0-9]{3,8})*$/.test(text)) {
        throw new IntrinsicRangeError("Incorrect locale information provided");
    }
    return text;
}

function newLocaleState(tag, optionsValue) {
    const state = parseLocaleTag(canonicalizeLanguageTag(tag));
    if (optionsValue === undefined) return state;
    const bag = options(optionsValue);

    const language = stringOption(bag, "language", undefined, undefined, "locale");
    if (language !== undefined) {
        if (!isLanguageSubtag(language)) {
            throw new IntrinsicRangeError("Incorrect locale information provided");
        }
        state.language = language.toLowerCase();
    }
    const script = stringOption(bag, "script", undefined, undefined, "locale");
    if (script !== undefined) {
        if (!isScriptSubtag(script)) {
            throw new IntrinsicRangeError("Incorrect locale information provided");
        }
        state.script = script[0].toUpperCase() + script.slice(1).toLowerCase();
    }
    const region = stringOption(bag, "region", undefined, undefined, "locale");
    if (region !== undefined) {
        if (!isRegionSubtag(region)) {
            throw new IntrinsicRangeError("Incorrect locale information provided");
        }
        state.region = region.toUpperCase();
    }

    const variantsOption = bag.variants;
    if (variantsOption !== undefined) {
        const text = toString(variantsOption, "variants");
        if (text.length === 0) {
            throw new IntrinsicRangeError("Incorrect locale information provided");
        }
        const parts = text.split("-");
        const seen = Object.create(null);
        const variants = [];
        for (let index = 0; index < parts.length; index += 1) {
            const part = parts[index];
            if (!isVariantSubtag(part)) {
                throw new IntrinsicRangeError("Incorrect locale information provided");
            }
            const canonical = part.toLowerCase();
            if (seen[canonical]) {
                throw new IntrinsicRangeError("Incorrect locale information provided");
            }
            seen[canonical] = true;
            appendArray(variants, canonical);
        }
        intrinsicSort.call(variants);
        state.variants = variants;
    }

    const calendar = stringOption(bag, "calendar", undefined, undefined, "locale");
    if (calendar !== undefined) {
        state.keywords.set("ca", canonicalizeUnicodeType("ca", calendar));
    }
    const collation = stringOption(bag, "collation", undefined, undefined, "locale");
    if (collation !== undefined) {
        state.keywords.set("co", canonicalizeUnicodeType("co", collation));
    }

    const firstDay = bag.firstDayOfWeek;
    if (firstDay !== undefined) {
        const mapped = weekdayToUValue(firstDay);
        state.keywords.set("fw", mapped);
    }

    // V8 matches hourCycle and caseFirst against the exact option strings;
    // unlike calendar/numberingSystem values, case is not canonicalized here.
    const hourCycle = stringOption(bag, "hourCycle", undefined, undefined, "locale");
    if (hourCycle !== undefined) {
        if (
            hourCycle !== "h11" &&
            hourCycle !== "h12" &&
            hourCycle !== "h23" &&
            hourCycle !== "h24"
        ) {
            throw new IntrinsicRangeError(
                "Value " + hourCycle + " out of range for locale options property hourCycle"
            );
        }
        state.keywords.set("hc", hourCycle);
    }
    const caseFirst = stringOption(bag, "caseFirst", undefined, undefined, "locale");
    if (caseFirst !== undefined) {
        if (caseFirst !== "upper" && caseFirst !== "lower" && caseFirst !== "false") {
            throw new IntrinsicRangeError(
                "Value " + caseFirst + " out of range for locale options property caseFirst"
            );
        }
        state.keywords.set("kf", caseFirst);
    }
    const numeric = booleanOption(bag, "numeric", undefined);
    if (numeric !== undefined) {
        state.keywords.set("kn", numeric ? "true" : "false");
    }
    const numberingSystem = stringOption(bag, "numberingSystem", undefined, undefined, "locale");
    if (numberingSystem !== undefined) {
        state.keywords.set("nu", canonicalizeUnicodeType("nu", numberingSystem));
    }
    // The constructor canonicalizes the identifier once before options and
    // once after applying them (e.g. region "554" becomes "NZ").
    return parseLocaleTag(canonicalizeLanguageTag(buildLocaleTag(state)));
}

function unicodeExtensionSuffix(state) {
    let suffix = "";
    const attributes = copyArrayPart(state.attributes, 0, state.attributes.length);
    intrinsicSort.call(attributes);
    for (let index = 0; index < attributes.length; index += 1) {
        suffix += "-" + attributes[index];
    }
    const keys = [];
    state.keywords.forEach(function (_value, key) {
        appendArray(keys, key);
    });
    intrinsicSort.call(keys);
    for (let index = 0; index < keys.length; index += 1) {
        const key = keys[index];
        const value = state.keywords.get(key);
        suffix += "-" + key;
        if (value !== undefined && value !== "true") {
            suffix += "-" + value;
        }
    }
    return suffix;
}

function buildLocaleTag(state) {
    let tag = state.language;
    if (state.script !== undefined) tag += "-" + state.script;
    if (state.region !== undefined) tag += "-" + state.region;
    for (let index = 0; index < state.variants.length; index += 1) {
        tag += "-" + state.variants[index];
    }
    let unicodeGroup = false;
    for (let index = 0; index < state.extensionGroups.length; index += 1) {
        const group = state.extensionGroups[index];
        if (group.singleton === "u") {
            unicodeGroup = true;
            tag += "-u" + unicodeExtensionSuffix(state);
        } else {
            tag += "-" + group.singleton;
            if (group.parts.length) tag += "-" + joinArray(group.parts, "-");
        }
    }
    if (!unicodeGroup && state.keywords.size !== 0) {
        tag += "-u" + unicodeExtensionSuffix(state);
    }
    if (state.privateUse !== null) {
        tag += "-x";
        if (state.privateUse.length) tag += "-" + joinArray(state.privateUse, "-");
    }
    return tag;
}

function baseName(state) {
    let name = state.language;
    if (state.script !== undefined) name += "-" + state.script;
    if (state.region !== undefined) name += "-" + state.region;
    for (let index = 0; index < state.variants.length; index += 1) {
        name += "-" + state.variants[index];
    }
    return name;
}

function requireLocale(receiver, method) {
    const state = localeSlots.get(receiver);
    if (state === undefined) {
        throw new IntrinsicTypeError(
            "Method Intl.Locale.prototype." + method + " called on incompatible receiver #<Object>"
        );
    }
    return state;
}

const Intl = {};
Object.defineProperty(Intl, Symbol.toStringTag, {
    value: "Intl",
    writable: false,
    enumerable: false,
    configurable: true,
});

function define(name, constructor) {
    Object.defineProperty(Intl, name, {
        value: constructor,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    registry[name] = constructor;
}

function Locale(tag, optionsValue) {
    if (new.target === undefined) {
        throw new IntrinsicTypeError("Constructor Intl.Locale requires 'new'");
    }
    if (tag === undefined || tag === null || (typeof tag !== "string" && !isObject(tag))) {
        throw new IntrinsicTypeError(
            "First argument to Intl.Locale constructor can't be empty or missing"
        );
    }
    tag = toString(tag, "locale");
    if (tag.length === 0) {
        throw new IntrinsicRangeError(
            "First argument to Intl.Locale constructor can't be empty or missing"
        );
    }
    if (optionsValue !== undefined && optionsValue === null) {
        throw new IntrinsicTypeError("Cannot convert undefined or null to object");
    }
    const state = newLocaleState(tag, optionsValue);
    localeSlots.set(this, state);
}

Object.defineProperty(Locale, "length", { value: 1, configurable: true });
define("Locale", Locale);
Object.defineProperty(Locale.prototype, Symbol.toStringTag, {
    value: "Intl.Locale",
    writable: false,
    enumerable: false,
    configurable: true,
});
Object.defineProperty(Locale.prototype, "constructor", {
    value: Locale,
    writable: true,
    enumerable: false,
    configurable: true,
});

Object.defineProperty(Locale, "prototype", { writable: false });

function keywordGetter(receiver, method, key) {
    const state = requireLocale(receiver, method);
    if (!state.keywords.has(key)) return undefined;
    const value = state.keywords.get(key);
    return value === undefined || value === "true" ? "" : value;
}

function regionFromSubdivision(value) {
    if (typeof value !== "string" || value.length < 2) return undefined;
    const candidate = value.slice(0, 2);
    return /^[A-Za-z]{2}$/.test(candidate) ? candidate.toUpperCase() : undefined;
}

function infoRegion(state) {
    if (state.region !== undefined) return state.region;
    if (state.keywords.has("sd")) {
        const region = regionFromSubdivision(state.keywords.get("sd"));
        if (region !== undefined) return region;
    }
    let base = state.language;
    if (state.script !== undefined) base += "-" + state.script;
    for (let index = 0; index < state.variants.length; index += 1) {
        base += "-" + state.variants[index];
    }
    try {
        const maximized = parseLocaleTag(call("locale", "maximize", [base]));
        if (maximized.region !== undefined) return maximized.region;
    } catch (_) {
        // Fall through to the world region.
    }
    return "001";
}

function buildInfoTag(state, region) {
    let tag = state.language;
    if (state.script !== undefined) tag += "-" + state.script;
    tag += "-" + region;
    for (let index = 0; index < state.variants.length; index += 1) {
        tag += "-" + state.variants[index];
    }
    let unicodeGroup = false;
    for (let index = 0; index < state.extensionGroups.length; index += 1) {
        const group = state.extensionGroups[index];
        if (group.singleton === "u") {
            unicodeGroup = true;
            tag += "-u" + unicodeExtensionSuffix(state);
        } else {
            tag += "-" + group.singleton;
            if (group.parts.length) tag += "-" + joinArray(group.parts, "-");
        }
    }
    if (!unicodeGroup && state.keywords.size !== 0) {
        tag += "-u" + unicodeExtensionSuffix(state);
    }
    if (state.privateUse !== null) {
        tag += "-x";
        if (state.privateUse.length) tag += "-" + joinArray(state.privateUse, "-");
    }
    return tag;
}

function localeInfoTag(state) {
    let region = infoRegion(state);
    if (state.keywords.has("rg")) {
        const override = regionFromSubdivision(state.keywords.get("rg"));
        if (override !== undefined) region = override;
    }
    return buildInfoTag(state, region);
}

function localeTimeZoneTag(state) {
    let region = state.region;
    if (region === undefined && state.keywords.has("sd")) {
        region = regionFromSubdivision(state.keywords.get("sd"));
    }
    if (region !== undefined && state.keywords.has("rg")) {
        const override = regionFromSubdivision(state.keywords.get("rg"));
        if (override !== undefined) region = override;
    }
    if (region === undefined) return null;
    return buildInfoTag(state, region);
}

// Accessor and method functions are created with object-literal syntax so they
// are non-constructible (no own `prototype`) and get their specification names
// directly from the property syntax.
const localeGetters = {
    get language() {
        return requireLocale(this, "language").language;
    },
    get script() {
        return requireLocale(this, "script").script;
    },
    get region() {
        return requireLocale(this, "region").region;
    },
    get baseName() {
        return baseName(requireLocale(this, "baseName"));
    },
    get variants() {
        const variants = requireLocale(this, "variants").variants;
        return variants.length === 0 ? undefined : joinArray(variants, "-");
    },
    get calendar() {
        return keywordGetter(this, "calendar", "ca");
    },
    get caseFirst() {
        const state = requireLocale(this, "caseFirst");
        if (!state.keywords.has("kf")) return undefined;
        const value = state.keywords.get("kf");
        return value === "upper" || value === "lower" || value === "false" ? value : "";
    },
    get collation() {
        return keywordGetter(this, "collation", "co");
    },
    get firstDayOfWeek() {
        return keywordGetter(this, "firstDayOfWeek", "fw");
    },
    get hourCycle() {
        return keywordGetter(this, "hourCycle", "hc");
    },
    get numeric() {
        const state = requireLocale(this, "numeric");
        if (!state.keywords.has("kn")) return false;
        const value = state.keywords.get("kn");
        return value === undefined || value === "true";
    },
    get numberingSystem() {
        return keywordGetter(this, "numberingSystem", "nu");
    },
    // Legacy Intl.LocaleInfo accessor aliases.
    get calendars() {
        return localeMethods.getCalendars.call(this);
    },
    get collations() {
        return localeMethods.getCollations.call(this);
    },
    get hourCycles() {
        return localeMethods.getHourCycles.call(this);
    },
    get numberingSystems() {
        return localeMethods.getNumberingSystems.call(this);
    },
    get textInfo() {
        return localeMethods.getTextInfo.call(this);
    },
    get timeZones() {
        return localeMethods.getTimeZones.call(this);
    },
    get weekInfo() {
        return localeMethods.getWeekInfo.call(this);
    },
};

const localeMethods = {
    toString() {
        return buildLocaleTag(requireLocale(this, "toString"));
    },
    maximize() {
        const state = requireLocale(this, "maximize");
        const tag = call("locale", "maximize", [buildLocaleTag(state)]);
        return new Locale(tag);
    },
    minimize() {
        const state = requireLocale(this, "minimize");
        const tag = call("locale", "minimize", [buildLocaleTag(state)]);
        return new Locale(tag);
    },
    getCalendars() {
        const state = requireLocale(this, "getCalendars");
        if (state.keywords.has("ca")) {
            const value = state.keywords.get("ca");
            return [value === undefined || value === "true" ? "" : value];
        }
        return call("locale", "calendar", [localeInfoTag(state)]);
    },
    getCollations() {
        const state = requireLocale(this, "getCollations");
        if (state.keywords.has("co")) {
            const value = state.keywords.get("co");
            return [value === undefined || value === "true" ? "" : value];
        }
        const locale = buildLocaleTag(state);
        const values = call("locale", "collations", [locale]);
        const Collator = registry.Collator;
        if (typeof Collator !== "function") return values;
        const accepted = [];
        for (let index = 0; index < values.length; index += 1) {
            let supported = false;
            try {
                supported =
                    new Collator(locale, { collation: values[index] }).resolvedOptions()
                        .collation === values[index];
            } catch (_) {
                supported = false;
            }
            if (supported) {
                Object.defineProperty(accepted, accepted.length, {
                    value: values[index],
                    writable: true,
                    enumerable: true,
                    configurable: true,
                });
            }
        }
        return accepted;
    },
    getHourCycles() {
        const state = requireLocale(this, "getHourCycles");
        if (state.keywords.has("hc")) {
            const value = state.keywords.get("hc");
            return [value === undefined || value === "true" ? "" : value];
        }
        return call("locale", "hourCycles", [localeInfoTag(state)]);
    },
    getNumberingSystems() {
        const state = requireLocale(this, "getNumberingSystems");
        if (state.keywords.has("nu")) {
            const value = state.keywords.get("nu");
            return [value === undefined || value === "true" ? "" : value];
        }
        return call("locale", "numberingSystems", [buildLocaleTag(state)]);
    },
    getTextInfo() {
        const state = requireLocale(this, "getTextInfo");
        return call("locale", "textInfo", [buildLocaleTag(state)]);
    },
    getWeekInfo() {
        const state = requireLocale(this, "getWeekInfo");
        return call("locale", "weekInfo", [localeInfoTag(state)]);
    },
    getTimeZones() {
        const state = requireLocale(this, "getTimeZones");
        const tag = localeTimeZoneTag(state);
        if (tag === null) return undefined;
        const result = call("locale", "timeZones", [tag]);
        return result === null ? undefined : result;
    },
};

const LOCALE_METHOD_ORDER = ["toString", "maximize", "minimize"];
const LOCALE_GETTER_ORDER = [
    "language",
    "script",
    "region",
    "baseName",
    "variants",
    "calendar",
    "caseFirst",
    "collation",
    "firstDayOfWeek",
    "hourCycle",
    "numeric",
    "numberingSystem",
    "calendars",
    "collations",
    "hourCycles",
    "numberingSystems",
    "textInfo",
    "timeZones",
    "weekInfo",
];
const LOCALE_INFO_METHOD_ORDER = [
    "getCalendars",
    "getCollations",
    "getHourCycles",
    "getNumberingSystems",
    "getTimeZones",
    "getTextInfo",
    "getWeekInfo",
];

for (let index = 0; index < LOCALE_METHOD_ORDER.length; index += 1) {
    const name = LOCALE_METHOD_ORDER[index];
    const descriptor = Object.getOwnPropertyDescriptor(localeMethods, name);
    Object.defineProperty(Locale.prototype, name, {
        value: descriptor.value,
        writable: true,
        enumerable: false,
        configurable: true,
    });
}
for (let index = 0; index < LOCALE_GETTER_ORDER.length; index += 1) {
    const name = LOCALE_GETTER_ORDER[index];
    const descriptor = Object.getOwnPropertyDescriptor(localeGetters, name);
    Object.defineProperty(Locale.prototype, name, {
        get: descriptor.get,
        enumerable: false,
        configurable: true,
    });
}
for (let index = 0; index < LOCALE_INFO_METHOD_ORDER.length; index += 1) {
    const name = LOCALE_INFO_METHOD_ORDER[index];
    const descriptor = Object.getOwnPropertyDescriptor(localeMethods, name);
    Object.defineProperty(Locale.prototype, name, {
        value: descriptor.value,
        writable: true,
        enumerable: false,
        configurable: true,
    });
}

const SUPPORTED_KEYS = ["calendar", "collation", "currency", "numberingSystem", "timeZone", "unit"];

let filteredCurrencies = null;
let filteredCollations = null;

function copyList(list) {
    const result = [];
    for (let index = 0; index < list.length; index += 1) {
        Object.defineProperty(result, index, {
            value: list[index],
            writable: true,
            enumerable: true,
            configurable: true,
        });
    }
    return result;
}

function acceptedCurrencies() {
    if (filteredCurrencies !== null) return filteredCurrencies;
    const values = call("locale", "values", ["currency"]);
    const DisplayNames = registry.DisplayNames;
    if (typeof DisplayNames !== "function") {
        filteredCurrencies = values;
        return values;
    }
    let displayNames;
    try {
        displayNames = new DisplayNames("en", { type: "currency", fallback: "none" });
    } catch (_) {
        filteredCurrencies = values;
        return values;
    }
    const accepted = [];
    for (let index = 0; index < values.length; index += 1) {
        try {
            if (typeof displayNames.of(values[index]) === "string") {
                Object.defineProperty(accepted, accepted.length, {
                    value: values[index],
                    writable: true,
                    enumerable: true,
                    configurable: true,
                });
            }
        } catch (_) {
            // Skip codes without CLDR display data.
        }
    }
    filteredCurrencies = accepted;
    return accepted;
}

const COLLATION_PROBE_LOCALES = ["en", "ar", "de", "es", "hi", "ko", "ln", "si", "sv", "zh"];

function acceptedCollations() {
    if (filteredCollations !== null) return filteredCollations;
    const values = call("locale", "values", ["collation"]);
    const Collator = registry.Collator;
    if (typeof Collator !== "function") {
        filteredCollations = values;
        return values;
    }
    const accepted = [];
    for (let index = 0; index < values.length; index += 1) {
        const value = values[index];
        let supported = false;
        for (
            let localeIndex = 0;
            localeIndex < COLLATION_PROBE_LOCALES.length && !supported;
            localeIndex += 1
        ) {
            try {
                const collator = new Collator(COLLATION_PROBE_LOCALES[localeIndex], {
                    collation: value,
                });
                supported = collator.resolvedOptions().collation === value;
            } catch (_) {
                supported = false;
            }
        }
        if (supported) {
            Object.defineProperty(accepted, accepted.length, {
                value: value,
                writable: true,
                enumerable: true,
                configurable: true,
            });
        }
    }
    filteredCollations = accepted;
    return accepted;
}

const intlFunctions = {
    getCanonicalLocales(locales) {
        return canonicalizeLocaleList(locales);
    },
    supportedValuesOf(key) {
        key = toString(key, "key");
        if (intrinsicIndexOf.call(SUPPORTED_KEYS, key) === -1) {
            throw new IntrinsicRangeError("Invalid key : " + key);
        }
        if (key === "currency") return copyList(acceptedCurrencies());
        if (key === "collation") return copyList(acceptedCollations());
        return call("locale", "values", [key]);
    },
};
define("getCanonicalLocales", intlFunctions.getCanonicalLocales);
define("supportedValuesOf", intlFunctions.supportedValuesOf);

const C = {
    Intl: Intl,
    call: call,
    utf16Hex: utf16Hex,
    options: options,
    stringOption: stringOption,
    booleanOption: booleanOption,
    numberOption: numberOption,
    canonicalLocales: canonicalizeLocaleList,
    resolve: resolveLocale,
    supported: supportedLocales,
    define: define,
    fallbackSymbol: fallbackSymbol,
    toString: toString,
    get: function (name) {
        return registry[name];
    },
};
export default C;
Object.defineProperty(globalThis, "Intl", {
    value: Intl,
    writable: true,
    enumerable: false,
    configurable: true,
});
