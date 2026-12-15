// OpenSSL 3 compatibility values shared by process and crypto.constants.
const major = 3;
const minor = 6;
const patch = 5;
export const OPENSSL_VERSION = `${major}.${minor}.${patch}`;
export const OPENSSL_VERSION_NUMBER = (major << 28) | (minor << 20) | (patch << 4);
