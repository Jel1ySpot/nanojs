// Intl.NumberFormat and Intl.PluralRules.
//
// The ICU work (formatting, field spans, plural selection and locale data) is
// performed by the native "number" backend.  This file implements the
// ECMA-402 option processing, object surface and error behaviour.

import C from "./core.js";

if (!C || typeof C.call !== "function" || typeof C.options !== "function") {
    throw new Error("nanojs:intl:number requires the Intl bootstrap");
}

// ---------------------------------------------------------------------------
// Small abstract operations.
// ---------------------------------------------------------------------------

const numberFormatSlots = new WeakMap();
const pluralRulesSlots = new WeakMap();

const WELL_FORMED_NUMBERING_SYSTEM = /^[0-9A-Za-z]{3,8}(?:-[0-9A-Za-z]{3,8})*$/;
const ROUNDING_INCREMENTS = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000];
const SANCTIONED_SIMPLE_UNITS = [
    "acre",
    "bit",
    "byte",
    "celsius",
    "centimeter",
    "day",
    "degree",
    "fahrenheit",
    "fluid-ounce",
    "foot",
    "gallon",
    "gigabit",
    "gigabyte",
    "gram",
    "hectare",
    "hour",
    "inch",
    "kilobit",
    "kilobyte",
    "kilogram",
    "kilometer",
    "liter",
    "megabit",
    "megabyte",
    "meter",
    "microsecond",
    "mile",
    "mile-scandinavian",
    "millimeter",
    "milliliter",
    "millisecond",
    "minute",
    "month",
    "nanosecond",
    "ounce",
    "percent",
    "petabyte",
    "pound",
    "second",
    "stone",
    "terabit",
    "terabyte",
    "week",
    "yard",
    "year",
];
const SIMPLE_UNIT_SET = new Set(SANCTIONED_SIMPLE_UNITS);

// Hostile code may replace Array.prototype methods or install numeric
// accessors. Capture the intrinsics needed here at bootstrap time and avoid
// [[Set]] on array elements.
function optionContains(values, value) {
    for (let index = 0; index < values.length; index += 1) {
        if (values[index] === value) {
            return true;
        }
    }
    return false;
}

function dataProperty(object, name, value) {
    Object.defineProperty(object, name, {
        value: value,
        writable: true,
        enumerable: true,
        configurable: true,
    });
}

function pushArrayValue(array, value) {
    Object.defineProperty(array, array.length, {
        value: value,
        writable: true,
        enumerable: true,
        configurable: true,
    });
}

function copyArray(values) {
    const result = [];
    for (let index = 0; index < values.length; index += 1) {
        pushArrayValue(result, values[index]);
    }
    return result;
}

function isObject(value) {
    return (typeof value === "object" && value !== null) || typeof value === "function";
}

function requireSlot(map, receiver, name) {
    const slot = map.get(receiver);
    if (slot === undefined) {
        throw new TypeError("Method Intl." + name + " called on incompatible receiver");
    }
    return slot;
}

function getOption(options, property, type, values, fallback, service) {
    let value = options[property];
    if (value === undefined) {
        return fallback;
    }
    if (type === "boolean") {
        return Boolean(value);
    }
    value = toStringValue(value);
    if (values !== undefined && !optionContains(values, value)) {
        throw new RangeError(
            "Value " +
                value +
                " out of range for " +
                (service === undefined ? "Intl.NumberFormat" : service) +
                " options property " +
                property
        );
    }
    return value;
}

function getNumberOption(options, property, minimum, maximum, fallback) {
    let value = options[property];
    if (value === undefined) {
        return fallback;
    }
    // ToNumber: unary plus rejects BigInt and Symbol like the abstract operation.
    value = +value;
    if (Number.isNaN(value) || value < minimum || value > maximum) {
        throw new RangeError(property + " value is out of range.");
    }
    return Math.floor(value);
}

// GetStringOrBooleanOption.  The legacy "true"/"false" strings fall back
// instead of throwing; other strings use ToBoolean for falsy detection.
function stringOrBooleanOption(options, property, values, trueValue, falseValue, fallback) {
    const value = options[property];
    if (value === undefined) {
        return fallback;
    }
    if (value === true) {
        return trueValue;
    }
    if (value === false) {
        return falseValue;
    }
    const valueBoolean = Boolean(value);
    const valueString = toStringValue(value);
    if (optionContains(values, valueString)) {
        return valueString;
    }
    if (valueString === "true" || valueString === "false") {
        return fallback;
    }
    if (!valueBoolean) {
        return falseValue;
    }
    throw new RangeError(
        "Value " + valueString + " out of range for Intl.NumberFormat options property " + property
    );
}

