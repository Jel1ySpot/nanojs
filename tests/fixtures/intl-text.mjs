// Intl.Collator and Intl.Segmenter with backend-specific collation and segmentation.


function fail(message) {
    throw new Error(message);
}

function assert(condition, message) {
    if (!condition) fail(message);
}

function show(value) {
    try {
        return JSON.stringify(value, (key, item) =>
            typeof item === "bigint" ? item.toString() : item);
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
        fail(label + ": expected " + name + ", got " + caught.name + ": " +
             caught.message);
    }
}

function descriptor(object, key) {
    const result = Object.getOwnPropertyDescriptor(object, key);
    assert(result !== undefined, "missing property " + String(key));
    return result;
}

// ---------------------------------------------------------------------------
// Object surface.
// ---------------------------------------------------------------------------

assert(typeof Intl === "object", "Intl global");
assert(typeof Intl.Collator === "function", "Intl.Collator constructor");
assert(typeof Intl.Segmenter === "function", "Intl.Segmenter constructor");
assert(Intl.Collator.length === 0, "Collator.length");
assert(Intl.Segmenter.length === 0, "Segmenter.length");
assert(Intl.Collator.name === "Collator", "Collator.name");
assert(Intl.Segmenter.name === "Segmenter", "Segmenter.name");
assert(Intl.Collator.supportedLocalesOf.length === 1,
       "Collator.supportedLocalesOf.length");
assert(Intl.Segmenter.supportedLocalesOf.length === 1,
       "Segmenter.supportedLocalesOf.length");
eq(Object.getPrototypeOf(Intl.Collator.prototype), Object.prototype,
   "Collator prototype chain");
eq(Object.getPrototypeOf(Intl.Segmenter.prototype), Object.prototype,
   "Segmenter prototype chain");
eq(Intl.Collator.prototype[Symbol.toStringTag], "Intl.Collator",
   "Collator toStringTag");
eq(Intl.Segmenter.prototype[Symbol.toStringTag], "Intl.Segmenter",
   "Segmenter toStringTag");

const collatorPrototypeKeys =
    Object.getOwnPropertyNames(Intl.Collator.prototype).sort();
eq(collatorPrototypeKeys, ["compare", "constructor", "resolvedOptions"],
   "Collator prototype properties");
const segmenterPrototypeKeys =
    Object.getOwnPropertyNames(Intl.Segmenter.prototype).sort();
eq(segmenterPrototypeKeys,
   ["constructor", "resolvedOptions", "segment"],
   "Segmenter prototype properties");
assert(Intl.Segmenter.prototype.segment.length === 1, "segment.length");
assert(Intl.Segmenter.prototype.resolvedOptions.length === 0,
       "Segmenter resolvedOptions.length");
assert(Intl.Collator.prototype.resolvedOptions.length === 0,
       "Collator resolvedOptions.length");

const compareDescriptor =
    descriptor(Intl.Collator.prototype, "compare");
assert(compareDescriptor.get !== undefined &&
       compareDescriptor.set === undefined, "compare accessor");
assert(compareDescriptor.enumerable === false,
       "compare enumerable");
assert(compareDescriptor.configurable === true,
       "compare configurable");
assert(compareDescriptor.get.name === "get compare",
       "compare getter name");
assert(compareDescriptor.get.length === 0, "compare getter length");

assert(Intl.Collator("en") instanceof Intl.Collator,
       "legacy Collator call");
expectError("TypeError", () => Intl.Segmenter("en"),
            "Segmenter without new");
expectError("TypeError", () => new Intl.Collator(null),
            "Collator null locales");
expectError("TypeError", () => new Intl.Collator("en", null),
            "Collator null options");
expectError("TypeError", () => new Intl.Segmenter(null),
            "Segmenter null locales");
expectError("TypeError", () => new Intl.Segmenter("en", null),
            "Segmenter null options");
