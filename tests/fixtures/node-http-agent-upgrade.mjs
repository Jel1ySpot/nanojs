// node:http Agent, keep-alive reuse, maxSockets queuing, split framing, and
// protocol-upgrade coverage. Runs without arguments:
//   nanojs tests/fixtures/node-http-agent-upgrade.mjs
import http, { Agent as HttpAgent, globalAgent as httpGlobalAgent } from "node:http";
import net from "node:net";
import { Buffer } from "node:buffer";

function fail(message) {
    throw new Error("node-http-agent-upgrade: " + message);
}

function check(condition, message) {
    if (!condition) fail(message);
}

function equal(actual, expected, message) {
    if (actual !== expected) {
        fail(
            message +
                " (expected " +
                JSON.stringify(expected) +
                ", got " +
                JSON.stringify(actual) +
                ")"
        );
    }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, message) {
    for (let index = 0; index < 200; index += 1) {
        if (predicate()) return;
        await sleep(10);
    }
    fail(message || "condition was not reached");
}

function readAll(stream) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        stream.on("end", () => resolve(Buffer.concat(chunks)));
        stream.on("error", reject);
    });
}

function listenServer(server) {
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
}

function closeServer(server) {
    return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
    });
}

function connectRaw(port) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1");
        socket.once("connect", () => resolve(socket));
        socket.once("error", reject);
    });
}

function socketDataWaiter(socket) {
    let buffer = Buffer.alloc(0);
    const waiters = [];
    socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
        for (;;) {
            if (waiters.length === 0) return;
            const waiter = waiters[0];
            if (waiter.needle !== null) {
                const index = buffer.indexOf(waiter.needle);
                if (index === -1) return;
                waiters.shift();
                waiter.resolve(buffer);
                continue;
            }
            const headEnd = buffer.indexOf("\r\n\r\n");
            if (headEnd === -1) return;
            const head = buffer.subarray(0, headEnd).toString("latin1");
            const match = /content-length:\s*(\d+)/i.exec(head);
            const length = match ? Number(match[1]) : 0;
            const total = headEnd + 4 + length;
            if (buffer.length < total) return;
            const body = buffer.subarray(headEnd + 4, total);
            buffer = buffer.subarray(total);
            waiters.shift();
            const status = /^HTTP\/1\.1 (\d+)/.exec(head);
            waiter.resolve({
                status: status ? Number(status[1]) : 0,
                head,
                body
            });
        }
    });
    return {
        response() {
            return new Promise((resolve) => waiters.push({ needle: null, resolve }));
        },
        contains(needle) {
            return new Promise((resolve) =>
                waiters.push({ needle: Buffer.from(needle), resolve })
            );
        }
    };
}

async function getWithAgent(origin, path, agent) {
    return new Promise((resolve, reject) => {
        const request = http.get(origin + path, { agent }, (response) => {
            readAll(response).then((body) => {
                resolve({
                    status: response.statusCode,
                    body: body.toString("utf8"),
                    reusedSocket: request.reusedSocket
                });
            }, reject);
        });
        request.on("error", reject);
    });
}

// ---------------------------------------------------------------------------
// Agent surface
// ---------------------------------------------------------------------------

check(typeof http.Agent === "function", "http.Agent should be exported");
check(HttpAgent === http.Agent, "ESM Agent named export identity");
check(httpGlobalAgent === http.globalAgent, "ESM globalAgent named export identity");
check(http.globalAgent instanceof http.Agent, "http.globalAgent should be an Agent");
check(typeof http.globalAgent.destroy === "function", "globalAgent.destroy should exist");
equal(http.globalAgent.keepAlive, true, "globalAgent keepAlive default");
equal(http.globalAgent.maxSockets, Infinity, "globalAgent maxSockets default");
equal(new http.Agent().keepAlive, false, "new Agent keepAlive default");

{
    const saved = http.globalAgent;
    const replacement = new http.Agent({ keepAlive: false });
    http.globalAgent = replacement;
    const request = http.request({ hostname: "127.0.0.1", port: 1, path: "/" });
    equal(request.agent, replacement, "request should use the writable globalAgent");
    request.on("error", () => {});
    request.destroy();
    http.globalAgent = saved;
}

// A minimal keep-alive HTTP origin that counts TCP connections.
const keepAliveSockets = [];
const keepAliveHeads = [];
let keepAliveConnections = 0;
let keepAliveRequests = 0;
const keepAliveServer = net.createServer((socket) => {
    keepAliveConnections += 1;
    keepAliveSockets.push(socket);
    socket.on("error", () => {});
    let buffer = "";
    socket.on("data", (chunk) => {
        buffer += chunk.toString("latin1");
        for (;;) {
            const end = buffer.indexOf("\r\n\r\n");
            if (end === -1) return;
            const head = buffer.slice(0, end);
            buffer = buffer.slice(end + 4);
            keepAliveRequests += 1;
            keepAliveHeads.push(head);
            socket.write(
                "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok"
            );
        }
    });
});
await listenServer(keepAliveServer);
const keepAlivePort = keepAliveServer.address().port;
const keepAliveOrigin = "http://127.0.0.1:" + keepAlivePort;

