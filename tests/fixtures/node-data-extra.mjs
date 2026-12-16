import path, {
    win32,
    posix,
    matchesGlob as pathMatchesGlob,
    _makeLong as pathMakeLong,
} from "node:path";
import pathWin32, {
    join as winJoin,
    resolve as winResolve,
    relative as winRelative,
    matchesGlob as winMatchesGlob,
    _makeLong as winMakeLong,
} from "node:path/win32";
import * as pathPosixNamespace from "node:path/posix";
import bufferModule, { Buffer as NamedBuffer, SlowBuffer } from "node:buffer";
import url, {
    pathToFileURL,
    fileURLToPath,
    urlToHttpOptions,
    parse as legacyParse,
    format as legacyFormat,
    resolve as legacyResolve,
} from "node:url";
import module, {
    Module,
    SourceMap,
    _cache,
    _findPath,
    _nodeModulePaths,
    _resolveLookupPaths,
    constants,
    enableCompileCache,
    findPackageJSON,
    findSourceMap,
    flushCompileCache,
    getCompileCacheDir,
    getSourceMapsSupport,
    globalPaths,
    registerHooks,
    setSourceMapsSupport,
    stripTypeScriptTypes,
    syncBuiltinESMExports,
    createRequire,
    builtinModules,
    isBuiltin,
} from "node:module";
import * as moduleNamespace from "node:module";
import fs, { readFileSync } from "node:fs";

function check(condition, message) {
    if (!condition) throw new Error(message);
}

function errorCode(callback, name) {
    try {
        callback();
    } catch (error) {
        if (error.name !== name) {
            throw new Error("expected " + name + ", got " + error.name + ": " + error.message);
        }
        return error.code;
    }
    throw new Error("expected " + name);
}

// ---------------------------------------------------------------------------
// node:path and node:path/win32
// ---------------------------------------------------------------------------

check(path === posix, "default path must be path.posix");
check(path.posix === path, "path.posix identity");
check(win32 === pathWin32, "node:path/win32 default identity");
check(path.win32 === win32, "path.win32 link");
check(win32.win32 === win32, "win32.win32 identity");
check(win32.posix === path, "win32.posix link");
check(win32.sep === "\\" && win32.delimiter === ";", "win32 separators");
check(path.sep === "/" && path.delimiter === ":", "posix separators");

check(win32.normalize("C:/a/../b") === "C:\\b", "win32 normalize drive");
check(win32.normalize("a//b/./c/") === "a\\b\\c\\", "win32 normalize relative");
check(win32.normalize("\\\\server\\share") === "\\\\server\\share\\", "win32 normalize UNC root");
check(win32.normalize("\\\\server\\share\\a\\..\\b") === "\\\\server\\share\\b", "win32 normalize UNC");
check(win32.normalize("\\\\.\\pipe\\foo\\..\\bar") === "\\\\.\\pipe\\bar", "win32 normalize device");
check(win32.normalize("C:") === "C:.", "win32 normalize bare drive");

check(win32.isAbsolute("C:/x") && win32.isAbsolute("\\\\server\\share") &&
    !win32.isAbsolute("C:x") && !win32.isAbsolute("x"), "win32 isAbsolute");

check(winJoin("C:", "a") === "C:\\a", "win32 join drive");
check(winJoin("C:a", "b") === "C:a\\b", "win32 join drive-relative");
check(winJoin("\\\\server\\share", "a") === "\\\\server\\share\\a", "win32 join UNC");
check(winJoin("a/", "/b") === "a\\b", "win32 join separators");