function defaultNumberOption(value, property, minimum, maximum, fallback) {
    if (value === undefined) {
        return fallback;
    }
    value = +value;
    if (Number.isNaN(value) || value < minimum || value > maximum) {
        throw new RangeError(property + " value is out of range.");
    }
    return Math.floor(value);
}

function isWellFormedCurrencyCode(currency) {
    if (currency.length !== 3) {
        return false;
    }
    for (let index = 0; index < 3; index += 1) {
        const code = currency.charCodeAt(index);
        const upper = code >= 0x41 && code <= 0x5a;
        const lower = code >= 0x61 && code <= 0x7a;
        if (!upper && !lower) {
            return false;
        }
    }
    return true;
}

function isWellFormedUnitIdentifier(unit) {
    if (SIMPLE_UNIT_SET.has(unit)) {
        return true;
    }
    const first = unit.indexOf("-per-");
    if (first < 0 || unit.indexOf("-per-", first + 5) !== -1) {
        return false;
    }
    const numerator = unit.slice(0, first);
    const denominator = unit.slice(first + 5);
    return SIMPLE_UNIT_SET.has(numerator) && SIMPLE_UNIT_SET.has(denominator);
}

function stripExtensions(tag) {
    const match = /-[0-9A-Za-z]-/.exec(tag);
    return match === null ? tag : tag.slice(0, match.index);
}

function unicodeKeyword(tag, key) {
    const start = tag.indexOf("-u-");
    if (start < 0) {
        return undefined;
    }
    const subtags = tag.slice(start + 3).split("-");
    let index = 0;
    while (index < subtags.length && subtags[index].length >= 3) {
        index += 1; // attributes
    }
    while (index < subtags.length) {
        const current = subtags[index];
        index += 1;
        if (current.length !== 2) {
            return undefined;
        }
        let type;
        while (index < subtags.length && subtags[index].length >= 3) {
            type = type === undefined ? subtags[index] : type + "-" + subtags[index];
            index += 1;
        }
        if (current.toLowerCase() === key) {
            return type === undefined ? "true" : type.toLowerCase();
        }
    }
    return undefined;
}

// ToPrimitive(argument, hint).
function toPrimitive(value, hint) {
    if (!isObject(value)) {
        return value;
    }
    const exotic = value[Symbol.toPrimitive];
    if (exotic !== undefined && exotic !== null) {
        if (typeof exotic !== "function") {
            throw new TypeError("Symbol.toPrimitive is not a function");
        }
        const result = exotic.call(value, hint);
        if (isObject(result)) {
            throw new TypeError("Cannot convert object to primitive value");
        }
        return result;
    }
    const first = hint === "string" ? "toString" : "valueOf";
    const second = first === "toString" ? "valueOf" : "toString";
    const methods = [first, second];
    for (const name of methods) {
        const method = value[name];
        if (typeof method === "function") {
            const result = method.call(value);
            if (!isObject(result)) {
                return result;
            }
        }
    }
    throw new TypeError("Cannot convert object to primitive value");
}

function toPrimitiveNumber(value) {
    return toPrimitive(value, "number");
}

// Abstract ToString: symbols are rejected rather than described.
function toStringValue(value) {
    const primitive = isObject(value) ? toPrimitive(value, "string") : value;
    if (typeof primitive === "symbol") {
        throw new TypeError("Cannot convert a Symbol value to a string");
    }
    return String(primitive);
}

function encodeNumber(number) {
    if (Number.isNaN(number)) {
        return { kind: "n", text: "NaN", isNaN: true };
    }
    if (number === Infinity) {
        return { kind: "n", text: "Infinity", isNaN: false };
    }
    if (number === -Infinity) {
        return { kind: "n", text: "-Infinity", isNaN: false };
    }
    if (number === 0 && 1 / number === -Infinity) {
        return { kind: "n", text: "-0", isNaN: false };
    }
    return { kind: "n", text: String(number), isNaN: false };
}