{
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const connect = agent.createConnection;
    agent.createConnection = function (options, callback) {
        equal(options.keepAlive, true, "keep-alive enabled on connect");
        equal(options.keepAliveInitialDelay, 1000, "keep-alive delay on connect");
        return connect.call(this, options, callback);
    };
    const results = [];
    for (let index = 0; index < 3; index += 1) {
        results.push(await getWithAgent(keepAliveOrigin, "/reuse", agent));
    }
    equal(keepAliveConnections, 1, "sequential keep-alive requests reuse one TCP connection");
    equal(keepAliveRequests, 3, "origin should receive three requests");
    equal(results[0].reusedSocket, false, "first response should not be marked reused");
    equal(results[1].reusedSocket, true, "second response should be marked reused");
    equal(results[2].reusedSocket, true, "third response should be marked reused");
    equal(results.map((item) => item.body).join(","), "ok,ok,ok", "bodies should round-trip");
    check(
        keepAliveHeads.every((head) => /connection:\s*keep-alive/i.test(head)),
        "keepAlive agent should send Connection: keep-alive"
    );

    const closed = new Promise((resolve) => keepAliveSockets[0].once("close", resolve));
    agent.destroy();
    await Promise.race([
        closed,
        sleep(1000).then(() => fail("agent.destroy should close the idle socket"))
    ]);
    equal(agent.destroyed, undefined, "Agent should not pretend to expose destroyed");

    const afterDestroy = await getWithAgent(keepAliveOrigin, "/after-destroy", agent);
    equal(afterDestroy.body, "ok", "same Agent should still work after destroy");
    equal(keepAliveConnections, 2, "destroyed idle socket should be replaced");
}

{
    const agent = new http.Agent({ keepAlive: false });
    const first = await getWithAgent(keepAliveOrigin, "/close-agent", agent);
    equal(first.reusedSocket, false, "non-keepAlive first request");
    equal(keepAliveConnections, 3, "non-keepAlive request should open a new connection");
    agent.destroy();
}

{
    const before = keepAliveConnections;
    const first = await getWithAgent(keepAliveOrigin, "/global-1", http.globalAgent);
    const second = await getWithAgent(keepAliveOrigin, "/global-2", http.globalAgent);
    equal(first.reusedSocket, false, "globalAgent first request");
    equal(second.reusedSocket, true, "globalAgent should reuse its socket");
    equal(keepAliveConnections - before, 1, "globalAgent should create one connection");
}

// ---------------------------------------------------------------------------
// maxSockets queueing
// ---------------------------------------------------------------------------

let delayActive = 0;
let delayMaxActive = 0;
let delayRequests = 0;
const delaySockets = [];
const delayServer = net.createServer((socket) => {
    delaySockets.push(socket);
    socket.on("error", () => {});
    let buffer = "";
    socket.on("data", (chunk) => {
        buffer += chunk.toString("latin1");
        for (;;) {
            const end = buffer.indexOf("\r\n\r\n");
            if (end === -1) return;
            buffer = buffer.slice(end + 4);
            delayRequests += 1;
            delayActive += 1;
            delayMaxActive = Math.max(delayMaxActive, delayActive);
            setTimeout(() => {
                delayActive -= 1;
                socket.write(
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok"
                );
            }, 30);
        }
    });
});
await listenServer(delayServer);
const delayOrigin = "http://127.0.0.1:" + delayServer.address().port;

{
    const agent = new http.Agent({ keepAlive: true, maxSockets: 2 });
    const results = await Promise.all(
        Array.from({ length: 5 }, () => getWithAgent(delayOrigin, "/delay", agent))
    );
    equal(delayRequests, 5, "maxSockets queue should eventually issue all requests");
    equal(delayMaxActive, 2, "maxSockets should cap concurrent server requests at two");
    check(
        results.every((item) => item.body === "ok"),
        "all queued requests should complete"
    );
    agent.destroy();
}

{
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const first = getWithAgent(delayOrigin, "/queue-first", agent);
    const queuedEvents = [];
    const queued = new Promise((resolve) => {
        const request = http.get(delayOrigin + "/queue-second", { agent });
        request.on("response", () => queuedEvents.push("response"));
        request.on("error", (error) => queuedEvents.push("error:" + error.code));
        request.on("close", () => {
            queuedEvents.push("close");
            resolve();
        });
        setTimeout(() => request.destroy(), 5);
    });
    await Promise.all([first, queued]);
    equal(
        queuedEvents.join(","),
        "error:ECONNRESET,close",
        "destroying a queued request should fail it exactly once"
    );
    agent.destroy();
}

