// Intl.DurationFormat conformance fixture (ECMA-402 2026 clause 13).
// Runs on nanojs and on Node 24 for oracle comparison of the shared cases.

function assert(condition, message) {
    if (!condition) throw new Error("intl-duration: " + message);
}

function assertSame(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(
            "intl-duration: " + message +
            "\n  actual:   " + JSON.stringify(actual) +
            "\n  expected: " + JSON.stringify(expected),
        );
    }
}

function assertThrows(fn, name, message) {
    let error;
    try {
        fn();
    } catch (caught) {
        error = caught;
    }
    assert(error !== undefined, "intl-duration: expected " + name + " for " + message);
    assertSame(error.constructor.name, name, message);
}

const DurationFormat = Intl.DurationFormat;
assert(typeof DurationFormat === "function", "Intl.DurationFormat must exist");
assertSame(DurationFormat.length, 0, "constructor length");
assertSame(DurationFormat.name, "DurationFormat", "constructor name");
assertSame(DurationFormat.prototype.format.length, 1, "format length");
assertSame(DurationFormat.prototype.formatToParts.length, 1, "formatToParts length");
assertSame(DurationFormat.prototype.resolvedOptions.length, 0, "resolvedOptions length");
assertSame(DurationFormat.supportedLocalesOf.length, 1, "supportedLocalesOf length");
assertSame(
    Object.prototype.toString.call(new DurationFormat("en-US")),
    "[object Intl.DurationFormat]",
    "Symbol.toStringTag",
);

// Built-in methods have no [[Construct]].
function isConstructor(functionValue) {
    try {
        Reflect.construct(function () {}, [], functionValue);
        return true;
    } catch (error) {
        return false;
    }
}
for (const [name, functionValue] of [
    ["format", DurationFormat.prototype.format],
    ["formatToParts", DurationFormat.prototype.formatToParts],
    ["resolvedOptions", DurationFormat.prototype.resolvedOptions],
    ["supportedLocalesOf", DurationFormat.supportedLocalesOf],
]) {
    assertSame(isConstructor(functionValue), false, name + " is not a constructor");
}
assertThrows(
    () => new DurationFormat.prototype.format(),
    "TypeError",
    "format cannot be constructed",
);
assertThrows(
    () => new DurationFormat.prototype.formatToParts(),
    "TypeError",
    "formatToParts cannot be constructed",
);

const all = {
    years: 1,
    months: 2,
    weeks: 3,
    days: 4,
    hours: 5,
    minutes: 6,
    seconds: 7,
    milliseconds: 8,
    microseconds: 9,
    nanoseconds: 10,
};

// ---------------------------------------------------------------------------
// Defaults and resolvedOptions
// ---------------------------------------------------------------------------

{
    const format = new DurationFormat("en-US");
    const options = format.resolvedOptions();
    assertSame(options.locale, "en-US", "default locale");
    assertSame(options.numberingSystem, "latn", "default numbering system");
    assertSame(options.style, "short", "default style");
    for (const unit of [
        "years", "months", "weeks", "days", "hours", "minutes", "seconds",
        "milliseconds", "microseconds", "nanoseconds",
    ]) {
        assertSame(options[unit], "short", unit + " default style");
        assertSame(options[unit + "Display"], "auto", unit + " default display");
    }
    assert(
        Object.prototype.hasOwnProperty.call(options, "fractionalDigits") === false,
        "fractionalDigits is omitted when undefined",
    );
    assertSame(
        Object.keys(options).join(","),
        "locale,numberingSystem,style,years,yearsDisplay,months,monthsDisplay," +
            "weeks,weeksDisplay,days,daysDisplay,hours,hoursDisplay,minutes," +
            "minutesDisplay,seconds,secondsDisplay,milliseconds,millisecondsDisplay," +
            "microseconds,microsecondsDisplay,nanoseconds,nanosecondsDisplay",
        "resolvedOptions property order",
    );
}