// ToIntlMathematicalValue for NumberFormat values.
function toIntlMathematicalValue(value) {
    let primitive = toPrimitiveNumber(value);
    if (typeof primitive === "bigint") {
        return { kind: "b", text: primitive.toString(), isNaN: false };
    }
    if (typeof primitive !== "string") {
        return encodeNumber(+primitive);
    }
    let text = primitive.trim();
    if (text.length === 0) {
        return { kind: "n", text: "0", isNaN: false };
    }
    if (text.length > 2 && text[0] === "0") {
        const prefix = text[1];
        if (
            prefix === "b" ||
            prefix === "B" ||
            prefix === "o" ||
            prefix === "O" ||
            prefix === "x" ||
            prefix === "X"
        ) {
            const approximate = Number(text);
            if (approximate < Number.MAX_SAFE_INTEGER) {
                return encodeNumber(approximate);
            }
            try {
                return { kind: "b", text: BigInt(text).toString(), isNaN: false };
            } catch (error) {
                return { kind: "n", text: "NaN", isNaN: true };
            }
        }
    }
    const number = Number(text);
    if (Number.isNaN(number)) {
        return { kind: "n", text: "NaN", isNaN: true };
    }
    if (!Number.isFinite(number)) {
        return encodeNumber(number);
    }
    return { kind: "s", text: text, isNaN: false };
}

// ---------------------------------------------------------------------------
// SetNumberFormatDigitOptions and rounding helpers.
// ---------------------------------------------------------------------------

function setNumberFormatDigitOptions(
    options,
    mnfdDefault,
    mxfdDefault,
    notationIsCompact,
    service
) {
    const minimumIntegerDigits = getNumberOption(options, "minimumIntegerDigits", 1, 21, 1);
    const mnfd = options.minimumFractionDigits;
    const mxfd = options.maximumFractionDigits;
    const mnsd = options.minimumSignificantDigits;
    const mxsd = options.maximumSignificantDigits;
    const roundingIncrement = getNumberOption(options, "roundingIncrement", 1, 5000, 1);
    if (!optionContains(ROUNDING_INCREMENTS, roundingIncrement)) {
        throw new RangeError("roundingIncrement value is out of range.");
    }
    const roundingMode = getOption(
        options,
        "roundingMode",
        "string",
        [
            "ceil",
            "floor",
            "expand",
            "trunc",
            "halfCeil",
            "halfFloor",
            "halfExpand",
            "halfTrunc",
            "halfEven",
        ],
        "halfExpand",
        service
    );
    const roundingPriority = getOption(
        options,
        "roundingPriority",
        "string",
        ["auto", "morePrecision", "lessPrecision"],
        "auto",
        service
    );
    const trailingZeroDisplay = getOption(
        options,
        "trailingZeroDisplay",
        "string",
        ["auto", "stripIfInteger"],
        "auto",
        service
    );

    const hasSd = mnsd !== undefined || mxsd !== undefined;
    const hasFd = mnfd !== undefined || mxfd !== undefined;
    let needSd = true;
    let needFd = true;
    if (roundingPriority === "auto") {
        needSd = hasSd;
        if (needSd || (!hasFd && notationIsCompact)) {
            needFd = false;
        }
    }

    let minimumSignificantDigits = 0;
    let maximumSignificantDigits = 0;
    if (needSd) {
        if (hasSd) {
            minimumSignificantDigits = defaultNumberOption(
                mnsd,
                "minimumSignificantDigits",
                1,
                21,
                1
            );
            maximumSignificantDigits = defaultNumberOption(
                mxsd,
                "maximumSignificantDigits",
                minimumSignificantDigits,
                21,
                21
            );
        } else {
            minimumSignificantDigits = 1;
            maximumSignificantDigits = 21;
        }
    }

    let minimumFractionDigits = 0;
    let maximumFractionDigits = 0;
    if (needFd) {
        if (hasFd) {
            minimumFractionDigits = defaultNumberOption(mnfd, "minimumFractionDigits", 0, 100, -1);
            maximumFractionDigits = defaultNumberOption(mxfd, "maximumFractionDigits", 0, 100, -1);
            if (mnfd === undefined) {
                minimumFractionDigits = Math.min(mnfdDefault, maximumFractionDigits);
            } else if (mxfd === undefined) {
                maximumFractionDigits = Math.max(mxfdDefault, minimumFractionDigits);
            } else if (minimumFractionDigits > maximumFractionDigits) {
                throw new RangeError("maximumFractionDigits value is out of range.");
            }
        } else {
            minimumFractionDigits = mnfdDefault;
            maximumFractionDigits = mxfdDefault;
        }
    }

    let roundingType;
    if (!needSd && !needFd) {
        minimumFractionDigits = 0;
        maximumFractionDigits = 0;
        minimumSignificantDigits = 1;
        maximumSignificantDigits = 2;
        roundingType = "m";
    } else if (roundingPriority === "morePrecision") {
        roundingType = "m";
    } else if (roundingPriority === "lessPrecision") {
        roundingType = "l";
    } else if (hasSd) {
        roundingType = "s";
    } else {
        roundingType = "f";
    }

    if (roundingIncrement !== 1) {
        if (roundingType !== "f") {
            throw new TypeError("RoundingType is not fractionDigits");
        }
        if (maximumFractionDigits !== minimumFractionDigits) {
            throw new RangeError("maximumFractionDigits value is out of range.");
        }
    }

    return {
        minimumIntegerDigits,
        roundingType,
        minimumFractionDigits,
        maximumFractionDigits,
        minimumSignificantDigits,
        maximumSignificantDigits,
        roundingMode,
        roundingIncrement,
        roundingPriority,
        trailingZeroDisplay,
    };
}

