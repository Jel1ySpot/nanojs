// Additional node:http client lifecycle coverage: AbortSignal, setTimeout,
// manual abort/destroy, completed-request cleanup, URL/options auth, repeated
// headers, large buffered bodies, and server response destruction.
//
// Runnable as `nanojs tests/fixtures/node-http-extra.mjs` (no arguments).
import http from "node:http";
import net from "node:net";
import { Buffer } from "node:buffer";
import { Writable } from "node:stream";
import assert from "node:assert/strict";

// A user-created response writes to its assigned socket without a native request.
{
    const req = { method: "GET", httpVersionMajor: 1, httpVersionMinor: 1 };
    const res = new http.ServerResponse(req);
    assert.equal(res.req, req);
    let wire = "";
    res.assignSocket(new Writable({
        write(chunk, encoding, callback) {
            wire += chunk.toString();
            callback();
        },
    }));
    res.writeHead(201, { "X-Test": "yes" });
    assert.ok(res._header.includes("X-Test: yes\r\n"));
    await new Promise((resolve, reject) => {
        res.once("finish", resolve);
        res.once("error", reject);
        res.end("ok");
    });
    assert.ok(wire.startsWith("HTTP/1.1 201 Created\r\n"));
    assert.ok(wire.endsWith("\r\n2\r\nok\r\n0\r\n\r\n"));
    new http.ServerResponse(req).destroy();
}

function fail(message) {
    throw new Error("node-http-extra: " + message);
}

function check(condition, message) {
    if (!condition) fail(message);
}

function equal(actual, expected, message) {
    if (actual !== expected) {
        fail(message + " (expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual) + ")");
    }
}

function throwsCode(callback, code, message) {
    try {
        callback();
    } catch (error) {
        equal(error.code, code, message + " (code)");
        return;
    }
    fail(message + " (did not throw)");
}

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.once("listening", resolve);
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, message) {
    for (let index = 0; index < 100; index += 1) {
        if (predicate()) return;
        await sleep(10);
    }
    fail(message || "condition was not reached");
}

function track(request) {
    const events = [];
    for (const name of ["abort", "error", "close", "response", "finish", "timeout"]) {
        request.on(name, (arg) => {
            events.push(name + (name === "error" ? ":" + arg.code : ""));
        });
    }
    return events;
}

function bodyAndResponse(request) {
    return new Promise((resolve, reject) => {
        request.once("response", (response) => {
            readAll(response).then((body) => resolve({ response, body }), reject);
        });
        request.once("error", reject);
    });
}

const seen = [];
const server = http.createServer(async (request, response) => {
    seen.push(request.url);
    try {
        if (request.url === "/slow") {
            // Never respond; client-side lifecycle tests own the outcome.
            return;
        }
        if (request.url === "/delayed") {
            setTimeout(() => {
                response.statusCode = 200;
                response.end("delayed-ok");
            }, 150);
            return;
        }
        if (request.url === "/destroy-response") {
            setTimeout(() => response.destroy(), 10);
            return;
        }
        if (request.url === "/echo") {
            const body = await readAll(request);
            let checksum = 0;
            for (let index = 0; index < body.length; index += 1) {
                checksum = (checksum + body[index]) % 0x100000000;
            }
            response.setHeader("content-type", "text/plain");
            response.setHeader("x-authorization", request.headers.authorization || "");
            response.setHeader("x-cookie", request.headers.cookie || "");
            response.setHeader("x-multi", request.headers["x-multi"] || "");
            response.setHeader("x-content-length", request.headers["content-length"] || "");
            response.end(
                request.method +
                    " " +
                    request.url +
                    " " +
                    body.length +
                    " " +
                    checksum
            );
            return;
        }
        response.end("ok");
    } catch (error) {
        try {
            response.statusCode = 500;
            response.end("handler error: " + error.message);
        } catch {}
    }
});
server.on("clientError", () => {});

await listen(server);
const address = server.address();
check(address !== null, "server.address() should be available");
const origin = "http://127.0.0.1:" + address.port;