expectError("TypeError", () => Intl.Collator.prototype.compare,
            "compare getter on prototype");
expectError("TypeError", () => Intl.Collator.prototype.resolvedOptions.call({}),
            "Collator resolvedOptions brand");
expectError("TypeError", () => Intl.Segmenter.prototype.resolvedOptions.call({}),
            "Segmenter resolvedOptions brand");
expectError("TypeError", () => Intl.Segmenter.prototype.segment.call({}, "a"),
            "segment brand");

// ---------------------------------------------------------------------------
// Collator resolvedOptions and option processing.
// ---------------------------------------------------------------------------

const enCollator = new Intl.Collator("en");
eq(Object.prototype.toString.call(enCollator), "[object Intl.Collator]",
   "Collator toString");
eq(Object.keys(enCollator), [], "Collator own keys");
eq(enCollator.resolvedOptions(), {
    locale: "en",
    usage: "sort",
    sensitivity: "variant",
    ignorePunctuation: false,
    collation: "default",
    numeric: false,
    caseFirst: "false"
}, "en resolvedOptions");
eq(Object.keys(enCollator.resolvedOptions()).join(","),
   "locale,usage,sensitivity,ignorePunctuation,collation,numeric,caseFirst",
   "Collator resolvedOptions order");

eq(new Intl.Collator("da").resolvedOptions().caseFirst, "upper",
   "da default caseFirst");
eq(new Intl.Collator("th").resolvedOptions().ignorePunctuation, true,
   "th default ignorePunctuation");
eq(new Intl.Collator("en", { usage: "search" }).resolvedOptions().usage,
   "search", "usage search");
eq(new Intl.Collator("en", { sensitivity: "base" }).resolvedOptions().sensitivity,
   "base", "sensitivity");

eq(new Intl.Collator("de-u-co-phonebk").resolvedOptions(), {
    locale: "de-u-co-phonebk",
    usage: "sort",
    sensitivity: "variant",
    ignorePunctuation: false,
    collation: "phonebk",
    numeric: false,
    caseFirst: "false"
}, "phonebk extension");
eq(new Intl.Collator("en-u-co-phonebk").resolvedOptions(), {
    locale: "en",
    usage: "sort",
    sensitivity: "variant",
    ignorePunctuation: false,
    collation: "default",
    numeric: false,
    caseFirst: "false"
}, "unsupported phonebk extension is dropped");
eq(new Intl.Collator("zh-u-co-pinyin").resolvedOptions(), {
    locale: "zh-u-co-pinyin",
    usage: "sort",
    sensitivity: "variant",
    ignorePunctuation: false,
    collation: "default",
    numeric: false,
    caseFirst: "false"
}, "pinyin extension keeps locale but ICU defaults");
eq(new Intl.Collator("zh-u-co-stroke").resolvedOptions().collation,
   "stroke", "stroke extension");
eq(new Intl.Collator("sv-u-co-trad").resolvedOptions().collation,
   "trad", "trad extension");
eq(new Intl.Collator("en-u-kn-true").resolvedOptions(), {
    locale: "en-u-kn",
    usage: "sort",
    sensitivity: "variant",
    ignorePunctuation: false,
    collation: "default",
    numeric: true,
    caseFirst: "false"
}, "kn extension");
eq(new Intl.Collator("en-u-kf-upper").resolvedOptions(), {
    locale: "en-u-kf-upper",
    usage: "sort",
    sensitivity: "variant",
    ignorePunctuation: false,
    collation: "default",
    numeric: false,
    caseFirst: "upper"
}, "kf extension");
eq(new Intl.Collator("en-u-nu-arab").resolvedOptions().locale, "en",
   "unrelated extension is dropped");
eq(new Intl.Collator("de-x-u-co-phonebk").resolvedOptions(), {
    locale: "de",
    usage: "sort",
    sensitivity: "variant",
    ignorePunctuation: false,
    collation: "default",
    numeric: false,
    caseFirst: "false"
}, "Unicode sequence in a private-use tag is ignored");
eq(new Intl.Collator("de-a-value-u-co-phonebk").resolvedOptions().collation,
   "default", "Unicode sequence in another extension is ignored");