function resolvedRoundingPriority(roundingType, trailingZeroDisplay) {
    // ICU appends "/w" to the precision stem when trailing zeros are stripped.
    // V8's skeleton-based ResolvedOptions parser then no longer sees the
    // "#r"/"#s" marker and reports "auto"; match that observable behaviour.
    if (trailingZeroDisplay === "stripIfInteger") {
        return "auto";
    }
    if (roundingType === "m") {
        return "morePrecision";
    }
    if (roundingType === "l") {
        return "lessPrecision";
    }
    return "auto";
}

// ---------------------------------------------------------------------------
// Intl.NumberFormat.
// ---------------------------------------------------------------------------

function initializeNumberFormat(locales, optionsValue) {
    const requestedLocales = C.canonicalLocales(locales);
    const options = C.options(optionsValue);
    const resolved = C.resolve(requestedLocales, options, "NumberFormat");

    let numberingSystemOption = getOption(
        options,
        "numberingSystem",
        "string",
        undefined,
        undefined
    );
    if (
        numberingSystemOption !== undefined &&
        !WELL_FORMED_NUMBERING_SYSTEM.test(numberingSystemOption)
    ) {
        throw new RangeError("Invalid numberingSystem : " + numberingSystemOption);
    }

    const extensionNu = unicodeKeyword(resolved.locale, "nu");
    const extensionNuValid =
        extensionNu !== undefined && C.call("number", "numberingSystemValid", [extensionNu]).valid;
    const optionNuValid =
        numberingSystemOption !== undefined &&
        C.call("number", "numberingSystemValid", [numberingSystemOption]).valid;
    const extensionNuLower = extensionNuValid ? extensionNu.toLowerCase() : undefined;
    const optionNuLower = optionNuValid ? numberingSystemOption.toLowerCase() : undefined;
    // 2026 ResolveLocale keeps a valid nu extension unless a supported
    // numberingSystem option selects a different value.
    const keepNu = extensionNuValid && !(optionNuValid && optionNuLower !== extensionNuLower);
    const base = stripExtensions(resolved.locale);
    const locale = keepNu ? base + "-u-nu-" + extensionNuLower : base;
    const dataLocale = stripExtensions(resolved.dataLocale || resolved.locale);

    let numberingSystemRequest = "";
    if (optionNuValid) {
        numberingSystemRequest = numberingSystemOption;
    } else if (extensionNuValid) {
        numberingSystemRequest = extensionNu;
    }
    const numberingSystem = C.call("number", "numberingSystem", [
        dataLocale,
        numberingSystemRequest,
    ]).nu;

    const style = getOption(
        options,
        "style",
        "string",
        ["decimal", "percent", "currency", "unit"],
        "decimal"
    );

    let currency = getOption(options, "currency", "string", undefined, undefined);
    if (currency !== undefined) {
        if (!isWellFormedCurrencyCode(currency)) {
            throw new RangeError("Invalid currency code : " + currency);
        }
    } else if (style === "currency") {
        throw new TypeError("Currency code is required with currency style.");
    }

    const currencyDisplay = getOption(
        options,
        "currencyDisplay",
        "string",
        ["code", "symbol", "name", "narrowSymbol"],
        "symbol"
    );
    const currencySign = getOption(
        options,
        "currencySign",
        "string",
        ["standard", "accounting"],
        "standard"
    );

    const unit = getOption(options, "unit", "string", undefined, undefined);
    if (unit !== undefined) {
        if (!isWellFormedUnitIdentifier(unit)) {
            throw new RangeError("Invalid unit argument for Intl.NumberFormat() '" + unit + "'");
        }
    } else if (style === "unit") {
        throw new TypeError("Invalid unit argument for Intl.NumberFormat() ''");
    }

    const unitDisplay = getOption(
        options,
        "unitDisplay",
        "string",
        ["short", "narrow", "long"],
        "short"
    );
    const notation = getOption(
        options,
        "notation",
        "string",
        ["standard", "scientific", "engineering", "compact"],
        "standard"
    );

    let minimumFractionDigitsDefault;
    let maximumFractionDigitsDefault;
    if (style === "currency" && notation === "standard") {
        const digits = C.call("number", "currencyDigits", [currency.toUpperCase()]).digits;
        minimumFractionDigitsDefault = digits;
        maximumFractionDigitsDefault = digits;
    } else {
        minimumFractionDigitsDefault = 0;
        maximumFractionDigitsDefault = style === "percent" ? 0 : 3;
    }

    const digits = setNumberFormatDigitOptions(
        options,
        minimumFractionDigitsDefault,
        maximumFractionDigitsDefault,
        notation === "compact",
        "Intl.NumberFormat"
    );

    const compactDisplay = getOption(
        options,
        "compactDisplay",
        "string",
        ["short", "long"],
        "short"
    );

    const defaultGrouping = notation === "compact" ? "min2" : "auto";
    const useGrouping = stringOrBooleanOption(
        options,
        "useGrouping",
        ["min2", "auto", "always"],
        "always",
        false,
        defaultGrouping
    );

    const signDisplay = getOption(
        options,
        "signDisplay",
        "string",
        ["auto", "never", "always", "exceptZero", "negative"],
        "auto"
    );

    const slot = {
        locale,
        dataLocale,
        numberingSystem,
        style,
        currency: style === "currency" ? currency.toUpperCase() : undefined,
        currencyDisplay,
        currencySign,
        unit: style === "unit" ? unit : undefined,
        unitDisplay,
        notation,
        compactDisplay,
        useGrouping,
        signDisplay,
        minimumIntegerDigits: digits.minimumIntegerDigits,
        roundingType: digits.roundingType,
        minimumFractionDigits: digits.minimumFractionDigits,
        maximumFractionDigits: digits.maximumFractionDigits,
        minimumSignificantDigits: digits.minimumSignificantDigits,
        maximumSignificantDigits: digits.maximumSignificantDigits,
        roundingMode: digits.roundingMode,
        roundingIncrement: digits.roundingIncrement,
        trailingZeroDisplay: digits.trailingZeroDisplay,
        boundFormat: undefined,
    };
    return slot;
}

