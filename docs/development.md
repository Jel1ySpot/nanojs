# Development

Build nanojs from the repository root. The quickest way to get the compiler,
native libraries and test tools together is the pinned Nix shell.

## Build and run

On Linux or macOS (x86_64 or aarch64), enable the Nix features
`nix-command` and `flakes`, then run these commands.

```sh
nix develop path:./nix
cargo build
printf 'console.log(process.versions.nanojs)\n' > /tmp/nanojs-version.mjs
./target/debug/nanojs /tmp/nanojs-version.mjs
```

The last command prints the runtime version. Use `cargo build --release`
for an optimized binary at `target/release/nanojs`.

To run one command without entering the shell, use
`nix develop path:./nix --command cargo test`. The flake lives under
`nix/` so Nix only copies that directory to its store.

## Activate the shell automatically

If you use direnv, install its shell hook and run `direnv allow` from the
checkout. Repeat after editing `.envrc`. You can copy `.env.example` to
`.env` for local settings. Keep the file out of Git.

Entering the directory now loads the shell and optional environment file.
Leaving restores your previous environment. A plain `nix develop` session
does not load `.env`. To load it manually, run the following in that shell.

```sh
set -a
. ./.env
set +a
```

## Format runtime code

Run `./scripts/format.sh` to apply formatting or `./scripts/format.sh --check`
to check it without writing files. The script runs rustfmt on the Cargo
workspace, Prettier on `src/js/**/*.js` and `tests/*.mjs`, and clang-format
on the C++ sources and headers in `src/native/intl/`. It leaves vendored
code (including `src/js/web_streams.js`), fixtures and the documentation
site unchanged.

## Run the tests

Start with the affected fixture. For example, after changing HTTP/2, run
`cargo test --test cli node_fixture_http2`. Then run the full suite.

```sh
./scripts/format.sh --check
cargo test
cargo build --release
NANOJS=./target/release/nanojs bash tests/esbuild_acceptance.sh
```

Debug builds embed internal JavaScript as source. Release builds normally
embed QuickJS bytecode. When changing module loading, exercise both paths.

```sh
NANOJS_BYTECODE=0 cargo test
NANOJS_BYTECODE=1 cargo test
```

## Node.js test suite

