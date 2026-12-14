# `node:http2`

Multiplexed HTTP/2 client and server powered by `nghttp2` and `rustls`. Included in default builds (requires `node` and `async-io`).

## Cleartext server (h2c)

Save as `server.mjs` and run `nanojs server.mjs`. Each incoming request opens a stream; send headers with `respond()` and finish with `end()`:

```js
import { createServer } from "node:http2";

const server = createServer();
server.on("stream", (stream, headers) => {
  stream.respond({ ":status": 200, "content-type": "text/plain" });
  stream.end("Ready on " + headers[":path"]);
});
server.listen(8082, "127.0.0.1");
```

`createServer()` serves prior-knowledge h2c directly (HTTP/1.1 upgrade is unsupported).

## Client requests

Save as `client.mjs` and run `nanojs client.mjs` in another terminal to print `200` and `Ready on /health`:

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

`connect(authority[, options][, listener])` returns a `ClientHttp2Session` immediately and queues calls to `session.request()` until the connection is ready, supplying defaults for `:method`, `:path`, `:scheme`, and `:authority`.

Each `ClientHttp2Stream` is a `Duplex`: send request bodies with `write()` / `end()`, reuse one session across multiple requests, and close it when done.

## Stream vs. compatibility handlers

Pick one interface per request:

- **`stream` event** — direct access to HTTP/2 pseudo-headers and stream methods (`write()` / `end()` before `respond()` sends `:status: 200`).
- **`request` event / `createServer(options, onRequest)`** — familiar `Http2ServerRequest` and `Http2ServerResponse` wrappers over the underlying stream.

Response bodies are suppressed automatically for `HEAD` and `1xx` / `204` / `304` statuses.

## TLS (`h2` over ALPN)

Use `createSecureServer()` with PEM key and certificate files:

```js
import { createSecureServer } from "node:http2";
import { readFileSync } from "node:fs";

const server = createSecureServer({
  key: readFileSync("server.key"),
  cert: readFileSync("server.pem"),
});
```

Both ends negotiate `h2` via ALPN. Clients verify against Mozilla roots by default; pass `ca` (PEM string, Buffer, view, or array) to supply custom trust roots and `servername` for SNI and hostname verification.

- `rejectUnauthorized: false` throws `ERR_NOT_SUPPORTED`.
- Custom TLS contexts, client certificates/mTLS, PFX, passphrases, TLS version pins, custom ciphers/curves/DH, `allowHTTP1`, and encrypted server keys throw `ERR_NANOJS_UNSUPPORTED`.

## Lifecycle & shutdown

| Goal | Method |
| --- | --- |
| Cancel a stream | `stream.close(code)` or `stream.destroy()` |
| Close a session gracefully | `session.close()` or `session.goaway()` |
| Tear down a session immediately | `session.destroy()` |
| Stop accepting connections | `server.close(callback)` |
| Close idle or all connections | `server.closeIdleConnections()` / `server.closeAllConnections()` |

`server.close()` leaves active sessions open. Call `session.unref()` on background clients so they don't keep the event loop alive (`ref()` reverses it), and use `setTimeout()` for inactivity timeouts. `session.goaway()` uses the default error code.

## Memory & flow control

- Drain every response stream, even if you discard the body. `pause()` halts JS delivery while the transport continues acknowledging frames; call `resume()` to drain.
- Bound concurrent writes and payload sizes in application code, as outgoing byte queues and pending native events have no global byte cap.
- Header blocks are capped at 64 KiB and 256 header pairs; native polls deliver up to 64 events per batch.

## Supported surface & limits

Exports session, stream, and server classes, `constants`, and `getDefaultSettings()`.

- `session.ping()` reports `ERR_NANOJS_UNSUPPORTED` via callback; `getPackedSettings()` / `getUnpackedSettings()` throw `ERR_NANOJS_UNSUPPORTED`.
- Live peer settings, `session.settings()`, sending trailers, server push, `CONNECT` / WebSockets over `CONNECT`, stream priority, padding, and `performServerHandshake()` on existing sockets are unsupported.
- `options.settings`, `options.createConnection`, stream weights, and most per-request socket options are ignored.

## Implementation notes

Built on vendored `nghttp2` (`libnghttp2-sys`) for framing, HPACK, and flow control, `rustls` for TLS, and `async-net` for sockets. `src/js/node/http2.js` communicates with `src/native/node_http2.rs` via integer handles, copying bytes out of `nghttp2` before awaiting socket writes and queuing owned events onto the JS thread.

Run `cargo test --test cli node_fixture_http2` to test both h2c and TLS fixtures.
