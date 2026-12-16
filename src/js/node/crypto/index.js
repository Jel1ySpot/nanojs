import runtime from "njs:native/runtime";
import native from "njs:native/crypto";
import { codedError, invalidArgType } from "../errors.js";
import { DEFAULT_CIPHER_LIST } from "../cipher_list.js";
import { crypto as webcrypto } from "../../webcrypto.js";
import { encapsulate, decapsulate } from "./kem.js";
import { parsePKCS12 } from "./pkcs12.js";
import { Hash, Hmac, createHash, createHmac, hash, getHashes, timingSafeEqual } from "./hash.js";
import { getMacs, createMac } from "./mac.js";
import {
    randomBytes,
    randomFillSync,
    randomFill,
    randomUUID,
    randomUUIDv7,
    randomInt,
    checkPrimeSync,
    checkPrime,
    generatePrimeSync,
    generatePrime,
} from "./random.js";
import {
    pbkdf2Sync,
    pbkdf2,
    hkdfSync,
    hkdf,
    scryptSync,
    scrypt,
    argon2Sync,
    argon2,
} from "./kdf.js";
import {
    Cipheriv,
    Decipheriv,
    createCipheriv,
    createDecipheriv,
    getCiphers,
    getCipherInfo,
} from "./cipher.js";
import {
    KeyObject,
    createSecretKey,
    generateKeySync,
    generateKey,
    createPrivateKey,
    createPublicKey,
    generateKeyPairSync,
    generateKeyPair,
    getCurves,
} from "./keys.js";
import {
    sign,
    verify,
    Sign,
    Verify,
    createSign,
    createVerify,
    publicEncrypt,
    privateDecrypt,
    privateEncrypt,
    publicDecrypt,
} from "./sign.js";
import {
    DiffieHellman,
    DiffieHellmanGroup,
    createDiffieHellman,
    createDiffieHellmanGroup,
    ECDH,
    createECDH,
    diffieHellman,
} from "./dh.js";
import { X509Certificate, Certificate } from "./x509.js";

function secureHeapUsed() {
    return native.secureHeapUsed();
}
function getFips() {
    return native.getFips();
}
function setFips(value) {
    native.setFips(!!value);
}
function setEngine(id) {
    if (typeof id !== "string") {
        throw invalidArgType("id", "of type string", id);
    }
    throw codedError("ERR_CRYPTO_ENGINE_UNKNOWN", 'Engine "' + id + '" was not found');
}

const crypto = {};

