# node:test

Use `node:test` to check a function, group related cases, or simulate time.
It ships with the `node` feature. Save this example as `monitor.test.mjs`.

```js
import test from "node:test";

function isHealthy(status) {
  return status >= 200 && status < 300;
}

test("a successful response is healthy", (t) => {
  t.assert.equal(isHealthy(204), true);
});

test("an unavailable service is unhealthy", (t) => {
  t.assert.equal(isHealthy(503), false);
});
```

Run the file like any other script.

```sh
nanojs monitor.test.mjs
```

You should see two passes in the TAP 13 report. Change the second assertion
to expect `true` and run it again. The report identifies the failing case
and the process exits with status 1.

## Group related cases

Use `describe` (or `suite`) to group tests. Use `it` inside a suite or
`t.test()` inside a test to register a subtest.

```js
import { describe, it } from "node:test";

describe("retry policy", () => {
  it("waits longer after each failure", (t) => {
    const delay = attempt => 100 * 2 ** attempt;
    t.assert.equal(delay(2), 400);
  });
  it.todo("stop retrying after the last attempt");
});
```

Use `before` and `after` for suite setup and cleanup. Use `beforeEach` and
`afterEach` for each case, including nested subtests and todo cases.
Skipped tests bypass hooks. The runner supports `skip`, `todo`, `only` and
`expectFailure`, including modifiers on test and describe.

Call `t.diagnostic(message)` to include a note in the report. You can read
`t.name`, call `t.skip()` or `t.todo()`, and access assertions through
`t.assert`. A helper can call `getTestContext()` during a test or hook.
It returns `undefined` outside those callbacks.

## Simulate time

Use a virtual clock to test a delay without waiting for it.

```js
import test, { mock } from "node:test";

test("schedule a retry", (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  let retries = 0;
  setTimeout(() => retries++, 1000);
  mock.timers.tick(1000);
  t.assert.equal(retries, 1);
});
```

Use `tick(ms)` to advance time or `runAll()` to drain the virtual queue.
You can also call `disable()` or `reset()`. The clock does not reproduce
nested event loop phases or the ordering of microtasks and next ticks.

Mock functions with `mock.fn()`, or replace an object's `method`, `getter`,
`setter` or `property`. The runner restores mocks and timers after each
test. For earlier cleanup, use `mock.restoreAll()` or `mock.reset()`.

## Save snapshots

Call `t.assert.snapshot(value)` inside a test. Run the command below once
to create the expected output, then run normally to compare against it.

```sh
nanojs --test-update-snapshots monitor.test.mjs
nanojs monitor.test.mjs
```

The default file is `<entry>.snapshot` and uses Node's `exports[...]`
format. To choose an exact filename use `t.assert.fileSnapshot(value, file)`.
The runner writes the serialized value directly to that path.

Customize paths with `snapshot.setResolveSnapshotPath()` and register
string-returning serializers with `snapshot.setDefaultSnapshotSerializers()`.
Use `test.assert.register(name, fn)` for custom assertions. These additions
leave `node:assert` unchanged.

## Collect results

Importing the module is silent. Registering a test, suite or hook starts the
runner. For a custom reporter, call `run()` to get a Readable stream of
`test:pass`, `test:fail`, `test:skip`, `test:todo` and `test:summary` records.

The runner builds its test tree synchronously in the current process.
Run each entry explicitly. File discovery, watch mode, coverage, sharding,
named reporters, process isolation and event loop resets are unavailable.
The options `concurrency`, `timeout`, `plan` and `signal` have no effect.
