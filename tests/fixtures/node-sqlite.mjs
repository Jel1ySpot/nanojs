import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';
import sqliteDefault, {
  DatabaseSync,
  StatementSync,
  Session,
  backup,
  constants,
} from 'node:sqlite';
import * as sqliteNamespace from 'node:sqlite';

const require = createRequire(import.meta.url);
const cjs = require('node:sqlite');
const directory = dirname(fileURLToPath(import.meta.url));
const databasePath = join(directory, 'fixture-' + process.pid + '.sqlite');
const backupPath = join(directory, 'fixture-backup-' + process.pid + '.sqlite');

assert.equal(sqliteDefault.DatabaseSync, DatabaseSync);
assert.equal(sqliteNamespace.DatabaseSync, DatabaseSync);
assert.equal(cjs.DatabaseSync, DatabaseSync);
assert.equal(cjs.StatementSync, StatementSync);
assert.equal(cjs.Session, Session);
assert.equal(cjs.backup, backup);
assert.equal(constants.SQLITE_OK, 0);
assert.equal(typeof constants.SQLITE_SELECT, 'number');
for (const name of [
  'aggregate',
  'applyChangeset',
  'createSession',
  'createTagStore',
  'deserialize',
  'enableDefensive',
  'enableLoadExtension',
  'function',
  'loadExtension',
  'serialize',
  'setAuthorizer',
]) {
  assert.equal(typeof DatabaseSync.prototype[name], 'function', name);
}
for (const name of ['changeset', 'patchset', 'close']) {
  assert.equal(typeof Session.prototype[name], 'function', name);
}

const db = new DatabaseSync(':memory:');
assert.deepEqual(Object.getOwnPropertyDescriptor(process.versions, 'sqlite'), {
  value: db.prepare('SELECT sqlite_version() AS version').get().version,
  writable: false,
  enumerable: true,
  configurable: true,
});
assert.equal(db.isOpen, true);
assert.equal(db.isTransaction, false);
assert.equal(db.location(), null);
assert.ok(db instanceof DatabaseSync);
assert.equal(db.prepare('SELECT 1 AS value').run().changes, 0);

db.exec(`
  CREATE TABLE parent (id INTEGER PRIMARY KEY, label TEXT NOT NULL UNIQUE);
  CREATE TABLE returning_test (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE child (
    id INTEGER PRIMARY KEY,
    parent_id INTEGER NOT NULL REFERENCES parent(id),
    payload BLOB,
    amount REAL,
    note TEXT
  );
`);
db.exec("INSERT INTO parent (label) VALUES ('one')");

const insert = db.prepare(
  'INSERT INTO child (parent_id, payload, amount, note) VALUES (:parent_id, :payload, :amount, :note)',
);
const inserted = insert.run({
  parent_id: 1,
  payload: Buffer.from([0, 1, 2, 255]),
  amount: 2.5,
  note: null,
});
assert.deepEqual(inserted, { changes: 1, lastInsertRowid: 1 });

const positional = db.prepare(
  'INSERT INTO child (parent_id, payload, amount, note) VALUES (?, ?, ?, ?)',
);
assert.deepEqual(positional.run(1, new Uint8Array([9, 8]), 7, 'positional'), {
  changes: 1,
  lastInsertRowid: 2,
});
assert.deepEqual(positional.run(1, Buffer.alloc(0), 0, 'empty'), {
  changes: 1,
  lastInsertRowid: 3,
});

const row = db.prepare('SELECT id, payload, amount, note FROM child WHERE id = ?').get(1);
assert.equal(Object.getPrototypeOf(row), null);
assert.equal(row.id, 1);
assert.ok(row.payload instanceof Uint8Array);
assert.deepEqual(Array.from(row.payload), [0, 1, 2, 255]);
assert.equal(row.amount, 2.5);
assert.equal(row.note, null);

const rows = db.prepare('SELECT id FROM child ORDER BY id').all();
assert.deepEqual(rows.map((item) => item.id), [1, 2, 3]);
assert.deepEqual(Array.from(db.prepare('SELECT id FROM child ORDER BY id DESC LIMIT 2').iterate()).map((item) => item.id), [3, 2]);
assert.equal(db.prepare('SELECT id FROM child WHERE id = 999').get(), undefined);