{
    const format = new DurationFormat("de-DE", {
        style: "long",
        hours: "2-digit",
        minutes: "numeric",
        milliseconds: "numeric",
        fractionalDigits: "2",
    });
    const options = format.resolvedOptions();
    assertSame(options.style, "long", "explicit style");
    assertSame(options.hours, "2-digit", "explicit 2-digit hours");
    assertSame(options.hoursDisplay, "always", "explicit style display default");
    assertSame(options.minutes, "2-digit", "numeric minutes promoted to 2-digit");
    assertSame(options.seconds, "2-digit", "numeric seconds promoted to 2-digit");
    assertSame(options.milliseconds, "numeric", "fractional normalises to numeric");
    assertSame(options.millisecondsDisplay, "auto", "fractional display default");
    assertSame(options.microseconds, "numeric", "microseconds follow fractional chain");
    assertSame(options.nanoseconds, "numeric", "nanoseconds follow fractional chain");
    assertSame(options.fractionalDigits, 2, "fractionalDigits flooring/coercion");
}

{
    const format = new DurationFormat("en-US", { fractionalDigits: 2.9 });
    assertSame(format.resolvedOptions().fractionalDigits, 2, "fractionalDigits floor");
    const zero = new DurationFormat("en-US", { fractionalDigits: -0 });
    assert(
        Object.is(zero.resolvedOptions().fractionalDigits, 0),
        "fractionalDigits negative zero normalises to +0",
    );
}

{
    const format = new DurationFormat("en-US-u-nu-arab");
    assertSame(format.resolvedOptions().locale, "en-US-u-nu-arab", "nu extension kept");
    assertSame(format.resolvedOptions().numberingSystem, "arab", "nu extension value");
    assertSame(format.format({ hours: 1 }), "\u0661 hr", "Arabic-Indic digits");
}

{
    const format = new DurationFormat("en-US-u-ca-buddhist");
    assertSame(format.resolvedOptions().locale, "en-US", "irrelevant extension dropped");
    assertSame(format.resolvedOptions().numberingSystem, "latn", "default nu");
}

{
    const unsupported = new DurationFormat("en-US-u-nu-bogus");
    assertSame(
        unsupported.resolvedOptions().locale,
        "en-US",
        "unsupported nu extension is dropped",
    );
    assertSame(
        unsupported.resolvedOptions().numberingSystem,
        "latn",
        "unsupported nu extension falls back",
    );
    const alias = new DurationFormat("en-US-u-nu-arabic");
    assertSame(alias.resolvedOptions().locale, "en-US", "unknown nu alias dropped");
    assertSame(alias.resolvedOptions().numberingSystem, "latn", "unknown nu alias fallback");
    const upper = new DurationFormat("en-US-u-nu-ARAB");
    assertSame(
        upper.resolvedOptions().locale,
        "en-US-u-nu-arab",
        "nu extension is canonicalised",
    );
    assertSame(upper.resolvedOptions().numberingSystem, "arab", "canonical nu value");
    const overridden = new DurationFormat("ar-EG-u-nu-latn");
    assertSame(
        overridden.resolvedOptions().locale,
        "ar-EG-u-nu-latn",
        "supported nu extension is kept",
    );
    assertSame(overridden.resolvedOptions().numberingSystem, "latn", "extension nu value");
}

// ResolveLocale precedence between the nu extension and the options value
// (Test262 resolved-numbering-system-unicode-extensions-and-options.js).
for (const [locale, numberingSystem, resolvedLocale, resolvedNumberingSystem] of [
    ["en-u-nu-arab", "invalid", "en-u-nu-arab", "arab"],
    ["en-u-nu-invalid", "invalid2", "en", "latn"],
    ["en-u-nu-latn", "arab", "en", "arab"],
    ["en-u-nu-arab", "arab", "en-u-nu-arab", "arab"],
]) {
    const resolved = new DurationFormat(locale, { numberingSystem }).resolvedOptions();
    assertSame(
        resolved.locale,
        resolvedLocale,
        locale + " with numberingSystem " + numberingSystem + " locale",
    );
    assertSame(
        resolved.numberingSystem,
        resolvedNumberingSystem,
        locale + " with numberingSystem " + numberingSystem + " value",
    );
}

// ---------------------------------------------------------------------------
// Locale data matrix (ICU 78.3, matching Node 24.22)
// ---------------------------------------------------------------------------