The [module report](../node-suite/) covers every JavaScript test file in
Node.js v24.22.3's `test/parallel` and `test/sequential`. The
[vendored archive](https://github.com/Jel1ySpot/nanojs/tree/main/vendor/node)
includes the complete test tree. Specialized suites such as native addons,
internet, WPT and stress tests are outside the report.

Use a disposable Linux x64 environment with Python 3.12+, util-linux and the
release binary. Tests launch processes, open sockets and write files. From
the repository root, run the following commands.

```sh
nix develop path:./nix --command cargo build --release --locked
python3 -m unittest discover -s tests/node-suite
python3 tests/node-suite/run.py
python3 tests/node-suite/report.py
```

On Linux hosts with Bubblewrap and user namespaces, `bash tests/node-suite/local.sh`
runs the same suite with a read-only checkout, temporary storage and loopback
networking. The results directory stays writable. To investigate a module or
one file, use `python3 tests/node-suite/run.py path` or
`python3 tests/node-suite/run.py test-path-posix-exists.js`. Filtered runs print
JSON and exit nonzero on failures. Only full runs replace
`target/node-suite/results.json`.

The Python runner starts a fresh nanojs process per file, runs up to eight
parallel tests, then runs sequential tests one at a time. Each process has
five seconds, 1 GiB of address space and a 16 MiB limit per output file.
Timeouts, signals and unsupported required CLI flags count as failures.
The launcher uses Node's `NODE_TEST_KNOWN_GLOBALS=0` option for nanojs-specific
globals. While loading the common helper's global allowlist, it supplies a
temporary clone function backed by nanojs serialization if needed. It removes
that function before loading the test. Upstream feature probes can skip whole
files, for example when `process.versions.openssl` is absent.

The runner checks source for private Node APIs, V8 memory flags, native
addon builds and deprecation expectations. It also recognizes missing internal
imports and failed message comparisons from assertion diagnostics. Additional
file-specific exclusions live in `tests/node-suite/ignore.json`. Each ignored
file has one recorded reason. Error codes and missing exceptions count as
behavioral failures. The result measures files under this harness, so a
module's percentage depends on its upstream tests and feature checks.
Each website bar shows passed, failed, ignored and skipped files as shares
of all files in that row. Hover over, focus or tap a bar to see counts and
percentages for outcomes with at least one file. The
website, README and Actions summary also show the pass rate among tested files.

The Node.js workflow runs on pull requests and pushes to main that change
runtime sources, Cargo inputs, the vendored engine or Node.js tests, the
suite harness or its workflow. Both workflows also support manual runs.
The test job uses the Ubuntu 26.04 runner's Rust toolchain and
installs native dependencies with apt. To reproduce that build on Ubuntu
with Rust installed, run these commands in place of the Nix build above.

```sh
sudo apt-get update
sudo apt-get install -y --no-install-recommends \
  build-essential cmake libclang-dev libicu-dev perl pkg-config util-linux
pkg-config --print-errors --exists "icu-i18n >= 75"
cargo build --release --locked
```

The `node-suite` artifact contains the per-file JSON and summary.
Compatibility failures appear in the report. Infrastructure failures and
incomplete runs fail the workflow. Main branch runs commit changed reports
to main and trigger the documentation workflow when `docs/node-suite.json`
changes.

## HTTP framework tests

From the repository root, use Node.js 24, npm and esbuild on the build machine.
Install the locked dependencies in the test directory and run the default build.

```sh
cargo build --release
npm ci --prefix tests/frameworks --ignore-scripts
node tests/frameworks.mjs ./target/release/nanojs
```

The runner builds CommonJS and ESM bundles in a temporary directory. It starts
each bundle under Node.js and nanojs on an ephemeral port on `127.0.0.1`.
It checks route parameters, decoded queries, HEAD, malformed JSON, Unicode
JSON round trips and missing routes. The fixtures use the following versions.

| Framework | Coverage |
| --- | --- |
| Hono 5.0.2 | Fetch handler via `@hono/node-server` 2.1.11 and an error handler |
| NestJS 12.6.3 | Express adapter, controller decorators and explicit provider injection |
| Express 5.3.0 | Routing, JSON middleware and response helpers |
| Fastify 5.12.9 | Async handlers and JSON Schema request validation |

Set `ESBUILD` to select another esbuild binary. Omitting the nanojs argument
selects `./target/debug/nanojs`.

## Build without Nix

Use Rust 1.87 or newer, Cargo, a C/C++ toolchain, pkg-config, CMake, Perl
and GNU Make. On macOS, include libiconv. Install rustfmt, Prettier 3.8.3,
clang-format 21 and Clippy for checks, plus Node.js and esbuild for compatibility
and bundle tests.

| Symptom | What to check |
| --- | --- |
| SQLite binding generation fails | Install libclang and set LIBCLANG_PATH to the directory containing the shared library. |
| pkg-config cannot find ICU | Install ICU development headers and expose icu-i18n and icu-uc to pkg-config. |
| A copied binary fails to load ICU | Ship matching libicui18n, libicuuc and libicudata libraries and configure the loader path. |

The `node` and `winter-tc` features enable Intl. Both need ICU 75 or newer at build
time and runtime. The shell pins ICU 78.3. Changing its data version can
affect locale lists and formatting. Builds with only `std-api` or no features
skip ICU. The TLS stack uses Rust libraries and needs no OpenSSL installation.

## Work on Intl

Start with `src/native/intl/bridge.hpp`. The build script compiles the
bridge, locale, number, date, text and names backends explicitly. The JS
installer loads core, number, date, text, names and duration in order.
Keep locale_hooks.js last so it can capture initialized constructors.
Check the Intl fixtures in the main realm, VM contexts and workers when
changing installation.

## Update the toolchain

Edit `nix/flake.nix` when adding native tools. Update the lock file only
when you intend to change dependencies.

```sh
nix flake update path:./nix
nix flake check path:./nix --all-systems
```

Check x86_64 Darwin support before moving to a newer nixpkgs release.
Without `--all-systems`, Nix checks only your host.

## Preview the website

Use a recent Node.js 24 release for Astro. From the repository root run
the following commands, then open the local URL with the /nanojs/ prefix.

```sh
cd docs
npm ci
npm run dev
```

Edit MDX in `docs/content/<locale>/`. English uses `/nanojs/` and Chinese
uses `/nanojs/zh/`. Each locale's `index.mdx` composes the homepage from
Astro components. For a page such as `docs/runtime`, register the path and
navigation labels in `docs/src/nav.ts` and create `content/en/docs/runtime.mdx`
inside the website directory. Add `content/zh/docs/runtime.mdx` to translate it.
The header dropdown lists each locale in `languages` from `docs/src/nav.ts`
and links to the same page in that language. Keep links relative to the page URL so they stay within the selected locale.

Missing translations use the English body with localized navigation. Entries
with a `source` field reuse the repository's Markdown guides as their English
source. Run `npm run build` to generate `docs/dist`.
The documentation workflow builds the site from the committed test results.
Changes to site files, benchmark results, the documentation workflow or
`Cargo.toml` (the homepage version) trigger builds on pull requests and
deployments to GitHub Pages on main. Select GitHub Actions as the Pages source
in the repository settings.
