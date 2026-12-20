import https, { createServer, get, request, Server } from "node:https";
import http from "node:http";
import net from "node:net";
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { builtinModules, createRequire, isBuiltin } from "node:module";
import { URL as NodeURL } from "node:url";

function fail(message) {
    throw new Error("node-https: " + message);
}

function check(condition, message) {
    if (!condition) fail(message);
}

function equal(actual, expected, message) {
    if (actual !== expected) {
        fail(message + " (expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual) + ")");
    }
}

const require = createRequire(import.meta.url);
check(createServer === https.createServer, "ESM createServer should match the default export");
check(get === https.get, "ESM get should match the default export");
check(request === https.request, "ESM request should match the default export");
check(Server === https.Server, "ESM Server should match the default export");
check(https !== http, "https and http should be separate module objects");
check(require("node:https") === https, "CJS node:https identity");
check(require("https") === https, "CJS https alias identity");
check(isBuiltin("https") && isBuiltin("node:https"), "https should be a builtin");
check(builtinModules.includes("https"), "builtinModules should include https");
check(typeof https.request === "function", "https.request should be callable");
check(typeof https.Agent === "function", "https should expose a real Agent class");
check(https.globalAgent instanceof https.Agent, "https.globalAgent should be an Agent");
check(https.Agent !== http.Agent, "https.Agent should subclass the http Agent basis");
check(https.globalAgent.keepAlive === true, "https.globalAgent should keep connections alive");

const ca = readFileSync(process.argv[2], "utf8");
const cert = readFileSync(process.argv[3], "utf8");
const key = readFileSync(process.argv[4], "utf8");

function listen(server) {
    return new Promise((resolve, reject) => {
        const onError = (error) => {
            server.off("listening", onListening);
            reject(error);
        };
        const onListening = () => {
            server.off("error", onError);
            resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(0, "127.0.0.1");
    });
}

function close(server) {
    return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
    });
}

function readAll(stream) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        stream.on("end", () => resolve(Buffer.concat(chunks)));
        stream.on("error", reject);
    });
}

function done(requestObject) {
    return new Promise((resolve, reject) => {
        requestObject.once("response", (response) => {
            readAll(response).then((body) => resolve({ response, body }), reject);
        });
        requestObject.once("error", reject);
    });
}

function failed(requestObject) {
    return new Promise((resolve, reject) => {
        requestObject.once("response", () => reject(new Error("request unexpectedly succeeded")));
        requestObject.once("error", resolve);
    });
}

function throwsCode(callback, code, message) {
    try {
        callback();
    } catch (error) {
        equal(error.code, code, message);
        return;
    }
    fail(message + " (did not throw)");
}

check(createServer(() => {}).listenerCount('request') === 1, 'listener-only server');
check(createServer({key}).listening === false, 'credentials may be installed before listen');
for (const options of [{ key, cert:'not a certificate' }, { cert, key:'not a key' }]) {
    let rejected = false;
    try { createServer(options); } catch(error) { rejected = error instanceof Error; }
    check(rejected, 'invalid credentials must fail during construction');
}

const seen = [];
const server = createServer({ key, cert }, async (requestMessage, response) => {
    try {
        seen.push(requestMessage.url);
        const body = await readAll(requestMessage);
        if (requestMessage.url === "/slow") return;
        if (requestMessage.url === "/delayed") {
            setTimeout(() => {
                response.statusCode = 200;
                response.end("delayed-ok");
            }, 60);
            return;
        }
        if (requestMessage.url === "/destroy-response") {
            setTimeout(() => response.destroy(), 10);
            return;
        }
        if (requestMessage.url === "/sink") {
            let checksum = 0;
            for (let index = 0; index < body.length; index += 1) {
                checksum = (checksum + body[index]) % 0x100000000;
            }
            response.end(body.length + " " + checksum);
            return;
        }
        response.setHeader("content-type", "text/plain");
        response.setHeader("x-method", requestMessage.method);
        response.setHeader("x-client-header", requestMessage.headers["x-client"] || "");
        response.setHeader("x-request-url", requestMessage.url);
        response.writeHead(200);
        response.write("echo:");
        response.end(requestMessage.method + ":" + body.toString("utf8"));
    } catch (error) {
        response.statusCode = 500;
        response.end("handler error: " + error.message);
    }
});
await listen(server);
const address = server.address();
check(address !== null, "server.address() should be available");
check(address.port > 0, "server.address() should expose the port");
equal(server.listening, true, "server.listening");
const origin = "https://127.0.0.1:" + address.port;

