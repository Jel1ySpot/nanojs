# njx (nanojs box)

The Rust workspace builds both CLIs. In the Nix development shell, run `cargo build --locked` and add `$PWD/target/debug` to PATH. Registry downloads use curl. Commit snapshots use Git. Offline Sigstore verification runs inside njx.

## Managed tools

```sh
njx toolchain install esbuild tsgo
njx toolchain list
njx check src/main.ts
```

njx first checks for a compatible nanojs next to itself or on PATH. If one is missing, it searches the managed cache and then signed GitHub releases. Set `[toolchain].release` to an exact `alpha-VERSION-SHA` tag to force that build. Use `njx toolchain install nanojs` or `njx toolchain install nanojs@TAG` to populate the cache ahead of time. Managed releases target Linux GNU and macOS on x86_64 and aarch64. The first download requires a release containing `SOURCE_COMMIT` and `provenance.intoto.jsonl`. njx verifies the archive before unpacking and records the tag and full commit in the lock.

njx uses esbuild 0.27.2 from PATH when available and downloads it on demand otherwise. `njx check` uses the native TypeScript compiler tsgo 7.0.0-dev.20260707.2 with `--noEmit` and its normal TypeScript project resolution. These tools are available for Linux and macOS on x86_64 and arm64. njx checks the npm tarballs against [built-in SHA-512 pins](../njx/toolchains.json) before extracting to a temporary directory and atomically installing under `$NJX_CACHE_DIR/toolchains`. Explicit `NANOJS`, `ESBUILD` and `TSC` paths are trusted local overrides. A pinned nanojs release takes priority over a local runtime. Keep the cache private and remove a corrupt tool directory before reinstalling.

Toolchain mirrors serve GitHub release metadata at `toolchains/nanojs/releases.json` and assets at `toolchains/nanojs/<tag>/<filename>`. Native npm binaries follow the standard npm mirror layout.

## Commands and tasks

Run `njx setup` to initialize caches and link njx, a compatible nanojs, esbuild and tsgo under `$NJX_ROOT/bin` (default `~/.njx/bin`). Keep the linked installations in place. The command adds a PATH export once to `.bashrc` for Bash, `.zshrc` for Zsh or `.profile` otherwise. Start a new shell or run the printed export.

```toml
schema = 1

[tasks]
dev = "njx run src/main.ts"
test = "nanojs --test tests/main.mjs"
build = "njx build src/main.ts -o app"

[bin]
example = "./src/main.ts"
```

Use `njx task dev arg` to run a trusted shell command with positional arguments. `njx bin example arg` selects a project command first, then a unique direct dependency command. `njx install .` installs project commands. `njx install <alias>` uses a declared dependency and `njx install npm:package@version` resolves a separate package. Each installed command is a standalone executable. Choose an unused command name.

## Try an application

In an empty directory, create the manifest and entry.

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

Both runs should print `ok`. Commit `nano.toml` and `nano.lock`. Regenerate `deps/locked` for each runtime fingerprint. For bare imports, use aliases in the manifest.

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

The sibling package needs a `nano.toml` with `schema = 1` and an `[exports]` table such as `"." = "./src/index.ts"`, or an npm manifest. Projects can use `[replace]` with a canonical package ID and a local path. The root controls replacements. Use `njx add --dev --alias router npm:hono` to write a development alias. An omitted version, `*` or an empty range selects the latest eligible stable release on first resolution. Other ranges start at their minimum and compatible minima merge within a major. Locks pin the selection and record each package’s required runtime features. Cyclic package dependencies fail. npm support covers common semver ranges, conditional exports, patterns, JSON and legacy deep imports. Required peers are resolved as dependency edges. Optional peers are skipped. Optional JS dependencies respect OS and CPU restrictions. JSR dependency routes include versioned specifiers from module graphs and the lock records publication times.

## Workspaces

Declare members in the top-level nano.toml.

```toml
schema = 1
[workspace]
members = ["packages/*"]
```

For example, give `packages/utils` the package name `utils`, version `1.2.0` and a public export. In `packages/app/nano.toml`, choose either an alias or the member name.

```toml
schema = 1
[dependencies]
helpers = { workspace = "utils", version = "^1" }
```

