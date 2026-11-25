// Intl.ListFormat, Intl.RelativeTimeFormat and Intl.DisplayNames.
//
// Expected strings come from ECMA-402 2026 with CLDR 48 data (ICU 78), using
// Node 24 as the data oracle where the specification leaves the text
// implementation-defined.

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function assertEqual(actual, expected, message) {
  if (!Object.is(actual, expected)) {
    throw new Error(
      message + ": expected " + JSON.stringify(expected) +
      ", got " + JSON.stringify(actual));
  }
}

function assertThrows(expected, callback, message) {
  try {
    callback();
  } catch (error) {
    if (error instanceof expected) {
      return error;
    }
    throw new Error(message + ": wrong error " + error);
  }
  throw new Error(message + ": did not throw");
}

function assertParts(actual, expected, message) {
  assertEqual(actual.length, expected.length, message + ": length");
  for (let index = 0; index < expected.length; index++) {
    assertEqual(actual[index].type, expected[index].type,
                message + ": type[" + index + "]");
    assertEqual(actual[index].value, expected[index].value,
                message + ": value[" + index + "]");
    if ("unit" in expected[index]) {
      assertEqual(actual[index].unit, expected[index].unit,
                  message + ": unit[" + index + "]");
    } else {
      assert(!("unit" in actual[index]),
             message + ": unexpected unit[" + index + "]");
    }
    assertEqual(Object.getPrototypeOf(actual[index]), Object.prototype,
                message + ": part prototype");
  }
}

function checkFunction(name, fn, length, label) {
  assertEqual(fn.name, name, label + ": name");
  assertEqual(fn.length, length, label + ": length");
  const descriptor = Object.getOwnPropertyDescriptor(fn, "length");
  assertEqual(descriptor.writable, false, label + ": length writable");
  assertEqual(descriptor.enumerable, false, label + ": length enumerable");
  assertEqual(descriptor.configurable, true, label + ": length configurable");
}

// ---------------------------------------------------------------------------
// Constructor / prototype shapes.
// ---------------------------------------------------------------------------

const constructors = [
  ["ListFormat", Intl.ListFormat, 0, 3],
  ["RelativeTimeFormat", Intl.RelativeTimeFormat, 0, 3],
  ["DisplayNames", Intl.DisplayNames, 2, 2],
];
for (const [name, ctor, constructorLength, methodCount] of constructors) {
  const intlDescriptor = Object.getOwnPropertyDescriptor(Intl, name);
  assert(intlDescriptor !== undefined, name + ": Intl property");
  assertEqual(intlDescriptor.writable, true, name + ": writable");
  assertEqual(intlDescriptor.enumerable, false, name + ": enumerable");
  assertEqual(intlDescriptor.configurable, true, name + ": configurable");
  assertEqual(ctor.name, name, name + ": constructor name");
  assertEqual(ctor.length, constructorLength, name + ": constructor length");

  const prototypeDescriptor =
    Object.getOwnPropertyDescriptor(ctor, "prototype");
  assertEqual(prototypeDescriptor.writable, false, name + ": prototype writable");
  assertEqual(prototypeDescriptor.enumerable, false,
              name + ": prototype enumerable");
  assertEqual(prototypeDescriptor.configurable, false,
              name + ": prototype configurable");
  assertEqual(Object.getPrototypeOf(ctor.prototype), Object.prototype,
              name + ": prototype chain");
  assertEqual(ctor.prototype.constructor, ctor, name + ": constructor link");

  const supportedDescriptor =
    Object.getOwnPropertyDescriptor(ctor, "supportedLocalesOf");
  assertEqual(supportedDescriptor.writable, true, name + ": static writable");
  assertEqual(supportedDescriptor.enumerable, false,
              name + ": static enumerable");
  assertEqual(supportedDescriptor.configurable, true,
              name + ": static configurable");
  checkFunction("supportedLocalesOf", ctor.supportedLocalesOf, 1,
                name + ".supportedLocalesOf");

  const tagDescriptor =
    Object.getOwnPropertyDescriptor(ctor.prototype, Symbol.toStringTag);
  assertEqual(tagDescriptor.value, "Intl." + name, name + ": toStringTag");
  assertEqual(tagDescriptor.writable, false, name + ": tag writable");
  assertEqual(tagDescriptor.enumerable, false, name + ": tag enumerable");
  assertEqual(tagDescriptor.configurable, true, name + ": tag configurable");

  const methods = Object.getOwnPropertyNames(ctor.prototype);
  assertEqual(methods.length, methodCount + 1,
              name + ": prototype property count");
  assertThrows(TypeError, function () { ctor(); },
               name + " called without new");
}
assertEqual(Object.prototype.toString.call(new Intl.ListFormat()),
            "[object Intl.ListFormat]", "ListFormat toStringTag");
