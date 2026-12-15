// Intl.DateTimeFormat.
//
// ECMA-402 option processing, locale/extension handling, the Date clipping
// rules and the public object surface are implemented here.  All calendar,
// time zone and pattern work is delegated to the native "date" backend.
//
// The file intentionally follows the same shape as the other Intl wrappers in
// this directory: one module, a WeakMap for realm-local slots, and a small set of
// helpers shared by the constructor and Date.prototype.toLocale* hooks.

import C from "./core.js";

if (
    !C ||
    typeof C.call !== "function" ||
    typeof C.options !== "function" ||
    typeof C.resolve !== "function" ||
    typeof C.supported !== "function" ||
    typeof C.define !== "function" ||
    C.Intl === undefined
) {
    throw new Error("nanojs:intl:date requires the Intl bootstrap");
}

const Intl = C.Intl;
const dateTimeFormatSlots = new WeakMap();
const fallbackSymbol =
    typeof C.fallbackSymbol === "symbol" ? C.fallbackSymbol : Symbol("IntlLegacyConstructedSymbol");
if (typeof C.fallbackSymbol !== "symbol") {
    try {
        C.fallbackSymbol = fallbackSymbol;
    } catch (error) {
        // The bootstrap owns C; a non-writable property is still usable as a
        // local symbol for this realm.
    }
}

const WEEKDAY_VALUES = ["narrow", "short", "long"];
const ERA_VALUES = ["narrow", "short", "long"];
const YEAR_VALUES = ["2-digit", "numeric"];
const MONTH_VALUES = ["2-digit", "numeric", "narrow", "short", "long"];
const DAY_VALUES = ["2-digit", "numeric"];
const DAY_PERIOD_VALUES = ["narrow", "short", "long"];
const HOUR_VALUES = ["2-digit", "numeric"];
const MINUTE_VALUES = ["2-digit", "numeric"];
const SECOND_VALUES = ["2-digit", "numeric"];
const TIME_ZONE_NAME_VALUES = [
    "short",
    "long",
    "shortOffset",
    "longOffset",
    "shortGeneric",
    "longGeneric",
];
const DATE_STYLE_VALUES = ["full", "long", "medium", "short"];
const HOUR_CYCLE_VALUES = ["h11", "h12", "h23", "h24"];
const WELL_FORMED_TYPE = /^[0-9A-Za-z]{3,8}(?:-[0-9A-Za-z]{3,8})*$/;
const HOUR_CYCLE_PATTERN = /^h(?:11|12|23|24)$/;

// ---------------------------------------------------------------------------
// Abstract operations and small helpers.
// ---------------------------------------------------------------------------

function isObject(value) {
    return (typeof value === "object" && value !== null) || typeof value === "function";
}

// OrdinaryHasInstance must be used instead of `instanceof` so a user-installed
// Symbol.hasInstance on Intl.DateTimeFormat is not consulted.
function ordinaryHasInstance(constructor, value) {
    if (!isObject(value) || typeof constructor !== "function") {
        return false;
    }
    const prototype = constructor.prototype;
    if (!isObject(prototype)) {
        return false;
    }
    let current = value;
    for (;;) {
        current = Object.getPrototypeOf(current);
        if (current === null) {
            return false;
        }
        if (current === prototype) {
            return true;
        }
    }
}

function incompatibleReceiver(name) {
    return new TypeError("Method Intl.DateTimeFormat." + name + " called on incompatible receiver");
}

function requireSlot(receiver, name) {
    const slot = dateTimeFormatSlots.get(receiver);
    if (slot === undefined) {
        throw incompatibleReceiver(name);
    }
    return slot;
}

