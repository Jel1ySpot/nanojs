// Intl.DateTimeFormat: ECMA-402 option processing, CLDR patterns, time zones,
// calendars, ranges and Date.prototype locale hooks.  ICU4X preserves the narrow
// no-break space before the English day period.

const periodSpace = globalThis.testICU4X ? "\u202f" : " ";

function assert(condition, message) {
    if (!condition) throw new Error("intl-date: " + message);
}

function equal(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(
            "intl-date: " + message + ": expected " + JSON.stringify(expected) +
                ", received " + JSON.stringify(actual),
        );
    }
}

function deepEqual(actual, expected, message) {
    equal(JSON.stringify(actual), JSON.stringify(expected), message);
}

function errorName(callback) {
    try {
        callback();
    } catch (error) {
        return error.name;
    }
    return "no-error";
}

const date = new Date(Date.UTC(2026, 0, 2, 13, 4, 5, 123));
const later = new Date(Date.UTC(2026, 0, 4, 15, 7, 8, 456));
const summer = new Date(Date.UTC(2026, 6, 8, 15, 7, 8, 456));

// ---------------------------------------------------------------------------
// Basic formatting and resolved options.
// ---------------------------------------------------------------------------

const fraction = new Intl.DateTimeFormat("en", { timeZone: "UTC", fractionalSecondDigits: 3 });
deepEqual(fraction.formatToParts(123), [
    { type: "fractionalSecond", value: "123" },
], "standalone fractional second");

// A skeleton with gaps needs a locale-specific join between its fields.
equal(new Intl.DateTimeFormat("en", {
    year: "numeric", weekday: "long", timeZone: "UTC",
}).format(0), "1970 Thursday", "weekday without month or day");
equal(new Intl.DateTimeFormat("en", {
    hour: "numeric", second: "2-digit", timeZone: "UTC",
}).format(0), `12${periodSpace}AM (second: 0)`, "time without minute");

const basic = new Intl.DateTimeFormat("en-US", { timeZone: "UTC" });
equal(basic.format(date), "1/2/2026", "default date");
deepEqual(basic.resolvedOptions(), {
    locale: "en-US",
    calendar: "gregory",
    numberingSystem: "latn",
    timeZone: "UTC",
    year: "numeric",
    month: "numeric",
    day: "numeric",
}, "default resolved options");
equal(basic.format(date), basic.format(date.getTime()), "format numeric time");

const dateFormat = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "long",
    era: "short",
    year: "numeric",
    month: "long",
    day: "2-digit",
});
equal(dateFormat.format(date), "Friday, January 02, 2026 AD", "date fields");
deepEqual(dateFormat.resolvedOptions(), {
    locale: "en-US",
    calendar: "gregory",
    numberingSystem: "latn",
    timeZone: "UTC",
    weekday: "long",
    era: "short",
    year: "numeric",
    month: "long",
    day: "2-digit",
}, "date fields resolved");
deepEqual(dateFormat.formatToParts(date), [
    { type: "weekday", value: "Friday" },
    { type: "literal", value: ", " },
    { type: "month", value: "January" },
    { type: "literal", value: " " },
    { type: "day", value: "02" },
    { type: "literal", value: ", " },
    { type: "year", value: "2026" },
    { type: "literal", value: " " },
    { type: "era", value: "AD" },
], "date parts");

const timeFormat = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
    timeZoneName: "short",
});
equal(timeFormat.format(date), `1:04:05.123${periodSpace}PM UTC`, "time fields");
deepEqual(timeFormat.resolvedOptions(), {
    locale: "en-US",
    calendar: "gregory",
    numberingSystem: "latn",
    timeZone: "UTC",
    hourCycle: "h12",
    hour12: true,
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
    timeZoneName: "short",
}, "time fields resolved");
deepEqual(timeFormat.formatToParts(date), [
    { type: "hour", value: "1" },
    { type: "literal", value: ":" },
    { type: "minute", value: "04" },
    { type: "literal", value: ":" },
    { type: "second", value: "05" },
    { type: "literal", value: "." },
    { type: "fractionalSecond", value: "123" },
    { type: "literal", value: periodSpace },
    { type: "dayPeriod", value: "PM" },
    { type: "literal", value: " " },
    { type: "timeZoneName", value: "UTC" },
], "time parts");

// ---------------------------------------------------------------------------
// dateStyle / timeStyle and hour cycles.
// ---------------------------------------------------------------------------

