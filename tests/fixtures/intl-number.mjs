// Intl.NumberFormat and Intl.PluralRules behavior.
// ICU4X English retains its decimal and grouping separators with Arabic digits.

function fail(message) {
    throw new Error(message);
}

function assert(condition, message) {
    if (!condition) fail(message);
}

function show(value) {
    try {
        return JSON.stringify(value);
    } catch (error) {
        return String(value);
    }
}

function eq(actual, expected, label) {
    const left = show(actual);
    const right = show(expected);
    if (left !== right) {
        fail(label + ": expected " + right + ", got " + left);
    }
}

function expectError(name, fn, label) {
    let caught;
    try {
        fn();
    } catch (error) {
        caught = error;
    }
    if (caught === undefined) {
        fail(label + ": expected " + name);
    }
    if (caught.name !== name) {
        fail(label + ": expected " + name + ", got " + caught.name + ": " + caught.message);
    }
}

// ---------------------------------------------------------------------------
// Object surface.
// ---------------------------------------------------------------------------

assert(typeof Intl === "object", "Intl global");
assert(typeof Intl.NumberFormat === "function", "Intl.NumberFormat constructor");
assert(typeof Intl.PluralRules === "function", "Intl.PluralRules constructor");
assert(Intl.NumberFormat.length === 0, "Intl.NumberFormat.length");
assert(Intl.PluralRules.length === 0, "Intl.PluralRules.length");
assert(Intl.NumberFormat.name === "NumberFormat", "Intl.NumberFormat.name");
assert(Intl.PluralRules.name === "PluralRules", "Intl.PluralRules.name");
assert(Intl.NumberFormat.supportedLocalesOf.length === 1, "supportedLocalesOf.length");
assert(Intl.NumberFormat.prototype.formatToParts.length === 1, "formatToParts.length");
assert(Intl.NumberFormat.prototype.formatRange.length === 2, "formatRange.length");
assert(Intl.NumberFormat.prototype.formatRangeToParts.length === 2, "formatRangeToParts.length");
assert(Intl.NumberFormat.prototype.resolvedOptions.length === 0, "resolvedOptions.length");
assert(Intl.PluralRules.prototype.select.length === 1, "select.length");
assert(Intl.PluralRules.prototype.selectRange.length === 2, "selectRange.length");
assert(Intl.NumberFormat.prototype[Symbol.toStringTag] === "Intl.NumberFormat", "NF toStringTag");
assert(Intl.PluralRules.prototype[Symbol.toStringTag] === "Intl.PluralRules", "PR toStringTag");
assert(Object.getPrototypeOf(Intl.NumberFormat.prototype) === Object.prototype, "NF prototype chain");
assert(Object.getPrototypeOf(Intl.PluralRules.prototype) === Object.prototype, "PR prototype chain");

const nfSurface = new Intl.NumberFormat("en");
assert(nfSurface instanceof Intl.NumberFormat, "instanceof NumberFormat");
assert(Object.prototype.toString.call(nfSurface) === "[object Intl.NumberFormat]", "NF toString");
eq(nfSurface.format.name, "", "bound format name");
assert(nfSurface.format.length === 1, "bound format length");
assert(nfSurface.format === nfSurface.format, "format getter caches");
assert(Intl.NumberFormat("en") instanceof Intl.NumberFormat, "legacy NumberFormat call");
expectError("TypeError", () => Intl.PluralRules("en"), "PluralRules without new");
expectError("TypeError", () => new Intl.NumberFormat(null), "null locales");
expectError("TypeError", () => new Intl.NumberFormat("en", null), "null options");
expectError("TypeError", () => new Intl.NumberFormat("en").format(Symbol("x")), "Symbol value");
expectError("TypeError", () => Intl.NumberFormat.prototype.formatToParts.call({}, 1), "bad receiver");
expectError("TypeError", () => Intl.PluralRules.prototype.select.call({}, 1), "bad plural receiver");
expectError("TypeError", () => Intl.NumberFormat.prototype.format, "format getter receiver");

const formatDescriptor = Object.getOwnPropertyDescriptor(Intl.NumberFormat.prototype, "format");
assert(formatDescriptor.get !== undefined && formatDescriptor.set === undefined, "format accessor");
assert(formatDescriptor.enumerable === false && formatDescriptor.configurable === true, "format descriptor");

// ---------------------------------------------------------------------------
// Basic formatting.
// ---------------------------------------------------------------------------

const en = new Intl.NumberFormat("en");
eq(en.format(1234567.89), "1,234,567.89", "en grouping");
eq(en.format(-0), "-0", "negative zero");
eq(en.format(NaN), "NaN", "NaN");
eq(en.format(Infinity), "∞", "Infinity");
eq(en.format(-Infinity), "-∞", "-Infinity");
eq(en.format(1234n * 10n ** 20n), "123,400,000,000,000,000,000,000", "BigInt");
eq(en.format(123456789012345678901234567890n), "123,456,789,012,345,678,901,234,567,890", "large BigInt");
eq(en.format("123456789012345678901234567890.5"), "123,456,789,012,345,678,901,234,567,890.5", "exact decimal string");
eq(en.format(" 12 "), "12", "trimmed string");
eq(en.format(1e21), "1,000,000,000,000,000,000,000", "positive exponent from JS");
eq(en.format("1.e+3"), "1,000", "explicit positive exponent");
eq(en.format("1."), "1", "trailing decimal point");
eq(en.format("1e3"), "1,000", "exponent string");
eq(en.format("0x10"), "16", "hex string");
eq(en.format("abc"), "NaN", "invalid string");
eq(en.format("  "), "0", "blank string");
eq(en.format(true), "1", "boolean value");
eq(en.format(null), "0", "null value");
eq(en.format(undefined), "NaN", "undefined value");

