import http, {
    createServer,
    STATUS_CODES,
    validateHeaderName
} from "node:http";
import { Buffer } from "node:buffer";

function fail(message) {
    throw new Error("node-http: " + message);
}

function check(condition, message) {
    if (!condition) fail(message);
}

function equal(actual, expected, message) {
    if (actual !== expected) {
        fail(message + " (expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual) + ")");
    }
}

check(createServer === http.createServer, "ESM named createServer should match the default export");
equal(STATUS_CODES[200], "OK", "STATUS_CODES should be exported");
check(typeof validateHeaderName === "function", "validateHeaderName should be exported");

function listen(server, port, host) {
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
        server.listen(port, host);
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

function requestOnce(request, onResponse) {
    return new Promise((resolve, reject) => {
        request.once("response", (response) => {
            readAll(response).then((body) => {
                resolve({ response, body });
            }, reject);
        });
        request.once("error", reject);
        onResponse(request);
    });
}

function get(url) {
    return new Promise((resolve, reject) => {
        const request = http.get(url, (response) => {
            readAll(response).then((body) => resolve({ response, body }), reject);
        });
        request.once("error", reject);
    });
}

const server = http.createServer(async (request, response) => {
    try {
        const body = await readAll(request);
        if (request.url === "/file") {
            check(request.headers.hasOwnProperty("origin"), "CORS origin");
            equal(request.connection, request.socket, "connection alias");
            equal(request.socket.remoteAddress, "127.0.0.1", "log IP");
            equal(request.socket.localPort, server.address().port, "local port");
            check(request.socket.remotePort > 0, "remote port");
            equal(response.socket, request.socket, "response socket");
            equal(response.req, request, "response request");
            equal(response.writable, true, "response writable");
            response.setHeader("Content-Length", 12);
            response.end();
            return;
        }
        if (request.url === "/echo") {
            response.setHeader("content-type", "text/plain");
            response.setHeader("x-method", request.method);
            response.setHeader("x-client-header", request.headers["x-client"] || "");
            response.setHeader("x-request-url", request.url);
            response.setHeader("x-http-version", request.httpVersion);
            response.writeHead(200);
            response.write("echo:");
            response.end(request.method + ":" + body.toString("utf8"));
            return;
        }
        if (request.url === "/headers") {
            response.setHeader("X-Test", "yes");
            check(response.getHeader("x-test") === "yes", "getHeader should be case-insensitive");
            response.writeHead(201, "Created", { "X-Extra": "one" });
            response.end("created");
            return;
        }
        if (request.url === "/status") {
            response.statusCode = 204;
            response.end();
            return;
        }
        if (request.url === "/slow") {
            // Intentionally never respond; the client aborts.
            return;
        }
        response.statusCode = 404;
        response.end("missing");
    } catch (error) {
        response.statusCode = 500;
        response.end("handler error: " + error.message);
    }
});

await listen(server, 0, "127.0.0.1");
const address = server.address();
check(address !== null, "server.address() should be available after listening");
check(address.port > 0, "server.address() should expose the bound port");
check(address.family === "IPv4", "server should report an IPv4 family");
check(address.address === "127.0.0.1", "server should bind the requested host");
equal(server.listening, true, "server.listening should be true");
const origin = "http://127.0.0.1:" + address.port;
const head = await requestOnce(
    http.request(origin + "/file", { method: "HEAD", headers: { Origin: origin } }),
    (req) => req.end()
);
equal(head.response.statusCode, 200, "HEAD metadata");
equal(head.response.headers["content-length"], "12", "HEAD representation length");
equal(head.body.length, 0, "HEAD body");

{
    const { response, body } = await requestOnce(
        http.request(origin + "/echo", { method: "POST", headers: { "X-Client": "fixture" } }),
        (request) => {
            request.write("hello ");
            request.end("world");
        }
    );
    equal(response.statusCode, 200, "POST status");
    equal(response.statusMessage, "OK", "POST status message");
    equal(response.headers["x-method"], "POST", "server should receive the method");
    equal(response.headers["x-client-header"], "fixture", "server should receive request headers");
    equal(response.headers["x-request-url"], "/echo", "server should receive the request target");
    equal(response.headers["x-http-version"], "1.1", "server should report HTTP/1.1");
    equal(body.toString("utf8"), "echo:POST:hello world", "POST body should round-trip");
}

{
    const { response } = await new Promise((resolve, reject) => {
        const request = http.get(
            { port: address.port, path: "/status" },
            (incoming) => {
                readAll(incoming).then((body) => resolve({ response: incoming, body }), reject);
            }
        );
        request.once("error", reject);
    });
    equal(response.statusCode, 204, "options-only request should use the loopback default");
}

{
    const { response, body } = await get(origin + "/headers");
    equal(response.statusCode, 201, "custom status");
    equal(response.statusMessage, "Created", "custom status message");
    equal(response.headers["x-test"], "yes", "custom header should round-trip");
    equal(response.headers["x-extra"], "one", "writeHead headers should round-trip");
    equal(body.toString("utf8"), "created", "writeHead body");
}

{
    const { response, body } = await get(origin + "/status");
    equal(response.statusCode, 204, "204 status");
    equal(body.length, 0, "204 body should be empty");
}

{
    const response = await get(origin + "/missing");
    equal(response.response.statusCode, 404, "missing route status");
    equal(response.body.toString("utf8"), "missing", "missing route body");
}

{
    const results = await Promise.all([
        get(origin + "/echo"),
        get(origin + "/echo"),
        get(origin + "/echo"),
        get(origin + "/echo")
    ]);
    for (const result of results) {
        equal(result.response.statusCode, 200, "concurrent status");
        equal(result.body.toString("utf8"), "echo:GET:", "concurrent empty GET body");
    }
}

{
    const aborted = new Promise((resolve, reject) => {
        const request = http.request(origin + "/slow", { method: "GET" });
        let abortSeen = false;
        let errorSeen = null;
        request.on("abort", () => {
            abortSeen = true;
        });
        request.on("error", (error) => {
            errorSeen = error;
        });
        request.on("close", () => {
            if (!abortSeen) {
                reject(new Error("client request did not emit abort"));
                return;
            }
            resolve(errorSeen);
        });
        request.end();
        setTimeout(() => request.abort(), 20);
    });
    const error = await aborted;
    check(error === null || error.code === "ECONNRESET", "aborted request should fail with ECONNRESET");
}

{
    let rejected = false;
    try {
        const request = http.request(origin + "/echo");
        try { request.setHeader("bad header", "value"); } finally { request.abort(); }
    } catch (error) {
        rejected = error.code === "ERR_INVALID_HTTP_TOKEN";
    }
    check(rejected, "invalid header names should be rejected");
}

{
    let protocolError = false;
    try {
        http.request("https://127.0.0.1/");
    } catch (error) {
        protocolError = error.code === "ERR_INVALID_PROTOCOL";
    }
    check(protocolError, "https URLs should be rejected explicitly");
}

{
    let framingError = false;
    try {
        const request = http.request(origin + "/echo");
        request.setHeader("transfer-encoding", "gzip");
        try { request.end(); } finally { request.abort(); }
    } catch (error) {
        framingError = error.code === "ERR_INVALID_ARG_VALUE";
    }
    check(framingError, "requests should reject unsupported transfer codings");
}

await close(server);
equal(server.listening, false, "server.listening should be false after close");
equal(server.address(), null, "server.address() should be null after close");

{
    const probe = http.createServer();
    await listen(probe, 0, "127.0.0.1");
    const port = probe.address().port;
    await close(probe);
    const error = await new Promise((resolve, reject) => {
        const request = http.get("http://127.0.0.1:" + port + "/", () => {
            reject(new Error("connection to a closed port unexpectedly succeeded"));
        });
        request.on("error", resolve);
    });
    equal(error.code, "ECONNREFUSED", "connection refusal should carry ECONNREFUSED");
}

process.stdout.write("node-http ok\n");
