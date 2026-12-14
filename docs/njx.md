# njx (nanojs box)

The Rust workspace builds both CLIs. In the Nix development shell, run `cargo build --locked` and add `$PWD/target/debug` to PATH. Registry downloads use curl. Install a recent GitHub CLI (`gh`) for Sigstore verification.

## Managed tools

```sh
njx toolchain install esbuild tsgo
njx toolchain list
njx check src/main.ts
```

njx first checks for a compatible nanojs next to itself or on PATH. If one is missing, it searches the managed cache and then signed GitHub releases. Set `[toolchain].release` to an exact `alpha-VERSION-SHA` tag to force that build. Use `njx toolchain install nanojs` or `njx toolchain install nanojs@TAG` to populate the cache ahead of time. Managed nanojs releases currently target Linux GNU on x86_64 and aarch64. The first download requires a release containing `SOURCE_COMMIT` and `provenance.intoto.jsonl`. njx verifies the archive before unpacking and records the tag and full commit in the lock.

njx uses esbuild 0.27.2 from PATH when available and downloads it on demand otherwise. `njx check` uses the native TypeScript compiler tsgo 7.0.0-dev.20260707.2 with `--noEmit` and its normal TypeScript project resolution. These tools are available for Linux and macOS on x86_64 and arm64. njx checks the npm tarballs against [built-in SHA-512 pins](../njx/toolchains.json) before extracting to a temporary directory and atomically installing under `$NJX_CACHE_DIR/toolchains`. Explicit `NANOJS`, `ESBUILD` and `TSC` paths are trusted local overrides. A pinned nanojs release takes priority over a local runtime. Keep the cache private and remove a corrupt tool directory before reinstalling.

Toolchain mirrors serve GitHub release metadata at `toolchains/nanojs/releases.json` and assets at `toolchains/nanojs/<tag>/<filename>`. Native npm binaries follow the standard npm mirror layout.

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

The sibling package needs a `nano.toml` with `schema = 1` and an `[exports]` table such as `"." = "./src/index.ts"`, or an npm manifest. Projects can use `[replace]` with a canonical package ID and a local path. The root controls replacements. Version selection starts at the minimum matching version and merges compatible minima within a major. Cyclic package dependencies fail. npm support covers common semver ranges, conditional exports, patterns, JSON and legacy deep imports. Peer resolution, platform-specific optional dependencies and full npm range syntax remain open.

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

`NJX_PROXY` accepts comma-separated static mirror URLs and an optional final `direct`. Mirrors serve Git version lists, JSON and NJP archives under `git/<host>/<repo>.git/@v/`, npm packuments under `npm/<name>`, tarballs under `npm/<name>/-/` and JSR metadata and files under `jsr/@scope/name/`. Direct Git lookup uses the first GitHub releases page and version tags of the form `v1.2.3`. Git release metadata can retract versions. Cooldown accepts hours and defaults to zero. `allow_fresh` lists exempt sources. `njx sync --no-cooldown` bypasses the age filter.

## SLSA provenance

The [runtime release workflow](../.github/workflows/release.yml) signs the Linux archives and SHA256SUMS.txt with [actions/attest](https://github.com/actions/attest) and verifies them before publishing. The [package workflow](../.github/workflows/njx-pack.yml) signs the NJP archive and nano-release.json together. Both publish a Sigstore bundle named `provenance.intoto.jsonl`. Static Git mirrors serve the bundle at `git/<host>/<repo>.git/@v/<version>.intoto.jsonl`.

```toml
[security]
require_attestation = true
signer_workflow = "Jel1ySpot/nanojs/.github/workflows/njx-pack.yml"
```

njx verifies signed Git releases automatically. The required policy rejects missing proofs and remote npm or JSR sources without supported GitHub provenance. Local workspace and path sources remain trusted inputs. Use the required policy to prevent an untrusted mirror from hiding a signature during first resolution.

[GitHub CLI](https://cli.github.com/manual/gh_attestation_verify) verifies the signature, GitHub Actions issuer, source repository and commit, signer workflow and SLSA provenance v1. Package verification also binds the tag. njx requires a Rekor inclusion proof, checks the subject digest, and derives cooldown time from a verified [Sigstore timestamp](https://docs.sigstore.dev/cosign/verifying/timestamps/). This supports Rekor v1 log timestamps and Rekor v2 with a timestamp authority. Bundles containing only a private timestamp and no public transparency proof fail verification.

For offline use, supply `NJX_TRUSTED_ROOT` pointing to a trusted JSONL file produced by `gh attestation trusted-root`. Otherwise njx obtains the trust root on first use and caches it in `sigstore/trusted_root.jsonl`. Refresh the root when signing keys rotate. njx rechecks cached signed packages against the locked bundle digest, source hash and commit. To verify a downloaded runtime manually, set the expected repository, commit and workflow from a trusted source.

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

For a package with `[package].name = "git:github.com/owner/repo.git"`, a SemVer version and explicit exports, `njx pack` produces a reproducible tar.zst source package and `nano-release.json`. Set `NJX_PUBLISHED_AT` to an RFC 3339 timestamp for cooldown consumers. The CLI copies `GITHUB_SHA` when available. The reusable [pack workflow](../.github/workflows/njx-pack.yml) takes a pinned `njx-ref` commit, checks the tag and repository, and uploads both files with the proof as a workflow artifact. Call it on a v-prefixed release tag. Grant the caller `id-token: write`, `attestations: write` and `contents: read`. To publish all three assets directly, set the workflow input `publish: true` and grant `contents: write`.

`njx build` uses esbuild's static input graph. Use literal imports for dependencies and explicit relative paths. `--bundle` coalesces local modules first. The host runtime and the reachable NJC v2 packages form a single NJSAP2 executable. The original `nanojs build` entry remains available for legacy NJSAPP packaging. Keep the matching ICU libraries available on deployment hosts.

Use `[assets].embed` globs to retrieve package-relative bytes with `import.meta.asset("data.txt")`. Use `[assets].include` or `--include 'public/**'` for disk assets. These extract under `NANOJS_EXTRACT_DIR`, `$XDG_CACHE_HOME/nanojs/extract` or `~/.cache/nanojs/extract` by bundle digest. Pure bytecode applications run without extraction. Disk archives are mapped read-only on first import. NJSAP2 packages share a single mapping of the executable’s appended container. Digest checks read the mapped contents and modules deserialize on demand. Keep mapped files immutable during execution and deploy updates by atomic replacement. Cross-target compilation and native add-ons remain outside this implementation.

## Verification

From the repository root after a default build, run `bash tests/njx_acceptance.sh` for offline execution and packaging, then `bash tests/njx_registry.sh` for a Python loopback mirror, reproducibility, cooldown, retraction and digest checks. Set `PROFILE=release` for release binaries.


`bash tests/njx_workspace.sh` covers member isolation and checks Linux memory maps. `bash tests/njx_toolchains.sh` downloads the pinned tools and exercises offline reuse and corruption detection. `bash tests/njx_provenance.sh` uses a pinned GitHub CLI public test fixture to verify a real reusable workflow attestation and reject changes to the artifact, proof and identity.