assertSame(
    new DurationFormat("en-US").format(all),
    "1 yr, 2 mths, 3 wks, 4 days, 5 hr, 6 min, 7 sec, 8 ms, 9 \u03bcs, 10 ns",
    "en-US default short",
);
assertSame(
    new DurationFormat("en-US", { style: "long" }).format(all),
    "1 year, 2 months, 3 weeks, 4 days, 5 hours, 6 minutes, 7 seconds, " +
        "8 milliseconds, 9 microseconds, 10 nanoseconds",
    "en-US long",
);
assertSame(
    new DurationFormat("en-US", { style: "narrow" }).format(all),
    "1y 2m 3w 4d 5h 6m 7s 8ms 9\u03bcs 10ns",
    "en-US narrow",
);
assertSame(
    new DurationFormat("en-US", { style: "digital" }).format(all),
    "1 yr, 2 mths, 3 wks, 4 days, 5:06:07.00800901",
    "en-US digital",
);
assertSame(
    new DurationFormat("de-DE", { style: "long" }).format(all),
    "1 Jahr, 2 Monate, 3 Wochen, 4 Tage, 5 Stunden, 6 Minuten, 7 Sekunden, " +
        "8 Millisekunden, 9 Mikrosekunden und 10 Nanosekunden",
    "de-DE long",
);
assertSame(
    new DurationFormat("fr-FR", { style: "short" }).format(all),
    "1\u00a0an, 2\u202fm., 3\u202fsem., 4\u202fj, 5\u202fh, 6\u00a0min, " +
        "7\u202fs, 8\u202fms, 9\u202f\u03bcs et 10\u202fns",
    "fr-FR short",
);
assertSame(
    new DurationFormat("ja-JP", { style: "long" }).format(all),
    "1 \u5e74 2 \u304b\u6708 3 \u9031\u9593 4 \u65e5 5 \u6642\u9593 6 \u5206 " +
        "7 \u79d2 8 \u30df\u30ea\u79d2 9 \u30de\u30a4\u30af\u30ed\u79d2 10 \u30ca\u30ce\u79d2",
    "ja-JP long",
);
assertSame(
    new DurationFormat("ar-EG", { style: "digital" }).format(all),
    "\u0633\u0646\u0629 \u0648\u0627\u062d\u062f\u0629\u060c " +
        "\u0648\u0634\u0647\u0631\u0627\u0646\u060c \u0648\u0663 \u0623\u0633\u0627\u0628\u064a\u0639\u060c " +
        "\u0648\u0664 \u0623\u064a\u0627\u0645\u060c \u0648\u0665:\u0660\u0666:\u0660\u0667" +
        "\u066b\u0660\u0660\u0668\u0660\u0660\u0669\u0660\u0661",
    "ar-EG digital",
);
assertSame(
    new DurationFormat("zh-CN", { style: "long" }).format(all),
    "1\u5e742\u4e2a\u67083\u54684\u59295\u5c0f\u65f66\u5206\u949f7\u79d2\u949f" +
        "8\u6beb\u79d29\u5fae\u79d210\u7eb3\u79d2",
    "zh-CN long",
);
assertSame(
    new DurationFormat("fi-FI", { style: "digital" }).format({
        hours: 5,
        minutes: 6,
        seconds: 7,
    }),
    "5.06.07",
    "fi-FI full-stop time separator",
);

// ---------------------------------------------------------------------------
// Styles, displays, numeric runs and fractional seconds
// ---------------------------------------------------------------------------