`utils = "workspace:*"` imports the same member as `utils`. A member can use either nano.toml or package.json. The directory basename supplies the name for an unnamed member. From the root or a member, `njx sync` resolves the whole workspace into one root nano.lock. Every member has its own `deps/locked/index.njl`. Root security and replacement settings apply throughout the workspace. Entry files see only the dependencies declared by their project. The graph rejects duplicate names, cycles, paths outside the workspace in member globs and incompatible member versions.

## Installation and trust

`njx sync` reads a project manifest, reuses locked versions, verifies fetched contents, invokes `nanojs compile` and writes the project index last. `--frozen` requires the same lock, including the root manifest hash and runtime version. `NJX_CACHE_DIR` defaults to `~/.cache/njx`. Source trees use their directory digest as a key. Compiled archives additionally depend on the engine and package routes. Project archives use hard links where possible. Keep the cache private. Rebuild from verified source if a bytecode cache becomes untrusted.

**Only run trusted projects.** The CLI searches the entry's ancestors for `deps/locked/index.njl`. Use `nanojs --deps-dir /path/to/deps/locked app.mjs` to choose it explicitly. The index, archives and embedded applications are executable inputs. Checksums detect corruption. QuickJS bytecode requires a trusted producer. Package lifecycle scripts are skipped. Review the first lock against an independent source before trusting subsequent frozen installs.

`NJX_PROXY` accepts comma-separated static mirror URLs and an optional final `direct`. Mirrors serve Git version lists, JSON and NJP archives under `git/<host>/<repo>.git/@v/`, npm packuments under `npm/<name>`, tarballs under `npm/<name>/-/` and JSR metadata and files under `jsr/@scope/name/`. Direct lookup pages through GitHub Releases or the Gitea-compatible releases API on other hosts. Both `1.2.3` and `v1.2.3` tags are supported. An explicit `{ git = "example.org/team/pkg.git", tag = "0.9.0-rc.1" }` bypasses cooldown. Release metadata filters runtime requirements and retracts versions. A normal sync refreshes withdrawal notices for cached locks. Frozen reuse reads cached notices.

For an unreleased commit use `{ git = "example.org/team/pkg.git", version = "0.0.0-20261214223000-abcdef123456" }`. njx clones the repository over HTTPS, checks the 12-digit hexadecimal commit prefix and UTC committer timestamp, then locks the full commit and source digest. The commit must be reachable from a fetched ref. A policy requiring release attestations excludes snapshots.

Cooldown accepts hours and defaults to zero. `allow_fresh` lists exempt sources. `njx sync --no-cooldown` bypasses the age filter.

## SLSA provenance