assertEqual(Object.prototype.toString.call(new Intl.RelativeTimeFormat()),
            "[object Intl.RelativeTimeFormat]", "RelativeTimeFormat toStringTag");
assertEqual(
  Object.prototype.toString.call(
    new Intl.DisplayNames("en", { type: "language" })),
  "[object Intl.DisplayNames]", "DisplayNames toStringTag");
assertThrows(TypeError, function () { Intl.ListFormat.prototype.format.call({}); },
             "ListFormat brand");
assertThrows(TypeError,
             function () { Intl.RelativeTimeFormat.prototype.format.call({}, 1, "day"); },
             "RelativeTimeFormat brand");
assertThrows(TypeError,
             function () { Intl.DisplayNames.prototype.of.call({}, "en"); },
             "DisplayNames brand");
assertThrows(TypeError,
             function () { Intl.ListFormat.prototype.resolvedOptions.call({}); },
             "ListFormat resolvedOptions brand");

checkFunction("format", Intl.ListFormat.prototype.format, 1, "ListFormat.format");
checkFunction("formatToParts", Intl.ListFormat.prototype.formatToParts, 1,
              "ListFormat.formatToParts");
checkFunction("resolvedOptions", Intl.ListFormat.prototype.resolvedOptions, 0,
              "ListFormat.resolvedOptions");
checkFunction("format", Intl.RelativeTimeFormat.prototype.format, 2,
              "RelativeTimeFormat.format");
checkFunction("formatToParts", Intl.RelativeTimeFormat.prototype.formatToParts,
              2, "RelativeTimeFormat.formatToParts");
checkFunction("resolvedOptions",
              Intl.RelativeTimeFormat.prototype.resolvedOptions, 0,
              "RelativeTimeFormat.resolvedOptions");
checkFunction("of", Intl.DisplayNames.prototype.of, 1, "DisplayNames.of");
checkFunction("resolvedOptions", Intl.DisplayNames.prototype.resolvedOptions, 0,
              "DisplayNames.resolvedOptions");

// Array.prototype methods and array index accessors can be replaced by user
// code after Intl is installed.  None of these paths may observe the
// replacements.
const arrayMethodNames = ["indexOf", "push", "join", "slice"];
const arrayMethodDescriptors = [];
for (const name of arrayMethodNames) {
  arrayMethodDescriptors.push(
    [name, Object.getOwnPropertyDescriptor(Array.prototype, name)]);
}
for (const name of arrayMethodNames) {
  Object.defineProperty(Array.prototype, name, {
    configurable: true,
    writable: true,
    value: function () { throw new Error("tainted Array.prototype." + name); }
  });
}
const arrayIndexDescriptor =
  Object.getOwnPropertyDescriptor(Array.prototype, "0");
Object.defineProperty(Array.prototype, "0", {
  configurable: true,
  set() { throw new Error("tainted Array.prototype[0]"); }
});
try {
  const taintedDisplayNames =
    new Intl.DisplayNames("en", { type: "language" });
  assertEqual(taintedDisplayNames.of("en-US"), "American English",
              "DisplayNames survives tainted Array.prototype");
  const taintedRelative =
    new Intl.RelativeTimeFormat("en-u-nu-arab", { numeric: "auto" });
  assertEqual(taintedRelative.resolvedOptions().numberingSystem, "arab",
              "RelativeTimeFormat extension parsing with tainted arrays");
  assertEqual(typeof taintedRelative.format(-1, "day"), "string",
              "RelativeTimeFormat format with tainted arrays");
  const taintedList = new Intl.ListFormat("en");
  assertEqual(taintedList.format(["a", "b", "c"]), "a, b, and c",
              "ListFormat survives tainted Array.prototype");
  assertEqual(taintedList.formatToParts(["a", "b"])[1].value, " and ",
              "ListFormat parts with tainted arrays");
} finally {
  if (arrayIndexDescriptor !== undefined) {
    Object.defineProperty(Array.prototype, "0", arrayIndexDescriptor);
  } else {
    delete Array.prototype[0];
  }
  for (const [name, descriptor] of arrayMethodDescriptors) {
    if (descriptor !== undefined) {
      Object.defineProperty(Array.prototype, name, descriptor);
    } else {
      delete Array.prototype[name];
    }
  }
}