{
    const { response, body } = await done(get(origin + "/echo", { ca }));
    equal(response.statusCode, 200, "GET status");
    equal(response.statusMessage, "OK", "GET status message");
    equal(response.httpVersion, "1.1", "GET HTTP version");
    equal(body.toString("utf8"), "echo:GET:", "GET body");
}

{
    const requestObject = request(origin + "/echo", {
        ca,
        method: "POST",
        headers: { "X-Client": "fixture" }
    });
    requestObject.write("hello ");
    requestObject.end("world");
    const { response, body } = await done(requestObject);
    equal(response.statusCode, 200, "POST status");
    equal(response.headers["x-method"], "POST", "POST method");
    equal(response.headers["x-client-header"], "fixture", "POST header");
    equal(response.headers["x-request-url"], "/echo", "POST URL");
    equal(body.toString("utf8"), "echo:POST:hello world", "POST body");
}

{
    const { body } = await done(get(origin + "/echo", { ca: Buffer.from(ca) }));
    equal(body.toString("utf8"), "echo:GET:", "ca Buffer should be accepted");
}

{
    const { body } = await done(get(origin + "/echo", { ca: [ca] }));
    equal(body.toString("utf8"), "echo:GET:", "ca array should be accepted");
}

{
    const { body } = await done(
        get(origin + "/echo", { ca, servername: "localhost" })
    );
    equal(body.toString("utf8"), "echo:GET:", "explicit servername should be accepted");
}

{
    const { body } = await done(get(new NodeURL(origin + "/echo"), { ca }));
    equal(body.toString("utf8"), "echo:GET:", "URL object should be accepted");
}

{
    const { body } = await done(
        get({
            hostname: "127.0.0.1",
            port: address.port,
            path: "/echo",
            ca
        })
    );
    equal(body.toString("utf8"), "echo:GET:", "options object should be accepted");
}

{
    const error = await failed(get(origin + "/echo", {}));
    check(typeof error.code === "string", "untrusted CA should fail with a code");
    check(error.code !== "ECONNREFUSED", "untrusted CA should not be a connection refusal");
}

{
    const tls = require("node:tls");
    const previous = tls.getCACertificates();
    tls.setDefaultCACertificates([ca]);
    const { body } = await done(get(origin + "/echo"));
    equal(body.toString(), "echo:GET:", "https uses new default roots");
    if (typeof fetch === "function") {
        equal(await (await fetch(origin + "/echo")).text(), "echo:GET:", "fetch uses new roots");
    }
    tls.setDefaultCACertificates(previous);
    const error = await failed(get(origin + "/echo"));
    check(error instanceof Error, "https must not reuse a connection from the previous trust store");
    if (typeof fetch === "function") {
        let rejected = false;
        try { await fetch(origin + "/echo"); } catch { rejected = true; }
        check(rejected, "fetch must invalidate its cached TLS configuration");
    }
}

{
    const error = await failed(get(origin + "/echo", { ca, servername: "wrong.example" }));
    equal(error.code, "ERR_TLS_CERT_ALTNAME_INVALID", "wrong servername should fail hostname verification");
}

{
    const error = await failed(get(origin + "/echo", { ca: "not a certificate" }));
    check(error instanceof Error && typeof error.code === 'string', 'invalid CA input must leave the server untrusted');
}

