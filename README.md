<p align="center">
  <a href="https://jel1yspot.github.io/nanojs/">
    <img src="docs/public/nano.svg" width="196" alt="The nanojs terminal mascot waving">
  </a>
</p>

<h1 align="center">nanojs</h1>

<p align="center">
  <strong>Tiny runtime. Always on.</strong><br>
  A lightweight JavaScript runtime for background services, built with Rust and QuickJS.
</p>

<p align="center">
  <a href="https://jel1yspot.github.io/nanojs/docs/">Get started</a> ·
  <a href="https://jel1yspot.github.io/nanojs/api/">API reference</a> ·
  <a href="https://jel1yspot.github.io/nanojs/examples/">Examples</a> ·
  <a href="https://jel1yspot.github.io/nanojs/benchmarks/">Benchmarks</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="LICENSE">MIT license</a>
</p>

## Why nanojs?

A bot waiting for a command, a monitor polling a service, and an agent watching
a task file all spend much of their time idle. When you run several of them on
one small server, the memory each process keeps resident adds up.

nanojs lets you write those services in JavaScript and deploy them without
installing Node.js or npm on the host.

- **Bring a script or a bundle.** Run ES modules and CommonJS directly, or bundle dependencies ahead of time with esbuild.
- **Use familiar APIs.** Serve a [local dashboard](https://jel1yspot.github.io/nanojs/examples/#status-panel) with `node:http`, make requests with `fetch`, or persist state with [SQLite](https://jel1yspot.github.io/nanojs/api/sqlite/).
- **Choose what ships.** Enable just the [Cargo features](https://jel1yspot.github.io/nanojs/docs/runtime/) your service needs. Rust handles asynchronous I/O through `async-io`, and QuickJS runs your JavaScript.

## Quick start

Build from source on Linux or macOS with [Nix flakes](https://jel1yspot.github.io/nanojs/docs/development/#build-and-run) enabled.
If you already have Rust and the native dependencies, [skip the Nix shell](https://jel1yspot.github.io/nanojs/docs/development/#build-without-nix).

```sh
git clone https://github.com/Jel1ySpot/nanojs.git
cd nanojs
nix develop path:./nix
cargo build --release --locked
export PATH="$PWD/target/release:$PATH"
```

Save this as `health.mjs` to give a local monitor an endpoint it can poll.

```js
import { createServer } from "node:http";

const started = Date.now();

createServer((req, res) => {
  const uptime = Math.floor((Date.now() - started) / 1000);
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ status: "ok", uptime }));
}).listen(8080, "127.0.0.1");
```

Start the service with `nanojs health.mjs`. In another terminal, try it twice
a few seconds apart. The uptime should increase.

```console
$ curl http://127.0.0.1:8080/
{"status":"ok","uptime":3}
```

Press **Ctrl+C** to stop the service. Next, try a [file-watching agent](https://jel1yspot.github.io/nanojs/examples/#local-agent)
or a [command bot](https://jel1yspot.github.io/nanojs/examples/#command-bot).

## Memory usage

Median resident memory (RSS) three seconds after launch, across five fresh
processes per workload on one Linux x86_64 host.

| Runtime | [Idle timer](docs/bench/timer.mjs) | [Uptime monitor](docs/bench/monitor.mjs) |
| --- | ---: | ---: |
| **nanojs 0.1.0** | **15.0 MiB** | **15.2 MiB** |
| Bun 1.4.5 | 22.7 MiB | 26.9 MiB |
| Node.js 26.13.0 | 52.0 MiB | 55.8 MiB |

These are early memory samples. Peak usage and long-term memory growth
depend on your workload. [See the methodology](https://jel1yspot.github.io/nanojs/benchmarks/)
or [reproduce the measurements](docs/bench/rss.py) on your own machine.

## Deploy a service

nanojs treats `.js` and `.mjs` as ES modules and `.cjs` as CommonJS.
Use `nanojs --format cjs app.js` to override the default. Both
`nanojs run service.mjs` and `nanojs service.mjs` run the same entry.

For an app with npm dependencies, run esbuild on your **build machine**.
nanojs loads local files and built-ins, so package dependencies need to be
included in the bundle.

```sh
esbuild src/main.js --bundle --platform=node --target=es2022 --format=esm --outfile=service.mjs
nanojs service.mjs
```

The [HTTP framework tests](docs/development.md#http-framework-tests) run
bundled Hono, NestJS with Express, Express and Fastify services on both
Node.js 24 and nanojs. See the [example apps](tests/frameworks/) for routes,
JSON bodies and server startup.

You can precompile the entry to QuickJS bytecode or package it with the
current runtime as an executable. Choose one of the following ways to run it.

```sh
nanojs compile service.mjs -o service.njc
nanojs run service.njc                  # also: nanojs service.njc
nanojs build service.njc -o service     # also accepts service.mjs directly
./service
```

Use trusted `.njc` files only. nanojs checks the format version, engine
fingerprint and payload checksum. Signature records receive structural
checks only. Ship any external files alongside the program.

Copy the release binary and bundle to a compatible host with matching
[ICU shared libraries](https://jel1yspot.github.io/nanojs/docs/development/#build-without-nix).
The [deployment guide](https://jel1yspot.github.io/nanojs/docs/bundling/#keep-it-running)
includes a systemd unit for restarting a service after a failure.

> [!IMPORTANT]
> nanojs implements selected [Node.js built-ins](https://jel1yspot.github.io/nanojs/api/modules/)
> and [Web APIs](https://jel1yspot.github.io/nanojs/api/web/). Check your dependencies
> against those lists before deploying. Scripts run with the host user's
> permissions, so run only code you trust.

<!-- node-suite:start -->
## Roadmap

- **Node.js compatibility** — Expand built-in API coverage and match Node.js behavior in more npm packages.
- **WebAssembly (Wasm)** — Load and run Wasm modules from JavaScript.
- **Package manager** — Install and update project dependencies from the npm registry.
- **package.json compatibility** — Use package metadata to resolve entry points, select module formats, and run scripts.
- **npm CLI tools** — Run command-line tools directly from npm without a separate bundling step.
- **node-gyp support** — Build native addons with node-gyp and load them in nanojs.

## Node.js test results

Linux x64 · nanojs release with default features · 4,746 files from
[Node.js v24.22.3](https://github.com/nodejs/node/tree/v24.22.3/test)
in `parallel` and `sequential`. Each file counts once. The pass rate is
passed ÷ (passed + failed). A dash means no files contributed to the rate.

| Module | Passed | Failed | Ignored | Skipped | Pass rate |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Total** | 534 | 2335 | 668 | 1209 | 18.6% |
| `assert` | 5 | 10 | 3 | 1 | 33.3% |
| `async_hooks` | 9 | 32 | 13 | 2 | 22.0% |
| `buffer` | 12 | 35 | 23 | 0 | 25.5% |
| `child_process` | 10 | 92 | 16 | 2 | 9.8% |
| `cluster` | 0 | 85 | 2 | 1 | 0.0% |
| `console` | 7 | 13 | 2 | 0 | 35.0% |
| `constants` | 0 | 0 | 1 | 0 | — |
| `crypto` | 0 | 1 | 38 | 179 | 0.0% |
| `dgram` | 21 | 45 | 18 | 0 | 31.8% |
| `diagnostics_channel` | 19 | 16 | 5 | 20 | 54.3% |
| `dns` | 5 | 15 | 12 | 0 | 25.0% |
| `domain` | 0 | 46 | 3 | 1 | 0.0% |
| `events` | 15 | 24 | 8 | 0 | 38.5% |
| `fs` | 64 | 273 | 48 | 9 | 19.0% |
| `http` | 56 | 327 | 24 | 6 | 14.6% |
| `http2` | 0 | 1 | 40 | 254 | 0.0% |
| `https` | 0 | 0 | 2 | 69 | — |
| `inspector` | 0 | 13 | 18 | 129 | 0.0% |
| `module` | 14 | 49 | 12 | 11 | 22.2% |
| `net` | 32 | 128 | 11 | 2 | 20.0% |
| `os` | 0 | 6 | 2 | 0 | 0.0% |
| `other` | 44 | 234 | 152 | 56 | 15.8% |
| `path` | 10 | 6 | 0 | 1 | 62.5% |
| `perf_hooks` | 4 | 27 | 8 | 0 | 12.9% |
| `process` | 29 | 105 | 28 | 21 | 21.6% |
| `querystring` | 4 | 0 | 0 | 0 | 100.0% |
| `quic` | 0 | 74 | 5 | 175 | 0.0% |
| `readline` | 6 | 9 | 7 | 0 | 40.0% |
| `repl` | 1 | 84 | 16 | 3 | 1.2% |
| `sqlite` | 0 | 1 | 5 | 14 | 0.0% |
| `stream` | 72 | 124 | 16 | 1 | 36.7% |
| `stream/iter` | 0 | 43 | 0 | 0 | 0.0% |
| `stream/web` | 7 | 20 | 16 | 0 | 25.9% |
| `string_decoder` | 2 | 1 | 0 | 0 | 66.7% |
| `test` | 3 | 69 | 9 | 2 | 4.2% |
| `timers` | 26 | 16 | 19 | 0 | 61.9% |
| `tls` | 0 | 3 | 16 | 223 | 0.0% |
| `trace_events` | 0 | 20 | 5 | 4 | 0.0% |
| `tty` | 1 | 1 | 1 | 0 | 50.0% |
| `url` | 7 | 25 | 6 | 6 | 21.9% |
| `util` | 1 | 24 | 17 | 5 | 4.0% |
| `v8` | 5 | 6 | 8 | 4 | 45.5% |
| `vm` | 19 | 75 | 6 | 0 | 20.2% |
| `worker_threads` | 5 | 117 | 20 | 7 | 4.1% |
| `zlib` | 19 | 40 | 7 | 1 | 32.2% |

Ignored files by first matching reason — V8 memory flag (81), deprecation (62), error wording (83), node-gyp (3), private API (439).
Skipped files reported a skip from the upstream harness. Module names
follow filename prefixes. `other` covers the remaining tests.

[Method and local commands](https://jel1yspot.github.io/nanojs/docs/development/#nodejs-test-suite) ·
[Per-file results in Actions](https://github.com/Jel1ySpot/nanojs/actions/workflows/node-suite.yml)
<!-- node-suite:end -->

## Contributing

Bug reports, examples, documentation improvements and pull requests are
welcome. For a compatibility issue, [open an issue](https://github.com/Jel1ySpot/nanojs/issues/new)
with a minimal script, your OS, the nanojs version and the output you expected.

Start with the [development guide](docs/development.md). For runtime changes,
run `./scripts/format.sh --check` and `cargo test` from the repository root.
For documentation changes, run `npm ci` and `npm run dev` inside `docs/`.

## License

[MIT](LICENSE) © nanojs contributors