assertSame(
    new DurationFormat("en-US").format({ hours: 1, minutes: 2, seconds: 3 }),
    "1 hr, 2 min, 3 sec",
    "default numeric run",
);
assertSame(
    new DurationFormat("en-US", { hours: "numeric" }).format({ hours: 5, minutes: 6 }),
    "5:06:00",
    "numeric hours pull in minutes and seconds",
);
assertSame(
    new DurationFormat("en-US", { hours: "2-digit" }).format({ hours: 5, minutes: 6 }),
    "05:06:00",
    "explicit 2-digit hours",
);
assertSame(
    new DurationFormat("en-US", { minutes: "2-digit" }).format({ minutes: 6, seconds: 7 }),
    "06:07",
    "numeric run starting at minutes",
);
assertSame(
    new DurationFormat("en-US", { hours: "long" }).format({ hours: 0, minutes: 5 }),
    "0 hours, 5 min",
    "explicit unit style defaults display to always",
);
assertSame(
    new DurationFormat("en-US").format({ hours: 0, minutes: 5 }),
    "5 min",
    "auto display omits zero units",
);
assertSame(
    new DurationFormat("en-US", { style: "digital" }).format({ seconds: -7 }),
    "-0:00:07",
    "negative duration with numeric hours",
);
assertSame(
    new DurationFormat("en-US", { style: "digital" }).format({
        hours: 0,
        minutes: -6,
        seconds: -7,
    }),
    "-0:06:07",
    "negative zero hours in a negative numeric run",
);
assertSame(
    new DurationFormat("en-US", { milliseconds: "numeric" }).format({
        seconds: 7,
        milliseconds: 8,
        microseconds: 9,
        nanoseconds: 10,
    }),
    "7.00800901 sec",
    "fractional seconds attached to a unit",
);
assertSame(
    new DurationFormat("en-US", { seconds: "numeric" }).format({
        seconds: 7,
        milliseconds: 8,
        microseconds: 9,
        nanoseconds: 10,
    }),
    "7.00800901",
    "fractional numeric seconds",
);
assertSame(
    new DurationFormat("en-US", { seconds: "numeric", fractionalDigits: 3 }).format({
        seconds: 7,
        milliseconds: 8,
        microseconds: 9,
        nanoseconds: 10,
    }),
    "7.008",
    "fractionalDigits truncates",
);
assertSame(
    new DurationFormat("en-US", { seconds: "numeric", fractionalDigits: 0 }).format({
        seconds: 7,
        milliseconds: 800,
    }),
    "7",
    "fractionalDigits zero",
);
assertSame(
    new DurationFormat("en-US", { style: "digital", fractionalDigits: 3 }).format({
        seconds: 7,
        milliseconds: 8,
        microseconds: 9,
        nanoseconds: 10,
    }),
    "0:00:07.008",
    "digital fractional seconds",
);

// ECMA-402 2026 groups the numeric run as one ListFormat element.  Nodes
// before the spec change glued a trailing numeric run to the previous unit
// with the time separator; these two cases pin the 2026 grouping.
assertSame(
    new DurationFormat("en-US", { years: "narrow", seconds: "numeric" }).format({
        years: 1,
        seconds: 2,
    }),
    "1y, 2",
    "numeric run is a separate list element",
);
assertSame(
    new DurationFormat("en-US", {
        minutes: "short",
        minutesDisplay: "always",
        seconds: "2-digit",
    }).format({ days: 0 }),
    "0 min, 00",
    "numeric seconds after a non-numeric unit use the list separator",
);
assertSame(
    new DurationFormat("en-US", {
        hours: "numeric",
        hoursDisplay: "auto",
        minutesDisplay: "auto",
        secondsDisplay: "auto",
    }).format({ days: 0 }),
    "",
    "empty numeric run",
);

// ---------------------------------------------------------------------------
// formatToParts
// ---------------------------------------------------------------------------

function partsEqual(actual, expected, message) {
    assertSame(JSON.stringify(actual), JSON.stringify(expected), message);
}

partsEqual(
    new DurationFormat("en-US").formatToParts({ hours: 1, minutes: 2, seconds: 3 }),
    [
        { type: "integer", value: "1", unit: "hour" },
        { type: "literal", value: " ", unit: "hour" },
        { type: "unit", value: "hr", unit: "hour" },
        { type: "literal", value: ", " },
        { type: "integer", value: "2", unit: "minute" },
        { type: "literal", value: " ", unit: "minute" },
        { type: "unit", value: "min", unit: "minute" },
        { type: "literal", value: ", " },
        { type: "integer", value: "3", unit: "second" },
        { type: "literal", value: " ", unit: "second" },
        { type: "unit", value: "sec", unit: "second" },
    ],
    "unit parts and list literals",
);