{
    const { body } = await done(get(origin + "/echo", { rejectUnauthorized: false }));
    equal(body.toString(), "echo:GET:", "explicit verification override");
    const error = await failed(get(origin + "/echo"));
    check(error instanceof Error, "strict requests must not reuse unverified connections");
}

throwsCode(
    () => get(origin + "/echo", { ca, protocol: "http:" }),
    "ERR_INVALID_PROTOCOL",
    "https should reject http protocol"
);

throwsCode(
    () => http.get("https://127.0.0.1/", { ca }),
    "ERR_INVALID_PROTOCOL",
    "http should keep rejecting https protocol"
);

{
    const requestObject = request(origin + "/slow", { ca, method: "GET" });
    const outcome = new Promise((resolve, reject) => {
        let abortSeen = false;
        requestObject.on("abort", () => {
            abortSeen = true;
        });
        requestObject.on("error", () => {});
        requestObject.on("close", () => {
            if (!abortSeen) {
                reject(new Error("https request did not emit abort"));
                return;
            }
            resolve();
        });
    });
    requestObject.end();
    setTimeout(() => requestObject.abort(), 20);
    await outcome;
}

function trackEvents(requestObject) {
    const events = [];
    for (const name of ["abort", "error", "close", "response", "finish", "timeout"]) {
        requestObject.on(name, (arg) => {
            events.push(name + (name === "error" ? ":" + arg.code : ""));
        });
    }
    return events;
}

if (typeof AbortController === "function") {
// AbortSignal already aborted: fail without sending a request.
{
    const controller = new AbortController();
    controller.abort();
    const requestObject = get(origin + "/never", { ca, signal: controller.signal });
    const events = trackEvents(requestObject);
    await new Promise((resolve) => requestObject.once("close", resolve));
    equal(events.join(","), "error:ABORT_ERR,close", "https already aborted signal events");
    check(!seen.includes("/never"), "https aborted signal must not reach the server");
}

// AbortSignal while the TLS request is in flight.
{
    const controller = new AbortController();
    const requestObject = get(origin + "/slow", { ca, signal: controller.signal });
    const events = trackEvents(requestObject);
    await new Promise((resolve) => setTimeout(resolve, 40));
    controller.abort();
    await new Promise((resolve) => requestObject.once("close", resolve));
    equal(events.join(","), "finish,error:ABORT_ERR,close", "https signal abort events");
}
}

// Timeout option fires without destroying, then destroy closes exactly once.
{
    const requestObject = get(origin + "/slow", { ca, timeout: 30 });
    const events = trackEvents(requestObject);
    equal(requestObject.timeout, 30, "https options.timeout property");
    await new Promise((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error("https timeout event was not emitted")),
            2000
        );
        requestObject.once("timeout", () => {
            clearTimeout(timer);
            resolve();
        });
    });
    requestObject.destroy();
    await new Promise((resolve) => requestObject.once("close", resolve));
    equal(events.filter((name) => name === "timeout").length, 1, "https timeout fires once");
    equal(
        events.filter((name) => name === "error:ECONNRESET").length,
        1,
        "https destroy after timeout reports one error"
    );
    equal(events[events.length - 1], "close", "https close is last");
}

// A 512 KiB body over TLS with an explicit Content-Length.
{
    const size = 512 * 1024;
    const payload = Buffer.alloc(size);
    let checksum = 0;
    for (let index = 0; index < size; index += 1) {
        const value = (index * 17 + 3) & 0xff;
        payload[index] = value;
        checksum = (checksum + value) % 0x100000000;
    }
    const requestObject = request(origin + "/sink", {
        ca,
        method: "POST",
        headers: { "content-length": String(size) }
    });
    requestObject.on("error", () => {});
    requestObject.end(payload);
    const { body } = await done(requestObject);
    equal(body.toString("utf8"), size + " " + checksum, "https large body round-trip");
}