function formatOptionsArray(slot, kind, text) {
    return [
        kind,
        text,
        slot.dataLocale,
        slot.numberingSystem,
        slot.style,
        slot.currency === undefined ? "" : slot.currency,
        slot.currencyDisplay,
        slot.currencySign,
        slot.unit === undefined ? "" : slot.unit,
        slot.unitDisplay,
        slot.notation,
        slot.compactDisplay,
        slot.useGrouping === false ? "false" : slot.useGrouping,
        String(slot.minimumIntegerDigits),
        slot.roundingType,
        String(slot.minimumFractionDigits),
        String(slot.maximumFractionDigits),
        String(slot.minimumSignificantDigits),
        String(slot.maximumSignificantDigits),
        slot.roundingMode,
        String(slot.roundingIncrement),
        "auto",
        slot.trailingZeroDisplay,
        slot.signDisplay,
    ];
}

function backendFormat(slot, value) {
    const encoded = toIntlMathematicalValue(value);
    const result = C.call("number", "format", formatOptionsArray(slot, encoded.kind, encoded.text));
    return result;
}

function backendFormatRange(slot, start, end) {
    const first = toIntlMathematicalValue(start);
    const second = toIntlMathematicalValue(end);
    if (first.isNaN) {
        throw new RangeError("Invalid startRange : NaN");
    }
    if (second.isNaN) {
        throw new RangeError("Invalid endRange : NaN");
    }
    return C.call("number", "range", [
        first.kind,
        first.text,
        second.kind,
        second.text,
        slot.dataLocale,
        slot.numberingSystem,
        slot.style,
        slot.currency === undefined ? "" : slot.currency,
        slot.currencyDisplay,
        slot.currencySign,
        slot.unit === undefined ? "" : slot.unit,
        slot.unitDisplay,
        slot.notation,
        slot.compactDisplay,
        slot.useGrouping === false ? "false" : slot.useGrouping,
        String(slot.minimumIntegerDigits),
        slot.roundingType,
        String(slot.minimumFractionDigits),
        String(slot.maximumFractionDigits),
        String(slot.minimumSignificantDigits),
        String(slot.maximumSignificantDigits),
        slot.roundingMode,
        String(slot.roundingIncrement),
        "auto",
        slot.trailingZeroDisplay,
        slot.signDisplay,
    ]);
}

