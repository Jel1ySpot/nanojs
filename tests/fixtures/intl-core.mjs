// Core ECMA-402 coverage: canonicalization, matching helpers used by the
// prototype hooks, Intl.Locale, supportedValuesOf, and locale case mapping.
// ICU4C expectations use the version pinned by the development shell.

const periodSpace = globalThis.testICU4X ? "\u202f" : " ";

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function assertThrows(constructor, callback, label) {
    let error;
    try {
        callback();
    } catch (caught) {
        error = caught;
    }
    if (!(error instanceof constructor)) {
        throw new Error(
            label + ": expected " + constructor.name + ", got " +
            (error === undefined ? "no error" : error.constructor.name + ": " + error.message),
        );
    }
}

function equals(actual, expected, label) {
    const left = JSON.stringify(actual);
    const right = JSON.stringify(expected);
    if (left !== right) {
        throw new Error(label + ": expected " + right + ", got " + left);
    }
}

// The bootstrap helpers are private to installation and must not be visible
// once user code runs.
assert(!Object.prototype.hasOwnProperty.call(globalThis, "__njs_intl_call"),
    "__njs_intl_call leaked into the global object");
assert(!Object.prototype.hasOwnProperty.call(globalThis, "__njs_intl"),
    "__njs_intl leaked into the global object");

// Intl object shape ---------------------------------------------------------

const intlDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Intl");
assert(intlDescriptor !== undefined, "Intl global is missing");
assert(intlDescriptor.writable === true, "Intl global must be writable");
assert(intlDescriptor.enumerable === false, "Intl global must be non-enumerable");
assert(intlDescriptor.configurable === true, "Intl global must be configurable");
assert(Object.prototype.toString.call(Intl) === "[object Intl]", "Intl toStringTag");
assert(Intl.getCanonicalLocales.length === 1, "getCanonicalLocales length");
assert(Intl.supportedValuesOf.length === 1, "supportedValuesOf length");
assert(Intl.Locale.length === 1, "Locale length");
assert(Object.prototype.toString.call(new Intl.Locale("en")) === "[object Intl.Locale]",
    "Locale toStringTag");
assert(Object.getOwnPropertyDescriptor(Intl.Locale, "prototype").writable === false,
    "Locale.prototype is not writable");
assert(Object.getOwnPropertyDescriptor(Intl.Locale.prototype, "language").get.name ===
    "get language", "Locale getter name");
assert(Object.getOwnPropertyDescriptor(Intl.Locale.prototype, "getCalendars").value.name ===
    "getCalendars", "Locale method name");
assert(!Object.prototype.hasOwnProperty.call(Number.prototype.toLocaleString, "prototype"),
    "hook function is not constructible");
assert(!Object.prototype.hasOwnProperty.call(Intl.getCanonicalLocales, "prototype"),
    "getCanonicalLocales is not constructible");
assert(!Object.prototype.hasOwnProperty.call(Intl.supportedValuesOf, "prototype"),
    "supportedValuesOf is not constructible");
// CanonicalizeLocaleList ----------------------------------------------------

