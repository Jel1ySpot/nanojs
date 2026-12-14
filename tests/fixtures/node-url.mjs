import path from "node:path";
import url from "node:url";
import {
    URL,
    URLSearchParams,
    URLPattern,
    Url,
    pathToFileURL,
    fileURLToPath,
    fileURLToPathBuffer,
    domainToASCII,
    domainToUnicode,
    urlToHttpOptions,
    parse,
    format,
    resolve,
    resolveObject,
} from "node:url";

if (url.URL !== URL || url.URLSearchParams !== URLSearchParams) {
    throw new Error("node:url default and named exports disagree");
}
if (url.URLPattern !== URLPattern || url.Url !== Url) {
    throw new Error("node:url class named exports disagree");
}
if (typeof URL.createObjectURL !== "function" || typeof URL.revokeObjectURL !== "function") {
    throw new Error("URL object URL statics");
}

for (const input of ["/a%20b/%E4%B8%AD.txt", "%2F/index.html", "/a%2520b"]) {
    if (parse(input + "?v=1").pathname !== input) throw new Error("escaped path " + input);
}
if (path.normalize("/files//") !== "/files/" || path.join("/root", "/") !== "/root/" ||
    path.normalize("a/../") !== "./" || path.resolve("/files/") !== "/files") {
    throw new Error("POSIX trailing slash");
}

const target = new URL("https://user:pa%20ss@example.com:8443/a b?x=1#h");
if (target.protocol !== "https:") throw new Error("protocol");
if (target.hostname !== "example.com") throw new Error("hostname");
if (target.port !== "8443") throw new Error("port");
if (target.pathname !== "/a%20b") throw new Error("pathname: " + target.pathname);
if (target.username !== "user" || target.password !== "pa%20ss") throw new Error("auth");
if (target.origin !== "https://example.com:8443") throw new Error("origin");

target.searchParams.append("y", "2 3");
if (target.searchParams.get("y") !== "2 3") throw new Error("params get");
if (!target.href.includes("y=2+3")) throw new Error("params serialization: " + target.href);
target.search = "?z=4";
if (target.searchParams.get("z") !== "4") throw new Error("search to params");
if (target.searchParams.has("x")) throw new Error("stale params");

target.protocol = "http";
if (target.protocol !== "http:") throw new Error("protocol setter");
target.host = "example.org";
if (target.hostname !== "example.org" || target.port !== "8443") {
    throw new Error("host setter preserves port");
}
target.host = "[::1]:99";
if (target.hostname !== "[::1]" || target.port !== "99") throw new Error("host setter");
target.pathname = "a b";
if (target.pathname !== "/a%20b") throw new Error("pathname setter");
target.hash = "next";
if (target.hash !== "#next") throw new Error("hash setter");

const relative = new URL("/x?y=1", "https://example.com/base");
if (relative.href !== "https://example.com/x?y=1") throw new Error("base URL");
if (URL.parse("not a url") !== null) throw new Error("URL.parse invalid");
if (!URL.canParse("https://example.com") || URL.canParse("/relative")) {
    throw new Error("URL.canParse");
}

let invalid;
try {
    new URL("http://");
} catch (error) {
    invalid = error;
}
if (!invalid || invalid.code !== "ERR_INVALID_URL" || invalid.input !== "http://") {
    throw new Error("invalid URL error fields");
}

const params = new URLSearchParams("a=1&a=2&b=x+y");
if (params.getAll("a").join(",") !== "1,2") throw new Error("getAll");
if (params.get("b") !== "x y") throw new Error("plus decoding");
params.delete("a", "1");
if (params.getAll("a").join(",") !== "2") throw new Error("delete value");
params.set("c", "3");
params.sort();
if (params.toString() !== "a=2&b=x+y&c=3") throw new Error("params toString: " + params.toString());
const copied = new URLSearchParams(params);
if (copied.toString() !== params.toString()) throw new Error("params copy");
const fromObject = new URLSearchParams({ key: "value" });
if (fromObject.get("key") !== "value") throw new Error("params object");

const fileUrl = pathToFileURL("/tmp/a b#c?d");
if (fileUrl.href !== "file:///tmp/a%20b%23c%3Fd") {
    throw new Error("pathToFileURL: " + fileUrl.href);
}
if (fileURLToPath("file:///tmp/a%20b") !== "/tmp/a b") throw new Error("fileURLToPath");
if (fileURLToPath("file://localhost/tmp/x") !== "/tmp/x") throw new Error("localhost file URL");

function errorCode(callback) {
    try {
        callback();
    } catch (error) {
        return error.code;
    }
    return "no-error";
}
if (errorCode(() => fileURLToPath("https://example.com/x")) !== "ERR_INVALID_URL_SCHEME") {
    throw new Error("scheme error code");
}
if (errorCode(() => fileURLToPath("file://example.com/x")) !== "ERR_INVALID_FILE_URL_HOST") {
    throw new Error("host error code");
}
if (errorCode(() => fileURLToPath("file:///tmp/a%2Fb")) !== "ERR_INVALID_FILE_URL_PATH") {
    throw new Error("separator error code");
}