crypto.createHash = createHash;
crypto.createHmac = createHmac;
crypto.randomBytes = randomBytes;
crypto.randomFill = randomFill;
crypto.randomFillSync = randomFillSync;
crypto.randomInt = randomInt;
crypto.randomUUID = randomUUID;
crypto.randomUUIDv7 = randomUUIDv7;
crypto.pbkdf2 = pbkdf2;
crypto.pbkdf2Sync = pbkdf2Sync;
crypto.hkdf = hkdf;
crypto.hkdfSync = hkdfSync;
crypto.scrypt = scrypt;
crypto.scryptSync = scryptSync;
crypto.argon2 = argon2;
crypto.argon2Sync = argon2Sync;
crypto.checkPrime = checkPrime;
crypto.checkPrimeSync = checkPrimeSync;
crypto.generatePrime = generatePrime;
crypto.generatePrimeSync = generatePrimeSync;
crypto.createCipheriv = createCipheriv;
crypto.createDecipheriv = createDecipheriv;
crypto.Cipheriv = Cipheriv;
crypto.Decipheriv = Decipheriv;
crypto.getCiphers = getCiphers;
crypto.getCipherInfo = getCipherInfo;
crypto.getHashes = getHashes;
crypto.getCurves = getCurves;
crypto.getMacs = getMacs;
crypto.createMac = createMac;
crypto.hash = hash;
crypto.timingSafeEqual = timingSafeEqual;
crypto.KeyObject = KeyObject;
crypto.createSecretKey = createSecretKey;
crypto.generateKey = generateKey;
crypto.generateKeySync = generateKeySync;
crypto.createPrivateKey = createPrivateKey;
crypto.createPublicKey = createPublicKey;
crypto.sign = sign;
crypto.verify = verify;
crypto.createSign = createSign;
crypto.createVerify = createVerify;
crypto.Hash = Hash;
crypto.Hmac = Hmac;
crypto.Sign = Sign;
crypto.Verify = Verify;
crypto.Certificate = Certificate;
crypto.X509Certificate = X509Certificate;
crypto.DiffieHellman = DiffieHellman;
crypto.DiffieHellmanGroup = DiffieHellmanGroup;
crypto.createDiffieHellman = createDiffieHellman;
crypto.createDiffieHellmanGroup = createDiffieHellmanGroup;
crypto.getDiffieHellman = createDiffieHellmanGroup;
crypto.ECDH = ECDH;
crypto.createECDH = createECDH;
crypto.diffieHellman = diffieHellman;
crypto.publicEncrypt = publicEncrypt;
crypto.privateDecrypt = privateDecrypt;
crypto.privateEncrypt = privateEncrypt;
crypto.publicDecrypt = publicDecrypt;
crypto.getFips = getFips;
crypto.setFips = setFips;
crypto.setEngine = setEngine;
crypto.secureHeapUsed = secureHeapUsed;
crypto.generateKeyPairSync = generateKeyPairSync;
crypto.generateKeyPair = generateKeyPair;
crypto.encapsulate = encapsulate;
crypto.decapsulate = decapsulate;
crypto.parsePKCS12 = parsePKCS12;
crypto.constants = Object.freeze({
    OPENSSL_VERSION_NUMBER: runtime.opensslVersionNumber,
    SSL_OP_ALL: 0x80000850,
    SSL_OP_ALLOW_NO_DHE_KEX: 0x400,
    SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION: 0x40000,
    SSL_OP_CIPHER_SERVER_PREFERENCE: 0x400000,
    SSL_OP_CISCO_ANYCONNECT: 0x8000,
    SSL_OP_COOKIE_EXCHANGE: 0x2000,
    SSL_OP_CRYPTOPRO_TLSEXT_BUG: 0x80000000,
    SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS: 0x800,
    SSL_OP_LEGACY_SERVER_CONNECT: 0x4,
    SSL_OP_NO_COMPRESSION: 0x20000,
    SSL_OP_NO_ENCRYPT_THEN_MAC: 0x80000,
    SSL_OP_NO_QUERY_MTU: 0x1000,
    SSL_OP_NO_RENEGOTIATION: 0x40000000,
    SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION: 0x10000,
    SSL_OP_NO_SSLv2: 0x0,
    SSL_OP_NO_SSLv3: 0x2000000,
    SSL_OP_NO_TICKET: 0x4000,
    SSL_OP_NO_TLSv1: 0x4000000,
    SSL_OP_NO_TLSv1_1: 0x10000000,
    SSL_OP_NO_TLSv1_2: 0x8000000,
    SSL_OP_NO_TLSv1_3: 0x20000000,
    SSL_OP_PRIORITIZE_CHACHA: 0x200000,
    SSL_OP_TLS_ROLLBACK_BUG: 0x800000,
    ENGINE_METHOD_RSA: 0x1,
    ENGINE_METHOD_DSA: 0x2,
    ENGINE_METHOD_DH: 0x4,
    ENGINE_METHOD_RAND: 0x8,
    ENGINE_METHOD_EC: 0x800,
    ENGINE_METHOD_CIPHERS: 0x40,
    ENGINE_METHOD_DIGESTS: 0x80,
    ENGINE_METHOD_PKEY_METHS: 0x200,
    ENGINE_METHOD_PKEY_ASN1_METHS: 0x400,
    ENGINE_METHOD_ALL: 0xffff,
    ENGINE_METHOD_NONE: 0x0,
    DH_CHECK_P_NOT_SAFE_PRIME: 0x2,
    DH_CHECK_P_NOT_PRIME: 0x1,
    DH_UNABLE_TO_CHECK_GENERATOR: 0x4,
    DH_NOT_SUITABLE_GENERATOR: 0x8,
    RSA_PKCS1_PADDING: 1,
    RSA_SSLV23_PADDING: 2,
    RSA_NO_PADDING: 3,
    RSA_PKCS1_OAEP_PADDING: 4,
    RSA_X931_PADDING: 5,
    RSA_PKCS1_PSS_PADDING: 6,
    RSA_PSS_SALTLEN_DIGEST: -1,
    RSA_PSS_SALTLEN_MAX_SIGN: -2,
    RSA_PSS_SALTLEN_AUTO: -2,
    defaultCoreCipherList: DEFAULT_CIPHER_LIST,
    TLS1_VERSION: 0x301,
    TLS1_1_VERSION: 0x302,
    TLS1_2_VERSION: 0x303,
    TLS1_3_VERSION: 0x304,
    POINT_CONVERSION_COMPRESSED: 2,
    POINT_CONVERSION_UNCOMPRESSED: 4,
    POINT_CONVERSION_HYBRID: 6,
    defaultCipherList: runtime.tlsCiphers ?? DEFAULT_CIPHER_LIST,
});
crypto.webcrypto = webcrypto;
Object.defineProperty(crypto, "subtle", {
    configurable: false,
    enumerable: true,
    get: () => webcrypto.subtle,
});
crypto.getRandomValues = function getRandomValues(array) {
    return webcrypto.getRandomValues(array);
};
let legacyRandomBytes = randomBytes;
Object.defineProperties(crypto, {
    prng: {
        configurable: true,
        enumerable: false,
        get: () => legacyRandomBytes,
        set: (value) => {
            legacyRandomBytes = value;
        },
    },
    pseudoRandomBytes: {
        configurable: true,
        enumerable: false,
        get: () => legacyRandomBytes,
        set: (value) => {
            legacyRandomBytes = value;
        },
    },
    rng: {
        configurable: true,
        enumerable: false,
        get: () => legacyRandomBytes,
        set: (value) => {
            legacyRandomBytes = value;
        },
    },
    fips: {
        configurable: false,
        enumerable: false,
        get: getFips,
        set: setFips,
    },
});

export default crypto;
