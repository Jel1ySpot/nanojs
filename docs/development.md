# Development

The fastest way to get Rust, ICU, and all native build and test tools is the pinned Nix shell under `nix/`.

## Build and run

On Linux or macOS (`x86_64` or `aarch64`) with Nix (`nix-command` and `flakes` enabled):

```sh
nix develop path:./nix
cargo build
printf 'console.log(process.versions.nanojs)\n' > /tmp/nanojs-version.mjs
./target/debug/nanojs /tmp/nanojs-version.mjs
```

Use `cargo build --release` for an optimized binary at `target/release/nanojs`. For a single command without entering an interactive shell, run `nix develop path:./nix --command cargo test`.

## Automatic shell activation (direnv)

With direnv hooked into your shell, run `direnv allow` in the repository root (and again after editing `.envrc`). Copy `.env.example` to `.env` for local overrides (gitignored).

`nix develop` on its own does not source `.env`; load it manually when needed:

```sh
set -a
. ./.env
set +a
```

## Formatting

Run `./scripts/format.sh` to format runtime code, or `./scripts/format.sh --check` to verify without modifying files. It formats:

- Rust via `rustfmt` (`rustfmt.toml`)
- Runtime JS (`src/js/**/*.js`, `tests/*.mjs`) via Prettier (`.prettierrc.json`)
- C++ Intl bindings (`src/native/intl/`) via `clang-format` (`.clang-format`)

Vendored code (`vendor/`, `src/js/web_streams.js`), test fixtures, and `docs/` are left untouched.

## Running tests

Run a focused fixture first (for example `cargo test --test cli node_fixture_http2`), then the full suite:

```sh
./scripts/format.sh --check
cargo test
cargo build --release
NANOJS=./target/release/nanojs bash tests/esbuild_acceptance.sh
```

Debug builds embed internal JS as source while release builds compile it to bytecode. When touching internal modules or the loader, test both modes explicitly:

```sh
NANOJS_BYTECODE=0 cargo test
NANOJS_BYTECODE=1 cargo test
```

## Node.js test suite

The [Node.js test report](../node-suite/) runs every JavaScript file in Node.js v24.22.3's `test/parallel`, `test/sequential`, `test/wasi`, and `test/wasm-allocation` from the [vendored archive](https://github.com/Jel1ySpot/nanojs/tree/main/vendor/node).

Run it on a disposable Linux x64 environment with Python 3.12+, `util-linux`, and a release binary (tests spawn processes, bind sockets, and write temporary files):

```sh
nix develop path:./nix --command cargo build --release --locked
python3 -m unittest discover -s tests/node-suite
python3 tests/node-suite/run.py
python3 tests/node-suite/report.py
```

On Linux with Bubblewrap and user namespaces, `bash tests/node-suite/local.sh` isolates the run with a read-only checkout, ephemeral storage, and loopback networking while keeping the results directory writable. Filter by module or filename to debug individual cases:

```sh
python3 tests/node-suite/run.py path
python3 tests/node-suite/run.py wasm
python3 tests/node-suite/run.py wasi
python3 tests/node-suite/run.py test-path-posix-exists.js
```

Filtered runs print JSON and exit nonzero on failure without overwriting `target/node-suite/results.json`.

### Harness details

- Spawns a fresh nanojs process per test file (up to 8 in parallel, then the remaining suites one file at a time) with a 5-second timeout, 1 GiB address-space cap, and 16 MiB output cap per file. Timeouts, signals, and unsupported required CLI flags count as failures.
- Sets `NODE_TEST_KNOWN_GLOBALS=0` for nanojs globals and supplies a temporary serializer-backed clone helper while loading Node's `common` allowlist, removing it before running the test.
- Upstream feature probes (such as checking `process.versions.openssl`) skip files cleanly; source checks and `tests/node-suite/ignore.json` classify ignored files (private APIs, V8 memory flags, `node-gyp`, deprecation expectations, error-wording mismatches). Error-code and missing-exception mismatches count as failures.
- On CI (Ubuntu 26.04), the workflow runs on runtime/engine/suite changes using the runner's Rust toolchain and apt packages:

```sh
sudo apt-get update
sudo apt-get install -y --no-install-recommends \
  build-essential cmake libclang-dev libicu-dev perl pkg-config util-linux
pkg-config --print-errors --exists "icu-i18n >= 75"
cargo build --release --locked
```

Pushes to `main` commit updated reports and trigger the documentation workflow whenever `docs/node-suite.json` changes.

## HTTP framework tests

