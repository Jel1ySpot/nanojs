import tls, {
    CLIENT_RENEG_LIMIT, CLIENT_RENEG_WINDOW, DEFAULT_CIPHERS, DEFAULT_ECDH_CURVE,
    getCiphers, getCertificateCompressionAlgorithms, checkServerIdentity,
    convertALPNProtocols, rootCertificates, getCACertificates, setDefaultCACertificates,
    DEFAULT_MAX_VERSION,
    DEFAULT_MIN_VERSION,
    Server,
    TLSSocket,
    connect,
    createSecureContext,
    createServer,
} from "node:tls";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import net from "node:net";
import { duplexPair } from "node:stream";

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(message + ": expected " + String(expected) + ", received " + String(actual));
    }
}

function eventOnce(emitter, name, timeout = 5000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error("timed out waiting for " + name));
        }, timeout);
        function cleanup() {
            clearTimeout(timer);
            emitter.removeListener(name, onEvent);
            if (name !== "error") emitter.removeListener("error", onError);
        }
        function onEvent(...args) {
            cleanup();
            resolve(args);
        }
        function onError(error) {
            cleanup();
            reject(error);
        }
        emitter.once(name, onEvent);
        if (name !== "error") emitter.once("error", onError);
    });
}

function closeOnce(emitter) {
    return new Promise((resolve) => emitter.once("close", resolve));
}

function eventualError(emitter, timeout = 5000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            emitter.removeListener("error", onError);
            reject(new Error("timed out waiting for error"));
        }, timeout);
        function onError(error) {
            clearTimeout(timer);
            resolve(error);
        }
        emitter.once("error", onError);
    });
}

function listen(server, ...args) {
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(...args, () => {
            server.removeListener("error", reject);
            resolve();
        });
    });
}

function close(server) {
    return new Promise((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
    });
}

function readExactly(socket, length, timeout = 5000) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let received = 0;
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error("timed out waiting for " + length + " bytes, received " + received));
        }, timeout);
        function cleanup() {
            clearTimeout(timer);
            socket.removeListener("data", onData);
            if (timeout !== 0) socket.removeListener("error", onError);
        }
        function onData(chunk) {
            chunks.push(chunk);
            received += chunk.length;
            if (received < length) return;
            cleanup();
            resolve(Buffer.concat(chunks).subarray(0, length));
        }
        function onError(error) {
            cleanup();
            reject(error);
        }
        socket.on("data", onData);
        socket.once("error", onError);
    });
}

const ca = readFileSync(process.argv[2], "utf8");
const cert = readFileSync(process.argv[3], "utf8");
const key = readFileSync(process.argv[4], "utf8");
const require = createRequire(import.meta.url);

function identityTests() {
    assertEqual(require("tls"), tls, "CJS tls identity");
    assertEqual(require("node:tls"), tls, "CJS node:tls identity");
    assertEqual(tls.connect, connect, "named connect identity");
    assertEqual(tls.createServer, createServer, "named createServer identity");
    assertEqual(tls.createSecureContext, createSecureContext, "named createSecureContext identity");
    assertEqual(tls.TLSSocket, TLSSocket, "named TLSSocket identity");
    assertEqual(tls.Server, Server, "named Server identity");
    assertEqual(DEFAULT_MIN_VERSION, "TLSv1.2", "DEFAULT_MIN_VERSION");
    assertEqual(DEFAULT_MAX_VERSION, "TLSv1.3", "DEFAULT_MAX_VERSION");
    assert(TLSSocket.prototype instanceof net.Socket, "TLSSocket extends net.Socket");
    assert(Server.prototype instanceof net.Server, "Server extends net.Server");
}

