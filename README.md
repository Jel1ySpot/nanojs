<p align="center">
  <a href="https://jel1yspot.github.io/nanojs/">
    <img src="docs/public/nano.svg" width="196" alt="nanojs terminal mascot">
  </a>
</p>

<h1 align="center">nanojs</h1>

<p align="center">
  <strong>Tiny runtime. Always on.</strong><br>
  A compact JavaScript runtime built with Rust and QuickJS for always-on services.
</p>

<p align="center">
  <a href="https://jel1yspot.github.io/nanojs/docs/">Docs</a> ·
  <a href="https://jel1yspot.github.io/nanojs/reference/">Reference</a> ·
  <a href="https://jel1yspot.github.io/nanojs/examples/">Examples</a> ·
  <a href="https://jel1yspot.github.io/nanojs/benchmarks/">Benchmarks</a> ·
  <a href="https://jel1yspot.github.io/nanojs/roadmap/">Roadmap</a> ·
  <a href="LICENSE">MIT license</a>
</p>

## Why nanojs?

Bots, health monitors, webhooks, and local agents spend most of their time waiting on sockets, timers, or files. Running a handful of them on a small VPS quickly turns into hundreds of megabytes of resident memory.

nanojs runs your JavaScript directly on QuickJS with a lean Rust `async-io` event loop—keeping idle memory around 15 MiB with zero Node.js or npm installation on the target host.