// resolvedOptions and the format getter support the normative optional
// legacy constructor mode.  formatToParts/formatRange keep a strict brand
// check, matching the Test262 expectations for fake wrappers.
function unwrapSlot(receiver, name) {
    if (!isObject(receiver)) {
        throw incompatibleReceiver(name);
    }
    let slot = dateTimeFormatSlots.get(receiver);
    if (slot !== undefined) {
        return slot;
    }
    if (ordinaryHasInstance(DateTimeFormat, receiver)) {
        const fallback = receiver[fallbackSymbol];
        slot = dateTimeFormatSlots.get(fallback);
        if (slot !== undefined) {
            return slot;
        }
    }
    throw incompatibleReceiver(name);
}

function getOption(options, property, type, values, fallback) {
    let value = options[property];
    if (value === undefined) {
        return fallback;
    }
    if (type === "boolean") {
        return Boolean(value);
    }
    value = C.toString(value);
    if (values !== undefined) {
        let allowed = false;
        for (let index = 0; index < values.length; index += 1) {
            if (values[index] === value) {
                allowed = true;
                break;
            }
        }
        if (!allowed) {
            throw new RangeError(
                "Value " +
                    value +
                    " out of range for Intl.DateTimeFormat options property " +
                    property
            );
        }
    }
    return value;
}

function getNumberOption(options, property, minimum, maximum, fallback) {
    let value = options[property];
    if (value === undefined) {
        return fallback;
    }
    value = +value;
    if (Number.isNaN(value) || value < minimum || value > maximum) {
        throw new RangeError(property + " value is out of range.");
    }
    return Math.floor(value);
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
        index += 1;
    }
    while (index < subtags.length) {
        const current = subtags[index];
        index += 1;
        if (current.length !== 2) {
            return undefined;
        }
        const values = [];
        while (index < subtags.length && subtags[index].length >= 3) {
            values.push(subtags[index]);
            index += 1;
        }
        if (current.toLowerCase() === key) {
            return values.length === 0 ? "true" : values.join("-").toLowerCase();
        }
    }
    return undefined;
}

function calendarOption(options) {
    const value = options.calendar;
    if (value === undefined) {
        return undefined;
    }
    const text = C.toString(value);
    if (!WELL_FORMED_TYPE.test(text)) {
        throw new RangeError("Invalid calendar : " + text);
    }
    return text.toLowerCase();
}

function numberingSystemOption(options) {
    const value = options.numberingSystem;
    if (value === undefined) {
        return undefined;
    }
    const text = C.toString(value);
    if (!WELL_FORMED_TYPE.test(text)) {
        throw new RangeError("Invalid numberingSystem : " + text);
    }
    return text.toLowerCase();
}

function validate(kind, locale, value) {
    return C.call("date", "validate", [kind, locale, value]);
}

function toNumber(value) {
    return +value;
}

function clipTime(value) {
    if (!Number.isFinite(value) || Math.abs(value) > 8640000000000000) {
        throw new RangeError("Invalid time value");
    }
    const clipped = Math.trunc(value);
    return clipped === 0 ? 0 : clipped;
}

function timeString(value) {
    return String(clipTime(value));
}

function buildRequest(slot) {
    return [
        slot.dataLocale,
        slot.calendar,
        slot.numberingSystemOption,
        slot.timeZone,
        slot.dateStyle || "",
        slot.timeStyle || "",
        slot.weekday || "",
        slot.era || "",
        slot.year || "",
        slot.month || "",
        slot.day || "",
        slot.dayPeriod || "",
        slot.hour || "",
        slot.minute || "",
        slot.second || "",
        slot.fractionalSecondDigits === undefined ? "" : String(slot.fractionalSecondDigits),
        slot.timeZoneName || "",
        slot.hourCycleOption || "",
        slot.hour12Option === undefined ? "" : slot.hour12Option ? "true" : "false",
        slot.hourCycleExtension || "",
    ];
}

function reportedLocale(base, keepCa, keepNu, keepHc, calendarExtension, numbering, hourCycle) {
    let extension = "";
    if (keepCa) {
        extension = "ca-" + calendarExtension;
    }
    if (keepHc) {
        extension += (extension === "" ? "" : "-") + "hc-" + hourCycle;
    }
    if (keepNu) {
        extension += (extension === "" ? "" : "-") + "nu-" + numbering;
    }
    return extension === "" ? base : base + "-u-" + extension;
}