function helperTests() {
    const throws = (fn, code) => {
        let seen;
        try { fn(); } catch (error) { seen = error.code; }
        assertEqual(seen, code, "TLS error");
    };
    assertEqual(CLIENT_RENEG_LIMIT, 3, "renegotiation limit");
    assertEqual(CLIENT_RENEG_WINDOW, 600, "renegotiation window");
    assertEqual(DEFAULT_ECDH_CURVE, "auto", "default curve");
    assertEqual(DEFAULT_CIPHERS, require("crypto").constants.defaultCoreCipherList, "cipher defaults");
    assert(getCiphers().includes("tls_aes_128_gcm_sha256"), "TLS 1.3 suite");
    assert(getCiphers() !== getCiphers(), "cipher list mutation isolation");
    const algorithms = getCertificateCompressionAlgorithms();
    assert(Array.isArray(algorithms), "certificate compression");
    assert(algorithms !== getCertificateCompressionAlgorithms(), "compression list mutation isolation");
    for (const algorithm of algorithms) tls.createSecureContext({certificateCompression: [algorithm]});
    const out = {};
    convertALPNProtocols(["h2", "é"], out);
    assertEqual(out.ALPNProtocols.toString("hex"), "02683202c3a9", "ALPN byte lengths");
    const source = new Uint8Array([0, 2, 104, 50]);
    convertALPNProtocols(new DataView(source.buffer, 1), out);
    source[2] = 0;
    assertEqual(out.ALPNProtocols.toString("hex"), "026832", "ALPN copy");
    throws(() => convertALPNProtocols([""], out), "ERR_INVALID_ARG_VALUE");
    throws(() => convertALPNProtocols(["é".repeat(128)], out), "ERR_OUT_OF_RANGE");
    throws(() => convertALPNProtocols(Buffer.from([2, 1]), out), "ERR_INVALID_ARG_VALUE");
    const peer = {
        subject: { CN: "other.test" },
        subjectaltname: 'DNS:*.example.test, IP Address:0:0:0:0:0:0:0:1, URI:"https://x, DNS:bad.test"',
    };
    assertEqual(checkServerIdentity("WWW.EXAMPLE.TEST.", peer), undefined, "wildcard");
    assertEqual(checkServerIdentity("::1", peer), undefined, "IPv6 SAN");
    assertEqual(checkServerIdentity("foo", { subject: { CN: ["bar", "foo"] } }), undefined, "CN");
    for (const host of ["other.test", "bad.test", "example.test", "foo.bar.example.test", "127.0.0.1"]) {
        const error = checkServerIdentity(host, peer);
        assert(error?.code === "ERR_TLS_CERT_ALTNAME_INVALID" && error.host === host &&
            error.cert === peer && error.reason, "SAN mismatch: " + host);
    }
    throws(() => checkServerIdentity("x", { subjectaltname: 'DNS:"bad' }), "ERR_TLS_CERT_ALTNAME_FORMAT");
    assertEqual(getCACertificates("bundled"), rootCertificates, "bundled root identity");
    assert(rootCertificates.length > 0 && Object.isFrozen(rootCertificates), "frozen roots");
    assert(rootCertificates[0].startsWith("-----BEGIN CERTIFICATE-----"), "root PEM");
    assert(Object.isFrozen(getCACertificates("extra")), "extras");
    throws(() => getCACertificates("unknown"), "ERR_INVALID_ARG_VALUE");
    throws(() => getCACertificates(null), "ERR_INVALID_ARG_TYPE");
    throws(() => setDefaultCACertificates([1]), "ERR_INVALID_ARG_TYPE");
    const before = getCACertificates();
    throws(() => setDefaultCACertificates(["invalid"]), "ERR_CRYPTO_OPERATION_FAILED");
    assertEqual(getCACertificates(), before, "invalid update is atomic");
}

function contextTests() {
    const raw = new net.Socket();
    const wrapped = new TLSSocket(raw);
    assert(wrapped.encrypted, "TLS wraps unconnected sockets");
    wrapped.destroy();
    let error = null;
    try {
        createSecureContext({ cert: "not a certificate", key });
    } catch (caught) {
        error = caught;
    }
    assert(error !== null, "invalid certificate PEM must throw");

    assert(createSecureContext({ ca: "not a certificate" }) instanceof tls.SecureContext, "non-certificate CA input adds no roots");
}