// ---------------------------------------------------------------------------
// Intl.ListFormat.
// ---------------------------------------------------------------------------

const listFormat = new Intl.ListFormat("en-us");
let resolved = listFormat.resolvedOptions();
assertEqual(resolved.locale, "en-US", "ListFormat locale canonicalization");
assertEqual(resolved.type, "conjunction", "ListFormat default type");
assertEqual(resolved.style, "long", "ListFormat default style");
assertEqual(
  new Intl.ListFormat("en-u-nu-arab").resolvedOptions().locale, "en",
  "ListFormat ignores irrelevant extensions");
assertEqual(Object.getPrototypeOf(resolved), Object.prototype,
            "ListFormat resolvedOptions prototype");
assertEqual(Object.keys(resolved).join(","), "locale,type,style",
            "ListFormat resolvedOptions order");
assert(resolved !== listFormat.resolvedOptions(),
       "ListFormat resolvedOptions caching");

assertEqual(listFormat.format(undefined), "", "ListFormat undefined list");
assertEqual(listFormat.format([]), "", "ListFormat empty list");
assertEqual(listFormat.format(["a"]), "a", "ListFormat one element");
assertEqual(listFormat.format(["a", "b"]), "a and b", "ListFormat two");
assertEqual(listFormat.format(["a", "b", "c"]), "a, b, and c",
            "ListFormat three");
assertEqual(listFormat.format(["a", "b", "c", "d"]), "a, b, c, and d",
            "ListFormat four");
assertEqual(listFormat.format("abc"), "a, b, and c",
            "ListFormat string iterable");
assertThrows(TypeError, function () { listFormat.format(null); },
             "ListFormat null list");
assertThrows(TypeError, function () { listFormat.format([1]); },
             "ListFormat non-string item");
assertThrows(TypeError, function () { listFormat.format(5); },
             "ListFormat non-iterable");
assertThrows(TypeError,
             function () { listFormat.format({ length: 2, 0: "a", 1: "b" }); },
             "ListFormat array-like without iterator");
assertThrows(TypeError, function () { listFormat.format(Symbol()); },
             "ListFormat symbol list");

let closed = false;
const closingIterable = {
  [Symbol.iterator]() {
    let index = 0;
    return {
      next() {
        index += 1;
        return index === 1
          ? { value: "a", done: false }
          : { value: 1, done: false };
      },
      return() {
        closed = true;
        return { done: true };
      }
    };
  }
};
assertThrows(TypeError, function () { listFormat.format(closingIterable); },
             "ListFormat iterator close");
assertEqual(closed, true, "ListFormat iterator close called");

assertParts(
  listFormat.formatToParts(["a", "b", "a"]),
  [
    { type: "element", value: "a" },
    { type: "literal", value: ", " },
    { type: "element", value: "b" },
    { type: "literal", value: ", and " },
    { type: "element", value: "a" }
  ],
  "ListFormat formatToParts duplicates");
assertEqual(listFormat.formatToParts(undefined).length, 0,
            "ListFormat parts undefined");
assertParts(
  listFormat.formatToParts(["\ud800", "b"]),
  [
    { type: "element", value: "\ud800" },
    { type: "literal", value: " and " },
    { type: "element", value: "b" }
  ],
  "ListFormat lone surrogate");
assertParts(
  listFormat.formatToParts(["", ""]),
  [{ type: "literal", value: " and " }],
  "ListFormat empty strings");

