# node:http2

`node:http2` is a real HTTP/2 implementation over the vendored nghttp2 C
library. It does not synthesize HTTP/2 from HTTP/1.1 and never starts a Node,
Tokio, or libuv runtime.

## Transport

- h2c with prior knowledge (`http://` authorities and plain TCP servers).
- TLS with ALPN `h2` (`https://` authorities and
  `http2.createSecureServer({ key, cert })`) through rustls.
- One connection per `Http2Session`.
- `async-net` owns the socket; nanojs' own event loop owns task scheduling.
- nghttp2 owns framing, HPACK, SETTINGS, flow control, CONTINUATION assembly,
  RST_STREAM, GOAWAY, and protocol validation.

Client TLS uses the Mozilla root store from `webpki-roots`. `ca` replaces those
roots with the supplied PEM string, Buffer/view, or array; `servername` sets
SNI and the name checked against the peer certificate. Verification cannot be
disabled: `rejectUnauthorized: false` throws `ERR_NOT_SUPPORTED`. Client
certificate/key, PFX, passphrase, custom secure contexts, protocol-version
pins, and custom cipher/curve/DH options are rejected instead of silently
ignored.

Server TLS requires both `key` and `cert` PEM values (string, Buffer/view, or
array) and selects ALPN `h2`. `allowHTTP1`, PFX credentials, encrypted keys
(`passphrase`), and mutual-TLS client-certificate requests are rejected with
`ERR_NANOJS_UNSUPPORTED`.

## JavaScript surface

Client:

- `connect(authority[, options][, listener])` returns a
  `ClientHttp2Session` synchronously. Requests may be created before the TCP
  connect finishes; nghttp2 queues their HEADERS.
- `session.request(headers[, options])` returns a `ClientHttp2Stream`.
  `:method`, `:path`, `:scheme`, and `:authority` receive HTTP/1-style defaults
  when omitted.
- `stream.write()`, `stream.end()`, `stream.setEncoding()`, `stream.pause()`,
  `stream.resume()`, `stream.close([code])`, `stream.destroy()`, and the
  `response`, `data`, `end`, `trailers`, `error`, and `close` events are
  backed by the shared `node:stream` `Duplex`.
- `session.close()`, `session.destroy()`, `session.goaway()`, `ref()`,
  `unref()`, and `setTimeout()` are available. `goaway()` is a graceful close
  and cannot choose the error code.
- `session.ping()` reports `ERR_NANOJS_UNSUPPORTED` through its callback.
- `session.remoteSettings` and `session.localSettings` report the values
  requested by this module; they are not live peer settings.

Server:

- `createServer([options][, onRequest])` returns an `Http2Server`.
- `server.on("stream", (stream, headers) => …)` emits the raw
  `ServerHttp2Stream`. `server.on("request")` is emitted with
  `Http2ServerRequest`/`Http2ServerResponse` wrappers over the same stream,
  matching Node's compatibility API.
- `stream.respond(headers[, options])`, `stream.write()`, and `stream.end()`
  send the response. A server stream that writes or ends before `respond()`
  automatically answers `:status: 200`. Response bodies are suppressed for
  `HEAD` requests and for `1xx`/`204`/`304` status codes.
- `server.listen(port[, host][, callback])`, `server.address()`,
  `server.close([callback])`, `closeAllConnections()`, and
  `closeIdleConnections()` are implemented. `server.close()` stops accepting
  but does not destroy live sessions, matching Node's ownership model.

Shared:

- `Http2Session`, `Http2Stream`, `Http2Server`, and the client/server
  subclasses are exported.
- `constants`, `getDefaultSettings()`, and the `node:http2` CJS/ESM identities
  are implemented. `getPackedSettings()` and `getUnpackedSettings()` throw
  `ERR_NANOJS_UNSUPPORTED`.

## Deliberate gaps

- No HTTP/1.1 fallback (`allowHTTP1`), mutual TLS/client certificates, or HTTP/2
  CONNECT, server push, padding, priority, or WebSocket extended CONNECT.
- `performServerHandshake()` over an existing socket is not available; use
  `createServer()`/`createSecureServer()`.
- No trailers API: `stream.sendTrailers()` throws.
- No `stream.pushStream()`, `session.settings()`, live peer settings, or
  PING/ACK callbacks.