async function echoServerTest() {
    let accepted = 0;
    const sockets = [];
    const server = createServer({
        cert,
        key,
        ALPNProtocols: ["h2", "http/1.1"],
    }, (socket) => {
        accepted += 1;
        sockets.push(socket);
        socket.on("error", () => {});
        socket.on("data", (chunk) => socket.write(Buffer.concat([Buffer.from("echo:"), chunk])));
        socket.on("end", () => socket.end());
    });
    server.on("tlsClientError", () => {});
    await listen(server, 0, "127.0.0.1");
    const port = server.address().port;

    const client = connect({
        port,
        host: "localhost",
        ca: Buffer.from(ca),
        ALPNProtocols: ["http/1.1"],
    });
    client.write("queued-before-secure");
    await eventOnce(client, "secureConnect");
    assert(client.encrypted === true, "client encrypted");
    assert(client.authorized === true, "client authorized");
    assertEqual(client.authorizationError, null, "authorizationError");
    assertEqual(client.alpnProtocol, "http/1.1", "client ALPN");
    assertEqual(client.getProtocol(), "TLSv1.3", "client protocol");
    const cipher = client.getCipher();
    assert(cipher && typeof cipher.name === "string" && cipher.name.length > 0, "cipher name");
    assert(typeof cipher.standardName === "string", "cipher standardName");
    assert(typeof cipher.version === "string", "cipher version");
    const peer = client.getPeerCertificate();
    assert(peer && Buffer.isBuffer(peer.raw) && peer.raw.length > 0, "peer certificate raw DER");
    assertEqual(client.isSessionReused(), false, "session reuse");
    assertEqual(client.getALPNProtocol(), "http/1.1", "getALPNProtocol");

    let data = await readExactly(client, "echo:queued-before-secure".length);
    assertEqual(data.toString(), "echo:queued-before-secure", "early write queued");

    client.write("first");
    data = await readExactly(client, "echo:first".length);
    assertEqual(data.toString(), "echo:first", "duplex echo");
    assert(client.localPort > 0, "client local port");
    assertEqual(client.remotePort, port, "client remote port");
    assert(client.hasRef() === true, "TLS sockets are referenced");
    client.unref();
    assert(client.hasRef() === false, "TLS unref");
    client.ref();
    assert(client.hasRef() === true, "TLS ref");
    client.setTimeout(30);
    await eventOnce(client, "timeout");
    assert(!client.destroyed, "TLS timeout is advisory");
    client.setTimeout(0);

    const serverSocket = sockets[0];
    assert(serverSocket instanceof TLSSocket, "server socket TLSSocket");
    assertEqual(serverSocket.alpnProtocol, "http/1.1", "server ALPN");
    assertEqual(serverSocket.getProtocol(), "TLSv1.3", "server protocol");
    assertEqual(serverSocket.authorized, false, "server has no verified client certificate");
    assert(serverSocket.getPeerCertificate().raw === undefined, "server has no peer certificate");

    const clients = [];
    for (let index = 0; index < 4; index += 1) {
        const concurrent = connect({ port, host: "127.0.0.1", ca, servername: "localhost" });
        clients.push(concurrent);
    }
    await Promise.all(clients.map((socket) => eventOnce(socket, "secureConnect")));
    await Promise.all(clients.map(async (socket, index) => {
        socket.write("parallel-" + index);
        const echoed = await readExactly(socket, ("echo:parallel-" + index).length);
        assertEqual(echoed.toString(), "echo:parallel-" + index, "concurrent echo " + index);
        socket.destroy();
        await closeOnce(socket);
    }));
    assert(accepted >= 5, "server accepted every connection");

    const alpnClient = connect({
        port,
        host: "localhost",
        ca,
        ALPNProtocols: Buffer.from([2, 0x68, 0x32]),
    });
    await eventOnce(alpnClient, "secureConnect");
    assertEqual(alpnClient.alpnProtocol, "h2", "h2 negotiated");
    alpnClient.destroy();
    await closeOnce(alpnClient);

    let callbackCalled = false;
    const overload = connect(port, "localhost", { ca }, () => {
        callbackCalled = true;
    });
    await eventOnce(overload, "secureConnect");
    assert(callbackCalled, "tls.connect(port, host, options, callback)");
    overload.destroy();
    await closeOnce(overload);

    client.destroy();
    await closeOnce(client);
    await close(server);
}

