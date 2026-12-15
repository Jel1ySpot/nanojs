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
- **[WebAssembly](https://jel1yspot.github.io/nanojs/reference/wasm/).** Run wasm32 and memory64 modules with wasmi. The default build includes background compilation, streaming compilation, and `node:wasi`. Add `--features wasm-simd` to enable SIMD.
- **Modular Cargo features.** Strip the binary down to only the subsystems you use (`async-io`, `std-api`, `winter-tc`, `node`, `wasm`), with no Tokio or libuv.

## Quick start

Install the runtime and the package manager separately with [the native build prerequisites](https://jel1yspot.github.io/nanojs/docs/development/#build-without-nix). The default runtime also requires ICU4C 75+.

```sh
cargo install nanojs --locked
cargo install njx --locked
```

To build from a checkout on Linux or macOS, use the pinned [Nix devShell](https://jel1yspot.github.io/nanojs/docs/development/#build-and-run), or follow the [manual build guide](https://jel1yspot.github.io/nanojs/docs/development/#build-without-nix) for the Rust and native build prerequisites.

```sh
git clone https://github.com/Jel1ySpot/nanojs.git
cd nanojs
nix develop path:./nix
cargo build --release --locked
export PATH="$PWD/target/release:$PATH"
```

Run `cargo build --release --locked --features full` to embed [ICU4X data](https://jel1yspot.github.io/nanojs/reference/intl/) as in the prebuilt releases.

Run `cargo build -p nanojs --release --no-default-features --features minimal` for async I/O and the `njs` system APIs. Replace `minimal` with `no-node` to add Web APIs and `Intl`. See [Runtime](https://jel1yspot.github.io/nanojs/docs/runtime/#cargo-features).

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

For `.js` entries, nanojs detects CommonJS syntax such as `require()`, `module.exports` assignments and top-level `return`. Static ES module syntax takes precedence. Use `.mjs` or `--format esm` for ES modules and `.cjs` or `--format cjs` for CommonJS. `nanojs run service.mjs` and `nanojs service.mjs` are equivalent.

Run `nanojs` in a terminal for an interactive prompt. Each line runs in a fresh context. Pipe JavaScript into `nanojs -`, evaluate a script with `nanojs -e 'console.log(42)'`, or print an expression with `nanojs -p '6 * 7'`. See the [CLI guide](docs/content/en/docs/runtime.mdx).

With the `node` feature, run `nanojs --test` to discover tests or pass files and directories explicitly. See the [`node:test` guide](docs/content/en/docs/test.mdx).

### Bundling dependencies

The workspace also builds [njx (nanojs box)](docs/content/en/docs/njx.mdx), a package manager, toolchain manager, and application builder with workspace support and offline [Sigstore provenance verification](docs/content/en/docs/njx.mdx#slsa-provenance). For TypeScript and JSX, `njx run app.ts` streams transformed code to nanojs and keeps generated files in the cache. Run `njx sync` to compile locked dependencies into `deps/locked`, then execute `nanojs app.mjs` or package a standalone binary with `njx build app.mjs -o app`.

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

Run only trusted entries and dependency archives. nanojs checks the NJC version, engine fingerprint, payload checksum and signature record structure. The runtime does not authenticate signatures. When deploying binaries to another host, ship any external asset files alongside the executable. Binaries built with the default features need compatible ICU4C shared libraries on the target host. Builds with `icu4x` or `full` carry their own internationalization data. See the [project workflow guide](https://jel1yspot.github.io/nanojs/docs/workflow/#deploying-as-a-service) for a systemd service unit.

<!-- node-suite:start -->
## Node.js test results

Linux x64 · nanojs release with default features · 4,776 files from
[Node.js v24.22.3](https://github.com/nodejs/node/tree/v24.22.3/test)
in `parallel`, `sequential`, `wasi`, and `wasm-allocation`. Each file counts once. The pass rate is
passed ÷ (passed + failed). A dash means no files contributed to the rate.

| Module | Passed | Failed | Ignored | Skipped | Pass rate |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Total** | 676 | 2137 | 663 | 1300 | 24.0% |
| `assert` | 4 | 11 | 3 | 1 | 26.7% |
| `async_hooks` | 11 | 30 | 13 | 2 | 26.8% |
| `buffer` | 12 | 35 | 23 | 0 | 25.5% |
| `child_process` | 12 | 90 | 16 | 2 | 11.8% |
| `cluster` | 0 | 85 | 2 | 1 | 0.0% |
| `console` | 7 | 13 | 2 | 0 | 35.0% |
| `constants` | 0 | 0 | 1 | 0 | — |
| `crypto` | 0 | 0 | 38 | 180 | — |
| `dgram` | 23 | 47 | 14 | 0 | 32.9% |
| `diagnostics_channel` | 19 | 16 | 5 | 20 | 54.3% |
| `dns` | 5 | 15 | 12 | 0 | 25.0% |
| `domain` | 0 | 46 | 3 | 1 | 0.0% |
| `events` | 15 | 24 | 8 | 0 | 38.5% |
| `fs` | 120 | 216 | 49 | 9 | 35.7% |
| `http` | 65 | 317 | 25 | 6 | 17.0% |
| `http2` | 0 | 0 | 40 | 255 | — |
| `https` | 0 | 0 | 2 | 69 | — |
| `inspector` | 0 | 2 | 18 | 140 | 0.0% |
| `module` | 14 | 49 | 12 | 11 | 22.2% |
| `net` | 60 | 100 | 11 | 2 | 37.5% |
| `os` | 0 | 6 | 2 | 0 | 0.0% |
| `other` | 47 | 229 | 151 | 58 | 17.0% |
| `path` | 10 | 6 | 0 | 1 | 62.5% |
| `perf_hooks` | 5 | 26 | 8 | 0 | 16.1% |
| `process` | 31 | 103 | 28 | 21 | 23.1% |
| `querystring` | 4 | 0 | 0 | 0 | 100.0% |
| `quic` | 0 | 3 | 5 | 246 | 0.0% |
| `readline` | 6 | 9 | 7 | 0 | 40.0% |
| `repl` | 1 | 84 | 16 | 3 | 1.2% |
| `sqlite` | 0 | 1 | 5 | 14 | 0.0% |
| `stream` | 72 | 124 | 16 | 1 | 36.7% |
| `stream/iter` | 0 | 43 | 0 | 0 | 0.0% |
| `stream/web` | 7 | 20 | 16 | 0 | 25.9% |
| `string_decoder` | 2 | 1 | 0 | 0 | 66.7% |
| `test` | 12 | 57 | 9 | 5 | 17.4% |
| `timers` | 27 | 15 | 19 | 0 | 64.3% |
| `tls` | 0 | 1 | 16 | 225 | 0.0% |
| `trace_events` | 0 | 20 | 5 | 4 | 0.0% |
| `tty` | 1 | 1 | 1 | 0 | 50.0% |
| `url` | 8 | 24 | 6 | 6 | 25.0% |
| `util` | 1 | 24 | 17 | 5 | 4.0% |
| `v8` | 5 | 6 | 8 | 4 | 45.5% |
| `vm` | 22 | 74 | 4 | 0 | 22.9% |
| `wasi` | 5 | 21 | 0 | 0 | 19.2% |
| `wasm` | 3 | 4 | 0 | 0 | 42.9% |
| `worker_threads` | 19 | 101 | 20 | 7 | 15.8% |
| `zlib` | 21 | 38 | 7 | 1 | 35.6% |

Ignored files by first matching reason — V8 memory flag (81), deprecation (62), error wording (78), node-gyp (3), private API (439).
Skipped files reported a skip from the upstream harness. The WASI suite and
Wasm filenames have dedicated groups. Other groups follow filename prefixes.

[Method and local commands](https://jel1yspot.github.io/nanojs/docs/development/#nodejs-test-suite) ·
[Per-file results in Actions](https://github.com/Jel1ySpot/nanojs/actions/workflows/node-suite.yml)
<!-- node-suite:end -->

## Contributing

Issues, examples, documentation edits, and pull requests are welcome. When reporting a compatibility bug, [open an issue](https://github.com/Jel1ySpot/nanojs/issues/new) with a minimal reproduction, your OS, the nanojs version, and expected vs. actual output.

See the [development guide](docs/content/en/docs/development.mdx) to get started. Run `./scripts/format.sh --check` and `cargo test` for runtime changes, or `npm ci && npm run dev` inside `docs/` for website edits.

## License

[MIT](LICENSE) © nanojs contributors
