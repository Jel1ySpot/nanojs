import { existsSync } from "node:fs";
import net, {
    Server,
    Socket,
    createConnection,
    createServer,
} from "node:net";

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(message + ": expected " + String(expected) + ", received " + String(actual));
    }
}

function eventOnce(emitter, name) {
    return new Promise((resolve, reject) => {
        function cleanup() {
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

async function keepAliveAndNoDelayTest() {
    const server = createServer((socket) => {
        socket.on("error", () => {});
        socket.on("data", () => {});
        socket.resume();
    });
    await listen(server, 0, "127.0.0.1");
    const client = createConnection({
        port: server.address().port,
        host: "127.0.0.1",
        family: 4,
        localAddress: "127.0.0.1",
        localPort: 0,
        noDelay: true,
        keepAlive: true,
        keepAliveInitialDelay: 1000,
    });
    await eventOnce(client, "connect");
    assert(client.localAddress === "127.0.0.1", "localAddress option");
    assert(client.localFamily === "IPv4", "localFamily");
    assert(client.localPort > 0, "localPort option must bind an ephemeral port");
    assert(client.setNoDelay(false) === client, "setNoDelay is chainable");
    assert(client.setKeepAlive(true, 500) === client, "setKeepAlive is chainable");
    assert(client.hasRef() === true, "connected sockets are referenced");
    assert(client.unref() === client, "unref is chainable");
    assert(client.hasRef() === false, "unref clears the reference");
    assert(client.ref() === client, "ref is chainable");
    assert(client.hasRef() === true, "ref restores the reference");
    const chosenLocalPort = client.localPort;
    client.destroy();
    await eventOnce(client, "close");

    // Reuse the source port without colliding with the previous TCP tuple in TIME_WAIT.
    const other = createServer((socket) => socket.resume());
    await listen(other, 0, "127.0.0.1");
    const rebound = createConnection({
        port: other.address().port,
        host: "127.0.0.1",
        localPort: chosenLocalPort,
    });
    await eventOnce(rebound, "connect");
    assertEqual(rebound.localPort, chosenLocalPort, "localPort without localAddress");
    assertEqual(rebound.localAddress, "127.0.0.1", "wildcard bind reports the selected source address");
    rebound.destroy();
    await close(other);
    await close(server);
}

async function timeoutTest() {
    const server = createServer((socket) => {
        socket.on("error", () => {});
        socket.on("data", () => {});
        socket.resume();
        // Accept but never write.
    });
    await listen(server, 0, "127.0.0.1");

    const client = createConnection({ port: server.address().port, host: "127.0.0.1" });
    await eventOnce(client, "connect");
    assertEqual(client.timeout, undefined, "default timeout");
    let callbackFired = false;
    const timedOut = new Promise((resolve) => {
        client.setTimeout(25, () => {
            callbackFired = true;
            resolve();
        });
    });
    assertEqual(client.timeout, 25, "setTimeout stores the value");
    await timedOut;
    assert(callbackFired, "setTimeout callback must run on inactivity");
    assert(!client.destroyed, "timeout is advisory; it must not destroy the socket");
    client.destroy();
    assertEqual(client.timeout, 25, "timeout property remains");
    await close(server);

    const optionServer = createServer((socket) => {
        socket.on("error", () => {});
        socket.on("data", () => {});
        socket.resume();
    });
    await listen(optionServer, 0, "127.0.0.1");
    const optionClient = createConnection({
        port: optionServer.address().port,
        host: "127.0.0.1",
        timeout: 20,
    });
    await eventOnce(optionClient, "connect");
    await eventOnce(optionClient, "timeout");
    optionClient.destroy();
    await close(optionServer);
}

async function unixSocketTest() {
    const path = "/tmp/nanojs-net-extra-" + process.pid + ".sock";
    if (existsSync(path)) throw new Error("stale fixture socket: " + path);
    const server = createServer((socket) => {
        socket.on("data", (chunk) => socket.write(chunk));
        socket.on("end", () => socket.end());
    });
    await listen(server, path);
    assertEqual(server.address(), path, "Unix server address is the path");

    const client = net.connect(path);
    await eventOnce(client, "connect");
    assertEqual(typeof client.address(), "object", "Unix socket address object");
    assertEqual(Object.keys(client.address()).length, 0, "Unix sockets expose no TCP addresses");
    const chunks = [];
    client.on("data", (chunk) => chunks.push(chunk));
    const closed = eventOnce(client, "close");
    client.end("unix-echo");
    await eventOnce(client, "end");
    await closed;
    assertEqual(Buffer.concat(chunks).toString(), "unix-echo", "Unix socket echo");
    await close(server);
    assert(!existsSync(path), "server.close() must unlink the Unix socket path");
}

function argumentValidationTest() {
    const socket = new Socket();
    let error = null;
    try {
        socket.connect({ port: 70000 });
    } catch (value) {
        error = value;
    }
    assert(error !== null, "invalid port must throw");
    assertEqual(error.code, "ERR_SOCKET_BAD_PORT", "invalid port code");

    error = null;
    try {
        socket.connect({ port: 1, family: 5 });
    } catch (value) {
        error = value;
    }
    assert(error !== null, "invalid family must throw");
    assertEqual(error.code, "ERR_INVALID_ARG_VALUE", "invalid family code");

    const server = new Server();
    error = null;
    try {
        server.listen({ path: "" });
    } catch (value) {
        error = value;
    }
    assert(error !== null, "empty Unix path must throw");
    assertEqual(error.code, "ERR_INVALID_ARG_VALUE", "empty path code");
}

async function addressFamilyTest() {
    const server = createServer((socket) => socket.on("error", () => {}));
    await listen(server, 0, "127.0.0.1");
    const client = createConnection({
        port: server.address().port,
        host: "127.0.0.1",
        family: 6,
    });
    client.on("data", () => {});
    await eventOnce(client, "connect");
    assertEqual(client.remoteFamily, "IPv4", "numeric addresses bypass DNS family selection");
    client.destroy();
    await close(server);
}

async function unrefLivenessTest() {
    // The accept loop is a pending native operation. After unref it is a
    // background task, so main() resolving must let the process exit even
    // though the listener was never closed.
    const server = createServer((socket) => socket.on("error", () => {}));
    await listen(server, 0, "127.0.0.1");
    assertEqual(server.hasRef(), true, "listening servers are referenced");
    assertEqual(server.unref(), server, "server.unref is chainable");
    assertEqual(server.hasRef(), false, "server.unref clears the reference");
}

async function main() {
    await keepAliveAndNoDelayTest();
    await timeoutTest();
    await unixSocketTest();
    argumentValidationTest();
    await addressFamilyTest();
    await unrefLivenessTest();
    process.stdout.write("node-net-extra-ok\n");
}

await main();