const cwd = process.cwd();
const winCwd = cwd.replace(/\//g, "\\");
check(winResolve("a") === winCwd + "\\a", "win32 resolve relative");
check(winResolve("C:\\a", "..\\b") === "C:\\b", "win32 resolve absolute");
check(winResolve("D:/a", "C:/b") === "C:\\b", "win32 resolve later drive wins");
check(winResolve("C:") === "C:" + winCwd, "win32 resolve bare drive cwd");

check(winRelative("C:\\a\\b", "C:\\a\\b\\c") === "c", "win32 relative child");
check(winRelative("C:\\a\\b", "C:\\c\\d") === "..\\..\\c\\d", "win32 relative sibling");
check(winRelative("c:\\A\\B", "C:\\a\\b\\c") === "c", "win32 relative case-insensitive");
check(winRelative("C:\\a\\b", "D:\\a\\b") === "D:\\a\\b", "win32 relative other drive");

check(win32.dirname("C:/a") === "C:/", "win32 dirname drive root style");
check(win32.dirname("C:\\a\\b") === "C:\\a", "win32 dirname nested");
check(win32.dirname("\\\\server\\share\\a\\b") === "\\\\server\\share\\a", "win32 dirname UNC");
check(win32.basename("C:a") === "a", "win32 basename drive-relative");
check(win32.basename("C:\\dir\\file.tar.gz", ".gz") === "file.tar", "win32 basename suffix");
check(win32.extname("C:\\dir\\file.tar.gz") === ".gz", "win32 extname");
check(win32.extname("a.") === ".", "win32 extname trailing dot");

const parsed = win32.parse("C:\\dir\\file.tar.gz");
check(parsed.root === "C:\\" && parsed.dir === "C:\\dir" &&
    parsed.base === "file.tar.gz" && parsed.name === "file.tar" &&
    parsed.ext === ".gz", "win32 parse");
check(win32.format({ dir: "C:\\a", name: "b", ext: ".txt" }) === "C:\\a\\b.txt", "win32 format");
check(win32.toNamespacedPath("C:\\a") === "\\\\?\\C:\\a", "win32 toNamespacedPath drive");
check(win32.toNamespacedPath("\\\\server\\share\\a") === "\\\\?\\UNC\\server\\share\\a",
    "win32 toNamespacedPath UNC");

check(path.matchesGlob === pathMatchesGlob, "matchesGlob named export");
check(path._makeLong === pathMakeLong && path._makeLong === path.toNamespacedPath,
    "posix _makeLong alias");
check(pathPosixNamespace.matchesGlob === path.matchesGlob, "node:path/posix matchesGlob");
check(pathPosixNamespace._makeLong === path._makeLong, "node:path/posix _makeLong");
check(win32.matchesGlob === winMatchesGlob, "win32 matchesGlob named export");
check(win32._makeLong === winMakeLong && win32._makeLong === win32.toNamespacedPath,
    "win32 _makeLong alias");

check(pathMatchesGlob("/foo/bar", "/foo/*"), "matchesGlob star");
check(pathMatchesGlob("/foo/bar/baz", "/foo/**"), "matchesGlob globstar");
check(!pathMatchesGlob("/foo/bar", "foo/*"), "matchesGlob absolute");
check(pathMatchesGlob("/foo/a.js", "/foo/*.js"), "matchesGlob extension");
check(pathMatchesGlob("/foo/a.jsx", "/foo/*.@(js|jsx)"), "matchesGlob extglob");
check(pathMatchesGlob("/foo/bar", "/foo/{bar,baz}"), "matchesGlob brace");
check(!pathMatchesGlob("/foo/.hidden", "/foo/*"), "matchesGlob dotfile");
check(pathMatchesGlob("/foo/.hidden", "/foo/.*"), "matchesGlob explicit dotfile");
check(pathMatchesGlob("/foo/a/b/c", "/foo/**/c"), "matchesGlob globstar inner");
check(pathMatchesGlob("/foo/bar/", "/foo/bar"), "matchesGlob trailing path separator");
check(!pathMatchesGlob("/foo/bar", "/foo/bar/"), "matchesGlob trailing pattern separator");
check(winMatchesGlob("C:\\foo\\bar", "C:\\foo\\*"), "win32 matchesGlob separator");
check(winMatchesGlob("C:/foo/bar", "C:/foo/*"), "win32 matchesGlob forward slash");
check(!winMatchesGlob("C:\\","C:\\*"), "win32 matchesGlob root");
check(errorCode(() => path.matchesGlob(1, "/a"), "TypeError") === "ERR_INVALID_ARG_TYPE",
    "matchesGlob path type");
check(errorCode(() => path.matchesGlob("/a", 1), "TypeError") === "ERR_INVALID_ARG_TYPE",
    "matchesGlob pattern type");

// ---------------------------------------------------------------------------
// Buffer
// ---------------------------------------------------------------------------

check(bufferModule.Buffer === NamedBuffer && Buffer === NamedBuffer, "Buffer identity");
check(bufferModule.SlowBuffer === SlowBuffer, "SlowBuffer export identity");
check(SlowBuffer(4).length === 4, "SlowBuffer length");
check(NamedBuffer.allocUnsafeSlow(3).length === 3, "allocUnsafeSlow");
check(NamedBuffer.alloc(1.5).length === 1, "alloc truncates length");
check(errorCode(() => NamedBuffer.alloc(-1), "RangeError") === "ERR_OUT_OF_RANGE",
    "alloc negative length");
check(errorCode(() => NamedBuffer.alloc("3"), "TypeError") === "ERR_INVALID_ARG_TYPE",
    "alloc string length");

const backing = new Uint8Array([9, 1, 2, 3, 9]).buffer;
const view = new DataView(backing, 1, 3);
const fromView = NamedBuffer.from(view);
check(fromView.length === 0, "Buffer.from(DataView) has no indexed elements");
check(NamedBuffer.from(backing, 1, 3).toString("hex") === "010203", "Buffer.from(ArrayBuffer) range");
check(NamedBuffer.byteLength(view) === 3, "Buffer.byteLength(DataView)");

const numeric = NamedBuffer.alloc(8);
check(numeric.writeFloatLE(1.5, 0) === 4, "writeFloatLE return");
check(numeric.readFloatLE(0) === 1.5, "readFloatLE");
check(numeric.writeDoubleBE(-2.25, 0) === 8, "writeDoubleBE return");
check(numeric.readDoubleBE(0) === -2.25, "readDoubleBE");
check(errorCode(() => numeric.readFloatLE(5), "RangeError") === "ERR_OUT_OF_RANGE",
    "readFloatLE bounds");

if (typeof BigInt === "function") {
    const big = NamedBuffer.alloc(8);
    check(big.writeBigInt64LE(1n, 0) === 8, "writeBigInt64LE");
    check(big.readBigInt64LE(0) === 1n, "readBigInt64LE");
    check(big.writeBigUInt64BE(2n ** 63n + 5n, 0) === 8, "writeBigUInt64BE");
    check(big.readBigUInt64BE(0) === 2n ** 63n + 5n, "readBigUInt64BE");
    check(big.writeBigUint64LE(7n, 0) === 8 && big.readBigUint64LE(0) === 7n,
        "BigUint aliases");
    check(errorCode(() => big.writeBigUInt64LE(-1n, 0), "RangeError") === "ERR_OUT_OF_RANGE",
        "BigUInt64 range");
}

const ints = NamedBuffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
check(ints.readUIntLE(0, 3) === 197121, "readUIntLE");
check(ints.readIntLE(0, 3) === 197121, "readIntLE");
check(ints.readUIntBE(0, 3) === 66051, "readUIntBE");
check(ints.readIntBE(0, 3) === 66051, "readIntBE");
check(ints.readUint16LE(0) === 513, "readUint16LE alias");
check(ints.readUint32BE(0) === 16909060, "readUint32BE alias");
const written = NamedBuffer.alloc(6);
check(written.writeUIntLE(0x010203, 0, 3) === 3, "writeUIntLE");
check(written.toString("hex") === "030201000000", "writeUIntLE bytes");
check(written.writeIntBE(-2, 0, 3) === 3, "writeIntBE");
check(written.toString("hex") === "fffffe000000", "writeIntBE bytes");
check(errorCode(() => written.writeUIntLE(0x1000000, 0, 3), "RangeError") === "ERR_OUT_OF_RANGE",
    "writeUIntLE value range");

check(NamedBuffer.from([1, 2]).swap16().toString("hex") === "0201", "swap16");
check(NamedBuffer.from([1, 2, 3, 4]).swap32().toString("hex") === "04030201", "swap32");
check(NamedBuffer.from([1, 2, 3, 4, 5, 6, 7, 8]).swap64().toString("hex") ===
    "0807060504030201", "swap64");
check(errorCode(() => NamedBuffer.from([1]).swap16(), "RangeError") === "ERR_INVALID_BUFFER_SIZE",
    "swap16 size");

const search = NamedBuffer.from("abcabc");
check(search.indexOf("bc") === 1 && search.indexOf("bc", 2) === 4, "Buffer indexOf string");
check(search.indexOf("", 100) === 6 && search.indexOf("", -1) === 5, "Buffer indexOf empty");
check(search.indexOf(98, -2) === 4 && search.indexOf(300) === -1, "Buffer indexOf number");
check(search.indexOf(NamedBuffer.from("ca")) === 2, "Buffer indexOf Buffer");
check(search.lastIndexOf("bc") === 4 && search.lastIndexOf("bc", 3) === 1, "Buffer lastIndexOf");
check(search.lastIndexOf("", 100) === 6 && search.lastIndexOf("", 0) === 0, "Buffer lastIndexOf empty");
check(search.includes("bc") && search.includes(97) && !search.includes("z"), "Buffer includes");
check(errorCode(() => search.indexOf("x", 0, "nope"), "TypeError") === "ERR_UNKNOWN_ENCODING",
    "Buffer indexOf encoding");

// ---------------------------------------------------------------------------
// node:url
// ---------------------------------------------------------------------------

check(typeof URL === "undefined" || url.URL === URL, "node:url shares the URL class");
check(pathToFileURL("/tmp/a b#c?d").href === "file:///tmp/a%20b%23c%3Fd", "pathToFileURL POSIX");
check(pathToFileURL("C:\\foo bar\\baz#x?.txt", { windows: true }).href ===
    "file:///C:/foo%20bar/baz%23x%3F.txt", "pathToFileURL Windows");
check(pathToFileURL("\\\\server\\share\\dir\\file.txt", { windows: true }).href ===
    "file://server/share/dir/file.txt", "pathToFileURL UNC");
check(pathToFileURL("/tmp/a%20b").href === "file:///tmp/a%2520b", "pathToFileURL percent");
check(fileURLToPath("file:///tmp/a%20b") === "/tmp/a b", "fileURLToPath POSIX");
check(fileURLToPath("file://localhost/tmp/x") === "/tmp/x", "fileURLToPath localhost");
check(fileURLToPath("file:///C:/foo%20bar/baz%23x%3F.txt", { windows: true }) ===
    "C:\\foo bar\\baz#x?.txt", "fileURLToPath Windows");
check(fileURLToPath("file://server/share/dir/file.txt", { windows: true }) ===
    "\\\\server\\share\\dir\\file.txt", "fileURLToPath UNC");
check(errorCode(() => fileURLToPath("file://example.com/x"), "TypeError") ===
    "ERR_INVALID_FILE_URL_HOST", "fileURLToPath host");
check(errorCode(() => fileURLToPath("file:///tmp/a%2Fb"), "TypeError") ===
    "ERR_INVALID_FILE_URL_PATH", "fileURLToPath encoded separator");
check(errorCode(() => fileURLToPath("https://example.com/x"), "TypeError") ===
    "ERR_INVALID_URL_SCHEME", "fileURLToPath scheme");

const httpOptions = urlToHttpOptions(new url.URL("http://[::1]:80/x"));
check(httpOptions.hostname === "::1", "urlToHttpOptions IPv6 hostname");
const authOptions = urlToHttpOptions(new url.URL("https://user:pa%20ss@example.com:8443/a?b=1#c"));
check(authOptions.port === 8443 && authOptions.auth === "user:pa ss", "urlToHttpOptions auth");
check(authOptions.path === "/a?b=1", "urlToHttpOptions path");

check(legacyFormat({
    protocol: "https",
    host: "x.com",
    pathname: "/a",
    query: { b: "x y" },
    hash: "h",
}) === "https://x.com/a?b=x%20y#h", "legacy format");
check(legacyResolve("/one/two", "three") === "/one/three", "legacy resolve relative");
check(legacyResolve("https://x.com/a/b", "../d") === "https://x.com/d", "legacy resolve absolute");
check(legacyResolve("a/b", "c") === "a/c", "legacy resolve base-relative");
check(legacyResolve("//x.com/a", "b") === "//x.com/b", "legacy resolve protocol-relative");
const legacy = legacyParse("//example.com/a?b=1", true, true);
check(legacy.slashes === true && legacy.host === "example.com" && legacy.query.b === "1",
    "legacy parse protocol-relative");
const encodedLegacy = legacyParse("a b", true);
check(encodedLegacy.pathname === "a%20b" && encodedLegacy.href === "a%20b",
    "legacy parse path encoding");

// ---------------------------------------------------------------------------
// node:module
// ---------------------------------------------------------------------------

check(module.Module === Module, "Module named export");
check(module.syncBuiltinESMExports === syncBuiltinESMExports, "syncBuiltinESMExports export");
check(Module.createRequire === createRequire, "Module.createRequire");
check(Module.isBuiltin === isBuiltin, "Module.isBuiltin");
check(Module.builtinModules === builtinModules, "Module.builtinModules identity");
check(builtinModules.includes("path/win32"), "builtinModules path/win32");
check(isBuiltin("path/win32") && isBuiltin("node:path/win32"), "isBuiltin path/win32");
check(!isBuiltin("nope"), "isBuiltin unknown");

const require = createRequire(import.meta.url);
check(require("node:path") === path, "createRequire builtin");
check(require("path/win32") === win32, "createRequire path/win32");
check(require("module") === module, "createRequire module identity");
check(require.cache === Module._cache, "Module._cache is require.cache");

const instance = new Module("/tmp/nanojs-module-instance.js");
check(instance.id === "/tmp/nanojs-module-instance.js", "Module constructor id");
check(instance.exports !== null && typeof instance.exports === "object", "Module constructor exports");
check(instance.loaded === false && instance.children.length === 0, "Module constructor state");
instance.filename = "/tmp/nanojs-module-instance.js";
check(instance.require("node:path") === path, "Module#require builtin");
check(Module._resolveFilename("node:path") === "node:path", "Module._resolveFilename builtin");
check(Module._load("node:path") === path, "Module._load builtin");

check(typeof module === "function", "module default export is a function");
check(Module.Module === Module, "Module.Module self reference");
check(_cache === require.cache, "ESM _cache matches require.cache");
check(moduleNamespace._cache === _cache, "ESM namespace _cache identity");
check(moduleNamespace.SourceMap === SourceMap, "ESM namespace SourceMap identity");
check(Module._pathCache !== null && typeof Module._pathCache === "object", "Module._pathCache");
check(Module.prototype.isPreloading === false, "Module#isPreloading");
check("parent" in Module.prototype, "Module#parent");
check(typeof Module.prototype.load === "function", "Module#load");
check(typeof Module.prototype._compile === "function", "Module#_compile");
check(typeof Module.wrap === "function", "Module.wrap");
check(Module.wrap("x = 1") === Module.wrapper[0] + "x = 1" + Module.wrapper[1], "Module.wrap body");
check(Module._extensions[".js"] && Module._extensions[".json"], "Module._extensions entries");
check(typeof Module._debug === "function" && typeof Module._initPaths === "function",
    "Module._debug/_initPaths");
check(typeof Module._preloadModules === "function", "Module._preloadModules");
check(!Object.keys(module).includes("_readPackage"), "internal accessors stay non-enumerable");
check(typeof module._readPackage === "function" && typeof module._stat === "function",
    "Module._readPackage/_stat accessors");

const modulePaths = _nodeModulePaths("/a/b/c");
check(modulePaths.join(",") ===
    "/a/b/c/node_modules,/a/b/node_modules,/a/node_modules,/node_modules",
    "_nodeModulePaths ancestry");
check(_resolveLookupPaths("node:path", null) === null, "_resolveLookupPaths builtin");
check(_findPath("/definitely/not/a/nanojs/module.js", []) === false, "_findPath missing");
check(module._stat("/tmp") === 1 && module._stat("/definitely/not/here") === -2, "_stat file kinds");
check(typeof module._readPackage("/tmp").exists === "boolean", "_readPackage shape");
check(constants.compileCacheStatus.FAILED === 0, "constants.compileCacheStatus");
check(globalPaths === Module.globalPaths && Array.isArray(globalPaths), "globalPaths identity");

const sourceMap = new SourceMap({
    version: 3,
    sources: ["a.ts"],
    names: [],
    mappings: "AAAA;AACA",
});
check(sourceMap.findEntry(1, 0).originalLine === 1, "SourceMap.findEntry");
check(sourceMap.payload.mappings === "AAAA;AACA", "SourceMap.payload");
check(sourceMap.lineLengths === undefined, "SourceMap.lineLengths");
check(findSourceMap("/tmp/nope.js") === undefined, "findSourceMap without maps");
const support = getSourceMapsSupport();
check(support.enabled === false && support.nodeModules === false && support.generatedCode === false,
    "getSourceMapsSupport defaults");
setSourceMapsSupport(true, { nodeModules: true, generatedCode: true });
check(getSourceMapsSupport().enabled && getSourceMapsSupport().generatedCode,
    "setSourceMapsSupport flags");
setSourceMapsSupport(false);

const compileCache = enableCompileCache(path.join(import.meta.dirname, "cache"));
check(compileCache.status === constants.compileCacheStatus.ENABLED, "enableCompileCache status");
check(flushCompileCache() === undefined, "flushCompileCache");
check(path.dirname(getCompileCacheDir()) === compileCache.directory, "getCompileCacheDir");

check(stripTypeScriptTypes("const x: number = 1;") === "const x         = 1;",
    "stripTypeScriptTypes annotation");
check(stripTypeScriptTypes("const o = { a: 1, b: 2 };") === "const o = { a: 1, b: 2 };",
    "stripTypeScriptTypes leaves object literals alone");
check(stripTypeScriptTypes("const x = a ? b : c;") === "const x = a ? b : c;",
    "stripTypeScriptTypes leaves ternaries alone");

const hooks = registerHooks({});
check(typeof hooks.deregister === "function", "registerHooks deregister");
hooks.deregister();
check(typeof module.register === "function" && typeof module.runMain === "function",
    "register/runMain surface");

const originalReadFileSync = fs.readFileSync;
fs.readFileSync = function patchedReadFileSync() {
    return "patched";
};
syncBuiltinESMExports();
check(readFileSync === fs.readFileSync, "syncBuiltinESMExports updates live binding");
fs.readFileSync = originalReadFileSync;
syncBuiltinESMExports();
check(readFileSync === originalReadFileSync, "syncBuiltinESMExports restores binding");

process.stdout.write("node-data-extra-ok\n");