function partObjects(parts) {
    const result = [];
    for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        const object = { type: part.t, value: part.v };
        if (part.src !== undefined) {
            dataProperty(object, "source", part.src);
        }
        pushArrayValue(result, object);
    }
    return result;
}

const LEGACY_SYMBOL =
    typeof C.fallbackSymbol === "symbol" ? C.fallbackSymbol : Symbol("IntlLegacyConstructedSymbol");

function ordinaryHasInstance(constructor, value) {
    if (!isObject(value)) {
        return false;
    }
    const prototype = constructor.prototype;
    let object = value;
    for (;;) {
        object = Object.getPrototypeOf(object);
        if (object === null) {
            return false;
        }
        if (object === prototype) {
            return true;
        }
    }
}

function unwrapNumberFormat(receiver, method) {
    const direct = numberFormatSlots.get(receiver);
    if (direct !== undefined) {
        return direct;
    }
    if (isObject(receiver) && ordinaryHasInstance(NumberFormat, receiver)) {
        const target = receiver[LEGACY_SYMBOL];
        const slot = numberFormatSlots.get(target);
        if (slot !== undefined) {
            return slot;
        }
    }
    throw new TypeError(
        "Method Intl.NumberFormat.prototype." + method + " called on incompatible receiver"
    );
}

function NumberFormat() {
    const locales = arguments[0];
    const options = arguments[1];
    if (new.target === undefined) {
        const numberFormat = new NumberFormat(locales, options);
        if (isObject(this) && ordinaryHasInstance(NumberFormat, this)) {
            Object.defineProperty(this, LEGACY_SYMBOL, {
                value: numberFormat,
                writable: false,
                enumerable: false,
                configurable: false,
            });
            return this;
        }
        return numberFormat;
    }
    numberFormatSlots.set(this, initializeNumberFormat(locales, options));
}

function resolvedOptionsFromSlot(slot) {
    const options = {};
    dataProperty(options, "locale", slot.locale);
    dataProperty(options, "numberingSystem", slot.numberingSystem);
    dataProperty(options, "style", slot.style);
    if (slot.style === "currency") {
        dataProperty(options, "currency", slot.currency);
        dataProperty(options, "currencyDisplay", slot.currencyDisplay);
        dataProperty(options, "currencySign", slot.currencySign);
    }
    if (slot.style === "unit") {
        dataProperty(options, "unit", slot.unit);
        dataProperty(options, "unitDisplay", slot.unitDisplay);
    }
    dataProperty(options, "minimumIntegerDigits", slot.minimumIntegerDigits);
    if (slot.roundingType === "f" || slot.roundingType === "m" || slot.roundingType === "l") {
        dataProperty(options, "minimumFractionDigits", slot.minimumFractionDigits);
        dataProperty(options, "maximumFractionDigits", slot.maximumFractionDigits);
    }
    if (slot.roundingType === "s" || slot.roundingType === "m" || slot.roundingType === "l") {
        dataProperty(options, "minimumSignificantDigits", slot.minimumSignificantDigits);
        dataProperty(options, "maximumSignificantDigits", slot.maximumSignificantDigits);
    }
    dataProperty(options, "useGrouping", slot.useGrouping);
    dataProperty(options, "notation", slot.notation);
    if (slot.notation === "compact") {
        dataProperty(options, "compactDisplay", slot.compactDisplay);
    }
    dataProperty(options, "signDisplay", slot.signDisplay);
    dataProperty(options, "roundingIncrement", slot.roundingIncrement);
    dataProperty(options, "roundingMode", slot.roundingMode);
    dataProperty(
        options,
        "roundingPriority",
        resolvedRoundingPriority(slot.roundingType, slot.trailingZeroDisplay)
    );
    dataProperty(options, "trailingZeroDisplay", slot.trailingZeroDisplay);
    return options;
}