eq(new Intl.Collator("de", { collation: "phonebk" }).resolvedOptions().locale,
   "de", "explicit collation does not add a locale keyword");
eq(new Intl.Collator("en", { collation: "emoji" }).resolvedOptions(), {
    locale: "en",
    usage: "sort",
    sensitivity: "variant",
    ignorePunctuation: false,
    collation: "emoji",
    numeric: false,
    caseFirst: "false"
}, "explicit emoji");
eq(new Intl.Collator("de-u-co-phonebk", { collation: "pinyin" })
       .resolvedOptions(), {
    locale: "de-u-co-phonebk",
    usage: "sort",
    sensitivity: "variant",
    ignorePunctuation: false,
    collation: "phonebk",
    numeric: false,
    caseFirst: "false"
}, "unsupported explicit collation falls back to the extension");
eq(new Intl.Collator("de-u-co-phonebk", { collation: "eor" })
       .resolvedOptions().locale,
   "de", "supported different explicit collation drops the extension keyword");
eq(new Intl.Collator("de-u-co-phonebk", { collation: "eor" })
       .resolvedOptions().collation,
   "eor", "supported different explicit collation is used");
eq(new Intl.Collator("en-u-co-phonebk", { collation: "pinyin" })
       .resolvedOptions().collation,
   "default", "unsupported extension and option use the default collation");
eq(new Intl.Collator("en-u-kn-false", { numeric: true })
       .resolvedOptions().locale,
   "en", "overridden kn extension is dropped from the locale");
eq(new Intl.Collator("en-u-kn-true", { numeric: true })
       .resolvedOptions().locale,
   "en-u-kn", "equal kn option keeps the canonical extension");
eq(new Intl.Collator("en-u-kf-lower", { caseFirst: "upper" })
       .resolvedOptions().locale,
   "en", "overridden kf extension is dropped from the locale");
eq(new Intl.Collator("en-u-kf-lower", { caseFirst: "lower" })
       .resolvedOptions(), {
    locale: "en-u-kf-lower",
    usage: "sort",
    sensitivity: "variant",
    ignorePunctuation: false,
    collation: "default",
    numeric: false,
    caseFirst: "lower"
}, "equal kf option keeps the extension");
eq(new Intl.Collator("de-u-kn-true", { collation: "emoji" })
       .resolvedOptions().locale,
   "de-u-kn", "explicit collation does not add co next to kn");
eq(new Intl.Collator("ja-u-co-stroke", { usage: "search" })
       .resolvedOptions(), {
    locale: "ja",
    usage: "search",
    sensitivity: "variant",
    ignorePunctuation: false,
    collation: "default",
    numeric: false,
    caseFirst: "false"
}, "search usage overrides collation extension");
eq(new Intl.Collator("th", { ignorePunctuation: false })
       .resolvedOptions().ignorePunctuation,
   false, "explicit ignorePunctuation false");
eq(new Intl.Collator("th", { ignorePunctuation: true })
       .resolvedOptions().ignorePunctuation,
   true, "explicit ignorePunctuation true");

expectError("RangeError", () => new Intl.Collator("en", { usage: "bad" }),
            "invalid usage");
expectError("RangeError",
            () => new Intl.Collator("en", { sensitivity: "bad" }),
            "invalid sensitivity");
expectError("RangeError",
            () => new Intl.Collator("en", { caseFirst: "bad" }),
            "invalid caseFirst");
expectError("RangeError",
            () => new Intl.Collator("en", { localeMatcher: "bad" }),
            "invalid localeMatcher");
expectError("RangeError",
            () => new Intl.Collator("en", { collation: "" }),
            "empty collation");
