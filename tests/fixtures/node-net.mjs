import net, {
    Server,
    Socket,
    createServer,
    createConnection,
    connect,
    isIP,
    isIPv4,
    isIPv6,
} from "node:net";

function fail(message) {
    throw new Error(message);
}

function assert(condition, message) {
    if (!condition) fail(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        fail(message + ": expected " + String(expected) + ", received " + String(actual));
    }
}

function eventOnce(emitter, name) {
    return new Promise((resolve, reject) => {
        let settled = false;
        function cleanup() {
            emitter.removeListener(name, onEvent);
            if (name !== "error") emitter.removeListener("error", onError);
        }
        function onEvent(...args) {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(args);
        }
        function onError(error) {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error);
        }
        emitter.on(name, onEvent);
        if (name !== "error") emitter.on("error", onError);
    });
}

function closeEvent(emitter) {
    return new Promise((resolve) => {
        if (emitter.destroyed || emitter.closed) {
            resolve();
            return;
        }
        emitter.once("close", resolve);
    });
}

function listenServer(server) {
    return new Promise((resolve, reject) => {
        function onError(error) {
            server.removeListener("listening", onListening);
            reject(error);
        }
        function onListening() {
            server.removeListener("error", onError);
            resolve();
        }
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(0, "127.0.0.1");
    });
}

function closeServer(server) {
    return new Promise((resolve) => {
        if (!server.listening) {
            resolve();
            return;
        }
        server.close(() => resolve());
    });
}

async function echoTest() {
    const server = createServer();
    server.on("connection", (socket) => {
        socket.on("data", (chunk) => socket.write(chunk));
        socket.on("end", () => socket.end());
    });
    await listenServer(server);

    const address = server.address();
    assert(address !== null, "listening server must report an address");
    assert(address.port > 0, "ephemeral port must be assigned");
    assertEqual(address.address, "127.0.0.1", "listen address");
    assertEqual(address.family, "IPv4", "listen family");

    const client = connect(address.port, "127.0.0.1");
    await eventOnce(client, "connect");
    client.setNoDelay(true);
    assertEqual(client.remoteAddress, "127.0.0.1", "remote address");
    assertEqual(client.remotePort, address.port, "remote port");
    assertEqual(client.localFamily, "IPv4", "local family");
    assertEqual(client.readyState, "open", "connected readyState");
    assertEqual(client.address().address, "127.0.0.1", "socket local address");
    assertEqual(client.address().port, client.localPort, "socket local port");

    const chunks = [];
    client.on("data", (chunk) => chunks.push(chunk));
    const closed = closeEvent(client);
    client.write("hello ");
    client.end("world");

    await eventOnce(client, "end");
    await closed;
    assertEqual(Buffer.concat(chunks).toString(), "hello world", "echoed payload");
    assert(client.bytesRead >= 11, "bytesRead must count received bytes");
    assert(client.bytesWritten >= 11, "bytesWritten must count sent bytes");
    assert(client.destroyed, "client must be destroyed after both halves close");

    await closeServer(server);
    assertEqual(server.address(), null, "address after close");
    assertEqual(server.listening, false, "listening after close");
}

async function chunkedReadTest() {
    let secondSent = false;
    const server = createServer((socket) => {
        socket.write("first");
        socket.on("data", (chunk) => {
            if (!secondSent && chunk.toString() === "go") {
                secondSent = true;
                socket.write("second");
                socket.end();
            }
        });
    });
    await listenServer(server);

    const client = connect({ port: server.address().port, host: "127.0.0.1" });
    await eventOnce(client, "connect");
    const closed = closeEvent(client);
    const chunks = [];
    let seen = "";
    let acknowledged = false;
    client.on("data", (chunk) => {
        chunks.push(chunk);
        seen += chunk.toString();
        if (!acknowledged && seen.includes("first")) {
            acknowledged = true;
            client.write("go");
            client.end();
        }
    });

    await eventOnce(client, "end");
    await closed;
    assert(acknowledged, "client must observe the first chunk");
    assertEqual(seen, "firstsecond", "chunked payload");
    assert(
        chunks.length >= 2,
        "expected at least two data events, received " + chunks.length,
    );

    await closeServer(server);
}

async function largeTransferTest() {
    const payload = Buffer.alloc(128 * 1024);
    for (let index = 0; index < payload.length; index += 1) {
        payload[index] = index & 0xff;
    }
    const server = createServer((socket) => {
        socket.on("data", (chunk) => socket.write(chunk));
        socket.on("end", () => socket.end());
    });
    await listenServer(server);

    const client = createConnection(server.address().port, "127.0.0.1");
    await eventOnce(client, "connect");
    const closed = closeEvent(client);
    const chunks = [];
    client.on("data", (chunk) => chunks.push(chunk));
    client.end(payload);

    await eventOnce(client, "end");
    await closed;
    const echoed = Buffer.concat(chunks);
    assertEqual(echoed.length, payload.length, "large payload length");
    assert(echoed.equals(payload), "large payload contents");

    await closeServer(server);
}

