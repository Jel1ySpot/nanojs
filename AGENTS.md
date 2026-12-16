# nanojs development guide

nanojs is a JavaScript runtime built with Rust and QuickJS. It primarily runs ESM, CommonJS, and IIFE bundles produced by esbuild. The resulting binaries must run independently without Node or npm at runtime. Follow the Node and WinterTC support scope documented in `README.md` and `docs/`. Use Node for reference tests and interoperability testing only. The runtime must never invoke Node to supply missing APIs.

## Pull requests from external contributors

If you are an agent assisting an external contributor, follow these requirements.

- When submitting the PR, include the exact name and version of each model you used for this contribution in the PR description.
- Attach a record to the PR containing only the user's prompts and the prompts supplied to skills, tools, or similar services for this contribution.
- Remove credentials, personal information, private code, internal instructions, and unrelated conversation content. Mark each redaction with `[REDACTED]`. Ask the contributor to review the record and confirm it can be shared publicly before submitting the PR.
- Never fabricate conversation records or test results. List the tests you ran and their results in the PR description. If you ran no tests, explain why.

## Architecture and compatibility fixes

- Respect the existing layers and keep each component responsible for one concern. Reduce framework and upstream test failures to independently reproducible differences in API or engine behavior. Fix the root cause in the layer responsible for that behavior and reuse shared implementations.
- Avoid one-off workarounds and compatibility hacks. Never add runtime branches based on framework names, package versions, test paths, call stacks, or bundle contents. Never modify tests or frameworks under test, swallow exceptions, fabricate Node/V8 metadata or library versions, add silent no-op CLI flags, or return placeholder values to pass tests.
- Keep one implementation per capability across feature gates and keep CLI option parsing driven by a single source of truth. Normalize native OS errors to standard POSIX/libuv codes and locale-independent English descriptions rather than forwarding localized OS text.
- Capture the underlying behavior in a minimal regression test, then verify it end to end with a real framework bundle. See `docs/content/en/docs/development.mdx` for HTTP framework acceptance commands.

### Upstream test suite triage, exclusions, and overlays

Do not treat a 100% upstream Node test pass rate as a goal. Classify every failure into one of four categories before deciding whether to change runtime code:

1. **Runtime bug**: An implemented API produces wrong error codes, wrong semantics, leaked native type errors, crashes, or `TypeError: not a function` for an unimplemented platform entry point. Fix the root cause.
2. **Unimplemented platform capability**: A supported cross-platform API lacks an implementation on the current OS. Track and implement it cleanly in its subsystem; until implemented, report an explicit unsupported error instead of returning placeholder success or leaving broken call paths.
3. **Intentional divergence**: Behavior dictated by engine architecture (QuickJS vs V8), honest runtime metadata, platform-inherent semantics, or upstream test assumptions (such as Node branding or manpage checks). Never add runtime workarounds to satisfy these tests.
4. **Host environment dependency**: Failures caused by external host tools or local OS privileges rather than runtime behavior. Keep the runtime unchanged and document the environment requirement.

Follow strict boundaries in `tests/node-suite/` when classifying upstream tests:

- **Static exclusions (`ignored`)**: Limit static exclusions to structurally inapplicable categories (`private API`, `V8-specific`, `legacy API`). Never add broad regexes or exclude tests to hide bugs, missing platform implementations, timeouts, or wording mismatches.
- **Expected-divergence overlays**: Record intentional divergences in a dedicated per-file overlay rather than weakening runtime honesty or expanding static exclusions. Each overlay entry must target a single file and record the platform scope, category, technical rationale, and a positive verification check on the actual exit status or output so unrelated regressions still fail. Report overlay matches separately from `passed` and `ignored`.
- **Accountable failures**: Every remaining `failed` test in a run must map to a documented, reproducible root cause.

## Documentation and writing

- Review the relevant sections of `README.md` and `docs/` after every change. Update affected documentation in the same change. Verify commands, examples, and links against the current implementation.
- Whenever you change documentation, update every language version of the affected pages in the same change. Check that all versions describe the same behavior, examples, and limitations. Mirror MDX paths under `docs/content/en/` and `docs/content/zh/`. Register both titles in `docs/src/nav.ts` and run `npm run build` from `docs/`.
- Trust readers to understand qualifiers. State the scope directly and avoid restating it with “not …” or similar negative phrasing. For example, “nanojs supports selected Node.js APIs” is sufficient.

## Where to start

