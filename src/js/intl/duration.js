// Intl.DurationFormat (ECMA-402 2026, clause 13).
//
// DurationFormat has no ICU entry point of its own: the ECMA-402 algorithms
// are expressed entirely in terms of Intl.NumberFormat (unit and numeric
// formatting plus formatToParts), Intl.ListFormat (unit lists) and
// Intl.DateTimeFormat (the locale's digital time separator).  The core
// bootstrap installs those services before evaluating this file.
import C from "./core.js";

function install() {
    var IntlObject = C.Intl;
    var NumberFormat = IntlObject.NumberFormat;
    var ListFormat = IntlObject.ListFormat;
    var DateTimeFormat = IntlObject.DateTimeFormat;

    if (
        typeof NumberFormat !== "function" ||
        typeof ListFormat !== "function" ||
        typeof DateTimeFormat !== "function"
    ) {
        // The core bootstrap installs NumberFormat/ListFormat/DateTimeFormat
        // before DurationFormat; reaching this point is an integration bug.
        throw new Error(
            "Intl.DurationFormat requires Intl.NumberFormat, Intl.ListFormat and Intl.DateTimeFormat"
        );
    }

    var states = new WeakMap();

    // Table 20 / Table 24: unit rows in the order used by the constructor,
    // PartitionDurationFormatPattern and resolvedOptions.  `step` is the
    // internal "prevStyle" update position (hours, minutes, seconds,
    // milliseconds and microseconds; nanoseconds does not participate).
    var ROWS = [
        {
            field: "years",
            unit: "years",
            nfUnit: "year",
            styles: ["long", "short", "narrow"],
            digital: "short",
            step: false,
        },
        {
            field: "months",
            unit: "months",
            nfUnit: "month",
            styles: ["long", "short", "narrow"],
            digital: "short",
            step: false,
        },
        {
            field: "weeks",
            unit: "weeks",
            nfUnit: "week",
            styles: ["long", "short", "narrow"],
            digital: "short",
            step: false,
        },
        {
            field: "days",
            unit: "days",
            nfUnit: "day",
            styles: ["long", "short", "narrow"],
            digital: "short",
            step: false,
        },
        {
            field: "hours",
            unit: "hours",
            nfUnit: "hour",
            styles: ["long", "short", "narrow", "numeric", "2-digit"],
            digital: "numeric",
            step: true,
        },
        {
            field: "minutes",
            unit: "minutes",
            nfUnit: "minute",
            styles: ["long", "short", "narrow", "numeric", "2-digit"],
            digital: "numeric",
            step: true,
        },
        {
            field: "seconds",
            unit: "seconds",
            nfUnit: "second",
            styles: ["long", "short", "narrow", "numeric", "2-digit"],
            digital: "numeric",
            step: true,
        },
        {
            field: "milliseconds",
            unit: "milliseconds",
            nfUnit: "millisecond",
            styles: ["long", "short", "narrow", "numeric"],
            digital: "numeric",
            step: true,
        },
        {
            field: "microseconds",
            unit: "microseconds",
            nfUnit: "microsecond",
            styles: ["long", "short", "narrow", "numeric"],
            digital: "numeric",
            step: true,
        },
        {
            field: "nanoseconds",
            unit: "nanoseconds",
            nfUnit: "nanosecond",
            styles: ["long", "short", "narrow", "numeric"],
            digital: "numeric",
            step: false,
        },
    ];

    // Indexes into state.units for the fixed unit table above.
    var UNIT_INDEX = {
        years: 0,
        months: 1,
        weeks: 2,
        days: 3,
        hours: 4,
        minutes: 5,
        seconds: 6,
        milliseconds: 7,
        microseconds: 8,
        nanoseconds: 9,
    };

    // Field access order of ToDurationRecord (ECMA-402 13.5.3).
    var DURATION_ACCESS_ORDER = [
        "days",
        "hours",
        "microseconds",
        "milliseconds",
        "minutes",
        "months",
        "nanoseconds",
        "seconds",
        "weeks",
        "years",
    ];

    // DurationSign order (ECMA-402 13.5.4) is the order of the record fields.
    var DURATION_FIELDS = [
        "years",
        "months",
        "weeks",
        "days",
        "hours",
        "minutes",
        "seconds",
        "milliseconds",
        "microseconds",
        "nanoseconds",
    ];

    var SECOND_FRACTION_UNITS = {
        milliseconds: true,
        microseconds: true,
        nanoseconds: true,
    };

    var THOUSAND = 1000n;
    var MILLION = 1000000n;
    var BILLION = 1000000000n;
    // IsValidDuration rejects |normalizedSeconds| >= 2^53.  The comparison is
    // performed on an exact bigint scale of nanoseconds so that large integer
    // fields cannot lose precision.
    var MAX_NORMALIZED_NANOSECONDS = 9007199254740992n * BILLION;

    // The separator candidates V8/Node recognise.  ICU's
    // DateFormatSymbols.getTimeSeparatorString returns ":" for any other
    // value as well, so unknown values deliberately fall back to ":".
    var TIME_SEPARATORS = { ".": true, ":": true, "\uFF1A": true, "\u066B": true };

    function isObject(value) {
        return (typeof value === "object" && value !== null) || typeof value === "function";
    }

    // CreateDataProperty-based helpers.  Array.prototype and Object.prototype
    // may be tainted (Test262's taint tests install a throwing `push` /
    // numeric setter / inherited property setters); defineProperty creates an
    // own data property without consulting either prototype.
    function append(array, value) {
        Object.defineProperty(array, array.length, {
            value: value,
            writable: true,
            enumerable: true,
            configurable: true,
        });
    }

    function defineData(object, key, value) {
        Object.defineProperty(object, key, {
            value: value,
            writable: true,
            enumerable: true,
            configurable: true,
        });
    }

    function requireState(value) {
        var state = states.get(value);
        if (state === undefined) {
            throw new TypeError("Intl.DurationFormat method called on incompatible receiver");
        }
        return state;
    }

    function asciiLowercase(text) {
        return text.replace(/[A-Z]/g, function (letter) {
            return String.fromCharCode(letter.charCodeAt(0) + 32);
        });
    }

    function stripExtensions(tag) {
        var match = /-[0-9A-Za-z]-/.exec(tag);
        return match === null ? tag : tag.slice(0, match.index);
    }

    function unicodeKeyword(tag, key) {
        var start = tag.indexOf("-u-");
        if (start < 0) {
            return undefined;
        }
        var subtags = tag.slice(start + 3).split("-");
        var index = 0;
        while (index < subtags.length && subtags[index].length >= 3) {
            index += 1; // attributes
        }
        while (index < subtags.length) {
            var current = subtags[index];
            index += 1;
            if (current.length !== 2) {
                return undefined;
            }
            var values = [];
            while (index < subtags.length && subtags[index].length >= 3) {
                append(values, subtags[index]);
                index += 1;
            }
            if (asciiLowercase(current) === key) {
                var joined = "";
                for (var valueIndex = 0; valueIndex < values.length; valueIndex++) {
                    if (valueIndex !== 0) {
                        joined += "-";
                    }
                    joined += values[valueIndex];
                }
                return values.length === 0 ? "true" : asciiLowercase(joined);
            }
        }
        return undefined;
    }

    // GetOptionsObject: undefined becomes a fresh null-prototype object;
    // primitives (including null) throw rather than being coerced.
    function optionsObject(options) {
        if (options === undefined) {
            return C.options(undefined);
        }
        if (isObject(options) === false) {
            throw new TypeError("Intl.DurationFormat options must be an object");
        }
        return options;
    }

    // GetOption with the "string" type (ECMA-402 9.2.11).  The allowed list
    // is scanned manually so a tainted Array.prototype.indexOf is not used.
    function stringOption(options, property, values, fallback) {
        var value = options[property];
        if (value === undefined) {
            return fallback;
        }
        value = C.toString(value);
        if (values !== undefined) {
            var allowed = false;
            for (var index = 0; index < values.length; index++) {
                if (values[index] === value) {
                    allowed = true;
                    break;
                }
            }
            if (allowed === false) {
                throw new RangeError("Invalid value " + value + " for option " + property);
            }
        }
        return value;
    }

    // Resolution option descriptor for "nu" in ResolveOptions.
    function numberingSystemOption(options) {
        var value = options.numberingSystem;
        if (value === undefined) {
            return undefined;
        }
        value = asciiLowercase(C.toString(value));
        // The Unicode locale identifier `type` nonterminal.
        if (!/^[a-z0-9]{3,8}$/.test(value)) {
            throw new RangeError("Invalid numberingSystem option");
        }
        return value;
    }

    // GetNumberOption (ECMA-402 9.2.13).
    function numberOption(options, property, minimum, maximum, fallback) {
        var value = options[property];
        if (value === undefined) {
            return fallback;
        }
        var number = +value;
        if (number !== number || number < minimum || number > maximum) {
            throw new RangeError("Invalid value " + number + " for option " + property);
        }
        var result = Math.floor(number);
        return result === 0 ? 0 : result;
    }

    // ResolveOptions/ResolveLocale for the DurationFormat service.  Its only
    // relevant extension key is "nu", so C.resolve supplies the matched base
    // locale and the requested Unicode extension.  NumberFormat is the
    // existing, spec-tested source for both the locale's default numbering
    // system and whether a candidate value is supported: an unsupported
    // value falls back to the default instead of being reported back.
    function effectiveNumberingSystem(dataLocale, candidate) {
        var options = candidate === undefined ? {} : { numberingSystem: candidate };
        return new NumberFormat(dataLocale, options).resolvedOptions().numberingSystem;
    }

    function resolveLocale(requestedLocales, options) {
        var localeMatcher = stringOption(
            options,
            "localeMatcher",
            ["lookup", "best fit"],
            "best fit"
        );
        var numberingSystem = numberingSystemOption(options);
        var resolution = C.resolve(
            requestedLocales,
            { localeMatcher: localeMatcher },
            "DurationFormat"
        );
        var dataLocale = resolution.dataLocale || stripExtensions(resolution.locale);
        var value = effectiveNumberingSystem(dataLocale, undefined);
        var supportedKeyword = false;

        // A supported Unicode extension value supplies the numbering system
        // and remains reflected in [[Locale]].
        var extensionNu = unicodeKeyword(resolution.locale, "nu");
        if (extensionNu !== undefined) {
            var extensionValue = asciiLowercase(extensionNu);
            if (
                /^[a-z0-9]{3,8}$/.test(extensionValue) &&
                effectiveNumberingSystem(dataLocale, extensionValue) === extensionValue
            ) {
                value = extensionValue;
                supportedKeyword = true;
            }
        }

        // A supported options value overrides it.  If it is the same value,
        // the extension stays part of the resolved locale; if it is
        // unsupported, the extension/options are ignored and the default (or
        // remaining extension value) is used.
        if (numberingSystem !== undefined) {
            var optionValue = effectiveNumberingSystem(dataLocale, numberingSystem);
            if (optionValue === numberingSystem && optionValue !== value) {
                value = optionValue;
                supportedKeyword = false;
            }
        }

        var locale = dataLocale;
        if (supportedKeyword) {
            locale += "-u-nu-" + value;
        }
        return { locale: locale, numberingSystem: value };
    }

    function literalBetween(parts, start, end) {
        var literal = "";
        for (var index = start + 1; index < end; index++) {
            if (parts[index].type === "literal") {
                literal += parts[index].value;
            }
        }
        return literal;
    }

    // DurationFormat instances need the locale's digital time separator
    // ([[HourMinuteSeparator]] / [[MinuteSecondSeparator]]).  Intl.DateTimeFormat
    // exposes the same ICU/CLDR time pattern data; use the literal between the
    // hour/minute/second fields.  Anything that is not one of ICU's known
    // one-character time separators falls back to ":" just like the native
    // V8 implementation (including locales such as fr-CA whose short time
    // pattern uses words instead of punctuation).
    function timeSeparator(locale, numberingSystem) {
        try {
            var formatter = new DateTimeFormat(locale, {
                hour: "numeric",
                minute: "numeric",
                second: "numeric",
                numberingSystem: numberingSystem,
            });
            var parts = formatter.formatToParts(0);
            var hour = -1;
            var minute = -1;
            var second = -1;
            for (var index = 0; index < parts.length; index++) {
                var type = parts[index].type;
                if (type === "hour" && hour < 0) {
                    hour = index;
                } else if (type === "minute" && minute < 0) {
                    minute = index;
                } else if (type === "second" && second < 0) {
                    second = index;
                }
            }
            if (hour < 0 || minute <= hour || second <= minute) {
                return ":";
            }
            var first = literalBetween(parts, hour, minute);
            var secondSeparator = literalBetween(parts, minute, second);
            if (
                first === secondSeparator &&
                first.length === 1 &&
                TIME_SEPARATORS[first] === true
            ) {
                return first;
            }
            return ":";
        } catch (error) {
            return ":";
        }
    }

    // ValidateDurationUnitStyle (ECMA-402 13.5.6.2).
    function validateUnitStyle(unit, style, display, previousStyle) {
        if (display === "always" && style === "fractional") {
            throw new RangeError(
                "Unit " + unit + ' cannot use display "always" with fractional style'
            );
        }
        if (previousStyle === "fractional" && style !== "fractional") {
            throw new RangeError(
                "Unit " + unit + " must use fractional style after a fractional unit"
            );
        }
        if (
            (previousStyle === "numeric" || previousStyle === "2-digit") &&
            style !== "fractional" &&
            style !== "numeric" &&
            style !== "2-digit"
        ) {
            throw new RangeError("Unit " + unit + " must use a numeric style after a numeric unit");
        }
    }

    // GetDurationUnitOptions (ECMA-402 13.5.6).  ICU does not expose the
    // [[TwoDigitHours]] locale flag through any JavaScript API; V8/Node do not
    // apply it either, so numeric hours are not padded unless the caller asks
    // for "2-digit" explicitly.
    function durationUnitOptions(options, row, baseStyle, previousStyle) {
        var style = stringOption(options, row.unit, row.styles, undefined);
        var displayDefault = "always";
        if (style === undefined) {
            if (baseStyle === "digital") {
                style = row.digital;
                if (row.field !== "hours" && row.field !== "minutes" && row.field !== "seconds") {
                    displayDefault = "auto";
                }
            } else if (
                previousStyle === "fractional" ||
                previousStyle === "numeric" ||
                previousStyle === "2-digit"
            ) {
                style = "numeric";
                if (row.field !== "minutes" && row.field !== "seconds") {
                    displayDefault = "auto";
                }
            } else {
                style = baseStyle;
                displayDefault = "auto";
            }
        }
        if (style === "numeric" && SECOND_FRACTION_UNITS[row.field] === true) {
            style = "fractional";
            displayDefault = "auto";
        }
        var display = stringOption(
            options,
            row.unit + "Display",
            ["auto", "always"],
            displayDefault
        );
        validateUnitStyle(row.field, style, display, previousStyle);
        if (
            (row.field === "minutes" || row.field === "seconds") &&
            (previousStyle === "numeric" || previousStyle === "2-digit")
        ) {
            style = "2-digit";
        }
        return { style: style, display: display };
    }

    function initialize(locales, options) {
        var requestedLocales = C.canonicalLocales(locales);
        var options = optionsObject(options);
        var resolved = resolveLocale(requestedLocales, options);
        var style = stringOption(options, "style", ["long", "short", "narrow", "digital"], "short");
        var separator = timeSeparator(resolved.locale, resolved.numberingSystem);
        var units = [];
        var previousStyle = "";
        for (var index = 0; index < ROWS.length; index++) {
            var row = ROWS[index];
            var unitOptions = durationUnitOptions(options, row, style, previousStyle);
            append(units, unitOptions);
            if (row.step) {
                previousStyle = unitOptions.style;
            }
        }
        var fractionalDigits = numberOption(options, "fractionalDigits", 0, 9, undefined);
        return {
            locale: resolved.locale,
            numberingSystem: resolved.numberingSystem,
            style: style,
            units: units,
            separator: separator,
            fractionalDigits: fractionalDigits,
        };
    }

    // ToIntegerIfIntegral (ECMA-402 13.5.2).
    function toIntegerIfIntegral(value) {
        var number = +value;
        if (Number.isInteger(number) === false) {
            throw new RangeError("Duration fields must be integral numbers");
        }
        // Mathematical integers have no negative zero.
        return number === 0 ? 0 : number;
    }

    function durationSign(record) {
        for (var index = 0; index < DURATION_FIELDS.length; index++) {
            var value = record[DURATION_FIELDS[index]];
            if (value < 0) {
                return -1;
            }
            if (value > 0) {
                return 1;
            }
        }
        return 0;
    }

    // IsValidDuration (ECMA-402 13.5.5).
    function validateDuration(record) {
        var sign = 0;
        for (var index = 0; index < DURATION_FIELDS.length; index++) {
            var value = record[DURATION_FIELDS[index]];
            if (value < 0) {
                if (sign > 0) {
                    throw new RangeError("Duration fields must have the same sign");
                }
                sign = -1;
            } else if (value > 0) {
                if (sign < 0) {
                    throw new RangeError("Duration fields must have the same sign");
                }
                sign = 1;
            }
        }
        if (
            Math.abs(record.years) >= 4294967296 ||
            Math.abs(record.months) >= 4294967296 ||
            Math.abs(record.weeks) >= 4294967296
        ) {
            throw new RangeError("Duration years, months and weeks are too large");
        }
        var normalized =
            BigInt(record.days) * 86400n * BILLION +
            BigInt(record.hours) * 3600n * BILLION +
            BigInt(record.minutes) * 60n * BILLION +
            BigInt(record.seconds) * BILLION +
            BigInt(record.milliseconds) * MILLION +
            BigInt(record.microseconds) * THOUSAND +
            BigInt(record.nanoseconds);
        if (normalized >= MAX_NORMALIZED_NANOSECONDS || normalized <= -MAX_NORMALIZED_NANOSECONDS) {
            throw new RangeError("Duration is too large");
        }
    }

    // ToDurationRecord (ECMA-402 13.5.3).
    function toDurationRecord(input) {
        if (isObject(input) === false) {
            if (typeof input === "string") {
                throw new RangeError("Duration strings are not supported");
            }
            throw new TypeError("Duration must be an object");
        }
        var record = {};
        for (var index = 0; index < DURATION_FIELDS.length; index++) {
            defineData(record, DURATION_FIELDS[index], 0);
        }
        var found = false;
        for (var order = 0; order < DURATION_ACCESS_ORDER.length; order++) {
            var field = DURATION_ACCESS_ORDER[order];
            var value = input[field];
            if (value !== undefined) {
                defineData(record, field, toIntegerIfIntegral(value));
                found = true;
            }
        }
        if (found === false) {
            throw new TypeError("Duration must have at least one unit");
        }
        validateDuration(record);
        return record;
    }

    // Decimal text for `total / scale` where scale is one of 1e3/1e6/1e9.
    // Using exact bigint arithmetic keeps seconds and sub-second fields from
    // losing precision when they exceed 2^53.
    function decimalFromScaled(total, scale) {
        var negative = total < 0n;
        var absolute = negative ? -total : total;
        var integer = absolute / scale;
        var fraction = absolute % scale;
        var text = integer.toString();
        if (fraction !== 0n) {
            var digits = fraction.toString();
            var width = scale.toString().length - 1;
            while (digits.length < width) {
                digits = "0" + digits;
            }
            while (digits.charCodeAt(digits.length - 1) === 48) {
                digits = digits.slice(0, digits.length - 1);
            }
            text += "." + digits;
        }
        return negative ? "-" + text : text;
    }

    function numberFormatParts(state, value, options, unit) {
        var formatOptions = {
            numberingSystem: state.numberingSystem,
            useGrouping: options.useGrouping,
        };
        if (options.minimumIntegerDigits !== undefined) {
            formatOptions.minimumIntegerDigits = options.minimumIntegerDigits;
        }
        if (options.signDisplay !== undefined) {
            formatOptions.signDisplay = options.signDisplay;
        }
        if (options.maximumFractionDigits !== undefined) {
            formatOptions.maximumFractionDigits = options.maximumFractionDigits;
            formatOptions.minimumFractionDigits = options.minimumFractionDigits;
            formatOptions.roundingMode = options.roundingMode;
        }
        var formatter = new NumberFormat(state.locale, formatOptions);
        var formatted = formatter.formatToParts(value);
        var result = [];
        for (var index = 0; index < formatted.length; index++) {
            append(result, {
                type: formatted[index].type,
                value: formatted[index].value,
                unit: unit,
            });
        }
        return result;
    }

    function integerOptions(style, signDisplayed) {
        var options = { useGrouping: false };
        if (style === "2-digit") {
            options.minimumIntegerDigits = 2;
        }
        if (signDisplayed === false) {
            options.signDisplay = "never";
        }
        return options;
    }

    // FormatNumericHours (ECMA-402 13.5.9).
    function formatNumericHours(state, value, signDisplayed) {
        return numberFormatParts(
            state,
            value,
            integerOptions(state.units[UNIT_INDEX.hours].style, signDisplayed),
            "hour"
        );
    }

    // FormatNumericMinutes (ECMA-402 13.5.10).
    function formatNumericMinutes(state, value, hoursDisplayed, signDisplayed) {
        var parts = [];
        if (hoursDisplayed) {
            append(parts, { type: "literal", value: state.separator, unit: undefined });
        }
        var formatted = numberFormatParts(
            state,
            value,
            integerOptions(state.units[UNIT_INDEX.minutes].style, signDisplayed),
            "minute"
        );
        for (var index = 0; index < formatted.length; index++) {
            append(parts, formatted[index]);
        }
        return parts;
    }

    // FormatNumericSeconds (ECMA-402 13.5.11).
    function formatNumericSeconds(state, value, minutesDisplayed, signDisplayed) {
        var parts = [];
        if (minutesDisplayed) {
            append(parts, { type: "literal", value: state.separator, unit: undefined });
        }
        var options = integerOptions(state.units[UNIT_INDEX.seconds].style, signDisplayed);
        if (state.fractionalDigits === undefined) {
            options.maximumFractionDigits = 9;
            options.minimumFractionDigits = 0;
        } else {
            options.maximumFractionDigits = state.fractionalDigits;
            options.minimumFractionDigits = state.fractionalDigits;
        }
        options.roundingMode = "trunc";
        var formatted = numberFormatParts(state, value, options, "second");
        for (var index = 0; index < formatted.length; index++) {
            append(parts, formatted[index]);
        }
        return parts;
    }

    function fractionalAddition(state, record, field) {
        if (field === "seconds") {
            return {
                scaled:
                    BigInt(record.seconds) * BILLION +
                    BigInt(record.milliseconds) * MILLION +
                    BigInt(record.microseconds) * THOUSAND +
                    BigInt(record.nanoseconds),
                scale: BILLION,
            };
        }
        if (field === "milliseconds") {
            return {
                scaled:
                    BigInt(record.milliseconds) * MILLION +
                    BigInt(record.microseconds) * THOUSAND +
                    BigInt(record.nanoseconds),
                scale: MILLION,
            };
        }
        return {
            scaled: BigInt(record.microseconds) * THOUSAND + BigInt(record.nanoseconds),
            scale: THOUSAND,
        };
    }

    // FormatNumericUnits (ECMA-402 13.5.12).  `signDisplayed` is the outer
    // PartitionDurationFormatPattern state: a negative sign already consumed
    // by an earlier non-numeric unit must not be printed again here.
    function formatNumericUnits(state, record, firstNumericUnit, signDisplayed) {
        var units = state.units;
        var result = [];
        var sign = durationSign(record);
        var hoursValue = record.hours;
        var minutesValue = record.minutes;
        var secondsValue = record.seconds;
        var secondsFraction = 0n;
        if (record.milliseconds !== 0 || record.microseconds !== 0 || record.nanoseconds !== 0) {
            // In a numeric run seconds style is numeric/2-digit, which forces
            // milliseconds (and therefore the smaller units) to "fractional".
            secondsFraction =
                BigInt(record.milliseconds) * MILLION +
                BigInt(record.microseconds) * THOUSAND +
                BigInt(record.nanoseconds);
        }
        var hoursFormatted =
            firstNumericUnit === "hours" &&
            (hoursValue !== 0 || units[UNIT_INDEX.hours].display === "always");
        var secondsFormatted =
            secondsValue !== 0 ||
            secondsFraction !== 0n ||
            units[UNIT_INDEX.seconds].display === "always";
        var minutesFormatted = false;
        if (firstNumericUnit === "hours" || firstNumericUnit === "minutes") {
            if (hoursFormatted && secondsFormatted) {
                minutesFormatted = true;
            } else if (minutesValue !== 0 || units[UNIT_INDEX.minutes].display === "always") {
                minutesFormatted = true;
            }
        }
        if (hoursFormatted) {
            var hours = hoursValue;
            if (signDisplayed && hours === 0 && sign === -1) {
                hours = -0;
            }
            var hoursParts = formatNumericHours(state, hours, signDisplayed);
            for (var index = 0; index < hoursParts.length; index++) {
                append(result, hoursParts[index]);
            }
            signDisplayed = false;
        }
        if (minutesFormatted) {
            var minutes = minutesValue;
            if (signDisplayed && minutes === 0 && sign === -1) {
                minutes = -0;
            }
            var minutesParts = formatNumericMinutes(state, minutes, hoursFormatted, signDisplayed);
            for (var index = 0; index < minutesParts.length; index++) {
                append(result, minutesParts[index]);
            }
            signDisplayed = false;
        }
        if (secondsFormatted) {
            var seconds;
            if (secondsFraction !== 0n) {
                seconds = decimalFromScaled(
                    BigInt(secondsValue) * BILLION + secondsFraction,
                    BILLION
                );
            } else {
                seconds = secondsValue;
            }
            var secondsParts = formatNumericSeconds(
                state,
                seconds,
                minutesFormatted,
                signDisplayed
            );
            for (var index = 0; index < secondsParts.length; index++) {
                append(result, secondsParts[index]);
            }
        }
        return result;
    }

    // NextUnitFractional (ECMA-402 13.5.8).
    function nextUnitFractional(state, field) {
        if (field === "seconds") {
            return state.units[UNIT_INDEX.milliseconds].style === "fractional";
        }
        if (field === "milliseconds") {
            return state.units[UNIT_INDEX.microseconds].style === "fractional";
        }
        if (field === "microseconds") {
            return state.units[UNIT_INDEX.nanoseconds].style === "fractional";
        }
        return false;
    }

    // PartitionDurationFormatPattern (ECMA-402 13.5.15), excluding the final
    // list formatting step.
    function partitionDurationFormatPattern(state, record) {
        var partitions = [];
        var signDisplayed = true;
        var sign = durationSign(record);
        var numericUnitFound = false;
        for (var index = 0; index < ROWS.length; index++) {
            if (numericUnitFound) {
                break;
            }
            var row = ROWS[index];
            var unitOptions = state.units[index];
            var value = record[row.field];
            if (unitOptions.style === "numeric" || unitOptions.style === "2-digit") {
                var numericParts = formatNumericUnits(state, record, row.field, signDisplayed);
                if (numericParts.length !== 0) {
                    append(partitions, numericParts);
                }
                numericUnitFound = true;
                continue;
            }
            var needsFraction = nextUnitFractional(state, row.field);
            var fraction = null;
            if (needsFraction) {
                fraction = fractionalAddition(state, record, row.field);
                numericUnitFound = true;
            }
            var displayed = fraction === null ? value !== 0 : fraction.scaled !== 0n;
            if (unitOptions.display !== "always" && displayed === false) {
                continue;
            }
            var formattedValue;
            if (fraction !== null) {
                if (fraction.scaled === 0n && signDisplayed && sign === -1) {
                    formattedValue = -0;
                } else {
                    formattedValue = decimalFromScaled(fraction.scaled, fraction.scale);
                }
            } else if (signDisplayed && value === 0 && sign === -1) {
                formattedValue = -0;
            } else {
                formattedValue = value;
            }
            var showSign = signDisplayed;
            if (signDisplayed) {
                signDisplayed = false;
            }
            var parts = unitNumberFormatParts(
                state,
                formattedValue,
                row,
                unitOptions,
                needsFraction,
                showSign
            );
            append(partitions, parts);
        }
        return listFormatParts(state, partitions);
    }

    // Non-numeric units select the "unit" NumberFormat style and unit width
    // directly; only the fractional chain adds precision options.
    function unitNumberFormatParts(state, value, row, unitOptions, needsFraction, showSign) {
        var formatOptions = {
            numberingSystem: state.numberingSystem,
            style: "unit",
            unit: row.nfUnit,
            unitDisplay: unitOptions.style,
        };
        if (showSign === false) {
            formatOptions.signDisplay = "never";
        }
        if (needsFraction) {
            if (state.fractionalDigits === undefined) {
                formatOptions.maximumFractionDigits = 9;
                formatOptions.minimumFractionDigits = 0;
            } else {
                formatOptions.maximumFractionDigits = state.fractionalDigits;
                formatOptions.minimumFractionDigits = state.fractionalDigits;
            }
            formatOptions.roundingMode = "trunc";
        }
        var formatter = new NumberFormat(state.locale, formatOptions);
        var formatted = formatter.formatToParts(value);
        var result = [];
        for (var index = 0; index < formatted.length; index++) {
            append(result, {
                type: formatted[index].type,
                value: formatted[index].value,
                unit: row.nfUnit,
            });
        }
        return result;
    }

    // ListFormatParts (ECMA-402 13.5.14).
    function listFormatParts(state, partitions) {
        if (partitions.length === 0) {
            return [];
        }
        var listStyle = state.style === "digital" ? "short" : state.style;
        var listFormat = new ListFormat(state.locale, {
            type: "unit",
            style: listStyle,
        });
        var strings = [];
        for (var index = 0; index < partitions.length; index++) {
            var partition = partitions[index];
            var text = "";
            for (var part = 0; part < partition.length; part++) {
                text += partition[part].value;
            }
            append(strings, text);
        }
        var formatted = listFormat.formatToParts(strings);
        var result = [];
        var partitionIndex = 0;
        for (var listPart = 0; listPart < formatted.length; listPart++) {
            if (formatted[listPart].type === "element") {
                var parts = partitions[partitionIndex];
                partitionIndex++;
                for (var part = 0; part < parts.length; part++) {
                    append(result, parts[part]);
                }
            } else {
                append(result, {
                    type: "literal",
                    value: formatted[listPart].value,
                    unit: undefined,
                });
            }
        }
        return result;
    }

    function formatParts(state, duration) {
        return partitionDurationFormatPattern(state, toDurationRecord(duration));
    }

    // Built-in methods must not implement [[Construct]].  Object-literal
    // method definitions create non-constructor functions while preserving
    // the required name, length and `this` brand checks.
    var methods = {
        format(duration) {
            var state = requireState(this);
            var parts = formatParts(state, duration);
            var result = "";
            for (var index = 0; index < parts.length; index++) {
                result += parts[index].value;
            }
            return result;
        },

        formatToParts(duration) {
            var state = requireState(this);
            var parts = formatParts(state, duration);
            var result = [];
            for (var index = 0; index < parts.length; index++) {
                var part = parts[index];
                var object = { type: part.type, value: part.value };
                if (part.unit !== undefined) {
                    defineData(object, "unit", part.unit);
                }
                append(result, object);
            }
            return result;
        },

        resolvedOptions() {
            var state = requireState(this);
            var options = {};
            defineData(options, "locale", state.locale);
            defineData(options, "numberingSystem", state.numberingSystem);
            defineData(options, "style", state.style);
            for (var index = 0; index < ROWS.length; index++) {
                var row = ROWS[index];
                var unitOptions = state.units[index];
                defineData(
                    options,
                    row.unit,
                    unitOptions.style === "fractional" ? "numeric" : unitOptions.style
                );
                defineData(options, row.unit + "Display", unitOptions.display);
            }
            if (state.fractionalDigits !== undefined) {
                defineData(options, "fractionalDigits", state.fractionalDigits);
            }
            return options;
        },

        // Function length must be 1 (ECMA-402 13.2.2).
        supportedLocalesOf(locales) {
            var options = arguments.length > 1 ? arguments[1] : undefined;
            return C.supported(locales, options, "DurationFormat");
        },
    };

    // OrdinaryCreateFromConstructor: one Get of NewTarget.prototype, with
    // %Intl.DurationFormat.prototype% as the fallback (not Object.prototype).
    function createInstance(prototype) {
        return Object.create(isObject(prototype) ? prototype : DurationFormat.prototype);
    }

    function DurationFormat() {
        var newTarget = new.target;
        if (newTarget === undefined) {
            throw new TypeError("Constructor Intl.DurationFormat requires 'new'");
        }
        var prototype =
            newTarget === DurationFormat ? DurationFormat.prototype : newTarget.prototype;
        var locales = arguments.length > 0 ? arguments[0] : undefined;
        var options = arguments.length > 1 ? arguments[1] : undefined;
        var state = initialize(locales, options);
        var instance = createInstance(prototype);
        states.set(instance, state);
        return instance;
    }

    var prototype = DurationFormat.prototype;
    Object.defineProperty(prototype, "constructor", {
        value: DurationFormat,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(prototype, "resolvedOptions", {
        value: methods.resolvedOptions,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(prototype, "format", {
        value: methods.format,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(prototype, "formatToParts", {
        value: methods.formatToParts,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(prototype, Symbol.toStringTag, {
        value: "Intl.DurationFormat",
        writable: false,
        enumerable: false,
        configurable: true,
    });
    Object.defineProperty(DurationFormat, "prototype", {
        writable: false,
        enumerable: false,
        configurable: false,
    });
    Object.defineProperty(DurationFormat, "supportedLocalesOf", {
        value: methods.supportedLocalesOf,
        writable: true,
        enumerable: false,
        configurable: true,
    });

    C.define("DurationFormat", DurationFormat);
}

install();