expectError("RangeError",
            () => new Intl.Collator("en", { collation: "ph" }),
            "short collation");
expectError("RangeError",
            () => new Intl.Collator("en", { collation: "phonebook" }),
            "long collation");
expectError("RangeError",
            () => new Intl.Collator("en", { collation: "phone-bk" }),
            "hyphenated collation");
expectError("RangeError",
            () => new Intl.Collator("en", { collation: "emoji " }),
            "space collation");
eq(new Intl.Collator("en", { collation: "foo" }).resolvedOptions().collation,
   "default", "unknown well-formed collation falls back");

// Option access order follows the constructor specification.
{
    const order = [];
    const options = {};
    for (const key of ["usage", "localeMatcher", "collation", "numeric",
                       "caseFirst", "sensitivity", "ignorePunctuation"]) {
        Object.defineProperty(options, key, {
            get() { order.push(key); return undefined; }
        });
    }
    new Intl.Collator("en", options);
    eq(order.join(","),
       "usage,localeMatcher,collation,numeric,caseFirst,sensitivity," +
       "ignorePunctuation", "Collator option access order");
}

assert(Intl.Collator.supportedLocalesOf(["en", "xx"]).indexOf("en") >= 0,
       "Collator supported includes en");
assert(Intl.Collator.supportedLocalesOf(["en", "xx"]).indexOf("xx") < 0,
       "Collator supported excludes xx");
expectError("RangeError",
            () => Intl.Collator.supportedLocalesOf(["bad!"]),
            "supportedLocalesOf invalid locale");

// ---------------------------------------------------------------------------
// Collator.compare.
// ---------------------------------------------------------------------------

const collator = new Intl.Collator("en");
assert(collator.compare === collator.compare, "compare getter caches");
assert(collator.compare.length === 2, "compare length");
assert(collator.compare.name === "", "compare name");
const compareLength = descriptor(collator.compare, "length");
assert(compareLength.writable === false && compareLength.enumerable === false &&
       compareLength.configurable === true, "compare length descriptor");
expectError("TypeError", () => new collator.compare(), "compare is not a constructor");
expectError("TypeError", () => collator.compare(Symbol("x"), "a"),
            "compare Symbol");
eq(collator.compare.call({}, "a", "b"), -1, "compare ignores this");
eq(collator.compare("a", "b"), -1, "compare less");
eq(collator.compare("b", "a"), 1, "compare greater");
eq(collator.compare("a", "a"), 0, "compare equal");
eq(collator.compare("", "a"), -1, "compare empty");
eq(collator.compare(null, { toString() { return "b"; } }), 1,
   "compare coerces operands");

eq(new Intl.Collator("en", { sensitivity: "base" }).compare("a", "A"), 0,
   "sensitivity base ignores case");
eq(new Intl.Collator("en", { sensitivity: "base" }).compare("a", "á"), 0,
   "sensitivity base ignores accents");
eq(new Intl.Collator("en", { sensitivity: "accent" }).compare("a", "A"), 0,
   "sensitivity accent ignores case");
eq(new Intl.Collator("en", { sensitivity: "accent" }).compare("a", "á"), -1,
   "sensitivity accent distinguishes accents");
eq(new Intl.Collator("en", { sensitivity: "case" }).compare("a", "A"), -1,
   "sensitivity case distinguishes case");
eq(new Intl.Collator("en", { sensitivity: "case" }).compare("a", "á"), 0,
   "sensitivity case ignores accents");
eq(new Intl.Collator("en", { caseFirst: "upper" }).compare("a", "A"), 1,
   "caseFirst upper");
eq(new Intl.Collator("en", { caseFirst: "lower" }).compare("a", "A"), -1,
   "caseFirst lower");
eq(new Intl.Collator("en", { numeric: true }).compare("2", "10"), -1,
   "numeric");
