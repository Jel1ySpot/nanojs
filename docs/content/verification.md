# Verification

Run these checks from the repository root after setting up the development shell.

## esbuild acceptance

Fixtures live under `fixtures/esbuild/` and are bundled by real esbuild. The
script accepts `ESBUILD` (binary name/path) and `NANOJS` (binary path):

```sh
ESBUILD=esbuild NANOJS=./target/debug/nanojs bash tests/esbuild_acceptance.sh
```

For each fixture, the script compares the source bundle's output with
`nanojs run` on its compiled `.njc` and with the executable produced by
`nanojs build` from that file.

The script uses these esbuild commands with a temporary output directory.

```sh
esbuild fixtures/esbuild/esm/entry.mjs --bundle --platform=node \
  --target=es2022 --format=esm --outfile=/tmp/esm.mjs
esbuild fixtures/esbuild/cjs/entry.cjs --bundle --platform=node \
  --target=es2022 --format=cjs --outfile=/tmp/cjs.cjs
esbuild fixtures/esbuild/iife/entry.js --bundle --platform=node \
  --target=es2022 --format=iife --outfile=/tmp/iife.js
```

The ESM fixture covers bundled relative dependencies, top-level await, Web APIs
(`TextEncoder`, `TextDecoder`, `URL`, timers), `node:fs/promises`, path, and
Buffer, plus `createRequire(import.meta.url)` loading `node:fs` through the
`node:module` facade. The ESM bundle also exercises `node:crypto`
(`createHash`), `node:stream` (`Readable.from`), and `node:util` (`inspect`)
through those same built-in facades. It also consumes a
`Readable` through `node:stream/consumers` (`text`) and checks `isDate`/
`isPromise` from `node:util/types`. The CJS fixture covers `require` of Node
built-ins, Buffer, and synchronous file I/O. The IIFE fixture covers a
browser-style bundle. The fixtures run locally. The test script removes
its temporary bundles and working directories.

## Check feature combinations

```sh
cargo fmt --check
cargo test
cargo test --no-default-features
cargo check --no-default-features
cargo check --no-default-features --features async-io
cargo check --no-default-features --features std-api
cargo check --no-default-features --features winter-tc
cargo check --no-default-features --features node
ESBUILD=esbuild NANOJS=./target/debug/nanojs bash tests/esbuild_acceptance.sh
cargo tree | grep -i tokio
```

For a public API comparison on Linux with Node 24, run
`node tests/node_builtin_parity.mjs ./target/release/nanojs` after building
the default release. The probe checks the active modules' spellings, object
identity, namespace shape, enumerable keys and export types. It permits
additional nanojs exports such as `FileHandle`, HTTP/2 classes and
`vm.SourceTextModule`. On Linux, `fs.lchmod` and `fs.lchmodSync` are functions
in nanojs where Node exposes `undefined`. The nanojs functions reject symlinks
when the platform cannot change their mode. The probe does not test every
method or require support for every module in Node.

Or, using the repository devShell from a checkout named `nanojs`:

```sh
nix develop path:./nix --command bash -c '
  CARGO_TARGET_DIR=/tmp/nanojs-target cargo fmt --check &&
  CARGO_TARGET_DIR=/tmp/nanojs-target cargo test &&
  CARGO_TARGET_DIR=/tmp/nanojs-target cargo test --no-default-features &&
  NANOJS=/tmp/nanojs-target/debug/nanojs ESBUILD=esbuild bash tests/esbuild_acceptance.sh
'
```

All 16 feature combinations are checked in CI-style local runs. The dependency
tree contains `async-io` (2.6 plus the async-h1-private 1.13 for compatibility),
`async-net`, `async-dup`, `blocking`, `futures-lite`, `rustls`,
`futures-rustls`, `async-h1`, `url`, `webpki-roots`, and `rusqlite`/
`libsqlite3-sys` with the bundled SQLite amalgamation; it contains no Tokio
and no libuv.

Verification coverage includes the following checks.