partsEqual(
    new DurationFormat("en-US", { style: "digital" }).formatToParts({
        hours: 1,
        minutes: 2,
        seconds: 3,
    }),
    [
        { type: "integer", value: "1", unit: "hour" },
        { type: "literal", value: ":" },
        { type: "integer", value: "02", unit: "minute" },
        { type: "literal", value: ":" },
        { type: "integer", value: "03", unit: "second" },
    ],
    "numeric run parts",
);

partsEqual(
    new DurationFormat("en-US", { style: "digital", fractionalDigits: 3 }).formatToParts({
        seconds: 7,
        milliseconds: 8,
        microseconds: 9,
        nanoseconds: 10,
    }),
    [
        { type: "integer", value: "0", unit: "hour" },
        { type: "literal", value: ":" },
        { type: "integer", value: "00", unit: "minute" },
        { type: "literal", value: ":" },
        { type: "integer", value: "07", unit: "second" },
        { type: "decimal", value: ".", unit: "second" },
        { type: "fraction", value: "008", unit: "second" },
    ],
    "fraction parts carry the second unit",
);

partsEqual(
    new DurationFormat("en-US", { years: "narrow", seconds: "numeric" }).formatToParts({
        years: 1,
        seconds: 2,
    }),
    [
        { type: "integer", value: "1", unit: "year" },
        { type: "unit", value: "y", unit: "year" },
        { type: "literal", value: ", " },
        { type: "integer", value: "2", unit: "second" },
    ],
    "numeric run remains a separate list element in parts",
);

// ---------------------------------------------------------------------------
// ToDurationRecord
// ---------------------------------------------------------------------------

const format = new DurationFormat("en-US");
assertThrows(() => format.format("PT1H"), "RangeError", "string duration");
assertThrows(() => format.format(null), "TypeError", "null duration");
assertThrows(() => format.format(5), "TypeError", "number duration");
assertThrows(() => format.format(Symbol("duration")), "TypeError", "symbol duration");
assertThrows(() => format.format({}), "TypeError", "no duration fields");
assertThrows(() => format.format({ hours: 1, minutes: -1 }), "RangeError", "mixed signs");
assertThrows(() => format.format({ hours: 1.5 }), "RangeError", "fractional field");
assertThrows(() => format.format({ hours: Infinity }), "RangeError", "infinite field");
assertThrows(() => format.format({ hours: NaN }), "RangeError", "NaN field");
assertThrows(() => format.format({ years: 4294967296 }), "RangeError", "year bound");
assertThrows(() => format.format({ seconds: 2 ** 53 }), "RangeError", "seconds bound");
assertThrows(() => format.format({ nanoseconds: 1e300 }), "RangeError", "nanosecond bound");
assertSame(
    format.format({ years: 4294967295 }),
    "4,294,967,295 yrs",
    "2^32 - 1 years remains valid",
);
assertSame(
    format.format({ seconds: 0 }),
    "",
    "zero duration with auto display is empty",
);
assertSame(
    format.format({ hours: "2" }),
    "2 hr",
    "ToNumber coercion of duration fields",
);

// Property access order (ECMA-402 13.5.3).
{
    const order = [];
    const input = {};
    for (const field of [
        "days", "hours", "microseconds", "milliseconds", "minutes", "months",
        "nanoseconds", "seconds", "weeks", "years",
    ]) {
        Object.defineProperty(input, field, {
            configurable: true,
            get() {
                order.push(field);
                return undefined;
            },
        });
    }
    assertThrows(() => format.format(input), "TypeError", "empty getter record");
    assertSame(
        order.join(","),
        "days,hours,microseconds,milliseconds,minutes,months,nanoseconds," +
            "seconds,weeks,years",
        "ToDurationRecord property access order",
    );
}

