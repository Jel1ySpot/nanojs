# njx (nanojs box)

`njx` is the companion package manager, toolchain manager, and application builder for nanojs. It resolves locked dependencies from Git releases, npm, and JSR, compiles them into NJC v2 archives, and packages standalone executables.

Install `njx` with Rust 1.89 or later and a C compiler:

```sh
cargo install njx --locked
njx --help
```

Use `njx <command> --help` for command-specific options. After the entry file or command name, `run`, `task` and `bin` forward arguments to the child process. For example, `njx run --help` shows njx help and `njx run app.mjs --help` passes `--help` to the script.

For `njx build --profile`, set `NJX_NANOJS_SOURCE` to the root of a trusted nanojs checkout.

To build both `nanojs` and `njx` from the repository root:

```sh
nix develop path:./nix
cargo build --locked
export PATH="$PWD/target/debug:$PATH"
```

Registry downloads use `curl`, commit snapshots use `git`, and Sigstore provenance verification runs offline inside `njx`.

## Managed tools

```sh
njx toolchain install esbuild tsgo
njx toolchain list
njx check src/main.ts
```

- **nanojs**: `njx` checks for a compatible `nanojs` binary next to itself or on `PATH`, then falls back to the managed cache and signed GitHub Releases (Linux GNU and macOS on `x86_64` and `aarch64`). Set `[toolchain].release` to an exact `alpha-VERSION-SHA` tag to pin a specific release, or pre-populate the cache with `njx toolchain install nanojs` / `njx toolchain install nanojs@TAG`. Each downloaded release is verified against `SOURCE_COMMIT` and `provenance.intoto.jsonl` before unpacking, and its tag and full commit are recorded in `nano.lock`.
- **esbuild & tsgo**: `njx` uses `esbuild` 0.27.2 from `PATH` when available and downloads it on demand otherwise. `njx check` runs `tsgo` 7.0.0-dev.20260707.2 with `--noEmit` using your project's TypeScript configuration. Both tools support Linux and macOS (`x86_64` and `arm64`) and are verified against [built-in SHA-512 pins](https://github.com/Jel1ySpot/nanojs/blob/main/njx/toolchains.json) before atomic installation under `$NJX_CACHE_DIR/toolchains`.
- **Overrides & mirrors**: Set `NANOJS`, `ESBUILD`, or `TSC` to point to local binaries (a pinned `[toolchain].release` takes precedence over a local `nanojs`). Static mirrors serve GitHub release metadata at `toolchains/nanojs/releases.json`, release assets at `toolchains/nanojs/<tag>/<filename>`, and native npm tool binaries under the standard npm layout.

## Commands and tasks

Run `njx setup` to initialize caches and link `njx`, `nanojs`, `esbuild`, and `tsgo` under `$NJX_ROOT/bin` (default `~/.njx/bin`). It appends a `PATH` export once to `.bashrc`, `.zshrc`, or `.profile` depending on your shell.

```toml
schema = 1

[tasks]
dev = "njx run src/main.ts"
test = "nanojs --test tests/main.mjs"
build = "njx build src/main.ts -o app"

[bin]
example = "./src/main.ts"
```

- `njx task dev [args...]` runs a command from `[tasks]` with positional arguments forwarded.
- `njx bin example [args...]` runs a command declared in the project's `[bin]` table, or in a direct dependency when unambiguous.
- `njx install .` installs the project's commands into `$NJX_ROOT/bin` as standalone executables; `njx install <alias>` installs from a declared dependency, and `njx install npm:pkg@version` resolves and installs an external package directly.

## Try an application

In an empty directory, create a manifest, add dependencies, and run or package the app:

```sh
njx init
njx add npm:hono@4.6.20 npm:zod@3.23.8
cat > app.mjs <<'JS'
import { Hono } from "npm:hono";
import { z } from "npm:zod";
const app = new Hono();
app.get("/", c => c.text(z.string().parse("ok")));
console.log(await (await app.request("/")).text());
JS
njx sync --frozen
nanojs app.mjs
njx build app.mjs -o service
./service
```

Both runs print `ok`. Commit `nano.toml` and `nano.lock`, and regenerate `deps/locked` whenever the runtime engine fingerprint changes.