async function closeNotifyBrokenPipeTest() {
    const [raw, peer] = duplexPair();
    const server = createServer({ cert, key }, socket => socket.end("bye"));
    server.emit("connection", peer);
    const client = connect({ socket: raw, rejectUnauthorized: false });
    let received = "";
    let attempted = false;
    client.on("data", chunk => {
        received += chunk;
        // The peer has sent its final application record. Fail the
        // reciprocal close_notify on the underlying transport.
        raw._write = (data, encoding, callback) => {
            attempted = true;
            callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
        };
    });
    client.on("end", () => client.destroy());
    await eventOnce(client, "close");
    assertEqual(received, "bye", "peer data before shutdown");
    assert(attempted, "TLS attempted the reciprocal shutdown write");
    server.close();
}

async function halfCloseTest() {
    let received = "";
    const server = createServer({ cert, key }, (socket) => {
        socket.on("error", () => {});
        socket.on("data", (chunk) => {
            received += chunk.toString();
        });
        socket.on("end", () => {
            socket.write("after-end");
            socket.end();
        });
    });
    await listen(server, 0, "127.0.0.1");
    const client = connect({ port: server.address().port, host: "localhost", ca });
    await eventOnce(client, "secureConnect");
    const clientClosed = closeOnce(client);
    const pending = readExactly(client, "after-end".length);
    client.end("client-end");
    assertEqual(
        (await pending).toString(),
        "after-end",
        "read side stays open after close_notify",
    );
    await eventOnce(client, "end");
    await clientClosed;
    assertEqual(received, "client-end", "server received half-closed data");
    await close(server);
}

async function versionsAndContextTest() {
    const context = createSecureContext({ cert, key, ca });
    const server = createServer({ secureContext: context, maxVersion: "TLSv1.2" });
    server.on("secureConnection", (socket) => {
        socket.on("error", () => {});
        socket.resume();
    });
    await listen(server, 0, "127.0.0.1");
    const client = connect({
        port: server.address().port,
        host: "localhost",
        secureContext: context,
        maxVersion: "TLSv1.2",
    });
    await eventOnce(client, "secureConnect");
    assertEqual(client.getProtocol(), "TLSv1.2", "TLSv1.2 negotiation");
    assert(client.getCipher().version === "TLSv1.2", "cipher version follows protocol");
    client.destroy();
    await closeOnce(client);
    await close(server);

    const tls13 = createSecureContext({ cert, key });
    const server13 = createServer({ secureContext: tls13, minVersion: "TLSv1.3" });
    server13.on("secureConnection", (socket) => {
        socket.on("error", () => {});
        socket.resume();
    });
    await listen(server13, 0, "127.0.0.1");
    const client13 = connect({
        port: server13.address().port,
        host: "localhost",
        ca,
        minVersion: "TLSv1.3",
    });
    await eventOnce(client13, "secureConnect");
    assertEqual(client13.getProtocol(), "TLSv1.3", "TLSv1.3 negotiation");
    client13.destroy();
    await closeOnce(client13);
    await close(server13);
}

