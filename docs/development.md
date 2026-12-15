# Development

The fastest way to get Rust and all native build and test tools is the pinned Nix shell under `nix/`.

## Build and run

On Linux or macOS (`x86_64` or `aarch64`) with Nix (`nix-command` and `flakes` enabled):

```sh
nix develop path:./nix
cargo build
printf 'console.log(process.versions.nanojs)\n' > /tmp/nanojs-version.mjs
./target/debug/nanojs /tmp/nanojs-version.mjs
```

Use `cargo build --release` for an optimized binary at `target/release/nanojs`. For a single command without entering an interactive shell, run `nix develop path:./nix --command cargo test`.

## njx modules

Under `njx/src/`, `main.rs` calls `njx::run()`. The library keeps its modules private. Add command syntax in `cli.rs` and dispatch the parsed command in `commands.rs`.

| Responsibility | Modules |
| --- | --- |
| Project inputs | `project` selects the entry, workspace and lock path. `manifest` reads and edits manifests. `workspace` discovers members and resolves member references. |
| Synchronization | `sync` coordinates the stages. `lockfile` reads and records toolchain pins and package routes. |
| Dependency selection | `spec` parses package references. `version` matches ranges, selects pins and merges compatible versions. `resolve` binds peers and returns package instances and their dependency edges. |
| Package sources | `source` chooses local paths, replacements or registry packages. `registry` dispatches to `registry/git`, `registry/npm` and `registry/jsr`. `transport` handles mirrors and extraction. `cache` stores immutable sources. |
| Trust | `provenance` applies Sigstore policies. `verification` supplies the cryptographic provider. |
| Compilation | `files` enumerates and hashes source trees. `exports` resolves entry points. `compiler` invokes the tools. `archive` assembles NJC files. |
| Installation | `artifact` caches compiled files. `graph` translates package IDs into archive routes and writes each project's index. |
| Distribution | `bundle` prepares esbuild inputs. `app` writes standalone executables. `bins` selects and installs package commands. `pack` creates NJP releases. |
| Local environment | `toolchain` selects and installs tools. `setup` configures links and the shell. |

Version selection finishes before compilation. Run `cargo test -p njx --locked` for unit tests and `bash tests/njx_commands.sh` after building the workspace for command-line checks.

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
- C++ (`src/native/intl/icu4c/`) via clang-format 21 (`.clang-format`)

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

Requirements: Rust 1.89+, Cargo, C/C++ toolchain, `pkg-config`, CMake, Perl, GNU Make (plus `libiconv` on macOS). For formatting and tests, install `rustfmt`, Clippy, Prettier 3.8.3, clang-format 21, Node.js, and esbuild. `njx` also uses `curl` for registry transfers and `git` for commit snapshots; see [njx verification](../njx/#verification) for package tests.

| Issue | Fix |
| --- | --- |
| SQLite binding generation fails | Install `libclang` and set `LIBCLANG_PATH` to the directory containing `libclang.so` / `libclang.dylib`. |

TLS uses rustls.

## Intl backends

The default build uses the C++17 bridge and ICU4C 75+. The default Nix shell supplies ICU 78.3. Outside Nix, install the ICU development files and check `pkg-config --modversion icu-i18n icu-uc`. Deploy matching shared libraries with the runtime.

The optional `icu4x` feature selects the embedded Rust backend. The `full` feature enables all default features plus `icu4x`, even with `--no-default-features`. Use `nix develop path:./nix#icu4x` for a shell without the system ICU development package. Only `node` and `winter-tc` install `Intl`.

```sh
cargo build -p nanojs --release --locked
cargo build -p nanojs --release --locked --features full
cargo test -p nanojs --test cli intl
cargo test -p nanojs --features full --test cli intl
bash tests/intl_features.sh
```

Both release commands write `target/release/nanojs`. The second replaces the first.

The runtime's IDNA dependency uses the unicode-rs backend of `idna_adapter` 1.1 to keep URL and DNS independent of ICU4X. The dependency test checks the transitive Cargo graph.

## Working on `Intl`

Start at `src/native/intl/mod.rs`. The Rust modules in `icu4x/` use `icu` 2.4 with compiled data, `fixed_decimal` for rounding and `jiff` for time zone offsets. The exact ICU4X version is pinned because the backend uses experimental APIs. The JS installer loads `locale_hooks.js` last to capture initialized constructors. Test the main realm, `node:vm` and workers. Keep each backend’s output in the fixtures.

The ICU4X backend embeds the checked-in files under `src/native/intl/data/`. To refresh the supplemental data, unpack the official Unicode CLDR 48.0.0 npm archives for `cldr-core`, `cldr-bcp47`, `cldr-dates-full`, `cldr-numbers-full`, `cldr-units-full` and `cldr-localenames-full` into one directory. Pass the merged `package/` directory to the generator.

```sh
python3 scripts/intl_data.py /path/to/package
cargo test -p nanojs --features icu4x --test cli intl
```

## Updating the Nix toolchain

Edit `nix/flake.nix`, then update and verify across all supported systems (including `x86_64-darwin`):

```sh
nix flake update path:./nix
nix flake check path:./nix --all-systems
```

## Releases

### Cargo packages

Run `cargo publish --workspace --locked --dry-run` from a clean checkout to verify the archives together. Cargo publishes the packages in dependency order with `cargo publish --workspace --locked`.

1. `nanojs-quickjs` packages the patched QuickJS source for both the bytecode compiler and the runtime. Keep the version of `rquickjs-sys` pinned to the matching upstream release.
2. `nanojs-wasm` provides the WebAssembly and WASI bindings.
3. `nanojs` provides the runtime, the NJC signature parser, and the CommonJS export scanner.
4. `njx` uses the parser and scanner through the `nanojs` library with default features disabled.

### GitHub Releases

Alpha releases are published through [`.github/workflows/release.yml`](https://github.com/Jel1ySpot/nanojs/blob/main/.github/workflows/release.yml) via manual workflow dispatch (`workflow_dispatch`) on GitHub Actions or with the GitHub CLI:

```sh
gh workflow run release.yml --ref main
gh workflow run release.yml --ref main -f draft=true
```

The workflow reads `[package].version` from `Cargo.toml` and the 7-character commit hash from the checked-out commit to derive the tag `alpha-<version>-<short-sha>` (for example, `alpha-0.1.0-8dca39f`). It enables `full` and builds release binaries for `x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu`, `x86_64-apple-darwin`, and `aarch64-apple-darwin`, packages the executables with the ICU4X and CLDR license notices, runs smoke tests on the extracted archives, and creates the Git tag and GitHub Pre-release with `SHA256SUMS.txt`, `SOURCE_COMMIT`, and a verified SLSA provenance bundle once every target passes (see [SLSA provenance](../njx/#slsa-provenance)).

Archive names include the release tag, full Rust target triple, Cargo profile and feature set. For example, `nanojs-alpha-0.1.0-8dca39f-x86_64-unknown-linux-gnu-release-full.tar.gz` extracts into a directory with the same base name. The executables retain their names.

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