const numberFormatPrototypeMethods = {
    resolvedOptions() {
        return resolvedOptionsFromSlot(unwrapNumberFormat(this, "resolvedOptions"));
    },

    formatToParts(value) {
        const slot = unwrapNumberFormat(this, "formatToParts");
        return partObjects(backendFormat(slot, value).p);
    },

    get format() {
        const slot = unwrapNumberFormat(this, "format");
        if (slot.boundFormat === undefined) {
            const bound = (value) => backendFormat(slot, value).s;
            Object.defineProperty(bound, "name", {
                value: "",
                configurable: true,
            });
            dataProperty(slot, "boundFormat", bound);
        }
        return slot.boundFormat;
    },

    formatRange(start, end) {
        const slot = unwrapNumberFormat(this, "formatRange");
        if (start === undefined || end === undefined) {
            throw new TypeError("formatRange requires both start and end");
        }
        return backendFormatRange(slot, start, end).s;
    },

    formatRangeToParts(start, end) {
        const slot = unwrapNumberFormat(this, "formatRangeToParts");
        if (start === undefined || end === undefined) {
            throw new TypeError("formatRangeToParts requires both start and end");
        }
        return partObjects(backendFormatRange(slot, start, end).p);
    },
};

for (const name of Object.getOwnPropertyNames(numberFormatPrototypeMethods)) {
    const descriptor = Object.getOwnPropertyDescriptor(numberFormatPrototypeMethods, name);
    descriptor.enumerable = false;
    Object.defineProperty(NumberFormat.prototype, name, descriptor);
}

Object.defineProperty(NumberFormat, "prototype", { writable: false });
Object.defineProperty(NumberFormat.prototype, Symbol.toStringTag, {
    value: "Intl.NumberFormat",
    writable: false,
    enumerable: false,
    configurable: true,
});

const numberFormatStatics = {
    supportedLocalesOf(locales) {
        const requested = C.canonicalLocales(locales);
        const options = arguments[1];
        if (options === null) {
            throw new TypeError("Intl.NumberFormat.supportedLocalesOf called on null or undefined");
        }
        const bag = options === undefined ? C.options(undefined) : C.options(options);
        return C.supported(requested, bag, "NumberFormat");
    },
};
Object.defineProperty(NumberFormat, "supportedLocalesOf", {
    value: numberFormatStatics.supportedLocalesOf,
    writable: true,
    enumerable: false,
    configurable: true,
});

// ---------------------------------------------------------------------------
// Intl.PluralRules.
// ---------------------------------------------------------------------------

function initializePluralRules(locales, optionsValue) {
    const requested = C.canonicalLocales(locales);
    const options = C.options(optionsValue);
    const resolved = C.resolve(requested, options, "PluralRules");
    const type = getOption(
        options,
        "type",
        "string",
        ["cardinal", "ordinal"],
        "cardinal",
        "Intl.PluralRules"
    );
    const notation = getOption(
        options,
        "notation",
        "string",
        ["standard", "compact", "scientific", "engineering"],
        "standard",
        "Intl.PluralRules"
    );
    const compactDisplay = getOption(
        options,
        "compactDisplay",
        "string",
        ["short", "long"],
        "short",
        "Intl.PluralRules"
    );
    const digits = setNumberFormatDigitOptions(
        options,
        0,
        3,
        notation === "compact",
        "Intl.PluralRules"
    );
    const baseLocale = stripExtensions(resolved.dataLocale || resolved.locale);
    const dataLocale = C.call("number", "pluralLocale", [baseLocale]).locale;
    return {
        locale: dataLocale,
        dataLocale,
        type,
        notation,
        compactDisplay,
        minimumIntegerDigits: digits.minimumIntegerDigits,
        roundingType: digits.roundingType,
        minimumFractionDigits: digits.minimumFractionDigits,
        maximumFractionDigits: digits.maximumFractionDigits,
        minimumSignificantDigits: digits.minimumSignificantDigits,
        maximumSignificantDigits: digits.maximumSignificantDigits,
        roundingMode: digits.roundingMode,
        roundingIncrement: digits.roundingIncrement,
        trailingZeroDisplay: digits.trailingZeroDisplay,
        pluralCategories: undefined,
    };
}

function pluralOptionArguments(slot) {
    return [
        slot.dataLocale,
        slot.type,
        slot.notation,
        slot.compactDisplay,
        String(slot.minimumIntegerDigits),
        slot.roundingType,
        String(slot.minimumFractionDigits),
        String(slot.maximumFractionDigits),
        String(slot.minimumSignificantDigits),
        String(slot.maximumSignificantDigits),
        slot.roundingMode,
        String(slot.roundingIncrement),
        slot.trailingZeroDisplay,
    ];
}