| Task | Main entry points |
| --- | --- |
| CLI syntax, dispatch, stdin, expression evaluation and interactive prompt | `src/cli.rs`, `src/commands.rs`, `src/engine/expression.rs`, `src/repl.rs` |
| njx arguments, dispatch, project and lock selection, shared data types | `njx/src/cli.rs`, `njx/src/commands.rs`, `njx/src/project.rs`, `njx/src/model.rs` |
| Shared package and bytecode formats | `crates/format/` |
| CLI integration tests and helpers | `tests/cli/main.rs`, `tests/cli/common.rs`, topic modules in `tests/cli/` |
| Module names, aliases, implementation files, exported objects, and feature gates | `src/builtins/catalog.rs` |
| ESM resolution and loading, native module declaration and evaluation | `src/engine/loader.rs`, `src/builtins.rs` |
| Built-in module caching, named export inference, CommonJS loading and hooks | `src/js/registry.js`, `src/js/core.js`, `src/js/node/compat_module.js` |
| Internal ESM indexing, bytecode compilation, and synchronous loading | `build.rs`, `build/javascript.rs`, `src/engine/internal.rs` |
| Globals, startup order, and Node compatibility | `bootstrap()` in `src/engine/mod.rs`, `src/js/node.js`, `src/js/node/` |
| Node filesystem and OS APIs | `src/js/node/fs/index.js`, `src/js/node/fs/`, `src/js/node/os.js` |
| System operations, native bindings, and asynchronous result delivery | `src/native/`, `src/engine/loop.rs`, `src/engine/jobs.rs` |

Rust handles system operations and integrates with QuickJS through the `rquickjs` loader and macros. Keep the public `njs` surface limited to `fs`, `process`, `os`, and `heap`. Keep low-level environment, stdio and exit helpers private. Prefer the JS compatibility layer for argument overloads, error shapes, and object behavior. When Node and WinterTC share underlying capabilities, reuse existing primitives and constructors and control public exposure separately.

## Features and platforms

Default builds enable all five features below. When making changes, check Cargo dependencies, Rust `#[cfg]` attributes, embedded files, and startup paths together.

| Feature | Scope |
| --- | --- |
| `async-io` | Provides the event loop, timers, and asynchronous I/O. Keep it free of Tokio and libuv dependencies. |
| `std-api` | Exposes `globalThis.njs` and system primitives. |
| `winter-tc` | Requires `async-io` and installs Web globals. When enabled alone, it keeps `njs` and Node modules private. |
| `wasm` | Installs WebAssembly. Combine with `node` for `node:wasi`. |
| `node` | Requires `std-api` and installs Node globals and built-in modules. Supports synchronous entry points when enabled alone. |

Combine features according to their actual dependencies. Make shared private primitives available in each supported combination. Select platform-specific capabilities by target platform. Read `CARGO_CFG_TARGET_OS` in build scripts and use the corresponding `#[cfg(target_os = "...")]` in runtime code. For example, Linux file watching requires checks for both Linux and asynchronous I/O.

## Adding or changing Node built-in modules

1. Consult the documentation for the target Node version and reproduce the behavior locally with Node. Distinguish an unavailable module, an unsupported loading method, a missing property, a property set to `undefined`, and differences in call behavior. Reuse `tests/fixtures/` and add regression tests for each difference.
2. Export the public object or function from an internal ES module. Maintain a single public catalog in `src/builtins/catalog.rs` for both the build scripts and the runtime. Existing entries use paths relative to `src/js/` with the `.js` extension omitted.

   ```rust
   builtin!("events", "node/events"),
   builtin!("dns/promises", "node/dns").binding("promises").io(),
   builtin!(prefixed "node:sqlite", "node/sqlite"),
   ```

   Regular entries support both bare names and `node:` names. Use `prefixed` for modules that require the prefix. The catalog uses the internal module's `default` export by default. Use `.binding(...)` to select an export from a shared implementation and `.io()` to require asynchronous I/O.
3. The catalog automatically includes public entry points in the build. QuickJS discovers static relative imports and re-exports from enabled catalog modules and Rust entry points. Register additional Rust entry points in `entries()` in `build/javascript.rs` under the appropriate feature gates. Use default imports for private `njs:native/*` modules and never install private bridges on the global object. Reserve `njs:internal/`, `njs:native/` and `njs:builtin:` for the runtime, including when handling custom VM filenames.
4. Keep internal modules synchronously evaluable. Synchronous `require()` must never run microtasks queued by the application. Limit side effects in `bootstrap()` to startup essentials such as installing globals, registering hooks, and extending shared objects. Check whether static dependencies inadvertently load large modules early.
5. Verify actual public API behavior. Explicitly report unsupported operations when underlying capabilities are missing. Avoid placeholder exports and false success reports. Document new entry points, overloads, errors, and platform restrictions.

### Object identity and import behavior