eq(new Intl.NumberFormat("de").format(1234567.89), "1.234.567,89", "de grouping");
eq(new Intl.NumberFormat("en-IN").format(1234567.89), "12,34,567.89", "en-IN grouping");
eq(new Intl.NumberFormat("ar-EG").format(1234.56), "١٬٢٣٤٫٥٦", "ar-EG digits");

// ---------------------------------------------------------------------------
// Units, currency, notation, grouping, sign and digits.
// ---------------------------------------------------------------------------

eq(new Intl.NumberFormat("en", { style: "percent" }).format(0.5), "50%", "percent style");
eq(new Intl.NumberFormat("en", { style: "currency", currency: "USD" }).format(1234.5), "$1,234.50", "currency symbol");
eq(new Intl.NumberFormat("en", { style: "currency", currency: "USD", currencyDisplay: "code" }).format(1234.5), "USD 1,234.50", "currency code");
eq(new Intl.NumberFormat("en", { style: "currency", currency: "USD", currencyDisplay: "name" }).format(1234.5), "1,234.50 US dollars", "currency name");
eq(new Intl.NumberFormat("en", { style: "currency", currency: "USD", currencySign: "accounting" }).format(-1234.5), "($1,234.50)", "accounting");
eq(new Intl.NumberFormat("en", { style: "currency", currency: "JPY" }).format(1234.5), "¥1,235", "JPY digits");
eq(new Intl.NumberFormat("en", { style: "currency", currency: "KWD" }).format(1234.567), "KWD 1,234.567", "KWD digits");

eq(new Intl.NumberFormat("en", { style: "unit", unit: "kilometer-per-hour" }).format(1234.5), "1,234.5 km/h", "compound unit");
eq(new Intl.NumberFormat("en", { style: "unit", unit: "kilometer-per-hour", unitDisplay: "long" }).format(1234.5), "1,234.5 kilometers per hour", "unit long");
eq(new Intl.NumberFormat("en", { style: "unit", unit: "percent" }).format(5), "5%", "unit percent");
eq(new Intl.NumberFormat("en", { style: "unit", unit: "percent", unitDisplay: "long" }).format(0.5), "0.5 percent", "unit percent long");

eq(new Intl.NumberFormat("en", { notation: "compact" }).format(12345), "12K", "compact short");
eq(new Intl.NumberFormat("en", { notation: "compact", compactDisplay: "long" }).format(12345), "12 thousand", "compact long");
eq(new Intl.NumberFormat("en", { notation: "scientific" }).format(12345), "1.235E4", "scientific");
eq(new Intl.NumberFormat("en", { notation: "engineering" }).format(0.000123), "123E-6", "engineering");

eq(new Intl.NumberFormat("en", { useGrouping: "min2" }).format(1234), "1234", "min2 below threshold");
eq(new Intl.NumberFormat("en", { useGrouping: "min2" }).format(12345), "12,345", "min2 grouping");
eq(new Intl.NumberFormat("en", { useGrouping: "always" }).format(1234), "1,234", "always grouping");
eq(new Intl.NumberFormat("en", { useGrouping: false }).format(1234567), "1234567", "no grouping");

eq(new Intl.NumberFormat("en", { signDisplay: "always" }).format(3), "+3", "sign always");
eq(new Intl.NumberFormat("en", { signDisplay: "always" }).format(0), "+0", "sign always zero");
eq(new Intl.NumberFormat("en", { signDisplay: "exceptZero" }).format(0), "0", "sign exceptZero");
eq(new Intl.NumberFormat("en", { signDisplay: "never" }).format(-3), "3", "sign never");
eq(new Intl.NumberFormat("en", { signDisplay: "negative" }).format(-0), "0", "sign negative -0");