eq(new Intl.Collator("en").compare("2", "10"), 1, "non-numeric");
eq(new Intl.Collator("en", { ignorePunctuation: true }).compare("a-b", "ab"),
   0, "ignorePunctuation");
eq(new Intl.Collator("en").compare("a-b", "ab"), -1,
   "punctuation is significant by default");
eq(new Intl.Collator("de", { collation: "phonebk" }).compare("ä", "ae"), 1,
   "phonebook collation differs from standard");
eq(new Intl.Collator("de").compare("ä", "ae"), -1,
   "standard German collation");
eq(new Intl.Collator("ja", { usage: "search" }).compare("あ", "ア"), globalThis.testICU4X ? 0 : -1,
   "search usage hiragana/katakana");
eq(new Intl.Collator("ja").compare("あ", "ア"), 0,
   "sort usage hiragana/katakana");
eq(new Intl.Collator("ja", { usage: "search" }).compare("漢", "字"), globalThis.testICU4X ? -1 : 1,
   "search usage kanji order");

// ---------------------------------------------------------------------------
// Segmenter surface and resolved options.
// ---------------------------------------------------------------------------

const segmenter = new Intl.Segmenter("en");
assert(segmenter instanceof Intl.Segmenter, "Segmenter instanceof");
eq(Object.prototype.toString.call(segmenter), "[object Intl.Segmenter]",
   "Segmenter toString");
eq(Object.keys(segmenter), [], "Segmenter own keys");
eq(segmenter.resolvedOptions(), { locale: "en", granularity: "grapheme" },
   "Segmenter resolvedOptions");
eq(new Intl.Segmenter("en", { granularity: "word" }).resolvedOptions(),
   { locale: "en", granularity: "word" }, "word granularity");
eq(new Intl.Segmenter("en", { granularity: "sentence" }).resolvedOptions(),
   { locale: "en", granularity: "sentence" }, "sentence granularity");
eq(new Intl.Segmenter("en-u-nu-arab").resolvedOptions().locale, "en",
   "Segmenter locale drops extensions");
expectError("RangeError",
            () => new Intl.Segmenter("en", { granularity: "bad" }),
            "invalid granularity");
expectError("RangeError",
            () => new Intl.Segmenter("en", { granularity: null }),
            "null granularity");
expectError("RangeError",
            () => new Intl.Segmenter("en", { localeMatcher: "bad" }),
            "Segmenter invalid localeMatcher");
assert(Intl.Segmenter.supportedLocalesOf(["en", "xx"]).indexOf("en") >= 0,
       "Segmenter supported includes en");
assert(Intl.Segmenter.supportedLocalesOf(["en", "xx"]).indexOf("xx") < 0,
       "Segmenter supported excludes xx");

// Segmenter option access order is localeMatcher then granularity.
{
    const order = [];
    const options = {};
    for (const key of ["localeMatcher", "granularity"]) {
        Object.defineProperty(options, key, {
            get() {
                order.push(key);
                return key === "granularity" ? "word" : undefined;
            }
        });
    }
    new Intl.Segmenter("en", options);
    eq(order.join(","), "localeMatcher,granularity",
       "Segmenter option access order");
}

// ---------------------------------------------------------------------------
// Grapheme, word, and sentence segmentation.
// ---------------------------------------------------------------------------

function segments(locale, granularity, input) {
    return [...new Intl.Segmenter(locale, { granularity }).segment(input)];
}

function plainSegments(locale, granularity, input) {
    return segments(locale, granularity, input).map(item => ({
        segment: item.segment,
        index: item.index,
        isWordLike: item.isWordLike
    }));
}