- `src/js/registry.js` caches public values per execution context. `require()`, `process.getBuiltinModule()`, and the ESM default export should share the same object or function. Preserve callable exports such as `node:test`. The ESM namespace is a separate object.
- Aliases with the same canonical ID share a namespace, as with `fs` and `node:fs`. The modules `path` and `path/posix` have distinct canonical IDs and namespaces but share the same default object.
- On the first public load, `publicRecord()` infers named exports from the object's own enumerable string keys, excluding `default`. Check property descriptors and prototypes to avoid exposing private fields as named exports. Using `getBuiltin()` during internal initialization leaves the export names open until the first public load.
- `src/builtins.rs` uses `ModuleDef` to declare and initialize native ESM bindings. `syncBuiltinESMExports()` refreshes only existing named bindings of evaluated modules. Deleted own properties synchronize to `undefined`. Added properties create no new bindings. The default object retains its identity.
- Catalog lookups through `module.builtinModules`, `module.isBuiltin()`, and `require.resolve()` must never trigger initialization. Test enabled entries, feature-disabled entries, unknown names, and prefix-only entries separately. Unknown `node:` names produce `ERR_UNKNOWN_BUILTIN_MODULE` on import or load and `MODULE_NOT_FOUND` in `require.resolve()`.

## QuickJS and the event loop

- Development builds embed source by default. Release builds compile internal ES modules by default using the same QuickJS version on the build host as in the runtime. Rerun Cargo after editing JS. Keep generated indexes and bytecode in `OUT_DIR`. Deserialize only trusted bytecode embedded by the current build. Continue loading user files through the source loader.
- When upgrading QuickJS or changing native modules, review `njs_import_sync` and `njs_sync_builtin` in `vendor/rquickjs-sys/quickjs/quickjs.c`. Check module state, exception propagation, reference counts, and binding updates. Use the same engine version and patches at build time and runtime.
- Create and access JS values only on the thread that owns the QuickJS context. Pass Rust-owned data between threads and use `TaskDelivery` to settle promises on the event loop.
- Preserve the existing order of `nextTick`, QuickJS jobs, ready I/O, immediates, and timers. Keep microtask checkpoints at ESM entry and after each JS callback. A pending Promise or a handle marked with `unref()` must never keep the process alive on its own.
- When changing file handles, sockets, timers, or child processes, cover success, failure, cancellation, closure, `ref()`, `unref()`, and process exit. Prefer temporary files, loopback networking, and local child processes.

## Formatting

- After changing runtime code, run `./scripts/format.sh` from the repository root to apply formatting. Run `./scripts/format.sh --check` before committing to check formatting without writing changes. Use `nix develop path:./nix` to access the tools.
- Use rustfmt (`rustfmt.toml`) for Rust, Prettier (`.prettierrc.json`) for `src/js/**/*.js` and `tests/*.mjs`, and clang-format (`.clang-format`) for C++ in `src/native/intl/`.
- Preserve the original formatting of the embedded third-party code in `src/js/web_streams.js` and the contents of `vendor/`, `fixtures/`, and `tests/fixtures/`. When changing formatting rules, update the corresponding configuration and development documentation together.

## Verification

Run commands from the repository root. Enter the development environment with `nix develop path:./nix`. See `docs/content/en/docs/development.mdx` for the toolchain and native dependencies. Choose checks based on the scope of the change. Run focused tests first, then expand coverage.

```sh
./scripts/format.sh --check
cargo test --test cli repl_eval
cargo test --test cli builtins::native_builtin_facades_and_lazy_loading
cargo test
git diff --check
```

For CLI changes, cover the argument boundary, stdin, `-e`, `-p`, the fresh context per prompt line and `--test` discovery as applicable. Keep transformed `njx run` entries read-only in the project. Pipe source to `nanojs --deps-dir DIR --entry-path PATH -` and preserve the original path and arguments. After building the workspace, run `bash tests/njx_commands.sh` and `bash tests/njx_readonly.sh`.

When changing internal ES modules, the loader, or the build process, verify both source and bytecode modes. The following commands select the modes explicitly. The first command can replace the default test run above.

```sh
NANOJS_BYTECODE=0 cargo test
NANOJS_BYTECODE=1 cargo test
cargo build --release
NANOJS=./target/release/nanojs bash tests/esbuild_acceptance.sh
```

When changing feature gates, shared primitives, or startup order, test with all features disabled and with the combinations below. The earlier `cargo test` covers the default build.

```sh
cargo test --no-default-features
for features in async-io std-api winter-tc wasm node node,async-io; do
    cargo test --no-default-features --features "$features" || exit 1
done
```

For comparisons with Node 24 on Linux, first build in release mode with default features, then run `node tests/node_builtin_parity.mjs ./target/release/nanojs`. The script checks public names, object identity, namespaces, and export types for the current catalog. It allows extensions documented in the README. Test method behavior, error codes, and event ordering separately.