async function trustFailureTests() {
    const server = createServer({ cert, key });
    server.on("secureConnection", (socket) => {
        socket.on("error", () => {});
        socket.resume();
    });
    await listen(server, 0, "127.0.0.1");
    const port = server.address().port;

    const untrusted = connect({ port, host: "localhost" });
    let untrustedError = null;
    untrusted.on("error", (error) => {
        untrustedError = error;
    });
    let secure = false;
    untrusted.on("secureConnect", () => {
        secure = true;
    });
    await closeOnce(untrusted);
    assert(secure === false, "default trust must not secure");
    assert(untrustedError !== null, "default trust must emit error");
    assertEqual(untrustedError.code, "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "default trust error code");

    const permissive = connect({ port, host: "localhost", rejectUnauthorized: false });
    await eventOnce(permissive, "secureConnect");
    assert(!permissive.authorized && permissive.authorizationError, "preserve verification failure");
    permissive.destroy();
    await closeOnce(permissive);

    const custom = connect({ port, host: "127.0.0.1", servername: "other.test", ca,
        checkServerIdentity(host, peer) {
            assertEqual(host, "other.test", "custom hostname");
            return checkServerIdentity("localhost", peer);
        },
    });
    await eventOnce(custom, "secureConnect");
    assert(custom.authorized, "custom identity after trusted chain");
    custom.destroy();
    await closeOnce(custom);

    const badChain = connect({ port, host: "localhost", checkServerIdentity: () => undefined });
    assert(await eventualError(badChain), "identity callback cannot replace CA verification");

    // Without an explicit servername, `host` is the verification name and no
    // SNI is sent. 0.0.0.0 reaches the loopback listener but is not in the
    // certificate SAN.
    const wrongHost = connect({
        port,
        host: "0.0.0.0",
        ca,
    });
    let wrongHostError = null;
    wrongHost.on("error", (error) => {
        wrongHostError = error;
    });
    await closeOnce(wrongHost);
    assert(wrongHostError !== null, "wrong host must fail");
    assertEqual(wrongHostError.code, "ERR_TLS_CERT_ALTNAME_INVALID", "wrong host error code");

    // Node 24 treats an explicit servername as the verification name (and SNI
    // name): an explicit wrong name fails even when `host` is in the SAN.
    const wrongServername = connect({
        port,
        host: "127.0.0.1",
        servername: "wrong.invalid",
        ca,
    });
    let wrongServernameError = null;
    wrongServername.on("error", (error) => {
        wrongServernameError = error;
    });
    await closeOnce(wrongServername);
    assert(wrongServernameError !== null, "explicit wrong servername must fail");
    assertEqual(
        wrongServernameError.code,
        "ERR_TLS_CERT_ALTNAME_INVALID",
        "explicit wrong servername error code",
    );

    const goodServername = connect({
        port,
        host: "127.0.0.1",
        servername: "localhost",
        ca: [ca],
    });
    await eventOnce(goodServername, "secureConnect");
    assertEqual(goodServername.authorized, true, "explicit correct servername");
    goodServername.destroy();
    await closeOnce(goodServername);

    const originalRoots = getCACertificates();
    setDefaultCACertificates([Buffer.from(ca), ca]);
    assertEqual(getCACertificates().length, 1, "deduplicated CA");
    let verified = false;
    const trusted = connect({ port, host: "localhost", checkServerIdentity(host, peer) {
        verified = true;
        return checkServerIdentity(host, peer);
    } });
    await eventOnce(trusted, "secureConnect");
    assert(verified && trusted.authorized, "new trust store and identity callback");
    trusted.destroy();
    await closeOnce(trusted);
    const rejected = new Error("identity callback rejected");
    const denied = connect({ port, host: "localhost", checkServerIdentity: () => rejected });
    assertEqual(await eventualError(denied), rejected, "identity callback rejects");
    setDefaultCACertificates([]);
    assertEqual(getCACertificates().length, 0, "empty trust store");
    const untrustedAgain = connect({ port, host: "localhost" });
    assert(await eventualError(untrustedAgain), "removed CA must stop working");
    const explicit = connect({ port, host: "localhost", ca });
    await eventOnce(explicit, "secureConnect");
    explicit.destroy();
    await closeOnce(explicit);
    setDefaultCACertificates(originalRoots);
    assertEqual(getCACertificates().length, originalRoots.length, "restore trust store");

    const emptyServer = createServer();
    await listen(emptyServer, 0, "127.0.0.1");
    const handshakeRejected = eventOnce(emptyServer, "tlsClientError");
    const missing = connect({ port: emptyServer.address().port, host: "127.0.0.1" });
    await Promise.all([handshakeRejected, eventualError(missing)]);
    await close(emptyServer);

    await close(server);
}

async function handshakeFailureTest() {
    const server = createServer({
        cert,
        key,
        handshakeTimeout: 100,
    }, (socket) => {
        socket.on("error", () => {});
        socket.resume();
    });
    const clientErrors = [];
    server.on("tlsClientError", (error, socket) => {
        clientErrors.push(error);
        assert(socket instanceof TLSSocket, "tlsClientError socket type");
    });
    await listen(server, 0, "127.0.0.1");
    const port = server.address().port;

    const raw = net.connect({ port, host: "127.0.0.1" });
    raw.on("error", () => {});
    raw.resume();
    await eventOnce(raw, "connect");
    raw.write("this is not a TLS handshake");
    await closeOnce(raw);
    assert(clientErrors.length >= 1, "tlsClientError emitted");

    const timedOut = net.connect({ port, host: "127.0.0.1" });
    timedOut.on("error", () => {});
    timedOut.resume();
    await eventOnce(timedOut, "connect");
    await new Promise((resolve) => server.once("tlsClientError", resolve));
    timedOut.destroy();
    await closeOnce(timedOut);

    const client = connect({ port, host: "localhost", ca });
    await eventOnce(client, "secureConnect");
    assertEqual(client.authorized, true, "server survived handshake failures");
    client.destroy();
    await closeOnce(client);
    await close(server);
}

async function concurrentHandshakeTest() {
    const server = createServer({
        cert,
        key,
        handshakeTimeout: 5000,
    }, (socket) => {
        socket.on("error", () => {});
        socket.resume();
    });
    await listen(server, 0, "127.0.0.1");
    const port = server.address().port;

    const stalled = net.connect({ port, host: "127.0.0.1" });
    stalled.on("error", () => {});
    stalled.resume();
    await eventOnce(stalled, "connect");

    const client = connect({ port, host: "localhost", ca });
    await Promise.race([
        eventOnce(client, "secureConnect"),
        new Promise((_, reject) => {
            setTimeout(() => reject(new Error("a stalled plaintext handshake blocked accept")), 1000);
        }),
    ]);
    client.destroy();
    await closeOnce(client);

    const stalledClosed = closeOnce(stalled);
    await close(server);
    stalled.destroy();
    await stalledClosed;
}

async function closeDuringHandshakeTest() {
    const server = createServer({ cert, key, handshakeTimeout: 60000 });
    server.on("secureConnection", (socket) => {
        socket.on("error", () => {});
        socket.resume();
    });
    await listen(server, 0, "127.0.0.1");
    const raw = net.connect({ port: server.address().port, host: "127.0.0.1" });
    raw.on("error", () => {});
    await eventOnce(raw, "connect");
    const rawClosed = closeOnce(raw);
    await close(server);
    raw.destroy();
    await rawClosed;
}

identityTests();
helperTests();
contextTests();
await echoServerTest();
await halfCloseTest();
await closeNotifyBrokenPipeTest();
await versionsAndContextTest();
await trustFailureTests();
await handshakeFailureTest();
await concurrentHandshakeTest();
await closeDuringHandshakeTest();
process.stdout.write("node-tls ok\n");
