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

Do not treat a 100% upstream Node test pass rate as a goal. Drawing on how non-Node runtimes (Deno's per-file/per-OS `reason` configs and Bun's engine/harness boundary tracking) manage upstream Node suites, classify every failure into one of five root-cause categories before deciding whether to change runtime code:

1. **Runtime or API bug**: An implemented API produces wrong error codes, argument validation, semantics, unhandled-rejection or exit-code handling, resource/subprocess cleanup leaks, leaked native type errors, crashes, or `TypeError: not a function` for an unimplemented platform entry point. Fix the root cause in the owning layer.
2. **Engine or runtime architectural defect**: The failure exposes a structural limitation in vendored QuickJS, the `rquickjs` boundary, the custom `async-io` event loop, or realm/worker lifecycle rather than an isolated JS/Rust API bug. Do not apply a JS-layer workaround; follow the diagnostic and escalation process below.
3. **Unimplemented platform capability**: A supported cross-platform API lacks an implementation on the current OS (for example, Windows IPC, Unix domain sockets, or file watching). Track and implement it cleanly in its subsystem; until implemented, report an explicit unsupported error instead of returning placeholder success or leaving broken call paths.
4. **Intentional divergence**: Behavior dictated by engine architecture (QuickJS vs V8), honest runtime metadata, platform-inherent semantics (such as Windows ACLs, paths, or signals vs POSIX), or upstream test assumptions (such as Node branding, manpage checks, or Node test-runner internals). Never add runtime workarounds to satisfy these tests.
5. **Host environment or timing dependency**: Failures caused by external host tools, local OS privileges, CI sandbox limits, or upstream timing/memory assumptions rather than runtime behavior. Keep the runtime unchanged and document the environment requirement.

Follow strict attribution boundaries in `tests/node-suite/` so `passed`, `failed`, `ignored`, `skipped`, and overlay counts stay honest and actionable:

- **Upstream skips (`skipped`)**: Tests that self-skip through the upstream harness (`1..0 # skip`, platform guards, or optional disabled capabilities such as QUIC). Keep them reported separately; never count skips as passes or use skips to mask failures.
- **Static exclusions (`ignored`)**: Limit static exclusions to structurally inapplicable categories: `private API` (`--expose-internals`, `internalBinding()`, `process.binding()`, `node:internal/*`), `V8-specific` (V8 CLI flags, heap snapshots/profilers, `inspector`, `trace_events`), and `legacy API` (deprecations, `domain`, `sys`, `_stream_*`, `node-gyp` C++ addons). Keep patterns narrow and justified; never exclude tests to hide bugs, missing platform implementations, timeouts, or wording mismatches.
- **Expected-divergence overlays**: Record intentional divergences in a dedicated per-file overlay rather than weakening runtime honesty or expanding static exclusions. Like Deno's per-OS config entries, each overlay must target a single file and record the platform scope, category, and technical rationale—and must also include a positive verification check on the actual exit status or output so unrelated regressions still fail. Report overlay matches separately from `passed` and `ignored`.
- **Accountable failures (`failed`)**: Every remaining `failed` test must stay visible and map to a documented, reproducible root cause (API bug, architectural defect, missing OS capability, lifecycle/isolation defect, or host constraint).

### Diagnosing QuickJS architectural defects and escalating design decisions

Distinguish local API bugs from structural engine or runtime limits before writing code. A failure usually points to an architectural defect when it hits one of these seams:

- **Memory and GC model**: QuickJS uses reference counting with a cycle collector rather than V8's generational/tracing GC. Failures tied to weak-reference or `FinalizationRegistry` timing, heap-space statistics, OOM recovery callbacks, or external memory pressure reflect an engine boundary.
- **Single-threaded runtime and job queue**: QuickJS `JSRuntime` is single-threaded and non-`Send`, with a shared FIFO job queue. Cross-realm `vm` microtask isolation, worker interrupt/termination semantics, `SharedArrayBuffer`/`Atomics` wait behavior, and re-entrant native hooks (such as `JS_SetPromiseHook` main-realm limits) are engine-level concerns.
- **Module, realm, and introspection model**: QuickJS `JSModuleDef` linking, synchronous vs async evaluation, cross-realm prototypes and error identity, stack-trace capture and source/column fidelity, and `JS_WriteObject` serialization vs V8 wire format live at the engine boundary.
- **Event loop, FFI, and OS layer**: Phase ordering in the custom `async-io` loop (without Tokio or libuv), handle `ref()`/`unref()` and close-callback semantics, Windows handle/IOCP vs POSIX FD/IPC abstractions, and GC-to-I/O lifetime coupling belong to `src/engine/` and `src/native/`.

