use super::common::*;

#[test]
fn crypto_prime_constraints_and_invalid_pkcs12() {
    let dir = TempDir::new("crypto-prime");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import {generatePrimeSync,checkPrimeSync,parsePKCS12} from 'node:crypto';
assert.equal(generatePrimeSync(4,{add:15n,rem:13n,bigint:true}),13n);
assert.throws(()=>generatePrimeSync(64,{add:1n<<64n}),{code:'ERR_OUT_OF_RANGE'});
assert.throws(()=>checkPrimeSync(-1n),{code:'ERR_OUT_OF_RANGE'});
assert.throws(()=>parsePKCS12(Buffer.alloc(8),{passphrase:'a\0b'}),{code:'ERR_INVALID_ARG_VALUE'});
assert.throws(()=>parsePKCS12(Buffer.alloc(8)),{code:'ERR_CRYPTO_OPERATION_FAILED'});
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[test]
fn crypto_dh_key_lifecycle() {
    let dir = TempDir::new("crypto-dh");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import {getDiffieHellman,createDiffieHellman,createECDH} from 'node:crypto';
const peer=getDiffieHellman('modp14');const local=createDiffieHellman(peer.getPrime(),2);
const first=local.generateKeys();assert.deepEqual(first,local.generateKeys());
local.setPrivateKey(Buffer.from([1,2,3,4]));assert.deepEqual(local.getPublicKey(),first);
const next=local.generateKeys();assert.notDeepEqual(next,first);
assert.deepEqual(local.computeSecret(peer.generateKeys()),peer.computeSecret(next));
const ec=createECDH('secp256k1');const original=ec.generateKeys();
assert.throws(()=>ec.setPrivateKey(Buffer.alloc(32)));assert.deepEqual(ec.getPublicKey(),original);
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[test]
fn crypto_encrypted_key_roundtrip() {
    let dir = TempDir::new("crypto-encrypted");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import {generateKeyPairSync,createPrivateKey,sign,verify,encapsulate,decapsulate} from 'node:crypto';
const kem=generateKeyPairSync('ml-kem-768');const packet=encapsulate(kem.publicKey);
const restored=createPrivateKey({key:kem.privateKey.export({format:'raw-seed'}),format:'raw-seed',asymmetricKeyType:'ml-kem-768'});
assert.equal(packet.sharedKey.length,32);
assert.deepEqual(decapsulate(restored,packet.ciphertext),packet.sharedKey);
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:1024});
const jwk=privateKey.export({format:'jwk'});
assert.throws(()=>createPrivateKey({key:{...jwk,p:'AQAB'},format:'jwk'}),{code:'ERR_CRYPTO_INVALID_JWK'});
const ec=generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey;
const parameters='-----BEGIN EC PARAMETERS-----\nBggqhkjOPQMBBw==\n-----END EC PARAMETERS-----\n';
assert(ec.equals(createPrivateKey(parameters+ec.export({type:'sec1',format:'pem'}))));
const key=privateKey.export({type:'pkcs8',format:'pem',cipher:'aes-256-cbc',passphrase:'pass'});
assert.throws(()=>createPrivateKey({key,passphrase:'wrong'}));
const msg=Buffer.from('signed');
assert.throws(()=>verify('sha256',msg,publicKey,1),{code:'ERR_INVALID_ARG_TYPE',message:/string or an instance of ArrayBuffer/});
const bytes=msg.buffer.slice(msg.byteOffset,msg.byteOffset+msg.length);
const signature=sign('sha256',bytes,privateKey);assert(verify('sha256',bytes,publicKey,signature.buffer.slice(signature.byteOffset,signature.byteOffset+signature.length)));
const {createSign}=await import('node:crypto');
const pss=generateKeyPairSync('rsa-pss',{modulusLength:1024,hashAlgorithm:'sha256',saltLength:16});
assert.throws(()=>createSign('sha1').sign({key:pss.privateKey,saltLength:8}),/pss saltlen too small/);
assert.equal(SubtleCrypto.supports('deriveBits',{name:'Argon2id',memory:8,parallelism:1,nonce:Buffer.alloc(8),passes:1,version:20},32),false);
const signed=sign('sha256',msg,{key,passphrase:'pass',padding:6,saltLength:16});
assert(verify('sha256',msg,{key:structuredClone(publicKey),padding:6,saltLength:16},signed));
assert(!verify('sha256',msg,{key:publicKey,padding:6,saltLength:20},signed));
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[test]
fn webcrypto_derivation_and_key_slots() {
    let dir = TempDir::new("webcrypto-derive");
    let entry=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
const {subtle}=crypto;
const name='MLKEM768-X25519';
const pair=await subtle.generateKey(name,true,['encapsulateBits','decapsulateBits']);
const packet=await subtle.encapsulateBits(name,pair.publicKey);
assert.deepEqual(await subtle.decapsulateBits(name,structuredClone(pair.privateKey),packet.ciphertext),packet.sharedKey);
const key=await subtle.importKey('raw',Buffer.from('password'),'PBKDF2',false,['deriveBits']);
const params={name:'PBKDF2',iterations:1,salt:Buffer.from('salt'),hash:'SHA-256'};
key.algorithm.name='HMAC';key.usages.push('deriveKey');
const copy=structuredClone(key);
assert.equal(copy.algorithm.name,'PBKDF2');
assert.deepEqual(copy.usages,['deriveBits']);
assert.equal(Buffer.from(await subtle.deriveBits(params,copy,128)).toString('hex'),'120fb6cffcf8b32c43e7225256c4f837');
await assert.rejects(subtle.deriveKey(params,key,{name:'AES-GCM',length:128},true,['encrypt']),{name:'InvalidAccessError'});
await assert.rejects(subtle.digest.call({},'SHA-256',Buffer.alloc(0)),{code:'ERR_INVALID_THIS'});
assert.equal(SubtleCrypto.supports('digest','ſha-256'),false);
assert.equal(Buffer.from(await subtle.digest({name:'TurboSHAKE128',outputLength:256,domainSeparation:7},new Uint8Array())).toString('hex'),'5a223ad30b3b8c66a243048cfced430f54e7529287d15150b973133adfac6a2f');

"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[test]
fn crypto_digest_streams_and_kdf_options() {
    let dir = TempDir::new("crypto-digest");
    let entry=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
import {createCipheriv,createHash,createMac,hash,randomFillSync,argon2Sync,scryptSync} from 'node:crypto';
import {Transform} from 'node:stream';
const cipher=createCipheriv('aes-128-cbc',Buffer.alloc(16),Buffer.alloc(16));
assert(cipher instanceof Transform);
assert.equal(cipher.update(Buffer.alloc(16)).toString('hex'),'66e94bd4ef8a2c3b884cfa59ca342b2e');
assert.equal(cipher.final().length,16);
assert.throws(()=>cipher.final(),{code:'ERR_CRYPTO_INVALID_STATE'});
const digest=createHash('shake128',{outputLength:8}).update('abc');
assert(digest instanceof Transform);
const mac=createMac('cmac',Buffer.from('2b7e151628aed2a6abf7158809cf4f3c','hex'),{cipher:'aes-128-cbc'});
assert.equal(mac.final('hex'),'bb1d6929e95937287fa37d129b756746');
assert.throws(()=>mac.final(),{code:'ERR_CRYPTO_MAC_FINALIZED'});
assert.equal(digest.copy().digest().length,16);
assert.equal(digest.digest('hex'),'5881092dd818bf5c');
assert.equal(hash('shake128','abc',{outputLength:0}),'');
const view=new Uint16Array(4);Object.defineProperty(view,'byteLength',{value:4096});
assert.throws(()=>randomFillSync(view,4,1),{code:'ERR_OUT_OF_RANGE'});
assert.equal(scryptSync('','',4,{cost:16,maxmem:2**52}).toString('hex'),'e2b18837');
assert.equal(argon2Sync('argon2id',{message:'test',nonce:'12345678',memory:32,parallelism:1,passes:1,tagLength:16,associatedData:'abc'}).toString('hex'),'22babab978e094af344c11e60f0c5200');
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "async-io")]
#[test]
fn http_header_predicates_and_options() {
    let dir = TempDir::new("http-header-predicates");
    let entry = dir.write("entry.mjs", r#"
import assert from 'node:assert/strict';
import { isValidHeaderName, isValidHeaderValue } from 'node:http';
assert.equal(isValidHeaderName('a:b'), false);
assert.equal(isValidHeaderName('x-valid'), true);
assert.equal(isValidHeaderValue(Symbol()), false);
assert.equal(isValidHeaderValue('a\x01'), false);
assert.equal(isValidHeaderValue('a\x01', {httpValidation: 'relaxed'}), true);
assert.equal(isValidHeaderValue('a\n', {httpValidation: 'relaxed'}), false);
assert.throws(() => isValidHeaderValue('x', {httpValidation:'bad'}), {
    code: 'ERR_INVALID_ARG_VALUE',
    message: "The property 'options.httpValidation' must be one of: 'strict', 'relaxed'. Received 'bad'",
});
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[test]
fn node_argument_diagnostics() {
    let dir = TempDir::new("node-argument-diagnostics");
    let entry = dir.write("entry.mjs", r#"
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { Buffer } from 'node:buffer';
const topic = channel('diagnostics');
for (const [value, description] of [
    [Symbol('x'), 'type symbol (Symbol(x))'],
    [1n, 'type bigint (1n)'],
    [-0, 'type number (-0)'],
    [Object.create(null), '[Object: null prototype] {}'],
    ["a'b", `type string ("a'b")`],
    ['x'.repeat(30), `type string ('${'x'.repeat(25)}...')`],
]) {
    assert.throws(() => topic.subscribe(value), {
        code: 'ERR_INVALID_ARG_TYPE',
        message: `The "subscription" argument must be of type function. Received ${description}`,
    });
}
assert.throws(() => Buffer.alloc(8).readUIntLE(0, 2 ** 36), {
    code: 'ERR_OUT_OF_RANGE',
    message: 'The value of "byteLength" is out of range. It must be >= 1 and <= 6. Received 68_719_476_736',
});
"#);
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[cfg(all(feature = "node", not(feature = "async-io")))]
#[test]
fn node_module_introspection_omits_disabled_builtins() {
    let dir = TempDir::new("node-module-disabled");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { builtinModules, isBuiltin } from "node:module";
import fs, * as esmFs from "node:fs";
for (const name of Object.keys(esmFs)) {
    if (name === 'lchmodSync' && process.platform !== 'darwin') {
        if (esmFs[name] !== undefined || fs[name] !== undefined) throw new Error('unexpected lchmodSync implementation');
    } else if (esmFs[name] === undefined) throw new Error("undefined fs export " + name);
}
for (const key of ["cp", "readv", "writev", "watchFile", "ReadStream", "openAsBlob"]) {
    if (key in esmFs || key in fs) throw new Error("disabled fs API " + key);
}
for (const name of ["fs/promises", "timers", "timers/promises", "_http_common"]) {
    if (builtinModules.includes(name)) throw new Error("listed disabled builtin: " + name);
    if (isBuiltin(name)) throw new Error("reported disabled builtin: " + name);
}
if (!builtinModules.includes("module") || !isBuiltin("module")) throw new Error("module missing");
if (!isBuiltin("fs") || !isBuiltin("node:path") || !isBuiltin("path/posix")) {
    throw new Error("enabled builtin missing");
}
process.stdout.write("module-node-only-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "module-node-only-ok");
}

#[cfg(all(feature = "winter-tc", feature = "node"))]
#[test]
fn unsupported_node_builtin_is_an_error() {
    let dir = TempDir::new("unsupported");
    let entry = dir.write(
        "entry.mjs",
        "try { await import('node:missing-builtin'); } catch (error) { console.log('blocked'); }\n",
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "blocked");
}

#[cfg(all(feature = "node", not(feature = "async-io")))]
#[test]
fn node_https_is_unavailable_without_async_io() {
    let dir = TempDir::new("node-https-disabled");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { builtinModules, createRequire, isBuiltin } from "node:module";
if (isBuiltin("https") || isBuiltin("node:https")) throw new Error("https reported as available");
if (builtinModules.includes("https") || builtinModules.includes("node:https")) throw new Error("https listed in builtinModules");
const require = createRequire(import.meta.url);
let cjsError;
try {
    require("node:https");
} catch (error) {
    cjsError = error;
}
if (!cjsError || cjsError.code !== "ERR_NANOJS_UNAVAILABLE") throw new Error("CJS https should fail with a feature error");
let esmError;
try {
    await import("node:https");
} catch (error) {
    esmError = error;
}
if (!esmError) throw new Error("ESM https import should fail without async-io");
process.stdout.write("https-disabled-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(
        output.status.success(),
        "node-https-disabled stderr: {}",
        stderr(&output)
    );
    assert_eq!(stdout(&output).trim(), "https-disabled-ok");
}

#[cfg(all(feature = "node", not(feature = "async-io")))]
#[test]
fn node_async_only_builtins_are_absent() {
    let dir = TempDir::new("node-async-only-disabled");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { builtinModules, createRequire, isBuiltin } from "node:module";
const require = createRequire(import.meta.url);
const disabled = ["http", "https", "http2", "tls", "dns", "dns/promises", "net", "tty", "fs/promises", "child_process", "cluster", "timers", "dgram", "worker_threads"];
for (const name of disabled) {
    if (isBuiltin(name) || isBuiltin("node:" + name)) throw new Error(name + " reported available");
    if (builtinModules.includes(name) || builtinModules.includes("node:" + name)) throw new Error(name + " listed");
    let error;
    try { require("node:" + name); } catch (caught) { error = caught; }
    if (!error || error.code !== "ERR_NANOJS_UNAVAILABLE") throw new Error(name + " should fail with a feature error: " + (error && error.code));
}
for (const name of ["v8", "vm", "async_hooks", "zlib", "readline", "path/win32", "console", "constants", "diagnostics_channel", "perf_hooks", "querystring", "readline/promises", "string_decoder", "stream/consumers", "stream/web", "util/types"]) {
    if (!isBuiltin(name) || !builtinModules.includes(name)) throw new Error(name + " should be available");
    if (typeof require("node:" + name) !== "object") throw new Error(name + " should load");
}
for (const name of ["node:sqlite", "node:test", "node:sea"]) {
    const bare = name.slice("node:".length);
    if (isBuiltin(bare) || builtinModules.includes(bare)) throw new Error(bare + " must require node: prefix");
    if (!isBuiltin(name) || !builtinModules.includes(name)) throw new Error(name + " should be available");
}
if (typeof require("node:sqlite") !== "object") throw new Error("node:sqlite should load");
if (typeof require("node:test") !== "function") throw new Error("node:test should be callable");
process.stdout.write("node-async-only-disabled-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(
        output.status.success(),
        "node-async-only-disabled stderr: {}",
        stderr(&output)
    );
    assert_eq!(stdout(&output).trim(), "node-async-only-disabled-ok");
}

#[test]
fn node_builtin_alias_and_esm_identity() {
    let dir = TempDir::new("node-identity");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { builtinModules, createRequire, isBuiltin } from "node:module";
const require = createRequire(import.meta.url);
const specs = [
    "assert", "assert/strict", "async_hooks", "buffer", "child_process", "cluster", "console",
    "constants", "crypto", "dgram", "diagnostics_channel", "dns", "dns/promises",
    "domain", "events", "fs", "fs/promises", "http", "http2", "https", "module", "net",
    "os", "path", "path/posix", "path/win32", "perf_hooks", "process",
    "querystring", "readline", "readline/promises", "stream",
    "stream/consumers", "stream/promises", "stream/web", "string_decoder",
    "timers",
    "timers/promises", "tty", "url", "util", "util/types", "sys", "v8", "vm",
    "worker_threads", "zlib",
];
const samples = {
    "node:domain": ["create", "createDomain", "Domain"],
    "node:cluster": ["Worker", "fork", "disconnect", "setupPrimary"],
    "node:http2": ["connect", "createServer"],
    "node:zlib": ["gzipSync", "createGzip"],
    "node:dns": ["lookup", "Resolver"],
    "node:dns/promises": ["resolve", "Resolver"],
    "node:readline": ["createInterface", "Interface"],
    "node:readline/promises": ["createInterface", "Readline"],
    "node:tty": ["isatty", "ReadStream"],
    "node:vm": ["createContext", "Script", "compileFunction", "constants"],
    "node:async_hooks": [
        "AsyncLocalStorage",
        "createHook",
        "executionAsyncResource",
        "asyncWrapProviders",
    ],
    "node:console": ["log", "Console"],
    "node:constants": ["O_RDONLY", "SIGTERM"],
    "node:diagnostics_channel": ["channel", "subscribe"],
    "node:perf_hooks": ["performance", "PerformanceObserver"],
    "node:querystring": ["parse", "stringify"],
    "node:dgram": ["createSocket", "Socket", "_createSocketHandle"],
    "node:worker_threads": ["Worker", "isMainThread", "BroadcastChannel", "postMessageToThread"],
    "node:string_decoder": ["StringDecoder"],
    "node:stream/consumers": ["text", "buffer"],
    "node:stream/web": ["ReadableStream", "WritableStream"],
    "node:sea": ["isSea", "getAsset", "getRawAsset", "getAssetAsBlob", "getAssetKeys"],
    "node:sqlite": ["DatabaseSync", "StatementSync", "Session", "backup"],
    "node:test": ["test", "describe"],
    "node:util/types": ["isDate", "isPromise"],
    "node:v8": ["getHeapStatistics", "getHeapSnapshot", "serialize", "promiseHooks", "Serializer"],
    "node:module": ["Module", "syncBuiltinESMExports"],
    "node:buffer": ["SlowBuffer"],
    "node:path": ["join", "win32", "posix"],
};
for (const bare of specs) {
    const enabled = isBuiltin(bare);
    if (!enabled) continue;
    const spec = "node:" + bare;
    if (require(bare) !== require(spec)) throw new Error("CJS alias identity: " + bare);
    const namespace = await import(spec);
    if (spec === "node:test") {
        if (namespace.default !== require(spec).test) throw new Error("ESM default identity: " + spec);
    } else if (namespace.default !== require(spec)) {
        throw new Error("ESM default identity: " + spec);
    }
    for (const name of samples[spec] || []) {
        if (namespace[name] !== require(spec)[name]) throw new Error("named export identity: " + spec + "." + name);
    }
    if (!builtinModules.includes(bare)) throw new Error("builtinModules missing: " + bare);
}
for (const [bare, prefixed] of [["test", "node:test"], ["sqlite", "node:sqlite"], ["sea", "node:sea"]]) {
    if (isBuiltin(bare) || builtinModules.includes(bare)) throw new Error("bare alias should be absent: " + bare);
    if (typeof process.getBuiltinModule(bare) !== "undefined") throw new Error("getBuiltinModule accepted " + bare);
    if (!isBuiltin(prefixed) || !builtinModules.includes(prefixed)) throw new Error("missing prefix-only builtin: " + prefixed);
    if (typeof require(prefixed) !== (bare === "test" ? "function" : "object")) throw new Error("CJS prefix-only load: " + prefixed);
    let requireError;
    try { require(bare); } catch (error) { requireError = error; }
    if (!requireError) throw new Error("bare require unexpectedly loaded: " + bare);
    let importError;
    try { await import(bare); } catch (error) { importError = error; }
    if (!importError) throw new Error("bare import unexpectedly loaded: " + bare);
    await import(prefixed);
}
if (require("node:fs") !== require("fs") || !isBuiltin("fs")) throw new Error("ordinary fs alias changed");
const path = require("node:path");
if (require("node:path/posix") !== path.posix) throw new Error("path/posix canonical identity");
if (path !== (process.platform === "win32" ? path.win32 : path.posix)) throw new Error("platform path identity");
if (path.win32 !== require("node:path/win32")) throw new Error("path.win32 identity");
if (path.win32.posix !== path.posix || path.posix.win32 !== path.win32) throw new Error("path cross links");
if ((await import("node:path/posix")).default !== path.posix) throw new Error("node:path/posix facade");
if (typeof path.win32.join !== "function" || path.win32.sep !== "\\") throw new Error("win32 behavior");
process.stdout.write("builtin-identity-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "builtin-identity-ok");
}

#[test]
fn native_builtin_facades_and_lazy_loading() {
    let dir = TempDir::new("builtin-records");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { createRequire, isBuiltin, builtinModules, syncBuiltinESMExports } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import * as posix from "path/posix";
const require = createRequire(import.meta.url);
function check(ok, message) { if (!ok) throw new Error(message); }
const proc = await import("node:process");
check(proc.default === process && process instanceof require("node:events"), "process emitter");
check(Object.prototype.toString.call(process) === "[object process]", "process tag");
check(!("on" in proc) && !Object.hasOwn(process, "on"), "inherited event methods");
for (const key of ["envSnapshot", "_memoryUsage", "__njs_platform_extended", "setExitCode"]) {
    check(!(key in process), "private process operation: " + key);
}
check(fs.default.F_OK === fs.constants.F_OK && !("F_OK" in fs), "legacy access flags");
check(require.resolve.paths("node:fs") === null, "builtin lookup paths");
check(Array.isArray(require.resolve.paths("./file")), "relative lookup paths");
function throws(fn, code) {
    let error;
    try { fn(); } catch (e) { error = e; }
    check(error?.code === code, code + " got " + error);
}
for (const id of [undefined, null, {}, 123, new String("fs")]) {
    throws(() => require(id), "ERR_INVALID_ARG_TYPE");
    throws(() => require.resolve(id), "ERR_INVALID_ARG_TYPE");
    throws(() => process.getBuiltinModule(id), "ERR_INVALID_ARG_TYPE");
}
throws(() => require(""), "ERR_INVALID_ARG_VALUE");
throws(() => require("node:unknown"), "ERR_UNKNOWN_BUILTIN_MODULE");
check(!isBuiltin('internal/async_context_frame'), 'exposed private frame');
throws(() => require("node:internal/async_context_frame"), "ERR_UNKNOWN_BUILTIN_MODULE");
throws(() => require.resolve("node:unknown"), "MODULE_NOT_FOUND");
let unknown;
try { await import("node:unknown"); } catch (error) { unknown = error; }
check(unknown?.code === "ERR_UNKNOWN_BUILTIN_MODULE", "unknown ESM builtin");
check(Object.getPrototypeOf(fs) === null && !Object.isExtensible(fs), "namespace object");
check(Object.prototype.toString.call(fs) === "[object Module]", "module tag");
check(require("assert").name === "ok", "assert function name");
const types = require("util/types");
const stream = require("stream");
check(stream._isUint8Array === types.isUint8Array &&
    stream._isArrayBufferView === types.isArrayBufferView, "stream type helpers");
if (isBuiltin("https")) {
    const https = require("https");
    check(Object.keys(https).sort().join() === "Agent,Server,createServer,get,globalAgent,request",
        "HTTPS public surface");
    const net = require("net");
    check(net.connect === net.createConnection, "net.connect identity");
    const timers = require("timers");
    check(timers.clearTimeout !== timers.clearInterval, "timer identities");
}
check(Object.isFrozen(builtinModules), "mutable builtin list");
check(path !== posix && path.posix === posix.default, "alias namespace");
check(fs === await import("fs"), "fs namespace");
check(fs.default === process.getBuiltinModule("fs"), "fs object");
for (const name of ["__njs_register_builtin", "__njs_get_builtin", "__njs_try_builtin",
                    "__njs_register_esm_exports", "__njs_finalize_builtins",
                    "__njs_codec", "__njs_url", "__njs_node_bridge", "__njs_util_internal",
                    "__njs_web_streams", "__njs_cjs_cache", "__njs_node_constants",
                    "__njs_is_crypto_key", "__njs_crypto_key_state", "__njs_crypto_key_from_handle"]) {
    check(!(name in globalThis), "leaked " + name);
}
for (const name of ["njs:internal/registry.js", "njs:internal/node/crypto.js"]) {
    let denied = false;
    try { await import(name); } catch { denied = true; }
    check(denied, "internal module exposed");
}
check(isBuiltin("node:sqlite") && builtinModules.includes("node:sqlite"), "missing sqlite");
check(!require("util/types").isKeyObject({}), "key object brand");
check(!process.moduleLoadList.includes("NativeModule crypto"), "brand check loaded crypto");
const loads = () => process.moduleLoadList.filter(s => s === "NativeModule sqlite").length;
check(require.resolve("node:sqlite") === "node:sqlite", "resolve sqlite");
check(loads() === 0, "introspection loaded sqlite");
let jobRan = false;
Promise.resolve().then(() => { jobRan = true; });
const sqlite = require("node:sqlite");
check(!jobRan, "require pumped the Promise queue");
const crypto = require("crypto");
check(crypto.getDiffieHellman === crypto.createDiffieHellmanGroup, "crypto factory identity");
check(sqlite === (await import("node:sqlite")).default && loads() === 1, "duplicate sqlite");
const test = require("node:test");
test.test = () => {};
const ns = await import("node:test");
check(ns.default === test && ns.test === test.test, "callable default");
const original = fs.readFileSync;
const obj = fs.default;
obj.readFileSync = () => 123;
obj.newKey = 1;
check(fs.readFileSync === original, "premature update");
syncBuiltinESMExports();
check(fs.readFileSync === obj.readFileSync && !("newKey" in fs), "sync");
const proto = Object.getPrototypeOf(obj);
Object.setPrototypeOf(obj, { readFileSync: original });
delete obj.readFileSync;
syncBuiltinESMExports();
check("readFileSync" in fs && fs.readFileSync === undefined, "inherited export");
Object.setPrototypeOf(obj, proto);
obj.readFileSync = original;
syncBuiltinESMExports();
check(fs.readFileSync === original, "restore");
const sentinel = new Error("get");
Object.defineProperty(obj, "readFileSync", { configurable: true, get() { throw sentinel; } });
let thrown;
try { syncBuiltinESMExports(); } catch (error) { thrown = error; }
check(thrown === sentinel, "sync swallowed getter exception");
Object.defineProperty(obj, "readFileSync", { configurable: true, value: original });
const { runInThisContext } = require("node:vm");
let rejected = false;
try {
    await runInThisContext('import("./registry.js")', { filename: "njs:internal/test.js" });
} catch { rejected = true; }
check(rejected, "vm filename exposed internal imports");
const cjs = new (require("node:module").Module)();
cjs._compile('module.exports = import("./registry.js")', "njs:internal/test.cjs");
rejected = false;
try { await cjs.exports; } catch { rejected = true; }
check(rejected, "CommonJS filename exposed internal imports");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[test]
fn punycode_handles_labels_and_unpaired_surrogates() {
    let dir = TempDir::new("punycode");
    let entry=dir.write("entry.mjs",r#"
import p,{decode,encode,ucs2,toASCII,toUnicode} from 'node:punycode';
import a from 'node:assert/strict';
a.equal(p,process.getBuiltinModule('punycode'));
a.equal(encode('日本語'),'wgv71a119e');
a.equal(decode('maana-pta'),'mañana');
a.equal(toASCII('user@例。com'),'user@xn--fsq.com');
a.equal(toUnicode('xn--Maana-pta.com'),'mañana.com');
a.equal(ucs2.encode(ucs2.decode('a\ud800𩸽')),'a\ud800𩸽');
a.equal(decode(encode('\ud800')),'\ud800');
a.throws(()=>decode('x'),{name:'RangeError',message:'Invalid input'});
a.throws(()=>decode('99999999999'),{name:'RangeError',message:'Overflow: input needs wider integers to process'});
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
    assert!(stderr(&out).contains("[DEP0040]"));
}

#[test]
fn url_error_codes_and_legacy_constructors() {
    run_node_fixture(
        "url-errors",
        r#"
import assert from 'node:assert/strict';
import { URL, URLSearchParams, fileURLToPath, parse, domainToASCII } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { Deflate } from 'node:zlib';
for (const fn of [() => new URL(), () => URL.parse(), () => URL.canParse(), () => domainToASCII(),
    () => new URLSearchParams().append('x'), () => new URLSearchParams().get()]) {
    assert.throws(fn, {code:'ERR_MISSING_ARGS'});
}
assert.throws(() => URL.prototype.toJSON.call({href:'fake'}), TypeError);
assert.throws(() => Reflect.get(URL.prototype, 'searchParams', {}), TypeError);
const parsed = URL.parse('https://example.org/');
assert.throws(() => { parsed.hash = Symbol(); }, TypeError);
parsed.searchParams.set('k', 'v');
assert.equal(parsed.href, 'https://example.org/?k=v');
assert.throws(() => URLSearchParams.prototype.entries.call({}), {code:'ERR_INVALID_THIS'});
assert.throws(() => new URLSearchParams([['a']]), {code:'ERR_INVALID_TUPLE'});
assert.throws(() => parse(3), {code:'ERR_INVALID_ARG_TYPE'});
const input = new URL("file:///a%2Fb");
assert.throws(() => fileURLToPath(input), e => e.code === 'ERR_INVALID_FILE_URL_PATH' && e.input === input);
assert.equal(Buffer('abc').toString(), 'abc');
assert(Buffer(3) instanceof Buffer);
const obj = {};
StringDecoder.call(obj);
assert.equal(obj.encoding, 'utf8');
const zip = Deflate();
assert(zip instanceof Deflate);
zip.destroy();
"#,
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn crypto_key_algorithm_uses_own_properties() {
    run_node_fixture(
        "CryptoKey private algorithm",
        r#"
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
const key=await webcrypto.subtle.generateKey({name:'AES-GCM',length:128},true,['encrypt']);
Object.defineProperty(Object.prototype,'publicExponent',{configurable:true,get(){throw Error('inherited exponent')}});
try{
 for(const k of [key,structuredClone(key)])assert(!Object.hasOwn(k.algorithm,'publicExponent'));
}finally{
 delete Object.prototype.publicExponent;
}
"#,
    );
}

#[cfg(feature = "node")]
#[test]
fn legacy_url_rejects_control_characters_in_ip_literals() {
    run_node_fixture(
        "legacy host validation",
        r#"
import url from 'node:url';
import assert from 'node:assert/strict';
const input='http://[::1\0]:123/';
assert.throws(()=>url.parse(input),{code:'ERR_INVALID_URL',input});
assert.equal(url.parse('http://[::1]:123/').hostname,'::1');
"#,
    );
}

#[test]
fn legacy_bindings_and_aliases() {
    let dir = TempDir::new("legacy-bindings");
    let entry = dir.write("entry.mjs", r#"
import assert from "node:assert/strict";
import {createRequire, isBuiltin, builtinModules} from "node:module";
const require = createRequire(import.meta.url);
for (const name of ["__proto__", "constructor", "fs", "njs:native/runtime"])
    assert.throws(()=>process.binding(name), /No such module/);
const b = process.binding("constants");
assert(Object.isFrozen(b));
assert.equal(process.binding("constants"), b);
for (const id of ["os","fs","crypto","zlib"]) assert.equal(b[id], require(id).constants);
assert.equal(b.fs.S_IFMT, require("constants").S_IFMT);
for (const k of ["kMaxLength","kStringMaxLength"]) assert.equal(process.binding("buffer")[k],require("buffer")[k]);
const uv = process.binding("uv");
assert.equal(uv.errname(uv.UV_ENOENT),"ENOENT");
assert.deepEqual(uv.getErrorMap(),require("util").getSystemErrorMap());
for (const key of ["Readable","Writable","Duplex","Transform","PassThrough"]) {
    const name = "_stream_"+key.toLowerCase();
    const value = require(name);
    assert.equal(value,require("stream")[key]);
    assert.equal((await import("node:"+name)).default,value);
    if(key==="Readable") assert.equal(typeof value.prototype.map,"function");
}
for (const id of ["agent","client","incoming","outgoing","server"]) {
    const name = "_http_"+id;
    assert.equal(isBuiltin(name),isBuiltin("http"));
    assert.equal(builtinModules.includes(name),isBuiltin("http"));
    if(!isBuiltin(name)) continue;
    const value = require(name);
    assert.equal((await import("node:"+name)).default,value);
    for(const key of Object.keys(value)) if (!key.startsWith("read")) assert.equal(value[key],require("http")[key]);
    if(id==="agent"){
        const old = value.globalAgent;
        value.globalAgent = new value.Agent();
        assert.equal(require("http").globalAgent,value.globalAgent);
        require("http").globalAgent = old;
        assert.equal(value.globalAgent,old);
    }
}
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "async-io")]
#[test]
fn http_invalid_transfer_reports_the_header_boundary_after_request() {
    let dir = TempDir::new("http-transfer-encoding");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import http from 'node:http';
import { duplexPair } from 'node:stream';
import { once } from 'node:events';

for (const split of [false, true]) {
    const [client, peer] = duplexPair();
    const events = [];
    const server = http.createServer((req, res) => {
        events.push('request');
        req.on('data', () => assert.fail('invalid body delivered'));
        req.on('end', () => assert.fail('invalid request completed'));
    });
    const head = 'POST / HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: gzip\r\n\r\n';
    const offset = split ? head.length - 2 : 0;
    const last = head.slice(offset) + 'abc';
    server.on('clientError', (error, socket) => {
        events.push(error.code);
        assert.equal(error.bytesParsed, head.length - offset);
        assert.equal(error.rawPacket.toString(), last);
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    });
    server.emit('connection', peer);
    const ended = once(client, 'end');
    client.resume();
    if (split) client.write(head.slice(0, offset));
    client.write(last);
    await ended;
    assert.deepEqual(events, ['request', 'HPE_INVALID_TRANSFER_ENCODING']);
    client.destroy();
}
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "async-io")]
#[test]
fn http_agent_contract_and_invalid_transfer() {
    let dir = TempDir::new("http-agent-contract");
    let entry=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import Stream from 'node:stream';
import {once} from 'node:events';
let count=0;
const server=http.createServer((req,res)=>{count++;assert(res instanceof Stream);res.end('ok')});
server.listen(0,'127.0.0.1');await once(server,'listening');
const opts={host:'127.0.0.1',port:server.address().port};
const optsSeen=[];
let freed=0;
const agent={keepAlive:true,addRequest(req,opts){
 const socket=net.connect(opts);
 for(const key of ['setNoDelay','setKeepAlive']) {
   const original=socket[key];
   socket[key]=function(...args){optsSeen.push(key);return original.apply(this,args)};
 }
 socket.once('free',()=>{freed++;socket.destroy()});
 process.nextTick(()=>req.onSocket(socket));
}};
const req=http.get({...opts,agent},res=>res.resume());
assert(req instanceof Stream);
req.setNoDelay().setSocketKeepAlive(true,1);
await once(req,'close');
assert.equal(freed,1);
assert(optsSeen.includes('setNoDelay')&&optsSeen.includes('setKeepAlive'));
await new Promise(resolve=>{assert.equal(req.write('late',e=>{assert.equal(e.code,'ERR_STREAM_DESTROYED');resolve()}),false)});
const raw=net.connect(opts);raw.resume();
raw.write('POST / HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: gzip\r\n\r\n');
await once(raw,'close');
// The request handler runs before the parser reports the invalid final coding.
assert.equal(count,2);
const pool=new http.Agent({maxSockets:1});
const a=http.get({...opts,agent:pool});a.on('error',()=>{});
const b=http.get({...opts,agent:pool});const failed=once(b,'error');
pool.destroy();assert.equal((await failed)[0].code,'ECONNRESET');
assert.deepEqual(Object.keys(pool.requests),[]);
server.close();
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "async-io")]
#[test]
fn http_proxy_and_ordered_upgrade() {
    let dir = TempDir::new("http-proxy");
    let entry=dir.write("entry.mjs",r#"
import http from 'node:http';
import net from 'node:net';
import assert from 'node:assert/strict';
import {once} from 'node:events';
let seen;
const proxy=http.createServer((req,res)=>{seen=req.url;res.end('ok')});
proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
const old=http.globalAgent;
const restore=http.setGlobalProxyFromEnv({HTTP_PROXY:'http://127.0.0.1:'+proxy.address().port});
const req=http.get('http://example.invalid/path?q=1',res=>res.resume());
await once(req,'close');
assert.equal(seen,'http://example.invalid:80/path?q=1');
http.globalAgent.destroy();restore();assert.equal(http.globalAgent,old);
proxy.close();
const server=http.createServer((req,res)=>setImmediate(()=>res.end('first')));
server.on('upgrade',(req,socket,head)=>socket.end('second:'+head.toString()));
server.listen(0,'127.0.0.1');await once(server,'listening');
const client=net.connect(server.address().port,'127.0.0.1');
let data='';client.on('data',b=>data+=b);
client.write('GET / HTTP/1.1\r\nHost: x\r\n\r\nGET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: demo\r\n\r\nextra');
await once(client,'end');
assert(data.includes('first') && data.endsWith('second:extra'),data);
server.close();
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "async-io")]
#[test]
fn websocket_deflate_fragments() {
    let dir = TempDir::new("ws-deflate");
    let file=dir.write("main.mjs",r#"
import http from 'node:http';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {createHash} from 'node:crypto';
const server=http.createServer();
server.on('upgrade',(req,socket)=>{
    assert.equal(req.headers['x-demo'],'yes');
    assert.match(req.headers['sec-websocket-extensions'],/permessage-deflate/);
    const accept=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: '+accept+'\r\nSec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover\r\n\r\n');
    const body=zlib.deflateRawSync('hello',{finishFlush:zlib.constants.Z_SYNC_FLUSH}).subarray(0,-4);
    socket.write(Buffer.concat([Buffer.from([65,1,body[0],128,body.length-1]),body.subarray(1)]));
    socket.once('data',frame=>{
        assert.equal(frame[0],193);
        socket.end(Buffer.from([136,2,3,232]));
    });
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const ws=new WebSocket('ws://127.0.0.1:'+server.address().port,{headers:{'X-Demo':'yes'}});
await new Promise((resolve,reject)=>{
 ws.onmessage=e=>{assert.equal(e.data,'hello');assert.equal(ws.extensions,'permessage-deflate');ws.send('hey')};
 ws.onerror=()=>reject(Error('compression failed'));
 ws.onclose=e=>e.code===1000?resolve():reject(Error('close'));
});
server.close();
"#);
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "async-io")]
#[test]
fn https_tunnel_agent_requires_tls() {
    let dir = TempDir::new("https-tunnel");
    let file=dir.write("entry.mjs",r#"
import http from 'node:http';
import https from 'node:https';
import assert from 'node:assert/strict';
import {once} from 'node:events';
class Tunnel extends http.Agent {
    addRequest(req,opts){
        assert.equal(opts.port,443);
        assert.equal(opts.secureEndpoint,true);
        req.onSocket({destroy(){}});
    }
}
assert.throws(()=>https.get('https://example.invalid/',{agent:new http.Agent()}),{code:'ERR_INVALID_PROTOCOL'});
const req=https.get('https://example.invalid/',{agent:new Tunnel()});
assert.equal((await once(req,'error'))[0].code,'ERR_INVALID_PROTOCOL');
"#);
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "async-io")]
#[test]
fn websocket_bounded_inflate() {
    let dir = TempDir::new("ws-inflate");
    let file=dir.write("entry.mjs",r#"
import http from 'node:http';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import z from 'node:zlib';
import {createHash} from 'node:crypto';
const data=Buffer.alloc(4096,65);
const raw=z.deflateRawSync(data,{finishFlush:z.constants.Z_SYNC_FLUSH});
assert.throws(()=>z.inflateRawSync(raw,{maxOutputLength:128,finishFlush:z.constants.Z_SYNC_FLUSH}),{code:'ERR_BUFFER_TOO_LARGE'});
const part=z.gzipSync(data);
assert.equal(z.gunzipSync(part,{maxOutputLength:4096}).length,4096);
assert.throws(()=>z.gunzipSync(Buffer.concat([part,part]),{maxOutputLength:4096}),{code:'ERR_BUFFER_TOO_LARGE'});
const server=http.createServer();
server.on('upgrade',(req,socket)=>{
 const accept=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
 socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: '+accept+'\r\nSec-WebSocket-Extensions: permessage-deflate; server_max_window_bits=12\r\n\r\n');
 const body=raw.subarray(0,-4);
 socket.write(Buffer.concat([Buffer.from([194,body.length]),body]));
 socket.on('end',()=>socket.end());
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const ws=new WebSocket('ws://127.0.0.1:'+server.address().port,{maxPayload:128});
let opened=false,failed=false;
await new Promise((resolve,reject)=>{
 ws.onopen=()=>opened=true;
 ws.onmessage=()=>reject(Error('oversize compressed message delivered'));
 ws.onerror=()=>failed=true;
 ws.onclose=e=>e.code===1006?resolve():reject(Error('close'));
});
assert(opened && failed);server.close();
"#);
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
}