equals(Intl.getCanonicalLocales(undefined), [], "undefined locales");
assertThrows(TypeError, () => Intl.getCanonicalLocales(null), "null locales");
equals(Intl.getCanonicalLocales("en-US"), ["en-US"], "string locale");
equals(Intl.getCanonicalLocales(["EN-us"]), ["en-US"], "case canonicalization");
equals(Intl.getCanonicalLocales(["zh-hant"]), ["zh-Hant"], "script canonicalization");
equals(
    Intl.getCanonicalLocales(["de-de-u-KN-true"]),
    ["de-DE-u-kn"],
    "unicode keyword canonicalization",
);
equals(
    Intl.getCanonicalLocales(["en-u-ca-islamicc"]),
    ["en-u-ca-islamic-civil"],
    "keyword alias",
);
equals(
    Intl.getCanonicalLocales(["en-u-co-phonebk-ca-gregory"]),
    ["en-u-ca-gregory-co-phonebk"],
    "keyword ordering",
);
equals(
    Intl.getCanonicalLocales(["sl-rozaj-biske-1994"]),
    ["sl-1994-biske-rozaj"],
    "variant ordering",
);
equals(Intl.getCanonicalLocales(["sh"]), ["sr-Latn"], "sh alias");
equals(Intl.getCanonicalLocales(["sh-Cyrl"]), ["sr-Cyrl"], "sh script alias");
equals(Intl.getCanonicalLocales(["sh-RS"]), ["sr-Latn-RS"], "sh region alias");
equals(Intl.getCanonicalLocales(["tl-PH"]), ["fil-PH"], "tl alias");
equals(Intl.getCanonicalLocales(["cmn-Hans"]), ["zh-Hans"], "cmn alias");
equals(Intl.getCanonicalLocales(["iw"]), ["he"], "iw alias");
equals(Intl.getCanonicalLocales(["mo"]), ["ro"], "mo alias");
equals(Intl.getCanonicalLocales(["en-Qaai"]), ["en-Zinh"], "script alias");
equals(Intl.getCanonicalLocales(["en-BU"]), ["en-MM"], "region alias");
equals(Intl.getCanonicalLocales(["en-u-ca"]), ["en-u-ca"], "valueless keyword");
equals(
    Intl.getCanonicalLocales(["en-u-zz-aB-ca-gregory"]),
    ["en-u-ab-ca-gregory-zz"],
    "extension attributes and keywords",
);
equals(
    Intl.getCanonicalLocales(["en-u-ca-gregory-ca-japanese"]),
    ["en-u-ca-gregory"],
    "duplicate keyword keeps first value",
);
equals(
    Intl.getCanonicalLocales(["en-a-bbb-x-a-ccc"]),
    ["en-a-bbb-x-a-ccc"],
    "private use singleton",
);
equals(Intl.getCanonicalLocales(["en-US", "EN-us"]), ["en-US"], "dedupe");
equals(Intl.getCanonicalLocales([, "en-US"]), ["en-US"], "holes are skipped");
assertThrows(
    TypeError,
    () => Intl.getCanonicalLocales([undefined]),
    "present undefined element",
);
assertThrows(TypeError, () => Intl.getCanonicalLocales([5]), "number element");
assertThrows(RangeError, () => Intl.getCanonicalLocales([""]), "empty tag");
assertThrows(RangeError, () => Intl.getCanonicalLocales(["en_US"]), "underscore tag");
assertThrows(RangeError, () => Intl.getCanonicalLocales(["en-"]), "trailing separator");
assertThrows(RangeError, () => Intl.getCanonicalLocales(["en-u"]), "dangling u");
assertThrows(RangeError, () => Intl.getCanonicalLocales(["en-GB-oed"]), "grandfathered tag");
assertThrows(RangeError, () => Intl.getCanonicalLocales(["x-private"]), "private-use only");
assertThrows(RangeError, () => Intl.getCanonicalLocales(["sl-rozaj-rozaj"]), "duplicate variant");
equals(
    Intl.getCanonicalLocales({ 0: "en-US", length: 1 }),
    ["en-US"],
    "array-like object",
);

equals(new Intl.NumberFormat("zh-TW").resolvedOptions().locale, "zh-TW",
    "region with an implied script");
equals("a\ud800ß".toLocaleUpperCase("de"), "A\ud800SS", "case mapping preserves lone surrogate");

// Intl.Locale ---------------------------------------------------------------

assertThrows(TypeError, () => Intl.Locale("en"), "Locale requires new");
assertThrows(TypeError, () => new Intl.Locale(), "Locale missing tag");
assertThrows(TypeError, () => new Intl.Locale(null), "Locale null tag");
assertThrows(TypeError, () => new Intl.Locale(5), "Locale numeric tag");
assertThrows(RangeError, () => new Intl.Locale(""), "Locale empty tag");
assertThrows(RangeError, () => new Intl.Locale("en_US"), "Locale underscore tag");
assertThrows(RangeError, () => new Intl.Locale("en", { hourCycle: "h25" }), "bad hourCycle");
assertThrows(RangeError, () => new Intl.Locale("en", { caseFirst: "FALSE" }), "bad caseFirst");
assertThrows(TypeError, () => Intl.Locale.prototype.toString.call({}), "brand check");

const locale = new Intl.Locale("zh-Hant-TW-u-ca-buddhist-nu-hanidec-kf-upper-kn", {
    region: "CN",
    script: "Hans",
    numberingSystem: "latn",
    calendar: "gregory",
    caseFirst: "lower",
    numeric: false,
});
assert(locale.language === "zh", "language getter");
assert(locale.script === "Hans", "script getter");
assert(locale.region === "CN", "region getter");
assert(locale.baseName === "zh-Hans-CN", "baseName getter");
assert(locale.calendar === "gregory", "calendar getter");
assert(locale.caseFirst === "lower", "caseFirst getter");
assert(locale.collation === undefined, "collation getter");
assert(locale.hourCycle === undefined, "hourCycle getter");
assert(locale.numeric === false, "numeric getter");
assert(locale.numberingSystem === "latn", "numberingSystem getter");
equals(
    locale.toString(),
    "zh-Hans-CN-u-ca-gregory-kf-lower-kn-false-nu-latn",
    "Locale toString",
);

