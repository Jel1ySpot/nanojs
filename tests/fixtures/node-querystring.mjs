import querystring, {
    parse,
    decode,
    stringify,
    encode,
    escape,
    unescape,
    unescapeBuffer,
} from "node:querystring";
import { builtinModules, createRequire, isBuiltin } from "node:module";
import assert from "node:assert";

// ---------------------------------------------------------------------------
// Registry identity: default, named, CJS, and isBuiltin must share one object.
// ---------------------------------------------------------------------------

assert.equal(querystring.parse, parse);
assert.equal(querystring.decode, decode);
assert.equal(querystring.stringify, stringify);
assert.equal(querystring.encode, encode);
assert.equal(querystring.escape, escape);
assert.equal(querystring.unescape, unescape);
assert.equal(querystring.unescapeBuffer, unescapeBuffer);
assert.equal(encode, stringify);
assert.equal(decode, parse);

const require = createRequire(import.meta.url);
assert.equal(require("querystring"), querystring);
assert.equal(require("node:querystring"), querystring);
assert.equal(isBuiltin("querystring"), true);
assert.equal(isBuiltin("node:querystring"), true);
assert.ok(builtinModules.includes("querystring"));

// ---------------------------------------------------------------------------
// parse()
// ---------------------------------------------------------------------------

function checkParsed(actual, pairs) {
    assert.equal(Object.getPrototypeOf(actual), null);
    const expectedKeys = pairs.map(([key]) => key).sort();
    assert.deepStrictEqual(Object.keys(actual).sort(), expectedKeys);
    for (const [key, value] of pairs) {
        if (Array.isArray(value)) {
            assert.ok(Array.isArray(actual[key]), "expected array for " + key);
            assert.deepStrictEqual(Array.from(actual[key]), value);
        } else {
            assert.strictEqual(actual[key], value);
        }
    }
}

checkParsed(parse(), []);
checkParsed(parse(42), []);
checkParsed(parse(""), []);
checkParsed(parse("a=1&b=2&a=3"), [["a", ["1", "3"]], ["b", "2"]]);
checkParsed(parse("a+b=c+d"), [["a b", "c d"]]);
checkParsed(parse("a=%E4%B8%AD&b=%2B&c=%FF&d=%ZZ&e=%E4"), [
    ["a", "中"],
    ["b", "+"],
    ["c", "\uFFFD"],
    ["d", "%ZZ"],
    ["e", "\uFFFD"],
]);
checkParsed(parse("=a&&b&c=&"), [["", "a"], ["b", ""], ["c", ""]]);
checkParsed(parse("="), [["", ""]]);
checkParsed(parse("a=b=c=d"), [["a", "b=c=d"]]);
checkParsed(parse("a=1;b=2", ";"), [["a", "1"], ["b", "2"]]);
checkParsed(parse("a=1&&b=2&c=3", "&&"), [["a", "1"], ["b", "2&c=3"]]);
checkParsed(parse("a&&&b", "&&"), [["a", ""], ["&b", ""]]);
checkParsed(parse("a==1=b==2", undefined, "=="), [["a", "1=b==2"]]);
checkParsed(parse("a=b==c"), [["a", "b==c"]]);
checkParsed(parse("%6b%65%79=%76%61%6c"), [["key", "val"]]);
checkParsed(parse("%C3%A4=café%"), [["ä", "café%"]]);
checkParsed(parse("%20=%20"), [[" ", " "]]);
checkParsed(parse("a=%26b=1"), [["a", "&b=1"]]);
checkParsed(parse("a=1&b=2&&c=3", "&&"), [["a", "1&b=2"], ["c", "3"]]);

// Prototype-sensitive keys stay ordinary own properties of the null-prototype
// result; no assignment reaches Object.prototype.
checkParsed(parse("__proto__=x&constructor=y&toString=z"), [
    ["__proto__", "x"],
    ["constructor", "y"],
    ["toString", "z"],
]);
assert.strictEqual(({}).x, undefined);

