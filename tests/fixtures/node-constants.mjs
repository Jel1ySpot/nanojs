import constants, * as namespace from "node:constants";
import legacyConstants, { ENOENT as BARE_ENOENT } from "constants";
import {
    ENOENT,
    ENGINE_METHOD_ALL,
    O_RDWR,
    OPENSSL_VERSION_NUMBER,
    RSA_PKCS1_PADDING,
    SIGTERM,
    SSL_OP_NO_TLSv1_3,
    S_IRUSR,
    TLS1_3_VERSION,
    defaultCipherList,
    defaultCoreCipherList,
} from "node:constants";
import moduleModule, { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import crypto from "node:crypto";

function check(condition, message) {
    if (!condition) throw new Error(message);
}

const require = createRequire(import.meta.url);
const required = require("node:constants");
const bareRequired = require("constants");

// CJS, bare ESM, and node: ESM all share one object.
check(constants === required, "ESM default differs from require('node:constants')");
check(required === bareRequired, "require('constants') differs from node:constants");
check(legacyConstants === constants, "bare ESM default differs from node:constants");
check(namespace.default === constants, "namespace default differs from the CJS object");
check(Object.isFrozen(constants), "legacy constants object must be frozen");
check(moduleModule.isBuiltin("constants"), "constants must be a builtin");
check(moduleModule.isBuiltin("node:constants"), "node:constants must be a builtin");
check(moduleModule.builtinModules.includes("constants"), "builtinModules must include constants");
check(ENOENT === 2 && BARE_ENOENT === 2, "named ENOENT export");
check(O_RDWR === 2, "named O_RDWR export");
check(SIGTERM === 15, "named SIGTERM export");
check(S_IRUSR === 0o400, "named S_IRUSR export");
check(RSA_PKCS1_PADDING === 1, "named RSA_PKCS1_PADDING export");
check(ENGINE_METHOD_ALL === 0xffff, "named ENGINE_METHOD_ALL export");
check(SSL_OP_NO_TLSv1_3 === 0x20000000, "named SSL_OP_NO_TLSv1_3 export");
check(TLS1_3_VERSION === 0x304, "named TLS1_3_VERSION export");
check(
    typeof defaultCipherList === "string" &&
        defaultCipherList === defaultCoreCipherList,
    "named default cipher list exports",
);

// Every property of the CommonJS object is also a live named ESM export.
const keys = Object.keys(constants);
for (const name of keys) {
    check(name in namespace, "missing named export: " + name);
    check(namespace[name] === constants[name], "named export mismatch: " + name);
}
check(
    Object.keys(namespace).length === keys.length + 1,
    "namespace should contain every named export plus default",
);

// Linux libc values (the supported host ABI).
check(constants.ENOENT === 2, "ENOENT");
check(constants.EACCES === 13, "EACCES");
check(constants.EAGAIN === 11 && constants.EWOULDBLOCK === constants.EAGAIN, "EAGAIN/EWOULDBLOCK");
check(constants.ENOTSUP === constants.EOPNOTSUPP, "ENOTSUP/EOPNOTSUPP");
check(constants.ECONNREFUSED === 111, "ECONNREFUSED");
check(constants.SIGKILL === 9, "SIGKILL");
check(constants.SIGTERM === 15, "SIGTERM");
check(constants.SIGIOT === constants.SIGABRT, "SIGIOT/SIGABRT");
check(constants.SIGPOLL === constants.SIGIO, "SIGPOLL/SIGIO");
check(constants.PRIORITY_NORMAL === 0, "PRIORITY_NORMAL");
check(constants.PRIORITY_HIGHEST === -20, "PRIORITY_HIGHEST");
check(constants.RTLD_LAZY === 1, "RTLD_LAZY");
check(constants.RTLD_NOW === 2, "RTLD_NOW");
check(constants.RTLD_GLOBAL === 256, "RTLD_GLOBAL");
check(constants.RTLD_LOCAL === 0, "RTLD_LOCAL");
check(constants.RTLD_DEEPBIND === 8, "RTLD_DEEPBIND");

// Filesystem table: shared values come straight from fs.constants.
for (const name of [
    "O_RDONLY",
    "O_WRONLY",
    "O_RDWR",
    "O_CREAT",
    "O_EXCL",
    "O_TRUNC",
    "O_APPEND",
    "O_SYNC",
    "O_DSYNC",
    "O_DIRECT",
    "O_NONBLOCK",
    "O_NOFOLLOW",
    "S_IFMT",
    "S_IFREG",
    "S_IFDIR",
    "S_IFLNK",
    "F_OK",
    "R_OK",
    "W_OK",
    "X_OK",
    "COPYFILE_EXCL",
    "COPYFILE_FICLONE",
    "COPYFILE_FICLONE_FORCE",
]) {
    check(constants[name] === fs.constants[name], "fs.constants mismatch: " + name);
}

check(constants.O_NOATIME === 0o1000000, "O_NOATIME");
check(constants.S_IRWXU === 0o700, "S_IRWXU");
check(constants.S_IRUSR === 0o400, "S_IRUSR");
check(constants.S_IWUSR === 0o200, "S_IWUSR");
check(constants.S_IXUSR === 0o100, "S_IXUSR");
check(constants.S_IRWXG === 0o070, "S_IRWXG");
check(constants.S_IRGRP === 0o040, "S_IRGRP");
check(constants.S_IWGRP === 0o020, "S_IWGRP");
check(constants.S_IXGRP === 0o010, "S_IXGRP");
check(constants.S_IRWXO === 0o007, "S_IRWXO");
check(constants.S_IROTH === 0o004, "S_IROTH");
check(constants.S_IWOTH === 0o002, "S_IWOTH");
check(constants.S_IXOTH === 0o001, "S_IXOTH");

check(constants.UV_FS_SYMLINK_DIR === 1, "UV_FS_SYMLINK_DIR");
check(constants.UV_FS_SYMLINK_JUNCTION === 2, "UV_FS_SYMLINK_JUNCTION");
check(constants.UV_DIRENT_UNKNOWN === 0, "UV_DIRENT_UNKNOWN");
check(constants.UV_DIRENT_FILE === 1, "UV_DIRENT_FILE");
check(constants.UV_DIRENT_DIR === 2, "UV_DIRENT_DIR");
check(constants.UV_DIRENT_BLOCK === 7, "UV_DIRENT_BLOCK");
check(constants.UV_FS_O_FILEMAP === 0, "UV_FS_O_FILEMAP");
check(constants.UV_FS_COPYFILE_EXCL === 1, "UV_FS_COPYFILE_EXCL");
check(constants.UV_FS_COPYFILE_FICLONE === 2, "UV_FS_COPYFILE_FICLONE");
check(constants.UV_FS_COPYFILE_FICLONE_FORCE === 4, "UV_FS_COPYFILE_FICLONE_FORCE");

// Signals already exposed by node:os must agree with the legacy object.
for (const [name, value] of Object.entries(os.constants.signals)) {
    check(constants[name] === value, "os.constants signal mismatch: " + name);
}

// Node exposes libuv's priority ABI values.  The existing os.constants table
// is left untouched and currently differs for two of them.
check(constants.PRIORITY_LOW === 19, "PRIORITY_LOW");
check(constants.PRIORITY_BELOW_NORMAL === 10, "PRIORITY_BELOW_NORMAL");
check(constants.PRIORITY_NORMAL === 0, "PRIORITY_NORMAL");
check(constants.PRIORITY_ABOVE_NORMAL === -7, "PRIORITY_ABOVE_NORMAL");
check(constants.PRIORITY_HIGH === -14, "PRIORITY_HIGH");
check(constants.PRIORITY_HIGHEST === -20, "PRIORITY_HIGHEST");

// Crypto values come from the live node:crypto table.
for (const [name, value] of Object.entries(crypto.constants)) {
    check(constants[name] === value, "crypto.constants mismatch: " + name);
}
check(crypto.constants.RSA_PKCS1_PSS_PADDING === 6, "crypto PSS padding");
check(constants.RSA_PSS_SALTLEN_AUTO === -2, "RSA_PSS_SALTLEN_AUTO");

// OpenSSL constants are part of Node's legacy table even though nanojs uses
// ring/rustls.  The values follow the OpenSSL 3.x ABI Node 24 reports.
check(
    OPENSSL_VERSION_NUMBER === constants.OPENSSL_VERSION_NUMBER,
    "named OPENSSL_VERSION_NUMBER export",
);
check(OPENSSL_VERSION_NUMBER >= 0x30000000, "OPENSSL_VERSION_NUMBER must describe OpenSSL 3.x");
const openssl = Object.getOwnPropertyDescriptor(process.versions, "openssl");
check(
    openssl?.enumerable && openssl.configurable && !openssl.writable,
    "process.versions.openssl descriptor",
);
const opensslVersion = [
    OPENSSL_VERSION_NUMBER >>> 28,
    (OPENSSL_VERSION_NUMBER >>> 20) & 0xff,
    (OPENSSL_VERSION_NUMBER >>> 4) & 0xff,
].join(".");
check(openssl.value === opensslVersion, "process.versions.openssl must match OPENSSL_VERSION_NUMBER");
check(constants.SSL_OP_ALL === 0x80000850, "SSL_OP_ALL");
check(constants.SSL_OP_CRYPTOPRO_TLSEXT_BUG === 0x80000000, "SSL_OP_CRYPTOPRO_TLSEXT_BUG");
check(constants.SSL_OP_NO_SSLv2 === 0, "SSL_OP_NO_SSLv2");
check(constants.SSL_OP_NO_TLSv1 === 0x4000000, "SSL_OP_NO_TLSv1");
check(constants.SSL_OP_NO_TLSv1_1 === 0x10000000, "SSL_OP_NO_TLSv1_1");
check(constants.SSL_OP_NO_TLSv1_2 === 0x8000000, "SSL_OP_NO_TLSv1_2");
check(constants.SSL_OP_NO_TLSv1_3 === 0x20000000, "SSL_OP_NO_TLSv1_3");
check(constants.ENGINE_METHOD_ALL === 0xffff, "ENGINE_METHOD_ALL");
check(constants.ENGINE_METHOD_NONE === 0, "ENGINE_METHOD_NONE");
check(constants.ENGINE_METHOD_EC === 0x800, "ENGINE_METHOD_EC");
check(constants.DH_CHECK_P_NOT_PRIME === 1, "DH_CHECK_P_NOT_PRIME");
check(constants.DH_CHECK_P_NOT_SAFE_PRIME === 2, "DH_CHECK_P_NOT_SAFE_PRIME");
check(constants.DH_UNABLE_TO_CHECK_GENERATOR === 4, "DH_UNABLE_TO_CHECK_GENERATOR");
check(constants.DH_NOT_SUITABLE_GENERATOR === 8, "DH_NOT_SUITABLE_GENERATOR");
check(constants.RSA_SSLV23_PADDING === 2, "RSA_SSLV23_PADDING");
check(constants.RSA_NO_PADDING === 3, "RSA_NO_PADDING");
check(constants.RSA_PKCS1_OAEP_PADDING === 4, "RSA_PKCS1_OAEP_PADDING");
check(constants.RSA_X931_PADDING === 5, "RSA_X931_PADDING");
check(constants.TLS1_VERSION === 0x301, "TLS1_VERSION");
check(constants.TLS1_1_VERSION === 0x302, "TLS1_1_VERSION");
check(constants.TLS1_2_VERSION === 0x303, "TLS1_2_VERSION");
check(constants.TLS1_3_VERSION === 0x304, "TLS1_3_VERSION");
check(constants.POINT_CONVERSION_COMPRESSED === 2, "POINT_CONVERSION_COMPRESSED");
check(constants.POINT_CONVERSION_UNCOMPRESSED === 4, "POINT_CONVERSION_UNCOMPRESSED");
check(constants.POINT_CONVERSION_HYBRID === 6, "POINT_CONVERSION_HYBRID");
check(constants.defaultCipherList === constants.defaultCoreCipherList, "default cipher lists agree");
check(
    constants.defaultCipherList.includes("TLS_AES_256_GCM_SHA384"),
    "default cipher list names a TLS 1.3 suite",
);

// zlib and libuv-only values are still not part of Node's legacy object.
for (const name of ["Z_NO_FLUSH", "UV_UDP_REUSEADDR"]) {
    check(!(name in constants), "unexpected legacy constant: " + name);
}

// The mode bits are usable with the real filesystem, not just numbers.
const temp = fs.mkdtempSync(os.tmpdir() + "/njs-constants-");
try {
    const file = temp + "/mode.txt";
    const fd = fs.openSync(
        file,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        constants.S_IRUSR | constants.S_IWUSR,
    );
    fs.closeSync(fd);
    check(
        (fs.statSync(file).mode & constants.S_IFMT) === constants.S_IFREG,
        "S_IFMT/S_IFREG did not identify a regular file",
    );
    fs.chmodSync(file, constants.S_IRUSR);
    check(
        (fs.statSync(file).mode & 0o777) === constants.S_IRUSR,
        "S_IRUSR did not apply through chmodSync",
    );
    fs.chmodSync(file, constants.S_IRWXU);
    check(
        (fs.statSync(file).mode & 0o777) === constants.S_IRWXU,
        "S_IRWXU did not apply through chmodSync",
    );
} finally {
    fs.rmSync(temp, { recursive: true, force: true });
}

process.stdout.write("node-constants ok\n");