async function bindErrorTest() {
    const first = createServer();
    await listenServer(first);
    const port = first.address().port;

    const second = createServer();
    const errorPromise = eventOnce(second, "error");
    second.listen(port, "127.0.0.1");
    const [error] = await errorPromise;

    assertEqual(error.code, "EADDRINUSE", "bind error code");
    assertEqual(error.syscall, "listen", "bind syscall");
    assertEqual(error.port, port, "bind error port");
    assertEqual(second.listening, false, "failed server is not listening");
    assertEqual(second.address(), null, "failed server has no address");

    await closeServer(first);
}

async function activeConnectionCloseTest() {
    const server = createServer((socket) => {
        socket.on("data", (chunk) => socket.write(chunk));
        socket.on("end", () => socket.end());
    });
    await listenServer(server);

    const accepted = new Promise((resolve) => server.once("connection", resolve));
    const client = connect(server.address().port, "127.0.0.1");
    await eventOnce(client, "connect");
    await accepted;
    const closed = closeEvent(client);
    const chunks = [];
    client.on("data", (chunk) => chunks.push(chunk));
    const serverClosed = new Promise((resolve) => server.close(() => resolve()));
    assertEqual(server.listening, false, "closed server is not listening");
    assertEqual(server.address(), null, "closed server has no address");

    client.end("still-open");
    await eventOnce(client, "end");
    await closed;
    assertEqual(Buffer.concat(chunks).toString(), "still-open", "active socket survives close");
    await serverClosed;
}

async function halfOpenTest() {
    const server = createServer({ allowHalfOpen: true }, (socket) => {
        const chunks = [];
        socket.on("data", (chunk) => chunks.push(chunk));
        socket.on("end", () => {
            socket.write("after:" + Buffer.concat(chunks).toString());
            socket.end();
        });
    });
    await listenServer(server);

    const client = connect(server.address().port, "127.0.0.1");
    await eventOnce(client, "connect");
    const closed = closeEvent(client);
    const chunks = [];
    client.on("data", (chunk) => chunks.push(chunk));
    client.end("ping");

    await eventOnce(client, "end");
    await closed;
    assertEqual(Buffer.concat(chunks).toString(), "after:ping", "half-closed payload");

    await closeServer(server);
}

async function refusedTest() {
    const probe = createServer();
    await listenServer(probe);
    const port = probe.address().port;
    await closeServer(probe);

    const socket = connect(port, "127.0.0.1");
    const closed = closeEvent(socket);
    const [error] = await eventOnce(socket, "error");
    await closed;

    assertEqual(error.code, "ECONNREFUSED", "refused error code");
    assertEqual(error.syscall, "connect", "refused syscall");
    assertEqual(error.address, "127.0.0.1", "refused address");
    assertEqual(error.port, port, "refused port");
    assert(socket.destroyed, "refused socket must be destroyed");
}

async function destroyTest() {
    let serverSocket = null;
    const server = createServer((socket) => {
        serverSocket = socket;
        socket.on("data", () => {});
        socket.on("error", () => {});
    });
    await listenServer(server);

    const client = connect(server.address().port, "127.0.0.1");
    await eventOnce(client, "connect");
    client.on("data", () => {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    const closed = closeEvent(client);
    client.destroy();
    await closed;

    assert(client.destroyed, "destroyed socket reports destroyed");
    assertEqual(client.readyState, "closed", "destroyed readyState");

    await new Promise((resolve) => setTimeout(resolve, 20));
    if (serverSocket !== null) {
        const serverClosed = closeEvent(serverSocket);
        serverSocket.destroy();
        await serverClosed;
    }
    await closeServer(server);
}

async function main() {
    assert(net.Server === Server, "net.Server export identity");
    assert(net.Socket === Socket, "net.Socket export identity");
    assert(net.Stream === Socket, "net.Stream alias");
    assert(net.createConnection === createConnection, "net.createConnection identity");
    assert(typeof net.connect === "function", "net.connect export");

    assertEqual(isIP("127.0.0.1"), 4, "isIP IPv4");
    assertEqual(isIP("::1"), 6, "isIP IPv6");
    assertEqual(isIP("127.0.0.999"), 0, "isIP rejects malformed IPv4");
    assertEqual(isIP("not-an-ip"), 0, "isIP rejects host names");
    assertEqual(isIPv4("192.168.1.1"), true, "isIPv4");
    assertEqual(isIPv4("::1"), false, "isIPv4 rejects IPv6");
    assertEqual(isIPv6("2001:db8::1"), true, "isIPv6");
    assertEqual(isIPv6("127.0.0.1"), false, "isIPv6 rejects IPv4");

    await echoTest();
    await chunkedReadTest();
    await largeTransferTest();
    await bindErrorTest();
    await activeConnectionCloseTest();
    await halfOpenTest();
    await refusedTest();
    await destroyTest();
}

await main();
