// HTTP/2 over TLS with the checked-in test CA. The harness passes
// <ca.pem> <localhost.pem> <localhost.key> as argv[2..4].
import http2, { connect, createSecureServer } from "node:http2";
import fs from "node:fs";

const [caPath, certPath, keyPath] = process.argv.slice(2);
const ca = fs.readFileSync(caPath, "utf8");
const cert = fs.readFileSync(certPath, "utf8");
const key = fs.readFileSync(keyPath, "utf8");
const watchdog = setTimeout(() => {
    throw new Error("node-http2-tls: timed out");
}, 10000);

function fail(message) {
    throw new Error("node-http2-tls: " + message);
}

function check(condition, message) {
    if (!condition) fail(message);
}

const server = createSecureServer({ key, cert });
server.on("stream", (stream) => {
    stream.respond({ ":status": 200, "content-type": "text/plain", "x-secure": "h2" });
    stream.end("secure-h2");
});
await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
});
const { port } = server.address();

const permissive = connect("https://localhost:" + port, { rejectUnauthorized: false });
await new Promise((resolve, reject) => {
    permissive.once("connect", resolve);
    permissive.once("error", reject);
});
const closed = new Promise((resolve) => permissive.once("close", resolve));
permissive.close();
await closed;

const session = connect("https://localhost:" + port, { ca });
await new Promise((resolve, reject) => {
    session.once("connect", resolve);
    session.once("error", reject);
});
const request = session.request({ ":path": "/" });
const requestClosed = new Promise((resolve) => request.once("close", resolve));
const chunks = [];
const body = await new Promise((resolve, reject) => {
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.once("error", reject);
    request.end();
});
check(body === "secure-h2", "TLS response body");
check(request.headers[":status"] === 200, "TLS response status");
check(request.headers["x-secure"] === "h2", "TLS response header");
await requestClosed;
check(request.closed === true, "stream closed");

let untrusted = null;
const untrustedSession = connect("https://localhost:" + port);
untrustedSession.once("error", (error) => {
    untrusted = error;
    untrustedSession.destroy();
});
await new Promise((resolve) => untrustedSession.once("close", resolve));
check(untrusted !== null, "default trust store must reject the test CA");

const sessionClosed = new Promise((resolve) => session.once("close", resolve));
session.close();
await sessionClosed;
await new Promise((resolve) => server.close(resolve));
clearTimeout(watchdog);
process.stdout.write("node-http2-tls-ok\n");