const listVariants = [
  [new Intl.ListFormat("en", { type: "disjunction" }), "a, b, or c"],
  [new Intl.ListFormat("en", { type: "unit" }), "a, b, c"],
  [new Intl.ListFormat("en", { style: "short", type: "conjunction" }), "a, b, & c"],
  [new Intl.ListFormat("en", { style: "narrow", type: "unit" }), "a b c"],
  [new Intl.ListFormat("es", { type: "conjunction" }), "a, b y c"],
  [new Intl.ListFormat("de", { type: "disjunction" }), "a, b oder c"],
];
for (const [formatter, expected] of listVariants) {
  assertEqual(formatter.format(["a", "b", "c"]), expected,
              "ListFormat variant " + JSON.stringify(formatter.resolvedOptions()));
}
assertEqual(
  new Intl.ListFormat("es", { type: "unit" }).format(["a", "b", "c"]),
  "a, b y c", "ListFormat es unit");
assertEqual(
  new Intl.ListFormat("ja").format(["a", "b", "c"]),
  "a、b、c", "ListFormat ja");

assertThrows(RangeError,
             function () { new Intl.ListFormat("en", { type: "bad" }); },
             "ListFormat invalid type");
assertThrows(RangeError,
             function () { new Intl.ListFormat("en", { style: "bad" }); },
             "ListFormat invalid style");
assertThrows(TypeError, function () { new Intl.ListFormat("en", null); },
             "ListFormat null options");
assertThrows(TypeError, function () { new Intl.ListFormat("en", 5); },
             "ListFormat primitive options");
assertThrows(RangeError, function () { new Intl.ListFormat("x"); },
             "ListFormat invalid locale");

assertEqual(
  JSON.stringify(Intl.ListFormat.supportedLocalesOf(
    ["en", "fr", "xx-YY", "de-AT"])),
  JSON.stringify(["en", "fr", "de-AT"]),
  "ListFormat supportedLocalesOf");
assertEqual(Intl.ListFormat.supportedLocalesOf(5).length, 0,
            "ListFormat supportedLocalesOf number");
assertEqual(Intl.ListFormat.supportedLocalesOf("en", 5).length, 1,
            "ListFormat supportedLocalesOf primitive options");

// ---------------------------------------------------------------------------
// Intl.RelativeTimeFormat.
// ---------------------------------------------------------------------------

const rtf = new Intl.RelativeTimeFormat("en");
resolved = rtf.resolvedOptions();
assertEqual(resolved.locale, "en", "RelativeTimeFormat locale");
assertEqual(resolved.style, "long", "RelativeTimeFormat default style");
assertEqual(resolved.numeric, "always", "RelativeTimeFormat default numeric");
assertEqual(resolved.numberingSystem, "latn",
            "RelativeTimeFormat default numbering system");
assertEqual(Object.keys(resolved).join(","),
            "locale,style,numeric,numberingSystem",
            "RelativeTimeFormat resolvedOptions order");
assert(resolved !== rtf.resolvedOptions(),
       "RelativeTimeFormat resolvedOptions caching");

const units = ["second", "minute", "hour", "day", "week", "month",
               "quarter", "year"];
for (const unit of units) {
  assertEqual(rtf.format(1, unit), "in 1 " + unit,
              "RelativeTimeFormat 1 " + unit);
  assertEqual(rtf.format(2, unit), "in 2 " + unit + "s",
              "RelativeTimeFormat 2 " + unit);
  assertEqual(rtf.format(-1, unit), "1 " + unit + " ago",
              "RelativeTimeFormat -1 " + unit);
  assertEqual(rtf.format(-0, unit), "0 " + unit + "s ago",
              "RelativeTimeFormat -0 " + unit);
  assertEqual(rtf.format(-1000, unit), "1,000 " + unit + "s ago",
              "RelativeTimeFormat -1000 " + unit);
}
assertEqual(rtf.format(1, "seconds"), "in 1 second",
            "RelativeTimeFormat plural unit");
assertEqual(rtf.format("3", "days"), "in 3 days",
            "RelativeTimeFormat ToNumber");
assertEqual(rtf.format(1234567, "second"), "in 1,234,567 seconds",
            "RelativeTimeFormat grouping");

const autoRtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
assertEqual(autoRtf.format(-1, "day"), "yesterday",
            "RelativeTimeFormat auto day");
assertEqual(autoRtf.format(0, "day"), "today", "RelativeTimeFormat auto today");
assertEqual(autoRtf.format(1, "day"), "tomorrow",
            "RelativeTimeFormat auto tomorrow");
