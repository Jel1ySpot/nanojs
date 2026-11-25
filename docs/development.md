# Development environment

The repository uses a Nix flake for the toolchain and direnv for shell
activation. Both are optional if the same tools are installed some other way;
the flake is the reproducible path.

## Requirements

- Nix with flakes enabled (`experimental-features = nix-command flakes`).
- direnv, with its shell hook enabled in the shell you use.
- Linux (x86_64 or aarch64) or macOS (x86_64 or aarch64).

The flake lives in `nix/` and pins nixpkgs in `nix/flake.lock`. Do not replace
the input with a machine-local path.

## First-time setup

From the repository root:

```sh
cp .env.example .env
direnv allow
```

`direnv allow` has to be run once after checkout and again whenever `.envrc`
changes. After that, entering the directory loads the flake's devShell and
sources the optional `.env`; leaving it restores the previous environment.

`.env` is ignored by Git and must never be committed. `.env.example` contains
only non-secret developer settings. The `.env` file is read by direnv, not by
the runtime.

## Flake layout

`nix/` contains only `flake.nix` and `flake.lock`. The `.envrc` points at
`path:./nix`, so Nix copies just that directory into the store instead of the
whole repository. This keeps `.env`, `target/`, and other local files out of
the Nix store even when the checkout is not a Git worktree.

## Without direnv

The devShell can be entered directly. Every command below uses `path:./nix`:

```sh
nix develop path:./nix
```

Run one command without entering an interactive shell:

```sh
nix develop path:./nix --command bash -c 'cargo --version && esbuild --version'
```

`nix develop` does not source `.env`. If you need the example settings, load
them explicitly in that shell:

```sh
set -a
. ./.env
set +a
```

## Toolchain

`devShells.default` contains:

- `cargo`, `rustc`, `rustfmt`, and `clippy`;
- the platform C toolchain from `stdenv.cc`, plus `pkg-config`, `cmake`,
  `perl`, and `gnumake` for native build scripts;
- `icu78` (ICU4C 78.3) with its development headers and `icu-i18n.pc`. The
  `Intl` bridge is compiled by `build.rs`, which probes `icu-i18n` and
  `icu-uc` with pkg-config and links the static bridge archive before the ICU
  shared libraries. The probe only runs when `node` or `winter-tc` is
  enabled; `std-api`-only and featureless builds do not require ICU;
- `esbuild` and `nodejs` for bundle fixtures and tests;
- `direnv`;
- `libiconv` on Darwin.

Rust TLS crates build against the C toolchain; the environment intentionally
does not provide OpenSSL, matching a pure-Rust TLS dependency set. ICU is the
one exception for the `Intl` data tables: the flake pins `icu78` so the
build-time data matches Node 24's ICU major version. If a dependency later
requires another native tool, add it to `nix/flake.nix` and refresh the lock.

## Intl sources

`src/native/intl/bridge.hpp` is the contract shared by the Rust bridge and the
C++ group backends. `build.rs` unconditionally compiles `bridge.cc`,
`locale.cc`, `number.cc`, `date.cc`, `text.cc`, and `names.cc` whenever
`node` or `winter-tc` enables Intl. The Rust installer evaluates the fixed
JavaScript order `core.js`, `number.js`, `date.js`, `text.js`, `names.js`,
`duration.js`, and finally `locale_hooks.js`, so the hook methods capture the
real internal constructors after all backends exist. No backend is discovered
from the filesystem at build time.

The core locale group (`bridge.cc`, `locale.cc`) and the shared JS core
(`core.js`, `locale_hooks.js`) live in the same directories. `Intl` is
installed only for `node` or `winter-tc`, including `node:vm` realms and
Worker engines; featureless and `std-api`-only builds skip the ICU probe and
the C++ archive. The six `tests/fixtures/intl-*.mjs` files are registered in
the shared CLI suite and run for either feature.

ICU is also a **runtime** dependency: the binary loads `libicui18n`,
`libicuuc`, and `libicudata` (78.3 from the flake). The devShell supplies the
loader path; packaging the binary outside Nix must include those shared
libraries or set `LD_LIBRARY_PATH` accordingly. CLDR data comes from
`libicudata`, so changing the ICU data version changes `Intl.Locale` info,
`Intl.supportedValuesOf`, and resolved formatting data even though the bridge
ABI is stable.

## Checks

Validate and update the environment from the repository root:

```sh
nix flake update path:./nix
nix flake check path:./nix --all-systems
```

Without `--all-systems`, Nix checks only the host system. The locked nixpkgs
is the last release line that supports x86_64-darwin; if the
input is moved to a newer nixpkgs, drop that system from `nix/flake.nix` or pin
the Darwin-only systems to a branch that still supports them.