// ---------------------------------------------------------------------------
// Initialization.
// ---------------------------------------------------------------------------

function initializeDateTimeFormat(target, locales, optionsValue, required, defaults) {
    const options = C.options(optionsValue);
    const resolved = C.resolve(locales, options, "DateTimeFormat");
    const dataLocale = stripExtensions(resolved.dataLocale || resolved.locale);
    const baseLocale = stripExtensions(resolved.locale);

    const calendarValue = calendarOption(options);
    const numberingValue = numberingSystemOption(options);
    const hour12Value = getOption(options, "hour12", "boolean", undefined, undefined);
    const hourCycleValue = getOption(options, "hourCycle", "string", HOUR_CYCLE_VALUES, undefined);

    const timeZoneValue = options.timeZone;
    let timeZone;
    if (timeZoneValue === undefined) {
        timeZone = C.call("date", "default-timezone", []);
    } else {
        timeZone = C.call("date", "timezone", [C.toString(timeZoneValue)]);
    }

    const extensionCalendar = unicodeKeyword(resolved.locale, "ca");
    const extensionNumbering = unicodeKeyword(resolved.locale, "nu");
    const extensionHourCycle = unicodeKeyword(resolved.locale, "hc");

    // Canonicalize both the Unicode extension value and the explicit option
    // through ICU.  An unsupported option is ignored; it only shadows the
    // extension when it resolves to a different supported value.
    const extensionCalendarResult =
        extensionCalendar !== undefined
            ? validate("calendar", dataLocale, extensionCalendar.toLowerCase())
            : null;
    const optionCalendarResult =
        calendarValue !== undefined ? validate("calendar", dataLocale, calendarValue) : null;

    let calendar = "";
    let keepCa = false;
    if (optionCalendarResult !== null && optionCalendarResult.valid) {
        if (
            extensionCalendarResult !== null &&
            extensionCalendarResult.valid &&
            extensionCalendarResult.value === optionCalendarResult.value
        ) {
            calendar = extensionCalendarResult.value;
            keepCa = true;
        } else {
            calendar = optionCalendarResult.value;
        }
    } else if (extensionCalendarResult !== null && extensionCalendarResult.valid) {
        calendar = extensionCalendarResult.value;
        keepCa = true;
    }

    const extensionNumberingResult =
        extensionNumbering !== undefined
            ? validate("numberingSystem", dataLocale, extensionNumbering.toLowerCase())
            : null;
    const optionNumberingResult =
        numberingValue !== undefined
            ? validate("numberingSystem", dataLocale, numberingValue)
            : null;

    let numberingSystem = "";
    let keepNu = false;
    if (optionNumberingResult !== null && optionNumberingResult.valid) {
        if (
            extensionNumberingResult !== null &&
            extensionNumberingResult.valid &&
            extensionNumberingResult.value === optionNumberingResult.value
        ) {
            numberingSystem = extensionNumberingResult.value;
            keepNu = true;
        } else {
            numberingSystem = optionNumberingResult.value;
        }
    } else if (extensionNumberingResult !== null && extensionNumberingResult.valid) {
        numberingSystem = extensionNumberingResult.value;
        keepNu = true;
    }

    let hourCycleExtension = "";
    if (extensionHourCycle !== undefined && HOUR_CYCLE_PATTERN.test(extensionHourCycle)) {
        hourCycleExtension = extensionHourCycle;
    }

    // Read the component table in specification order.  fractionalSecondDigits
    // is read just before timeZoneName, matching the observable property order.
    const weekday = getOption(options, "weekday", "string", WEEKDAY_VALUES, undefined);
    const era = getOption(options, "era", "string", ERA_VALUES, undefined);
    const year = getOption(options, "year", "string", YEAR_VALUES, undefined);
    const month = getOption(options, "month", "string", MONTH_VALUES, undefined);
    const day = getOption(options, "day", "string", DAY_VALUES, undefined);
    const dayPeriod = getOption(options, "dayPeriod", "string", DAY_PERIOD_VALUES, undefined);
    const hour = getOption(options, "hour", "string", HOUR_VALUES, undefined);
    const minute = getOption(options, "minute", "string", MINUTE_VALUES, undefined);
    const second = getOption(options, "second", "string", SECOND_VALUES, undefined);
    let fractionalSecondDigits = getNumberOption(
        options,
        "fractionalSecondDigits",
        1,
        3,
        undefined
    );
    const timeZoneName = getOption(
        options,
        "timeZoneName",
        "string",
        TIME_ZONE_NAME_VALUES,
        undefined
    );
    getOption(options, "formatMatcher", "string", ["basic", "best fit"], "best fit");
    const dateStyle = getOption(options, "dateStyle", "string", DATE_STYLE_VALUES, undefined);
    const timeStyle = getOption(options, "timeStyle", "string", DATE_STYLE_VALUES, undefined);

    const hasExplicitComponents =
        weekday !== undefined ||
        era !== undefined ||
        year !== undefined ||
        month !== undefined ||
        day !== undefined ||
        dayPeriod !== undefined ||
        hour !== undefined ||
        minute !== undefined ||
        second !== undefined ||
        fractionalSecondDigits !== undefined ||
        timeZoneName !== undefined;

    let resolvedWeekday = weekday;
    let resolvedEra = era;
    let resolvedYear = year;
    let resolvedMonth = month;
    let resolvedDay = day;
    let resolvedDayPeriod = dayPeriod;
    let resolvedHour = hour;
    let resolvedMinute = minute;
    let resolvedSecond = second;
    let resolvedFractionalSecondDigits = fractionalSecondDigits;

    if (dateStyle !== undefined || timeStyle !== undefined) {
        if (hasExplicitComponents) {
            throw new TypeError("Invalid option : option");
        }
        if (required === "date" && timeStyle !== undefined) {
            throw new TypeError("Invalid option : timeStyle");
        }
        if (required === "time" && dateStyle !== undefined) {
            throw new TypeError("Invalid option : dateStyle");
        }
    } else {
        let needDefaults = true;
        if (required === "date" || required === "any") {
            if (
                resolvedWeekday !== undefined ||
                resolvedYear !== undefined ||
                resolvedMonth !== undefined ||
                resolvedDay !== undefined
            ) {
                needDefaults = false;
            }
        }
        if (required === "time" || required === "any") {
            if (
                resolvedDayPeriod !== undefined ||
                resolvedHour !== undefined ||
                resolvedMinute !== undefined ||
                resolvedSecond !== undefined ||
                resolvedFractionalSecondDigits !== undefined
            ) {
                needDefaults = false;
            }
        }
        if (needDefaults && (defaults === "date" || defaults === "all")) {
            resolvedYear = "numeric";
            resolvedMonth = "numeric";
            resolvedDay = "numeric";
        }
        if (needDefaults && (defaults === "time" || defaults === "all")) {
            resolvedHour = "numeric";
            resolvedMinute = "numeric";
            resolvedSecond = "numeric";
        }
    }

    const slot = {
        dataLocale: dataLocale,
        calendar: calendar,
        numberingSystemOption: numberingSystem,
        timeZone: timeZone,
        dateStyle: dateStyle,
        timeStyle: timeStyle,
        weekday: resolvedWeekday,
        era: resolvedEra,
        year: resolvedYear,
        month: resolvedMonth,
        day: resolvedDay,
        dayPeriod: resolvedDayPeriod,
        hour: resolvedHour,
        minute: resolvedMinute,
        second: resolvedSecond,
        fractionalSecondDigits: resolvedFractionalSecondDigits,
        timeZoneName: timeZoneName,
        hourCycleOption: hourCycleValue || "",
        hour12Option: hour12Value,
        hourCycleExtension: hourCycleExtension,
        request: undefined,
        metadata: undefined,
        locale: undefined,
        numberingSystem: undefined,
        boundFormat: undefined,
    };
    slot.request = buildRequest(slot);

    const metadata = C.call("date", "resolved", slot.request);

    // The locale reported by resolvedOptions only keeps Unicode extension keys
    // that the resolution actually used.  Explicit options that differ from an
    // input extension remove that extension.
    let keepHc = hourCycleExtension !== "";
    if ((hour12Value !== undefined || hourCycleValue !== undefined) && hourCycleExtension !== "") {
        keepHc = metadata.hourCycle === hourCycleExtension;
    }

    slot.metadata = metadata;
    slot.calendar = metadata.calendar;
    slot.numberingSystem = metadata.numberingSystem;
    let reportedCalendarExtension = calendar || metadata.calendar;
    if (keepCa && extensionCalendar !== undefined) {
        const lower = extensionCalendar.toLowerCase();
        reportedCalendarExtension =
            lower === "islamic" || lower === "islamic-rgsa" ? lower : extensionCalendarResult.value;
    }
    slot.locale = reportedLocale(
        baseLocale,
        keepCa,
        keepNu,
        keepHc,
        reportedCalendarExtension,
        numberingSystem || metadata.numberingSystem,
        hourCycleExtension
    );

    dateTimeFormatSlots.set(target, slot);
    return target;
}

