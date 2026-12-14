# node:http2

Use HTTP/2 to send multiple requests over a single connection. The default
build includes the client and server. For a custom build, enable both
`node` and `async-io`.

## Start a local server

Save this as `server.mjs` and run `nanojs server.mjs`. Each request opens
a stream. Send the response headers with `respond()` and finish the body
with `end()`.

```js
import { createServer } from "node:http2";

const server = createServer();
server.on("stream", (stream, headers) => {
  stream.respond({ ":status": 200, "content-type": "text/plain" });
  stream.end("Ready on " + headers[":path"]);
});
server.listen(8082, "127.0.0.1");
```

This server speaks cleartext HTTP/2 (h2c) immediately. Use a client that
supports prior knowledge. An HTTP/1.1 upgrade request will fail.

## Make a request

Save this as `client.mjs` and run `nanojs client.mjs` in another terminal.
You should see `200` and `Ready on /health`.

```js
import { connect } from "node:http2";

const session = connect("http://127.0.0.1:8082");
session.on("error", console.error);
const request = session.request({ ":path": "/health" });
request.setEncoding("utf8");
request.on("response", headers => console.log(headers[":status"]));
request.on("data", chunk => console.log(chunk));
request.on("end", () => session.close());
request.on("error", () => session.destroy());
request.end();
```

`connect(authority[, options][, listener])` returns a ClientHttp2Session
immediately. You can call `session.request(headers[, options])` while the
connection opens. The session queues headers and supplies defaults for
missing `:method`, `:path`, `:scheme` and `:authority` fields.

To reuse the connection, issue additional requests on the same session
and close it after the last response. Each ClientHttp2Stream is a Duplex.
Use `write()` for a request body and `end()` to finish sending. Listen for
`response`, `data`, `end`, `trailers`, `error` and `close` as needed.

## Handle requests

Choose one interface for each response.

- For direct access to HTTP/2 headers, use the stream event as above.
  Calling `write()` or `end()` before `respond()` sends status 200.
- For familiar request and response objects, pass a callback to
  `createServer(options, onRequest)` or listen for the request event.
  Http2ServerRequest and Http2ServerResponse wrap the same stream.

The server suppresses response bodies for HEAD and statuses 1xx, 204 and 304.

## Use TLS

Replace the server constructor with the following. Provide your own PEM
key and certificate files. Connect to an https URL matching the certificate.

```js
import { createSecureServer } from "node:http2";
import { readFileSync } from "node:fs";

const server = createSecureServer({
  key: readFileSync("server.key"),
  cert: readFileSync("server.pem"),
});
```

Both sides negotiate `h2` through ALPN. Clients trust Mozilla roots by
default. Pass `ca` to replace them with your own PEM certificates and use
`servername` for SNI and certificate name verification. PEM inputs accept
strings, Buffers, views or arrays.

Setting `rejectUnauthorized: false` throws `ERR_NOT_SUPPORTED`. Clients
reject custom contexts, client credentials, PFX, passphrases, version pins
and custom cipher, curve or DH settings. Servers reject `allowHTTP1`,
encrypted keys, PFX and client certificate requests with
`ERR_NANOJS_UNSUPPORTED`.

## Shut down

| Goal | Method |
| --- | --- |
| Cancel a stream | stream.close(code) or stream.destroy() |
| Finish a session gracefully | session.close() or session.goaway() |
| Stop a session immediately | session.destroy() |
| Stop accepting connections | server.close(callback) |
| Release idle or all connections | server.closeIdleConnections() or server.closeAllConnections() |

`server.close()` leaves live sessions open. For a background client,
`session.unref()` lets the process exit when no other work remains.
Use `ref()` to reverse it and `setTimeout()` to monitor inactivity.
The graceful GOAWAY method does not accept a custom error code.

## Bound memory usage

Drain every response, even if you discard the body. Calling `pause()`
stops JavaScript delivery, but the transport continues to acknowledge
incoming data. Call `resume()` to drain it. Limit concurrent writes and
payload sizes in your application. The outgoing byte queue and pending
event queue can grow without a byte limit.

Header blocks are limited to 64 KiB and 256 pairs. Native reads deliver
up to 64 events per call. These limits do not bound total buffered data.

## Compatibility

The module exports session, stream and server classes, their subclasses,
`constants` and `getDefaultSettings()`. Local and remote settings reflect
requested values. Live peer settings and `session.settings()` are unavailable.

- `session.ping()` reports `ERR_NANOJS_UNSUPPORTED` via callback.
  Packing and unpacking settings throw the same error.
- Sending trailers, server push, CONNECT, WebSockets over CONNECT,
  priority, padding and handshakes on existing sockets are unavailable.
- The implementation ignores `options.settings`, `options.createConnection`,
  weights and most per-request socket options.

## Implementation notes

The C compiler builds the vendored nghttp2 library through libnghttp2-sys.
It handles framing, HPACK, stream flow control and protocol validation.
Rustls handles TLS and async-net owns the sockets.

The JavaScript adapter in `src/js/node/http2.js` passes integer handles to
`src/native/node_http2.rs`. The driver copies bytes from nghttp2 before
awaiting a socket write. Native callbacks queue owned events in a separate
sink. Only the QuickJS thread creates JavaScript values. The session frees
nghttp2 state before releasing its sink. An empty, unfinished stream
defers its data provider until the next write or end.

Run `cargo test --test cli node_fixture_http2` to exercise both cleartext
and TLS fixtures, including concurrent requests and certificate handling.