Requires Node.js 24, npm, and esbuild on the build machine:

```sh
cargo build --release
npm ci --prefix tests/frameworks --ignore-scripts
node tests/frameworks.mjs ./target/release/nanojs
```

The runner builds CJS and ESM bundles for each framework, boots both Node.js and nanojs on ephemeral loopback ports, and compares route params, decoded queries, HEAD requests, malformed JSON handling, Unicode JSON round trips, and 404 responses:

| Framework | Coverage |
| --- | --- |
| Hono 5.0.2 | Fetch handler via `@hono/node-server` 2.1.11 + error handler |
| NestJS 12.6.3 | Express adapter, controller decorators, explicit `@Inject` |
| Express 5.3.0 | Routing, JSON middleware, response helpers |
| Fastify 5.12.9 | Async handlers, JSON Schema validation |

Set `ESBUILD` to override the esbuild binary; omit the binary argument to test `./target/debug/nanojs`.

## Build without Nix

Requirements: Rust 1.87+, Cargo, C/C++ toolchain, `pkg-config`, CMake, Perl, GNU Make (plus `libiconv` on macOS). For formatting and tests, install `rustfmt`, Clippy, Prettier 3.8.3, `clang-format` 21, Node.js, and esbuild. `njx` also uses `curl` for registry transfers and `git` for commit snapshots; see [njx verification](../njx/#verification) for package tests.

| Issue | Fix |
| --- | --- |
| SQLite binding generation fails | Install `libclang` and set `LIBCLANG_PATH` to the directory containing `libclang.so` / `libclang.dylib`. |
| `pkg-config` cannot find ICU | Install ICU development headers and expose `icu-i18n` and `icu-uc` to `pkg-config`. |
| Copied binary fails to load ICU | Ship matching `libicui18n`, `libicuuc`, and `libicudata` shared libraries alongside the binary. |

`node` and `winter-tc` enable `Intl` and require ICU 75+ at build time and runtime (the Nix shell pins ICU 78.3). `std-api`-only and featureless builds skip ICU. TLS uses rustls and requires no OpenSSL installation.

## Working on `Intl`

Start at `src/native/intl/bridge.hpp`. The build script compiles `bridge`, `locale`, `number`, `date`, `text`, and `names` backends explicitly. The JS installer loads `core`, `number`, `date`, `text`, `names`, and `duration` in order, with `locale_hooks.js` last so it captures initialized constructors. Test changes across the main realm, `node:vm` contexts, and workers.

## Updating the Nix toolchain

Edit `nix/flake.nix`, then update and verify across all supported systems (including `x86_64-darwin`):

```sh
nix flake update path:./nix
nix flake check path:./nix --all-systems
```

## Releases

Alpha releases are published through [`.github/workflows/release.yml`](https://github.com/Jel1ySpot/nanojs/blob/main/.github/workflows/release.yml) via manual workflow dispatch (`workflow_dispatch`) on GitHub Actions or with the GitHub CLI:

```sh
gh workflow run release.yml --ref main
gh workflow run release.yml --ref main -f draft=true
```

The workflow reads `[package].version` from `Cargo.toml` and the 7-character commit hash from the checked-out commit to derive the tag `alpha-<version>-<short-sha>` (for example, `alpha-0.1.0-8dca39f`). It builds release binaries for `linux-x86_64`, `linux-aarch64`, `macos-x86_64`, and `macos-aarch64`, bundles matching ICU shared libraries under `lib/` with relocatable `rpath` entries, runs smoke tests on the extracted archives, and creates the Git tag and GitHub Pre-release with `SHA256SUMS.txt`, `SOURCE_COMMIT`, and a verified SLSA provenance bundle once every target passes (see [SLSA provenance](../njx/#slsa-provenance)).

## Documentation site

Requires Node.js 24 for Astro. From the repository root:

```sh
cd docs
npm ci
npm run dev
```

Open the local URL with the `/nanojs/` prefix.

- English pages live in `docs/content/en/` (`/nanojs/`) and Chinese pages in `docs/content/zh/` (`/nanojs/zh/`).
- Register routes and localized titles in `docs/src/nav.ts`. Pages with a `source` field reuse top-level Markdown guides in `docs/` as their English source when no `content/en/` override exists.
- Keep internal links relative so navigation stays within the active locale.
- Run `npm run build` to build static output into `docs/dist/`. Pushes to `main` touching `docs/`, `Cargo.toml`, or `.github/workflows/docs.yml` deploy automatically to GitHub Pages.