assertEqual(autoRtf.format(-1, "week"), "last week",
            "RelativeTimeFormat auto week");
assertEqual(autoRtf.format(1, "quarter"), "next quarter",
            "RelativeTimeFormat auto quarter");
assertEqual(autoRtf.format(0, "second"), "now",
            "RelativeTimeFormat auto now");
assertParts(autoRtf.formatToParts(-1, "day"),
            [{ type: "literal", value: "yesterday" }],
            "RelativeTimeFormat auto parts");

assertParts(
  rtf.formatToParts(1000, "second"),
  [
    { type: "literal", value: "in " },
    { type: "integer", value: "1", unit: "second" },
    { type: "group", value: ",", unit: "second" },
    { type: "integer", value: "000", unit: "second" },
    { type: "literal", value: " seconds" }
  ],
  "RelativeTimeFormat parts 1000 seconds");
assertParts(
  rtf.formatToParts(-1, "day"),
  [
    { type: "integer", value: "1", unit: "day" },
    { type: "literal", value: " day ago" }
  ],
  "RelativeTimeFormat parts -1 day");
assertParts(
  rtf.formatToParts(1.5, "hour"),
  [
    { type: "literal", value: "in " },
    { type: "integer", value: "1", unit: "hour" },
    { type: "decimal", value: ".", unit: "hour" },
    { type: "fraction", value: "5", unit: "hour" },
    { type: "literal", value: " hours" }
  ],
  "RelativeTimeFormat parts fraction");

assertThrows(RangeError, function () { rtf.format(NaN, "day"); },
             "RelativeTimeFormat NaN");
assertThrows(RangeError, function () { rtf.format(Infinity, "day"); },
             "RelativeTimeFormat Infinity");
assertThrows(RangeError, function () { rtf.format(-Infinity, "day"); },
             "RelativeTimeFormat -Infinity");
assertThrows(RangeError, function () { rtf.format(1, "fortnight"); },
             "RelativeTimeFormat invalid unit");
assertThrows(RangeError, function () { rtf.format(1, "DAY"); },
             "RelativeTimeFormat case-sensitive unit");
assertThrows(TypeError, function () { rtf.format(Symbol(), "day"); },
             "RelativeTimeFormat symbol value");
assertThrows(TypeError, function () { rtf.format(1, Symbol()); },
             "RelativeTimeFormat symbol unit");
assertThrows(RangeError, function () { rtf.format(); },
             "RelativeTimeFormat undefined value");
assertThrows(TypeError, function () { rtf.format(1n, "day"); },
             "RelativeTimeFormat BigInt value");

assertEqual(
  new Intl.RelativeTimeFormat("de", { style: "short", numeric: "auto" })
    .format(1, "day"),
  "morgen", "RelativeTimeFormat de auto");
assertEqual(
  new Intl.RelativeTimeFormat("de", { style: "short" })
    .format(-1234.5, "year"),
  "vor 1.234,5 Jahren", "RelativeTimeFormat de digits");

const persian = new Intl.RelativeTimeFormat("fa");
assertEqual(persian.resolvedOptions().numberingSystem, "arabext",
            "RelativeTimeFormat fa numbering system");
const persianParts = persian.formatToParts(-1234.5, "year");
assertEqual(persianParts[0].type, "integer", "RelativeTimeFormat fa parts type");
assertEqual(persianParts[0].value, "۱", "RelativeTimeFormat fa digits");

const numberingCases = [
  ["en-u-nu-arab", "invalid", "en-u-nu-arab", "arab"],
  ["en-u-nu-invalid", "invalid2", "en", "latn"],
  ["en-u-nu-latn", "arab", "en", "arab"],
  ["en-u-nu-arab", "arab", "en-u-nu-arab", "arab"],
];
for (const [locale, numberingSystem, expectedLocale, expectedNumbering] of
     numberingCases) {
  const formatter = new Intl.RelativeTimeFormat(
    locale, { numberingSystem: numberingSystem });
  const options = formatter.resolvedOptions();
  assertEqual(options.locale, expectedLocale,
              "RelativeTimeFormat nu locale " + locale + " " + numberingSystem);
  assertEqual(options.numberingSystem, expectedNumbering,
              "RelativeTimeFormat nu " + locale + " " + numberingSystem);
}
assertThrows(RangeError,
             function () {
               new Intl.RelativeTimeFormat("en", { numberingSystem: "ab" });
             },
             "RelativeTimeFormat malformed numberingSystem");
