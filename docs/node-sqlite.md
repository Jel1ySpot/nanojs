# node:sqlite

`nanojs` provides a synchronous SQLite facade backed by `rusqlite` with the
bundled SQLite amalgamation. The native layer is
`src/native/node_sqlite.rs`; the public classes and module object are built in
`src/js/node/sqlite.js`. No Node process, shell tool, or string-concatenated SQL
is used. Parameters are bound through SQLite's parameter API.

## Integration

`node:sqlite` is part of the existing `node` feature; no new Cargo feature is
introduced. The integrator must add:

```toml
node = [..., "dep:rusqlite"]
rusqlite = { version = "=0.43.0", default-features = false, features = ["backup", "bundled", "column_decltype", "column_metadata", "functions", "hooks", "load_extension", "serialize", "session", "window"], optional = true }
```

The `session` feature makes `libsqlite3-sys` regenerate its bindings with
`bindgen`, so a `libclang` shared library must be available at build time. The
repository's Nix development shell provides it and sets `LIBCLANG_PATH`.

The module is registered in `native::install` under `#[cfg(feature = "node")]`,
and `src/js/node/sqlite.js` boots after the native install. The alias is
`("sqlite", "node:sqlite")`; ESM exports are `DatabaseSync`, `StatementSync`,
`Session`, `constants`, `backup`, and the module object as default.

## Supported surface

### Database and statements

- `new DatabaseSync(path[, options])` with `:memory:`, file paths, and `file:`
  URIs. `location()` returns `null` for memory databases and the path otherwise.
- Options: `readOnly`, `enableForeignKeyConstraints` (default `true`),
  `timeout` (milliseconds), `open` (default `true`), `defensive` (default
  `true`), `allowExtension` (default `false`), and
  `enableDoubleQuotedStringLiterals` (default `false`). `open: false` plus
  `db.open()` is supported.
- `isOpen`, `isTransaction`, `exec`, `prepare`, `open`, `close`, and `location`.
- `StatementSync`: `run`, `get`, `all`, `iterate`, `columns`, `sourceSQL`,
  `setAllowBareNamedParameters`, `setAllowUnknownNamedParameters`,
  `setReadBigInts`, `setReturnArrays`, and `close`.
- Binding: positional `?`, named `:name`/`@name`/`$name` with bare or prefixed
  object keys, `null`, numbers, booleans (bound as 0/1), `bigint`, strings,
  `Uint8Array`/`Buffer`, and `ArrayBuffer`. `undefined` is rejected.
- Results: null-prototype row objects by default, duplicate column aliases keep
  the last value, blobs become `Uint8Array`, integers outside the JavaScript
  safe range throw `ERR_OUT_OF_RANGE` unless `setReadBigInts(true)` is used;
  `setReturnArrays(true)` returns arrays. `columns()` reports result name,
  origin column/table/database, and declared type (nulls for expressions).
- Errors carry `code` (`ERR_SQLITE_ERROR`, `ERR_INVALID_STATE`,
  `ERR_INVALID_ARG_TYPE`, `ERR_OUT_OF_RANGE`, and `ERR_LOAD_SQLITE_EXTENSION`
  for failed extension loads) and, for SQLite failures, `errcode`/`errstr`.
- `run()` steps the statement once, drains any returned rows (including
  `INSERT ... RETURNING`), and reports SQLite's connection-level change count.
  A fresh database reports `changes: 0`; a `SELECT` run after DML retains that
  DML's count, and `RETURNING` DML runs exactly once.
- Transactions are ordinary SQL (`BEGIN`/`COMMIT`/`ROLLBACK`) through `exec`.

`StatementSync` stores SQL text and re-prepares it for each result-producing
call; this preserves binding and result behavior without self-referential Rust
statement lifetimes. `iterate()` materializes `all()` and returns an array
iterator; it is not a streaming cursor.

### User-defined functions and aggregates