The [runtime release workflow](../.github/workflows/release.yml) signs the Linux and macOS archives and SHA256SUMS.txt with [actions/attest](https://github.com/actions/attest) and verifies them before publishing. The [package workflow](../.github/workflows/njx-pack.yml) signs the NJP archive and nano-release.json together. Both publish a Sigstore bundle named `provenance.intoto.jsonl`. Static Git mirrors serve the bundle at `git/<host>/<repo>.git/@v/<version>.intoto.jsonl`.

```toml
[security]
require_attestation = true
signer_workflow = "Jel1ySpot/nanojs/.github/workflows/njx-pack.yml"
```

njx verifies signed Git releases automatically. The required policy rejects missing proofs and remote npm or JSR sources without supported GitHub provenance. Local workspace and path sources remain trusted inputs. Use the required policy to prevent an untrusted mirror from hiding a signature during first resolution.

The Rust Sigstore verifier checks the certificate chain, GitHub Actions issuer, source repository and commit, signer workflow, SLSA v1 statement, subject digest and Rekor inclusion proof. Package verification also binds the exact tag. Cooldown uses a verified timestamp.

The default production trust root ships with the verifier. To override it, set `NJX_TRUSTED_ROOT` to a trusted Sigstore root JSON or JSONL file. Refresh the root when signing keys rotate. njx rechecks cached signed packages against the locked bundle digest, source hash and commit. To verify a downloaded runtime manually, set the expected repository, commit and workflow from a trusted source.

```sh
njx verify "$ARCHIVE" provenance.intoto.jsonl Jel1ySpot/nanojs "$COMMIT" Jel1ySpot/nanojs/.github/workflows/release.yml
```

## Scripts, packages and executables

`njx run monitor.ts` accepts an initial shebang and an inline manifest.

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

`njx lock monitor.ts` creates a sibling lock that enables frozen execution. `njx eject monitor.ts` moves the manifest into the current project and rewrites the script. Run it in a directory without an existing nano.toml.

For a package with `[package].name = "git:github.com/owner/repo.git"`, a SemVer version and explicit exports, `njx pack` produces a reproducible tar.zst source package and `nano-release.json`. Set `NJX_PUBLISHED_AT` to an RFC 3339 timestamp for cooldown consumers. The CLI uses `GITHUB_SHA` or the local Git HEAD. It expands single-star export patterns into concrete entries, normalizes modes to 0644 or 0755, and runs managed tsgo with `--emitDeclarationOnly --noCheck` to include declarations. Run `njx check` separately for type diagnostics. The reusable [pack workflow](../.github/workflows/njx-pack.yml) takes a pinned `njx-ref` commit, checks the tag and repository, and uploads both files with the proof as a workflow artifact. Call it on a v-prefixed release tag. Grant the caller `id-token: write`, `attestations: write` and `contents: read`. To publish all three assets directly, set the workflow input `publish: true` and grant `contents: write`.

`njx build` uses esbuild's static input graph. Use literal imports for dependencies and explicit relative paths. `--bundle` stages the locked source graph for esbuild to tree-shake static JS/TS imports into one bytecode entry. Use normal packaging for packages relying on per-module assets or dynamic lookup. For a smaller runtime, `njx build app.mjs --profile node-io` runs Cargo in a trusted nanojs checkout. Set `NJX_NANOJS_SOURCE` to its path when the original build tree is unavailable. Available profiles are `node`, `node-io`, `winter-tc` and `full`. Source builds require the native build dependencies and an unpinned runtime. Keep the matching ICU libraries available on deployment hosts.

Use `[assets].embed` globs to retrieve package-relative bytes with `import.meta.asset("data.txt")`. Use `[assets].include` or `--include 'public/**'` for disk assets. These extract under `NANOJS_EXTRACT_DIR`, `$XDG_CACHE_HOME/nanojs/extract`, `~/.cache/nanojs/extract` or a private `$TMPDIR/nanojs-<uid>` on Unix, in that order. Digest directories use the first 16 hexadecimal digits. Integrity checks use full digests. njx warns above 10 MiB of uncompressed disk assets. Pure bytecode applications run without extraction. Disk archives are mapped read-only on first import. NJSAP2 packages share a single mapping of the executable’s appended container. Digest checks read the mapped contents and modules deserialize on demand. Keep mapped files immutable during execution and deploy updates by atomic replacement. Cross-target compilation and native add-ons remain outside this implementation.

## Compiler protocol and NJC signatures

`nanojs compile --stdio` accepts repeated requests until EOF. Each frame starts with a one-byte tag and a little-endian u32 byte count followed by that many bytes. Input tags 0 and 1 select UTF-8 ESM and CommonJS source respectively (maximum 256 MiB). Output tag 0 carries an NJC v1 record. Tag 1 carries a UTF-8 diagnostic and the process accepts another request.

Set `NJX_SIGNATURE_DIR` to supply detached records named `<sha256-of-unsigned-njc>.sig`. Records contain little-endian algorithm and flags (u16 each), length (u32), a 32-byte key ID and signature bytes. njx appends these records and the `NJSSIG\0\0` v1 footer to the project archive. NJC v2 checksums end at the last payload. The runtime validates signature structure only. Sigstore release verification is separate.

## Verification

From the repository root after a default build, run `bash tests/njx_acceptance.sh` and `bash tests/njx_commands.sh` for offline execution, commands and packaging, then `bash tests/njx_registry.sh` for a Python loopback mirror, reproducibility, cooldown, retraction and digest checks. Set `PROFILE=release` for release binaries.


`bash tests/njx_workspace.sh` covers member isolation and checks Linux memory maps. `bash tests/njx_toolchains.sh` downloads the pinned tools and exercises offline reuse and corruption detection. `bash tests/njx_provenance.sh` uses a pinned GitHub CLI public test fixture to verify a real reusable workflow attestation and reject changes to the artifact, proof and identity.