assertEqual(
  new Intl.RelativeTimeFormat("en", { numberingSystem: "hanidec" })
    .format(123, "day"),
  "in 一二三 days", "RelativeTimeFormat hanidec digits");

assertEqual(
  new Intl.RelativeTimeFormat("en", 5).resolvedOptions().locale, "en",
  "RelativeTimeFormat primitive options");
assertThrows(TypeError, function () { new Intl.RelativeTimeFormat("en", null); },
             "RelativeTimeFormat null options");
assertThrows(RangeError,
             function () { new Intl.RelativeTimeFormat("en", { style: "x" }); },
             "RelativeTimeFormat invalid style");
assertThrows(RangeError,
             function () { new Intl.RelativeTimeFormat("en", { numeric: "x" }); },
             "RelativeTimeFormat invalid numeric");
assertEqual(
  JSON.stringify(Intl.RelativeTimeFormat.supportedLocalesOf(
    ["en", "xx-YY", "de-AT"])),
  JSON.stringify(["en", "de-AT"]),
  "RelativeTimeFormat supportedLocalesOf");

// ---------------------------------------------------------------------------
// Intl.DisplayNames.
// ---------------------------------------------------------------------------

const languageNames = new Intl.DisplayNames("en", { type: "language" });
resolved = languageNames.resolvedOptions();
assertEqual(resolved.locale, "en", "DisplayNames locale");
assertEqual(resolved.style, "long", "DisplayNames style");
assertEqual(resolved.type, "language", "DisplayNames type");
assertEqual(resolved.fallback, "code", "DisplayNames fallback");
assertEqual(resolved.languageDisplay, "dialect", "DisplayNames languageDisplay");
assertEqual(Object.keys(resolved).join(","),
            "locale,style,type,fallback,languageDisplay",
            "DisplayNames resolvedOptions order");
assert(resolved !== languageNames.resolvedOptions(),
       "DisplayNames resolvedOptions caching");

assertEqual(
  new Intl.DisplayNames("en-u-ca-buddhist", { type: "language" })
    .resolvedOptions().locale,
  "en", "DisplayNames ignores irrelevant extensions");
assertEqual(languageNames.of("en"), "English", "DisplayNames en");
assertEqual(languageNames.of("EN"), "English", "DisplayNames EN");
assertEqual(languageNames.of("en-US"), "American English",
            "DisplayNames en-US");
assertEqual(languageNames.of("en-us"), "American English",
            "DisplayNames en-us canonicalization");
assertEqual(languageNames.of("iw"), "Hebrew",
            "DisplayNames deprecated language alias");
assertEqual(languageNames.of("he"), "Hebrew", "DisplayNames he");
assertEqual(languageNames.of("zh-Hans-CN"), "Chinese (Simplified, China)",
            "DisplayNames zh-Hans-CN");
assertEqual(languageNames.of("zh-hans-cn"), "Chinese (Simplified, China)",
            "DisplayNames zh-hans-cn canonicalization");
assertEqual(languageNames.of("xx"), "xx",
            "DisplayNames unknown language fallback code");
assertEqual(languageNames.of("und"), "root", "DisplayNames und");
assertEqual(languageNames.of("tl"), "Filipino", "DisplayNames language alias");
assertEqual(
  new Intl.DisplayNames("en", { type: "language", fallback: "none" })
    .of("xx"),
  undefined, "DisplayNames unknown language fallback none");
assertEqual(
  new Intl.DisplayNames("en", { type: "language", languageDisplay: "standard" })
    .of("en-GB"),
  "English (United Kingdom)", "DisplayNames standard language display");
assertEqual(
  new Intl.DisplayNames("en", { type: "language", style: "short" })
    .of("en-GB"),
  "UK English", "DisplayNames short language display");
assertEqual(new Intl.DisplayNames("de", { type: "language" }).of("ja"),
            "Japanisch", "DisplayNames de language");