// ---------------------------------------------------------------------------
// Constructor and prototype.
// ---------------------------------------------------------------------------

function DateTimeFormat(locales, options) {
    if (new.target !== undefined) {
        initializeDateTimeFormat(this, locales, options, "any", "date");
        return;
    }
    const instance = Object.create(DateTimeFormat.prototype);
    initializeDateTimeFormat(instance, locales, options, "any", "date");
    // ChainDateTimeFormat: when called without new and the receiver inherits
    // from %Intl.DateTimeFormat.prototype%, return the receiver and associate
    // the newly constructed formatter through %Intl%.[[FallbackSymbol]].
    if (isObject(this) && ordinaryHasInstance(DateTimeFormat, this)) {
        Object.defineProperty(this, fallbackSymbol, {
            value: instance,
            writable: false,
            enumerable: false,
            configurable: false,
        });
        return this;
    }
    return instance;
}

Object.defineProperty(DateTimeFormat, "prototype", { writable: false });
Object.defineProperty(DateTimeFormat, "length", {
    value: 0,
    writable: false,
    enumerable: false,
    configurable: true,
});

function formatToPartsDateTime(date) {
    const slot = requireSlot(this, "formatToParts");
    const value = date === undefined ? Date.now() : toNumber(date);
    return C.call("date", "parts", [timeString(value)].concat(slot.request));
}