eq(segments("en", "grapheme", "👨‍👩‍👧‍👦"), [
    {
        segment: "👨‍👩‍👧‍👦",
        index: 0,
        input: "👨‍👩‍👧‍👦"
    }
], "family emoji grapheme");
eq(plainSegments("en", "grapheme", "🇯🇵🇺🇸"), [
    { segment: "🇯🇵", index: 0, isWordLike: undefined },
    { segment: "🇺🇸", index: 4, isWordLike: undefined }
], "regional indicator graphemes");
eq(plainSegments("en", "grapheme", "e\u0301"), [
    { segment: "e\u0301", index: 0, isWordLike: undefined }
], "combining mark grapheme");
eq(plainSegments("en", "grapheme", "क्षि"), [
    { segment: "क्षि", index: 0, isWordLike: undefined }
], "Indic grapheme cluster");
eq(plainSegments("en", "grapheme", "a\uD800b"), [
    { segment: "a", index: 0, isWordLike: undefined },
    { segment: "\uD800", index: 1, isWordLike: undefined },
    { segment: "b", index: 2, isWordLike: undefined }
], "lone surrogate preserved by grapheme segmentation");

const wordInput = "Hello, world! 👨‍👩‍👧‍👦 a1 ไทย 漢字。";
eq(plainSegments("en", "word", wordInput), [
    { segment: "Hello", index: 0, isWordLike: true },
    { segment: ",", index: 5, isWordLike: false },
    { segment: " ", index: 6, isWordLike: false },
    { segment: "world", index: 7, isWordLike: true },
    { segment: "!", index: 12, isWordLike: false },
    { segment: " ", index: 13, isWordLike: false },
    { segment: "👨‍👩‍👧‍👦", index: 14, isWordLike: false },
    { segment: " ", index: 25, isWordLike: false },
    { segment: "a1", index: 26, isWordLike: true },
    { segment: " ", index: 28, isWordLike: false },
    { segment: "ไทย", index: 29, isWordLike: true },
    { segment: " ", index: 32, isWordLike: false },
    { segment: "漢字", index: 33, isWordLike: true },
    { segment: "。", index: 35, isWordLike: false }
], "word segmentation and isWordLike");
eq(plainSegments("en", "word", "สวัสดีครับ"), globalThis.testICU4X ? [
    { segment: "สวัส", index: 0, isWordLike: true },
    { segment: "ดี", index: 4, isWordLike: true },
    { segment: "ครับ", index: 6, isWordLike: true }
] : [
    { segment: "สวัสดี", index: 0, isWordLike: true },
    { segment: "ครับ", index: 6, isWordLike: true }
], "Thai word segmentation");
eq(plainSegments("en", "word", "漢字。"), [
    { segment: "漢字", index: 0, isWordLike: true },
    { segment: "。", index: 2, isWordLike: false }
], "CJK word segmentation");

const sentenceInput = "Hello, world! 👨‍👩‍👧‍👦 a1 ไทย 漢字。 Can't stop. ";
eq(plainSegments("en", "sentence", sentenceInput), [
    { segment: "Hello, world! ", index: 0, isWordLike: undefined },
    { segment: "👨‍👩‍👧‍👦 a1 ไทย 漢字。 ", index: 14,
      isWordLike: undefined },
    { segment: "Can't stop. ", index: 37, isWordLike: undefined }
], "sentence segmentation");

// Word Segment Data objects carry isWordLike; grapheme/sentence objects do not.
const wordObject = segments("en", "word", "a!")[0];
eq(Object.keys(wordObject), ["segment", "index", "input", "isWordLike"],
   "word Segment own keys");
const graphemeObject = segments("en", "grapheme", "a")[0];
eq(Object.keys(graphemeObject), ["segment", "index", "input"],
   "grapheme Segment own keys");
assert(!("isWordLike" in graphemeObject), "grapheme lacks isWordLike");
eq(Object.getPrototypeOf(wordObject), Object.prototype,
   "Segment Data has Object.prototype");
const isWordLikeProperty = descriptor(wordObject, "isWordLike");
assert(isWordLikeProperty.writable === true &&
       isWordLikeProperty.enumerable === true &&
       isWordLikeProperty.configurable === true,
       "isWordLike data property");