// constructor option read order (ECMA-402 13.1.1 steps 3, 12, 16).
{
    const order = [];
    const options = {};
    for (const key of [
        "localeMatcher", "numberingSystem", "style",
        "years", "yearsDisplay", "months", "monthsDisplay",
        "weeks", "weeksDisplay", "days", "daysDisplay",
        "hours", "hoursDisplay", "minutes", "minutesDisplay",
        "seconds", "secondsDisplay", "milliseconds", "millisecondsDisplay",
        "microseconds", "microsecondsDisplay", "nanoseconds", "nanosecondsDisplay",
        "fractionalDigits",
    ]) {
        Object.defineProperty(options, key, {
            configurable: true,
            get() {
                order.push(key);
                return undefined;
            },
        });
    }
    new DurationFormat("en-US", options);
    assertSame(
        order.join(","),
        "localeMatcher,numberingSystem,style," +
            "years,yearsDisplay,months,monthsDisplay,weeks,weeksDisplay," +
            "days,daysDisplay,hours,hoursDisplay,minutes,minutesDisplay," +
            "seconds,secondsDisplay,milliseconds,millisecondsDisplay," +
            "microseconds,microsecondsDisplay,nanoseconds,nanosecondsDisplay," +
            "fractionalDigits",
        "constructor option access order",
    );
}

// ---------------------------------------------------------------------------
// Constructor and option errors
// ---------------------------------------------------------------------------

assertThrows(() => DurationFormat("en-US"), "TypeError", "call without new");
assertThrows(() => new DurationFormat("en-US", null), "TypeError", "null options");
assertThrows(() => new DurationFormat("en-US", "options"), "TypeError", "primitive options");
assertThrows(() => new DurationFormat("en-US", { style: "bogus" }), "RangeError", "style");
assertThrows(() => new DurationFormat("en-US", { hours: "bogus" }), "RangeError", "unit style");
assertThrows(
    () => new DurationFormat("en-US", { hoursDisplay: "bogus" }),
    "RangeError",
    "unit display",
);
assertThrows(
    () => new DurationFormat("en-US", { fractionalDigits: 10 }),
    "RangeError",
    "fractionalDigits maximum",
);
assertThrows(
    () => new DurationFormat("en-US", { fractionalDigits: -1 }),
    "RangeError",
    "fractionalDigits minimum",
);
assertThrows(
    () => new DurationFormat("en-US", { localeMatcher: "bogus" }),
    "RangeError",
    "localeMatcher",
);
assertThrows(
    () => new DurationFormat("en-US", { numberingSystem: "!!" }),
    "RangeError",
    "numberingSystem syntax",
);
assertThrows(
    () => new DurationFormat("en-US", { hours: "numeric", minutes: "long" }),
    "RangeError",
    "numeric followed by non-numeric",
);
assertThrows(
    () => new DurationFormat("en-US", { milliseconds: "numeric", microseconds: "long" }),
    "RangeError",
    "fractional followed by non-fractional",
);
assertThrows(
    () => new DurationFormat("en-US", {
        milliseconds: "numeric",
        millisecondsDisplay: "always",
    }),
    "RangeError",
    "fractional with display always",
);
assertThrows(() => new DurationFormat(null), "TypeError", "null locales");
assertThrows(() => new DurationFormat(["not a locale"]), "RangeError", "invalid locale");

// ---------------------------------------------------------------------------
// supportedLocalesOf, brands and subclassing
// ---------------------------------------------------------------------------

{
    const supported = DurationFormat.supportedLocalesOf(["en-US", "xx", "de-DE"]);
    assertSame(supported.join(","), "en-US,de-DE", "supportedLocalesOf filters");
    assertSame(
        DurationFormat.supportedLocalesOf("en-US").join(","),
        "en-US",
        "supportedLocalesOf accepts a string",
    );
    assertThrows(
        () => DurationFormat.supportedLocalesOf(["en-US"], { localeMatcher: "bogus" }),
        "RangeError",
        "supportedLocalesOf localeMatcher",
    );
    assertThrows(
        () => DurationFormat.supportedLocalesOf(["en-US"], null),
        "TypeError",
        "supportedLocalesOf null options",
    );
}

{
    assertThrows(
        () => DurationFormat.prototype.format.call({}, { hours: 1 }),
        "TypeError",
        "format brand check",
    );
    assertThrows(
        () => DurationFormat.prototype.formatToParts.call({}, { hours: 1 }),
        "TypeError",
        "formatToParts brand check",
    );
    assertThrows(
        () => DurationFormat.prototype.resolvedOptions.call({}),
        "TypeError",
        "resolvedOptions brand check",
    );
}