function formatRangeDateTime(startDate, endDate) {
    const slot = requireSlot(this, "formatRange");
    if (startDate === undefined || endDate === undefined) {
        throw new TypeError("Invalid time value");
    }
    const start = toNumber(startDate);
    const end = toNumber(endDate);
    return C.call("date", "range", [timeString(start), timeString(end)].concat(slot.request));
}

function formatRangeToPartsDateTime(startDate, endDate) {
    const slot = requireSlot(this, "formatRangeToParts");
    if (startDate === undefined || endDate === undefined) {
        throw new TypeError("Invalid time value");
    }
    const start = toNumber(startDate);
    const end = toNumber(endDate);
    const parts = C.call(
        "date",
        "rangeToParts",
        [timeString(start), timeString(end)].concat(slot.request)
    );
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        parts[i] = { type: part[0], value: part[1], source: part[2] };
    }
    return parts;
}

function createDataProperty(object, key, value) {
    Object.defineProperty(object, key, {
        value: value,
        writable: true,
        enumerable: true,
        configurable: true,
    });
}

function resolvedOptionsDateTime() {
    const slot = unwrapSlot(this, "resolvedOptions");
    const metadata = slot.metadata;
    const options = {};
    createDataProperty(options, "locale", slot.locale);
    createDataProperty(options, "calendar", metadata.calendar);
    if (metadata.numberingSystem) {
        createDataProperty(options, "numberingSystem", metadata.numberingSystem);
    }
    createDataProperty(options, "timeZone", slot.timeZone);
    if (metadata.hourCycle !== undefined && metadata.hourCycle !== "") {
        createDataProperty(options, "hourCycle", metadata.hourCycle);
        createDataProperty(options, "hour12", metadata.hour12);
    }
    const componentKeys = [
        "weekday",
        "era",
        "year",
        "month",
        "day",
        "dayPeriod",
        "hour",
        "minute",
        "second",
    ];
    for (const key of componentKeys) {
        if (Object.prototype.hasOwnProperty.call(metadata, key)) {
            createDataProperty(options, key, metadata[key]);
        }
    }
    if (Object.prototype.hasOwnProperty.call(metadata, "fractionalSecondDigits")) {
        createDataProperty(options, "fractionalSecondDigits", metadata.fractionalSecondDigits);
    }
    if (Object.prototype.hasOwnProperty.call(metadata, "timeZoneName")) {
        createDataProperty(options, "timeZoneName", metadata.timeZoneName);
    }
    if (slot.dateStyle !== undefined) {
        createDataProperty(options, "dateStyle", slot.dateStyle);
    }
    if (slot.timeStyle !== undefined) {
        createDataProperty(options, "timeStyle", slot.timeStyle);
    }
    return options;
}