- `database.function(name[, options], fn)` registers a scalar function. The
  callback receives SQLite arguments (integers as numbers by default, BigInt
  with `useBigIntArguments`) and may return `null`/`undefined`, a number
  (stored as REAL, matching Node), a `bigint` (INTEGER), a string, or a binary
  value. Other return values throw `ERR_SQLITE_ERROR`. `deterministic`,
  `directOnly`, `useBigIntArguments`, and `varargs` are supported; otherwise
  the function takes `fn.length` arguments.
- `database.aggregate(name, options)` registers an aggregate. `options.start`
  is required and may be a value or a factory function, `step` is required,
  and `result` defaults to the accumulated state. Supplying `inverse` installs
  a window function; `result` is then also used for the current window value.
- JavaScript exceptions thrown from either callback are rethrown with their
  original value after SQLite unwinds the statement.

### Authorizer

`database.setAuthorizer(callback)` installs an authorizer receiving
`(actionCode, arg1, arg2, dbName, triggerOrView)` and returning
`SQLITE_OK`, `SQLITE_DENY`, or `SQLITE_IGNORE`. Passing `null` clears it.
Invalid return values and exceptions from the callback abort the operation and
surface as JavaScript errors. Reentering the same connection from an authorizer
or function callback throws `ERR_INVALID_STATE`.

### Serialization

- `database.serialize([dbName])` returns a `Uint8Array` produced by
  `sqlite3_serialize`.
- `database.deserialize(buffer[, { dbName }])` replaces the selected database
  with writable in-memory data from `sqlite3_deserialize`.

### Tag store

`database.createTagStore([maxSize])` returns an LRU cache of prepared
statements with `get`, `all`, `iterate`, `run`, `clear`, and the `size`,
`capacity`, and `db` getters. Template interpolations become positional
parameters; the cache key is the SQL text with placeholders. The default
capacity is `1000`.

### Sessions and changesets

- `database.createSession([{ db, table }])` returns a `Session`. Without
  `table`, all tables in the selected database are tracked.
- `session.changeset()` and `session.patchset()` return `Uint8Array` values.
  They may be called repeatedly while the session and database remain open.
- `database.applyChangeset(changeset[, { filter, onConflict }])` applies a
  changeset or patchset and returns whether it completed without aborting.
  `filter(table)` decides which tables to process; `onConflict(code)` returns
  `SQLITE_CHANGESET_OMIT`, `SQLITE_CHANGESET_REPLACE`, or
  `SQLITE_CHANGESET_ABORT`. The default conflict action is abort.
- `session.close()` frees the session; closing the database releases any open
  sessions first, matching Node's observable state errors.

### Extensions

`enableLoadExtension(allow)` toggles extension loading only when the database
was created with `allowExtension: true`; otherwise it throws
`ERR_INVALID_STATE`. `loadExtension(path[, entryPoint])` loads a shared library
under the same restriction. Bundled SQLite is compiled with
`SQLITE_ENABLE_LOAD_EXTENSION` by `libsqlite3-sys`.

### Defensive mode

`enableDefensive(active)` toggles `SQLITE_DBCONFIG_DEFENSIVE`. The constructor
option `defensive` defaults to `true`, as in Node.

### Backup

`backup(sourceDb, path[, options])` returns a promise resolving to the total
number of backed-up pages. `path` accepts a string, `Buffer`, or `file:` URL.
Options are `source`, `target`, `rate` (pages per step, default `100`), and
`progress`, which receives `{ remainingPages, totalPages }` after each step.
The backup runs synchronously before the promise resolves; the source
connection is locked against reentrant use while it runs.

## Intentionally not implemented

`StatementSync.expandedSQL`, the deprecated `database.limits` accessor, and
true streaming statement cursors are absent. `iterate()` and tag-store
iteration materialize all rows first. Statement objects do not hold compiled
SQLite statements, so database-level tracking of open statements is
unnecessary.