Treat the following patterns as hack-fix red flags—stop immediately if a proposed fix relies on them:

- Regex-parsing stack traces or error messages to infer caller, realm, or engine state.
- Globally monkey-patching built-in prototypes (`Promise`, `Error`, `ArrayBuffer`, `Object`) or wrapping native methods in ways that break across `vm` realms, workers, or spec invariants.
- Adding timers, polling loops, or sleep retries to paper over missing event-loop, I/O, or GC hooks.
- Duplicating QuickJS or Rust-owned state in JS where it can drift across realms, workers, or native callbacks.
- Special-casing test files, flags, or packages, or fabricating V8/Node invariants (fake heap stats, silent no-op flags, fake wire versions, or swallowed exceptions).
- Rewriting QuickJS native error wording, parser phrasing, or stack-frame formatting to match V8 strings, or adding fields to hot engine structs (`JSObject`, `JSStackFrame`, `JSFunctionBytecode`) for single-API diagnostics.

When a root cause requires patching vendored QuickJS C (`vendor/rquickjs-sys/quickjs/`), changing `rquickjs` FFI or `src/engine/` event-loop/realm invariants, redesigning a cross-platform `src/native/` subsystem, or accepting a new class of intentional divergence, **do not hack around it and do not unilaterally execute an invasive redesign**. Instead:

1. **Isolate the owning layer**: Reduce the failure to a minimal standalone reproduction and identify which layer owns the broken invariant (vendored QuickJS C, Rust engine/event loop, Rust native subsystem, JS facade, or test overlay).
2. **Design candidate architectural paths**: Compare 2–3 concrete options:
   - *Engine or subsystem extension*: Add a minimal, general-purpose primitive in vendored QuickJS C (matching existing patterns such as `njs_vm_*` or `njs_import_sync`) or refactor the owning Rust subsystem cleanly.
   - *Scoped honest boundary*: Implement the portable semantic subset cleanly and return an explicit unsupported error or honest nanojs metadata/format for the rest.
   - *Intentional divergence*: Keep the runtime unchanged and record a verified per-file overlay.
3. **Present an Architecture Decision Brief to the user and wait for approval**: Before implementing, summarize:
   - **Impact**: Affected upstream tests and real-world package/framework relevance.
   - **Architectural gap**: The exact QuickJS/runtime constraint and why a JS-layer patch would be a hack.
   - **Options and trade-offs**: QuickJS upgrade/maintenance cost, `unsafe`/refcount/exception safety, cross-platform and `--no-default-features` feature-gate impact, binary size/performance, and compatibility gain.
   - **Recommendation**: The preferred option and why, letting the user make the final architectural call.

### Vendored QuickJS patch boundaries

When an approved change touches `vendor/rquickjs-sys/quickjs/`, enforce these boundaries so upstream QuickJS upgrades remain tractable:

- **Fix semantics, not V8 wording**: Engine patches may fix spec semantics, error classes, refcounts, stack safety, or missing general-purpose embedder hooks. Never change QuickJS error message text, casing, error-value formatting, or parser diagnostics just to match V8 assertions; classify wording differences as intentional divergences in test overlays.
- **No ad-hoc parser, backtrace, or core-struct special cases**: Do not add fields to `JSObject` or other core structs for localized formatting (such as remembering a constructor name after prototype removal). Do not add brittle heuristics in the parser or `build_backtrace`—such as scanning source text backwards with `memcmp` to shift columns, special-casing keyword-named method calls, matching specific C function pointers to fabricate method prefixes, or disguising `(native)` frames as `(<anonymous>)`.
- **Single source of truth for FFI and flags**: Define every custom `NJS_EVAL_FLAG_*` bit and `njs_*` symbol once rather than scattering raw bit literals (such as `1 << 29`) or duplicate `extern "C"` declarations across crates. Avoid coupling to undocumented QuickJS internal slot layouts (such as indexing private `JSCFunctionDataRecord.data[]` slots) whenever a clean, explicit primitive is possible.
- **Keep engine patches small and isolated**: Land each QuickJS C primitive or bug fix in its own focused commit rather than bundling unrelated engine edits into large feature commits. State clearly why the behavior cannot live in the Rust or JS layer.
- **Test portable semantics in local regressions**: Regression tests in `tests/cli/` and `tests/fixtures/` should assert portable invariants (error constructor, `error.code`, source locations, isolation, and avoiding user getters/coercions) instead of pinning V8-only error text or ad-hoc engine formatting.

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

## Incremental commits

- Split multi-step work into focused, independently reviewable changes. Verify and commit each completed step before starting the next.
- Keep each commit buildable and include regression tests with the behavior they cover. Review the staged diff and leave unrelated changes untouched.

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