function getFormatDateTime() {
    const slot = unwrapSlot(this, "format");
    if (slot.boundFormat === undefined) {
        const bound = {
            format(date) {
                const value = date === undefined ? Date.now() : toNumber(date);
                return C.call("date", "format", [timeString(value)].concat(slot.request));
            },
        }.format;
        Object.defineProperty(bound, "length", { value: 1, configurable: true });
        Object.defineProperty(bound, "name", { value: "", configurable: true });
        slot.boundFormat = bound;
    }
    return slot.boundFormat;
}

function supportedLocalesOfDateTime(locales) {
    const options = arguments[1];
    if (options === null) {
        throw new TypeError("Intl.DateTimeFormat.supportedLocalesOf called on null or undefined");
    }
    const resolved = options === undefined ? C.options(undefined) : C.options(options);
    return C.supported(locales, resolved, "DateTimeFormat");
}

// Concise methods are used so the built-ins are not constructible and have no
// own "prototype" property.
const prototypeMethods = {
    resolvedOptions() {
        return resolvedOptionsDateTime.call(this);
    },
    formatToParts(date) {
        return formatToPartsDateTime.call(this, date);
    },
    get format() {
        return getFormatDateTime.call(this);
    },
    formatRange(startDate, endDate) {
        return formatRangeDateTime.call(this, startDate, endDate);
    },
    formatRangeToParts(startDate, endDate) {
        return formatRangeToPartsDateTime.call(this, startDate, endDate);
    },
};

for (const name of [
    "resolvedOptions",
    "formatToParts",
    "format",
    "formatRange",
    "formatRangeToParts",
]) {
    const descriptor = Object.getOwnPropertyDescriptor(prototypeMethods, name);
    descriptor.enumerable = false;
    Object.defineProperty(DateTimeFormat.prototype, name, descriptor);
}

Object.defineProperty(DateTimeFormat.prototype, Symbol.toStringTag, {
    value: "Intl.DateTimeFormat",
    writable: false,
    enumerable: false,
    configurable: true,
});

const supportedLocalesOfMethod = {
    supportedLocalesOf(locales) {
        return supportedLocalesOfDateTime.call(this, locales, arguments[1]);
    },
}.supportedLocalesOf;
Object.defineProperty(DateTimeFormat, "supportedLocalesOf", {
    value: supportedLocalesOfMethod,
    writable: true,
    enumerable: false,
    configurable: true,
});

C.define("DateTimeFormat", DateTimeFormat);