// ---------------------------------------------------------------------------
// Segments and Segment Iterator surfaces.
// ---------------------------------------------------------------------------

const wordSegments = new Intl.Segmenter("en", { granularity: "word" })
    .segment("Hi 👨‍👩‍👧‍👦!abc");
assert(Intl.Segmenter.prototype.segment.call(
    new Intl.Segmenter("en"), "x") !== undefined, "segment callable");
eq(Object.keys(wordSegments), [], "Segments own keys");
const segmentsPrototype = Object.getPrototypeOf(wordSegments);
eq(Object.getPrototypeOf(segmentsPrototype), Object.prototype,
   "Segments prototype chain");
eq(Reflect.ownKeys(segmentsPrototype).map(String),
   ["containing", "Symbol(Symbol.iterator)"],
   "Segments prototype properties");
eq(segmentsPrototype[Symbol.toStringTag], undefined,
   "Segments has no toStringTag");
assert(segmentsPrototype.containing.length === 1, "containing.length");
assert(segmentsPrototype[Symbol.iterator].length === 0,
       "[Symbol.iterator].length");
eq(segmentsPrototype[Symbol.iterator].name, "[Symbol.iterator]",
   "[Symbol.iterator].name");
const containingDescriptor = descriptor(segmentsPrototype, "containing");
assert(containingDescriptor.enumerable === false &&
       containingDescriptor.configurable === true &&
       containingDescriptor.writable === true,
       "containing descriptor");
const iteratorFunctionDescriptor =
    descriptor(segmentsPrototype, Symbol.iterator);
assert(iteratorFunctionDescriptor.enumerable === false &&
       iteratorFunctionDescriptor.configurable === true &&
       iteratorFunctionDescriptor.writable === true,
       "[Symbol.iterator] descriptor");

const iterator = wordSegments[Symbol.iterator]();
assert(iterator !== wordSegments, "Segment Iterator is not Segments");
assert(iterator[Symbol.iterator]() === iterator, "iterator is iterable");
eq(Object.keys(iterator), [], "Segment Iterator own keys");
eq(Object.getPrototypeOf(iterator)[Symbol.toStringTag],
   "Segmenter String Iterator", "Segment Iterator toStringTag");
eq(Reflect.ownKeys(Object.getPrototypeOf(iterator)).map(String),
   ["next", "Symbol(Symbol.toStringTag)"],
   "Segment Iterator prototype properties");
assert(Object.getPrototypeOf(iterator).next.length === 0, "next.length");
const iteratorTagDescriptor =
    descriptor(Object.getPrototypeOf(iterator), Symbol.toStringTag);
assert(iteratorTagDescriptor.writable === false &&
       iteratorTagDescriptor.enumerable === false &&
       iteratorTagDescriptor.configurable === true,
       "Segment Iterator toStringTag descriptor");

const firstResult = iterator.next();
eq(Object.keys(firstResult), ["value", "done"], "iterator result keys");
eq(firstResult.value.segment, "Hi", "iterator first segment");
let lastResult;
while (!(lastResult = iterator.next()).done) {}
eq(Object.keys(lastResult), ["value", "done"],
   "iterator exhausted result keys");
assert(lastResult.value === undefined && lastResult.done === true,
       "iterator exhaustion");
expectError("TypeError", () => {
    Object.getPrototypeOf(wordSegments).containing.call({}, 0);
}, "containing brand");
expectError("TypeError", () => {
    Object.getPrototypeOf(iterator).next.call({});
}, "next brand");

// Two iterators over one Segments object are independent.
const iteratorA = wordSegments[Symbol.iterator]();
const iteratorB = wordSegments[Symbol.iterator]();
iteratorA.next();
eq(iteratorB.next().value.segment, "Hi", "independent iterators");

// ---------------------------------------------------------------------------
// Segments.prototype.containing.
// ---------------------------------------------------------------------------