- Backpressure is partial. nghttp2 still enforces connection and stream flow
  control, but this module always drains received DATA into the JS readable
  buffer and acknowledges it without waiting for the consumer. The Rust-side
  outgoing byte queue is also unbounded. Header blocks are capped at 64 KiB
  and 256 pairs, and `_readEvents` returns at most 64 events per call, but the
  pending event queue itself has no byte cap. A writer that never reads, or a
  consumer that never drains, can grow memory.
- `options.settings`, `options.createConnection`, custom weights, and most
  per-request socket options are ignored.

## Native bridge

`src/native/node_http2.rs` exposes integer session, stream, and server handles
to `src/js/node/http2.js`:

- `_createClient`, `_connect`, `_startSession`, `_readEvents`,
  `_request`, `_respond`, `_write`, `_closeStream`, `_closeSession`,
  `_destroySession`, `_disposeSession`.
- `_createServer`, `_createSecureServer`, `_listen`, `_accept`,
  `_closeServer`, `_disposeServer`.

All JS-facing native calls run on the QuickJS thread. Each operation takes
owned `String`/byte/header data; no `Ctx`, `Persistent`, or other JS value is
stored in nghttp2 user data. The driver future and connect/accept futures hold
only the session handles, channels, and `async-net` sockets.

nghttp2 callbacks only touch the `Sink` allocation passed as `user_data`. They
copy header and DATA bytes into owned `Vec`s, enqueue `Event` records, and
never call back into QuickJS. `Sink` is a separate allocation reached through
a raw pointer, so the session mutex/`RefCell` is never re-entered from a
callback. `Core::drop` calls `nghttp2_session_del` before freeing the sink.

`nghttp2_session_mem_recv2` and `nghttp2_session_mem_send2` drive the state
machine. Incoming data is copied before the callback returns. `mem_send2`
output is copied into a Rust `Vec` before the socket write, so no nghttp2
internal buffer crosses an `await`. A data-provider callback copies from the
per-stream outgoing queue and returns `NGHTTP2_ERR_DEFERRED` when the producer
has not ended and no bytes are available; JS `write()`/`end()` resume it.

## Dependency and build

`Cargo.toml` uses:

```toml
async-io = [..., "dep:libnghttp2-sys", ...]
libnghttp2-sys = { version = "0.1.13", optional = true }
```

The resolved version is `libnghttp2-sys v0.1.13+1.68.1`. It vendors nghttp2
1.68.1 and builds it through `cc`; no system nghttp2 package is required and
the Nix dev shell only needs its existing C compiler toolchain. `Cargo.lock`
already contains the `libnghttp2-sys` entry. On Linux x86-64 the crate and
the fixture were verified with the repository's `nix develop --offline
path:./nix` shell.

## Verification

- `tests/fixtures/node-http2.mjs` passes: CJS/ESM identity, h2c server and
  client, two concurrent streams, multi-write request bodies, streamed
  responses, `additionalHeaders`, automatic `:status: 200` when a server
  stream writes without `respond()`, local RST, session close, and a refused
  connection.
- `tests/fixtures/node-http2-tls.mjs` passes with the checked-in
  `tests/fixtures/tls/{ca.pem,localhost.pem,localhost.key}`: TLS server and
  client, ALPN `h2` negotiation, response headers/body, request and session
  `close` ordering, explicit `ca` trust, and default trust-store rejection.
  The fixture has a 10-second watchdog so a stalled handshake or stream fails
  instead of hanging the suite.
- Both HTTP/2 fixtures passed 10 consecutive runs each under a 60-second
  external watchdog.
- Heterogeneous checks against Node 24: a Node `http2.connect` client received
  `hello-from-nanojs` from a nanojs `createServer` instance, and a nanojs
  client received `hello-from-node` (data, end, then close) from a Node
  `http2.createServer`.
- Heterogeneous TLS checks against Node 24: a Node `http2.connect` client
  (asserting `session.alpnProtocol === "h2"`) received `hello-from-nanojs`
  from a nanojs `createSecureServer` instance, and a nanojs client received
  `hello-from-node` from a Node `http2.createSecureServer`.

The fixtures are registered as `node_fixture_http2` and
`node_fixture_http2_tls` in `tests/cli.rs`. `"node:http2"` is also listed in
the bootstrap's `ASYNC_ONLY_BUILTINS`, so a build without `async-io` reports
the correct missing feature.