equals(new Intl.Locale("cnr").toString(), "sr-ME", "complex language alias");
equals(new Intl.Locale("cel-gaulish").toString(), "xtg", "grandfathered alias");
equals(new Intl.Locale("en", { region: "554" }).toString(), "en-NZ", "numeric region alias");
equals(
    new Intl.Locale("und-Armn-SU", { language: "ru" }).toString(),
    "ru-Armn-AM",
    "options canonicalize after overrides",
);
equals(
    new Intl.Locale("en", { variants: "1xyz-1234-abcde-12345678" }).toString(),
    "en-1234-12345678-1xyz-abcde",
    "variants option order",
);
assertEqualsVariants();
function assertEqualsVariants() {
    assert(new Intl.Locale("de-1901").variants === "1901", "variants getter");
    assert(new Intl.Locale("sv").variants === undefined, "variants missing");
    assertThrows(
        RangeError,
        () => new Intl.Locale("en", { variants: "fonipa-fonipa" }),
        "duplicate variants option",
    );
}
equals(
    new Intl.Locale("und-Arab").getTextInfo(),
    { direction: "rtl" },
    "text direction from script",
);
equals(new Intl.Locale("en-Latn").getTextInfo(), { direction: "ltr" }, "text direction Latn");
assert(new Intl.Locale("en").getCollations().every(function (value) {
    return new Intl.Collator("en", { collation: value }).resolvedOptions().collation === value;
}), "Locale collations are supported by Collator");
equals(new Intl.Locale("en").maximize().toString(), "en-Latn-US", "maximize");
equals(new Intl.Locale("en-Latn-US").minimize().toString(), "en", "minimize");
equals(
    new Intl.Locale("en-Latn-US-u-ca-buddhist").minimize().toString(),
    "en-u-ca-buddhist",
    "minimize preserves extensions",
);
equals(new Intl.Locale("zh-TW").maximize().toString(), "zh-Hant-TW", "maximize zh-TW");
equals(new Intl.Locale("sh").maximize().toString(), "sr-Latn-RS", "maximize sh");
equals(
    new Intl.Locale("en-u-ca-buddhist", { calendar: "gregory" }).toString(),
    "en-u-ca-gregory",
    "option overrides keyword",
);
equals(
    new Intl.Locale("en-u-kn", { numeric: false }).toString(),
    "en-u-kn-false",
    "numeric false keyword",
);
assert(new Intl.Locale("und").language === "und", "und language");
assert(new Intl.Locale("und").baseName === "und", "und baseName");
assert(new Intl.Locale("en", { language: "und" }).language === "und", "und option");
assert(new Intl.Locale("en-US").firstDayOfWeek === undefined, "firstDayOfWeek absent");
assert(new Intl.Locale("en-US-u-fw-mon").weekInfo.firstDay === 1, "fw affects weekInfo");
equals(
    new Intl.Locale("en", { firstDayOfWeek: 5 }).toString(),
    "en-u-fw-fri",
    "numeric firstDayOfWeek",
);