function pluralRulesSelect(value) {
    const slot = requireSlot(pluralRulesSlots, this, "PluralRules.prototype.select");
    const encoded = toIntlMathematicalValue(value);
    return C.call("number", "select", [encoded.kind, encoded.text, ...pluralOptionArguments(slot)])
        .c;
}

function pluralRulesSelectRange(start, end) {
    const slot = requireSlot(pluralRulesSlots, this, "PluralRules.prototype.selectRange");
    if (start === undefined || end === undefined) {
        throw new TypeError("selectRange requires both start and end");
    }
    const first = toIntlMathematicalValue(start);
    const second = toIntlMathematicalValue(end);
    if (first.isNaN) {
        throw new RangeError("Invalid startRange : NaN");
    }
    if (second.isNaN) {
        throw new RangeError("Invalid endRange : NaN");
    }
    return C.call("number", "selectRange", [
        first.kind,
        first.text,
        second.kind,
        second.text,
        ...pluralOptionArguments(slot),
    ]).c;
}

function pluralRulesResolvedOptions() {
    const slot = requireSlot(pluralRulesSlots, this, "PluralRules.prototype.resolvedOptions");
    if (slot.pluralCategories === undefined) {
        dataProperty(
            slot,
            "pluralCategories",
            C.call("number", "categories", [slot.locale, slot.type]).categories
        );
    }
    const options = {};
    dataProperty(options, "locale", slot.locale);
    dataProperty(options, "type", slot.type);
    dataProperty(options, "notation", slot.notation);
    if (slot.notation === "compact") {
        dataProperty(options, "compactDisplay", slot.compactDisplay);
    }
    dataProperty(options, "minimumIntegerDigits", slot.minimumIntegerDigits);
    if (slot.roundingType === "f") {
        dataProperty(options, "minimumFractionDigits", slot.minimumFractionDigits);
        dataProperty(options, "maximumFractionDigits", slot.maximumFractionDigits);
    } else {
        dataProperty(options, "minimumSignificantDigits", slot.minimumSignificantDigits);
        dataProperty(options, "maximumSignificantDigits", slot.maximumSignificantDigits);
    }
    dataProperty(options, "pluralCategories", copyArray(slot.pluralCategories));
    dataProperty(options, "roundingIncrement", slot.roundingIncrement);
    dataProperty(options, "roundingMode", slot.roundingMode);
    dataProperty(
        options,
        "roundingPriority",
        resolvedRoundingPriority(slot.roundingType, slot.trailingZeroDisplay)
    );
    dataProperty(options, "trailingZeroDisplay", slot.trailingZeroDisplay);
    return options;
}

function PluralRules() {
    const locales = arguments[0];
    const options = arguments[1];
    if (new.target === undefined) {
        throw new TypeError("Constructor Intl.PluralRules requires 'new'");
    }
    pluralRulesSlots.set(this, initializePluralRules(locales, options));
}

const pluralRulesPrototypeMethods = {
    resolvedOptions() {
        return pluralRulesResolvedOptions.call(this);
    },

    select(value) {
        return pluralRulesSelect.call(this, value);
    },

    selectRange(start, end) {
        return pluralRulesSelectRange.call(this, start, end);
    },
};

for (const name of Object.getOwnPropertyNames(pluralRulesPrototypeMethods)) {
    const descriptor = Object.getOwnPropertyDescriptor(pluralRulesPrototypeMethods, name);
    descriptor.enumerable = false;
    Object.defineProperty(PluralRules.prototype, name, descriptor);
}

Object.defineProperty(PluralRules, "prototype", { writable: false });
Object.defineProperty(PluralRules.prototype, Symbol.toStringTag, {
    value: "Intl.PluralRules",
    writable: false,
    enumerable: false,
    configurable: true,
});

const pluralRulesStatics = {
    supportedLocalesOf(locales) {
        const requested = C.canonicalLocales(locales);
        const options = arguments[1];
        if (options === null) {
            throw new TypeError("Intl.PluralRules.supportedLocalesOf called on null or undefined");
        }
        const bag = options === undefined ? C.options(undefined) : C.options(options);
        return C.supported(requested, bag, "PluralRules");
    },
};
Object.defineProperty(PluralRules, "supportedLocalesOf", {
    value: pluralRulesStatics.supportedLocalesOf,
    writable: true,
    enumerable: false,
    configurable: true,
});

C.define("NumberFormat", NumberFormat);
C.define("PluralRules", PluralRules);