- **Scripts, bundles, or standalone binaries.** Run ESM and CommonJS directly, bundle npm packages ahead of time with esbuild, compile to QuickJS bytecode (`.njc`), or package everything into a single executable.
- **Practical built-in APIs.** Ship HTTP/1.1, HTTP/2, TLS, `fetch`, Web Streams, `Intl`, `node:test`, and bundled [`node:sqlite`](https://jel1yspot.github.io/nanojs/reference/node-sqlite/) out of the box.
- **[WebAssembly](https://jel1yspot.github.io/nanojs/reference/wasm/).** Run wasm32 and memory64 modules with wasmi. Workers can share growable wasm32 memory and coordinate through atomic instructions. The default build includes background compilation, streaming compilation, and `node:wasi`. Add `--features wasm-simd` to enable SIMD.
- **Modular Cargo features.** Strip the binary down to only the subsystems you use (`async-io`, `std-api`, `winter-tc`, `node`, `wasm`), with no Tokio or libuv.

## Quick start

### Install njx

Pick the command for your shell. The installer reads [`LATEST_VERSION`](LATEST_VERSION), verifies the archive against the release's SHA-256 checksum, and installs `njx` in `~/.local/bin` (`%USERPROFILE%\.local\bin` on Windows). It adds that directory to your user `PATH`.

**Linux (GNU) and macOS, x64 or arm64**

```sh
curl -fsSL https://raw.githubusercontent.com/Jel1ySpot/nanojs/main/scripts/install.sh | sh
```

**Windows x64, PowerShell**

```powershell
Invoke-RestMethod https://raw.githubusercontent.com/Jel1ySpot/nanojs/main/scripts/install.ps1 | Invoke-Expression
```

**Windows x64, Command Prompt**

```bat
curl.exe -fsSL https://raw.githubusercontent.com/Jel1ySpot/nanojs/main/scripts/install.bat -o "%TEMP%\njx-install.bat" && "%TEMP%\njx-install.bat"
```

Open a new terminal and run `njx --version`. Run `njx setup` to install the runtime, esbuild and tsgo, then follow the printed `PATH` instructions. See the [installation guide](https://jel1yspot.github.io/nanojs/docs/) for custom directories and manual installation.

### Other installation options

Install the runtime and the package manager separately with [the native build prerequisites](https://jel1yspot.github.io/nanojs/docs/development/#build-without-nix). Default Linux and macOS builds require ICU4C 75+. Windows uses embedded ICU4X.

```sh
cargo install nanojs --locked
cargo install njx --locked
```

[GitHub Releases](https://github.com/Jel1ySpot/nanojs/releases) provides separate downloads for `nanojs` and `njx`. Choose an `alpha-…` release for the runtime or an `njx-alpha-…` release for the package manager. Extract the executable for your platform and add its directory to `PATH`.

On Windows x64, choose `x86_64-pc-windows-msvc`. To build locally, follow the [MSVC build instructions](docs/content/en/docs/development.mdx#windows-msvc). Run `cargo build --locked` to produce `target\debug\nanojs.exe` and `target\debug\njx.exe`.

To build from a checkout on Linux or macOS, use the pinned [Nix devShell](https://jel1yspot.github.io/nanojs/docs/development/#build-and-run), or follow the [manual build guide](https://jel1yspot.github.io/nanojs/docs/development/#build-without-nix) for the Rust and native build prerequisites.

```sh
git clone https://github.com/Jel1ySpot/nanojs.git
cd nanojs
nix develop path:./nix
cargo build --release --locked
export PATH="$PWD/target/release:$PATH"
```

Run `cargo build --release --locked --features full` to enable read-only [host stack inspection](https://jel1yspot.github.io/nanojs/docs/runtime/#cargo-features) and embed [ICU4X data](https://jel1yspot.github.io/nanojs/reference/intl/) as in the prebuilt releases.

Run `cargo build -p nanojs --release --no-default-features --features minimal` for async I/O and the `njs` system APIs. Replace `minimal` with `no-node` to add Web APIs and `Intl`. See [Runtime](https://jel1yspot.github.io/nanojs/docs/runtime/#cargo-features).

### Run a service

Save a minimal health endpoint as `health.mjs`:

```js
import { createServer } from "node:http";

const started = Date.now();

createServer((req, res) => {
  const uptime = Math.floor((Date.now() - started) / 1000);
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ status: "ok", uptime }));
}).listen(8080, "127.0.0.1");
```

Run `nanojs health.mjs`, then hit the endpoint from another terminal:

```console
$ curl http://127.0.0.1:8080/
{"status":"ok","uptime":3}
```

For more examples, see [Zod](https://jel1yspot.github.io/nanojs/examples/zod/), [Hono](https://jel1yspot.github.io/nanojs/examples/hono/), [Express](https://jel1yspot.github.io/nanojs/examples/express/), [Status panel](https://jel1yspot.github.io/nanojs/examples/status-panel/), and [File-watching agent](https://jel1yspot.github.io/nanojs/examples/local-agent/).

## Memory usage

Median resident memory (RSS) measured 3 seconds after startup across 5 fresh launches on Linux x86_64:

| Runtime | [Idle timer](docs/bench/timer.mjs) | [Uptime monitor](docs/bench/monitor.mjs) |
| --- | ---: | ---: |
| **nanojs 0.1.0** | **15.0 MiB** | **15.2 MiB** |
| Bun 1.4.5 | 22.7 MiB | 26.9 MiB |
| Node.js 26.13.0 | 52.0 MiB | 55.8 MiB |

Read the [benchmark methodology](https://jel1yspot.github.io/nanojs/benchmarks/) or run [`docs/bench/rss.py`](docs/bench/rss.py) locally to measure on your own hardware.

## Running & deploying services

The `node` feature loads trusted native Node-API addons through `require()` and `process.dlopen()`. See the [supported ABI and limitations](docs/content/en/reference/node-process.mdx). Use `--no-addons` to disable native loading.

The Node compatibility baseline is 24.24.0. The REPL banner and fatal error footer identify nanojs. For compatibility checks, `process.release.name` is `"node"` and `process.release.lts` is `"Krypton"`. `process.version` and `process.versions.node` indicate the compatibility target. Use `nanojs --version` or `process.versions.nanojs` to identify the runtime. File-based ES modules can check `import.meta.main` to identify the entry point. On Linux, `--use-largepages=on` requests transparent huge pages for executable code.

[`process.versions`](docs/content/en/reference/node-process.mdx) reports the linked OpenSSL, SQLite, Brotli and Zstandard versions. Builds with HTTP/2 also report nghttp2. ICU4C builds include the ICU, Unicode, CLDR and time zone data versions.

CommonJS can require synchronous `.mjs` graphs. With `async-io`, `--loader=MODULE` runs asynchronous [ESM import hooks](docs/content/en/reference/node-module.mdx) on a dedicated thread. [SQLite](docs/content/en/docs/node-sqlite.mdx) supports per-connection limits and binary views. SQLite is enabled by default. Use `--experimental-sqlite` to enable it explicitly or `--no-experimental-sqlite` to disable it. `--experimental-webstorage` enables SQLite-backed `sessionStorage` and `localStorage` with `--localstorage-file=FILE` for persistence.

Use `resourceLimits.maxOldGenerationSizeMb` to cap a worker’s QuickJS heap. On Unix with asynchronous I/O, `--heapsnapshot-signal=SIGUSR2` writes QuickJS heap snapshots to `--diagnostic-dir`. `--expose-gc` enables explicit cycle collection. Use `--trace-env` to trace environment access by name and `--trace-uncaught` to locate uncaught throws. Use `--zero-fill-buffers` to clear unsafe Buffer allocations. Use `--debug-arraybuffer-allocations` to check buffer lifetimes at shutdown. Use `require("node:v8").queryObjects()` to count live instances by prototype. The [module compile cache API](docs/content/en/reference/node-module.mdx) reuses QuickJS compiler allocation profiles. Each run still compiles the current source.

[`node:vm`](docs/content/en/reference/node-vm.mdx) supports explicit module linking and synthetic modules with live exports. `--experimental-shadow-realm` enables separate globals and module state for `ShadowRealm`.

Node builds search ancestor `node_modules` directories for [installed packages](docs/content/en/reference/node-module.mdx). `--experimental-package-map FILE` selects dependencies by importer. For a directory entry, the CLI tries `package.json`’s `main` and then `index.js`. Node builds also resolve extensionless entries, trying the exact file before appending `.js`. For `.js` and extensionless entries the nearest `package.json` selects `module` or `commonjs`. With no declared type, static ESM syntax or top-level `await` selects ESM and other files use CommonJS. Use `.mjs` or `--format esm` for ES modules and `.cjs` or `--format cjs` for CommonJS. `nanojs run service.mjs` and `nanojs service.mjs` are equivalent. For inline code, `--input-type module` and `--input-type commonjs` select the same formats.

On Linux, `nanojs --watch app.mjs` restarts on dependency changes. `--watch-path` selects explicit paths and `--watch-kill-signal` controls shutdown.

On Windows and POSIX, `nanojs --run NAME -- ARG...` runs a trusted `package.json` script in the package directory. Use `--use-strict` for strict CommonJS and `--stack-trace-limit=N` to set the stack trace depth.

Generate Bash completion with `nanojs --completion-bash`. Run `nanojs` in a terminal for a fresh context per line. With `node` and `async-io`, use `nanojs -i` for a persistent REPL. Pipe JavaScript into `nanojs -`, evaluate a script with `nanojs -e 'console.log(42)'`, or print an expression with `nanojs -p '6 * 7'`. `--frozen-intrinsics` freezes JavaScript intrinsics after CommonJS preloads. Load startup settings with `--env-file=FILE` or `--env-file-if-exists=FILE`. Use `--disallow-code-generation-from-strings` to block `eval` and Function constructors in the main realm. See the [CLI guide](docs/content/en/docs/runtime.mdx).

Only `node` links system OpenSSL for crypto and Node TLS. Install the development headers and `pkg-config` to build it. Dynamic builds require the matching shared libraries at runtime. Fetch uses rustls. Standalone `winter-tc` uses ring for WebCrypto. Node builds also include streaming hashes, HMAC and scrypt. They support JSON imports with `with { type: "json" }` and `Buffer.stringLength()`. With WinterTC enabled, the global `console` shares the Node console object and `TextDecoder` supports streaming WHATWG encodings.

`--experimental-eventsource` enables server-sent events with `node` and `winter-tc`. Linux supports [abstract Unix sockets](docs/content/en/reference/node-net.mdx). On Unix, children with IPC can inherit a TCP listener through `stdio`.

[Compression](docs/content/en/reference/node-zlib.mdx) supports dictionaries, ordered flushes, and strict trailing-data checks. The [stream and iterator APIs](docs/content/en/reference/node-stream.mdx) adapt the [Node.js v24.24.0 classic and Web stream algorithms](https://github.com/nodejs/node/tree/v24.24.0/lib/internal/streams) under their [MIT license](src/js/node/LICENSE.node). They run in QuickJS without a Node installation.

With the `node` feature, run `nanojs --test` to discover tests or pass files and directories explicitly. `--experimental-test-module-mocks` enables `mock.module()` for CommonJS and ES modules. Use `--test-rerun-failures=FILE` to retry failures with a JSON history, `--test-random-seed=42` for repeatable test order, `--test-concurrency` to limit parallel files or `--test-isolation=none` to share a runtime. See the [`node:test` guide](docs/content/en/docs/test.mdx) and [reporters](docs/content/en/reference/node-test.mdx).

After `-e SOURCE` or `-p EXPR`, use `--` before script arguments that start with a dash. Use `-c` to check syntax, `-i` to force the prompt, and `-r` or `--import` for [Node preloads](docs/content/en/docs/runtime.mdx). The Node build exposes [`node:sea` detection](docs/content/en/reference/node-sea.mdx) and includes `node:repl` with async I/O and [iterator streams and compression transforms](docs/content/en/reference/node-stream.mdx) with `--experimental-stream-iter`. [TLS clients](docs/content/en/reference/node-tls.mdx) verify peers by default. TLS servers can verify client certificates and select SNI contexts. The [WebSocket client](docs/content/en/reference/node-http.mdx) uses HTTP upgrades over TCP or TLS. `node:tls` wraps existing duplex streams with OpenSSL and supports PSK callbacks, OCSP stapling, and SNI-scoped session tickets. The global `performance` shares the [Node performance timeline](docs/content/en/reference/node-perf-hooks.mdx) with `node:perf_hooks`.

Use [`--permission`](docs/content/en/docs/runtime.mdx) for Node API access checks. This is not an OS sandbox.

The deprecated [`node:punycode`](docs/content/en/reference/node-punycode.mdx) module provides the Punycode.js codec. Use `node:url` for URL host name conversion.

[`node:inspector` and `node:inspector/promises`](docs/content/en/reference/node-inspector.mdx) support local QuickJS sessions for evaluating expressions, inspecting object properties and reading heap usage. Remote debugging and V8 profiling are unavailable.

Private Node `internal/*` modules are unavailable. [Process bindings](docs/content/en/reference/node-process.mdx) cover constants, buffer limits and system errors. The [catalog](docs/content/en/reference.mdx) includes legacy stream and HTTP aliases. With `node` and `async-io`, [`_http_common`](docs/content/en/reference/node-http.mdx) exposes the HTTP/1 parser for buffer-based consumers.

On Unix, workers can take ownership of [TCP sockets and listeners](docs/content/en/reference/node-worker-threads.mdx). Worker startup and messages preserve cyclic data, shared memory and transferred file handles. Workers support JavaScript `data:` URLs, piped standard streams and `SHARE_ENV`. [Child process stdio](docs/content/en/reference/node-child-process.mdx) accepts open file descriptors.

[DNS resolvers](docs/content/en/reference/node-dns.mdx) support source address selection, cancellation, capped retry delays, and TTL records. [TCP sockets](docs/content/en/reference/node-net.mdx) support address-family selection, custom lookup, connection limits, and paused accepts. [UDP sockets](docs/content/en/reference/node-dgram.mdx) support custom address lookup, send and receive block lists, abort signals, and asynchronous disposal.

On Windows and Unix, [`node:cluster`](docs/content/en/reference/node-cluster.mdx) starts nanojs workers that share TCP ports. Unix workers can also share UDP ports and local socket paths. Workers can exchange connected sockets and cyclic data over IPC. It requires the `node` and `async-io` features.

### Bundling dependencies

The workspace also builds [njx (nanojs box)](docs/content/en/docs/njx.mdx), a package manager, toolchain manager, and application builder with workspace support and offline [Sigstore provenance verification](docs/content/en/docs/njx.mdx#slsa-provenance). For TypeScript and JSX, `njx run app.ts` streams transformed code to nanojs and keeps generated files in the cache. `njx` prefers `nano.toml` and otherwise uses `package.json` for dependencies, workspaces and scripts. Run `njx sync` to compile locked dependencies into `deps/locked`, then execute `nanojs app.mjs` or package a standalone binary with `njx build app.mjs -o app`.

For a single JavaScript bundle, run esbuild on your build machine:

```sh
esbuild src/main.js --bundle --platform=node --target=es2022 --format=esm --outfile=service.mjs
nanojs service.mjs
```

Bundled Hono, NestJS (Express adapter), Express, and Fastify services are verified against Node.js 24 in the [HTTP framework tests](docs/content/en/docs/development.mdx#http-framework-tests) (`tests/frameworks/`). Check the [API reference](https://jel1yspot.github.io/nanojs/reference/) and [Web Globals](https://jel1yspot.github.io/nanojs/reference/web/) for supported APIs.

### Bytecode & standalone executables

Precompile an entry into QuickJS bytecode (`.njc`) or bundle it with the runtime into a standalone binary:

```sh
nanojs compile service.mjs -o service.njc
nanojs run service.njc                  # or: nanojs service.njc
njx build service.mjs -o service
./service
```

Run only trusted entries and dependency archives. nanojs checks the NJC version, engine fingerprint, payload checksum and signature record structure. The runtime does not authenticate signatures. When deploying binaries to another host, ship any external asset files alongside the executable. ICU4C builds need compatible shared libraries on the target host. Windows builds and builds with `icu4x` or `full` carry their own internationalization data. See the [project workflow guide](https://jel1yspot.github.io/nanojs/docs/workflow/#deploying-as-a-service) for a systemd service unit.

<!-- node-suite:start -->
## Node.js test results

Linux x64 · nanojs release with `--features full` · 4,910 files from
[Node.js v24.24.0](https://github.com/nodejs/node/tree/v24.24.0/test)
in `parallel`, `sequential`, `wasi`, and `wasm-allocation`. Each file counts once. The pass rate is
passed ÷ (passed + failed). A dash means no files contributed to the rate.

| Module | Passed | Failed | Skipped | Overlay | Pass rate |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Total** | 3697 | 820 | 333 | 60 | 81.8% |
| `assert` | 15 | 3 | 0 | 1 | 83.3% |
| `async_hooks` | 50 | 6 | 0 | 0 | 89.3% |
| `buffer` | 53 | 17 | 1 | 0 | 75.7% |
| `child_process` | 107 | 12 | 2 | 0 | 89.9% |
| `cluster` | 85 | 3 | 0 | 0 | 96.6% |
| `console` | 21 | 1 | 0 | 0 | 95.5% |
| `constants` | 0 | 1 | 0 | 0 | 0.0% |
| `crypto` | 205 | 38 | 8 | 4 | 84.4% |
| `dgram` | 72 | 12 | 0 | 0 | 85.7% |
| `diagnostics_channel` | 59 | 1 | 1 | 0 | 98.3% |
| `dns` | 22 | 10 | 0 | 0 | 68.8% |
| `domain` | 27 | 21 | 0 | 2 | 56.2% |
| `events` | 40 | 7 | 0 | 0 | 85.1% |
| `fs` | 342 | 39 | 10 | 5 | 89.8% |
| `http` | 394 | 31 | 0 | 0 | 92.7% |
| `http2` | 277 | 35 | 1 | 3 | 88.8% |
| `https` | 71 | 4 | 1 | 0 | 94.7% |
| `inspector` | 7 | 128 | 2 | 24 | 5.2% |
| `module` | 70 | 5 | 9 | 3 | 93.3% |
| `net` | 169 | 8 | 0 | 0 | 95.5% |
| `os` | 6 | 2 | 0 | 0 | 75.0% |
| `other` | 268 | 208 | 12 | 3 | 56.3% |
| `path` | 16 | 0 | 1 | 0 | 100.0% |
| `perf_hooks` | 33 | 10 | 0 | 1 | 76.7% |
| `process` | 150 | 25 | 6 | 2 | 85.7% |
| `querystring` | 4 | 0 | 0 | 0 | 100.0% |
| `quic` | 0 | 5 | 259 | 0 | 0.0% |
| `readline` | 15 | 7 | 0 | 0 | 68.2% |
| `repl` | 83 | 19 | 2 | 0 | 81.4% |
| `sqlite` | 15 | 5 | 0 | 0 | 75.0% |
| `stream` | 288 | 22 | 0 | 0 | 92.9% |
| `string_decoder` | 3 | 0 | 0 | 0 | 100.0% |
| `test` | 65 | 18 | 0 | 3 | 78.3% |
| `timers` | 45 | 16 | 0 | 0 | 73.8% |
| `tls` | 219 | 14 | 14 | 1 | 94.0% |
| `trace_events` | 1 | 25 | 2 | 1 | 3.8% |
| `tty` | 2 | 1 | 0 | 0 | 66.7% |
| `url` | 40 | 3 | 0 | 1 | 93.0% |
| `util` | 29 | 17 | 2 | 0 | 63.0% |
| `v8` | 9 | 13 | 0 | 1 | 40.9% |
| `vm` | 93 | 7 | 0 | 0 | 93.0% |
| `wasi` | 25 | 1 | 0 | 0 | 96.2% |
| `wasm` | 6 | 1 | 0 | 0 | 85.7% |
| `worker_threads` | 128 | 17 | 0 | 4 | 88.3% |
| `zlib` | 68 | 2 | 0 | 1 | 97.1% |

Every file runs. A file with any unmatched failure counts as failed.
Skipped files reported a skip from the upstream harness. The WASI suite and
Wasm filenames have dedicated groups. Classes and subpaths count toward their parent module.

[Method and local commands](https://jel1yspot.github.io/nanojs/docs/development/#nodejs-test-suite) ·
[Per-file results in Actions](https://github.com/Jel1ySpot/nanojs/actions/workflows/node-suite.yml)

### Verified divergences

Each match verifies the exit status, diagnostic excerpts and digest of the normalized
TAP failure or standalone script output. Matches in failed files are included below.

| File | Test | Platform | Category | Rationale |
| --- | --- | --- | --- | --- |
| `parallel/test-assert-deep.js` | 28. Check proxies | linux | engine-difference | QuickJS raises the expected TypeError for an incomplete proxy ownKeys result and describes the missing target property generically. |
| `parallel/test-config-file.js` | 39. host port flag should be parsed correctly | linux | upstream-assumption | The child requests Node's private internal/options module to check the inspector port. nanojs rejects --expose-internals before evaluating that probe. |
| `parallel/test-config-file.js` | 40. --inspect=true should be parsed correctly | linux | engine-difference | The configuration probe requires a listening V8 inspector. The child rejects --inspect-port. |
| `parallel/test-config-file.js` | 76. should parse a namespace-scoped option correctly | linux | upstream-assumption | The child requests Node's private internal/options module to check test isolation. nanojs rejects --expose-internals before evaluating that probe. |
| `parallel/test-config-file.js` | 81. should throw an error if a namespace-scoped option has already been set in node options | linux | upstream-assumption | The child requests Node's private internal/options module to check the duplicate node option. nanojs rejects --expose-internals before evaluating that probe. |
| `parallel/test-config-file.js` | 82. should throw an error if a node option has already been set in a namespace-scoped option | linux | upstream-assumption | The child requests Node's private internal/options module to check the duplicate namespace option. nanojs rejects --expose-internals before evaluating that probe. |
| `parallel/test-config-file.js` | 83. should prioritise CLI namespace-scoped options over config file options | linux | upstream-assumption | The child requests Node's private internal/options module to check the CLI isolation override. nanojs rejects --expose-internals before evaluating that probe. |
| `parallel/test-config-file.js` | 84. should append namespace-scoped config file options with CLI options in case of array | linux | upstream-assumption | The child requests Node's private internal/options module to check the merged coverage exclusions. nanojs rejects --expose-internals before evaluating that probe. |
| `parallel/test-config-file.js` | 85. should allow setting kDisallowedInEnvvar in the config file if part of a namespace | linux | upstream-assumption | The child requests Node's private internal/options module to check the test concurrency setting. nanojs rejects --expose-internals before evaluating that probe. |
| `parallel/test-config-file.js` | 86. should override namespace-scoped config file options with CLI options | linux | upstream-assumption | The child requests Node's private internal/options module to check the CLI concurrency override. nanojs rejects --expose-internals before evaluating that probe. |
| `parallel/test-config-file.js` | 88. should automatically enable --permission flag when permission namespace is present | linux | upstream-assumption | The child requests Node's private internal/options module to check implicit permission activation. nanojs rejects --expose-internals before evaluating that probe. |
| `parallel/test-config-file.js` | 89. should respect explicit test: false in test namespace | linux | upstream-assumption | The child requests Node's private internal/options module to check the explicit test setting. nanojs rejects --expose-internals before evaluating that probe. |
| `parallel/test-crypto-default-shake-lengths-oneshot.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0198 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-crypto-default-shake-lengths.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0198 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-crypto-gcm-implicit-short-tag.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0182 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-crypto-keygen-deprecation.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0154 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-domain-emit-error-handler-stack.js` | Standalone script | linux | upstream-assumption | The legacy domain probe inspects the private domain._stack inside an error handler. The active handler still occupies a stack entry. |
| `parallel/test-domain-thrown-error-handler-stack.js` | Standalone script | linux | upstream-assumption | The legacy domain probe inspects the private domain._stack inside an error handler. The active handler still occupies a stack entry. |
| `parallel/test-err-name-deprecation.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0111 and DEP0119 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-fs-exists.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0187 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-fs-rmdir-recursive-sync-warns-not-found.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0147 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-fs-rmdir-recursive-sync-warns-on-file.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0147 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-fs-rmdir-recursive-warns-not-found.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0147 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-fs-rmdir-recursive-warns-on-file.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0147 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-http2-client-priority-before-connect.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0194 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-http2-client-set-priority.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0194 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-http2-priority-cycle-.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0194 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-inspector-async-hook-setup-at-inspect-brk.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-async-stack-traces-promise-then.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-async-stack-traces-set-interval.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-break-e.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-break-when-eval.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-close-terminate-connections.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-connect-main-thread.js` | Standalone script | linux | engine-difference | The probe needs cross-thread inspection through the V8 inspector. QuickJS reports this boundary explicitly. |
| `parallel/test-inspector-connect-to-main-thread.js` | Standalone script | linux | engine-difference | The probe needs cross-thread inspection through the V8 inspector. QuickJS reports this boundary explicitly. |
| `parallel/test-inspector-console.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-debug-brk-flag.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-esm.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-exception.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-exit-worker-in-wait-for-connection.js` | Standalone script | linux | engine-difference | The probe needs remote debugging through the V8 inspector. QuickJS reports this boundary explicitly. |
| `parallel/test-inspector-inspect-brk-node.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk-node before the child can perform the check. |
| `parallel/test-inspector-multisession-ws.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-not-blocked-on-idle.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect before the child can perform the check. |
| `parallel/test-inspector-reported-host.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-scriptparsed-context.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-stop-profile-after-done.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-stress-http.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-wait.mjs` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-wait before the child can perform the check. |
| `parallel/test-inspector-waiting-for-disconnect.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-worker-target.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-module-loading-deprecated.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0128 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-module-parent-deprecation.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0144 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-module-parent-setter-deprecation.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0144 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-node-output-errors.mjs` | 9. errors/error_aggregateTwoErrors.js | linux | upstream-assumption | The aggregateTwoErrors fixture needs Node's private error helpers. Its child rejects --expose-internals. |
| `parallel/test-node-output-errors.mjs` | 29. errors/unhandled_promise_trace_warnings.js | linux | engine-difference | QuickJS identifies the native Promise handlers and anonymous immediate callback differently from V8 in the rejection warning. |
| `parallel/test-performance-gc.js` | Standalone script | linux | engine-difference | The observer requires performance entries for V8 GC phases after a forced collection. QuickJS does not emit those events. |
| `parallel/test-process-env-deprecation.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0104 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-process-warnings.mjs` | 4. should silence all deprecation warnings | linux | upstream-assumption | The warning probe depends on Node's legacy deprecation suppression flag. The child rejects --no-deprecation. |
| `parallel/test-runner-coverage-source-map.js` | 1. should work with source maps | linux | engine-difference | Node's source map coverage probe requires V8 block coverage. The child rejects --experimental-test-coverage. |
| `parallel/test-runner-coverage-source-map.js` | 2. should only work with --enable-source-maps | linux | engine-difference | Node's source map coverage probe requires V8 block coverage. The child rejects --experimental-test-coverage. |
| `parallel/test-runner-coverage-source-map.js` | 3. should ignore erased TypeScript import type lines | linux | engine-difference | Node's source map coverage probe requires V8 block coverage. The child rejects --experimental-test-coverage. |
| `parallel/test-runner-coverage-source-map.js` | 4. properly accounts for line endings in source maps | linux | engine-difference | Node's source map coverage probe requires V8 block coverage. The child rejects --experimental-test-coverage. |
| `parallel/test-runner-coverage-source-map.js` | 5. should throw when a source map is missing a source file | linux | engine-difference | Node's source map coverage probe requires V8 block coverage. The child rejects --experimental-test-coverage. |
| `parallel/test-runner-coverage-source-map.js` | 6. should throw when a source map is not valid JSON | linux | engine-difference | Node's source map coverage probe requires V8 block coverage. The child rejects --experimental-test-coverage. |
| `parallel/test-runner-coverage-source-map.js` | 7. should throw when a source map does not exist | linux | engine-difference | Node's source map coverage probe requires V8 block coverage. The child rejects --experimental-test-coverage. |
| `parallel/test-runner-inspect.mjs` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-runner-mocking.js` | 22. mocks a constructor | linux | engine-difference | The mocked constructor rejects access to the absent private field with QuickJS's private field TypeError. |
| `parallel/test-tls-ip-servername-deprecation.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0123 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-trace-events-api-worker-disabled.js` | Standalone script | linux | upstream-assumption | Node ships trace_events and rejects its use in workers. nanojs omits the V8 trace module on every thread. |
| `parallel/test-url-parse-deprecation.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0169 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-v8-collect-gc-profile-in-worker.js` | Standalone script | linux | engine-difference | The test requests V8 GC event profiling. QuickJS does not supply V8's collection event stream. |
| `parallel/test-warn-multipleResolves.mjs` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0160 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-worker-debug.js` | Standalone script | linux | engine-difference | The requested NodeWorker.enable command belongs to the V8 inspector protocol outside the local QuickJS session subset. |
| `parallel/test-worker-eval-typescript.js` | 4. Worker eval module typescript with --input-type=module | linux | engine-difference | QuickJS reports a missing variable initializer in the worker module without V8's const-specific phrasing. |
| `parallel/test-worker-heap-statistics.js` | Standalone script | linux | engine-difference | The probe needs cross-thread inspection through the V8 inspector. QuickJS reports this boundary explicitly. |
| `parallel/test-worker-name.js` | Standalone script | linux | engine-difference | The probe needs cross-thread inspection through the V8 inspector. QuickJS reports this boundary explicitly. |
| `parallel/test-zlib.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0184 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `sequential/test-deprecation-flags.js` | Standalone script | linux | upstream-assumption | The probe needs Node's legacy deprecation suppression mode. nanojs rejects --no-deprecation before the child can perform the check. |
<!-- node-suite:end -->

## Contributing

Issues, examples, documentation edits, and pull requests are welcome. When reporting a compatibility bug, [open an issue](https://github.com/Jel1ySpot/nanojs/issues/new) with a minimal reproduction, your OS, the nanojs version, and expected vs. actual output.

See the [development guide](docs/content/en/docs/development.mdx) to get started. Run `./scripts/format.sh --check` and `cargo test` for runtime changes, or `npm ci && npm run dev` inside `docs/` for website edits.

## License

[MIT](LICENSE) © nanojs contributors