eq(new Intl.NumberFormat("en", { minimumIntegerDigits: 4 }).format(12), "0,012", "minimumIntegerDigits");
eq(new Intl.NumberFormat("en", { minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(1.5), "1.50", "fraction digits");
eq(new Intl.NumberFormat("en", { maximumSignificantDigits: 3 }).format(1234.5), "1,230", "significant digits");
eq(new Intl.NumberFormat("en", { roundingMode: "halfEven", maximumFractionDigits: 0 }).format(2.5), "2", "halfEven");
eq(new Intl.NumberFormat("en", { roundingMode: "expand", maximumFractionDigits: 1 }).format(1.21), "1.3", "expand");
eq(new Intl.NumberFormat("en", { roundingMode: "trunc", maximumFractionDigits: 1 }).format(-1.29), "-1.2", "trunc");
eq(new Intl.NumberFormat("en", { roundingIncrement: 5, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(1.23), "1.25", "roundingIncrement");
eq(new Intl.NumberFormat("en", { trailingZeroDisplay: "stripIfInteger", minimumFractionDigits: 2 }).format(1), "1", "stripIfInteger integer");
eq(new Intl.NumberFormat("en", { trailingZeroDisplay: "stripIfInteger", minimumFractionDigits: 2 }).format(1.5), "1.50", "stripIfInteger fraction");

// ---------------------------------------------------------------------------
// Numbering systems.
// ---------------------------------------------------------------------------

const arab = new Intl.NumberFormat("en", { numberingSystem: "arab" });
eq(arab.resolvedOptions().locale, "en", "numberingSystem option locale");
eq(arab.resolvedOptions().numberingSystem, "arab", "numberingSystem option value");
eq(arab.format(1234.5), globalThis.testICU4X ? "١,٢٣٤.٥" : "١٬٢٣٤٫٥", "numberingSystem option format");

const arabExtension = new Intl.NumberFormat("en-u-nu-arab");
eq(arabExtension.resolvedOptions().locale, "en-u-nu-arab", "nu extension locale");
eq(arabExtension.resolvedOptions().numberingSystem, "arab", "nu extension system");
eq(arabExtension.format(12.5), globalThis.testICU4X ? "١٢.٥" : "١٢٫٥", "nu extension format");

const droppedCalendar = new Intl.NumberFormat("en-u-ca-islamic-nu-arab");
eq(droppedCalendar.resolvedOptions().locale, "en-u-nu-arab", "non-relevant extension dropped");

const overriding = new Intl.NumberFormat("en-u-nu-arab", { numberingSystem: "latn" });
eq(overriding.resolvedOptions().locale, "en", "numberingSystem override locale");
eq(overriding.format(12.5), "12.5", "numberingSystem override format");

const fallback = new Intl.NumberFormat("en", { numberingSystem: "foobar" });
eq(fallback.resolvedOptions().numberingSystem, "latn", "unsupported numberingSystem fallback");

// ---------------------------------------------------------------------------
// formatToParts.
// ---------------------------------------------------------------------------

eq(new Intl.NumberFormat("en").formatToParts(1234.56), [
    { type: "integer", value: "1" },
    { type: "group", value: "," },
    { type: "integer", value: "234" },
    { type: "decimal", value: "." },
    { type: "fraction", value: "56" },
], "decimal parts");

eq(new Intl.NumberFormat("en", { style: "currency", currency: "USD" }).formatToParts(-1234.5), [
    { type: "minusSign", value: "-" },
    { type: "currency", value: "$" },
    { type: "integer", value: "1" },
    { type: "group", value: "," },
    { type: "integer", value: "234" },
    { type: "decimal", value: "." },
    { type: "fraction", value: "50" },
], "currency parts");

eq(new Intl.NumberFormat("en", { notation: "compact" }).formatToParts(12345), [
    { type: "integer", value: "12" },
    { type: "compact", value: "K" },
], "compact parts");

eq(new Intl.NumberFormat("en", { notation: "scientific" }).formatToParts(12345), [
    { type: "integer", value: "1" },
    { type: "decimal", value: "." },
    { type: "fraction", value: "235" },
    { type: "exponentSeparator", value: "E" },
    { type: "exponentInteger", value: "4" },
], "scientific parts");

eq(new Intl.NumberFormat("en", { style: "unit", unit: "kilometer-per-hour" }).formatToParts(3), [
    { type: "integer", value: "3" },
    { type: "literal", value: " " },
    { type: "unit", value: "km/h" },
], "unit parts");

eq(en.formatToParts(NaN), [{ type: "nan", value: "NaN" }], "NaN parts");
eq(en.formatToParts(-Infinity), [
    { type: "minusSign", value: "-" },
    { type: "infinity", value: "∞" },
], "Infinity parts");

const partsA = en.formatToParts(1);
const partsB = en.formatToParts(1);
assert(partsA !== partsB && partsA[0] !== partsB[0], "formatToParts returns fresh objects");

// ---------------------------------------------------------------------------
// formatRange.
// ---------------------------------------------------------------------------

eq(en.formatRange(1, 3), "1–3", "range basic");
eq(new Intl.NumberFormat("en", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).formatRange(1, 1), "~1.0", "range equal values");
eq(new Intl.NumberFormat("en", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 }).formatRange(1.5, 2.5), "$1.50 – $2.50", "range currency");

eq(new Intl.NumberFormat("en", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 }).formatRangeToParts(1, 3), [
    { type: "currency", value: "$", source: "startRange" },
    { type: "integer", value: "1", source: "startRange" },
    { type: "decimal", value: ".", source: "startRange" },
    { type: "fraction", value: "00", source: "startRange" },
    { type: "literal", value: " – ", source: "shared" },
    { type: "currency", value: "$", source: "endRange" },
    { type: "integer", value: "3", source: "endRange" },
    { type: "decimal", value: ".", source: "endRange" },
    { type: "fraction", value: "00", source: "endRange" },
], "range parts");

expectError("RangeError", () => en.formatRange(NaN, 1), "range NaN start");
expectError("RangeError", () => en.formatRange(1, NaN), "range NaN end");

// ---------------------------------------------------------------------------
// resolvedOptions.
// ---------------------------------------------------------------------------

eq(en.resolvedOptions(), {
    locale: "en",
    numberingSystem: "latn",
    style: "decimal",
    minimumIntegerDigits: 1,
    minimumFractionDigits: 0,
    maximumFractionDigits: 3,
    useGrouping: "auto",
    notation: "standard",
    signDisplay: "auto",
    roundingIncrement: 1,
    roundingMode: "halfExpand",
    roundingPriority: "auto",
    trailingZeroDisplay: "auto",
}, "resolvedOptions default");

eq(new Intl.NumberFormat("en", { style: "currency", currency: "USD" }).resolvedOptions(), {
    locale: "en",
    numberingSystem: "latn",
    style: "currency",
    currency: "USD",
    currencyDisplay: "symbol",
    currencySign: "standard",
    minimumIntegerDigits: 1,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    useGrouping: "auto",
    notation: "standard",
    signDisplay: "auto",
    roundingIncrement: 1,
    roundingMode: "halfExpand",
    roundingPriority: "auto",
    trailingZeroDisplay: "auto",
}, "resolvedOptions currency");

eq(new Intl.NumberFormat("en", { notation: "compact" }).resolvedOptions(), {
    locale: "en",
    numberingSystem: "latn",
    style: "decimal",
    minimumIntegerDigits: 1,
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
    minimumSignificantDigits: 1,
    maximumSignificantDigits: 2,
    useGrouping: "min2",
    notation: "compact",
    compactDisplay: "short",
    signDisplay: "auto",
    roundingIncrement: 1,
    roundingMode: "halfExpand",
    roundingPriority: "morePrecision",
    trailingZeroDisplay: "auto",
}, "resolvedOptions compact");

eq(new Intl.NumberFormat("en", {
    roundingPriority: "morePrecision",
    minimumFractionDigits: 2,
    maximumSignificantDigits: 3,
}).resolvedOptions(), {
    locale: "en",
    numberingSystem: "latn",
    style: "decimal",
    minimumIntegerDigits: 1,
    minimumFractionDigits: 2,
    maximumFractionDigits: 3,
    minimumSignificantDigits: 1,
    maximumSignificantDigits: 3,
    useGrouping: "auto",
    notation: "standard",
    signDisplay: "auto",
    roundingIncrement: 1,
    roundingMode: "halfExpand",
    roundingPriority: "morePrecision",
    trailingZeroDisplay: "auto",
}, "resolvedOptions morePrecision");

eq(new Intl.NumberFormat("en", { style: "unit", unit: "percent" }).resolvedOptions(), {
    locale: "en",
    numberingSystem: "latn",
    style: "unit",
    unit: "percent",
    unitDisplay: "short",
    minimumIntegerDigits: 1,
    minimumFractionDigits: 0,
    maximumFractionDigits: 3,
    useGrouping: "auto",
    notation: "standard",
    signDisplay: "auto",
    roundingIncrement: 1,
    roundingMode: "halfExpand",
    roundingPriority: "auto",
    trailingZeroDisplay: "auto",
}, "resolvedOptions unit");

// ---------------------------------------------------------------------------
// Option errors.
// ---------------------------------------------------------------------------

expectError("RangeError", () => new Intl.NumberFormat("en", { style: "x" }), "invalid style");
expectError("RangeError", () => new Intl.NumberFormat("en", { style: "currency", currency: "US" }), "invalid currency length");
expectError("RangeError", () => new Intl.NumberFormat("en", { style: "currency", currency: "1US" }), "invalid currency characters");
expectError("TypeError", () => new Intl.NumberFormat("en", { style: "currency" }), "missing currency");
expectError("RangeError", () => new Intl.NumberFormat("en", { numberingSystem: "x" }), "malformed numberingSystem");
expectError("RangeError", () => new Intl.NumberFormat("en", { style: "unit", unit: "foo" }), "invalid unit");
expectError("RangeError", () => new Intl.NumberFormat("en", { style: "unit", unit: "meter-per-second-per" }), "invalid compound unit");
expectError("TypeError", () => new Intl.NumberFormat("en", { style: "unit" }), "missing unit");
expectError("RangeError", () => new Intl.NumberFormat("en", { minimumIntegerDigits: 0 }), "minimumIntegerDigits range");
expectError("RangeError", () => new Intl.NumberFormat("en", { minimumIntegerDigits: 22 }), "minimumIntegerDigits upper range");
expectError("RangeError", () => new Intl.NumberFormat("en", { minimumFractionDigits: 5, maximumFractionDigits: 2 }), "fraction digits order");
expectError("RangeError", () => new Intl.NumberFormat("en", { minimumSignificantDigits: 5, maximumSignificantDigits: 2 }), "significant digits order");
expectError("RangeError", () => new Intl.NumberFormat("en", { roundingIncrement: 3 }), "invalid roundingIncrement");
expectError("RangeError", () => new Intl.NumberFormat("en", { roundingIncrement: 5, maximumFractionDigits: 2 }), "roundingIncrement digit mismatch");
expectError("TypeError", () => new Intl.NumberFormat("en", { roundingIncrement: 5, maximumSignificantDigits: 2 }), "roundingIncrement with significant digits");
expectError("RangeError", () => new Intl.NumberFormat("en", { roundingMode: "unnecessary" }), "invalid roundingMode");
expectError("RangeError", () => new Intl.NumberFormat("en", { roundingPriority: "strict" }), "invalid roundingPriority");
expectError("RangeError", () => new Intl.NumberFormat("en", { signDisplay: "negativeExceptZero" }), "invalid signDisplay");
expectError("RangeError", () => new Intl.NumberFormat("en", { useGrouping: "sometimes" }), "invalid useGrouping");
expectError("RangeError", () => Intl.NumberFormat.supportedLocalesOf("not a locale"), "supportedLocalesOf invalid locale");
expectError("TypeError", () => Intl.NumberFormat.supportedLocalesOf("en", null), "supportedLocalesOf null options");

// ---------------------------------------------------------------------------
// Unicode extension filtering and 2026 numberingSystem resolution.
// ---------------------------------------------------------------------------

{
    const defaults = new Intl.NumberFormat("ja-JP").resolvedOptions();
    for (const extension of ["nu-native", "nu-traditio", "nu-finance",
                             "nu-invalid", "cu-USD", "cu-invalid"]) {
        eq(new Intl.NumberFormat("ja-JP-u-" + extension).resolvedOptions(),
           defaults, "irrelevant extension " + extension);
    }
}

eq(new Intl.NumberFormat("en-u-nu-arab", { numberingSystem: "invalid" }).resolvedOptions(), {
    locale: "en-u-nu-arab",
    numberingSystem: "arab",
    style: "decimal",
    minimumIntegerDigits: 1,
    minimumFractionDigits: 0,
    maximumFractionDigits: 3,
    useGrouping: "auto",
    notation: "standard",
    signDisplay: "auto",
    roundingIncrement: 1,
    roundingMode: "halfExpand",
    roundingPriority: "auto",
    trailingZeroDisplay: "auto",
}, "unsupported option keeps valid nu extension");

eq(new Intl.NumberFormat("en-u-nu-invalid", { numberingSystem: "invalid2" }).resolvedOptions(), {
    locale: "en",
    numberingSystem: "latn",
    style: "decimal",
    minimumIntegerDigits: 1,
    minimumFractionDigits: 0,
    maximumFractionDigits: 3,
    useGrouping: "auto",
    notation: "standard",
    signDisplay: "auto",
    roundingIncrement: 1,
    roundingMode: "halfExpand",
    roundingPriority: "auto",
    trailingZeroDisplay: "auto",
}, "unsupported extension and option");

{
    const different = new Intl.NumberFormat("en-u-nu-latn", {
        numberingSystem: "arab",
    });
    eq(different.resolvedOptions().locale, "en", "supported option drops different extension");
    eq(different.resolvedOptions().numberingSystem, "arab", "supported option wins");
    eq(different.format(12.5), globalThis.testICU4X ? "١٢.٥" : "١٢٫٥", "supported option digits");

    const same = new Intl.NumberFormat("en-u-nu-arab", {
        numberingSystem: "arab",
    });
    eq(same.resolvedOptions().locale, "en-u-nu-arab", "equal option keeps extension");
    eq(same.resolvedOptions().numberingSystem, "arab", "equal option digits");
}

// Explicit latn must override a locale whose default digits are non-Latin.
eq(new Intl.NumberFormat("ar-EG").format(1234.5), "١٬٢٣٤٫٥", "ar-EG default digits");
eq(new Intl.NumberFormat("ar-EG-u-nu-latn").format(1234.5), "1,234.5",
   "ar-EG explicit latn extension");
eq(new Intl.NumberFormat("ar-EG-u-nu-latn").formatRange(1, 2), "1–2",
   "ar-EG explicit latn range");
eq(new Intl.NumberFormat("ar-EG-u-nu-arab", { numberingSystem: "latn" })
       .format(1234.5), "1,234.5", "ar-EG latn option");
eq(new Intl.NumberFormat("fa-u-nu-latn").format(1234.5), "1,234.5",
   "fa explicit latn extension");
eq(new Intl.NumberFormat("fa").format(1234.5), "۱٬۲۳۴٫۵", "fa default digits");
eq(new Intl.NumberFormat("en").format(1234.5), "1,234.5", "en default latn");
eq(new Intl.NumberFormat("ar-EG", { numberingSystem: "arab" }).format(1234.5),
   "١٬٢٣٤٫٥", "ar-EG explicit arab");

// ---------------------------------------------------------------------------
// useGrouping uses GetStringOrBooleanOption.
// ---------------------------------------------------------------------------

{
    const resolveGrouping = (value) => new Intl.NumberFormat("en", {
        useGrouping: value,
    }).resolvedOptions().useGrouping;
    eq(resolveGrouping("min2"), "min2", "useGrouping min2");
    eq(resolveGrouping("auto"), "auto", "useGrouping auto");
    eq(resolveGrouping("always"), "always", "useGrouping always");
    eq(resolveGrouping(true), "always", "useGrouping true");
    eq(resolveGrouping(false), false, "useGrouping false");
    eq(resolveGrouping(undefined), "auto", "useGrouping undefined");
    eq(resolveGrouping("true"), "auto", "useGrouping string true");
    eq(resolveGrouping("false"), "auto", "useGrouping string false");
    for (const value of [0, null, ""]) {
        eq(resolveGrouping(value), false, "useGrouping falsy " + String(value));
    }
    for (const value of [42, "MIN2", {}, "True", "TRUE", "FALSE", "False",
                         "Undefined", "undefined"]) {
        expectError("RangeError",
                    () => new Intl.NumberFormat("en", { useGrouping: value }),
                    "useGrouping invalid " + String(value));
    }
}

// ---------------------------------------------------------------------------
// Built-in function shapes and legacy constructor chaining.
// ---------------------------------------------------------------------------

{
    const formatDescriptor = Object.getOwnPropertyDescriptor(
        Intl.NumberFormat.prototype, "format",
    );
    eq(formatDescriptor.get.name, "get format", "format getter name");
    eq(Object.getOwnPropertyNames(formatDescriptor.get), ["length", "name"],
       "format getter own properties");
    assert(!formatDescriptor.get.hasOwnProperty("prototype"),
           "format getter has no prototype");

    const formatFunction = new Intl.NumberFormat("en").format;
    eq(formatFunction.name, "", "bound format name");
    eq(formatFunction.length, 1, "bound format length");
    eq(Object.getOwnPropertyNames(formatFunction), ["length", "name"],
       "bound format property order");
    assert(!formatFunction.hasOwnProperty("prototype"),
           "bound format has no prototype");
    expectError("TypeError", () => new formatFunction(1), "bound format is not a constructor");

    for (const name of ["resolvedOptions", "formatToParts", "formatRange",
                        "formatRangeToParts"]) {
        assert(!Intl.NumberFormat.prototype[name].hasOwnProperty("prototype"),
               name + " has no prototype");
        expectError("TypeError",
                    () => new Intl.NumberFormat.prototype[name](),
                    name + " is not a constructor");
    }
    assert(!Intl.NumberFormat.supportedLocalesOf.hasOwnProperty("prototype"),
           "NF supportedLocalesOf has no prototype");
    expectError("TypeError", () => new Intl.NumberFormat.supportedLocalesOf(),
                "supportedLocalesOf is not a constructor");

    const existing = new Intl.NumberFormat("en");
    const chained = Intl.NumberFormat.call(existing);
    assert(chained === existing, "legacy call returns existing instance");
    const symbols = Object.getOwnPropertySymbols(existing);
    const fallback = symbols.find((symbol) =>
        symbol.description === "IntlLegacyConstructedSymbol");
    assert(fallback !== undefined, "legacy fallback symbol present");
    assert(existing[fallback] instanceof Intl.NumberFormat,
           "fallback symbol holds a number format");
    eq(Object.getOwnPropertyDescriptor(existing, fallback), {
        value: existing[fallback], writable: false, enumerable: false,
        configurable: false,
    }, "fallback symbol descriptor");

    const prototypeObject = Object.create(Intl.NumberFormat.prototype);
    const chainedPrototype = Intl.NumberFormat.call(prototypeObject, "de");
    assert(chainedPrototype === prototypeObject,
           "legacy call returns prototype-derived object");
    const prototypeSymbol = Object.getOwnPropertySymbols(prototypeObject)[0];
    assert(prototypeObject[prototypeSymbol] instanceof Intl.NumberFormat,
           "prototype object fallback value");
    eq(prototypeObject.format(1.5), "1,5", "chained format");

    const plain = {};
    const chainedPlain = Intl.NumberFormat.call(plain, "de");
    assert(chainedPlain !== plain, "plain object is not chained");
    assert(chainedPlain instanceof Intl.NumberFormat, "plain call returns format");
    eq(chainedPlain.format(1.5), "1,5", "plain call locale");

    const proxyTarget = Object.create(Intl.NumberFormat.prototype);
    Intl.NumberFormat.call(proxyTarget, "en");
    let observed = null;
    const proxy = new Proxy(proxyTarget, {
        get(target, property) {
            observed = property;
            return target[property];
        },
    });
    Intl.NumberFormat.prototype.resolvedOptions.call(proxy);
    assert(typeof observed === "symbol", "unwrap reads a symbol");
    eq(observed.description, "IntlLegacyConstructedSymbol",
       "unwrap reads the fallback symbol");

    expectError("TypeError",
                () => Intl.NumberFormat.prototype.resolvedOptions.call(Object.create(Intl.NumberFormat.prototype)),
                "prototype object without fallback");
    expectError("TypeError",
                () => Intl.NumberFormat.call(prototypeObject, "en"),
                "second chain attempt cannot redefine fallback");
}

expectError("TypeError", () => new Intl.NumberFormat("en", {
    roundingMode: Symbol("halfExpand"),
}), "roundingMode Symbol");
{
    const broken = { toString() { throw new SyntaxError("boom"); } };
    let caught;
    try {
        new Intl.NumberFormat("en", { roundingMode: broken });
    } catch (error) {
        caught = error;
    }
    assert(caught instanceof SyntaxError, "roundingMode broken toString propagates");
}
expectError("TypeError", () => new Intl.NumberFormat("en", {
    minimumFractionDigits: 1n,
}), "BigInt fraction digits");
expectError("TypeError", () => new Intl.PluralRules("en", {
    maximumSignificantDigits: 2n,
}), "BigInt significant digits");
expectError("TypeError", () => new Intl.NumberFormat("en").formatRange(undefined, 1),
            "formatRange undefined start");
expectError("TypeError", () => new Intl.NumberFormat("en").formatRange(1, undefined),
            "formatRange undefined end");
expectError("TypeError", () => new Intl.NumberFormat("en").formatRangeToParts(undefined, 1),
            "formatRangeToParts undefined start");
expectError("TypeError", () => new Intl.NumberFormat("en").formatRangeToParts(1, undefined),
            "formatRangeToParts undefined end");

// ---------------------------------------------------------------------------
// Intl.PluralRules (ECMA-402 2026: notation and ToIntlMathematicalValue).
// Node 24.22 still implements the older behaviour; Deno 2.9.8 matches the
// notation requirements, while both older runtimes coerce select() with
// ToNumber.  The decimal-string and BigInt cases below follow ECMA-402 2026.
// ---------------------------------------------------------------------------

const prEn = new Intl.PluralRules("en");
eq([0, 1, 1.5, 2, 1000, -1].map((value) => prEn.select(value)),
   ["other", "one", "other", "other", "other", "one"], "en cardinal categories");
eq(prEn.select("1"), "one", "plural string value");
eq(prEn.select(" 1 "), "one", "plural trimmed string value");
eq(prEn.select(1n), "one", "plural BigInt value");
eq(prEn.select(true), "one", "plural boolean value");
eq(prEn.select(NaN), "other", "plural NaN");
eq(prEn.select(Infinity), "other", "plural Infinity");

eq(new Intl.PluralRules("ar").select(0), "zero", "ar zero");
eq([1, 2, 5, 21, 1.5].map((value) => new Intl.PluralRules("ru").select(value)),
   ["one", "few", "many", "one", "other"], "ru categories");
eq([1, 2, 3, 1.5].map((value) => new Intl.PluralRules("sl").select(value)),
   ["one", "two", "few", "few"], "sl categories");
eq([1, 2, 3, 4, 11, 21, 22, 23].map((value) =>
    new Intl.PluralRules("en", { type: "ordinal" }).select(value)),
   ["one", "two", "few", "other", "other", "one", "two", "few"], "en ordinal");

eq(prEn.selectRange(1, 2), "other", "plural range 1..2");
eq(prEn.selectRange(1, 1), globalThis.testICU4X ? "one" : "other", "plural range 1..1");
eq(prEn.selectRange(1n, 2n), "other", "plural range BigInt");
eq(new Intl.PluralRules("sl").selectRange(1, 2), "two", "plural range sl");
expectError("RangeError", () => prEn.selectRange(NaN, 1), "plural range NaN start");
expectError("RangeError", () => prEn.selectRange(1, NaN), "plural range NaN end");
expectError("TypeError", () => prEn.selectRange(undefined, 1), "plural range undefined start");
expectError("TypeError", () => prEn.selectRange(1, undefined), "plural range undefined end");

eq(new Intl.PluralRules("en", { maximumFractionDigits: 0 }).select(1.4), "one", "plural rounding fraction");
eq(new Intl.PluralRules("en", { maximumSignificantDigits: 1 }).select(1.4), "one", "plural rounding significant");
eq(new Intl.PluralRules("en", { minimumFractionDigits: 2 }).select(1), "other", "plural visible fraction");

// Notation affects category selection.
eq(new Intl.PluralRules("fr", { notation: "compact" }).select(1.5e6), "many", "compact plural 1.5e6");
eq(new Intl.PluralRules("fr", { notation: "compact" }).select(1e6), "many", "compact plural 1e6");
eq(new Intl.PluralRules("fr", { notation: "compact" }).select(1e-6), "one", "compact plural 1e-6");
eq(new Intl.PluralRules("fr").select(1.5e6), "other", "standard plural 1.5e6");
eq(new Intl.PluralRules("fr", { notation: "scientific" }).select(1.5e6), "many", "scientific plural");
eq(new Intl.PluralRules("fr", { notation: "engineering" }).select(1.5e6), "many", "engineering plural");

// Constructor option read order (localeMatcher comes from ResolveLocale).
{
    const reads = [];
    const observed = (name, value) => ({
        get() {
            reads.push(name);
            return value;
        },
    });
    const options = {};
    Object.defineProperties(options, {
        localeMatcher: observed("localeMatcher", "best fit"),
        type: observed("type", "cardinal"),
        notation: observed("notation", "standard"),
        compactDisplay: observed("compactDisplay", "short"),
        minimumIntegerDigits: observed("minimumIntegerDigits", 1),
        minimumFractionDigits: observed("minimumFractionDigits", undefined),
        maximumFractionDigits: observed("maximumFractionDigits", undefined),
        minimumSignificantDigits: observed("minimumSignificantDigits", undefined),
        maximumSignificantDigits: observed("maximumSignificantDigits", undefined),
        roundingIncrement: observed("roundingIncrement", 1),
        roundingMode: observed("roundingMode", "halfExpand"),
        roundingPriority: observed("roundingPriority", "auto"),
        trailingZeroDisplay: observed("trailingZeroDisplay", "auto"),
    });
    new Intl.PluralRules("en", options);
    eq(reads.join(","),
       "localeMatcher,type,notation,compactDisplay,minimumIntegerDigits," +
       "minimumFractionDigits,maximumFractionDigits,minimumSignificantDigits," +
       "maximumSignificantDigits,roundingIncrement,roundingMode,roundingPriority," +
       "trailingZeroDisplay",
       "PluralRules option read order");
}

eq(prEn.resolvedOptions(), {
    locale: "en",
    type: "cardinal",
    notation: "standard",
    minimumIntegerDigits: 1,
    minimumFractionDigits: 0,
    maximumFractionDigits: 3,
    pluralCategories: ["one", "other"],
    roundingIncrement: 1,
    roundingMode: "halfExpand",
    roundingPriority: "auto",
    trailingZeroDisplay: "auto",
}, "plural resolvedOptions default");

eq(new Intl.PluralRules("en", { type: "ordinal" }).resolvedOptions(), {
    locale: "en",
    type: "ordinal",
    notation: "standard",
    minimumIntegerDigits: 1,
    minimumFractionDigits: 0,
    maximumFractionDigits: 3,
    pluralCategories: ["one", "two", "few", "other"],
    roundingIncrement: 1,
    roundingMode: "halfExpand",
    roundingPriority: "auto",
    trailingZeroDisplay: "auto",
}, "plural resolvedOptions ordinal");

eq(new Intl.PluralRules("en", {
    roundingPriority: "morePrecision",
    minimumFractionDigits: 2,
    maximumSignificantDigits: 3,
}).resolvedOptions(), {
    locale: "en",
    type: "cardinal",
    notation: "standard",
    minimumIntegerDigits: 1,
    minimumSignificantDigits: 1,
    maximumSignificantDigits: 3,
    pluralCategories: ["one", "other"],
    roundingIncrement: 1,
    roundingMode: "halfExpand",
    roundingPriority: "morePrecision",
    trailingZeroDisplay: "auto",
}, "plural resolvedOptions morePrecision");

eq(new Intl.PluralRules("en", { notation: "compact" }).resolvedOptions(), {
    locale: "en",
    type: "cardinal",
    notation: "compact",
    compactDisplay: "short",
    minimumIntegerDigits: 1,
    minimumSignificantDigits: 1,
    maximumSignificantDigits: 2,
    pluralCategories: ["one", "other"],
    roundingIncrement: 1,
    roundingMode: "halfExpand",
    roundingPriority: "morePrecision",
    trailingZeroDisplay: "auto",
}, "plural resolvedOptions compact");

eq(new Intl.PluralRules("en", { notation: "scientific" }).resolvedOptions(), {
    locale: "en",
    type: "cardinal",
    notation: "scientific",
    minimumIntegerDigits: 1,
    minimumFractionDigits: 0,
    maximumFractionDigits: 3,
    pluralCategories: ["one", "other"],
    roundingIncrement: 1,
    roundingMode: "halfExpand",
    roundingPriority: "auto",
    trailingZeroDisplay: "auto",
}, "plural resolvedOptions scientific");

assert(!("compactDisplay" in new Intl.PluralRules("en", { compactDisplay: "long" }).resolvedOptions()),
       "compactDisplay omitted without compact notation");
for (const notation of ["standard", "scientific", "engineering"]) {
    assert(!("compactDisplay" in new Intl.PluralRules("en", { notation }).resolvedOptions()),
           "compactDisplay omitted for " + notation);
}
eq(new Intl.PluralRules("en", { notation: "compact", compactDisplay: "long" })
       .resolvedOptions().compactDisplay, "long", "compactDisplay long");

expectError("RangeError", () => new Intl.PluralRules("en", { notation: "COMPACT" }), "invalid notation");
expectError("RangeError", () => new Intl.PluralRules("en", { notation: 123 }), "numeric notation");
expectError("RangeError", () => new Intl.PluralRules("en", { notation: null }), "null notation");
expectError("TypeError", () => new Intl.PluralRules("en", { notation: Symbol("x") }), "symbol notation");
expectError("RangeError", () => new Intl.PluralRules("en", { compactDisplay: "tiny" }), "invalid compactDisplay");

eq(new Intl.PluralRules("ar").resolvedOptions().pluralCategories,
   ["zero", "one", "two", "few", "many", "other"], "ar pluralCategories order");
eq(new Intl.PluralRules("ja").resolvedOptions().pluralCategories, ["other"], "ja pluralCategories");
eq(new Intl.PluralRules("en-u-nu-arab-ca-islamic").resolvedOptions().locale, "en", "plural locale drops extensions");
eq(new Intl.PluralRules("fr-CA").resolvedOptions().locale, "fr", "plural locale uses CLDR plural data");
eq(new Intl.PluralRules("pt-PT").resolvedOptions().locale, "pt-PT", "plural locale keeps pt-PT");

expectError("TypeError", () => new Intl.PluralRules.prototype.select(1), "select is not a constructor");
expectError("TypeError", () => new Intl.PluralRules.prototype.resolvedOptions(), "resolvedOptions is not a constructor");
assert(!Intl.PluralRules.prototype.select.hasOwnProperty("prototype"), "select has no prototype");
assert(!Intl.PluralRules.prototype.selectRange.hasOwnProperty("prototype"), "selectRange has no prototype");
assert(!Intl.PluralRules.prototype.resolvedOptions.hasOwnProperty("prototype"), "PR resolvedOptions has no prototype");
assert(!Intl.PluralRules.supportedLocalesOf.hasOwnProperty("prototype"), "PR supportedLocalesOf has no prototype");

// ---------------------------------------------------------------------------
// supportedLocalesOf.
// ---------------------------------------------------------------------------

const supported = Intl.NumberFormat.supportedLocalesOf(["en", "xx", "ar-EG"]);
assert(supported.indexOf("en") >= 0, "supported includes en");
assert(supported.indexOf("xx") < 0, "supported excludes unknown");
assert(supported.indexOf("ar-EG") >= 0, "supported includes ar-EG");
const pluralSupported = Intl.PluralRules.supportedLocalesOf(["en", "xx", "ar-EG"]);
assert(pluralSupported.indexOf("en") >= 0, "plural supported includes en");
assert(pluralSupported.indexOf("xx") < 0, "plural supported excludes unknown");

// Property order of resolvedOptions follows ECMA-402 Table output order.
eq(Object.keys(en.resolvedOptions()).join(","),
   "locale,numberingSystem,style,minimumIntegerDigits,minimumFractionDigits,maximumFractionDigits,useGrouping,notation,signDisplay,roundingIncrement,roundingMode,roundingPriority,trailingZeroDisplay",
   "resolvedOptions key order");

// ---------------------------------------------------------------------------
// Hostile Object.prototype setters and Array.prototype methods must not be
// observable while constructing or inspecting Intl formatters.
// ---------------------------------------------------------------------------

{
    const taint = (object, property) => {
        Object.defineProperty(object, property, {
            set() {
                throw new Error(
                    "Client code can adversely affect behavior: setter for " +
                        property,
                );
            },
            enumerable: false,
            configurable: true,
        });
    };
    for (const name of ["locale", "extension", "extensionIndex",
                        "dataLocale", "nu", "ca", "co"]) {
        taint(Object.prototype, name);
    }
    const locale = new Intl.NumberFormat(undefined, {
        localeMatcher: "lookup",
    }).resolvedOptions().locale;
    assert(typeof locale === "string" && locale.length > 0,
           "resolvedOptions survives Object.prototype setters");

    const taintMethod = (property) => {
        Object.defineProperty(Array.prototype, property, {
            value() {
                throw new Error(
                    "Client code can adversely affect behavior: method " +
                        property,
                );
            },
            writable: true,
            enumerable: false,
            configurable: true,
        });
    };
    taintMethod("indexOf");
    taintMethod("join");
    taintMethod("push");
    taintMethod("slice");
    taintMethod("sort");
    taint(Array.prototype, "0");

    const defaultLocale = new Intl.NumberFormat().resolvedOptions().locale;
    const supported = Intl.NumberFormat.supportedLocalesOf([
        defaultLocale,
        defaultLocale,
    ]);
    assert(supported.length <= 1,
           "supportedLocalesOf deduplicates under Array.prototype taint");
    const parts = new Intl.NumberFormat("en").formatToParts(1234.5);
    assert(parts.length === 5 && parts[0].type === "integer",
           "formatToParts survives Array.prototype taint");
    const plural = new Intl.PluralRules("en", { notation: "compact" });
    assert(plural.resolvedOptions().pluralCategories.length > 0,
           "PluralRules resolvedOptions survives Array.prototype taint");
}
