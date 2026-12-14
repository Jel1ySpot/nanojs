# Runtime internals

Follow a script from its embedded dependencies to the event loop.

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

Cargo precompiles the private module index. JavaScript source entries use
the source loader. The CLI also accepts trusted NJC entries compiled with
a matching engine. Source text is stripped from compiled functions,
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

## NJC v1

`nanojs compile` writes a 64-byte header followed by one QuickJS bytecode
payload. All integers are little-endian.

| Offset | Bytes | Field |
| --- | --- | --- |
| 0 | 8 | Magic `NJSQBC\0\0` |
| 8 | 2 | Container version 1 |
| 10 | 2 | Entry format, 0 for ESM or 1 for CommonJS |
| 12 | 4 | Header size 64 |
| 16 | 8 | Bytecode length |
| 24 | 8 | First eight bytes of the engine fingerprint (SHA-256) |
| 32 | 32 | SHA-256 of the bytecode |

The fingerprint covers the build target, endianness, pointer width, heap
visitor setting, vendored QuickJS build script and engine sources. Recompile
after a fingerprint mismatch. During loading, the entry name and function
filenames are rebound to the canonical deployment path before import resolution.

An optional signature block of up to 64 KiB follows the payload. Each record
has an algorithm ID (u16), flags (u16), signature byte length (u32), a 32-byte
key ID and the signature bytes. The block ends immediately before a 16-byte
footer containing `NJSSIG\0\0`, version 1 (u16), record count (u16) and block
length excluding the footer (u32). The parser checks record boundaries and
preserves opaque algorithm IDs. Authenticity remains the deployer's
responsibility. Only load trusted artifacts.

`nanojs build` appends the complete NJC, including any signature records, to
a copy of the runtime. A separate trailer holds the NJC length (u64) followed
by `NJSAPP\0\0`. A packaged runtime forwards all arguments to its entry.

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
  `exports`, `require`, `module`, `__filename`, and `__dirname`. Source and
  NJC entries share the wrapper in `src/engine/commonjs.rs`. Structured
  stack frames identify the module by filename. For code compiled by
  `eval` or the `Function` constructor, `isEval()` returns true and
  `getEvalOrigin()` reports the compilation site. Relative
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
  Caller-supplied VM and CommonJS labels beginning with `njs:internal/`
  or `njs:builtin:` get a `vm:` or `cjs:` prefix, respectively.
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