// maxKeys: positive values cap counted pairs, zero/negative mean unlimited,
// and empty substrings between separators are counted just like Node.
checkParsed(parse("a=1&b=2&c=3", "&", "=", { maxKeys: 2 }), [["a", "1"], ["b", "2"]]);
checkParsed(parse("a=1&b=2&c=3", "&", "=", { maxKeys: 0 }), [
    ["a", "1"],
    ["b", "2"],
    ["c", "3"],
]);
checkParsed(parse("a=1&b=2", "&", "=", { maxKeys: -1 }), [["a", "1"], ["b", "2"]]);
checkParsed(parse("&&a=1", "&", "=", { maxKeys: 2 }), []);
checkParsed(parse("a=1&b=2", "&", "=", { maxKeys: "1" }), [["a", "1"], ["b", "2"]]);

// Custom decoders see encoded keys and values; '+' arrives as '%20' so the
// codec controls space decoding. A throwing decoder falls back to the
// built-in byte unescaper.
checkParsed(
    parse("a=%41+b&c=d%ZZ", "&", "=", { decodeURIComponent: (value) => "[" + value + "]" }),
    [["[a]", "[%41%20b]"], ["[c]", "[d%ZZ]"]],
);
checkParsed(
    parse("a=x+y%20z&b=%41", "&", "=", {
        decodeURIComponent: () => {
            throw new Error("decoder failed");
        },
    }),
    [["a", "x y z"], ["b", "A"]],
);
checkParsed(parse("a=x+y%20z", "&", "=", { decodeURIComponent: querystring.unescape }), [
    ["a", "x y z"],
]);

// ---------------------------------------------------------------------------
// stringify()
// ---------------------------------------------------------------------------

assert.equal(stringify({ a: "1", b: 2, c: true }), "a=1&b=2&c=true");
assert.equal(stringify({ a: ["1", "2"], b: 3 }), "a=1&a=2&b=3");
assert.equal(stringify({ a: [], b: 3, c: ["x"] }), "b=3&c=x");
assert.equal(
    stringify({
        a: undefined,
        b: null,
        c: NaN,
        d: Infinity,
        e: -Infinity,
        f: 1e21,
        g: -1e21,
        h: 1e20,
        i: true,
        j: false,
        k: [],
        l: [null, undefined, NaN],
        m: new Date(0),
        n: { x: 1 },
    }),
    "a=&b=&c=&d=&e=&f=1e%2B21&g=-1e%2B21&h=100000000000000000000&i=true&j=false&l=&l=&l=&m=&n=",
);
assert.equal(stringify({ a: 10n, b: 2n ** 80n }), "a=10&b=1208925819614629174706176");
assert.equal(stringify({ a: Symbol("s") }), "a=");
assert.equal(stringify({ "a b": "c d", "~!*()'": "x", "": "e", "%": "&" }), "a%20b=c%20d&~!*()'=x&=e&%25=%26");
assert.equal(stringify({ é: "中", "😀": "💩" }), "%C3%A9=%E4%B8%AD&%F0%9F%98%80=%F0%9F%92%A9");
assert.equal(stringify(null), "");
assert.equal(stringify("abc"), "");
assert.equal(stringify(() => 1), "");
assert.equal(stringify(["a", "b"]), "0=a&1=b");
assert.equal(stringify({ a: "1", b: ["2", "3"] }, ";", ":"), "a:1;b:2;b:3");
assert.equal(stringify({ a: "1", b: ["2", "3"] }, "", ""), "a=1&b=2&b=3");
assert.equal(
    stringify(
        { a: "1 2", b: ["3", null], c: NaN, d: 1e21 },
        "&",
        "=",
        { encodeURIComponent: (value) => "<" + value + ">" },
    ),
    "<a>=<1 2>&<b>=<3>&<b>=<>&<c>=<>&<d>=<1e+21>",
);
assert.equal(
    stringify(
        { a: 1, b: true, c: 10n },
        "&",
        "=",
        { encodeURIComponent: (value) => typeof value + ":" + value },
    ),
    "string:a=string:1&string:b=string:true&string:c=string:10",
);

