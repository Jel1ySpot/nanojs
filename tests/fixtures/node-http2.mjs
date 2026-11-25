import http2, {
    ClientHttp2Session,
    ClientHttp2Stream,
    Http2Server,
    Http2Session,
    Http2Stream,
    ServerHttp2Session,
    ServerHttp2Stream,
    connect,
    constants,
    createServer,
} from "node:http2";
import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
import { isBuiltin } from "node:module";

function fail(message) {
    throw new Error("node-http2: " + message);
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
check(require("node:http2") === http2, "CJS node:http2 identity");
check(require("http2") === http2, "CJS http2 alias identity");
check(connect === http2.connect, "ESM connect should match the default export");
check(createServer === http2.createServer, "ESM createServer should match the default export");
check(constants === http2.constants, "ESM constants should match the default export");
check(isBuiltin("http2") && isBuiltin("node:http2"), "http2 should be a builtin");
equal(constants.NGHTTP2_CANCEL, 8, "NGHTTP2_CANCEL");
equal(constants.HTTP2_HEADER_STATUS, ":status", "HTTP2_HEADER_STATUS");
check(typeof Http2Session === "function", "Http2Session export");
check(typeof Http2Server === "function", "Http2Server export");
let secureError;
try {
    http2.createSecureServer();
} catch (error) {
    secureError = error;
}
check(
    secureError && secureError.code === "ERR_MISSING_ARGS",
    "createSecureServer should require key and cert",
);
let secureClassError;
try {
    new http2.Http2SecureServer();
} catch (error) {
    secureClassError = error;
}
check(
    secureClassError && secureClassError.code === "ERR_MISSING_ARGS",
    "Http2SecureServer should require key and cert",
);

function once(emitter, name) {
    return new Promise((resolve, reject) => {
        function cleanup() {
            emitter.removeListener(name, onEvent);
            emitter.removeListener("error", onError);
        }
        function onEvent(...args) {
            cleanup();
            resolve(args.length > 1 ? args : args[0]);
        }
        function onError(error) {
            cleanup();
            reject(error);
        }
        emitter.once(name, onEvent);
        emitter.once("error", onError);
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

function listen(server) {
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
    return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
    });
}

let requestEvents = 0;
let serverSession = null;
const server = createServer();
check(server instanceof Http2Server, "createServer should return an Http2Server");
server.on("session", (session) => {
    serverSession = session;
});
server.on("request", () => {
    requestEvents += 1;
});
server.on("stream", (stream, headers) => {
    check(stream instanceof ServerHttp2Stream, "server stream class");
    check(stream instanceof Http2Stream, "server stream base class");
    check(typeof headers[":path"] === "string", "request :path should be present");
    check(typeof headers[":method"] === "string", "request :method should be present");
    const path = headers[":path"];
    if (path === "/echo") {
        const chunks = [];
        stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        stream.on("end", () => {
            stream.respond({
                ":status": 201,
                "content-type": "text/plain",
                "x-echo": headers[":method"],
            });
            stream.end("echo:" + Buffer.concat(chunks).toString("utf8"));
        });
        return;
    }
    if (path === "/slow") {
        stream.respond({ ":status": 200 });
        setTimeout(() => stream.end("late"), 50);
        return;
    }
    if (path === "/stream") {
        stream.additionalHeaders({ "x-extra": "queued" });
        stream.respond({ ":status": 200, "content-type": "text/plain" });
        stream.write("first:");
        setTimeout(() => stream.end("second"), 10);
        return;
    }
    if (path === "/auto") {
        // No respond(): a server stream writing/ending directly must answer 200.
        stream.write("auto:");
        stream.end("done");
        return;
    }
    if (path === "/head") {
        stream.respond({ ":status": 200 });
        stream.write("must-not-be-sent");
        stream.end();
        return;
    }
    if (path === "/hello") {
        stream.respond({ ":status": 200, "content-type": "text/plain" });
        stream.end("hello");
        return;
    }
    stream.respond({ ":status": 404 });
    stream.end("missing");
});

await listen(server);
const address = server.address();
check(address !== null, "server.address() should be available");
check(address.port > 0, "server.address() should expose the bound port");
equal(server.listening, true, "server.listening should be true");

const session = connect("http://127.0.0.1:" + address.port);
check(session instanceof ClientHttp2Session, "connect should return a ClientHttp2Session");
check(session instanceof Http2Session, "client session base class");
check(session.connecting === true, "session.connecting while the socket connects");
await once(session, "connect");
equal(session.connected, true, "session.connected after connect");
equal(session.connecting, false, "session.connecting false after connect");
check(typeof session.remoteSettings === "object", "remoteSettings");
check(typeof session.localSettings === "object", "localSettings");

const hello = session.request({ ":path": "/hello" });
check(hello instanceof ClientHttp2Stream, "client stream class");
check(hello instanceof Http2Stream, "client stream base class");
const helloResponse = new Promise((resolve, reject) => {
    hello.once("response", (headers) => {
        readAll(hello).then((body) => resolve({ headers, body }), reject);
    });
    hello.once("error", reject);
});
hello.end();

const echo = session.request({
    ":path": "/echo",
    ":method": "POST",
    "content-type": "text/plain",
});
const echoResponse = new Promise((resolve, reject) => {
    echo.once("response", (headers) => {
        readAll(echo).then((body) => resolve({ headers, body }), reject);
    });
    echo.once("error", reject);
});
echo.write(Buffer.from("pay", "utf8"));
echo.write(Buffer.from("load", "utf8"));
echo.end();

const streamResponse = new Promise((resolve, reject) => {
    const request = session.request({ ":path": "/stream" });
    request.once("response", (headers) => {
        readAll(request).then((body) => resolve({ headers, body }), reject);
    });
    request.once("error", reject);
    request.end();
});

const autoResponse = new Promise((resolve, reject) => {
    const request = session.request({ ":path": "/auto" });
    request.once("response", (headers) => {
        readAll(request).then((body) => resolve({ headers, body }), reject);
    });
    request.once("error", reject);
    request.end();
});

const headResponse = new Promise((resolve, reject) => {
    const request = session.request({ ":path": "/head", ":method": "HEAD" });
    request.once("response", (headers) => {
        readAll(request).then((body) => resolve({ headers, body }), reject);
    });
    request.once("error", reject);
    request.end();
});

const [helloResult, echoResult, streamResult, autoResult, headResult] = await Promise.all([
    helloResponse,
    echoResponse,
    streamResponse,
    autoResponse,
    headResponse,
]);
equal(helloResult.headers[":status"], 200, "hello status");
equal(helloResult.body.toString("utf8"), "hello", "hello body");
equal(echoResult.headers[":status"], 201, "echo status");
equal(echoResult.headers["x-echo"], "POST", "echo request method header");
equal(echoResult.body.toString("utf8"), "echo:payload", "echo body");
equal(streamResult.headers[":status"], 200, "streamed response status");
equal(streamResult.headers["x-extra"], "queued", "additionalHeaders");
equal(streamResult.body.toString("utf8"), "first:second", "streamed response body");
equal(autoResult.headers[":status"], 200, "auto response status");
equal(autoResult.body.toString("utf8"), "auto:done", "auto response body");
equal(headResult.headers[":status"], 200, "HEAD response status");
equal(headResult.body.length, 0, "HEAD response body must be suppressed");
check(requestEvents >= 5, "server request events");

const slow = session.request({ ":path": "/slow" });
const slowResponse = once(slow, "response");
slow.end();
await slowResponse;
slow.close(constants.NGHTTP2_CANCEL);
await once(slow, "close");
check(slow.closed === true, "reset stream should be closed");

check(serverSession !== null, "server session should be observed");
const serverGoaway = once(serverSession, "goaway");
const closeSession = new Promise((resolve) => session.once("close", resolve));
session.close();
const goawayArgs = await serverGoaway;
equal(goawayArgs[0], 0, "GOAWAY error code");
await closeSession;
equal(session.closed, true, "session.closed after close");
equal(session.destroyed, true, "session.destroyed after close");

await closeServer(server);
equal(server.listening, false, "server.listening after close");

const invalid = new Promise((resolve) => {
    const bad = connect("http://127.0.0.1:1");
    bad.once("error", (error) => {
        check(error instanceof Error, "connect error is an Error");
        bad.once("close", () => resolve(error));
        bad.destroy();
    });
});
const connectError = await invalid;
check(
    connectError.code === "ECONNREFUSED" || connectError.code === "EACCES",
    "connect to a closed port should report a network error, got " + connectError.code,
);

process.stdout.write("node-http2-ok\n");