const containingText = "Hi 👨‍👩‍👧‍👦!abc";
const containingSegments =
    new Intl.Segmenter("en", { granularity: "word" })
        .segment(containingText);
eq(containingText.length, 18, "containing text UTF-16 length");
eq(containingSegments.containing(0),
   { segment: "Hi", index: 0, input: containingText, isWordLike: true },
   "containing 0");
eq(containingSegments.containing(1).segment, "Hi", "containing 1");
eq(containingSegments.containing(2),
   { segment: " ", index: 2, input: containingText, isWordLike: false },
   "containing boundary belongs to following segment");
eq(containingSegments.containing(3).segment, "👨‍👩‍👧‍👦",
   "containing inside family emoji");
eq(containingSegments.containing(10).segment, "👨‍👩‍👧‍👦",
   "containing later inside family emoji");
eq(containingSegments.containing(14).segment, "!", "containing punctuation");
eq(containingSegments.containing(17),
   { segment: "abc", index: 15, input: containingText, isWordLike: true },
   "containing last index");
assert(containingSegments.containing(18) === undefined,
       "containing at length");
assert(containingSegments.containing(19) === undefined,
       "containing past length");
assert(containingSegments.containing(-1) === undefined,
       "containing negative");
assert(containingSegments.containing(-0.5).segment === "Hi",
       "containing negative fraction truncates to zero");
eq(containingSegments.containing(1.5).segment, "Hi",
   "containing fractional truncates");
eq(containingSegments.containing(undefined).segment, "Hi",
   "containing undefined");
eq(containingSegments.containing(null).segment, "Hi",
   "containing null");
eq(containingSegments.containing(NaN).segment, "Hi", "containing NaN");
eq(containingSegments.containing("2").segment, " ", "containing string");
assert(containingSegments.containing(Infinity) === undefined,
       "containing Infinity");
assert(containingSegments.containing(-Infinity) === undefined,
       "containing -Infinity");
expectError("TypeError", () => containingSegments.containing(Symbol("x")),
            "containing Symbol");
expectError("TypeError", () => containingSegments.containing(1n),
            "containing BigInt");

// The segment array is sliced from the original input, preserving surrogates.
const surrogateInput = "a\uD800b";
const surrogateSegments =
    new Intl.Segmenter("en").segment(surrogateInput);
const surrogateArray = [...surrogateSegments];
eq(surrogateArray.map(item => item.segment), ["a", "\uD800", "b"],
   "segment slices preserve lone surrogate");
assert(surrogateArray[1].segment.charCodeAt(0) === 0xD800,
       "lone surrogate code unit preserved");
eq(surrogateArray[1].input, surrogateInput, "segment input identity");

// Empty input never yields a Segment.
for (const granularity of ["grapheme", "word", "sentence"]) {
    const empty = new Intl.Segmenter("en", { granularity }).segment("");
    eq([...empty], [], granularity + " empty input");
    assert(empty.containing(0) === undefined,
           granularity + " empty containing");
}

// Input coercion.
eq([...new Intl.Segmenter("en").segment(null)]
       .map(item => item.segment),
   ["n", "u", "l", "l"], "segment null coerces");
eq([...new Intl.Segmenter("en").segment(123)]
       .map(item => item.segment),
   ["1", "2", "3"], "segment number coerces");
expectError("TypeError", () => new Intl.Segmenter("en").segment(Symbol("x")),
            "segment input Symbol");

// ---------------------------------------------------------------------------
// supportedLocalesOf and locale negotiation.
// ---------------------------------------------------------------------------

assert(Intl.Collator.supportedLocalesOf(["en", "xx"]).length > 0,
       "Collator supported locale list");
eq(Intl.Collator.supportedLocalesOf([]), [], "empty supported list");
eq(Intl.Segmenter.supportedLocalesOf([]), [], "empty Segmenter supported list");
assert(Intl.Collator.supportedLocalesOf(["en-US-u-nu-arab"]).length === 1,
       "supported extension locale");