For bare imports, declare aliases in `nano.toml`:

```toml
schema = 1

[runtime]
features = ["node", "async-io"]

[dependencies]
hono = "npm:hono@4.6.20"
zod = "npm:zod@3.23.8"
"jsr:@std/encoding" = "1.0.5"
helpers = { path = "../helpers" }

[security]
cooldown = "72h"
```

Local path packages use either a `nano.toml` (`schema = 1` with `[exports]`, e.g. `"." = "./src/index.ts"`) or a `package.json`. Root `[replace]` entries redirect any canonical package ID to a local path.

Key resolution rules:

- `njx add --dev --alias router npm:hono` writes a development alias under `[dev-dependencies]`.
- On first resolution, `njx` picks the highest eligible version that satisfies each npm range, including transitive dependencies from `package.json`. Git and JSR ranges use Minimum Version Selection (MVS).
- For all three sources, an omitted version, `*`, or an empty range selects the latest eligible stable release. Compatible dependencies within a major version can share a single release.
- Locks pin resolved versions, hashes, dependency routes and required `runtime_features`. Cyclic references use the ancestor’s package instance.
- npm support covers standard semver ranges, conditional exports, wildcard patterns, JSON modules and legacy deep imports. `njx` includes `devDependencies` at the project root and filters pure-JS `optionalDependencies` by OS and CPU.
- For each `peerDependencies` entry, `njx` looks for the nearest provider in the parent’s dependencies and then in ancestor scopes. Both `host` and `npm:host` can supply the peer named `host`. The plugin and its parent share the same module instance. Different providers give the same plugin separate instances.
- When a required peer is missing, `njx` selects a version that satisfies the sibling packages’ peer ranges. A peer marked `"optional": true` in `peerDependenciesMeta` participates only when present. Conflicting ranges fail synchronization. Local packages without a version skip the version check. Run `njx sync` to refresh older locks before using `--frozen`.
- A package with a `name` and an `exports` map can import itself through its public entry points. For package-private specifiers, `njx` resolves exact `#` keys in `package.json`’s `imports` map to local files, including separate `import` and `require` conditions.
- For `.js` files without a declared module type, `njx` first compiles as CommonJS and retries as ESM on a parse error. A syntax error in a packaged JavaScript file surfaces when that file is loaded.
- ESM imports of CommonJS archives expose the default value and statically detected named exports, including relative `module.exports = require("./file")` re-exports. Run `njx sync` to regenerate existing archives with this metadata.
- When an npm dependency requests an undeclared package, nanojs checks its direct children for a single matching dependency target. Conflicting targets fail with `MODULE_NOT_FOUND`. Legacy `main` paths may point to a directory containing an index file.
- Loading a native `.node` addon from an npm archive raises `ERR_DLOPEN_FAILED`. The archive stores its path and diagnostic only.
- JSR resolution reads versioned `jsr:` and `npm:` specifiers from module graphs and records publication timestamps in the lockfile.

## Workspaces

Declare workspace members in the root `nano.toml`:

```toml
schema = 1

[workspace]
members = ["packages/*"]
```

Give `packages/utils` a package name (`utils`), version (`1.2.0`), and exports, then depend on it from `packages/app/nano.toml` by alias or member name:

```toml
schema = 1

[dependencies]
helpers = { workspace = "utils", version = "^1" }
```

Shorthand `utils = "workspace:*"` imports the member directly as `utils`. Members can use `nano.toml` or `package.json`, falling back to the directory name when unnamed.

Running `njx sync` from the root or any member solves the whole workspace into a single root `nano.lock` and writes an isolated `deps/locked/index.njl` per member so each entry sees only its own declared dependencies. Root `[security]` and `[replace]` settings apply across the workspace. Resolution fails immediately if member names repeat, member globs escape the workspace root, or versions violate dependency constraints.

## Syncing, caches, and mirrors

`njx sync` reads the manifest, reuses locked versions, verifies downloaded archives, compiles packages via `nanojs compile --stdio`, and writes `deps/locked/index.njl` atomically. `--frozen` enforces an exact match against `nano.lock` (including the manifest hash and runtime version). Package lifecycle scripts are skipped during installation.