- All 16 feature combinations compile with the devShell Rust 1.95 toolchain.
- Integration tests cover the default build, no features, each individual
  feature and `node,async-io`. They exercise disabled exports, private Web
  constructors, file aliases and exclusive copies, rejection identity,
  Worker descriptor cleanup, and cancellation while reading an upload.
- Per-feature smoke runs: core-only, async-io-only, std-api-only,
  winter-tc-only (no `njs`/Node globals), node-only (sync APIs, no
  nanojs-added Web globals or timers; QuickJS base globals remain), and
  node+async-io (fs/promises and timer promises) pass.
- Real esbuild ESM, CJS, and IIFE bundles run successfully.
- Fetch loopback tests cover text, chunked framing, redirects, request
  string/byte bodies, one-shot response bodies, network failure, and abort.
- `node:https` loopback tests cover GET/POST, custom `ca` strings/Buffers/
  arrays, default trust rejection, wrong-SNI hostname rejection, invalid
  CA/key/cert PEM, explicit `rejectUnauthorized: false` rejection, client
  abort, and server close while a handshake is pending.
- `node:tls` loopback tests cover Node ESM/CJS identity and `net` class
  inheritance, real duplex echo over `connect`/`createServer`, queued writes
  before `secureConnect`, ALPN arrays and length-prefixed Buffers, TLSv1.2/
  TLSv1.3 selection, reusable `SecureContext` objects, `ca` strings/Buffers/
  arrays, default-host verification, explicit correct/wrong `servername`
  verification, default-trust/wrong-hostname rejection, invalid PEM and
  unsupported security options, `ref`/`unref`, inactivity timeouts,
  close-notify half-close, concurrent clients, a stalled plaintext client that
  does not block a later TLS accept, handshake timeout/`tlsClientError` without
  stopping the server, and `server.close()` during a handshake. A separate
  interop test runs a Node 24 TLS client against the nanojs server and a
  nanojs TLS client against a Node 24 TLS server (skipped when `node` is not on
  `PATH`).
- `node:http2` covers h2c and TLS with ALPN `h2`: secure server/client
  request-response, explicit `ca` trust, default trust-store rejection,
  request/session close ordering, and repeated 10-run stability for both
  fixtures. TLS HTTP/1.1 fallback (`allowHTTP1`) and mutual TLS are not
  implemented.
- `njs.heap`/`node:v8` tests cover the pure `std-api` primitive, node-only and
  default builds, real GC node/edge/name batches, closure var-ref/context
  nodes, allocator-counter growth, the CJS/ESM identity of `node:v8`, the
  DevTools flat snapshot schema and counts, stream destroy/close cleanup,
  `close()` idempotence, cyclic value serialization round trips,
  `Serializer`/`Deserializer` multi-value streams, heap-snapshot file output,
  and promise-hook lifecycle. The worker fixture covers cross-thread
  `BroadcastChannel`, synchronous `receiveMessageOnPort`, environment data,
  transfer marks, Web Locks, and `postMessageToThread` acknowledgment; the vm
  fixture covers `compileFunction`, `DONT_CONTEXTIFY`, `createScript`, and
  `measureMemory`.
- The added compatibility surface is covered end-to-end in node-only and/or
  default builds: `node:querystring`, `node:perf_hooks`, `node:console`,
  `node:constants`, `node:diagnostics_channel`, `node:stream/web`,
  `node:stream/consumers`, `node:string_decoder`, `node:readline/promises`,
  `node:util/types`, `node:dgram`, `node:worker_threads`, the `node:test`
  runner (including expected nonzero failures), `node:sqlite`, `fs.watch`/
  `fs.promises.watch`, Node timer `ref`/`unref`, incremental zlib `flush()`,
  `vm.SourceTextModule`, crypto `sign`/`verify`/`KeyObject`/WebCrypto,
  `child_process.fork` JSON IPC, and HTTP `Agent`/keep-alive/upgrade. A
  discovery fixture also verifies ESM/CJS identity for all 39 requested entry
  points, and the two-module fs watch/timer fixtures run with a watchdog.