if (domainToASCII("例子.测试") !== "xn--fsqu00a.xn--0zwm56d") {
    throw new Error("domainToASCII: " + domainToASCII("例子.测试"));
}
if (domainToUnicode("xn--fsqu00a.xn--0zwm56d") !== "例子.测试") {
    throw new Error("domainToUnicode: " + domainToUnicode("xn--fsqu00a.xn--0zwm56d"));
}
if (domainToASCII("a b.com") !== "") throw new Error("invalid domainToASCII");
if (domainToASCII("127.0.0.1") !== "127.0.0.1") throw new Error("IPv4 domainToASCII");
if (domainToUnicode("[::1]") !== "[::1]") throw new Error("IPv6 domainToUnicode");

const options = urlToHttpOptions(new URL("https://user:pa%20ss@example.com:8443/a?b=1#c"));
if (options.port !== 8443) throw new Error("urlToHttpOptions port");
if (options.auth !== "user:pa ss") throw new Error("urlToHttpOptions auth: " + options.auth);
if (options.path !== "/a?b=1") throw new Error("urlToHttpOptions path");

const legacy = parse("https://user:pass@example.com:8080/a?b=1#c", true);
if (legacy.protocol !== "https:" || legacy.host !== "example.com:8080") {
    throw new Error("legacy parse host");
}
if (legacy.query.b !== "1" || legacy.auth !== "user:pass") throw new Error("legacy parse fields");
if (format({ protocol: "https", host: "x.com", pathname: "/a", query: { b: "x y" }, hash: "h" }) !==
    "https://x.com/a?b=x%20y#h") {
    throw new Error("legacy format");
}
if (resolve("/one/two", "three") !== "/one/three") throw new Error("legacy resolve relative");
if (resolve("https://x.com/a/b", "../d") !== "https://x.com/d") throw new Error("legacy resolve");
const legacyRelative = parse("foo?x=1", true);
if (legacyRelative.pathname !== "foo" || legacyRelative.query.x !== "1") {
    throw new Error("legacy relative parse");
}
if (typeof parse("foo", true).query !== "object") throw new Error("legacy empty query");

const legacyUrl = new Url();
if (!(legacyUrl instanceof Url) || legacyUrl.href !== null) throw new Error("Url constructor");
if (legacyUrl.parse("https://example.com/a?b=1", true) !== legacyUrl) {
    throw new Error("Url.parse returns this");
}
if (legacyUrl.href !== "https://example.com/a?b=1" || legacyUrl.query.b !== "1") {
    throw new Error("Url.parse fields");
}
if (legacyUrl.format() !== legacyUrl.href) throw new Error("Url.format");
if (legacyUrl.resolve("c") !== "https://example.com/c") throw new Error("Url.resolve");
if (!(legacyUrl.resolveObject("c") instanceof Url)) throw new Error("Url.resolveObject");
if (!(parse("https://example.com/a") instanceof Url)) throw new Error("parse returns Url");

const resolvedObject = resolveObject("https://example.com/a/b", "../c?d=1#e");
if (!(resolvedObject instanceof Url) || resolvedObject.href !== "https://example.com/c?d=1#e") {
    throw new Error("resolveObject: " + resolvedObject.href);
}

const pathBuffer = fileURLToPathBuffer("file:///tmp/a%20b");
if (!(pathBuffer instanceof Uint8Array) || pathBuffer.toString() !== "/tmp/a b") {
    throw new Error("fileURLToPathBuffer");
}

const pattern = new URLPattern("https://example.com/books/:id");
if (pattern.protocol !== "https" || pattern.pathname !== "/books/:id") {
    throw new Error("URLPattern properties");
}
if (!pattern.test("https://example.com/books/42") ||
    pattern.test("https://example.com/books/42/chapter")) {
    throw new Error("URLPattern test");
}
const patternMatch = pattern.exec("https://example.com/books/42?x=1#top");
if (!patternMatch || patternMatch.pathname.groups.id !== "42" ||
    patternMatch.search.input !== "x=1" || patternMatch.hash.input !== "top") {
    throw new Error("URLPattern exec");
}
const wildcardPattern = new URLPattern({ pathname: "/assets/*" });
if (!wildcardPattern.test("/assets/js/app.js") ||
    wildcardPattern.exec("/assets/js/app.js").pathname.groups["0"] !== "js/app.js") {
    throw new Error("URLPattern wildcard");
}
const regexpPattern = new URLPattern({ pathname: "/items/(\\d+)" });
if (!regexpPattern.hasRegExpGroups || !regexpPattern.test("/items/7") ||
    regexpPattern.test("/items/x")) {
    throw new Error("URLPattern regexp group");
}
const relativePattern = new URLPattern("/users/:name", "https://example.com");
if (!relativePattern.test("https://example.com/users/ada")) throw new Error("URLPattern base");

process.stdout.write("node-url-ok\n");
