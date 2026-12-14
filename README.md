# nanojs

A lightweight JavaScript runtime for always-on agents, bots, monitors and
local dashboards. nanojs runs ES modules and CommonJS bundles using Rust
and QuickJS. Deploy your bundle without a Node.js or npm installation.

[Documentation](https://jel1yspot.github.io/nanojs/docs/) ·
[API reference](https://jel1yspot.github.io/nanojs/api/) ·
[Examples](docs/content/examples.md) · [Memory benchmarks](docs/content/benchmarks.md)

## Get started

From a checkout with Nix flakes enabled, build the default release.

```sh
nix develop path:./nix
cargo build --release --locked
export PATH="$PWD/target/release:$PATH"
```

Save the following as `heartbeat.mjs` and run `nanojs heartbeat.mjs`.
The service prints a heartbeat every five seconds. Press Ctrl+C to stop it.

```js
const host = njs.os.hostname();
setInterval(() => console.log(host, "alive"), 5000);
```

```sh
nanojs [--format esm|cjs|auto] <entry> [args...]
```

## Run a script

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

Choose a [build profile](docs/content/runtime.md) or use the default
build with all four features. Bundle package dependencies ahead of time
with [esbuild](docs/content/bundle.md).

| Feature | What you can use |
| --- | --- |
| async-io | Event loop, timers and asynchronous I/O |
| std-api | [Filesystem, process and heap primitives](docs/content/system.md) |
| winter-tc | [Web globals and fetch](docs/content/web.md) |
| node | [Node-compatible modules](docs/content/modules.md) |

## Architecture

One thread owns the JavaScript values in each engine. Rust schedules I/O
through async-io without Tokio or libuv. See [runtime internals](docs/content/internals.md)
for module loading, embedded bytecode and event loop ordering.

## `globalThis.njs` (std-api)

Use the [system API](docs/content/system.md) to read files, inspect the
host and measure QuickJS allocations.

## WinterTC subset (`winter-tc`)

See [Web APIs](docs/content/web.md) for timers, streams, crypto, URL and
fetch support.

## Intl (ECMA-402, `node` or `winter-tc`)

Use [Intl](docs/content/intl.md) for locale-sensitive formatting. Ship
the matching ICU libraries with your deployment.

## Node shims (`node`)

Check the [module reference](docs/content/modules.md) for supported methods,
build requirements and limitations. Start with the guides for
[HTTP/2](docs/http2.md), [SQLite](docs/node-sqlite.md) and
[testing](docs/test.md).

## Development environment and verification

[Set up the toolchain](docs/development.md), then [run the compatibility
checks](docs/content/verification.md). The documentation site lives in
`docs/`. Use `npm ci` and `npm run dev` in that directory to preview it.

## Security and scope notes

- nanojs is not a sandbox. Scripts have the process user's filesystem, network,
  and environment access.
- Fetch verifies TLS certificates. There is no insecure mode.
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