// A lone surrogate has no UTF-8 form; Node-compatible escaping reports
// ERR_INVALID_URI instead of emitting a broken escape.
assert.throws(
    () => stringify({ e: "\uD800" }),
    (error) => error instanceof URIError && error.code === "ERR_INVALID_URI",
);

// ---------------------------------------------------------------------------
// escape() / unescape()
// ---------------------------------------------------------------------------

assert.equal(
    escape("AZaz09-._~!'()* %+/&=?#[]@,:;$"),
    "AZaz09-._~!'()*%20%25%2B%2F%26%3D%3F%23%5B%5D%40%2C%3A%3B%24",
);
assert.equal(escape("é中😀"), "%C3%A9%E4%B8%AD%F0%9F%98%80");
assert.equal(escape(null), "null");
assert.equal(escape(undefined), "undefined");
assert.equal(escape(12.5), "12.5");
assert.equal(escape(true), "true");
assert.equal(escape(["a", "b"]), "a%2Cb");
assert.equal(escape({ toString() { return "ob j"; } }), "ob%20j");
assert.equal(escape("\uD83D\uDCA9"), "%F0%9F%92%A9");
assert.equal(escape("\uDC00\uD800"), "%F0%90%80%80");
assert.throws(
    () => escape("\uD800"),
    (error) => error instanceof URIError && error.code === "ERR_INVALID_URI",
);
assert.throws(
    () => escape("\uDC00"),
    (error) => error instanceof URIError && error.code === "ERR_INVALID_URI",
);
assert.throws(() => escape(Symbol("s")), TypeError);

assert.equal(unescape("a%20b%2Bc"), "a b+c");
// The decodeSpaces flag only applies on the byte fallback; a valid
// decodeURIComponent input keeps '+' untouched.
assert.equal(unescape("a+b"), "a+b");
assert.equal(unescape("a+b", true), "a+b");
assert.equal(unescape("a+b%ZZ", true), "a b%ZZ");
assert.equal(unescape("a%ZZ%20b"), "a%ZZ b");
assert.equal(unescape("abc%"), "abc%");
assert.equal(unescape("abc%4"), "abc%4");
assert.equal(unescape("%FF"), "\uFFFD");
assert.equal(unescape("%E4"), "\uFFFD");
assert.equal(unescape("%C0%AF"), "\uFFFD\uFFFD");
assert.equal(unescape(42), "42");
assert.equal(unescape(null), "null");
assert.equal(unescape(undefined), "undefined");

// ---------------------------------------------------------------------------
// unescapeBuffer()
// ---------------------------------------------------------------------------

function checkBytes(buffer, bytes) {
    assert.equal(Buffer.isBuffer(buffer), true);
    assert.deepStrictEqual(Array.from(buffer), bytes);
}

checkBytes(unescapeBuffer("a%20b%2Bc", false), [97, 32, 98, 43, 99]);
assert.equal(unescapeBuffer("a%20b%2Bc", false).toString(), "a b+c");
checkBytes(unescapeBuffer("a+b", true), [97, 32, 98]);
checkBytes(unescapeBuffer("a+b", false), [97, 43, 98]);
checkBytes(unescapeBuffer("a%ZZ%20b"), [97, 37, 90, 90, 32, 98]);
assert.equal(unescapeBuffer("a%ZZ%20b").toString(), "a%ZZ b");
checkBytes(unescapeBuffer("abc%"), [97, 98, 99, 37]);
checkBytes(unescapeBuffer("abc%4"), [97, 98, 99, 37, 52]);
checkBytes(unescapeBuffer("%FF"), [255]);
assert.equal(unescapeBuffer("%FF").toString(), "\uFFFD");
checkBytes(unescapeBuffer("%E4%B8%AD"), [228, 184, 173]);
assert.equal(unescapeBuffer("%E4%B8%AD").toString(), "中");
checkBytes(unescapeBuffer(""), []);

process.stdout.write("node-querystring ok\n");