equals(new Intl.Locale("en").getCalendars(), ["gregory"], "en calendars");
equals(new Intl.Locale("th-TH").getCalendars(), ["buddhist", "gregory"], "th calendars");
equals(new Intl.Locale("en-u-ca-buddhist").getCalendars(), ["buddhist"], "ca keyword calendars");
equals(new Intl.Locale("es").getCollations(), ["emoji", "eor", "trad"], "es collations");
equals(new Intl.Locale("de").getCollations(), ["emoji", "eor", "phonebk"], "de collations");
equals(new Intl.Locale("en-u-co-phonebk").getCollations(), ["phonebk"], "co keyword");
equals(new Intl.Locale("en").getHourCycles(), ["h12"], "en hour cycles");
equals(new Intl.Locale("en-GB").getHourCycles(), ["h23"], "en-GB hour cycles");
equals(new Intl.Locale("en-u-hc-h24").getHourCycles(), ["h24"], "hc keyword");
equals(new Intl.Locale("en").getNumberingSystems(), ["latn"], "en numbering systems");
equals(new Intl.Locale("ar-EG").getNumberingSystems(), ["arab"], "ar-EG numbering systems");
equals(new Intl.Locale("en").getTextInfo(), { direction: "ltr" }, "en textInfo");
equals(new Intl.Locale("ar").getTextInfo(), { direction: "rtl" }, "ar textInfo");
equals(
    new Intl.Locale("en-US").getWeekInfo(),
    { firstDay: 7, weekend: [6, 7] },
    "en-US weekInfo",
);
equals(
    new Intl.Locale("en-GB").getWeekInfo(),
    { firstDay: 1, weekend: [6, 7] },
    "en-GB weekInfo",
);
equals(
    new Intl.Locale("de-DE").getWeekInfo(),
    { firstDay: 1, weekend: [6, 7] },
    "de-DE weekInfo",
);
equals(
    new Intl.Locale("ar-EG").getWeekInfo(),
    { firstDay: 6, weekend: [5, 6] },
    "ar-EG weekInfo",
);
equals(
    new Intl.Locale("fa-IR").getWeekInfo(),
    { firstDay: 6, weekend: [5] },
    "fa-IR weekInfo",
);
equals(
    new Intl.Locale("hi-IN").getWeekInfo(),
    { firstDay: 7, weekend: [7] },
    "hi-IN weekInfo",
);
const usZones = new Intl.Locale("en-US").getTimeZones();
assert(Array.isArray(usZones), "en-US time zones");
assert(usZones.length === 29, "en-US time zone count: " + usZones.length);
assert(usZones[0] === "America/Adak", "en-US first time zone");
equals(new Intl.Locale("en-GB").getTimeZones(), ["Europe/London"], "en-GB time zones");
assert(new Intl.Locale("en").getTimeZones() === undefined, "no region -> undefined");
equals(new Intl.Locale("zz-ZZ").getTimeZones(), [], "unknown region zones");
assert(new Intl.Locale("en-001").getTimeZones().length === (globalThis.testICU4X ? 28 : 41), "CLDR world time zones");
assert(
    new Intl.Locale("en").calendars[0] === "gregory",
    "legacy calendars accessor",
);
assert(
    new Intl.Locale("en").collations[0] === "emoji",
    "legacy collations accessor",
);

// supportedValuesOf ---------------------------------------------------------

equals(Intl.supportedValuesOf("calendar"), [
    "buddhist", "chinese", "coptic", "dangi", "ethioaa", "ethiopic", "gregory",
    "hebrew", "indian", "islamic-civil", "islamic-tbla", "islamic-umalqura",
    "iso8601", "japanese", "persian", "roc",
], "calendar values");
const collations = Intl.supportedValuesOf("collation");
assert(collations.includes("emoji") && collations.includes("eor"),
    "collation values");
let collationsSorted = true;
for (let index = 1; index < collations.length; index += 1) {
    if (collations[index - 1] >= collations[index]) collationsSorted = false;
}
assert(collationsSorted, "collations sorted and unique");
for (const collation of collations) {
    let supported = false;
    for (const locale of ["en", "ar", "de", "es", "hi", "ko", "ln", "si", "sv", "zh"]) {
        try {
            if (new Intl.Collator(locale, { collation }).resolvedOptions().collation === collation) {
                supported = true;
                break;
            }
        } catch (_) {}
    }
    assert(supported, "collation " + collation + " accepted by Collator");
}
equals(Intl.supportedValuesOf("unit"), [
    "acre", "bit", "byte", "celsius", "centimeter", "day", "degree",
    "fahrenheit", "fluid-ounce", "foot", "gallon", "gigabit", "gigabyte",
    "gram", "hectare", "hour", "inch", "kilobit", "kilobyte", "kilogram",
    "kilometer", "liter", "megabit", "megabyte", "meter", "microsecond",
    "mile", "mile-scandinavian", "milliliter", "millimeter", "millisecond",
    "minute", "month", "nanosecond", "ounce", "percent", "petabyte", "pound",
    "second", "stone", "terabit", "terabyte", "week", "yard", "year",
], "unit values");
const currencies = Intl.supportedValuesOf("currency");
assert(currencies.length >= 300, "currency count: " + currencies.length);
assert(currencies.includes("ADP") && currencies.includes("XDR") &&
    currencies.includes("XSU") && currencies.includes("ZWL"), "currency samples");
