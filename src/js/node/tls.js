import { codedError } from "./errors.js";
import native from "njs:native/tls";
import { createSecureContext, SecureContext, defaults } from "./tls/context.js";
import { TLSSocket, connect } from "./tls/socket.js";
import { Server, createServer } from "./tls/server.js";
import {
    getCACertificates,
    setDefaultCACertificates,
    checkServerIdentity,
    convertALPNProtocols,
} from "./tls_helpers.js";
function getCiphers() {
    return native
        ._cipherSuites()
        .map((name) => name.toLowerCase())
        .sort();
}

function getCertificateCompressionAlgorithms() {
    throw codedError(
        "ERR_NANOJS_UNSUPPORTED",
        "OpenSSL certificate compression discovery is unavailable"
    );
}

const tls = {
    CLIENT_RENEG_LIMIT: 3,
    CLIENT_RENEG_WINDOW: 600,
    ...defaults,
    DEFAULT_ECDH_CURVE: "auto",
    getCiphers,
    getCertificateCompressionAlgorithms,
    get rootCertificates() {
        return getCACertificates("bundled");
    },
    getCACertificates,
    setDefaultCACertificates,
    convertALPNProtocols,
    checkServerIdentity,
    connect: connect,
    createServer: createServer,
    createSecureContext: createSecureContext,
    TLSSocket: TLSSocket,
    Server: Server,
    SecureContext: SecureContext,
};

export default tls;
