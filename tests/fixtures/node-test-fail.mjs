import test, { beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';

test('first failure', () => {
  assert.equal(1, 2);
});

test('later test still runs', () => {
  process.stdout.write('after-failure-ran\n');
  assert.equal(2 + 2, 4);
});

describe('hook failure', () => {
  beforeEach(() => {
    throw new Error('beforeEach failed on purpose');
  });

  test('does not run after a failing beforeEach', () => {
    throw new Error('test body must not run');
  });
});

describe('nested failure propagation', () => {
  test('parent fails when a subtest fails', async (t) => {
    await t.test('child fails', () => {
      assert.fail('nested assertion failure');
    });
  });
});

test('later suite runs after a failed suite', () => {
  assert.equal(typeof test, 'function');
});