const styled = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    dateStyle: "full",
    timeStyle: "long",
});
equal(styled.format(date), `Friday, January 2, 2026 at 1:04:05${periodSpace}PM UTC`, "styles");
deepEqual(styled.resolvedOptions(), {
    locale: "en-US",
    calendar: "gregory",
    numberingSystem: "latn",
    timeZone: "UTC",
    hourCycle: "h12",
    hour12: true,
    dateStyle: "full",
    timeStyle: "long",
}, "styles resolved");
equal(styled.formatToParts(date).map((part) => part.type).join(","),
    "weekday,literal,month,literal,day,literal,year,literal,hour,literal,minute,literal,second,literal,dayPeriod,literal,timeZoneName",
    "style parts order");

const h23 = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", hour: "numeric", minute: "2-digit", hourCycle: "h23",
});
equal(h23.format(date), "13:04", "h23");
deepEqual(h23.resolvedOptions(), {
    locale: "en-US",
    calendar: "gregory",
    numberingSystem: "latn",
    timeZone: "UTC",
    hourCycle: "h23",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
}, "h23 resolved");

const h11 = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", hour: "numeric", minute: "2-digit", hourCycle: "h11",
});
equal(h11.format(0), `0:00${periodSpace}AM`, "h11 midnight");
equal(h11.format(date), `1:04${periodSpace}PM`, "h11");
equal(h11.resolvedOptions().hourCycle, "h11", "h11 resolved");

const h24 = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", hour: "numeric", hourCycle: "h24",
});
equal(h24.format(0), "24", "h24 midnight");
equal(h24.format(date), "13", "h24");
equal(h24.resolvedOptions().hourCycle, "h24", "h24 resolved");
equal(h24.resolvedOptions().hour, "2-digit", "h24 hour width");

const hour12False = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", hour: "numeric", minute: "2-digit", hour12: false,
});
equal(hour12False.resolvedOptions().hourCycle, "h23", "hour12 false");
equal(hour12False.format(date), "13:04", "hour12 false format");

// ---------------------------------------------------------------------------
// Time zones.
// ---------------------------------------------------------------------------

const newYork = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short",
});
equal(newYork.format(date), `Jan 2, 2026, 8:04${periodSpace}AM`, "New York winter");
equal(newYork.format(summer), `Jul 8, 2026, 11:07${periodSpace}AM`, "New York summer");
equal(newYork.resolvedOptions().timeZone, "America/New_York", "zone id");

const offset = new Intl.DateTimeFormat("en-US", {
    timeZone: "+05:30", hour: "numeric", minute: "2-digit", hourCycle: "h23",
});
equal(offset.format(date), "18:34", "offset zone");
equal(offset.resolvedOptions().timeZone, "+05:30", "offset id");

for (const [input, expected] of [
    ["utc", "UTC"],
    ["Etc/UTC", "Etc/UTC"],
    ["Etc/GMT", "Etc/GMT"],
    ["GMT", "GMT"],
    ["america/new_york", "America/New_York"],
    ["US/Eastern", "US/Eastern"],
    ["Asia/Kolkata", "Asia/Kolkata"],
    ["Asia/Calcutta", "Asia/Calcutta"],
    ["Australia/Canberra", "Australia/Canberra"],
    ["America/Argentina/Buenos_Aires", "America/Argentina/Buenos_Aires"],
    ["+0530", "+05:30"],
    ["+05", "+05:00"],
    ["-00:00", "+00:00"],
]) {
    equal(
        new Intl.DateTimeFormat("en-US", { timeZone: input })
            .resolvedOptions().timeZone,
        expected,
        "canonical zone " + input,
    );
}

equal(errorName(() => new Intl.DateTimeFormat("en-US", { timeZone: "Nowhere/Invalid" })),
    "RangeError", "invalid zone");
equal(errorName(() => new Intl.DateTimeFormat("en-US", { timeZone: "+25:00" })),
    "RangeError", "invalid offset");
equal(errorName(() => new Intl.DateTimeFormat("en-US", { timeZone: "GMT+05:30" })),
    "RangeError", "named GMT offset rejected");

// ---------------------------------------------------------------------------
// Calendars and numbering systems.
// ---------------------------------------------------------------------------

const buddhist = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", calendar: "buddhist", dateStyle: "long",
});
equal(buddhist.format(date), "January 2, 2569 BE", "buddhist");
equal(buddhist.resolvedOptions().calendar, "buddhist", "buddhist calendar");