let sorted = true;
for (let index = 1; index < currencies.length; index += 1) {
    if (currencies[index - 1] >= currencies[index]) sorted = false;
}
assert(sorted, "currencies sorted and unique");
const currencyNames = new Intl.DisplayNames("en", { type: "currency", fallback: "none" });
for (const currency of currencies) {
    assert(typeof currencyNames.of(currency) === "string",
        "currency " + currency + " accepted by DisplayNames");
}
const numberingSystems = Intl.supportedValuesOf("numberingSystem");
assert(numberingSystems.length === 78, "numberingSystem count: " + numberingSystems.length);
assert(numberingSystems.includes("latn") && numberingSystems.includes("arabext") &&
    numberingSystems.includes("hanidec"), "numberingSystem samples");
assert(!numberingSystems.includes("roman"), "algorithmic systems excluded");
const zones = Intl.supportedValuesOf("timeZone");
assert(zones.length === 445, "timeZone count: " + zones.length);
assert(zones.includes("Africa/Abidjan") && zones.includes("Europe/London"), "timeZone samples");
assert(zones.includes("UTC") && zones.includes("Etc/GMT+1"), "non-continental zones");
assert(!zones.some((zone) => zone.startsWith("SystemV/")), "timeZone filtering");
assertThrows(RangeError, () => Intl.supportedValuesOf("bad"), "bad key");
assertThrows(RangeError, () => Intl.supportedValuesOf(), "missing key");
assertThrows(TypeError, () => Intl.supportedValuesOf(Symbol("x")), "symbol key");

// Prototype hooks -----------------------------------------------------------

assert(String.prototype.localeCompare.length === 1, "localeCompare length");
assert(String.prototype.toLocaleLowerCase.length === 0, "toLocaleLowerCase length");
assert(String.prototype.toLocaleUpperCase.length === 0, "toLocaleUpperCase length");
equals("Iİ".toLocaleLowerCase("tr"), "ıi", "Turkish lower");
equals("i".toLocaleUpperCase("tr"), "İ", "Turkish upper");
equals("ß".toLocaleUpperCase("de"), "SS", "German upper");
equals("\ud800A".toLocaleLowerCase("en"), "\ud800a", "lone surrogate lower");
equals("I".toLocaleLowerCase(["tr", "en"]), "ı", "first requested locale");
equals("I".toLocaleLowerCase(["xx", "tr"]), "i", "unsupported first falls back");

if (typeof Intl.NumberFormat === "function") {
    equals((1234.5).toLocaleString("de-DE"), "1.234,5", "number hook");
    equals((1234.5).toLocaleString("ar-EG"), "١٬٢٣٤٫٥", "number hook ar");
    if (typeof BigInt === "function") {
        equals((12345678901234567890n).toLocaleString("de-DE"),
            "12.345.678.901.234.567.890", "bigint hook");
    }
    equals(new Float64Array([1.5, 2]).toLocaleString("de-DE"), "1,5,2", "typed array hook");
    equals([1, "x", null, undefined, 2n].toLocaleString("de-DE"), "1,x,,,2",
        "array hook forwards locales");
    const custom = [{
        toLocaleString(locale, options) {
            return locale + ":" + options.marker;
        },
    }];
    equals(custom.toLocaleString("de-DE", { marker: 7 }), "de-DE:7",
        "array hook passes options");
}

if (typeof Intl.Collator === "function") {
    assert("ä".localeCompare("z", "sv") > 0, "Swedish collation");
    assert("ä".localeCompare("z", "de") < 0, "German collation");
    assert(String.prototype.localeCompare.call(5, "6") < 0, "localeCompare coercion");
}

if (typeof Intl.DateTimeFormat === "function") {
    const date = new Date(2020, 0, 1, 13, 5, 6);
    equals(date.toLocaleString("en-US"), `1/1/2020, 1:05:06${periodSpace}PM`, "date toLocaleString");
    equals(date.toLocaleDateString("en-US"), "1/1/2020", "date toLocaleDateString");
    equals(date.toLocaleTimeString("en-US"), `1:05:06${periodSpace}PM`, "date toLocaleTimeString");
    equals(date.toLocaleString("de-DE"), "1.1.2020, 13:05:06", "date de");
    equals(date.toLocaleString("en-US", { dateStyle: "long" }), "January 1, 2020",
        "date dateStyle");
    equals(date.toLocaleString("en-US", { year: "2-digit" }), "20", "date year only");
    equals(date.toLocaleDateString("en-US", { hour: "numeric" }), `1/1/2020, 1${periodSpace}PM`,
        "date defaults with time option");
    equals(new Date(NaN).toLocaleString("en-US"), "Invalid Date", "invalid date");
}

if (typeof console === "object") console.log("intl-core-ok");
else process.stdout.write("intl-core-ok\n");
