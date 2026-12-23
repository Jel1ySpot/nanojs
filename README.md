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
- **[WebAssembly](https://jel1yspot.github.io/nanojs/reference/wasm/).** Run wasm32 and memory64 modules with wasmi. Workers can share growable wasm32 memory and coordinate through atomic instructions. The default build includes background compilation, streaming compilation, and `node:wasi`. Prebuilt releases and `full` builds include WebAssembly SIMD. For custom builds, enable `wasm-simd`.
- **Modular Cargo features.** Strip the binary down to only the subsystems you use (`async-io`, `std-api`, `winter-tc`, `node`, `wasm`), with no Tokio or libuv.

## Quick start

### Install njx

Pick the command for your shell. The installer reads [`LATEST_VERSION`](LATEST_VERSION), verifies the release archive's SHA-256 checksum, and stores each build under `~/.njx/versions/<release-tag>/`. It puts a link or launcher in `~/.local/bin` (`%USERPROFILE%\.local\bin` on Windows) and adds that directory to your user `PATH`.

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

Run `njx install -U njx` or `njx install --upgrade njx` to switch a script installation to the latest published build. Previous builds stay in `~/.njx/versions/`. If your copy predates this command, rerun the installer once.

Use `njx install --upgrade <package>` to replace a package's installed commands. In a project, `njx update` refreshes all dependencies and `nano.lock`, while `njx update <package>` targets one dependency. Both respect the version ranges in the manifest.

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

On Linux and Windows with `node` and `async-io`, `nanojs --watch app.mjs` restarts on dependency changes. `--watch-path` selects explicit paths and `--watch-kill-signal` controls shutdown.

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

With `std-api`, the built-in [`nanojs` module](docs/content/en/reference/njs.mdx) exposes the same object as `globalThis.njs` and `require("nanojs")`. Its compiler returns the same `.njc` bytes as `nanojs compile` for the same source and module format.

```js
import njs, { compile, compileFile } from "nanojs";

const bytes = compile("export const answer = 42");
njs.fs.writeFileSync("answer.njc", bytes);
const { answer } = await import("./answer.njc");
njs.fs.writeFileSync("service.njc", compileFile("service.mjs"));
```

Use an explicit `.njc` path with `import`, `import()` or `require()`. The header selects ESM or CommonJS. Import CommonJS bytecode through its default export. Use `import()` for ES modules whose dependency graph uses top-level `await`.

Run only trusted entries, bytecode modules and dependency archives. nanojs checks the NJC version, engine fingerprint, payload checksum and signature record structure. The caller verifies authenticity. When deploying binaries to another host, ship any external asset files alongside the executable. ICU4C builds need compatible shared libraries on the target host. Windows builds and builds with `icu4x` or `full` carry their own internationalization data. See the [project workflow guide](https://jel1yspot.github.io/nanojs/docs/workflow/#deploying-as-a-service) for a systemd service unit.

<!-- node-suite:start -->
## Node.js test results

Linux x64 · nanojs release with `--features full` · 4,910 files from
[Node.js v24.24.0](https://github.com/nodejs/node/tree/v24.24.0/test)
in `parallel`, `sequential`, `wasi`, and `wasm-allocation`. Each file counts once. The pass rate is
passed ÷ (passed + failed). A dash means no files contributed to the rate.

| Module | Passed | Failed | Skipped | Overlay | Pass rate |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Total** | 3719 | 575 | 331 | 285 | 86.6% |
| `assert` | 15 | 3 | 0 | 1 | 83.3% |
| `async_hooks` | 50 | 5 | 0 | 1 | 90.9% |
| `buffer` | 57 | 11 | 0 | 3 | 83.8% |
| `child_process` | 107 | 12 | 2 | 0 | 89.9% |
| `cluster` | 85 | 3 | 0 | 0 | 96.6% |
| `console` | 21 | 1 | 0 | 0 | 95.5% |
| `constants` | 0 | 1 | 0 | 0 | 0.0% |
| `crypto` | 205 | 36 | 8 | 6 | 85.1% |
| `dgram` | 72 | 12 | 0 | 0 | 85.7% |
| `diagnostics_channel` | 59 | 1 | 1 | 0 | 98.3% |
| `dns` | 22 | 10 | 0 | 0 | 68.8% |
| `domain` | 27 | 21 | 0 | 2 | 56.2% |
| `events` | 40 | 7 | 0 | 0 | 85.1% |
| `fs` | 341 | 39 | 9 | 7 | 89.7% |
| `http` | 404 | 18 | 0 | 3 | 95.7% |
| `http2` | 274 | 38 | 1 | 3 | 87.8% |
| `https` | 71 | 2 | 1 | 2 | 97.3% |
| `inspector` | 7 | 41 | 2 | 111 | 14.6% |
| `module` | 69 | 5 | 9 | 4 | 93.2% |
| `net` | 169 | 8 | 0 | 0 | 95.5% |
| `os` | 6 | 2 | 0 | 0 | 75.0% |
| `other` | 273 | 131 | 12 | 75 | 67.6% |
| `path` | 16 | 0 | 1 | 0 | 100.0% |
| `perf_hooks` | 33 | 9 | 0 | 2 | 78.6% |
| `process` | 155 | 13 | 6 | 9 | 92.3% |
| `querystring` | 4 | 0 | 0 | 0 | 100.0% |
| `quic` | 0 | 5 | 259 | 0 | 0.0% |
| `readline` | 15 | 7 | 0 | 0 | 68.2% |
| `repl` | 81 | 20 | 2 | 1 | 80.2% |
| `sqlite` | 17 | 3 | 0 | 0 | 85.0% |
| `stream` | 288 | 22 | 0 | 0 | 92.9% |
| `string_decoder` | 3 | 0 | 0 | 0 | 100.0% |
| `test` | 66 | 17 | 0 | 3 | 79.5% |
| `timers` | 46 | 15 | 0 | 0 | 75.4% |
| `tls` | 219 | 14 | 14 | 1 | 94.0% |
| `trace_events` | 1 | 4 | 2 | 22 | 20.0% |
| `tty` | 2 | 1 | 0 | 0 | 66.7% |
| `url` | 40 | 3 | 0 | 1 | 93.0% |
| `util` | 29 | 16 | 2 | 1 | 64.4% |
| `v8` | 9 | 3 | 0 | 11 | 75.0% |
| `vm` | 93 | 2 | 0 | 5 | 97.9% |
| `wasi` | 25 | 1 | 0 | 0 | 96.2% |
| `wasm` | 6 | 1 | 0 | 0 | 85.7% |
| `worker_threads` | 129 | 10 | 0 | 10 | 92.8% |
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
| `parallel/test-async-wrap-pop-id-during-load.js` | Standalone script | linux | engine-difference | The probe needs V8's stack size flag. nanojs rejects --stack_size before the child can perform the check. |
| `parallel/test-bootstrap-modules.js` | Standalone script | linux | upstream-assumption | The bootstrap inventory assumes Node's internal pre_execution module and its exact startup load order. |
| `parallel/test-buffer-alloc.js` | Standalone script | linux | engine-difference | The Uint8Array allocation throws a RangeError at the buffer limit. QuickJS names the invalid buffer length without V8's typed array size. |
| `parallel/test-buffer-constants.js` | Standalone script | linux | engine-difference | QuickJS uses lowercase invalid in the RangeError for a string exceeding the engine limit. |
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
| `parallel/test-crypto-provider-cache-snapshot.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-crypto-random-cache-snapshot.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-debugger-auto-resume.mjs` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-backtrace.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-break.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-breakpoint-exists.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-clear-breakpoints.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-exceptions.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-exec-scope.mjs` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-exec.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-extract-function-name.mjs` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-heap-profiler.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-help.mjs` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-inspect-help-forwarding.mjs` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-inspect-help.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-list.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-low-level.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-object-type-remote-object.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-pid.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-preserve-breaks.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-bound-never-hit.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-child-inspect-port-zero.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-cond-invalid.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-cond-max-hit.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-cond-shared.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-cond-throws.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-cond.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-explicit-column.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-expression-throws.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-failure-hang-during-evaluate.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-failure-process-exit.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-failure-resume.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-global-option-order.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-json-preview.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-json-special-values.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-json.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-late-resolution.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-launch.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-max-hit-invalid.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-max-hit-miss.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-max-hit-partial.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-max-hit-shared.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-max-hit-text.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-max-hit.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-miss.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-missing-expr.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-multi-location.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-narrow-suffix.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-no-column-indent.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-requires-separator.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-script-throws.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-target-syntax-error.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-text-special-values.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-text.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-timeout.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-probe-typescript.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-profile-command.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-profile.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-random-port-with-inspect-port.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-random-port.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-restart-message.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-run-after-quit-restart.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-sb-before-load.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-scripts.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-set-context-line-number.mjs` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-use-strict.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-watch-validation.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-watchers.mjs` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-debugger-websocket-secret-mismatch.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `parallel/test-domain-emit-error-handler-stack.js` | Standalone script | linux | upstream-assumption | The legacy domain probe inspects the private domain._stack inside an error handler. The active handler still occupies a stack entry. |
| `parallel/test-domain-thrown-error-handler-stack.js` | Standalone script | linux | upstream-assumption | The legacy domain probe inspects the private domain._stack inside an error handler. The active handler still occupies a stack entry. |
| `parallel/test-dummy-stdio.js` | Standalone script | linux | upstream-assumption | The probe needs a private Node internal module. nanojs rejects --expose-internals before the child can perform the check. |
| `parallel/test-err-name-deprecation.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0111 and DEP0119 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-experimental-shared-value-conveyor.js` | Standalone script | linux | engine-difference | The probe needs V8's experimental shared structs. nanojs rejects --harmony-struct before the child can perform the check. |
| `parallel/test-force-repl.js` | Standalone script | linux | upstream-assumption | The REPL identifies the actual executable and its version. |
| `parallel/test-fs-exists.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0187 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-fs-promises.js` | Standalone script | linux | engine-difference | The ENOENT access error and message agree. QuickJS names the asynchronous assertion frame Function.rejects where the test expects ok.rejects. |
| `parallel/test-fs-rmdir-recursive-sync-warns-not-found.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0147 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-fs-rmdir-recursive-sync-warns-on-file.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0147 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-fs-rmdir-recursive-warns-not-found.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0147 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-fs-rmdir-recursive-warns-on-file.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0147 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-fs-watch-recursive-assert-leaks.js` | Standalone script | linux | upstream-assumption | The probe calls Node's private process._getActiveHandles() hook, which nanojs does not expose. |
| `parallel/test-hash-seed.mjs` | Standalone script | linux | upstream-assumption | Concurrent V8 hash seed probes require internal/test/binding. The first rejected --expose-internals child determines the Promise.all index. |
| `parallel/test-heap-prof-basic.js` | Standalone script | linux | engine-difference | The probe needs V8 heap profiling. nanojs rejects --heap-prof before the child can perform the check. |
| `parallel/test-heap-prof-dir-absolute.js` | Standalone script | linux | engine-difference | The probe needs V8 heap profiling. nanojs rejects --heap-prof before the child can perform the check. |
| `parallel/test-heap-prof-dir-name.js` | Standalone script | linux | engine-difference | The probe needs V8 heap profiling. nanojs rejects --heap-prof before the child can perform the check. |
| `parallel/test-heap-prof-dir-relative.js` | Standalone script | linux | engine-difference | The probe needs V8 heap profiling. nanojs rejects --heap-prof before the child can perform the check. |
| `parallel/test-heap-prof-exec-argv.js` | Standalone script | linux | engine-difference | The probe needs V8 heap profiling. nanojs rejects --heap-prof before the child can perform the check. |
| `parallel/test-heap-prof-exit.js` | Standalone script | linux | engine-difference | The probe needs V8 heap profiling. nanojs rejects --heap-prof before the child can perform the check. |
| `parallel/test-heap-prof-interval.js` | Standalone script | linux | engine-difference | The probe needs V8 heap profiling. nanojs rejects --heap-prof-interval before the child can perform the check. |
| `parallel/test-heap-prof-invalid-args.js` | Standalone script | linux | engine-difference | The probe needs V8 heap profiling. nanojs rejects --heap-prof-name before the child can perform the check. |
| `parallel/test-heap-prof-loop-drained.js` | Standalone script | linux | engine-difference | The probe needs V8 heap profiling. nanojs rejects --heap-prof before the child can perform the check. |
| `parallel/test-heap-prof-name.js` | Standalone script | linux | engine-difference | The probe needs V8 heap profiling. nanojs rejects --heap-prof before the child can perform the check. |
| `parallel/test-heap-prof-sigint.js` | Standalone script | linux | engine-difference | The probe needs V8 heap profiling. nanojs rejects --heap-prof before the child can perform the check. |
| `parallel/test-http-server-async-dispose.js` | Standalone script | linux | upstream-assumption | The assertion reads _destroyed on Node's private _http_server connection-check timer. nanojs does not publish this timer through kConnectionsCheckingInterval. |
| `parallel/test-http-server-clear-timer.js` | Standalone script | linux | upstream-assumption | The assertion reads _destroyed on Node's private _http_server connection-check timer. nanojs does not publish this timer through kConnectionsCheckingInterval. |
| `parallel/test-http-server-close-destroy-timeout.js` | Standalone script | linux | upstream-assumption | The assertion reads _destroyed on Node's private _http_server connection-check timer. nanojs does not publish this timer through kConnectionsCheckingInterval. |
| `parallel/test-http2-client-priority-before-connect.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0194 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-http2-client-set-priority.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0194 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-http2-priority-cycle-.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0194 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-https-server-async-dispose.js` | Standalone script | linux | upstream-assumption | The assertion reads _destroyed on Node's private _http_server connection-check timer. nanojs does not publish this timer through kConnectionsCheckingInterval. |
| `parallel/test-https-server-close-destroy-timeout.js` | Standalone script | linux | upstream-assumption | The assertion reads _destroyed on Node's private _http_server connection-check timer. nanojs does not publish this timer through kConnectionsCheckingInterval. |
| `parallel/test-inspect-address-in-use.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect before the child can perform the check. |
| `parallel/test-inspect-publish-uid.js` | Standalone script | linux | engine-difference | The assertion expects a remote V8 inspector WebSocket address in the child process stderr stream. |
| `parallel/test-inspect-support-for-node_options.js` | Standalone script | linux | engine-difference | Both cluster workers reject the V8 inspector flag in NODE_OPTIONS. Their stderr lines can interleave. |
| `parallel/test-inspector-async-call-stack-abort.js` | Standalone script | linux | upstream-assumption | The child starts with --expose-internals to call internalBinding('inspector').registerAsyncHook. It exits at CLI validation before the abort probe. |
| `parallel/test-inspector-async-context-brk.js` | Standalone script | linux | engine-difference | The requested Debugger.setBreakpointByUrl command belongs to the V8 inspector protocol outside the local QuickJS session subset. |
| `parallel/test-inspector-async-hook-setup-at-inspect-brk.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-async-stack-traces-promise-then.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-async-stack-traces-set-interval.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-break-e.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-break-when-eval.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-close-terminate-connections.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-close-worker.js` | Standalone script | linux | engine-difference | The probe needs remote debugging through the V8 inspector. QuickJS reports this boundary explicitly. |
| `parallel/test-inspector-connect-main-thread.js` | Standalone script | linux | engine-difference | The probe needs cross-thread inspection through the V8 inspector. QuickJS reports this boundary explicitly. |
| `parallel/test-inspector-connect-to-main-thread.js` | Standalone script | linux | engine-difference | The probe needs cross-thread inspection through the V8 inspector. QuickJS reports this boundary explicitly. |
| `parallel/test-inspector-console.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-debug-brk-flag.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-debug-end.js` | Standalone script | linux | upstream-assumption | The probe calls Node's private process._debugEnd() hook, which nanojs does not expose. |
| `parallel/test-inspector-dom-storage.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect before the child can perform the check. |
| `parallel/test-inspector-esm.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-exception.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-exit-worker-in-wait-for-connection.js` | Standalone script | linux | engine-difference | The probe needs remote debugging through the V8 inspector. QuickJS reports this boundary explicitly. |
| `parallel/test-inspector-exit-worker-in-wait-for-connection2.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-has-idle.js` | Standalone script | linux | engine-difference | The requested Profiler.stop command belongs to the V8 inspector protocol outside the local QuickJS session subset. |
| `parallel/test-inspector-heap-allocation-tracker.js` | Standalone script | linux | engine-difference | The probe uses V8 HeapProfiler.startTrackingHeapObjects. The local QuickJS inspector lacks the allocation tracking command. |
| `parallel/test-inspector-host-warning.js` | Standalone script | linux | engine-difference | The probe needs remote debugging through the V8 inspector. QuickJS reports this boundary explicitly. |
| `parallel/test-inspector-inspect-brk-node.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk-node before the child can perform the check. |
| `parallel/test-inspector-multisession-js.js` | Standalone script | linux | engine-difference | The requested Debugger.setBreakpointByUrl command belongs to the V8 inspector protocol outside the local QuickJS session subset. |
| `parallel/test-inspector-multisession-ws.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-not-blocked-on-idle.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect before the child can perform the check. |
| `parallel/test-inspector-open-port-integer-overflow.js` | Standalone script | linux | engine-difference | The probe needs remote debugging through the V8 inspector. QuickJS reports this boundary explicitly. |
| `parallel/test-inspector-open.js` | Standalone script | linux | engine-difference | The probe needs remote debugging through the V8 inspector. QuickJS reports this boundary explicitly. |
| `parallel/test-inspector-port-zero.js` | Standalone script | linux | engine-difference | The V8 remote inspector port probe exits with an unsupported CLI option before opening its ephemeral port. |
| `parallel/test-inspector-promises.js` | Standalone script | linux | engine-difference | The requested Profiler.enable command belongs to the V8 inspector protocol outside the local QuickJS session subset. |
| `parallel/test-inspector-reported-host.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-resource-name-to-url.js` | Standalone script | linux | engine-difference | The requested Debugger.enable command belongs to the V8 inspector protocol outside the local QuickJS session subset. |
| `parallel/test-inspector-scriptparsed-context.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-stop-profile-after-done.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-stress-http.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-tracing-domain.js` | Standalone script | linux | engine-difference | The requested NodeTracing.getCategories command belongs to the V8 inspector protocol outside the local QuickJS session subset. |
| `parallel/test-inspector-wait-for-connection.js` | Standalone script | linux | engine-difference | The probe needs remote debugging through the V8 inspector. QuickJS reports this boundary explicitly. |
| `parallel/test-inspector-wait.mjs` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-wait before the child can perform the check. |
| `parallel/test-inspector-waiting-for-disconnect.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector-worker-target.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-inspector.js` | Standalone script | linux | engine-difference | The probe needs the remote V8 inspector. nanojs rejects --inspect-brk before the child can perform the check. |
| `parallel/test-max-old-space-size-percentage.js` | Standalone script | linux | engine-difference | The child requests a percentage-based limit on V8 old space. QuickJS has no generational old space. |
| `parallel/test-module-loading-deprecated.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0128 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-module-parent-deprecation.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0144 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-module-parent-setter-deprecation.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0144 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-module-version.js` | Standalone script | linux | honest-metadata | nanojs exposes Node-API independently of the Node/V8 C++ module ABI. Line 6 checks ownership of node_module_version. |
| `parallel/test-node-output-console.mjs` | 5. console/stack_overflow.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-errors.mjs` | 6. errors/core_line_numbers.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-errors.mjs` | 9. errors/error_aggregateTwoErrors.js | linux | upstream-assumption | The aggregateTwoErrors fixture needs Node's private error helpers. Its child rejects --expose-internals. |
| `parallel/test-node-output-errors.mjs` | 10. errors/error_exit.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-errors.mjs` | 11. errors/error_with_nul.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-errors.mjs` | 13. errors/events_unhandled_error_nexttick.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-errors.mjs` | 16. errors/if-error-has-good-stack.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-errors.mjs` | 17. errors/throw_custom_error.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-errors.mjs` | 18. errors/throw_error_with_getter_throw.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-errors.mjs` | 19. errors/throw_in_eval_anonymous.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-errors.mjs` | 20. errors/throw_in_eval_named.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-errors.mjs` | 21. errors/throw_in_line_with_tabs.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-errors.mjs` | 22. errors/throw_non_error.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-errors.mjs` | 23. errors/throw_null.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-errors.mjs` | 24. errors/throw_undefined.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-errors.mjs` | 25. errors/timeout_throw.js | linux | engine-difference | QuickJS identifies the timer callback by location and the fatal footer identifies nanojs. |
| `parallel/test-node-output-errors.mjs` | 26. errors/undefined_reference_in_new_context.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-errors.mjs` | 27. errors/promise_always_throw_unhandled.js | linux | engine-difference | QuickJS identifies the Promise constructor as native and the fatal footer identifies nanojs. |
| `parallel/test-node-output-errors.mjs` | 29. errors/unhandled_promise_trace_warnings.js | linux | engine-difference | QuickJS identifies the native Promise handlers and anonymous immediate callback differently from V8 in the rejection warning. |
| `parallel/test-node-output-errors.mjs` | 30. errors/force_colors.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-sourcemaps.mjs` | 7. source-map/output/source_map_enclosing_function.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-sourcemaps.mjs` | 8. source-map/output/source_map_eval.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-sourcemaps.mjs` | 9. source-map/output/source_map_no_source_file.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-sourcemaps.mjs` | 11. source-map/output/source_map_reference_error_tabs.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-sourcemaps.mjs` | 13. source-map/output/source_map_throw_async_stack_trace.mjs | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-sourcemaps.mjs` | 16. source-map/output/source_map_throw_construct.mjs | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-sourcemaps.mjs` | 17. source-map/output/source_map_throw_first_tick.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-sourcemaps.mjs` | 18. source-map/output/source_map_throw_icu.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-sourcemaps.mjs` | 19. source-map/output/source_map_throw_set_immediate.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-vm.mjs` | 2. vm/vm_display_runtime_error.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-vm.mjs` | 3. vm/vm_display_syntax_error.js | linux | engine-difference | QuickJS describes the invalid variable declaration as a missing name. The exception footer identifies nanojs. |
| `parallel/test-node-output-vm.mjs` | 4. vm/vm_dont_display_runtime_error.js | linux | honest-metadata | The fixture expects Node.js branding in the fatal exception footer. nanojs prints its own name and version. |
| `parallel/test-node-output-vm.mjs` | 5. vm/vm_dont_display_syntax_error.js | linux | engine-difference | QuickJS describes the invalid variable declaration as a missing name. The exception footer identifies nanojs. |
| `parallel/test-performance-gc.js` | Standalone script | linux | engine-difference | The observer requires performance entries for V8 GC phases after a forced collection. QuickJS does not emit those events. |
| `parallel/test-performance-nodetiming-uvmetricsinfo.js` | Standalone script | linux | engine-difference | The probe needs Node's V8 startup snapshot toggle. nanojs rejects --no-node-snapshot before the child can perform the check. |
| `parallel/test-permission-allow-inspector.js` | Standalone script | linux | engine-difference | The permission probe requests the V8 Debugger.enable command on a QuickJS inspector session. |
| `parallel/test-process-binding-internalbinding-allowlist.js` | Standalone script | linux | upstream-assumption | The private process.binding allowlist requires Node's cares_wrap binding. nanojs resolves DNS without that binding. |
| `parallel/test-process-binding-util.js` | Standalone script | linux | upstream-assumption | Node's private util binding is outside the public util module surface. |
| `parallel/test-process-env-allowed-flags.js` | Standalone script | linux | upstream-assumption | The environment flag list expects the V8 perf profiler switch in NODE_OPTIONS. |
| `parallel/test-process-env-deprecation.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0104 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-process-exception-capture-should-abort-on-uncaught-setflagsfromstring.js` | Standalone script | linux | engine-difference | The script calls v8.setFlagsFromString to configure V8 at runtime. QuickJS cannot apply these engine flags. |
| `parallel/test-process-getactivehandles.js` | Standalone script | linux | upstream-assumption | The probe calls Node's private process._getActiveHandles() hook, which nanojs does not expose. |
| `parallel/test-process-getactiverequests.js` | Standalone script | linux | upstream-assumption | The probe calls Node's private process._getActiveRequests() hook, which nanojs does not expose. |
| `parallel/test-process-warnings.mjs` | 4. should silence all deprecation warnings | linux | upstream-assumption | The warning probe depends on Node's legacy deprecation suppression flag. The child rejects --no-deprecation. |
| `parallel/test-repl-preview.js` | Standalone script | linux | engine-difference | The REPL reports the same invalid regular expression. QuickJS diagnoses the unexpected line terminator. |
| `parallel/test-runner-coverage-source-map.js` | 1. should work with source maps | linux | engine-difference | Node's source map coverage probe requires V8 block coverage. The child rejects --experimental-test-coverage. |
| `parallel/test-runner-coverage-source-map.js` | 2. should only work with --enable-source-maps | linux | engine-difference | Node's source map coverage probe requires V8 block coverage. The child rejects --experimental-test-coverage. |
| `parallel/test-runner-coverage-source-map.js` | 3. should ignore erased TypeScript import type lines | linux | engine-difference | Node's source map coverage probe requires V8 block coverage. The child rejects --experimental-test-coverage. |
| `parallel/test-runner-coverage-source-map.js` | 4. properly accounts for line endings in source maps | linux | engine-difference | Node's source map coverage probe requires V8 block coverage. The child rejects --experimental-test-coverage. |
| `parallel/test-runner-coverage-source-map.js` | 5. should throw when a source map is missing a source file | linux | engine-difference | Node's source map coverage probe requires V8 block coverage. The child rejects --experimental-test-coverage. |
| `parallel/test-runner-coverage-source-map.js` | 6. should throw when a source map is not valid JSON | linux | engine-difference | Node's source map coverage probe requires V8 block coverage. The child rejects --experimental-test-coverage. |
| `parallel/test-runner-coverage-source-map.js` | 7. should throw when a source map does not exist | linux | engine-difference | Node's source map coverage probe requires V8 block coverage. The child rejects --experimental-test-coverage. |
| `parallel/test-runner-mocking.js` | 22. mocks a constructor | linux | engine-difference | The mocked constructor rejects access to the absent private field with QuickJS's private field TypeError. |
| `parallel/test-set-process-debug-port.js` | Standalone script | linux | engine-difference | QuickJS uses different TypeError wording for the Symbol to number conversion in the debugPort setter. |
| `parallel/test-snapshot-api.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-argv1.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-basic.js` | Standalone script | linux | engine-difference | The probe needs V8 startup snapshot generation. nanojs rejects --build-snapshot before the child can perform the check. |
| `parallel/test-snapshot-child-process-sync.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-cjs-main.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-config.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-console.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-coverage.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-cwd.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-dns-lookup-localhost-promise.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-dns-lookup-localhost.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-dns-resolve-localhost-promise.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-dns-resolve-localhost.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-error.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-eval.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-gzip.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-incompatible.js` | Standalone script | linux | engine-difference | The probe needs V8's Harmony flag. nanojs rejects --harmony before the child can perform the check. |
| `parallel/test-snapshot-namespaced-builtin.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-net.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-perf-hooks-gc-observer.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-reproducible.js` | Standalone script | linux | engine-difference | The probe needs V8's deterministic snapshot seed. nanojs rejects --random_seed before the child can perform the check. |
| `parallel/test-snapshot-stack-trace-limit-mutation.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-stack-trace-limit.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-typescript.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-umd.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-warning.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-snapshot-weak-reference.js` | Standalone script | linux | upstream-assumption | The probe needs a private Node internal module. nanojs rejects --expose-internals before the child can perform the check. |
| `parallel/test-snapshot-worker.js` | Standalone script | linux | engine-difference | The probe needs a V8 startup snapshot blob. nanojs rejects --snapshot-blob before the child can perform the check. |
| `parallel/test-stack-size-limit.js` | Standalone script | linux | engine-difference | The script expects --stack-size=2000 to tune the V8 stack and reach a stack overflow. The option is rejected at launch. |
| `parallel/test-startup-empty-regexp-statics.js` | Standalone script | linux | upstream-assumption | The probe needs a private Node internal module. nanojs rejects --expose-internals before the child can perform the check. |
| `parallel/test-tick-processor-arguments.js` | Standalone script | linux | engine-difference | The probe needs the V8 tick profiler. nanojs rejects --prof before the child can perform the check. |
| `parallel/test-tls-ip-servername-deprecation.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0123 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-trace-events-all.js` | Standalone script | linux | engine-difference | The assertion looks for the trace file produced by Node's trace event recorder. QuickJS does not generate that trace stream. |
| `parallel/test-trace-events-api-worker-disabled.js` | Standalone script | linux | upstream-assumption | Node ships trace_events and rejects its use in workers. nanojs omits the V8 trace module on every thread. |
| `parallel/test-trace-events-async-hooks.js` | Standalone script | linux | engine-difference | The assertion looks for the trace file produced by Node's trace event recorder. QuickJS does not generate that trace stream. |
| `parallel/test-trace-events-binding.js` | Standalone script | linux | engine-difference | The assertion looks for the trace file produced by Node's trace event recorder. QuickJS does not generate that trace stream. |
| `parallel/test-trace-events-bootstrap.js` | Standalone script | linux | engine-difference | The probe needs Node's trace event recorder. nanojs rejects --trace-event-categories before the child can perform the check. |
| `parallel/test-trace-events-console.js` | Standalone script | linux | engine-difference | The probe needs Node's trace event recorder. nanojs rejects --trace-event-categories before the child can perform the check. |
| `parallel/test-trace-events-environment.js` | Standalone script | linux | engine-difference | The probe needs Node's trace event recorder. nanojs rejects --trace-event-categories before the child can perform the check. |
| `parallel/test-trace-events-file-pattern.js` | Standalone script | linux | engine-difference | The assertion looks for the trace file produced by Node's trace event recorder. QuickJS does not generate that trace stream. |
| `parallel/test-trace-events-fs-async.js` | Standalone script | linux | engine-difference | The child requires Node's trace event recorder to log filesystem activity. It rejects --trace-events-enabled at launch. |
| `parallel/test-trace-events-fs-sync.js` | Standalone script | linux | engine-difference | The child requires Node's trace event recorder to log filesystem activity. It rejects --trace-events-enabled at launch. |
| `parallel/test-trace-events-http.js` | Standalone script | linux | engine-difference | The assertion looks for the trace file produced by Node's trace event recorder. QuickJS does not generate that trace stream. |
| `parallel/test-trace-events-metadata.js` | Standalone script | linux | engine-difference | The assertion looks for the trace file produced by Node's trace event recorder. QuickJS does not generate that trace stream. |
| `parallel/test-trace-events-net-abstract-socket.js` | Standalone script | linux | engine-difference | The assertion looks for the trace file produced by Node's trace event recorder. QuickJS does not generate that trace stream. |
| `parallel/test-trace-events-net.js` | Standalone script | linux | engine-difference | The assertion looks for the trace file produced by Node's trace event recorder. QuickJS does not generate that trace stream. |
| `parallel/test-trace-events-none.js` | Standalone script | linux | engine-difference | The assertion looks for the trace file produced by Node's trace event recorder. QuickJS does not generate that trace stream. |
| `parallel/test-trace-events-process-exit.js` | Standalone script | linux | engine-difference | The assertion looks for the trace file produced by Node's trace event recorder. QuickJS does not generate that trace stream. |
| `parallel/test-trace-events-promises.js` | Standalone script | linux | engine-difference | The probe needs Node's trace event recorder. nanojs rejects --trace-event-categories before the child can perform the check. |
| `parallel/test-trace-events-threadpool.js` | Standalone script | linux | engine-difference | The assertion looks for the trace file produced by Node's trace event recorder. QuickJS does not generate that trace stream. |
| `parallel/test-trace-events-v8.js` | Standalone script | linux | engine-difference | The assertion looks for the trace file produced by Node's trace event recorder. QuickJS does not generate that trace stream. |
| `parallel/test-trace-events-vm.js` | Standalone script | linux | engine-difference | The probe needs Node's trace event recorder. nanojs rejects --trace-event-categories before the child can perform the check. |
| `parallel/test-trace-events-worker-metadata-with-name.js` | Standalone script | linux | engine-difference | The assertion looks for the trace file produced by Node's trace event recorder. QuickJS does not generate that trace stream. |
| `parallel/test-trace-events-worker-metadata.js` | Standalone script | linux | engine-difference | The assertion looks for the trace file produced by Node's trace event recorder. QuickJS does not generate that trace stream. |
| `parallel/test-tracing-no-crash.js` | Standalone script | linux | engine-difference | The probe needs Node's trace event recorder. nanojs rejects --trace-event-categories before the child can perform the check. |
| `parallel/test-url-parse-deprecation.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0169 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-util-format.js` | Standalone script | linux | engine-difference | After an object's prototype is removed, QuickJS does not retain the original constructor name for inspection. |
| `parallel/test-v8-collect-gc-profile-exit-before-stop.js` | Standalone script | linux | engine-difference | The test requests V8 GC event profiling. QuickJS does not supply V8's collection event stream. |
| `parallel/test-v8-collect-gc-profile-in-worker.js` | Standalone script | linux | engine-difference | The test requests V8 GC event profiling. QuickJS does not supply V8's collection event stream. |
| `parallel/test-v8-collect-gc-profile-using.js` | Standalone script | linux | engine-difference | The test requests V8 GC event profiling. QuickJS does not supply V8's collection event stream. |
| `parallel/test-v8-collect-gc-profile.js` | Standalone script | linux | engine-difference | The test requests V8 GC event profiling. QuickJS does not supply V8's collection event stream. |
| `parallel/test-v8-coverage.js` | Standalone script | linux | engine-difference | Collecting V8 coverage requires the V8 inspector. nanojs emits an explicit diagnostic instead of producing coverage. |
| `parallel/test-v8-cpu-profile.js` | Standalone script | linux | engine-difference | QuickJS cannot produce V8 CPU profiles through v8.startCpuProfile. |
| `parallel/test-v8-flags.js` | Standalone script | linux | engine-difference | The script calls v8.setFlagsFromString to configure V8 at runtime. QuickJS cannot apply these engine flags. |
| `parallel/test-v8-stats.js` | Standalone script | linux | honest-metadata | Heap space names describe QuickJS allocations. The assertion expects V8's generational heap spaces. |
| `parallel/test-v8-stop-coverage.js` | Standalone script | linux | engine-difference | The fixture tries to stop V8 block coverage collection on QuickJS. |
| `parallel/test-v8-take-coverage.js` | Standalone script | linux | engine-difference | The fixture requests block coverage from the V8 inspector. QuickJS reports that collection is unavailable. |
| `parallel/test-v8-version-tag.js` | Standalone script | linux | engine-difference | The script calls v8.setFlagsFromString to configure V8 at runtime. QuickJS cannot apply these engine flags. |
| `parallel/test-vm-basic.js` | Standalone script | linux | engine-difference | QuickJS exposes the VM error frames without a duplicate error heading. The exception message and source location agree. |
| `parallel/test-vm-global-non-writable-properties.js` | Standalone script | linux | engine-difference | The VM global proxy rejects a read-only assignment with a proxy trap TypeError. |
| `parallel/test-vm-global-property-interceptors.js` | Standalone script | linux | engine-difference | QuickJS rejects redefinition of nonconfigurable f with a generic TypeError. |
| `parallel/test-vm-global-setter.js` | Standalone script | linux | engine-difference | The VM proxy rejects a nonwritable property update with a trap-specific TypeError. |
| `parallel/test-vm-strict-assign.js` | Standalone script | linux | engine-difference | The VM global proxy rejects a read-only assignment with a proxy trap TypeError. |
| `parallel/test-warn-multipleResolves.mjs` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0160 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `parallel/test-warn-stream-wrap.js` | Standalone script | linux | upstream-assumption | The deprecation test imports Node's legacy _stream_wrap implementation to trigger its warning. |
| `parallel/test-worker-cpu-profile.js` | Standalone script | linux | engine-difference | Worker.startCpuProfile requests a V8 sampling profile that QuickJS cannot produce. |
| `parallel/test-worker-debug.js` | Standalone script | linux | engine-difference | The requested NodeWorker.enable command belongs to the V8 inspector protocol outside the local QuickJS session subset. |
| `parallel/test-worker-eval-typescript.js` | 4. Worker eval module typescript with --input-type=module | linux | engine-difference | QuickJS reports a missing variable initializer in the worker module without V8's const-specific phrasing. |
| `parallel/test-worker-heap-profile.js` | Standalone script | linux | engine-difference | Worker.startHeapProfile requests a V8 sampling profile that QuickJS cannot produce. |
| `parallel/test-worker-heap-statistics.js` | Standalone script | linux | engine-difference | The probe needs cross-thread inspection through the V8 inspector. QuickJS reports this boundary explicitly. |
| `parallel/test-worker-message-type-unknown.js` | Standalone script | linux | upstream-assumption | The probe needs a private Node internal module. nanojs rejects --expose-internals before the child can perform the check. |
| `parallel/test-worker-name.js` | Standalone script | linux | engine-difference | The probe needs cross-thread inspection through the V8 inspector. QuickJS reports this boundary explicitly. |
| `parallel/test-worker-resource-limits.js` | Standalone script | linux | engine-difference | The worker requests a young-generation heap limit. QuickJS has no V8 young generation. |
| `parallel/test-worker-stack-overflow-stack-size.js` | Standalone script | linux | engine-difference | The script calls v8.setFlagsFromString to configure V8 at runtime. QuickJS cannot apply these engine flags. |
| `parallel/test-zlib.js` | Standalone script | linux | upstream-assumption | The unmatched callbacks check Node's legacy DEP0184 deprecation warning policy. Each missed callback originates in common.expectWarning. |
| `sequential/test-buffer-creation-regression.js` | Standalone script | linux | engine-difference | QuickJS bounds ArrayBuffer lengths at INT32_MAX. The 4 GiB plus 1000 byte allocation fails before Buffer.from runs. The upstream skip accepts only two V8 RangeError messages. |
| `sequential/test-cpu-prof-default.js` | Standalone script | linux | engine-difference | The probe needs V8 CPU profiling. nanojs rejects --cpu-prof before the child can perform the check. |
| `sequential/test-cpu-prof-dir-absolute.js` | Standalone script | linux | engine-difference | The probe needs V8 CPU profiling. nanojs rejects --cpu-prof before the child can perform the check. |
| `sequential/test-cpu-prof-dir-and-name.js` | Standalone script | linux | engine-difference | The probe needs V8 CPU profiling. nanojs rejects --cpu-prof before the child can perform the check. |
| `sequential/test-cpu-prof-dir-relative.js` | Standalone script | linux | engine-difference | The probe needs V8 CPU profiling. nanojs rejects --cpu-prof before the child can perform the check. |
| `sequential/test-cpu-prof-dir-worker.js` | Standalone script | linux | engine-difference | The probe needs V8 CPU profiling. nanojs rejects --cpu-prof-interval before the child can perform the check. |
| `sequential/test-cpu-prof-drained.js` | Standalone script | linux | engine-difference | The probe needs V8 CPU profiling. nanojs rejects --cpu-prof before the child can perform the check. |
| `sequential/test-cpu-prof-exit.js` | Standalone script | linux | engine-difference | The probe needs V8 CPU profiling. nanojs rejects --cpu-prof before the child can perform the check. |
| `sequential/test-cpu-prof-invalid-options.js` | Standalone script | linux | engine-difference | The probe needs V8 CPU profiling. nanojs rejects --cpu-prof-name before the child can perform the check. |
| `sequential/test-cpu-prof-kill.js` | Standalone script | linux | engine-difference | The probe needs V8 CPU profiling. nanojs rejects --cpu-prof before the child can perform the check. |
| `sequential/test-cpu-prof-name.js` | Standalone script | linux | engine-difference | The probe needs V8 CPU profiling. nanojs rejects --cpu-prof before the child can perform the check. |
| `sequential/test-cpu-prof-worker-argv.js` | Standalone script | linux | engine-difference | The probe needs V8 CPU profiling. nanojs rejects --cpu-prof before the child can perform the check. |
| `sequential/test-debug-prompt.js` | Standalone script | linux | upstream-assumption | The probe waits for Node's interactive V8 debugger prompt. The inspect command exits before providing a prompt. |
| `sequential/test-debugger-pid.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `sequential/test-debugger-quit-after-exit.js` | Standalone script | linux | upstream-assumption | The upstream debugger launches Node's inspect subcommand. nanojs resolves inspect as an entry path because it has no V8 debugger CLI. |
| `sequential/test-deprecation-flags.js` | Standalone script | linux | upstream-assumption | The probe needs Node's legacy deprecation suppression mode. nanojs rejects --no-deprecation before the child can perform the check. |
| `sequential/test-diagnostic-dir-cpu-prof.js` | Standalone script | linux | engine-difference | The probe needs V8 CPU profiling. nanojs rejects --cpu-prof before the child can perform the check. |
| `sequential/test-diagnostic-dir-heap-prof.js` | Standalone script | linux | engine-difference | The probe needs V8 heap profiling. nanojs rejects --heap-prof before the child can perform the check. |
| `sequential/test-inspector-open-dispose.mjs` | Standalone script | linux | engine-difference | The probe needs remote debugging through the V8 inspector. QuickJS reports this boundary explicitly. |
| `sequential/test-runner-run-inspect.mjs` | Standalone script | linux | upstream-assumption | The runner launches its inspector fixture with --expose-internals. CLI validation stops the child before it can announce a debug port. |
| `sequential/test-watch-mode-restart-esm-loading-error.mjs` | Standalone script | linux | engine-difference | The watched module fails to parse at the unterminated string. QuickJS reports the end of the string directly. |
| `sequential/test-worker-prof.js` | Standalone script | linux | engine-difference | The probe needs the V8 tick profiler. nanojs rejects --prof before the child can perform the check. |
<!-- node-suite:end -->

## Contributing

Issues, examples, documentation edits, and pull requests are welcome. When reporting a compatibility bug, [open an issue](https://github.com/Jel1ySpot/nanojs/issues/new) with a minimal reproduction, your OS, the nanojs version, and expected vs. actual output.

See the [development guide](docs/content/en/docs/development.mdx) to get started. Run `./scripts/format.sh --check` and `cargo test` for runtime changes, or `npm ci && npm run dev` inside `docs/` for website edits.

## License

[MIT](LICENSE) © nanojs contributors