const columns = db.prepare('SELECT id, parent_id, payload FROM child').columns();
assert.deepEqual(columns, [
  Object.assign(Object.create(null), { column: 'id', database: 'main', name: 'id', table: 'child', type: 'INTEGER' }),
  Object.assign(Object.create(null), { column: 'parent_id', database: 'main', name: 'parent_id', table: 'child', type: 'INTEGER' }),
  Object.assign(Object.create(null), { column: 'payload', database: 'main', name: 'payload', table: 'child', type: 'BLOB' }),
]);
assert.deepEqual(db.prepare('SELECT 1 AS duplicated, 2 AS duplicated').get(), Object.assign(Object.create(null), { duplicated: 2 }));

const big = db.prepare('SELECT ? AS value');
assert.equal(big.get(9007199254740991n).value, 9007199254740991);
big.setReadBigInts(true);
assert.equal(big.get(9223372036854775807n).value, 9223372036854775807n);
big.setReadBigInts(false);
assert.throws(() => big.get(9223372036854775807n), (error) => error.code === 'ERR_OUT_OF_RANGE');

const named = db.prepare('SELECT :left AS left_value, :right AS right_value');
assert.deepEqual(named.get({ left: 1, right: 2 }), Object.assign(Object.create(null), { left_value: 1, right_value: 2 }));
assert.deepEqual(named.get({ ':left': 3, ':right': 4 }), Object.assign(Object.create(null), { left_value: 3, right_value: 4 }));
named.setAllowBareNamedParameters(false);
assert.deepEqual(named.get({ ':left': 5, ':right': 6 }), Object.assign(Object.create(null), { left_value: 5, right_value: 6 }));
assert.throws(() => named.get({ left: 5, right: 6 }), (error) => error.code === 'ERR_INVALID_STATE');
named.setAllowBareNamedParameters(true);
named.setAllowUnknownNamedParameters(true);
assert.deepEqual(named.get({ left: 7, right: 8, ignored: 9 }), Object.assign(Object.create(null), { left_value: 7, right_value: 8 }));
named.setAllowUnknownNamedParameters(false);
assert.throws(() => named.get({ left: 7, right: 8, ignored: 9 }), (error) => error.code === 'ERR_INVALID_STATE');
assert.deepEqual(named.get({ left: 1 }), Object.assign(Object.create(null), { left_value: 1, right_value: null }));

const arrays = db.prepare('SELECT 1 AS a, 2 AS b');
arrays.setReturnArrays(true);
assert.deepEqual(arrays.get(), [1, 2]);
assert.deepEqual(arrays.all(), [[1, 2]]);
arrays.setReturnArrays(false);

assert.throws(() => db.prepare('SELECT ?').get(undefined), (error) => error.code === 'ERR_INVALID_ARG_TYPE');
assert.equal(db.prepare('SELECT ? AS value').get(true).value, 1);
assert.deepEqual(db.prepare('SELECT ? AS value').get(new ArrayBuffer(3)).value, new Uint8Array(3));

assert.equal(db.prepare('SELECT 1').run().changes, 1);
const returning = db.prepare(
  'INSERT INTO returning_test (value) VALUES (?) RETURNING id, value',
);
const returned = returning.run('once');
assert.equal(returned.changes, 1);
assert.equal(
  db.prepare('SELECT count(*) AS count FROM returning_test').get().count,
  1,
);
assert.throws(
  () => db.prepare('INSERT INTO parent (label) VALUES (?)').run('one'),
  (error) => error.code === 'ERR_SQLITE_ERROR' && /UNIQUE|constraint/i.test(error.message),
);

db.exec('BEGIN');
assert.equal(db.isTransaction, true);
db.exec("INSERT INTO parent (label) VALUES ('rollback')");
db.exec('ROLLBACK');
assert.equal(db.isTransaction, false);
assert.equal(db.prepare('SELECT count(*) AS count FROM parent').get().count, 1);

db.exec('BEGIN');
db.exec("INSERT INTO parent (label) VALUES ('commit')");
db.exec('COMMIT');
assert.equal(db.prepare('SELECT count(*) AS count FROM parent').get().count, 2);

assert.throws(() => db.prepare('SELECT missing FROM nowhere'), (error) => error.code === 'ERR_SQLITE_ERROR');
assert.throws(() => db.prepare('SELECT 1; SELECT 2'), (error) => error.code === 'ERR_SQLITE_ERROR');

const closedStatement = db.prepare('SELECT 1 AS value');
db.close();
assert.equal(db.isOpen, false);
assert.throws(() => db.close(), (error) => error.code === 'ERR_INVALID_STATE');
assert.throws(() => db.prepare('SELECT 1'), (error) => error.code === 'ERR_INVALID_STATE');
assert.throws(() => closedStatement.get(), (error) => error.code === 'ERR_INVALID_STATE');

