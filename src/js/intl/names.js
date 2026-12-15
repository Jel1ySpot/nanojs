// Intl.ListFormat, Intl.RelativeTimeFormat and Intl.DisplayNames.
//
// The ICU work (list patterns, relative date patterns, display name data)
// lives in the native names backend.  This file implements the ECMA-402
// observable steps: option reads, StringListFromIterable, unit validation,
// prototype shapes, brands and resolved options.
import C from "./core.js";

function install() {
    const Intl = C.Intl;
    const call = C.call;

    // The Intl bootstrap runs before user code.  Capture the array primitives
    // used below so later changes to Array.prototype (or to the array index
    // accessors) cannot affect constructor or format paths.
    const objectDefineProperty = Object.defineProperty;
    const arrayJoin = Array.prototype.join;
    const arraySlice = Array.prototype.slice;

    function arrayAppend(list, value) {
        objectDefineProperty(list, list.length, {
            value: value,
            writable: true,
            enumerable: true,
            configurable: true,
        });
    }

    function arrayContains(list, value) {
        for (let index = 0; index < list.length; index++) {
            if (list[index] === value) {
                return true;
            }
        }
        return false;
    }

    const WELL_FORMED_NUMBERING_SYSTEM = /^[0-9A-Za-z]{3,8}(?:-[0-9A-Za-z]{3,8})*$/;

    function isObject(value) {
        return (typeof value === "object" && value !== null) || typeof value === "function";
    }

    function requireSlot(map, receiver, message) {
        const slots = isObject(receiver) ? map.get(receiver) : undefined;
        if (slots === undefined) {
            throw new TypeError(message);
        }
        return slots;
    }

    // GetOptionsObject: undefined becomes an empty null-prototype object;
    // primitives and null throw (unlike CoerceOptionsToObject).
    function getOptionsObject(value) {
        if (value === undefined) {
            return C.options(undefined);
        }
        if (!isObject(value)) {
            throw new TypeError("invalid_argument");
        }
        return value;
    }

    function stripExtensions(locale) {
        const parts = String(locale).split("-");
        for (let index = 1; index < parts.length; index++) {
            if (parts[index].length === 1) {
                return arrayJoin.call(arraySlice.call(parts, 0, index), "-");
            }
        }
        return String(locale);
    }

    // Returns the value of the first `nu` keyword in the -u- extension, or
    // undefined.  Values canonicalize to lower case, following Unicode locale
    // identifier rules.
    function numberingSystemExtension(locale) {
        const parts = String(locale).toLowerCase().split("-");
        let index = 1;
        while (index < parts.length) {
            if (parts[index].length !== 1) {
                index++;
                continue;
            }
            const singleton = parts[index++];
            if (singleton !== "u") {
                while (index < parts.length && parts[index].length !== 1) {
                    index++;
                }
                continue;
            }
            // Attributes are 3..8 characters; keys are exactly two.
            while (index < parts.length && parts[index].length !== 1 && parts[index].length !== 2) {
                index++;
            }
            while (index < parts.length && parts[index].length !== 1) {
                const key = parts[index++];
                const values = [];
                while (
                    index < parts.length &&
                    parts[index].length !== 1 &&
                    parts[index].length !== 2
                ) {
                    arrayAppend(values, parts[index++]);
                }
                if (key === "nu") {
                    return values.length === 0 ? "true" : arrayJoin.call(values, "-");
                }
            }
        }
        return undefined;
    }

    // GetOption with a ~required~ default: missing values throw TypeError before
    // any coercion, and unsupported strings throw RangeError.
    function requiredStringOption(options, key, allowed, service) {
        const value = options[key];
        if (value === undefined) {
            throw new TypeError("invalid_argument");
        }
        const string = C.toString(value);
        if (!arrayContains(allowed, string)) {
            throw new RangeError(
                "Value " + string + " out of range for " + service + " options property " + key
            );
        }
        return string;
    }

    // -------------------------------------------------------------------------
    // Intl.ListFormat
    // -------------------------------------------------------------------------

    const listFormatSlots = new WeakMap();

    function stringListFromIterable(iterable) {
        if (iterable === undefined) {
            return [];
        }
        const list = [];
        // `for..of` performs GetIterator and closes the iterator when the body
        // throws, matching StringListFromIterable.
        for (const value of iterable) {
            if (typeof value !== "string") {
                throw new TypeError("Iterable yielded a value which is not a string");
            }
            arrayAppend(list, value);
        }
        return list;
    }

    function listParts(slots, list) {
        const args = [slots.locale, slots.type, slots.style];
        for (let index = 0; index < list.length; index++) {
            arrayAppend(args, C.utf16Hex(list[index]));
        }
        // ICU chooses the separators from the text. Reuse the original JS
        // elements so unpaired surrogates survive the UTF-8 boundary.
        const parts = call("names", "lf-parts", args);
        let item = 0;
        for (let i = 0; i < parts.length; i++) {
            if (parts[i].type !== "element") continue;
            while (list[item] === "") item++;
            parts[i].value = list[item++];
        }
        return parts;
    }

    function ListFormat(locales, options) {
        if (new.target === undefined) {
            throw new TypeError("Constructor Intl.ListFormat requires 'new'");
        }
        // CanonicalizeLocaleList runs before the options object is obtained.
        const requestedLocales = C.canonicalLocales(locales);
        const optionsObject = getOptionsObject(options);
        const resolved = C.resolve(requestedLocales, optionsObject, "ListFormat");
        const type = C.stringOption(
            optionsObject,
            "type",
            ["conjunction", "disjunction", "unit"],
            "conjunction"
        );
        const style = C.stringOption(optionsObject, "style", ["long", "short", "narrow"], "long");
        listFormatSlots.set(this, {
            locale: resolved.dataLocale || resolved.locale,
            type,
            style,
        });
    }

    function format(list) {
        const slots = requireSlot(
            listFormatSlots,
            this,
            "Method Intl.ListFormat.prototype.format called on " + "incompatible receiver"
        );
        const items = stringListFromIterable(list);
        const parts = listParts(slots, items);
        let result = "";
        for (let i = 0; i < parts.length; i++) result += parts[i].value;
        return result;
    }

    function formatToParts(list) {
        const slots = requireSlot(
            listFormatSlots,
            this,
            "Method Intl.ListFormat.prototype.formatToParts called on " + "incompatible receiver"
        );
        const items = stringListFromIterable(list);
        return listParts(slots, items);
    }

    function listFormatResolvedOptions() {
        const slots = requireSlot(
            listFormatSlots,
            this,
            "Method Intl.ListFormat.prototype.resolvedOptions called on " + "incompatible receiver"
        );
        return {
            locale: slots.locale,
            type: slots.type,
            style: slots.style,
        };
    }

    function listFormatSupportedLocalesOf(locales) {
        return C.supported(locales, arguments[1], "ListFormat");
    }

    Object.defineProperty(listFormatResolvedOptions, "name", {
        value: "resolvedOptions",
        configurable: true,
    });
    Object.defineProperty(listFormatSupportedLocalesOf, "name", {
        value: "supportedLocalesOf",
        configurable: true,
    });
    Object.defineProperty(ListFormat, "length", {
        value: 0,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(ListFormat, "prototype", {
        writable: false,
        enumerable: false,
        configurable: false,
    });
    Object.defineProperty(ListFormat.prototype, "constructor", {
        value: ListFormat,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(ListFormat.prototype, "resolvedOptions", {
        value: listFormatResolvedOptions,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(ListFormat.prototype, "format", {
        value: format,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(ListFormat.prototype, "formatToParts", {
        value: formatToParts,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(ListFormat, "supportedLocalesOf", {
        value: listFormatSupportedLocalesOf,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(ListFormat.prototype, Symbol.toStringTag, {
        value: "Intl.ListFormat",
        writable: false,
        enumerable: false,
        configurable: true,
    });

    // -------------------------------------------------------------------------
    // Intl.RelativeTimeFormat
    // -------------------------------------------------------------------------

    const relativeTimeFormatSlots = new WeakMap();
    const SINGULAR_UNITS = ["second", "minute", "hour", "day", "week", "month", "quarter", "year"];

    function RelativeTimeFormat(locales, options) {
        if (new.target === undefined) {
            throw new TypeError("Constructor Intl.RelativeTimeFormat requires 'new'");
        }
        // CanonicalizeLocaleList runs before CoerceOptionsToObject.
        const requestedLocales = C.canonicalLocales(locales);
        const optionsObject = C.options(options);
        const resolved = C.resolve(requestedLocales, optionsObject, "RelativeTimeFormat");

        const numberingSystemValue = optionsObject.numberingSystem;
        let explicitNumberingSystem = "";
        if (numberingSystemValue !== undefined) {
            const value = C.toString(numberingSystemValue);
            if (!WELL_FORMED_NUMBERING_SYSTEM.test(value)) {
                throw new RangeError("Invalid numberingSystem : " + value);
            }
            explicitNumberingSystem = value.toLowerCase();
        }

        const style = C.stringOption(optionsObject, "style", ["long", "short", "narrow"], "long");
        const numeric = C.stringOption(optionsObject, "numeric", ["always", "auto"], "always");

        // ResolveLocale keeps the `nu` extension only when it survives the
        // option-vs-extension precedence rules; C.resolve supplies the matched
        // base locale, while this layer owns ECMA-402 numbering-system support.
        const baseLocale = resolved.dataLocale || stripExtensions(resolved.locale);
        const extensionNumberingSystem = numberingSystemExtension(resolved.locale);
        const defaultInit = call("names", "rtf-init", [baseLocale, ""]);
        let extensionSupported = false;
        if (extensionNumberingSystem !== undefined) {
            extensionSupported =
                call("names", "rtf-init", [baseLocale, extensionNumberingSystem])
                    .numberingSystem === extensionNumberingSystem;
        }
        let explicitSupported = false;
        if (explicitNumberingSystem !== "") {
            explicitSupported =
                call("names", "rtf-init", [baseLocale, explicitNumberingSystem]).numberingSystem ===
                explicitNumberingSystem;
        }

        let numberingSystem;
        let locale = baseLocale;
        if (explicitSupported) {
            numberingSystem = explicitNumberingSystem;
            if (extensionNumberingSystem === explicitNumberingSystem) {
                locale = baseLocale + "-u-nu-" + extensionNumberingSystem;
            }
        } else if (extensionSupported) {
            numberingSystem = extensionNumberingSystem;
            locale = baseLocale + "-u-nu-" + extensionNumberingSystem;
        } else {
            numberingSystem = defaultInit.numberingSystem;
        }

        relativeTimeFormatSlots.set(this, {
            locale,
            style,
            numeric,
            numberingSystem,
        });
    }

    function singularUnit(unit, method) {
        if (unit === "seconds") {
            return "second";
        }
        if (unit === "minutes") {
            return "minute";
        }
        if (unit === "hours") {
            return "hour";
        }
        if (unit === "days") {
            return "day";
        }
        if (unit === "weeks") {
            return "week";
        }
        if (unit === "months") {
            return "month";
        }
        if (unit === "quarters") {
            return "quarter";
        }
        if (unit === "years") {
            return "year";
        }
        if (arrayContains(SINGULAR_UNITS, unit)) {
            return unit;
        }
        throw new RangeError("Invalid unit argument for " + method + "() '" + unit + "'");
    }

    function relativeTimeArguments(slots, value, unit, method) {
        // ToNumber then ToString, before the finite and unit checks.  Unary plus
        // is the abstract ToNumber: it rejects BigInt and Symbol, unlike the
        // Number constructor.
        const number = +value;
        const unitString = C.toString(unit);
        if (!Number.isFinite(number)) {
            throw new RangeError("Value need to be finite number for " + method + "()");
        }
        const canonicalUnit = singularUnit(unitString, method);
        const valueString = Object.is(number, -0) ? "-0" : String(number);
        return [
            slots.locale,
            slots.style,
            slots.numeric,
            slots.numberingSystem,
            valueString,
            canonicalUnit,
        ];
    }

    function relativeFormat(value, unit) {
        const slots = requireSlot(
            relativeTimeFormatSlots,
            this,
            "Method Intl.RelativeTimeFormat.prototype.format called on " + "incompatible receiver"
        );
        const args = relativeTimeArguments(
            slots,
            value,
            unit,
            "Intl.RelativeTimeFormat.prototype.format"
        );
        return call("names", "rtf-format", args).value;
    }

    function relativeFormatToParts(value, unit) {
        const slots = requireSlot(
            relativeTimeFormatSlots,
            this,
            "Method Intl.RelativeTimeFormat.prototype.formatToParts called on " +
                "incompatible receiver"
        );
        const args = relativeTimeArguments(
            slots,
            value,
            unit,
            "Intl.RelativeTimeFormat.prototype.formatToParts"
        );
        return call("names", "rtf-parts", args).parts;
    }

    function relativeTimeFormatResolvedOptions() {
        const slots = requireSlot(
            relativeTimeFormatSlots,
            this,
            "Method Intl.RelativeTimeFormat.prototype.resolvedOptions called on " +
                "incompatible receiver"
        );
        return {
            locale: slots.locale,
            style: slots.style,
            numeric: slots.numeric,
            numberingSystem: slots.numberingSystem,
        };
    }

    function relativeTimeFormatSupportedLocalesOf(locales) {
        return C.supported(locales, arguments[1], "RelativeTimeFormat");
    }

    Object.defineProperty(relativeFormat, "name", {
        value: "format",
        configurable: true,
    });
    Object.defineProperty(relativeFormatToParts, "name", {
        value: "formatToParts",
        configurable: true,
    });
    Object.defineProperty(relativeTimeFormatResolvedOptions, "name", {
        value: "resolvedOptions",
        configurable: true,
    });
    Object.defineProperty(relativeTimeFormatSupportedLocalesOf, "name", {
        value: "supportedLocalesOf",
        configurable: true,
    });
    Object.defineProperty(RelativeTimeFormat, "length", {
        value: 0,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(RelativeTimeFormat, "prototype", {
        writable: false,
        enumerable: false,
        configurable: false,
    });
    Object.defineProperty(RelativeTimeFormat.prototype, "constructor", {
        value: RelativeTimeFormat,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(RelativeTimeFormat.prototype, "resolvedOptions", {
        value: relativeTimeFormatResolvedOptions,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(RelativeTimeFormat.prototype, "format", {
        value: relativeFormat,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(RelativeTimeFormat.prototype, "formatToParts", {
        value: relativeFormatToParts,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(RelativeTimeFormat, "supportedLocalesOf", {
        value: relativeTimeFormatSupportedLocalesOf,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(RelativeTimeFormat.prototype, Symbol.toStringTag, {
        value: "Intl.RelativeTimeFormat",
        writable: false,
        enumerable: false,
        configurable: true,
    });

    // -------------------------------------------------------------------------
    // Intl.DisplayNames
    // -------------------------------------------------------------------------

    const displayNamesSlots = new WeakMap();
    const DISPLAY_NAMES_TYPES = [
        "language",
        "region",
        "script",
        "currency",
        "calendar",
        "dateTimeField",
    ];

    function DisplayNames(locales, options) {
        if (new.target === undefined) {
            throw new TypeError("Constructor Intl.DisplayNames requires 'new'");
        }
        // CanonicalizeLocaleList runs before the ~require-options~ check.
        const requestedLocales = C.canonicalLocales(locales);
        if (options === undefined) {
            // ResolveOptions with ~require-options~.
            throw new TypeError("invalid_argument");
        }
        const optionsObject = getOptionsObject(options);
        const resolved = C.resolve(requestedLocales, optionsObject, "DisplayNames");

        const style = C.stringOption(optionsObject, "style", ["long", "short", "narrow"], "long");
        const type = requiredStringOption(
            optionsObject,
            "type",
            DISPLAY_NAMES_TYPES,
            "Intl.DisplayNames"
        );
        const fallback = C.stringOption(optionsObject, "fallback", ["code", "none"], "code");
        // Read even when the type is not "language" (GetOption is observable).
        const languageDisplay = C.stringOption(
            optionsObject,
            "languageDisplay",
            ["dialect", "standard"],
            "dialect"
        );

        displayNamesSlots.set(this, {
            locale: resolved.dataLocale || resolved.locale,
            style,
            type,
            fallback,
            languageDisplay,
        });
    }

    function displayNamesOf(code) {
        const slots = requireSlot(
            displayNamesSlots,
            this,
            "Method Intl.DisplayNames.prototype.of called on " + "incompatible receiver"
        );
        const text = C.toString(code);
        const result = call("names", "dn-of", [
            slots.locale,
            slots.style,
            slots.type,
            slots.fallback,
            slots.languageDisplay,
            C.utf16Hex(text),
        ]);
        if (result.value !== null) {
            return result.value;
        }
        if (slots.fallback === "code") {
            return result.code;
        }
        return undefined;
    }

    function displayNamesResolvedOptions() {
        const slots = requireSlot(
            displayNamesSlots,
            this,
            "Method Intl.DisplayNames.prototype.resolvedOptions called on " +
                "incompatible receiver"
        );
        const options = {
            locale: slots.locale,
            style: slots.style,
            type: slots.type,
            fallback: slots.fallback,
        };
        if (slots.type === "language") {
            options.languageDisplay = slots.languageDisplay;
        }
        return options;
    }

    function displayNamesSupportedLocalesOf(locales) {
        return C.supported(locales, arguments[1], "DisplayNames");
    }

    Object.defineProperty(displayNamesOf, "name", {
        value: "of",
        configurable: true,
    });
    Object.defineProperty(displayNamesResolvedOptions, "name", {
        value: "resolvedOptions",
        configurable: true,
    });
    Object.defineProperty(displayNamesSupportedLocalesOf, "name", {
        value: "supportedLocalesOf",
        configurable: true,
    });
    Object.defineProperty(DisplayNames, "prototype", {
        writable: false,
        enumerable: false,
        configurable: false,
    });
    Object.defineProperty(DisplayNames.prototype, "constructor", {
        value: DisplayNames,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(DisplayNames.prototype, "resolvedOptions", {
        value: displayNamesResolvedOptions,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(DisplayNames.prototype, "of", {
        value: displayNamesOf,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(DisplayNames, "supportedLocalesOf", {
        value: displayNamesSupportedLocalesOf,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(DisplayNames.prototype, Symbol.toStringTag, {
        value: "Intl.DisplayNames",
        writable: false,
        enumerable: false,
        configurable: true,
    });

    C.define("ListFormat", ListFormat);
    C.define("RelativeTimeFormat", RelativeTimeFormat);
    C.define("DisplayNames", DisplayNames);
}

install();
