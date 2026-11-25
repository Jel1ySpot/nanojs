import test, {
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  it,
  skip,
  suite,
  test as namedTest,
  todo,
} from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cjs = require('node:test');
assert.equal(typeof test, 'function');
assert.equal(typeof describe, 'function');
assert.equal(typeof it, 'function');
assert.equal(typeof suite, 'function');
assert.equal(typeof skip, 'function');
assert.equal(typeof todo, 'function');
assert.equal(namedTest, test);
assert.equal(cjs, test);
assert.equal(cjs.test, test);
assert.equal(cjs.describe, describe);
assert.equal(cjs.default, undefined);
cjs('registers through the CommonJS callable export', () => {
  assert.equal(cjs, test);
});

const order = [];
let globalBefore = 0;
let globalAfter = 0;

before(async () => {
  globalBefore += 1;
  order.push('global-before');
  await Promise.resolve();
});
after(() => {
  globalAfter += 1;
  order.push('global-after');
});

describe('lifecycle', () => {
  before(() => order.push('suite-before'));
  beforeEach(async () => {
    order.push('before-each');
    await Promise.resolve();
  });
  afterEach(() => order.push('after-each'));
  after(() => order.push('suite-after'));

  it('runs hooks around a test', async (t) => {
    assert.equal(t.name, 'runs hooks around a test');
    assert.equal(typeof t.assert.equal, 'function');
    t.diagnostic('lifecycle diagnostic');
    order.push('test-body');
    await Promise.resolve();
  });

  it('supports nested subtests', async (t) => {
    await t.test('child test', async (childContext) => {
      childContext.diagnostic('child diagnostic');
      assert.equal(childContext.name, 'child test');
      await Promise.resolve();
    });
  });

  it.skip('skips a test without running it', () => {
    throw new Error('skipped test must not run');
  });

  it.todo('records a todo even when it fails', () => {
    throw new Error('todo failure is expected');
  });
});

test('lifecycle order is deterministic', () => {
  assert.deepEqual(order, [
    'global-before',
    'suite-before',
    'before-each',
    'test-body',
    'after-each',
    'before-each',
    'before-each',
    'after-each',
    'after-each',
    'before-each',
    'after-each',
    'suite-after',
  ]);
});

test('global hooks ran once', () => {
  assert.equal(globalBefore, 1);
});

test('test context skip and todo', async (t) => {
  await t.test('nested skip', (nested) => nested.skip('nested skip reason'));
  await t.test('nested todo', (nested) => nested.todo('nested todo reason'));
  t.diagnostic('after nested tests');
});

describe.skip('skipped suite', () => {
  throw new Error('skipped suite callback must not run');
});

describe.todo('todo suite');

test.skip('standalone skip', () => {
  throw new Error('standalone skip must not run');
});

test.todo('standalone todo');

test('assertions from node:assert are available', () => {
  assert.throws(() => {
    throw new TypeError('expected');
  }, TypeError);
});

process.stdout.write('node-test-ok\n');