const japanese = new Intl.DateTimeFormat("ja-JP-u-ca-japanese", {
    timeZone: "UTC", year: "numeric", month: "long", day: "numeric",
});
equal(japanese.format(date), "\u4ee4\u548c8\u5e741\u67082\u65e5", "japanese");
equal(japanese.resolvedOptions().locale, "ja-JP-u-ca-japanese", "japanese locale");
equal(japanese.resolvedOptions().month, "numeric", "japanese resolved month");

const hebrew = new Intl.DateTimeFormat("en-US-u-ca-hebrew", {
    timeZone: "UTC", year: "numeric", month: "long", day: "numeric",
});
equal(hebrew.format(date), "13 Tevet 5786", "hebrew");
equal(hebrew.resolvedOptions().calendar, "hebrew", "hebrew calendar");

const islamic = new Intl.DateTimeFormat("en-US-u-ca-islamic", {
    timeZone: "UTC", year: "numeric", month: "long", day: "numeric",
});
equal(islamic.format(date), "Rajab 13, 1447 AH", "islamic");

const chinese = new Intl.DateTimeFormat("en-US-u-ca-chinese", {
    timeZone: "UTC", year: "numeric", month: "long", day: "numeric",
});
equal(chinese.format(date), "Eleventh Month 14, 2025(yi-si)", "chinese");
assert(chinese.resolvedOptions().calendar === "chinese", "chinese calendar");
assert(chinese.resolvedOptions().year === undefined, "chinese omits year");
deepEqual(chinese.formatToParts(date).map((part) => part.type).filter(
    (type) => type === "relatedYear" || type === "yearName",
), ["relatedYear", "yearName"], "chinese year parts");

const arabic = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", numberingSystem: "arab", dateStyle: "long",
});
equal(arabic.format(date), "January \u0662, \u0662\u0660\u0662\u0666", "arabic digits");
equal(arabic.resolvedOptions().numberingSystem, "arab", "arabic nu");

const arabicLocale = new Intl.DateTimeFormat("en-u-nu-arab-ca-buddhist", {
    timeZone: "UTC", year: "numeric",
});
equal(arabicLocale.resolvedOptions().locale, "en-u-ca-buddhist-nu-arab",
    "extension ordering");
equal(arabicLocale.format(date), "\u0662\u0665\u0666\u0669 BE",
    "calendar and digits together");

const override = new Intl.DateTimeFormat("en-US-u-ca-buddhist", {
    timeZone: "UTC", calendar: "japanese", year: "numeric",
});
equal(override.resolvedOptions().locale, "en-US", "override drops ca extension");
equal(override.resolvedOptions().calendar, "japanese", "override calendar");
equal(override.resolvedOptions().era, undefined, "year-only era omitted");
equal(override.format(date), "8 Reiwa", "override format");
const patternEra = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", calendar: "japanese", year: "numeric", month: "numeric",
    day: "numeric",
});
equal(patternEra.resolvedOptions().era, "narrow", "pattern-derived era");
equal(patternEra.format(date), "1/2/8 R", "pattern-derived era format");

equal(errorName(() => new Intl.DateTimeFormat("en-US", { calendar: "a" })),
    "RangeError", "malformed calendar");
equal(errorName(() => new Intl.DateTimeFormat("en-US", { numberingSystem: "a" })),
    "RangeError", "malformed numbering system");
const ignoredCalendar = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", calendar: "abcd", year: "numeric",
});
equal(ignoredCalendar.resolvedOptions().calendar, "gregory", "invalid calendar ignored");

// ---------------------------------------------------------------------------
// Ranges.
// ---------------------------------------------------------------------------

const rangeDay = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", dateStyle: "long",
});
equal(rangeDay.formatRange(date, later), "January 2\u2009\u2013\u20094, 2026",
    "range string");
deepEqual(rangeDay.formatRangeToParts(date, later), [
    { type: "month", value: "January", source: "shared" },
    { type: "literal", value: " ", source: "shared" },
    { type: "day", value: "2", source: "startRange" },
    { type: "literal", value: "\u2009\u2013\u2009", source: "shared" },
    { type: "day", value: "4", source: "endRange" },
    { type: "literal", value: ", ", source: "shared" },
    { type: "year", value: "2026", source: "shared" },
], "range parts");