if (typeof AbortController === "function") {
// 1. Already-aborted signal fails without sending a request.
{
    const controller = new AbortController();
    controller.abort();
    const request = http.get(origin + "/never", { signal: controller.signal });
    const events = track(request);
    await new Promise((resolve) => request.once("close", resolve));
    equal(events.join(","), "error:ABORT_ERR,close", "already aborted signal events");
    equal(request.aborted, false, "signal abort should not set request.aborted");
    check(!seen.includes("/never"), "already aborted signal must not reach the server");
}

// 2. Signal abort before end().
{
    const controller = new AbortController();
    const request = http.request(origin + "/never", { signal: controller.signal });
    const events = track(request);
    controller.abort();
    await new Promise((resolve) => request.once("close", resolve));
    equal(events.join(","), "error:ABORT_ERR,close", "signal abort before end events");
    check(!seen.includes("/never"), "signal abort before end must not reach the server");
}

// 3. Signal abort in flight reports AbortError after finish/close.
{
    const controller = new AbortController();
    const request = http.get(origin + "/slow", { signal: controller.signal });
    const events = track(request);
    await waitFor(() => seen.includes("/slow"), "server should receive the slow request");
    controller.abort();
    await new Promise((resolve) => request.once("close", resolve));
    equal(events.join(","), "finish,error:ABORT_ERR,close", "signal abort in flight events");
}
}

// 4. setTimeout emits timeout without destroying; the response still arrives.
{
    const request = http.get(origin + "/delayed");
    const events = track(request);
    let callbacks = 0;
    request.setTimeout(30, () => {
        callbacks += 1;
    });
    equal(request.timeout, undefined, "setTimeout should not set request.timeout");
    const { response, body } = await bodyAndResponse(request);
    equal(response.statusCode, 200, "delayed response status");
    equal(body.toString("utf8"), "delayed-ok", "delayed response body");
    await sleep(100);
    equal(callbacks, 1, "setTimeout callback should fire exactly once");
    equal(events.filter((name) => name === "timeout").length, 1, "timeout event should fire once");
    equal(events.filter((name) => name === "error").length, 0, "timeout must not fail the request");
    check(events.indexOf("timeout") < events.indexOf("response"), "timeout should precede the response");
}

// 5. options.timeout is reflected on the public property and can be destroyed.
{
    const request = http.get(origin + "/slow", { timeout: 20 });
    const events = track(request);
    equal(request.timeout, 20, "options.timeout should be exposed");
    await waitFor(() => events.includes("timeout"), "options.timeout event");
    request.destroy();
    await new Promise((resolve) => request.once("close", resolve));
    equal(events.filter((name) => name === "timeout").length, 1, "options.timeout should fire once");
    equal(events.filter((name) => name === "error:ECONNRESET").length, 1, "destroy should report ECONNRESET once");
    equal(events[events.length - 1], "close", "close should be the last event");
}

// 6. setTimeout validation matches Node codes.
{
    const request = http.request(origin + "/never");
    request.on("error", () => {});
    throwsCode(() => request.setTimeout(-1), "ERR_OUT_OF_RANGE", "negative timeout");
    throwsCode(() => request.setTimeout("abc"), "ERR_INVALID_ARG_TYPE", "non-number timeout");
    request.destroy();
    await sleep(5);
}

// 7. destroy() in flight reports ECONNRESET once.
{
    const before = seen.length;
    const request = http.get(origin + "/slow");
    const events = track(request);
    await waitFor(() => seen.slice(before).includes("/slow"), "server should receive the slow request");
    request.destroy();
    await new Promise((resolve) => request.once("close", resolve));
    equal(events.join(","), "finish,error:ECONNRESET,close", "destroy in flight events");
}

// 8. destroy(error) preserves the caller's error.
{
    const before = seen.length;
    const request = http.get(origin + "/slow");
    const events = track(request);
    const boom = new Error("boom");
    boom.code = "EBOOM";
    await waitFor(() => seen.slice(before).includes("/slow"), "server should receive the slow request");
    request.destroy(boom);
    await new Promise((resolve) => request.once("close", resolve));
    equal(events.join(","), "finish,error:EBOOM,close", "destroy(error) in flight events");
}

// 9. destroy() before end reports ECONNRESET without sending.
{
    const request = http.request(origin + "/never");
    const events = track(request);
    request.destroy();
    await new Promise((resolve) => request.once("close", resolve));
    equal(events.join(","), "error:ECONNRESET,close", "destroy before end events");
    check(!seen.includes("/never"), "destroy before end must not reach the server");
}