{
    class Subclass extends DurationFormat {}
    const instance = new Subclass("en-US");
    assert(instance instanceof Subclass, "subclass instance");
    assert(instance instanceof DurationFormat, "subclass derives from DurationFormat");
    assertSame(instance.format({ hours: 1 }), "1 hr", "subclass formatting");
    assertSame(
        Object.getPrototypeOf(instance),
        Subclass.prototype,
        "subclass prototype",
    );

    function Fake() {}
    Fake.prototype = 42;
    const fallback = Reflect.construct(DurationFormat, ["en-US"], Fake);
    assertSame(
        Object.getPrototypeOf(fallback),
        DurationFormat.prototype,
        "non-object NewTarget.prototype falls back to the Intl prototype",
    );
    assertSame(fallback.format({ minutes: 5 }), "5 min", "fallback instance works");
}

// Tainted Array.prototype/Object.prototype must not affect construction,
// resolvedOptions, formatting or supportedLocalesOf.
{
    const arrayNames = ["0", "indexOf", "join", "push", "slice", "sort"];
    const objectNames = [
        "locale", "extension", "extensionIndex", "dataLocale", "nu", "ca", "co",
        "__locale", "_locale", "locale_", "locale__",
        "__extension", "_extension", "extension_", "extension__",
        "__extensionIndex", "_extensionIndex", "extensionIndex_", "extensionIndex__",
        "__dataLocale", "_dataLocale", "dataLocale_", "dataLocale__",
        "__nu", "_nu", "nu_", "nu__", "__ca", "_ca", "ca_", "ca__",
        "__co", "_co", "co_", "co__",
    ];
    const arrayDescriptors = arrayNames.map(function (name) {
        return [name, Object.getOwnPropertyDescriptor(Array.prototype, name)];
    });
    const objectDescriptors = objectNames.map(function (name) {
        return [name, Object.getOwnPropertyDescriptor(Object.prototype, name)];
    });
    function poisoned(name) {
        throw new Error("poisoned " + name);
    }
    try {
        for (const name of arrayNames) {
            if (name === "0") {
                Object.defineProperty(Array.prototype, name, {
                    configurable: true,
                    set() { poisoned(name); },
                });
            } else {
                Object.defineProperty(Array.prototype, name, {
                    configurable: true,
                    value() { poisoned(name); },
                });
            }
        }
        for (const name of objectNames) {
            Object.defineProperty(Object.prototype, name, {
                configurable: true,
                set() { poisoned(name); },
            });
        }

        const df = new DurationFormat("en-US-u-nu-arab", {
            style: "digital",
            hours: "numeric",
            milliseconds: "numeric",
            fractionalDigits: 3,
        });
        const resolved = df.resolvedOptions();
        assertSame(resolved.locale, "en-US-u-nu-arab", "tainted resolved locale");
        assertSame(resolved.numberingSystem, "arab", "tainted resolved numbering system");
        assertSame(
            df.format({ hours: 1, minutes: 2, seconds: 3, milliseconds: 4 }),
            "\u0661:\u0660\u0662:\u0660\u0663\u066b\u0660\u0660\u0664",
            "tainted format",
        );
        const parts = df.formatToParts({ hours: 1, minutes: 2 });
        assert(parts.length > 0, "tainted formatToParts");
        assertSame(parts[0].type, "integer", "tainted part type");
        assertSame(parts[0].unit, "hour", "tainted part unit");
        assertSame(
            DurationFormat.supportedLocalesOf(["en-US", "de-DE"]).length,
            2,
            "tainted supportedLocalesOf",
        );
        assertSame(
            Object.getPrototypeOf(resolved),
            Object.prototype,
            "resolvedOptions stays an ordinary object",
        );
    } finally {
        for (const [name, descriptor] of arrayDescriptors) {
            if (descriptor) {
                Object.defineProperty(Array.prototype, name, descriptor);
            } else {
                delete Array.prototype[name];
            }
        }
        for (const [name, descriptor] of objectDescriptors) {
            if (descriptor) {
                Object.defineProperty(Object.prototype, name, descriptor);
            } else {
                delete Object.prototype[name];
            }
        }
    }
}
