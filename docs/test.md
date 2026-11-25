# `node:test` subset

`nanojs` implements a synchronous-tree test runner that mirrors Node's
observable TAP behavior for the features listed here. The module is a normal
built-in: `require("node:test")`, `import * as test from "node:test"`, and
`import test from "node:test"` all resolve to the same registry object, with
the ESM default export set to the `test` function (matching Node).

## Supported

- `test`, `describe`, `it`, `suite`, `skip`, `todo`, `only`, and
  `expectFailure`, including the `describe`/`test` modifier forms.
- Top-level tests, nested suites, and nested subtests created with
  `t.test()`.
- `before`, `after`, `beforeEach`, and `afterEach` hooks. Suite hooks wrap the
  suite's tests; per-test hooks run for nested subtests (parent and child) and
  for `todo` tests. Skipped tests do not run hooks.
- Test contexts expose `name`, `assert`, `diagnostic()`, `test()`,
  `skip()`, and `todo()`.
- `getTestContext()` returns the active context while a test body or hook is
  running, and `undefined` everywhere else.
- TAP version 13 output with failure diagnostics, `1..N`, and pass/fail/
  skipped/todo counts. A failing test sets `process.exitCode` to 1.
- `test.assert` is a `node:assert` facade that adds `register(name, fn)`,
  `snapshot(value)`, and `fileSnapshot(value, file)` without mutating the
  `node:assert` module.
- `mock` provides `fn`, `method`, `getter`, `setter`, `property`, `reset`, and
  `restoreAll`, plus a virtual `mock.timers` with `enable`, `disable`, `reset`,
  `tick`, and `runAll`. Mocks and fake timers are restored after each test.
- `snapshot` provides `setDefaultSnapshotSerializers` and
  `setResolveSnapshotPath`. Snapshot files use Node's `exports[...]`
  JavaScript format next to the entry file. `t.assert.fileSnapshot(value, file)`
  writes the serialized value directly to the given `file` path without
  appending `.snapshot`, matching Node. Run with
  `--test-update-snapshots` to create or update missing entries.
- `run()` returns a Readable reporter stream. It emits `test:pass`,
  `test:fail`, `test:skip`, `test:todo`, and `test:summary` objects for the
  tests registered in the entry module.
- The runner starts on the first test/suite/hook registration; merely
  importing `node:test` does not print a TAP report.

## Not implemented

- `concurrency`, `timeout`, `plan`, and `signal` options are accepted but
  ignored.
- File discovery, coverage, watch mode, sharding, reporters selected by name,
  and isolated test processes. `run()` only reports the tests already
  registered in the current process.
- `mock.timers` advances a single-threaded virtual queue; it does not emulate
  nested event-loop phases, `queueMicrotask`, or `process.nextTick` ordering.
- Snapshot serializers must return a string; custom file-level snapshot
  path resolution replaces the default `<entry>.snapshot` naming.
- Event-loop reset between tests.