// ---------------------------------------------------------------------------
// Client framing: split head, split chunked body, and upgrade head
// ---------------------------------------------------------------------------

let rawUpgradeServerSocket = null;
const framingSockets = [];
const framingServer = net.createServer((socket) => {
    framingSockets.push(socket);
    socket.on("error", () => {});
    let buffer = "";
    let handled = false;
    socket.on("data", (chunk) => {
        if (handled) return;
        buffer += chunk.toString("latin1");
        const end = buffer.indexOf("\r\n\r\n");
        if (end === -1) return;
        handled = true;
        const path = /^GET (\S+)/.exec(buffer);
        const target = path ? path[1] : "/";
        if (target === "/chunked") {
            socket.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n");
            setTimeout(() => socket.write("5\r\nhel"), 10);
            setTimeout(() => socket.write("lo\r\n6\r\n world\r\n0\r\n\r\n"), 20);
            return;
        }
        if (target === "/split-head") {
            socket.write("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n");
            setTimeout(() => socket.write("X-Test: yes\r\n\r\nhel"), 10);
            setTimeout(() => socket.write("lo"), 20);
            return;
        }
        if (target === "/upgrade") {
            rawUpgradeServerSocket = socket;
            socket.write(
                "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nserver-head"
            );
            socket.on("data", (data) => {
                socket.write(Buffer.concat([Buffer.from("echo:"), Buffer.from(data)]));
            });
            return;
        }
        socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nno");
    });
});
await listenServer(framingServer);
const framingOrigin = "http://127.0.0.1:" + framingServer.address().port;

{
    const result = await getWithAgent(framingOrigin, "/chunked", false);
    equal(result.body, "hello world", "split chunked response should decode");
}

{
    const result = await getWithAgent(framingOrigin, "/split-head", false);
    equal(result.body, "hello", "split response head and body should decode");
}

{
    const upgrade = await new Promise((resolve, reject) => {
        const request = http.get(framingOrigin + "/upgrade", {
            agent: false,
            headers: {
                Connection: "Upgrade",
                Upgrade: "websocket"
            }
        });
        const timer = setTimeout(
            () => reject(new Error("client upgrade event was not emitted")),
            2000
        );
        request.on("response", () => {
            clearTimeout(timer);
            reject(new Error("101 response should emit upgrade, not response"));
        });
        request.on("error", (error) => {
            clearTimeout(timer);
            reject(error);
        });
        request.on("upgrade", (response, socket, head) => {
            clearTimeout(timer);
            resolve({ response, socket, head });
        });
    });
    equal(upgrade.response.statusCode, 101, "upgrade response status");
    equal(upgrade.head.toString("utf8"), "server-head", "buffered upgrade head");
    const waiter = socketDataWaiter(upgrade.socket);
    upgrade.socket.write("ping");
    await waiter.contains("echo:ping");
    upgrade.socket.destroy();
    if (rawUpgradeServerSocket !== null) rawUpgradeServerSocket.destroy();
}

// ---------------------------------------------------------------------------
// Server keep-alive, split request, Connection: close, and upgrade
// ---------------------------------------------------------------------------

const seenUrls = [];
let serverUpgrade = null;
let serverUpgradeResolve = null;
const serverUpgradePromise = new Promise((resolve) => {
    serverUpgradeResolve = resolve;
});

const server = http.createServer(async (request, response) => {
    seenUrls.push(request.url);
    const body = await readAll(request);
    try {
        if (request.url === "/raw") {
            response.setHeader("Connection", "close");
            response.end("raw:" + body.toString("utf8"));
            return;
        }
        if (request.url === "/close") {
            response.setHeader("Connection", "close");
            response.end("closed");
            return;
        }
        response.end("ok:" + request.url);
    } catch (error) {
        response.statusCode = 500;
        response.end("handler error: " + error.message);
    }
});
server.on("upgrade", (request, socket, head) => {
    serverUpgrade = { request, socket, head };
    serverUpgradeResolve();
    socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nserver-head"
    );
    socket.on("data", (data) => {
        socket.write(Buffer.concat([Buffer.from("echo:"), Buffer.from(data)]));
    });
});
await listenServer(server);
const serverPort = server.address().port;