const rangeTime = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", hour: "numeric", minute: "2-digit",
});
equal(rangeTime.formatRange(date, date), `1:04${periodSpace}PM`, "equal range collapses");
deepEqual(rangeTime.formatRangeToParts(date, date), [
    { type: "hour", value: "1", source: "shared" },
    { type: "literal", value: ":", source: "shared" },
    { type: "minute", value: "04", source: "shared" },
    { type: "literal", value: periodSpace, source: "shared" },
    { type: "dayPeriod", value: "PM", source: "shared" },
], "equal range parts");
equal(rangeTime.formatRange(later, date),
    `1/4/2026, 3:07${periodSpace}PM\u2009\u2013\u20091/2/2026, 1:04${periodSpace}PM`,
    "reversed range");
equal(errorName(() => rangeTime.formatRange(undefined, date)),
    "TypeError", "undefined range endpoint");
equal(errorName(() => rangeTime.formatRangeToParts(date, undefined)),
    "TypeError", "undefined range parts endpoint");
equal(errorName(() => rangeTime.formatRange(NaN, date)),
    "RangeError", "NaN range endpoint");

const rangeHebrew = new Intl.DateTimeFormat("en-US-u-ca-hebrew", {
    timeZone: "UTC", dateStyle: "long",
});
equal(rangeHebrew.formatRange(date, later),
    "13\u2009\u2013\u200915 Tevet 5786", "calendar range");

const rangeArabic = new Intl.DateTimeFormat("en-US-u-nu-arab", {
    timeZone: "UTC", dateStyle: "long",
});
equal(rangeArabic.formatRange(date, later),
    "January \u0662\u2009\u2013\u2009\u0664, \u0662\u0660\u0662\u0666",
    "numbering system range");

// ---------------------------------------------------------------------------
// Date clipping and coercion.
// ---------------------------------------------------------------------------

equal(basic.format(8.64e15), "9/13/275760", "maximum time value");
equal(basic.format(-8.64e15), "4/20/271822", "minimum time value");
equal(basic.format(1.9), "1/1/1970", "positive truncation");
equal(basic.format(-1.9), "12/31/1969", "negative truncation");
for (const value of [NaN, Infinity, -Infinity, 8.64e15 + 1, -8.64e15 - 1]) {
    equal(errorName(() => basic.format(value)), "RangeError",
        "invalid time " + String(value));
    equal(errorName(() => basic.formatToParts(value)), "RangeError",
        "invalid parts time " + String(value));
}
equal(errorName(() => basic.format(Symbol.iterator)), "TypeError", "symbol time");

const before = Date.now();
const nowText = basic.format();
const after = Date.now();
assert(nowText.length > 0, "format() defaults to now");
assert(before <= after, "clock ordering");

// ---------------------------------------------------------------------------
// Object surface.
// ---------------------------------------------------------------------------

equal(Intl.DateTimeFormat.length, 0, "constructor length");
equal(typeof Intl.DateTimeFormat.supportedLocalesOf, "function", "supportedLocalesOf");
equal(Intl.DateTimeFormat.supportedLocalesOf.length, 1, "supportedLocalesOf length");
const supported = Intl.DateTimeFormat.supportedLocalesOf(["en-US", "zz-ZZ"]);
assert(supported.indexOf("en-US") !== -1, "supported en-US");
assert(supported.indexOf("zz-ZZ") === -1, "unsupported zz-ZZ");
deepEqual(supported, ["en-US"], "supported result");

const proto = Intl.DateTimeFormat.prototype;
deepEqual(Object.getOwnPropertyNames(proto), [
    "constructor", "resolvedOptions", "formatToParts", "format",
    "formatRange", "formatRangeToParts",
], "prototype names");
deepEqual(Object.getOwnPropertyDescriptor(proto, Symbol.toStringTag), {
    value: "Intl.DateTimeFormat",
    writable: false,
    enumerable: false,
    configurable: true,
}, "toStringTag");
const formatDescriptor = Object.getOwnPropertyDescriptor(proto, "format");
equal(typeof formatDescriptor.get, "function", "format getter");
equal(formatDescriptor.get.length, 0, "format getter length");
equal(formatDescriptor.enumerable, false, "format getter enumerable");
equal(proto.formatRange.length, 2, "formatRange length");
equal(proto.formatRangeToParts.length, 2, "formatRangeToParts length");
equal(proto.formatToParts.length, 1, "formatToParts length");
equal(proto.resolvedOptions.length, 0, "resolvedOptions length");