const D = Intl.DisplayNames;
assertEqual(new D("en", { type: "region" }).of("us"), "United States",
            "DisplayNames region canonicalization");
assertEqual(new D("en", { type: "region" }).of("US"), "United States",
            "DisplayNames region US");
assertEqual(new D("en", { type: "region" }).of("001"), "world",
            "DisplayNames region 001");
assertEqual(new D("en", { type: "region" }).of("ZZ"), "Unknown Region",
            "DisplayNames region ZZ");
assertEqual(new D("en", { type: "region" }).of("AA"), "AA",
            "DisplayNames region AA fallback");
assertEqual(new D("en", { type: "region" }).of("aa"), "AA",
            "DisplayNames region fallback canonicalization");
assertEqual(new D("en", { type: "script" }).of("aaaa"), "Aaaa",
            "DisplayNames script fallback canonicalization");
assertEqual(new D("en", { type: "currency" }).of("zzz"), "ZZZ",
            "DisplayNames currency fallback canonicalization");
assertEqual(new D("en", { type: "calendar" }).of("FOO"), "foo",
            "DisplayNames calendar fallback canonicalization");
assertEqual(new D("en", { type: "region", fallback: "none" }).of("AA"),
            undefined, "DisplayNames region AA fallback none");
assertEqual(new D("en", { type: "region" }).of("419"), "Latin America",
            "DisplayNames region 419");

assertEqual(new D("en", { type: "script" }).of("Latn"), "Latin",
            "DisplayNames script Latn");
assertEqual(new D("en", { type: "script" }).of("latn"), "Latin",
            "DisplayNames script canonicalization");
assertEqual(new D("en", { type: "script" }).of("Zzzz"), "Unknown Script",
            "DisplayNames script Zzzz");
assertEqual(new D("en", { type: "script" }).of("Aaaa"), "Aaaa",
            "DisplayNames script fallback");
assertEqual(new D("en", { type: "script", fallback: "none" }).of("Aaaa"),
            undefined, "DisplayNames script fallback none");

assertEqual(new D("en", { type: "currency" }).of("usd"), "US Dollar",
            "DisplayNames currency canonicalization");
assertEqual(new D("en", { type: "currency" }).of("EUR"), "Euro",
            "DisplayNames currency EUR");
assertEqual(new D("en", { type: "currency" }).of("ZZZ"), "ZZZ",
            "DisplayNames currency fallback");
assertEqual(new D("en", { type: "currency", fallback: "none" }).of("ZZZ"),
            undefined, "DisplayNames currency fallback none");
assertEqual(new D("en", { type: "currency", style: "short" }).of("USD"),
            "US Dollar", "DisplayNames currency short");

assertEqual(new D("en", { type: "calendar" }).of("GREGORY"),
            "Gregorian Calendar", "DisplayNames calendar canonicalization");
assertEqual(new D("en", { type: "calendar" }).of("gregory"),
            "Gregorian Calendar", "DisplayNames calendar gregory");
assertEqual(new D("en", { type: "calendar" }).of("buddhist"),
            "Buddhist Calendar", "DisplayNames calendar buddhist");
assertEqual(new D("en", { type: "calendar" }).of("ethioaa"),
            "Ethiopic Amete Alem Calendar", "DisplayNames calendar ethioaa");
assertEqual(new D("en", { type: "calendar" }).of("foo"), "foo",
            "DisplayNames calendar fallback");
assertEqual(new D("en", { type: "calendar", fallback: "none" }).of("foo"),
            undefined, "DisplayNames calendar fallback none");

assertEqual(new D("en", { type: "dateTimeField" }).of("weekOfYear"), "week",
            "DisplayNames dateTimeField weekOfYear");
assertEqual(new D("en", { type: "dateTimeField" }).of("timeZoneName"),
            "time zone", "DisplayNames dateTimeField timeZoneName");
assertEqual(new D("en", { type: "dateTimeField" }).of("dayPeriod"), "AM/PM",
            "DisplayNames dateTimeField dayPeriod");
assertEqual(new D("en", { type: "dateTimeField", style: "narrow" }).of("month"),
            "mo", "DisplayNames dateTimeField narrow month");