- **Cache layout**: `$NJX_CACHE_DIR` defaults to `~/.cache/njx`. Extracted sources are keyed by directory digest (`h1:`), compiled NJC v2 archives are keyed by engine fingerprint and package routes, and project `deps/locked/*.njc` files are hard-linked from the cache where supported.
- **Discovery**: `nanojs` searches ancestors of the entry script for `deps/locked/index.njl`, or accepts `--deps-dir <path>` explicitly.
- **Mirrors (`NJX_PROXY`)**: Accepts comma-separated static mirror URLs with an optional trailing `direct`. Mirrors serve Git version lists, release metadata, and `.njp` archives under `git/<host>/<repo>.git/@v/`, npm packuments and tarballs under `npm/<name>` and `npm/<name>/-/`, and JSR metadata and source files under `jsr/@scope/name/`.
- **Git releases & snapshots**: Direct lookup paginates GitHub Releases and Gitea-compatible release APIs, supporting both `v1.2.3` and `1.2.3` tags. Release metadata filters `[runtime]` compatibility and carries `retract` notices (refreshed on normal sync and read from cache on `--frozen`). For unreleased commits, use a pseudo-version such as `{ git = "example.org/team/pkg.git", version = "0.0.0-20261214223000-abcdef123456" }`: `njx` bare-clones over HTTPS, verifies the 12-hex commit prefix and UTC committer timestamp, and locks the full commit and source digest.
- **Cooldown**: `[security].cooldown` accepts an hour duration (default `"0h"`), skipping newer releases unless listed in `allow_fresh`, pinned by an explicit `{ git = "...", tag = "..." }`, or overridden with `njx sync --no-cooldown`.

## SLSA provenance