// Two pipelined requests on one TCP socket must both be decoded; the second
// arrives in the same read buffer as the first.
{
    const socket = await connectRaw(serverPort);
    const waiter = socketDataWaiter(socket);
    const first = waiter.response();
    const second = waiter.response();
    socket.write(
        "GET /pipelined-1 HTTP/1.1\r\nHost: test\r\n\r\n" +
            "GET /pipelined-2 HTTP/1.1\r\nHost: test\r\n\r\n"
    );
    const [one, two] = await Promise.all([first, second]);
    equal(one.status, 200, "first pipelined status");
    equal(one.body.toString("utf8"), "ok:/pipelined-1", "first pipelined body");
    equal(two.status, 200, "second pipelined status");
    equal(two.body.toString("utf8"), "ok:/pipelined-2", "second pipelined body");
    check(
        /connection:\s*keep-alive/i.test(one.head),
        "HTTP/1.1 server should keep the connection alive"
    );
    socket.destroy();
}

// A request head and body split across writes.
{
    const socket = await connectRaw(serverPort);
    const waiter = socketDataWaiter(socket);
    socket.write("POST /raw HTTP/1.1\r\nHost: test\r\nContent-Length: 11\r\n");
    await sleep(10);
    socket.write("\r\nhello ");
    await sleep(10);
    const response = waiter.response();
    socket.write("world");
    const result = await response;
    equal(result.status, 200, "split request status");
    equal(result.body.toString("utf8"), "raw:hello world", "split request body");
    await new Promise((resolve) => socket.once("close", resolve));
}

// A Connection: close response must prevent Agent reuse.
{
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const first = await getWithAgent("http://127.0.0.1:" + serverPort, "/close", agent);
    const second = await getWithAgent("http://127.0.0.1:" + serverPort, "/ok", agent);
    equal(first.body, "closed", "Connection: close body");
    equal(second.body, "ok:/ok", "follow-up body");
    equal(second.reusedSocket, false, "Connection: close must not be reused");
    agent.destroy();
}

// Raw client upgrade: the server receives bytes that arrived with the head.
{
    const socket = await connectRaw(serverPort);
    const waiter = socketDataWaiter(socket);
    socket.write(
        "GET /upgrade HTTP/1.1\r\nHost: test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nearly"
    );
    await serverUpgradePromise;
    equal(serverUpgrade.request.url, "/upgrade", "server upgrade request URL");
    equal(serverUpgrade.head.toString("utf8"), "early", "server upgrade head");
    await waiter.contains("server-head");
    const echo = waiter.contains("echo:from-client");
    socket.write("from-client");
    const data = await echo;
    check(
        data.toString("latin1").includes("echo:from-client"),
        "server upgrade socket should echo"
    );
    serverUpgrade.socket.destroy();
    socket.destroy();
}

// An upgrade request without an upgrade listener is released, not hung.
{
    const plain = http.createServer((request, response) => response.end("plain"));
    await listenServer(plain);
    const port = plain.address().port;
    const socket = await connectRaw(port);
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    const settled = new Promise((resolve) => {
        socket.once("close", resolve);
        socket.once("data", resolve);
    });
    socket.write(
        "GET /ignored HTTP/1.1\r\nHost: test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"
    );
    await Promise.race([
        settled,
        sleep(2000).then(() =>
            fail("upgrade without listener should release the socket")
        )
    ]);
    check(
        !Buffer.concat(chunks).toString("latin1").includes("101"),
        "server without an upgrade listener must not send 101"
    );
    socket.destroy();
    await closeServer(plain);
}

// A GET request with an Upgrade header keeps its normal request path when the
// server has a request listener but no upgrade listener.
check(seenUrls.includes("/raw"), "raw request should reach the handler");

{
    const local = http.createServer((req, res) => res.end("ok"));
    await listenServer(local);
    const agent = new http.Agent({ maxSockets: 1 });
    let releases = 0;
    agent.on("free", () => releases++);
    const options = { host: "127.0.0.1", port: local.address().port, agent };
    const request = (destroy) => new Promise((resolve, reject) => {
        const req = http.get(options, (res) => {
            if (destroy) res.on("end", () => req.socket.destroy());
            res.resume();
        });
        req.on("socket", (socket) => equal(socket.listenerCount("end"), 2, "parser attached"));
        req.once("error", reject);
        req.once("close", () => resolve(req.socket));
    });
    const [first, second] = await Promise.all([request(true), request(false)]);
    check(first !== second, "queued request gets a fresh socket");
    equal(releases, 3, "two releases and a queued socket assignment");
    agent.destroy();
    await closeServer(local);
}

http.globalAgent.destroy();
for (const socket of framingSockets) socket.destroy();
for (const socket of delaySockets) socket.destroy();
for (const socket of keepAliveSockets) socket.destroy();
await closeServer(server);
await closeServer(framingServer);
await closeServer(delayServer);
await closeServer(keepAliveServer);
process.stdout.write("node-http-agent-upgrade ok\n");