const reopened = new DatabaseSync(databasePath);
reopened.exec('CREATE TABLE stored (id INTEGER PRIMARY KEY, blob BLOB)');
const stored = reopened.prepare('INSERT INTO stored (blob) VALUES (?)');
stored.run(new Uint8Array([1, 2, 3, 4]));
assert.equal(reopened.location(), databasePath);
reopened.close();

const readOnly = new DatabaseSync(databasePath, { readOnly: true });
assert.equal(readOnly.prepare('SELECT count(*) AS count FROM stored').get().count, 1);
assert.throws(() => readOnly.exec('CREATE TABLE nope (x)'), (error) => error.code === 'ERR_SQLITE_ERROR');
readOnly.close();

const lazy = new DatabaseSync(databasePath, { open: false });
assert.equal(lazy.isOpen, false);
assert.throws(() => lazy.exec('SELECT 1'), (error) => error.code === 'ERR_INVALID_STATE');
lazy.open();
assert.equal(lazy.isOpen, true);
assert.equal(lazy.prepare('SELECT count(*) AS count FROM stored').get().count, 1);
lazy.close();

const foreignKeys = new DatabaseSync(':memory:');
assert.equal(foreignKeys.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
foreignKeys.close();
foreignKeys.open();
assert.equal(foreignKeys.isOpen, true);
foreignKeys.close();
const noForeignKeys = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
assert.equal(noForeignKeys.prepare('PRAGMA foreign_keys').get().foreign_keys, 0);
noForeignKeys.close();

const statementClosed = new DatabaseSync(':memory:');
const closable = statementClosed.prepare('SELECT 1');
closable.close();
assert.throws(() => closable.get(), (error) => error.code === 'ERR_INVALID_STATE');
statementClosed.close();

const functions = new DatabaseSync(':memory:');
functions.function('uadd', (left, right) => left + right);
assert.equal(functions.prepare('SELECT uadd(2, 3) AS value').get().value, 5);
functions.function('uargs', { varargs: true }, (...values) => values.length);
assert.equal(functions.prepare('SELECT uargs(1, 2, 3) AS value').get().value, 3);
functions.function('uthrow', () => {
  throw new Error('function boom');
});
assert.throws(() => functions.prepare('SELECT uthrow()').get(), /function boom/);
functions.function('uinvalid', () => ({ invalid: true }));
assert.throws(
  () => functions.prepare('SELECT uinvalid()').get(),
  (error) => error.code === 'ERR_SQLITE_ERROR' && /cannot be converted/.test(error.message),
);

functions.exec('CREATE TABLE aggregate_source (value INTEGER)');
functions.exec('INSERT INTO aggregate_source VALUES (1), (2), (3)');
functions.aggregate('usum', {
  start: 0,
  step: (total, value) => total + value,
});
assert.equal(functions.prepare('SELECT usum(value) AS total FROM aggregate_source').get().total, 6);
functions.aggregate('utext', {
  start: 0,
  step: (total, value) => total + value,
  result: (total) => String(total),
});
assert.equal(functions.prepare('SELECT utext(value) AS total FROM aggregate_source').get().total, '6');
functions.aggregate('uwindow', {
  start: 0,
  step: (total, value) => total + value,
  result: (total) => total,
  inverse: (total, value) => total - value,
});
assert.deepEqual(
  functions
    .prepare('SELECT uwindow(value) OVER (ORDER BY value) AS total FROM aggregate_source')
    .all()
    .map((row) => row.total),
  [1, 3, 6],
);

const tags = functions.createTagStore(2);
assert.equal(tags.db, functions);
assert.equal(tags.capacity, 2);
assert.equal(tags.size, 0);
assert.deepEqual(tags.run`INSERT INTO aggregate_source VALUES (${4})`, {
  changes: 1,
  lastInsertRowid: 4,
});
assert.deepEqual(
  tags.get`SELECT value FROM aggregate_source WHERE value = ${4}`,
  Object.assign(Object.create(null), { value: 4 }),
);
assert.deepEqual(
  tags.all`SELECT value FROM aggregate_source ORDER BY value`.map((row) => row.value),
  [1, 2, 3, 4],
);
assert.deepEqual(
  Array.from(tags.iterate`SELECT value FROM aggregate_source ORDER BY value`).map((row) => row.value),
  [1, 2, 3, 4],
);
assert.equal(tags.size, 2);
tags.clear();
assert.equal(tags.size, 0);

functions.setAuthorizer((action) =>
  action === constants.SQLITE_CREATE_TABLE ? constants.SQLITE_DENY : constants.SQLITE_OK,
);
assert.throws(
  () => functions.exec('CREATE TABLE blocked (id INTEGER)'),
  (error) => error.code === 'ERR_SQLITE_ERROR',
);
functions.setAuthorizer(null);
functions.exec('CREATE TABLE authorized (id INTEGER)');
functions.close();

const serializedSource = new DatabaseSync(':memory:');
serializedSource.exec('CREATE TABLE serialized (key INTEGER PRIMARY KEY, value TEXT)');
serializedSource.exec("INSERT INTO serialized VALUES (1, 'hello')");
const serialized = serializedSource.serialize();
assert.ok(serialized instanceof Uint8Array);
const serializedTarget = new DatabaseSync(':memory:');
serializedTarget.deserialize(serialized);
assert.deepEqual(
  serializedTarget.prepare('SELECT value FROM serialized').get(),
  Object.assign(Object.create(null), { value: 'hello' }),
);
serializedTarget.close();
serializedSource.close();

const sessionSource = new DatabaseSync(':memory:');
const sessionTarget = new DatabaseSync(':memory:');
sessionSource.exec('CREATE TABLE session_data (key INTEGER PRIMARY KEY, value TEXT)');
sessionTarget.exec('CREATE TABLE session_data (key INTEGER PRIMARY KEY, value TEXT)');
sessionSource.prepare('INSERT INTO session_data VALUES (?, ?)').run(1, 'one');
const session = sessionSource.createSession();
assert.ok(session instanceof Session);
sessionSource.prepare('INSERT INTO session_data VALUES (?, ?)').run(2, 'two');
const changeset = session.changeset();
assert.ok(changeset instanceof Uint8Array);
assert.equal(sessionTarget.applyChangeset(changeset), true);
assert.deepEqual(
  sessionTarget.prepare('SELECT key, value FROM session_data ORDER BY key').all().map((row) => [row.key, row.value]),
  [[2, 'two']],
);
const patchset = session.patchset();
assert.ok(patchset instanceof Uint8Array);
session.close();
assert.throws(() => session.close(), (error) => error.code === 'ERR_INVALID_STATE');
assert.throws(() => session.changeset(), (error) => error.code === 'ERR_INVALID_STATE');
sessionSource.close();
sessionTarget.close();

const sessionClosedByDatabase = new DatabaseSync(':memory:');
const databaseClosedSession = sessionClosedByDatabase.createSession();
sessionClosedByDatabase.close();
assert.throws(() => databaseClosedSession.changeset(), (error) => error.code === 'ERR_INVALID_STATE');
assert.throws(() => databaseClosedSession.close(), (error) => error.code === 'ERR_INVALID_STATE');

const backupSource = new DatabaseSync(':memory:');
backupSource.exec('CREATE TABLE backup_source (value TEXT)');
backupSource.exec("INSERT INTO backup_source VALUES ('copied')");
let progressCalls = 0;
const backedUpPages = await backup(backupSource, backupPath, {
  rate: 1,
  progress: ({ totalPages, remainingPages }) => {
    progressCalls += 1;
    assert.equal(typeof totalPages, 'number');
    assert.equal(typeof remainingPages, 'number');
  },
});
assert.ok(backedUpPages > 0);
assert.ok(progressCalls > 0);
backupSource.close();
const backupTarget = new DatabaseSync(backupPath);
assert.deepEqual(
  backupTarget.prepare('SELECT value FROM backup_source').get(),
  Object.assign(Object.create(null), { value: 'copied' }),
);
backupTarget.close();

const extensionDisabled = new DatabaseSync(':memory:');
extensionDisabled.enableLoadExtension(false);
assert.throws(
  () => extensionDisabled.enableLoadExtension(true),
  (error) => error.code === 'ERR_INVALID_STATE',
);
assert.throws(
  () => extensionDisabled.loadExtension('/nonexistent'),
  (error) => error.code === 'ERR_INVALID_STATE',
);
extensionDisabled.enableDefensive(true);
extensionDisabled.enableDefensive(false);
extensionDisabled.close();

const extensionEnabled = new DatabaseSync(':memory:', { allowExtension: true });
extensionEnabled.enableLoadExtension(false);
assert.throws(
  () => extensionEnabled.loadExtension('/nonexistent'),
  (error) => error.code === 'ERR_INVALID_STATE',
);
extensionEnabled.enableLoadExtension(true);
assert.throws(
  () => extensionEnabled.loadExtension('/nonexistent'),
  (error) => error.code === 'ERR_LOAD_SQLITE_EXTENSION',
);
extensionEnabled.close();

rmSync(databasePath, { force: true });
rmSync(backupPath, { force: true });
process.stdout.write('node-sqlite-ok\n');