// Invalid codes.
for (const code of ["", "a", "root", "en_GB", "en-u-hebrew", "aa-aaaa-bbbb",
                    "aa-aaaaa-aaaaa", "aa-bb-cc", "1a", "en-US-", "-en",
                    "en--GB", "abcd", "abcdefghi", "@#$%@#$"]) {
  assertThrows(RangeError, function () { languageNames.of(code); },
               "DisplayNames invalid language " + JSON.stringify(code));
}
for (const code of ["a", "aaa", "1111", "a01", "-111", "111-", " aa", "aa ",
                    "a c"]) {
  assertThrows(RangeError, function () { new D("en", { type: "region" }).of(code); },
               "DisplayNames invalid region " + JSON.stringify(code));
}
for (const code of ["", "Lat", "Latin", "1234", "Latn2"]) {
  assertThrows(RangeError, function () { new D("en", { type: "script" }).of(code); },
               "DisplayNames invalid script " + JSON.stringify(code));
}
for (const code of ["", "US", "USDD", "12A"]) {
  assertThrows(RangeError, function () { new D("en", { type: "currency" }).of(code); },
               "DisplayNames invalid currency " + JSON.stringify(code));
}
for (const code of ["", "00", "000000000", "-00000000", "00000000-", " abcdef",
                    "abcdef ", "abc def", "123_abc", "12345678_abcdefgh"]) {
  assertThrows(RangeError, function () { new D("en", { type: "calendar" }).of(code); },
               "DisplayNames invalid calendar " + JSON.stringify(code));
}
for (const code of ["", "timezoneName", "millisecond", "seconds", " year",
                    "year ", "YEAR"]) {
  assertThrows(RangeError,
               function () { new D("en", { type: "dateTimeField" }).of(code); },
               "DisplayNames invalid dateTimeField " + JSON.stringify(code));
}
assertThrows(TypeError, function () { languageNames.of(Symbol()); },
             "DisplayNames symbol code");
assertThrows(RangeError,
             function () { new D("en", { type: "dateTimeField" }).of(undefined); },
             "DisplayNames undefined dateTimeField code");
assertThrows(TypeError,
             function () { new D("en", { type: "language", fallback: Symbol() }); },
             "DisplayNames symbol option");
function PoisonedLocaleError() {}
const poisonedLength = {};
Object.defineProperty(poisonedLength, "length", {
  get() { throw new PoisonedLocaleError(); }
});
assertThrows(PoisonedLocaleError,
             function () { new D(poisonedLength); },
             "DisplayNames canonicalizes locales before requiring options");
const poisonedToLength = {
  length: { valueOf() { throw new PoisonedLocaleError(); } }
};
assertThrows(PoisonedLocaleError,
             function () { new D(poisonedToLength); },
             "DisplayNames ToLength poison");
assertThrows(TypeError, function () { new D("en"); },
             "DisplayNames missing options");
assertThrows(TypeError, function () { new D("en", null); },
             "DisplayNames null options");
assertThrows(TypeError, function () { new D("en", 5); },
             "DisplayNames primitive options");
assertThrows(TypeError, function () { new D("en", {}); },
             "DisplayNames missing type");
assertThrows(RangeError, function () { new D("en", { type: "unit" }); },
             "DisplayNames invalid type");
assertThrows(RangeError, function () { new D("en", { type: "language", style: "x" }); },
             "DisplayNames invalid style");
assertThrows(RangeError, function () { new D("en", { type: "language", fallback: "x" }); },
             "DisplayNames invalid fallback");
assertThrows(RangeError,
             function () { new D("en", { type: "region", languageDisplay: "x" }); },
             "DisplayNames invalid languageDisplay");

assertEqual(
  JSON.stringify(Intl.DisplayNames.supportedLocalesOf(["en", "xx-YY", "de-AT"])),
  JSON.stringify(["en", "de-AT"]),
  "DisplayNames supportedLocalesOf");

// Other locales use the same ICU data installed with the runtime.
assertEqual(new D("de", { type: "region" }).of("US"), "Vereinigte Staaten",
            "DisplayNames de region");
assertEqual(new D("ja", { type: "currency" }).of("USD"), "米ドル",
            "DisplayNames ja currency");
assertEqual(new D("ar", { type: "language" }).of("en"), "الإنجليزية",
            "DisplayNames ar language");