Both [`.github/workflows/release.yml`](https://github.com/Jel1ySpot/nanojs/blob/main/.github/workflows/release.yml) (Linux/macOS runtimes + `SHA256SUMS.txt`) and [`.github/workflows/njx-pack.yml`](https://github.com/Jel1ySpot/nanojs/blob/main/.github/workflows/njx-pack.yml) (`.njp` archive + `nano-release.json`) sign artifacts with [actions/attest](https://github.com/actions/attest) and publish an offline Sigstore bundle named `provenance.intoto.jsonl`. Static Git mirrors serve it at `git/<host>/<repo>.git/@v/<version>.intoto.jsonl`.

```toml
[security]
require_attestation = true
signer_workflow = "Jel1ySpot/nanojs/.github/workflows/njx-pack.yml"
```

`njx` verifies signed Git releases automatically using its built-in Rust Sigstore verifier—checking the certificate chain, GitHub Actions OIDC issuer, source repository, commit, exact release tag, signer workflow, SLSA v1 statement, subject digest, and Rekor inclusion proof. Cooldown calculations use the verified timestamp. Enabling `require_attestation = true` rejects unsigned releases, commit snapshots, and remote npm/JSR packages while continuing to allow local path and workspace dependencies.

The production Sigstore trust root is bundled with `njx`; set `NJX_TRUSTED_ROOT` to override it with a custom root JSON/JSONL file. Cached signed packages are re-checked against their locked bundle digest, source hash, and commit. To verify any artifact manually:

```sh
njx verify "$ARCHIVE" provenance.intoto.jsonl Jel1ySpot/nanojs "$COMMIT" Jel1ySpot/nanojs/.github/workflows/release.yml
```

## Scripts, packages, and executables

### Single-file scripts

`njx run monitor.ts` (or `chmod +x monitor.ts && ./monitor.ts`) supports a shebang followed by an inline `/* --- nano ... --- */` manifest:

```ts
#!/usr/bin/env njx
/* --- nano
features = ["node"]
[dependencies]
"jsr:@std/encoding" = "1.0.5"
--- */
import { encodeBase64 } from "jsr:@std/encoding/base64";
console.log(encodeBase64("nanojs"));
```

- `njx lock monitor.ts` writes `monitor.ts.lock` so subsequent runs resolve in frozen mode.
- `njx eject monitor.ts` moves the inline manifest into a new `nano.toml` in the current directory and strips the comment block from the script.

### Publishing packages (`njx pack`)

For a package declaring `[package].name = "git:github.com/owner/repo.git"`, a SemVer `version`, and `[exports]`, `njx pack` produces a reproducible `tar.zst` archive (`<name>-<version>.njp`) and `nano-release.json`. It expands single-`*` export patterns, normalizes file modes (`0644` / `0755`), records `GITHUB_SHA` (or the local `git HEAD`), and invokes managed `tsgo` (`--emitDeclarationOnly --noCheck`) to bundle `.d.ts` declarations. Set `NJX_PUBLISHED_AT` to an RFC 3339 timestamp when publishing outside CI.

The reusable [pack workflow](https://github.com/Jel1ySpot/nanojs/blob/main/.github/workflows/njx-pack.yml) takes a pinned `njx-ref` commit, verifies the tag and repository identity, signs both files, and uploads the bundle as a workflow artifact. Call it on a `v`-prefixed tag with `id-token: write`, `attestations: write`, and `contents: read` (add `publish: true` and `contents: write` to create the GitHub Release directly).

### Standalone executables (`njx build`)

`njx build` traces static imports with `esbuild` and packages the host `nanojs` runtime with all reachable NJC v2 archives into a single `NJSAP2` executable:

- `--bundle` stages the locked dependency graph for `esbuild` to tree-shake static JS/TS imports into a single bytecode entry (use the default multi-package mode when packages rely on per-module assets or dynamic lookups).
- `--profile <node|node-io|winter-tc|wasm|full>` builds a smaller runtime binary via Cargo from a nanojs source checkout (`NJX_NANOJS_SOURCE` overrides the checkout path). Profiles require native build dependencies and an unpinned runtime.
- `njx build --profile wasm app.mjs` selects the standalone WebAssembly runtime. Use `full` for `node:wasi`. For SIMD modules, declare `"wasm-simd"` in `[runtime].features` and use a runtime built with `--features wasm-simd`.
- `[assets].embed` embeds package-relative bytes directly inside NJC v2 archives for zero-extraction reads via `import.meta.asset("data.txt")`.
- `[assets].include` and `--include 'public/**'` compress disk assets into the `NJSAP2` container and extract them once by digest under `NANOJS_EXTRACT_DIR`, `$XDG_CACHE_HOME/nanojs/extract`, `~/.cache/nanojs/extract`, or `$TMPDIR/nanojs-<uid>` (Unix), using a 16-hex directory name and full-digest integrity check. `njx` warns when uncompressed disk assets exceed 10 MiB.

Pure-bytecode executables run directly from a read-only `mmap` of the appended container with zero disk extraction, deserializing modules on demand. Deployed binaries target the build host architecture and include the runtime’s internationalization data.

## Compiler protocol and NJC signatures

`nanojs compile --stdio` processes framed compilation requests until EOF. Each frame consists of a 1-byte tag, a little-endian `u32` byte length, and the payload:

- Input tags `0` (ESM) and `1` (CommonJS) accept UTF-8 source up to 256 MiB.
- Output tag `0` returns an NJC v1 binary; tag `1` returns a UTF-8 error message while keeping the worker alive for subsequent requests.

To attach opaque `NJSSIG\0\0` v1 signature records to NJC v2 archives, set `NJX_SIGNATURE_DIR` to a directory containing `<sha256-of-unsigned-njc>.sig` files. Each record encodes little-endian algorithm (`u16`), flags (`u16`), length (`u32`), a 32-byte key ID, and signature bytes. NJC v2 checksums cover everything up to the end of the payload; the runtime validates signature framing structurally.

## Verification

After building the workspace (`cargo build`), run the `njx` test scripts from the repository root (pass `PROFILE=release` to test release binaries):

```sh
bash tests/njx_acceptance.sh    # offline sync, execution, assets, scripts, NJSAP2
bash tests/njx_commands.sh      # tasks, bin, install, --bundle, stdio, pseudo-versions, signatures
bash tests/njx_registry.sh      # loopback mirror, reproducibility, cooldown, retract, digests
bash tests/njx_workspace.sh     # workspace isolation and Linux mmap checks
bash tests/njx_toolchains.sh    # pinned tool downloads, offline reuse, corruption checks
bash tests/njx_provenance.sh    # real reusable-workflow SLSA attestation verification
```