// Destroy while the TLS handshake is still pending must settle immediately.
{
    const sockets = [];
    const stallServer = net.createServer((socket) => {
        sockets.push(socket);
        socket.on("error", () => {});
    });
    await new Promise((resolve, reject) => {
        stallServer.once("error", reject);
        stallServer.listen(0, "127.0.0.1", resolve);
    });
    const stallPort = stallServer.address().port;
    const requestObject = https.request({
        hostname: "127.0.0.1",
        port: stallPort,
        path: "/",
        ca,
        servername: "localhost"
    });
    const events = trackEvents(requestObject);
    requestObject.end();
    await new Promise((resolve) => setTimeout(resolve, 40));
    requestObject.destroy();
    await new Promise((resolve) => requestObject.once("close", resolve));
    equal(events.filter((name) => name === "close").length, 1, "handshake abort closes once");
    equal(
        events.filter((name) => name.startsWith("error")).length,
        1,
        "handshake abort reports one error"
    );
    check(!events.includes("response"), "handshake abort must not produce a response");
    for (const socket of sockets) socket.destroy();
    await close(stallServer);
}

// A keepAlive HTTPS Agent reuses the installed TLS connection.
{
    const agent = new https.Agent({ keepAlive: true, maxSockets: 1, ca });
    const fetchWithAgent = (path) =>
        new Promise((resolve, reject) => {
            const requestObject = get(origin + path, { agent }, (response) => {
                readAll(response).then(
                    (body) => resolve({ requestObject, response, body }),
                    reject
                );
            });
            requestObject.once("error", reject);
        });
    const first = await fetchWithAgent("/echo");
    const second = await fetchWithAgent("/echo");
    equal(first.requestObject.reusedSocket, false, "HTTPS first request should not be reused");
    equal(second.requestObject.reusedSocket, true, "HTTPS second request should reuse TLS state");
    equal(first.body.toString("utf8"), "echo:GET:", "HTTPS first reused body");
    equal(second.body.toString("utf8"), "echo:GET:", "HTTPS second reused body");
    agent.destroy();
}

{
    const agent = new https.Agent({ keepAlive: false });
    const req = get(origin + "/echo", { ca, agent }, (res) => res.resume());
    await new Promise((resolve, reject) => {
        req.once("error", reject);
        req.once("close", resolve);
    });
    equal(Object.keys(agent.sockets).length, 0, "closed TLS socket removed before request close");
    equal(agent.totalSocketCount, 0, "closed TLS socket released");
}

{
    const socketPath = process.platform === "win32"
        ? "\\\\.\\pipe\\nanojs-https-" + process.pid
        : process.argv[3] + ".sock";
    const local = createServer({ cert, key }, (req, res) => res.end("bye"));
    await new Promise((resolve, reject) => {
        local.once("error", reject);
        local.listen(socketPath, resolve);
    });
    const { body } = await done(get({ socketPath, agent: false, rejectUnauthorized: false }));
    equal(body.toString(), "bye", "TLS response over local socket");
    await close(local);
}

// Destroying the server response before end resets the TLS client.
{
    const requestObject = get(origin + "/destroy-response", { ca });
    const events = trackEvents(requestObject);
    await new Promise((resolve) => requestObject.once("close", resolve));
    equal(events.join(","), "finish,error:ECONNRESET,close", "https response destroy events");
    const { body } = await done(get(origin + "/echo", { ca }));
    equal(body.toString("utf8"), "echo:GET:", "https server still serves after response destroy");
}

{
    const raw = net.connect(address.port, "127.0.0.1");
    await new Promise((resolve, reject) => {
        raw.once("connect", resolve);
        raw.once("error", reject);
    });
    await close(server);
    raw.destroy();
    equal(server.listening, false, "server.listening should be false after close");
    equal(server.address(), null, "server.address() should be null after close");
}

process.stdout.write("node-https ok\n");
