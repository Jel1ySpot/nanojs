# nanojs

`nanojs` is a compact JavaScript CLI built on QuickJS (via `rquickjs`) with a
single-threaded, `async-io`-driven event loop. It runs ES modules and CommonJS
bundles, exposes a small WinterTC-style platform subset, and provides selected
Node-compatible built-ins. There is no npm resolution, no Node subprocess
fallback, no Tokio, and no libuv.

```sh
nanojs [--format esm|cjs|auto] <entry> [args...]
```

Examples:

```sh
nanojs app.mjs one two
nanojs bundle.cjs
nanojs --format cjs ambiguous.js
nanojs --format esm script.js
```

`.mjs` and `.js` default to ESM; `.cjs` defaults to CommonJS. `--format`
overrides the entry interpretation. `process.argv` and `njs.process.argv` are
`[executable, absolute-entry, ...args]`. Uncaught exceptions print a JS stack
and exit non-zero. `process.exitCode` and `process.exit()` set the process
status.

## Features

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
  ICU4C (see [Intl](#intl-ecma-402-node-or-winter-tc)).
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

## Building the embedded JavaScript

`cargo build` embeds the selected internal ES modules as source. Editing a JS
file and running Cargo again picks up the change. `cargo build --release`
compiles those modules with the vendored QuickJS on the build host. Cargo
embeds the resulting bytecode from `OUT_DIR`. No separate `qjsc`, Node, or npm
installation is needed for this step.

```sh
NANOJS_BYTECODE=1 cargo test       # exercise the bytecode path in debug builds
NANOJS_BYTECODE=0 cargo build --release  # keep source in an optimized build
```

Precompilation covers only the private module index. User files still go
through the normal source loader. Bytecode is engine-specific and trusted
only as part of this build. Source text is stripped from compiled functions,
so `Function.prototype.toString()` can show `[native code]` for those functions.
Debug line information and virtual filenames remain available.

To add a Node built-in, export its public object or function from an internal
module in `src/js/node/` and add a record to `src/builtins/catalog.rs`. The
default binding is `default`. Use `.binding(...)` to share an implementation
between entries, `.io()` for asynchronous I/O requirements and `prefixed` for
a `node:`-only id. List additional private helper files in
`build/javascript.rs`. Use relative imports for implementation dependencies.
Keep internal modules synchronous so CommonJS can load them without draining
the microtask queue. Startup side effects such as installing globals or
patching the shared filesystem object belong in the bootstrap sequence.

## Architecture

- **One thread owns all JS values.** Rust futures produce owned payloads
  (bytes, strings, metadata, response records); the event loop converts them
  to JS only on the JS thread. `Persistent` values never cross threads.
- **Module loader.** Relative and absolute ESM specifiers resolve to stable
  canonical absolute paths. Exact files are tried first; extensionless paths
  try `.mjs`, `.js`, `.cjs`; directories try `index.mjs`, `index.js`,
  `index.cjs`. Dynamic imports use the same resolver and QuickJS module cache.
  Built-ins use stable `njs:builtin:<canonical>` identifiers. In `node`
  builds, each declared file module receives `import.meta.url` as a
  percent-encoded `file:` URL for its own canonical path; built-in and
  `nanojs:runtime-info` facades do not.
- **CommonJS.** The entry or `.cjs` file runs in a wrapper with
  `exports`, `require`, `module`, `__filename`, and `__dirname`. Relative
  requires use the real path as the cache key, so a symlink to a `.cjs` file
  shares its exports with ESM imports of that file. Circular dependencies
  return the partially populated exports object, JSON is parsed, and built-ins are
  synchronously available. Unknown modules fail explicitly. ESM importing a
  `.cjs` file receives its `module.exports` as the default export; there are no
  statically declared named CJS exports.
- **One built-in implementation.** The private `src/js/registry.js` keeps
  records per realm. `require()`, `process.getBuiltinModule()` and native
  QuickJS ESM facades share each public value. QuickJS evaluates dependencies
  once per context. Modules such as SQLite, crypto and HTTP load on demand.
  Bootstrap installs the globals, process streams and hooks needed before
  the application runs. Each VM context installs its own Intl graph.
  Application imports cannot select `njs:internal/` modules. VM labels
  beginning with `njs:internal/` or `njs:builtin:` get a `vm:` prefix.
- **Native bridge macros.** The bridge uses `rquickjs`'s actual `#[function]`
  and `#[module]` macros; `nanojs:runtime-info` is a real native module built
  with `#[module]` and `#[function]`.
- **Error propagation.** Jobs are executed through the raw QuickJS job entry
  point so a throwing Promise reaction is reported instead of silently
  clearing the exception. The host tracks rejected promises by identity.
  After next ticks and microtasks drain, each remaining rejection triggers
  `unhandledRejection` or fails the process immediately if no listener exists.
  Active timers and I/O cannot postpone this check.

### Event loop phases

ESM entry evaluation finishes its initial microtasks before the first
`process.nextTick` drain. A CJS entry starts synchronously and runs next
ticks first. Both drivers share job processing and natural `beforeExit` and
`exit` delivery, including builds without `async-io`.

Each iteration with `async-io` follows this order.

1. Drain pending Node next ticks, then the QuickJS FIFO microtask queue. Repeat if microtasks scheduled more next ticks.
2. Settle any immediately ready I/O/completion notifications.
3. Dispatch the immediates queued at the start of the check phase.
4. Fire due timers in stable `(deadline, timer-id)` order.
5. Drain jobs again after every JS callback.
6. Wait with `async_io::block_on` for one I/O completion or the nearest
   `async_io::Timer` deadline.

Timers scheduled during a timer callback run in the next iteration. Due timers
are dispatched one at a time from a fixed per-round cutoff, so a timer cleared
by an earlier callback (including from a microtask) is skipped before its
callback can run. Clearing either a timeout or an interval uses the same
handle registry, so `clearTimeout(intervalId)` and
`clearInterval(timeoutId)` interoperate. Intervals reschedule from completion
time (no catch-up burst) and only while their handle still exists. Exit happens automatically when no referenced handles, I/O tasks, or
runnable jobs remain. A bare pending Promise does not keep the process alive.
A rejected entry module is reported immediately after the callback that
rejected it; a pending entry with no remaining work is an error, while only a
resolved entry may exit normally when work is exhausted.

Asynchronous filesystem primitives run blocking system calls on
`blocking`'s bounded worker pool. Network I/O runs on the `async-io` reactor
(`async-net` sockets, `async-h1` framing, rustls TLS).

## `globalThis.njs` (std-api)

`njs` is present only when `std-api` is enabled (including through `node`).

### `njs.fs`

Synchronous:

| API | Result |
| --- | --- |
| `readFileSync(path)` | `Uint8Array` |
| `readTextFileSync(path)` | `String` (UTF-8, BOM stripped) |
| `writeFileSync(path, bytes)` / `appendFileSync` | `undefined` |
| `readdirSync(path)` | `[{ name, kind }]`; kind is `file`, `dir`, `symlink`, or `other` |
| `mkdirSync(path, recursive)` | `undefined` |
| `removeSync(path, recursive, force)` | `undefined` |
| `renameSync(from, to)` / `copyFileSync(from, to[, mode])` | `undefined` |
| `statSync(path, follow)` | metadata object; `follow=false` is `lstat` |
| `realpathSync(path)` | absolute path |
| `accessSync(path)` | `undefined` (existence only; mode is ignored) |

Metadata fields include `isFile`, `isDirectory`, `isSymbolicLink`, `size`,
`mtimeMs`, `atimeMs`, `ctimeMs`, `birthtimeMs`, `mode`, `uid`, `gid`, `dev`,
`ino`, `nlink`, `rdev`, `blksize`, and `blocks`. Filesystem errors carry
`code`, `path`, `syscall`, and `errno` where available.

With `async-io`, Promise-returning versions are also present:
`readFile`, `readTextFile`, `writeFile`, `appendFile`, `readdir`, `mkdir`,
`remove`, `rename`, `copyFile`, `stat`, `lstat`, `realpath`, `access`.
Rejections carry the same error fields.

`copyFile` and `copyFileSync` use the Node copy flags. On POSIX, copying a
file onto itself or another link to the same inode preserves the contents.
`COPYFILE_EXCL` uses exclusive creation and reports `EEXIST` for an existing
destination. `COPYFILE_FICLONE` can fall back to a byte copy. Linux builds
with `node` or `async-io` attempt a reflink, and `COPYFILE_FICLONE_FORCE`
reports an error when cloning is unavailable.

The file descriptor registry records which engine opened each file. A Worker
releases its remaining descriptors on normal exit, failure or termination.
Async opens publish their descriptors when the engine receives the result.
The Worker option `trackUnmanagedFds: false` is unsupported.

### `njs.process`

`argv`, `execArgv`, `env` (a live `Proxy` over the process environment),
`cwd()`, `chdir(path)`, `platform()`, `arch()`, `pid()`, `ppid()`,
`hostname()`, `release()`, `stdout`, `stderr`, `exitCode`, `exit(code)`, and
`nextTick(fn, ...args)`. Raw sink helpers (`envSnapshot`, `setEnv`,
`unsetEnv`, `setExitCode`, `stdoutWrite`, `stderrWrite`) support the JS
adapters.

### `njs.os`

`platform()`, `arch()`, `type()`, `release()`, `hostname()`, `homedir()`,
`tmpdir()`, `endianness()`, `eol()`, and `devNull()`.

### `njs.heap`

Native QuickJS heap diagnostics. This is the primitive behind `node:v8`; it
does not pretend QuickJS has V8 generations.

- `statistics()` returns the live allocator counters from QuickJS
  (`mallocSize`, `mallocLimit` where `0` means unlimited, `mallocCount`,
  `memoryUsedSize`, atom/string/object/property/shape/bytecode/array counters,
  and the GC object counts by QuickJS kind). `JS_ComputeMemoryUsage` supplies
  the accounting; `gcObjectCountByKind` is a direct `gc_obj_list` scan.
- `capture()` synchronously snapshots the live GC graph on the JavaScript
  thread and returns a `HeapCapture`. The C capture is immediately copied into
  Rust-owned vectors; no C pointer or borrowed QuickJS memory is exposed to
  script. Opaque edge pointers are normalized to Rust-owned indexes, which are
the capture-local positions in `gc_obj_list`.
- `HeapCapture.metadata()` reports node/edge/name counts, `truncated`,
  `skippedEdges`, allocator counters, and the QuickJS engine version.
- `readNodes(offset, limit)`, `readEdges(offset, limit)`, and
  `readNames(offset, limit)` return independent batches. `limit` defaults to
  256 and is capped at 4096; use a cursor loop for larger graphs. Node records
  contain `kind`, `classId`, `refCount`, `propCount`, `name`, `selfSize`, and
  `edgeCount`. Edge records contain `from`, `to`, `kind`, and `name` (or
  `null`). Edges are sorted and grouped by `from`.
- `close()` releases the Rust-owned snapshot and is idempotent; dropping the
  handle also releases it. Reads after `close()` throw.
- `nodeKinds`, `edgeKinds`, and the `NODE_*`/`EDGE_*` integer constants are
  installed alongside the functions.

The visitor uses the runtime's real `gc_obj_list` and `mark_children` edges. It
does not run the collector, call getters/setters, or alter GC marks or
reference counts. Edge labels come from own properties, accessors, and
`[[Prototype]]`; unnamed `mark_children` edges are reported as `internal`.
Only GC objects become nodes: strings, numbers, atoms, and other non-GC values
referenced by properties are represented by the owning object's named edge only
when they refer to another GC object, so the primitive graph is not a V8-style
graph with string/number leaf nodes.
The native primitive does not claim a GC root set: every node is live, and the
DevTools emitter adds one synthetic root node with an internal edge to every
captured node so the flat graph is traversable. That root is a display device,
not QuickJS root attribution. Node names are QuickJS class names (plus
bytecode function names); this is not V8 constructor-name inference.
Names are truncated at 511 UTF-8 bytes. Captures are bounded at 1,000,000
nodes, 4,000,000 edges, and 1,000,000 names; exceeding an edge/name cap sets
`truncated`, while exceeding the node cap or allocation failure returns an
error. `node:v8.getHeapSnapshot()` refuses a truncated capture instead of
emitting a misleading partial snapshot.

## WinterTC subset (`winter-tc`)

Implemented:

- `console` (`log`, `info`, `debug`, `error`, `warn`, `dir`, `assert`,
  `time`, `timeLog`, `timeEnd`).
- `queueMicrotask`, `setTimeout`, `clearTimeout`, `setInterval`,
  `clearInterval`.
- `TextEncoder`, `TextDecoder` (UTF-8 labels only; fatal and BOM options;
  streaming decode retains partial UTF-8 sequences).
- `atob`, `btoa` (Latin-1 binary-string semantics).
- `URL`, `URLSearchParams` including bidirectional `url.searchParams`
  synchronization, setters, `parse`, `canParse`, and process-local Blob object
  URLs through `createObjectURL`/`revokeObjectURL`.
- `Blob`, `File`, and the byte-backed subset of their Web API:
  `size`, `type`, `slice`, `arrayBuffer`, `bytes`, `text`, and stream access
  through the Web Streams bootstrap, plus `File.name`/`lastModified`. There is
  no DOM file picker or filesystem-backed `File` source.
- `FormData` with ordered duplicate fields, Web `USVString` conversion, and
  `append`, `set`, `delete`, `get`, `getAll`, `has`, `entries`, `keys`,
  `values`, `forEach`, and the default iterator. Appending a `Blob` wraps it in
  a `File` entry; appending a `File` preserves that File unless a filename
  override is given. `new FormData(HTMLFormElement)` is not supported because
  nanojs has no DOM.
- `Event`, `EventTarget` with once listeners, `signal` cancellation, passive
  listeners, and flat dispatch (no document tree/bubbling).
- `AbortController`, `AbortSignal`, `AbortSignal.abort/timeout/any`.
- `performance.now()` and `performance.timeOrigin`.
- `fetch`, `Headers`, `Request`, `Response`.
  - HTTP/1.0 and HTTP/1.1 over HTTP or HTTPS, including content-length,
    chunked, and close-delimited response bodies. `gzip`, `deflate`, `br`, and
    `zstd` content encodings are decoded with a 64 MiB decompressed limit.
    Certificate verification uses rustls with the Mozilla root store from
    `webpki-roots`, plus `NODE_EXTRA_CA_CERTS`.
  - Streaming response bodies with a 64 MiB incremental limit. The response
    resolves as soon as the headers arrive; body chunks are pulled on demand.
    Response bodies are byte streams and support default and BYOB readers.
  - Request and response bodies support string, `URLSearchParams`,
    `ArrayBuffer`, views, `Blob`/`File`, `FormData`, and `ReadableStream`
    inputs. `Request.body`, `bodyUsed`, and one-shot consumption match Node,
    and 204/205/304 constructors reject a non-null body.
  - `FormData` bodies use a fresh random `multipart/form-data` boundary for
    every body. Field names and filenames escape CR, LF, and `"` as
    `%0D`/`%0A`/`%22`, string line breaks normalize to CRLF, and file bytes
    are preserved. `Request` and `Response` infer `multipart/form-data` for
    `FormData` bodies and the `Blob`/`File` type only when the caller did not
    supply a `Content-Type`.
  - Response body: a Web `ReadableStream` with `getReader`, async iteration,
    `tee`, and `bodyUsed` disturbance tracking, plus one-shot `text()`,
    `json()`, `arrayBuffer()`, `bytes()`, `blob()`, and `formData()`. `clone()`
    tees an unconsumed streaming body and rejects a locked or disturbed one.
    HEAD and 204/205/304 responses expose a null body.
  - Redirect modes `follow`, `manual`, and `error`; at most 10 redirects;
    method/body rewriting for 303 and POST 301/302; credential headers removed
    on cross-origin redirects.
  - Constructing a `Request` from another request applies method overrides
    and transfers the inherited body. Use `clone()` to keep both bodies readable.
    Invalid fetch inputs reject the returned Promise.
  - Upload streams are buffered before dispatch. Aborting during upload
    cancels the reader and prevents dispatch. `AbortSignal` cancellation
    rejects the request or the pending body read with the signal's reason.
    An abort without an explicit reason uses a `DOMException` named `AbortError`.
  - TLS trust can be replaced with `ca`, and client certificates are accepted
    through `cert`/`key`; the same fields are read from an Agent-like
    `dispatcher.options` or `dispatcher.connect`. Arbitrary Dispatcher
    `dispatch()` implementations are not executed.
  - `TextDecoder.decode(..., { stream: true })` keeps split UTF-8 sequences
    across calls.

Not implemented / explicit boundaries:

- Progressive request-body upload; stream bodies are buffered before send.
- DOM `FormData` construction from an `HTMLFormElement`.
- WebCrypto, WebAssembly, WebSocket, WebRTC.
- `performance.mark/measure`.
- Fetch options outside method, headers, body, redirect, signal, TLS
  (`ca`/`cert`/`key`), and dispatcher TLS probing (`mode`, `credentials`,
  `cache`, `keepalive`, integrity and referrer options are ignored because
  nanojs has no browsing context).
- Cookies, proxies, HTTP/2, automatic compression decoding outside fetch,
  and connection reuse across fetches.
- Non-UTF-8 `TextEncoder`/`TextDecoder` encodings.
- Relative fetch URLs (construct an absolute URL or resolve against a base
  with `new URL`).
- HTTPS is implemented for fetch, `node:https`, and `node:tls`; the loopback
  `node:https`/`node:tls` tests use a checked-in long-lived test CA and still
  reject that CA unless it is supplied explicitly through `ca` or
  `NODE_EXTRA_CA_CERTS`. Self-signed certificates are rejected by default.

The `winter-tc` feature identifies this implemented subset; it is not a claim
of full ECMA-262 or full WinterTC compliance.

## Intl (ECMA-402, `node` or `winter-tc`)

The engine installs an ECMA-402 `Intl` global for every `node` or
`winter-tc` build, including each `node:vm` realm and Worker engine. The
constructors, locale matching, Unicode extension handling, and error behavior
are implemented in JavaScript; language data, calendars, collations,
time-zone and currency tables come from the ICU4C 78.3 library linked through
`pkg-config icu-i18n` / `icu-uc`. The Nix flake pins `icu78`, the same major
data version as the flake's Node 24. ICU's shared libraries are a runtime
dependency in addition to the build-time headers. `std-api`-only and
featureless builds do not probe or link ICU and do not expose `Intl`.

Implemented entry points:

- `Intl.getCanonicalLocales`, `Intl.supportedValuesOf`
  (`calendar`, `collation`, `currency`, `numberingSystem`, `timeZone`,
  `unit`).
- `Intl.Locale` with `language`, `script`, `region`, `baseName`, `calendar`,
  `caseFirst`, `collation`, `firstDayOfWeek`, `hourCycle`, `numeric`,
  `numberingSystem`, `toString`, `maximize`, `minimize`, and the
  `getCalendars`/`getCollations`/`getHourCycles`/`getNumberingSystems`/
  `getTextInfo`/`getTimeZones`/`getWeekInfo` methods plus their legacy
  accessor aliases, and the ECMA-402 2026 `variants` option/getter. Option
  overrides, `-u-` keyword canonicalization (including `yes`/`true` alias
  handling), duplicate keyword handling, CLDR language/territory/script and
  subdivision aliases, and the `rg`/`sd`/likely-subtags region preference for
  locale-info methods follow ECMA-402 2026 with CLDR 48 data.
- `Intl.Collator`, `Intl.DateTimeFormat`, `Intl.DisplayNames`,
  `Intl.DurationFormat`, `Intl.ListFormat`, `Intl.NumberFormat`,
  `Intl.PluralRules`, `Intl.RelativeTimeFormat`, and `Intl.Segmenter`. The
  shared 2026 fallback symbol (`IntlLegacyConstructedSymbol`) is used by the
  legacy-called `Intl.NumberFormat`/`Intl.DateTimeFormat` paths.
- Prototype integration: `String.prototype.localeCompare`,
  `toLocaleLowerCase`, `toLocaleUpperCase`; `Number.prototype.toLocaleString`;
  `BigInt.prototype.toLocaleString`; `Date.prototype.toLocaleString`,
  `toLocaleDateString`, `toLocaleTimeString` with the V8 component defaults;
  `Array.prototype.toLocaleString` and `%TypedArray%.prototype.toLocaleString`
  forward `locales`/`options` to element formatters.

Data-driven values reflect the installed constructors and the pinned ICU
build, not a frozen English table:

- `calendar` is the ECMA-402 era-monthcode required set (16 canonical
  identifiers; `islamic` and `islamic-rgsa` are excluded because formatting
  canonicalizes them to `islamic-civil`).
- `collation` and `currency` are filtered through the installed `Intl.Collator`
  and `Intl.DisplayNames` implementations, so the enumeration and the
  constructors agree; with ICU 78.3 the current fixture observes 11 collations
  and 307 ISO-4217 codes.
- `numberingSystem` is the concrete non-algorithmic ICU list (78 identifiers
  with ICU 78.3).
- `timeZone` follows ECMA-402 2026 `AvailablePrimaryTimeZoneIdentifiers`:
  sorted unique canonical IDs including `UTC` and the `Etc/GMT±N` zones,
  excluding `SystemV/*`, `Etc/UTC`, and `Etc/GMT` (445 identifiers with ICU
  78.3).
- `unit` is the ECMA-402 fixed whitelist.

All lists are sorted, unique, and returned as fresh arrays. Unsupported
locales fall back to the process default locale (`en-US` when the environment
reports the POSIX locale). The implementation does not call Node or link V8.

### Test262 snapshot

The official Test262 `intl402` tree at commit
`2e58f87d8350ad51224617a041c6e041d52f8444` was run against this checkout with
the pinned ICU 78.3 data:

| Status | Count |
| --- | ---: |
| pass | 1272 |
| fail | 0 |
| skip | 2122 |

All `Locale/` tests pass (189 pass, 1 host-realm skip), and the `Intl/`
namespace tests pass (66). Skips are runner limitations, not Intl failures:
Temporal (2111), host-realm/agent tests (11), and tests that require the
`module`/`async`/`raw` flags. These counts are a point-in-time Test262 snapshot
for the pinned data. They cover the implemented ECMA-402 2026 surface and do
not claim complete ECMA-402 or Node 24 parity; `Temporal` remains out of scope,
and CLDR-dependent output can change with the linked ICU data version.

## Node shims (`node`)

All modules below require the `node` feature; rows marked "Requires
`async-io`" are not mounted in a node-only build.

`process.version` is `v18.0.0` and `process.versions.node` is `18.0.0`: a
compatibility baseline used for JavaScript feature gating, not the nanojs
package version. `process.versions.nanojs` keeps the real package version and
`process.release.name` remains `nanojs`. The baseline does not imply Node 18
API parity: the supported APIs are documented individually in the table below
and remain narrower than any Node release.

Supported built-ins and bare aliases:

| Built-in | Notes |
| --- | --- |
| `node:fs`, `fs` | Sync file/dir/metadata API with encoding and `Dirent`/`Stats`/`Dir`/`StatFs` results, `constants`, and `FileHandle`. Sync additions: `openSync`/`closeSync`/`readSync`/`writeSync`/`fstatSync`/`fsyncSync`/`fdatasyncSync`/`ftruncateSync`/`fchmodSync`/`fchownSync`, plus `chmod`/`lchmod`/`chown`/`lchown`/`truncate`/`symlink`/`readlink`/`link`/`mkdtemp`/`mkdtempDisposableSync`, `utimes`/`lutimes`/`futimes`, `statfs`, vectored `readv`/`writev`, `cp`, `glob`, `opendir`, `readdir` with `Dir`, deprecated `exists`, `watchFile`/`unwatchFile` polling, and `openAsBlob`. `ReadStream`/`WriteStream`/`FileReadStream`/`FileWriteStream` and `Utf8Stream` are exported; `realpath`/`realpathSync` expose `.native`. With `async-io`: `promises`, callback forms of those operations, `createReadStream`/`createWriteStream`, and bounded blocking-pool execution. `glob` supports braces, `*`, `**`, `?`, and character classes with Node's dotfile rules and `exclude` filters; `cp` supports `recursive`, `force`, `errorOnExist`, `dereference`, `preserveTimestamps`, and `filter`. `lchmod` operates on the link path on Linux, where changing a symbolic link's own mode is unsupported and returns `ENOTSUP`; `statfs` is Linux-only. File-descriptor calls use a process-local registry with deterministic close/EBADF behavior and never close stdio descriptors. With `async-io` on Linux, `watch` uses a real inotify watcher (file/directory, recursive subdirectories, `rename`/`change`, `utf8`/`buffer` filenames, `AbortSignal`, `close`/`ref`/`unref`); there is no polling fallback and no watcher on non-Linux hosts |
| `node:fs/promises`, `fs/promises` | Requires `async-io`; `readFile`, `writeFile`, `appendFile`, `mkdir`, `rm`, `rmdir`, `unlink`, `rename`, `copyFile`, `cp`, `readdir`, `stat`, `lstat`, `statfs`, `realpath`, `access`, `open`, `opendir`, `chmod`, `lchmod`, `chown`, `lchown`, `truncate`, `utimes`, `lutimes`, `symlink`, `readlink`, `link`, `mkdtemp`, `mkdtempDisposable`, `glob`, `constants`, `FileHandle`, and `watch` (the same Linux inotify watcher, exposed as an async iterator). `glob` returns an async iterator and `opendir` a `Dir` |
| `node:path`, `path`, `node:path/posix`, `path/posix`, `node:path/win32`, `path/win32` | POSIX implementation (`join`, `resolve`, `normalize`, `isAbsolute`, `relative`, `dirname`, `basename`, `extname`, `parse`, `format`, `matchesGlob`, `sep`, `delimiter`, `toNamespacedPath`) with `path === path.posix`; `path.win32` is a distinct Windows-semantics object available on every host and identical to the default export of `node:path/win32`. `_makeLong` aliases `toNamespacedPath` on all three objects. `matchesGlob` supports `*`, `?`, `**`, braces, character/POSIX classes, and extglobs with Node's dotfile rules; Windows path separators are normalized. Windows drive-specific cwd variables are not implemented |
| `node:process`, `process` | `argv`, `argv0`, `execArgv`, `execPath`, `env`, `cwd`, `chdir`, `platform`, `arch`, `pid`, `ppid`, `version`, `versions`, `release`, `title`, `exitCode`, `exit`, `reallyExit`, `abort`, `nextTick`, `stdout`, `stderr`, `stdin` (TTY streams with `async-io`), `openStdin`, `hrtime`/`hrtime.bigint`, `uptime`, `memoryUsage`, `cpuUsage`, `threadCpuUsage`, `resourceUsage`, `availableMemory`, `constrainedMemory`, `kill`, uid/euid/gid/egid plus `setuid`/`seteuid`/`setgid`/`setegid`/`getgroups`/`setgroups`/`initgroups`/`umask`, EventEmitter methods with `_events`/`_eventsCount`/`_maxListeners`, natural `beforeExit`/`exit` events plus `exit` on explicit exits, Unix `SIG*` events with default-disposition restoration after the last listener, `unhandledRejection` delivery (a listener prevents the default fatal exit), `emitWarning`, `loadEnvFile`, `getBuiltinModule`, `report`, `finalization`, `sourceMapsEnabled`/`setSourceMapsEnabled`, uncaught-exception capture state, `ref`/`unref`, and the Node `_`-prefixed diagnostics helpers; `nextTick` has priority after callbacks and at CJS entry, `version` is `v18.0.0`, `versions.nanojs` identifies the runtime, and `execve`/native bindings are Unix-only or intentionally unsupported |
| `node:os`, `os` | `EOL`, `devNull`, `platform`, `arch`, `type`, `release`, `machine`, `version`, `hostname`, `homedir`, `tmpdir`, `endianness`, `cpus`, `networkInterfaces`, `userInfo`, `availableParallelism`, `uptime`, `loadavg`, `totalmem`, `freemem`, `getPriority`/`setPriority`, and `constants` (including `UV_UDP_REUSEADDR`, `dlopen`, `errno`, `signals` with `SIGIOT`/`SIGPOLL`, and priority); Linux-oriented process/CPU accounting. `networkInterfaces` enumerates real interfaces on Linux and returns an empty object on other hosts |
| `node:buffer`, `buffer` | `Buffer` (Uint8Array subclass), `SlowBuffer` (zero-filled), `Blob`, `File`, `constants`, `kMaxLength`, `kStringMaxLength`, `INSPECT_MAX_BYTES`, `atob`, `btoa`, `isAscii`, `isUtf8`, `resolveObjectURL`, `transcode`. Constructor/`from`/`of`/`alloc*`/`byteLength`/`concat`/`copyBytesFrom`/`isBuffer`/`isEncoding`/`compare`/`poolSize`, `offset`/`parent` and typed-array views (`slice`/`subarray`), encoding conversions and legacy `*Slice`/`*Write` helpers, `inspect`, integer/float/BigInt reads and writes, `readUIntLE/BE`, `swap16/32/64`, `indexOf`/`lastIndexOf`/`includes`; `allocUnsafe*` is zero-filled. `Blob` is the same class as the WinterTC `Blob` global when `winter-tc` is enabled; `File` extends it with `name` and `lastModified`, is exposed through the module, and is also the WinterTC `File` global when `winter-tc` is enabled. Object URLs are backed by a process-local registry shared with `URL.createObjectURL`/`revokeObjectURL` |
| `node:assert`, `assert`, `node:assert/strict`, `assert/strict` | `AssertionError` (with prototype `toString`), `Assert`, `CallTracker`, `ok`, `equal`/`notEqual`, `strictEqual`/`notStrictEqual`, `deepEqual`/`notDeepEqual`, `deepStrictEqual`/`notDeepStrictEqual`, `partialDeepStrictEqual`, `throws`/`doesNotThrow`, `rejects`/`doesNotReject`, `ifError`, `match`/`doesNotMatch`, `fail`, and a callable `strict` that also serves as the `assert/strict` default export; built on `node:util` inspect/deep equality |
| `node:crypto`, `crypto` | Digests/HMACs (`createHash`, `createHmac`, `hash`, and the deprecated `Hash`/`Hmac` constructors), random/ID helpers (`randomBytes`, `randomFill`/`randomFillSync`, `randomInt`, `randomUUID`, `randomUUIDv7`, `getRandomValues`), derivations (`pbkdf2`, `hkdf`, `scrypt`, `argon2` and sync forms with bounded worker threads under `async-io`), and AES-128/256-GCM `createCipheriv`/`createDecipheriv` plus `Cipheriv`/`Decipheriv`, `getCiphers`, and `getCipherInfo`; SHA-1/SHA-256/SHA-384/SHA-512 via `ring`. Signing: `KeyObject` (including `from`/`toCryptoKey` and secret keys), `createSecretKey`, `createPrivateKey`/`createPublicKey`, `createSign`/`createVerify`/`Sign`/`Verify`, `sign`/`verify`, `createMac`/`getMacs` (HMAC), and `generateKey`/`generateKeySync`. EC (P-256/P-384) and Ed25519 key generation plus RSA import/sign/verify are supported; RSA key generation itself is not. Asymmetric encryption covers `publicEncrypt`/`privateDecrypt`/`privateEncrypt`/`publicDecrypt` with PKCS#1 v1.5, OAEP (SHA-1/256/384/512), and raw padding. Key agreement covers RFC 3526 `getDiffieHellman`/`createDiffieHellmanGroup`/`createDiffieHellman`, P-256/P-384 `ECDH`/`createECDH`, and `diffieHellman`. `X509Certificate` parses DER/PEM, exposes validity, subject/issuer, SAN/email/IP host checks, fingerprints, public key, and signature verification; the legacy `Certificate` implements SPKAC export/verification. `secureHeapUsed`, `getFips`/`setFips`, `setEngine`, and the legacy `fips`/`rng`/`prng`/`pseudoRandomBytes` aliases report this build's no-FIPS/no-engine status. AES-GCM requires a 12-byte IV and 16-byte tag and produces output from `final()` (not incremental). `crypto.webcrypto` is the shared WebCrypto object and is identical to `globalThis.crypto`; it supports digest, HMAC, AES-GCM, EC/Ed25519 key import/generation and sign/verify. No CBC/CTR/CCM, `setAuthTag` short tags, encrypted PKCS#8, KEM (`encapsulate`/`decapsulate`), PKCS#12 parsing, or RSA WebCrypto keys. `crypto.constants` carries Node's full OpenSSL 3.x ABI table (option flags, engine/DH/RSA/point-conversion identifiers, TLS versions, and default cipher lists) as compatibility metadata even though the implementation is ring/rustls-based |
| `node:events`, `events` | `EventEmitter` subset (`on`/`once`/`off`/`emit`/`remove*`/`listeners`/`rawListeners`/`eventNames`/max-listener accessors), `EventEmitterAsyncResource` over `node:async_hooks`, `init`, `usingDomains`, and static `once`, `on`, `getEventListeners`, `listenerCount`, `getMaxListeners`, `setMaxListeners`, `addAbortListener`, `errorMonitor`, `captureRejections`/`captureRejectionSymbol`, CJS-only `kMaxEventTargetListeners`/`kMaxEventTargetListenersWarned`, and `events.on` with `signal`/`close` options. No diagnostic channel |
| `node:stream`, `stream`, `node:stream/promises`, `stream/promises` | `Stream`, `Readable`, `Writable`, `Duplex`, `Transform`, `PassThrough`, `pipeline`, `finished`, `isReadable`, `isWritable`, `isDestroyed`, `isDisturbed`, `isErrored`, `compose`, `addAbortSignal`, `destroy`, `duplexPair`, `getDefaultHighWaterMark`/`setDefaultHighWaterMark` (Node 24 defaults: 64 KiB bytes, 16 objects), `promises`, and the `_isArrayBufferView`/`_isUint8Array`/`_uint8ArrayToBuffer` helpers; object mode, backpressure, async iteration plus `drop`/`take`/`flatMap`/`every`/`some`/`find`, `Readable.wrap`/`ReadableState`/`WritableState`, `Duplex.from`, buffer/abort/error state getters, and `_undestroy`. `stream/promises` exports Promise `pipeline`/`finished`. `node:stream/web` exposes the same Web Streams classes installed as WinterTC globals (node-only builds do not add the globals) plus `TextEncoderStream`, `TextDecoderStream`, `CompressionStream`/`DecompressionStream` (deflate, deflate-raw, gzip, and brotli over `node:zlib`), and `ReadableStreamTee`; `TextDecoderStream` reports `fatal`/`ignoreBOM` but decodes through the shared non-fatal `StringDecoder`. `node:stream/consumers` provides `arrayBuffer`/`blob`/`buffer`/`bytes`/`json`/`text` over Node and Web readable streams |
| `node:url`, `url` | Shared WHATWG `URL`/`URLSearchParams` classes (same identity as WinterTC globals when both features are on), `pathToFileURL`, `fileURLToPath`, `domainToASCII`, `domainToUnicode`, `urlToHttpOptions`, legacy `parse`/`format`/`resolve`; no Web `URL` global is added in node-only builds |
| `node:util`, `util` | `format`, `formatWithOptions`, `inspect` (custom-inspect symbol; depth/array/string/`customInspect` options), `isDeepStrictEqual`, `promisify`, `callbackify`, `deprecate`, `debuglog` (`NODE_DEBUG`), `getSystemErrorName`/`getSystemErrorMap` (Linux errno set), `inherits`, `types`, `parseArgs`, `stripVTControlCharacters`, `TextEncoder`/`TextDecoder`, `transferableAbortController`, `transferableAbortSignal`, `aborted`, and (with `async-io`) `debounce`/`throttle`; `util.types` provides the brand/prototype predicate taxonomy and is the same object as `node:util/types`; no color/compact inspect formatting |
| `node:net`, `net` | Requires `async-io`; TCP and Unix-domain `Socket`/`Server`, `createConnection`/`connect`, `createServer`, `isIP`/`isIPv4`/`isIPv6`, `family`/`localAddress`/`localPort`, inactivity `timeout`, `setKeepAlive`, and `setNoDelay`; `ref`/`unref`/`hasRef` map to real event-loop liveness. `BlockList`/`SocketAddress`, `BoundSocket`/`_TransferredBoundSocket`, `_createServerHandle`/`_normalizeArgs`, `Server.getConnections`, and `get/setDefaultAutoSelectFamily*` are exposed with Node's presence and basic validation. No `maxConnections`, abstract-name Unix sockets, on-read strings, or `autoSelectFamily` happy-eyeballs execution; TLS is provided by `node:tls` |
| `node:dgram`, `dgram` | Requires `async-io`; UDP `Socket`/`createSocket`/`_createSocketHandle` for `udp4`/`udp6` with real bind/connect (including `bindSync`/`connectSync`), `send`/`sendto`/close, multicast membership and interface selection, TTL/loopback options, broadcast, `address()`/`remoteAddress()`, buffer/string messages, `ref`/`unref`, deprecated `_handle`/`_bindState`/`_queue`/`_receiving`/`_reuseAddr` accessors, and Node-shaped `message`/`listening`/`close`/`error` events. Source-specific multicast requires Linux; binding to an existing fd, cross-process handle transfer, and Windows-specific behavior are not implemented |
| `node:http`, `http` | Requires `async-io`; HTTP/1.1 client and server (`request`, `get`, `createServer`, `IncomingMessage`, `ServerResponse`, `OutgoingMessage`, `STATUS_CODES`, `METHODS`, header validators), URL userinfo Basic auth, repeated headers, 2 MiB-class buffered bodies, `AbortSignal`, request `setTimeout`/`options.timeout`, `destroy()`/`abort()`, and server `requestTimeout`. Request `Transfer-Encoding` bodies are rejected and chunked responses decoded. Real `Agent`/`globalAgent` connection pooling with `keepAlive`, `maxSockets` queuing, and `agent.destroy()`, including HTTP/1.1 server keep-alive and `Connection: upgrade` transfer to real `net.Socket` instances with buffered head bytes. Also exposes `maxHeaderSize`, `setMaxIdleHTTPParsers`, `setGlobalProxyFromEnv`, `_connectionListener`, `CloseEvent`/`MessageEvent`, and Node-shaped `headersDistinct`/`trailersDistinct`, server connection-close methods, and Agent prototype hooks. `WebSocket` aliases `globalThis.WebSocket` when the runtime installs one; current nanojs builds do not add a global WebSocket, so the node-only fallback throws `ERR_NANOJS_UNSUPPORTED` for a new transport. HTTPS uses `node:https`; streaming request bodies, CONNECT/WebSocket framing, and TLS-stream upgrades are not implemented |
| `node:https`, `https` | Requires `node` and `async-io`; reuses the HTTP/1.1 client/server surface (ESM named `request`, `get`, `createServer`, `Server`; the default export also carries the shared classes) over rustls with the Mozilla roots. Supports `ca` (string, Buffer/view, or array) replacing the trust roots, `servername` for SNI and hostname verification, and `{ key, cert }` PEM server credentials. `rejectUnauthorized: false`, client certificates, and disabling verification are rejected explicitly. A real `Agent`/`globalAgent` pools keep-alive TLS connections keyed by trust roots and SNI/servername. No HTTP/2, mTLS, TLS-stream upgrade transfer, or streaming bodies |
| `node:tls`, `tls` | Requires `node` and `async-io`; real rustls TLS over `async-net` TCP with `connect`, `createServer`, `createSecureContext`, `TLSSocket`, and `Server`. `TLSSocket` extends the shared `net.Socket` and `Server` extends `net.Server`; data is a real `Duplex` with backpressure, queued writes before `secureConnect`, `close_notify`/half-close, `timeout`, `ref`/`unref`/`hasRef`, `address()`, and `setNoDelay`/`setKeepAlive`. Supports Mozilla roots or `ca` PEM strings/Buffers/arrays (including a reusable `secureContext`), an explicit `servername` used as both SNI and certificate verification name (without it, `host` is verified and no SNI is sent), TLSv1.2/TLSv1.3 `minVersion`/`maxVersion`, ALPN arrays or length-prefixed Buffers, and `{ key, cert }` PEM server credentials. `secureConnect`/`secureConnection`/`tlsClientError`/`error`/`close` use Node shapes; `getProtocol`, `getCipher`, and `getPeerCertificate()` report negotiated values. `rejectUnauthorized: false`, client certificates/mTLS, `requestCert`, `SNICallback`/`pskCallback`, wrapping an existing socket, Unix-domain TLS, session resumption APIs, and OCSP are rejected or absent explicitly. Event timing differs slightly: `connect` is emitted after the TLS handshake rather than immediately after TCP connect. `getCipher().name` uses IANA cipher names rather than OpenSSL's legacy aliases |
| `node:worker_threads`, `worker_threads` | Requires `node` and `async-io`; real OS threads with separate QuickJS runtimes: `Worker`, `isMainThread`, `parentPort`, `workerData`, `threadId`, `threadName`, `argv`, `MessageChannel`/`MessagePort` (transferable), `terminate`, and online/message/error/exit ordering. `BroadcastChannel` is a process-wide, cross-thread channel; `receiveMessageOnPort` reads queued messages synchronously; `postMessageToThread` delivers `workerMessage` events to another thread's `process` object; `getEnvironmentData`/`setEnvironmentData`, `markAsUncloneable`, `markAsUntransferable`, `isMarkedAsUntransferable`, `SHARE_ENV`, `resourceLimits`, and a per-thread Web Locks `locks` facade are provided. Wire values are a JSON-structured-clone subset with MessagePort transfer; no SharedArrayBuffer/ArrayBuffer transfer, `eval: true`, per-worker stdio/env routing, worker memory limits, `moveMessagePortToContext`, `Worker` CPU/heap profiling, or Node's worker pool |
| `node:test` | Mandatory `node:` prefix. Node-shaped test runner subset: `test`/`describe`/`it`/`suite`/`before`/`after`/`beforeEach`/`afterEach`/`skip`/`todo`/`only`/`expectFailure`, nested subtests, TAP output, deterministic hook order, failure exit code, `test.assert` with `register`, and `getTestContext`. `mock` covers functions, methods, getters/setters/properties, reset/restore, and a virtual `mock.timers` (`enable`/`disable`/`reset`/`tick`/`runAll`). `snapshot`/`t.assert.snapshot`/`fileSnapshot` persist Node's snapshot file format; missing snapshots are written with `--test-update-snapshots`. `run()` returns a Readable reporter stream (`test:pass`/`test:fail`/`test:summary` events). `import test from "node:test"` exposes the test function as the default. No concurrency, timeout, plan, signal, file discovery, coverage, or isolated test processes |
| `node:sqlite` | Mandatory `node:` prefix. Synchronous SQLite facade backed by the bundled amalgamation through `rusqlite`: `DatabaseSync` (`:memory:`/files/file URIs; readOnly, timeout, open, foreign-key, defensive, extension, and double-quoted-literal options), `exec`/`prepare`/`open`/`close`/`location`, `StatementSync` (`run`/`get`/`all`/`iterate`, positional and named binding, blobs, BigInt mode, array rows, `columns`, `sourceSQL`), and `constants`. Also provides `function`/`aggregate` user-defined functions, `setAuthorizer`, `serialize`/`deserialize`, `createTagStore`, `createSession`/`Session`/`applyChangeset`, `enableDefensive`, `enableLoadExtension`/`loadExtension`, and `backup`. Parameters are bound through SQLite's API; `iterate()` and tag-store iteration materialize rows. No `expandedSQL`, `limits`, or streaming cursors, and `prepare` rejects trailing SQL statements |
| `node:timers`, `timers` | Requires `async-io`; Node-style `Timeout` and `Immediate` handle objects whose `ref`/`unref`/`hasRef`/`close`, `Symbol.dispose`, and `Timeout.refresh` map to native timer liveness. Immediates run in the check phase before timers, callbacks receive the handle as `this`, and `refresh()` reactivates a timeout that already fired. `promises` references the shared `node:timers/promises` object. An unref'd timer still fires while other work keeps the loop alive but does not keep the process alive by itself |
| `node:timers/promises`, `timers/promises` | Requires `async-io`; `setTimeout`, `setImmediate`, `setInterval` async iterator, `scheduler.wait/yield`; `options.ref: false` marks the timer unref'd and `AbortSignal` rejects with `ABORT_ERR` |
| `node:dns`, `dns`, `node:dns/promises`, `dns/promises` | Requires `async-io`; `lookup`/`lookupService` use the OS resolver through the bounded blocking pool; `resolve`, `resolve4/6`, `resolveAny`, `resolveCaa/Cname/Mx/Naptr/Ns/Ptr/Soa/Srv/Tlsa/Txt`, and `reverse` encode queries with `hickory-proto` and transport them with `async-net` UDP/TCP. `Resolver` supports `setServers`/`getServers`, timeout/tries, callback/Promise forms, and logical `cancel`; module-level `setServers`, `getServers`, and `setDefaultResultOrder` are shared. System servers come from `/etc/resolv.conf`; explicit servers accept `ip`, `ip:port`, and `[ipv6]:port`. Responses are checked for ID/question match, the RCODE is mapped, and truncation retries over TCP. `node:dns` carries Node's error-code constants plus `ADDRCONFIG`/`ALL`/`V4MAPPED`; `node:dns/promises` carries the error-code constants. No DNSSEC, DoT/DoH, search-domain handling, or TTL-returning `resolve4`/`resolve6` options (ANY A/AAAA entries include `ttl`) |
| `node:readline`, `readline` | `Interface`, `createInterface`, `line`/`close`/`pause`/`resume`, CR/LF/CRLF handling, UTF-8 chunk boundaries, `question` callback or Promise, `Symbol.asyncIterator`, prompt get/set, `emitKeypressEvents`, terminal line editing (cursor movement, word/line deletion, yank, completion), in-memory history navigation, Ctrl+C `SIGINT`/close and Ctrl+D close, and `cursorTo`/`moveCursor`/`clearLine`/`clearScreenDown`. History is not persisted to a file |
| `node:readline/promises`, `readline/promises` | Promise `Interface` extending the callback module (same underlying streams), `Readline` action queue (`cursorTo`/`moveCursor`/`clearLine`/`clearScreenDown`/`commit`/`rollback`/`autoCommit`), `question` with `AbortSignal` (`ABORT_ERR` + `cause`), and async iteration. `readline.promises` is the same object |
| `node:querystring`, `querystring` | `parse`/`decode`, `stringify`/`encode`, `escape`/`unescape`, and `unescapeBuffer`; null-prototype result maps, repeated keys as arrays, `sep`/`eq`/`maxKeys`/`decodeURIComponent` options, and Node-24-compatible malformed percent/UTF-8 handling |
| `node:perf_hooks`, `perf_hooks` | Real monotonic `performance.now()` with wall-clock `timeOrigin`; `mark`/`measure`/`clearMarks`/`clearMeasures`/`getEntries*`, `PerformanceEntry`/`PerformanceMark`/`PerformanceMeasure`, `PerformanceResourceTiming` with manual `markResourceTiming`, `clearResourceTimings`, `setResourceTimingBufferSize`, and `onresourcetimingbufferfull`, `PerformanceObserver` with microtask-batched sorted delivery and `buffered`, and `timerify`. `eventLoopUtilization`, `performance.nodeTiming`, and `monitorEventLoopDelay` read real event-loop timestamps/idle time and per-turn samples (delay values are nanoseconds); loop milestones are relative to nanojs's `timeOrigin`. `createHistogram`, `createSlidingWindowHistogram`, and `importHistogram` use HDR bucket storage over `Number.MAX_SAFE_INTEGER` and exchange Node's CBOR export layout; advanced analytical methods (`meanCI`, `percentileCI`, `welchTest`, `qrde`, bucket listings) are not implemented. Automatic GC/HTTP/DNS/net timing entries are not produced |
| `node:console`, `console` | Node-shaped `Console` class with custom stdout/stderr, `log`/`info`/`debug`/`warn`/`error`/`dir`/`dirxml`/`assert`/`trace`/`time*`/`count*`/`group*`/`groupCollapsed`/`table`, indentation and inspect options. The module object also has `context` (a separate Console sharing the parent streams/settings), `createTask` (captures `AsyncLocalStorage` context for `run(callback)`), and the inspector-only `profile`/`profileEnd`/`timeStamp`, which validate their optional labels and are inert because there is no inspector backend (matching Node with no inspector attached); custom `Console` instances keep Node's prototype shape without these five helpers. The module export is one Console bound to process stdio; node-only builds do not publish a global `console` (WinterTC keeps its global) |
| `node:constants`, `constants` | Frozen legacy flat object assembled from the real filesystem/OS tables: `fs.constants`/`os.constants`, libc errno/signal/dlopen values, open/stat flags, UV dirent/copyfile values, and the complete `crypto.constants` table, including OpenSSL version/option flags, engine/DH/RSA/point-conversion identifiers, TLS version numbers, and the default cipher lists. The OpenSSL values describe Node's public ABI (TLS itself is rustls-based), and `Z_NO_FLUSH`/zlib constants are not included |
| `node:diagnostics_channel`, `diagnostics_channel` | `channel`, `hasSubscribers`, `subscribe`/`unsubscribe`/`publish` with stable string/symbol channel identity, snapshot iteration, and subscriber error isolation; `Channel.bindStore`/`unbindStore`/`runStores` over a caller-supplied AsyncLocalStorage; `tracingChannel`/`TracingChannel` with `traceSync`/`tracePromise`/`traceCallback` and the start/end/async/error events. Native diagnostic activation events are not emitted |
| `node:string_decoder`, `string_decoder` | `StringDecoder` over Buffer/TypedArray/DataView with streaming UTF-8, UTF-16LE, Latin-1, base64, and hex boundary handling (`write`, `end`, `text`, `lastChar`) |
| `node:util/types`, `util/types` | Same object as `util.types`: brand/prototype predicates for array buffers/views, every typed array (including Float16), DataView, Map/Set/WeakMap/WeakSet and their iterators, Date, RegExp, Promise, native errors, boxed primitives, async/generator functions and objects, arguments, and module namespaces. `isProxy`, `isCryptoKey`, and `isKeyObject` are not provided |
| `node:tty`, `tty` | Requires `async-io`; `isatty`, `ReadStream`/`WriteStream`, `process.stdin`/`stdout`/`stderr` as real streams, raw mode through termios with save/restore, window-size ioctl, async fd reads with `ReadStream.ref`/`unref` event-loop liveness, and synchronous fd writes. `WriteStream.prototype` keeps Node's `isTTY` and `_refreshSize`, which re-reads the window size, emits `error` on failure, and emits `resize` when the size changes. Borrowed descriptors are never closed; `setRawMode`/window size are Unix implementations, with explicit `ENOTSUP` stubs elsewhere |
| `node:zlib`, `zlib` | Uses `flate2` (gzip, zlib-wrapped deflate, raw deflate), `brotli`, and `zstd`. Sync `deflate*`/`inflate*`/`gzip*`/`gunzip*`/`unzip*`/`zstd*`, callback forms, `createDeflate/Gzip/Inflate/Brotli/Zstd/...` Transform streams, and the exported `Deflate`/`Gzip`/`BrotliCompress`/`ZstdCompress` class constructors, plus `constants`, `codes`, and `crc32`. Decompression defaults to a 256 MiB ceiling and honors `maxOutputLength`; async callbacks run on the bounded worker pool with `async-io`, otherwise `process.nextTick`. Stream classes support incremental `flush()`, validate `chunkSize`/`windowBits`/`strategy`, Brotli `params`, and zstd `params`/`pledgedSrcSize`; only the default deflate window/strategy are implemented, and `windowBits` cannot be changed after construction. No Info classes |
| `node:vm`, `vm` | `createContext`, `isContext`, `runInContext`, `runInNewContext`, `runInThisContext`, `Script`, `createScript`, `compileFunction`, `measureMemory`, and `constants` (`DONT_CONTEXTIFY`, `USE_MAIN_CONTEXT_DEFAULT_LOADER`) using real QuickJS contexts on the shared runtime. Sandbox own properties sync in; changed/new globals sync back; builtins and `process` do not leak into the sandbox. `DONT_CONTEXTIFY` returns the real realm global. Supports `filename`, line/column offsets, syntax validation at `new Script`, real QuickJS interrupt-based `timeout` (`ERR_SCRIPT_EXECUTION_TIMEOUT`), `compileFunction` with `parsingContext`/`contextExtensions`, and `SourceTextModule` with `link`/`instantiate`/`evaluate` and namespace access. `measureMemory` reports QuickJS allocator estimates. No `SyntheticModule`, bytecode cache, `microtaskMode`, import-meta/import-module callbacks, code-generation options, or `breakOnSigint`; this is isolation, not a security boundary |
| `node:async_hooks`, `async_hooks` | Native `JS_SetPromiseHook` INIT/BEFORE/AFTER/RESOLVE forwarding (lazily installed) plus `createHook`, `executionAsyncId`, `triggerAsyncId`, `executionAsyncResource`, `asyncWrapProviders` (the Node 24 provider identifier table), `AsyncLocalStorage` (`run`/`enterWith`/`exit`/`getStore`/`disable`), `AsyncResource`/`bind`, and `snapshot`. `executionAsyncResource()` returns the promise itself for `PROMISE` ids, the timer/`AsyncResource` resource object, and a per-`run` object inside `AsyncLocalStorage`. Store/context propagation covers real `await`, `.then`, Promise combinators, timers, `nextTick`, microtasks, and EventEmitter listeners. QuickJS has no post-Promise-job hook, so root `executionAsyncId()`/`getStore()` can retain the last settled promise until the next callback; promise GC does not emit `destroy`, and `vm` realms are not tracked |
| `node:http2`, `http2` | Requires `async-io`; real nghttp2-driven HTTP/2 sessions, `connect`, `createServer` (h2c), and TLS `createSecureServer`/`https://` connections with ALPN `h2` through rustls (Mozilla roots, explicit `ca`, `servername`; verification cannot be disabled). Client/server session and stream classes, concurrent streams, headers/additionalHeaders, response suppression for HEAD/204/304, RST/GOAWAY, and event/error mapping. `constants` carries Node's enumerable and non-enumerable values, and the server `'request'` event supplies real `Http2ServerRequest`/`Http2ServerResponse` wrappers alongside `'stream'`. `performServerHandshake()` over an existing socket is not supported. No server push, trailers, PING API, live peer-settings API, or `allowHTTP1` fallback |
| `node:module`, `module` | `createRequire`, `builtinModules`, `isBuiltin`, `Module` (constructor, `_cache`, `_pathCache`, `_extensions`, `wrap`/`wrapper`, `_resolveFilename`, `_findPath`, `_nodeModulePaths`, `_resolveLookupPaths`, `_load`, `_stat`, `_readPackage`, `_initPaths`, `_preloadModules`, `_debug`, `Module#require`, `Module#load`, `Module#_compile`, `Module#parent`, `Module#isPreloading`), `globalPaths`, `constants`, `SourceMap`, `findPackageJSON`, `findSourceMap`, `getSourceMapsSupport`/`setSourceMapsSupport`, `enableCompileCache`/`flushCompileCache`/`getCompileCacheDir`, `stripTypeScriptTypes`, and `syncBuiltinESMExports`; shared CJS cache/resolve and built-in registry. `Module._cache` is the live `require.cache`, and CJS/JSON cache entries are real `Module` instances. `registerHooks()` applies synchronous resolve/load hooks to CommonJS `require()`; `register()` (asynchronous off-thread hooks) is not provided. `enableCompileCache()` reports `FAILED` because no on-disk bytecode cache exists |
| `node:v8`, `v8` | `getHeapStatistics`, `getHeapSpaceStatistics`, `getHeapSnapshot`, `getHeapCodeStatistics`, `getCppHeapStatistics`, `writeHeapSnapshot`, `cachedDataVersionTag`, and `isStringOneByteRepresentation` over `njs.heap`. `getHeapStatistics` maps Node's fields to QuickJS allocator/GC counters (single malloc heap; no V8 generations, `peak_malloced_memory` is unavailable and reported as 0). `getHeapSpaceStatistics` returns QuickJS categories (`malloc`, `atoms`, `strings`, `objects`, `properties`, `shapes`, `bytecode`). `getHeapSnapshot` returns a `Readable` that streams a DevTools flat snapshot with a synthetic root; destroying the stream releases the native capture. Value serialization (`serialize`/`deserialize`, `Serializer`/`Deserializer`, `DefaultSerializer`/`DefaultDeserializer`) uses QuickJS's reference-preserving object writer behind a nanojs wire header, not V8's cross-runtime byte format; it covers primitives, strings, bigints, arrays, objects, cycles, dates, regexps, maps, sets, array buffers, and typed arrays. `promiseHooks` (including `createHook`) forwards QuickJS init/before/after/settled events. `GCProfiler`, `startCpuProfile`, `startupSnapshot`, `takeCoverage`, and `stopCoverage` expose engine-shaped timing/empty profiles because QuickJS has no V8 GC-event, CPU-sampling, or coverage instrumentation; `queryObjects` and `setHeapSnapshotNearHeapLimit` throw `ERR_NANOJS_UNSUPPORTED`, and `setFlagsFromString` is validated but has no V8 flags to apply |

### DNS, TTY, and readline boundaries

- `dns.lookup`/`dns.lookupService` deliberately use the host's NSS path
  (`getaddrinfo`/`getnameinfo`), so `/etc/hosts`, NSS modules, and mDNS apply;
  the `resolve*` family bypasses NSS and speaks DNS directly. `lookup`'s
  `hints` option is accepted but not applied. `Resolver.cancel()` rejects
  pending JavaScript operations immediately but cannot abort a UDP/TCP query
  already in flight. Non-Unix builds have no `/etc/resolv.conf`; explicit
  `setServers` still works, and the default falls back to `127.0.0.1:53`.
- `process.stdin`, `process.stdout`, and `process.stderr` are replaced by TTY
  streams. Reads borrow the descriptor through the `async-io` reactor and set
  non-blocking mode; writes are synchronous so data is not lost when a script
  exits immediately after writing. A destroyed `ReadStream` cancels its
  pending read but never closes the borrowed fd. Raw mode is restored on
  destroy/disable; an abrupt process termination can leave the terminal raw,
  just like Node.
- `readline` parses bytes incrementally, so split UTF-8 and CRLF sequences are
  handled. A CR is emitted as a line ending immediately; a following LF within
  `crlfDelay` (default 100 ms) is treated as part of the same CRLF pair, and
  the remainder is held until the next chunk or end. Terminal input is decoded
  into keypress events with the same escape-sequence parser as Node, and
  `emitKeypressEvents` is available for other streams. The line editor keeps
  history in memory only; `readline/promises` shares the same editor.
  `question` returns a Promise when the callback is omitted (a nanojs
  convenience; the callback form matches Node's shape).

### `node:module`

Implemented subset: `createRequire`, `builtinModules`, `isBuiltin`, `Module`,
the `Module` static/prototype members Node exposes, `globalPaths`, `constants`,
`SourceMap`, `findPackageJSON`, `findSourceMap`,
`getSourceMapsSupport`/`setSourceMapsSupport`, the compile-cache status surface,
`stripTypeScriptTypes`, `registerHooks`, `runMain`, `syncBuiltinESMExports`,
and the shared default export. CJS `require("module")`/`require("node:module")`
and the ESM default export are the same function, matching Node's
`typeof module === "function"` and `Module.Module === Module`. CJS and JSON
cache entries are created through the `Module` constructor; `Module._cache` is
`require.cache`, and `Module#require`, `Module._resolveFilename`, and
`Module._load` use the same resolver and cache.

- `Module` is an ordinary function (`Module()` returns `undefined`) with the
  Node shape: `_cache`, `_pathCache`, `_extensions`, `wrap`/`wrapper`,
  `_debug`, `_findPath`, `_nodeModulePaths`, `_resolveLookupPaths`,
  `_readPackage`, `_stat`, `_initPaths`, `_preloadModules`, `constants`, and
  `Module#load`/`_compile`/`parent`/`isPreloading`. `_stat` follows Node's
  internal contract (0 file, 1 directory, negative errno on failure);
  `_extensions` covers `.js`, `.json`, and an explicit failure for `.node`.
- `createRequire(filename)` accepts an absolute POSIX path, a `file:` URL
  string, or a `node:url` URL object in every Node build. A base
  ending in `/` uses that directory itself (a dummy filename is appended);
  otherwise the final component is treated as a file and its parent is the
  resolution directory. The base file need not exist.
- Returned require functions share the ordinary CJS cache, resolver, and
  built-in registry, including `require.resolve`, `require.cache`, and
  `require.main`. Relative `.js`/`.cjs`, `.json`, and directory/index lookup
  match the existing loader. Bare names that no built-in or resolve hook
  handles throw `MODULE_NOT_FOUND` even if a local file has the same name.
  Use `./name` for local files. npm lookup and `require(ESM)` are unsupported.
- In `node` builds, file ESM modules receive `import.meta.url` as a
  percent-encoded `file:` URL (`#`, `%`, spaces, and Unicode are escaped).
  This applies to the entry module, static nested imports, and dynamic
  imports.
- `builtinModules` is a frozen list of the active catalog names. It includes
  `path/posix`, lists prefix-only entries as `node:sqlite` and `node:test`,
  and omits disabled modules. `isBuiltin()` and `require.resolve()` consult
  the catalog without initializing modules. Unknown or disabled names and
  non-string inputs return `false` from `isBuiltin()`. Unknown `node:` ids
  throw `ERR_UNKNOWN_BUILTIN_MODULE` on import or require and
  `MODULE_NOT_FOUND` on `require.resolve()`. `require.resolve.paths()`
  returns `null` for active built-ins. Its other results describe lookup
  paths without enabling npm resolution.
- Invalid input throws `TypeError`: non-string/URL and non-file URLs use
  `ERR_INVALID_ARG_TYPE`, relative paths and NUL bytes use
  `ERR_INVALID_ARG_VALUE`, non-empty file URL hosts use
  `ERR_INVALID_FILE_URL_HOST`, and encoded separators or invalid UTF-8 use
  `ERR_INVALID_FILE_URL_PATH`.
- The first public load snapshots enumerable own string keys for named
  exports, excluding `default`. Inherited process event methods and legacy
  non-enumerable filesystem access flags remain available on the default
  objects. The default export always points to
  the CommonJS object, including callable modules. `syncBuiltinESMExports()`
  updates existing native module bindings from own properties. Deleted names
  read as `undefined` and newly added names stay outside the namespace.
  `path` and `path/posix` share a default object and have distinct namespaces.
- `SourceMap` parses v3 payloads (including sections) with `payload`,
  `lineLengths`, `findEntry`, and `findOrigin`. `setSourceMapsSupport()` only
  records the flags returned by `getSourceMapsSupport()`, and `findSourceMap()`
  returns `undefined` because nanojs never collects loader-generated maps.
- `registerHooks()` implements synchronous resolve/load hooks for CommonJS
  `require()`; hooks receive Node's `(specifier, context, next)` shape and the
  returned object has `deregister()`. `register()` needs an asynchronous
  off-thread ESM loader and throws `ERR_NANOJS_UNSUPPORTED`. `runMain()` runs a
  CommonJS entry point and rejects `.mjs`.
- `enableCompileCache()` reports `FAILED` (status 0) because nanojs has no
  on-disk QuickJS bytecode cache; `flushCompileCache()` and
  `getCompileCacheDir()` therefore have no work to return.
- `findPackageJSON()` resolves bare package names through `node_modules` and
  walks parents for a concrete path; it does not evaluate `exports` maps.
  `findPackageJSON()` with a relative/absolute path requires an explicit
  `base`, matching Node.
- `stripTypeScriptTypes()` supports `mode: "strip"` for declarations,
  annotations, `as`/`satisfies`, non-null assertions, and common generic
  declarations. It preserves source offsets by replacing removed text with
  spaces. `transform` mode, source maps, object-literal method annotations,
  enums, namespaces, parameter properties, import-equals, and angle-bracket
  assertions are not supported; constructs that need code generation are
  rejected with `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`.
- Not implemented: asynchronous loader hooks (`register`), package/npm
  resolution, package maps, `require()` of ES modules, compile caching, and
  source-map collection.

`Buffer` supports constructor forms, `from`, `of`, `copyBytesFrom`, `alloc`,
`allocUnsafe`, `byteLength`, `concat`, `isBuffer`, `compare`, `poolSize`,
`toString`, `toLocaleString`, `inspect`, `equals`, `copy`, `fill`, `write`,
common integer reads/writes, `slice`/`subarray` views with `offset`/`parent`,
legacy encoding `*Slice`/`*Write` helpers, UTF-8, UTF-16LE, Latin-1/ASCII,
hex, base64, and base64url. `node:buffer` also provides `isAscii`/`isUtf8`,
`transcode` (UTF-8, UTF-16LE, Latin-1, and ASCII), `Blob`, `File`,
`kStringMaxLength`, and `resolveObjectURL`. Unsupported encodings and APIs
throw rather than silently succeeding.

Node modules capture shared constructors during bootstrap. For example,
`node:stream/web` uses the same encoder as `node:util`, and `node:fs`,
`node:module`, Workers and SQLite backup accept `node:url` file URLs even
when the global `URL` is absent. In a build with `winter-tc`, the corresponding
Web globals refer to those same constructors.

`process`, `Buffer`, and `global` exist only with `node`. When
`node` is combined with `async-io`, Node-style timers replace all six timer
globals (`setTimeout`, `clearTimeout`, `setInterval`, `clearInterval`,
`setImmediate`, `clearImmediate`) so they return the same handles and expose
the same `ref()`/`unref()` behavior as `node:timers`. A WinterTC-only build
keeps numeric global timer ids. Node timer delays outside the range from 1
through 2147483647 ms default to 1 ms. `scheduler.yield()` uses the same
check-phase queue as `timers/promises.setImmediate()`. A Node-only build has no
`console`, `fetch`, `URL`, `TextEncoder`, `AbortController`, or Web Streams
globals. WebCrypto exposes `crypto`, `CryptoKey` and `DOMException`.
`node:crypto.webcrypto` is the same object as `globalThis.crypto`.
`Blob` and `File` are available on `node:buffer` and become globals only
when `winter-tc` is enabled. The QuickJS-provided `queueMicrotask`,
`atob`, `btoa`, and `performance` remain.

Not implemented: `node:cluster`, `node:wasi`, `node:sea`, `node:inspector`,
and other Node built-ins. `node:net` provides Unix-domain sockets but TLS must
use `node:tls`; `node:child_process` supports `fork`/JSON IPC but no handle or
fd passing. `ChildProcess.prototype.ref()`/`unref()` control whether a child
keeps the event loop alive, the low-level `ChildProcess.prototype.spawn()`
accepts the same high-level options (plus `envPairs`) on an existing instance,
and `_forkChild` is exported for API parity; it installs the prevalidated
inherited channel and only supports JSON serialization. `node:https` has no mTLS or TLS-stream protocol upgrades. HTTP/2
uses nghttp2 directly in `node:http2`: `createServer` is cleartext h2c, while
`createSecureServer` and `https:` authorities use TLS with ALPN `h2`;
`allowHTTP1` fallback is not provided. The server `'request'` event supplies
`Http2ServerRequest`/`Http2ServerResponse` wrappers over the same stream that
`'stream'` exposes; `performServerHandshake()` over an existing socket is not
available.
`node:http` and `node:https` mount real `Agent`/`globalAgent` pools; idle
pooled sockets are closed by `agent.destroy()` or process exit, and there is no
automatic free-socket timeout reaper. `node:tls` does not mount an empty
`Agent` or `globalAgent`. HTTP upgrade sockets are
plain TCP: an HTTPS server or client rejects an upgrade with a clear
`ERR_NOT_SUPPORTED` instead of pretending the TLS session can be transferred.
`rejectUnauthorized: false` is rejected rather than silently disabling
certificate verification.
Importing unsupported or disabled built-ins fails explicitly; nanojs never
mounts an empty built-in module. `node:path/win32` provides Windows path
semantics on every host, but the rest of the filesystem and process surface is
POSIX-oriented.

`node:tls` verifies certificates with rustls. The initial trust store uses
Mozilla roots and certificates from `NODE_EXTRA_CA_CERTS` at engine startup.
`rootCertificates` and `getCACertificates("bundled")` share the frozen
Mozilla PEM array. `getCACertificates()` returns the current defaults. The
`"extra"` and `"system"` selectors expose the extra file and the platform
store separately. System roots are only used if explicitly selected.

`setDefaultCACertificates(certs)` replaces the defaults on this engine thread
for new TLS, HTTPS, HTTP/2 and fetch connections. The array accepts PEM strings
and ArrayBuffer views. An empty array clears trust. A nonempty array with no
valid certificates throws and leaves trust unchanged. Previously established
connections continue using their original credentials. Supplying `ca` selects
an explicit store. Certificate verification cannot be disabled.
A non-empty `servername` selects both SNI and the verification name.
Otherwise the client verifies `host` without sending SNI.
`tls.connect({ checkServerIdentity })` runs the callback after rustls has
verified the peer. It can reject the connection before application writes.
`tls.checkServerIdentity()` checks DNS and IP alternative names and uses a
subject common name only when there are no DNS names for a DNS lookup.
`getPeerCertificate()` exposes raw DER, subject CN, subject alternative names,
validity dates and the serial number. Private keys stay in the native config.

`convertALPNProtocols()` validates and copies length-prefixed views or encodes
a list of strings. `getCiphers()` and `getCertificateCompressionAlgorithms()`
report the active rustls capabilities. `DEFAULT_CIPHERS` shares the Node
compatibility string in `crypto.constants.defaultCoreCipherList`.
`DEFAULT_ECDH_CURVE`, `CLIENT_RENEG_LIMIT` and `CLIENT_RENEG_WINDOW` expose the
Node defaults. They do not enable renegotiation or configure rustls.

TCP acceptance is
kept separate from the TLS handshake: a client that connects and sends nothing
does not block later connections, and up to 64 handshakes run concurrently. A
failed server-side handshake emits `tlsClientError` and the listener keeps
accepting; `close()` cancels pending raw sockets and handshakes so neither can
keep the process alive.

## esbuild acceptance

Fixtures live under `fixtures/esbuild/` and are bundled by real esbuild. The
script accepts `ESBUILD` (binary name/path) and `NANOJS` (binary path):

```sh
ESBUILD=esbuild NANOJS=./target/debug/nanojs bash tests/esbuild_acceptance.sh
```

Equivalent commands used by the script:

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
browser-style bundle. Fixtures
use only local files and no network. Generated bundles and work directories are
removed by the script; the repository does not contain `node_modules`, a
`target` directory, or temporary test artifacts.

## Development environment and verification

The repository includes a pinned Nix flake under `nix/` and an optional
`.envrc` for direnv. See [docs/development.md](docs/development.md) for setup.
Enter it with:

```sh
nix develop path:./nix
```

The flake provides Rust 1.95, `rustfmt`, clippy, esbuild 0.27.2, the C
toolchain, and native build prerequisites. The crate's declared minimum is
Rust 1.87; verification was also repeated with a newer Rust 1.99 toolchain.

Run from the repository root:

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

## Security and scope notes

- nanojs is not a sandbox. Scripts have the process user's filesystem, network,
  and environment access.
- Fetch feature-detect TLS certificate validation; there is no insecure mode.
- No eval sandbox, permission model, npm package resolution, or Node process
  fallback is provided.
- `process.exitCode` follows Node: it starts as `undefined`, accepts validated
  integer assignments (numeric strings coerce), stores a signed 32-bit value,
  and the OS observes the low 8 bits (for example, `300` exits with `44` and
  `-1` with `255`). Uncaught errors exit 1.
- Target OS is Linux/POSIX in the tested configuration. POSIX paths are used;
  Windows path and platform-specific `os` behavior are not claimed.

## References

- libuv design: <https://docs.libuv.org/en/latest/design.html>
- async-io: <https://docs.rs/async-io/>
- rquickjs: <https://docs.rs/rquickjs/>
- WinterTC Minimum Common API: <https://min-common-api.proposal.wintertc.org/>