const instance = new Intl.DateTimeFormat("en-US");
assert(instance.format === instance.format, "bound format identity");
equal(instance.format.length, 1, "bound format length");
equal(instance.format.name, "", "bound format name");
equal(instance[Symbol.toStringTag], "Intl.DateTimeFormat", "instance tag");
assert(instance instanceof Intl.DateTimeFormat, "instance of");
assert(new Intl.DateTimeFormat() instanceof Intl.DateTimeFormat, "without arguments");
const calledWithoutNew = Intl.DateTimeFormat("en-US");
assert(calledWithoutNew instanceof Intl.DateTimeFormat,
    "constructor without new");
assert(calledWithoutNew.format(date).length > 0,
    "constructor without new format");

equal(errorName(() => proto.resolvedOptions.call({})), "TypeError", "brand resolved");
equal(errorName(() => proto.formatToParts.call({}, 0)), "TypeError", "brand parts");
equal(errorName(() => proto.formatRange.call({}, 0, 1)), "TypeError", "brand range");
equal(errorName(() => formatDescriptor.get.call({})), "TypeError", "brand getter");
equal(errorName(() => new Intl.DateTimeFormat("en-US", null)), "TypeError",
    "null options");

equal(errorName(() => new Intl.DateTimeFormat("en-US", {
    dateStyle: "full", hour: "numeric",
})), "TypeError", "dateStyle plus component");
equal(errorName(() => new Intl.DateTimeFormat("en-US", {
    timeStyle: "short", era: "short",
})), "TypeError", "timeStyle plus component");
equal(errorName(() => new Intl.DateTimeFormat("en-US", { weekday: "numeric" })),
    "RangeError", "bad weekday value");
equal(errorName(() => new Intl.DateTimeFormat("en-US", { hourCycle: "h25" })),
    "RangeError", "bad hourCycle value");
equal(errorName(() => new Intl.DateTimeFormat("en-US", { fractionalSecondDigits: 4 })),
    "RangeError", "bad fractionalSecondDigits");
equal(errorName(() => new Intl.DateTimeFormat("en-US", { formatMatcher: "weird" })),
    "RangeError", "bad formatMatcher");


// ---------------------------------------------------------------------------
// ECMA-402 2026 edge cases.
// ---------------------------------------------------------------------------

equal(new Intl.DateTimeFormat("en", { calendar: "islamicc" })
    .resolvedOptions().calendar, "islamic-civil", "calendar alias");
equal(new Intl.DateTimeFormat("en-u-ca-islamicc")
    .resolvedOptions().calendar, "islamic-civil", "calendar alias extension");
equal(new Intl.DateTimeFormat("en", { calendar: "ethiopic-amete-alem" })
    .resolvedOptions().calendar, "ethioaa", "ethiopic alias");
assert(["islamic-civil", "islamic-tbla", "islamic-umalqura"].indexOf(
    new Intl.DateTimeFormat("en", { calendar: "islamic" })
        .resolvedOptions().calendar,
) !== -1, "islamic fallback");

{
    const resolved = new Intl.DateTimeFormat("en-u-ca-iso8601", {
        calendar: "invalid",
    }).resolvedOptions();
    equal(resolved.locale, "en-u-ca-iso8601", "invalid option keeps valid ext");
    equal(resolved.calendar, "iso8601", "invalid option keeps calendar");
}
{
    const resolved = new Intl.DateTimeFormat("en-u-nu-arab", {
        numberingSystem: "invalid",
    }).resolvedOptions();
    equal(resolved.locale, "en-u-nu-arab", "invalid nu option keeps valid ext");
    equal(resolved.numberingSystem, "arab", "invalid nu option keeps nu");
}
equal(new Intl.DateTimeFormat("ja-JP-u-nu-native")
    .resolvedOptions().numberingSystem, "latn", "algorithmic nu ignored");

for (const zone of ["ACT", "CST", "PST", "JST"]) {
    equal(errorName(() => new Intl.DateTimeFormat("en", { timeZone: zone })),
        "RangeError", "non-IANA zone " + zone);
}