// 10. abort() keeps the deprecated abort event and ECONNRESET.
{
    const before = seen.length;
    const request = http.get(origin + "/slow");
    const events = track(request);
    await waitFor(() => seen.slice(before).includes("/slow"), "server should receive the slow request");
    request.abort();
    await new Promise((resolve) => request.once("close", resolve));
    equal(events.join(","), "finish,abort,error:ECONNRESET,close", "abort in flight events");
}

// 11. abort() before end emits close then abort and sends nothing.
{
    const request = http.request(origin + "/never");
    const events = track(request);
    request.abort();
    await sleep(20);
    equal(events.join(","), "close,abort", "abort before end events");
    check(!seen.includes("/never"), "abort before end must not reach the server");
}

// 12. destroy() after completion is a no-op.
{
    const request = http.get(origin + "/");
    const events = track(request);
    const { body } = await bodyAndResponse(request);
    equal(body.toString("utf8"), "ok", "plain response body");
    await sleep(20);
    const before = events.length;
    request.destroy(new Error("too late"));
    await sleep(20);
    equal(events.length, before, "destroy after completion must not emit events");
}

// 13. URL credentials and options.auth become Basic authorization.
{
    const { body, response } = await bodyAndResponse(
        http.get("http://user:pa%20ss@127.0.0.1:" + address.port + "/echo")
    );
    equal(body.toString("utf8"), "GET /echo 0 0", "URL auth echo body");
    equal(
        response.headers["x-authorization"],
        "Basic " + Buffer.from("user:pa ss").toString("base64"),
        "URL auth header"
    );

    const { response: optionsAuthResponse } = await bodyAndResponse(
        http.get(origin + "/echo", { auth: "a:b" })
    );
    equal(
        optionsAuthResponse.headers["x-authorization"],
        "Basic " + Buffer.from("a:b").toString("base64"),
        "options auth header"
    );
}

// 14. Cookie strings and repeated header arrays reach the server.
{
    const { response } = await bodyAndResponse(
        http.get(origin + "/echo", {
            headers: {
                Cookie: "a=1; b=2",
                "X-Multi": ["one", "two"]
            }
        })
    );
    equal(response.headers["x-cookie"], "a=1; b=2", "cookie header");
    equal(response.headers["x-multi"], "one, two", "repeated header joins");
}

// 15. A 2 MiB buffered body with an explicit Content-Length round-trips.
{
    const size = 2 * 1024 * 1024;
    const payload = Buffer.alloc(size);
    let expectedChecksum = 0;
    for (let index = 0; index < size; index += 1) {
        const value = (index * 31 + 7) & 0xff;
        payload[index] = value;
        expectedChecksum = (expectedChecksum + value) % 0x100000000;
    }
    const request = http.request(origin + "/echo", {
        method: "POST",
        headers: { "content-length": String(size) }
    });
    request.on("error", () => {});
    request.end(payload);
    const { body } = await bodyAndResponse(request);
    equal(
        body.toString("utf8"),
        "POST /echo " + size + " " + expectedChecksum,
        "large body round-trip"
    );
}

// 16. ServerResponse.destroy() before end aborts the client connection.
{
    const request = http.get(origin + "/destroy-response");
    const events = track(request);
    await new Promise((resolve) => request.once("close", resolve));
    equal(events.join(","), "finish,error:ECONNRESET,close", "server response destroy events");
    const { body } = await bodyAndResponse(http.get(origin + "/"));
    equal(body.toString("utf8"), "ok", "server still serves after response destroy");
}

// 17. The request deadline starts on connection.
{
    const probe = http.createServer();
    equal(probe.requestTimeout, 300000, "default server.requestTimeout");
    probe.requestTimeout = 100;
    await listen(probe);
    const port = probe.address().port;
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => {});
    await new Promise((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
    });
    const timeoutError = await new Promise((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error("requestTimeout did not fire")),
            2000
        );
        probe.once("clientError", (clientError) => {
            clearTimeout(timer);
            resolve(clientError);
        });
    });
    equal(timeoutError.code, "ERR_HTTP_REQUEST_TIMEOUT", "requestTimeout rejection code");
    socket.destroy();
    await close(probe);
}

await close(server);
process.stdout.write("node-http-extra ok\n");
