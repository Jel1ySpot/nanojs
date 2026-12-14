# Runtime & features

Rust handles system calls and asynchronous work. QuickJS executes JavaScript on a single thread per engine. The event loop uses async-io without Tokio or libuv.

## Build profiles

All four features are enabled by default. For a smaller API surface, choose the features your script uses.

| Cargo feature | Enables |
| --- | --- |
| `async-io` | Event loop and asynchronous I/O infrastructure |
| `std-api` | The [njs object](../../api/) |
| `winter-tc` | [Web globals](../../api/web/) and async-io |
| `node` | [Node built-ins](../../api/node/), Node globals and std-api |

```sh
cargo build --release --no-default-features --features winter-tc
```

This profile can run a periodic fetch task. It has no Node modules or global njs object. Use `node,async-io` for a Node-style HTTP server without the full Web layer.

## Process lifetime

Active timers and listening sockets keep the loop running. A pending Promise alone does not. Call `unref()` on a Node timer when it should run only while other work exists. Keep callbacks short so that pending I/O gets a turn.

## Trust boundary

Run trusted code with the permissions it needs. Scripts with filesystem and process access can use the privileges of the invoking user. Review bundled dependencies before deploying a long-running service.

## Feature dependencies

```toml
default = ["async-io", "std-api", "winter-tc", "node"]

async-io = ["dep:async-io", "dep:async-net", "dep:async-channel",
            "dep:async-process", "dep:async-h1", "dep:async-dup",
            "dep:blocking", "dep:futures-lite", "dep:futures-util",
            "dep:http-types", "dep:libc", "dep:futures-rustls",
            "dep:rustls", "dep:webpki-roots", "dep:webpki-root-certs",
            "dep:rustls-native-certs", "dep:base64ct", "dep:hickory-proto",
            "dep:libnghttp2-sys"]
std-api  = ["rquickjs-sys/nanojs-heap"]
winter-tc = ["async-io", "dep:url", "dep:ring", "dep:subtle"]
node     = ["std-api", "dep:libc", "dep:idna", "dep:ring", "dep:subtle",
            "dep:url", "dep:flate2", "dep:brotli", "dep:rusqlite"]
```

`async-io` also enables `async-process`, `async-h1`, `http-types`, `libc`,
`hickory-proto`, and the shared rustls/futures-rustls/webpki-roots TLS stack
for the Node network/child modules, DNS, and fetch; `node` adds
`ring`/`subtle` for `node:crypto` and WebCrypto, and `rusqlite` with the
bundled SQLite amalgamation for `node:sqlite` (its session feature requires
`libclang` at build time; the Nix shell sets `LIBCLANG_PATH`).
`node:https` and `node:tls` are present only when both `node` and `async-io`
are enabled, and do not require `winter-tc`.

- `async-io`: reactor-backed event loop, timer infrastructure used by the
  WinterTC and Node layers, interrupted blocking work, and Promise
  settlements. Without `winter-tc` or `node`, no JavaScript timer globals are
  installed.
- `std-api`: exposes `globalThis.njs` with filesystem, process, OS, and heap
  primitives. Async filesystem methods are added when `async-io` is also on.
  The heap primitive compiles the read-only GC visitor feature of the
  vendored `rquickjs-sys`; the crate is patched to `vendor/rquickjs-sys` so the
  C visitor is available to both `std-api` and `node`.
- `winter-tc`: the selected Web platform subset plus fetch. It includes
  `async-io` but not `std-api`; WinterTC-only builds do **not** expose `njs`.
- `node`: Node-compatible JS shims and Node globals (`process`, `Buffer`,
  `global`).
  `node` and `winter-tc` both install the ECMA-402 `Intl` global backed by
  ICU4C (see [Intl](../../api/intl/)).
  `node:module`, `node:url`, `node:util`, `node:util/types`, `node:events`,
  `node:assert`, `node:stream`, `node:stream/web`,
  `node:stream/consumers`, `node:string_decoder`, `node:crypto`,
  `node:zlib`, `node:vm`, `node:async_hooks`, `node:readline`,
  `node:readline/promises`, `node:querystring`, `node:perf_hooks`,
  `node:console`, `node:constants`, `node:diagnostics_channel`, `node:v8`,
  `node:test`, `node:sqlite`, and `node:path/win32` are available in every
  `node` build.
  `node:fs/promises`, `node:timers`, `node:timers/promises`, `node:net`,
  `node:dgram`, `node:http`, `node:http2`, `node:https`, `node:tls`,
  `node:dns`, `node:dns/promises`, `node:tty`, `node:worker_threads`, and
  `node:child_process` additionally require `async-io` and
  are not mounted without it. `node:fs` keeps its synchronous and
  file-descriptor API without `async-io`. File streams, `fs.promises`, `cp`,
  `openAsBlob`, `watchFile`, and `unwatchFile` require `async-io`.
  `fs.watch` additionally requires Linux. The same conditions apply to
  the corresponding ESM named exports.

A WinterTC-only build has the nanojs Web globals but no Node globals or
modules. A Node-only build has synchronous Node built-ins, `process`,
`Buffer`, `global`, and (through the shared WebCrypto facade)
`crypto`, `CryptoKey`, and `DOMException`, but no WinterTC globals (`console`, `fetch`,
`URL`, `TextEncoder`, `AbortController`, Web Streams) and no timers. QuickJS
itself always provides `queueMicrotask`, `atob`, `btoa`, and `performance`;
those are engine globals, not feature-specific additions. With both enabled,
Web globals remain Web-shaped and Node built-ins are available through
`node:*`/bare specifiers.
