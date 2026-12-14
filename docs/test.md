# `node:test`

Built-in TAP 13 test runner with subtests, lifecycle hooks, mocks, virtual timers, and snapshots. Ships with the `node` feature and requires the `node:` prefix.

## Quick start

Save as `monitor.test.mjs` and run it directly:

```js
import test from "node:test";

function isHealthy(status) {
  return status >= 200 && status < 300;
}

test("2xx responses are healthy", (t) => {
  t.assert.equal(isHealthy(204), true);
});

test("5xx responses are unhealthy", (t) => {
  t.assert.equal(isHealthy(503), false);
});
```

```sh
nanojs monitor.test.mjs
```

Failing assertions print TAP diagnostics and exit with code `1`.

## Suites, subtests & hooks

Group cases with `describe` / `suite`, add cases with `it` / `test`, and nest subtests with `t.test()`:

```js
import { describe, it } from "node:test";

describe("retry policy", () => {
  it("backs off exponentially", (t) => {
    const delay = (attempt) => 100 * 2 ** attempt;
    t.assert.equal(delay(2), 400);
  });
  it.todo("caps delay after max attempts");
});
```

- **Hooks**: `before`, `after`, `beforeEach`, `afterEach` (and per-test `t.beforeEach`, `t.afterEach`, `t.after`). Static skips bypass hooks. A runtime `t.skip()` still runs cleanup hooks.
- **Modifiers**: `skip`, `todo`, `only`, and `expectFailure` work on both `test` and `describe`.
- **Test context**: `t.name`, `t.fullName`, `t.filePath`, `t.tags`, `t.diagnostic(msg)`, `t.skip()`, `t.todo()`, `t.plan(n)`, `t.waitFor(fn)`, `t.assert`, `t.mock`, `t.signal`, and `getTestContext()`.

`t.waitFor(fn, { interval, timeout })` retries after a thrown error or rejected promise. It returns the first successful result. The deadline also applies to pending promises. The last failure is available as `error.cause` on timeout.

## Mocks & virtual timers

Simulate time without sleeping:

```js
import test, { mock } from "node:test";

test("schedules a retry", (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  let retries = 0;
  setTimeout(() => retries++, 1000);
  mock.timers.tick(1000);
  t.assert.equal(retries, 1);
});
```

- **Virtual clock**: `enable()`, `disable()`, `reset()`, `tick(ms)`, and `runAll()`.
- **Mocking**: `mock.fn()`, `mock.method()`, `mock.getter()`, `mock.setter()`, and `mock.property()`. Mocks and timers auto-restore after each test (or call `mock.restoreAll()` / `mock.reset()` manually).

## Snapshots & custom assertions

Use `t.assert.snapshot(value)` to compare against `<entry>.snapshot` (Node's `exports[...]` format), or `t.assert.fileSnapshot(value, path)` for a specific file:

```sh
nanojs --test-update-snapshots monitor.test.mjs
nanojs monitor.test.mjs
```

- Customize snapshot resolution and formatting with `snapshot.setResolveSnapshotPath()` and `snapshot.setDefaultSnapshotSerializers()`.
- Register test-scoped custom assertions with `test.assert.register(name, fn)` (leaves `node:assert` untouched).

## Programmatic runs & CLI

- Importing `node:test` has no side effects until a test, suite, or hook is registered.
- Run a single file explicitly with `nanojs --test monitor.test.mjs`. For `.js` files, CommonJS syntax (`require`, `module.exports`) is detected automatically.
- `run()` returns a `Readable` stream emitting `test:pass`, `test:fail`, `test:skip`, `test:todo`, and `test:summary` events.
- With `async-io`, `run({ files: ["case.cjs", "monitor.test.mjs"] })` spawns a separate nanojs process per file sequentially and streams file-level enqueue, stdout/stderr, pass/fail, and summary events.

## Options & scope

- Signatures: `test(fn)`, `test(options, fn)`, and `test(name, options, fn)` (`options.name` and `options.fn` take precedence).
- Supports numeric `plan`, positive finite `timeout`, and external `signal` cancellation. Pending tests left open when the event loop drains fail with exit code `1`.
- Suites execute serially. Auto-discovery, watch mode, code coverage, sharding, named reporters, and nested `run({ files })` calls are not included.