{
    const hanidec = new Intl.DateTimeFormat("en-US-u-nu-hanidec", {
        timeZone: "UTC", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    equal(hanidec.format(date), `\u3007\u4e00:\u3007\u56db:\u3007\u4e94${periodSpace}PM`,
        "hanidec digits");
}

equal(new Intl.DateTimeFormat("ja", { hour: "numeric", hour12: true })
    .resolvedOptions().hourCycle, "h11", "Japanese h11 default");

for (const name of [
    "formatRange", "formatRangeToParts", "formatToParts", "resolvedOptions",
]) {
    const method = proto[name];
    equal(Object.prototype.hasOwnProperty.call(method, "prototype"), false,
        name + " is not a constructor");
    equal(Object.getPrototypeOf(method), Function.prototype,
        name + " function prototype");
}
equal(proto.formatToParts.name, "formatToParts", "formatToParts name");
equal(formatDescriptor.get.name, "get format", "format getter name");

{
    const receiver = Object.create(Intl.DateTimeFormat.prototype);
    const chained = Intl.DateTimeFormat.call(receiver);
    assert(chained === receiver, "legacy chain returns receiver");
    const symbols = Object.getOwnPropertySymbols(chained);
    equal(symbols.length, 1, "legacy fallback symbol count");
    equal(symbols[0].description, "IntlLegacyConstructedSymbol",
        "legacy fallback description");
    const descriptor = Object.getOwnPropertyDescriptor(chained, symbols[0]);
    equal(descriptor.writable, false, "legacy fallback writable");
    equal(descriptor.enumerable, false, "legacy fallback enumerable");
    equal(descriptor.configurable, false, "legacy fallback configurable");
    assert(chained[symbols[0]] instanceof Intl.DateTimeFormat,
        "legacy fallback value");
    const options = chained.resolvedOptions();
    equal(typeof options.locale, "string", "legacy unwrap resolvedOptions");
    equal(errorName(() => chained.formatToParts(date)), "TypeError",
        "legacy strict formatToParts");
}

{
    const fake = Object.create(Intl.DateTimeFormat.prototype);
    Object.defineProperty(Intl.DateTimeFormat, Symbol.hasInstance, {
        get() { throw new Error("Symbol.hasInstance must not be consulted"); },
        configurable: true,
    });
    try {
        Intl.DateTimeFormat(); // must not consult Symbol.hasInstance
        equal(errorName(() => fake.format), "TypeError",
            "no-instanceof format getter");
        equal(errorName(() => fake.resolvedOptions()), "TypeError",
            "no-instanceof resolvedOptions");
    } finally {
        delete Intl.DateTimeFormat[Symbol.hasInstance];
    }
}

{
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "timeZone");
    Object.defineProperty(Object.prototype, "timeZone", {
        set() { throw new Error("tainted timeZone setter"); },
        configurable: true,
    });
    try {
        const options = new Intl.DateTimeFormat(undefined, {
            localeMatcher: "lookup",
        }).resolvedOptions();
        assert(typeof options.locale === "string", "tainted resolvedOptions");
    } finally {
        if (original === undefined) delete Object.prototype.timeZone;
        else Object.defineProperty(Object.prototype, "timeZone", original);
    }
}

{
    const originalLocale = Object.getOwnPropertyDescriptor(Object.prototype, "locale");
    const originalIndexOf = Object.getOwnPropertyDescriptor(Array.prototype, "indexOf");
    Object.defineProperty(Object.prototype, "locale", {
        set() { throw new Error("tainted locale setter"); },
        configurable: true,
    });
    Object.defineProperty(Array.prototype, "indexOf", {
        value() { throw new Error("tainted indexOf"); },
        configurable: true,
    });
    try {
        const options = new Intl.DateTimeFormat(undefined, {
            weekday: "long",
            era: "short",
            year: "numeric",
            month: "long",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
            second: "2-digit",
            hourCycle: "h23",
            timeZone: "UTC",
        }).resolvedOptions();
        assert(typeof options.locale === "string", "tainted locale field");
        equal(options.weekday, "long", "tainted enum option");
    } finally {
        if (originalLocale === undefined) delete Object.prototype.locale;
        else Object.defineProperty(Object.prototype, "locale", originalLocale);
        if (originalIndexOf === undefined) delete Array.prototype.indexOf;
        else Object.defineProperty(Array.prototype, "indexOf", originalIndexOf);
    }
}

// ---------------------------------------------------------------------------
// Date.prototype.toLocale* integration.
// ---------------------------------------------------------------------------

equal(new Date(date.getTime()).toLocaleString("en-US", { timeZone: "UTC" }),
    `1/2/2026, 1:04:05${periodSpace}PM`, "Date.toLocaleString");
equal(new Date(date.getTime()).toLocaleDateString("en-US", { timeZone: "UTC" }),
    "1/2/2026", "Date.toLocaleDateString");
equal(new Date(date.getTime()).toLocaleTimeString("en-US", { timeZone: "UTC" }),
    `1:04:05${periodSpace}PM`, "Date.toLocaleTimeString");
equal(new Date(NaN).toLocaleString("en-US", { timeZone: "UTC" }), "Invalid Date",
    "invalid Date");
