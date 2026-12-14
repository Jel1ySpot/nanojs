# node:sqlite

Use SQLite to keep state across restarts without running a database server.
The default build bundles SQLite with the `node` feature. Import it with
the `node:` prefix.

## Count service restarts

Save this as `starts.mjs` and run `nanojs starts.mjs` twice in the same
directory. The first run prints 1 and the second prints 2.

```js
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync("state.db");
db.exec("CREATE TABLE IF NOT EXISTS starts (service TEXT)");
const insert = db.prepare("INSERT INTO starts VALUES (?)");
insert.run("monitor");

const count = db.prepare("SELECT count(*) AS n FROM starts WHERE service = ?");
console.log(count.get("monitor").n);
db.close();
```

Change the path to `":memory:"` for a temporary database. The count will
start over each time you run the script.

## Open a database

`new DatabaseSync(path, options)` accepts file paths, file URLs as URI
strings and the special in-memory path above. Call `db.location()` for the
path. In-memory databases return `null`.

| Option | Effect |
| --- | --- |
| readOnly | Open an existing database for reads only |
| timeout | Wait this many milliseconds for a lock |
| open | Set to false to defer opening until db.open() |
| enableForeignKeyConstraints | Enforce foreign keys by default |
| defensive | Enable SQLite defensive mode by default |
| allowExtension | Permit extension loading, disabled by default |
| enableDoubleQuotedStringLiterals | Allow double-quoted strings, disabled by default |

Check `db.isOpen` before using a connection. Use `db.exec()` for fixed SQL
such as BEGIN, COMMIT and ROLLBACK. Read `db.isTransaction` to check whether
a transaction is active.

## Bind values

Use placeholders for application data. Pass positional values for `?` or
an object for named parameters such as `:service`, `@service` and `$service`.

```js
const query = db.prepare("SELECT * FROM starts WHERE service = :service");
const rows = query.all({ service: "monitor" });
console.log(rows.length);
```

Insert this snippet before `db.close()` in the first example. Bare and
prefixed keys both work. Control matching with
`setAllowBareNamedParameters()` and `setAllowUnknownNamedParameters()`.

Bind null, numbers, bigints, strings, Uint8Array, Buffer or ArrayBuffer.
Booleans become 0 or 1. Use `null` for SQL NULL. Passing `undefined` fails.

## Choose a statement method

| StatementSync method | Use it for |
| --- | --- |
| run() | Execute a write and inspect the change count |
| get() | Read one row |
| all() | Read all rows |
| iterate() | Iterate over an array of results |
| columns() | Inspect column names, origins and declared types |
| close() | Release the statement |

Statements retain `sourceSQL` and prepare SQL again for result-producing
calls. Both `iterate()` and `all()` load every row into memory. Paginate
large queries in SQL.

`run()` drains any RETURNING rows and executes the write once. Its
`changes` value belongs to the connection. A SELECT after a write can
report the previous change count. A fresh connection starts at zero.

Rows have a null prototype. Duplicate aliases keep the last value. Use
`setReturnArrays(true)` for arrays or `setReadBigInts(true)` for integers
outside the safe Number range. Blobs become Uint8Array. Expressions can
have null origin metadata.

## Cache repeated queries

`db.createTagStore(maxSize)` creates an LRU cache with a default capacity
of 1,000. Interpolated values become positional parameters. The key is
the SQL text with placeholders.

```js
const sql = db.createTagStore();
const service = "monitor";
console.log(sql.get`SELECT count(*) AS n FROM starts WHERE service = ${service}`);
```

Use `get`, `all`, `iterate` and `run` as tags. Inspect `size`, `capacity`
or `db` and call `clear()` to empty the cache.

## Back up data

```js
import { backup } from "node:sqlite";

const pages = await backup(db, "backup.db", { rate: 100 });
console.log(pages);
```

Run this before closing the source database. The promise resolves with
the page count. The copy runs synchronously and locks the source against
reentry, so schedule large backups outside latency-sensitive callbacks.

The destination accepts a string, Buffer or file URL. Select databases
with `source` and `target`. The default rate is 100 pages per step.
A `progress` callback receives remainingPages and totalPages after each step.

To copy into memory, call `db.serialize(dbName)` for a Uint8Array.
`db.deserialize(buffer, { dbName })` replaces the selected database with
a writable in-memory copy.

## Track changes

1. Call `db.createSession({ db, table })` before making edits. Omit the
   table to track all tables in that database.
2. Read `session.changeset()` or `session.patchset()` for binary data.
   You can read it repeatedly while both objects remain open.
3. Call `db.applyChangeset(bytes, { filter, onConflict })` on the recipient.
   The boolean result tells you whether the operation completed.
4. Call `session.close()` when done. Closing a database releases its sessions.

Use `filter(table)` to select tables. Return SQLITE_CHANGESET_OMIT,
SQLITE_CHANGESET_REPLACE or SQLITE_CHANGESET_ABORT from `onConflict(code)`.
Conflicts abort by default. These values are available through `constants`.

## Extend SQLite

- Register a scalar with `db.function(name, options, fn)`. The default
  arity is fn.length. Options include deterministic, directOnly, varargs
  and useBigIntArguments. Return null or undefined for NULL, a number for
  REAL, a bigint for INTEGER, a string for TEXT or binary data for BLOB.
  Other values raise ERR_SQLITE_ERROR.
- Register an aggregate with `db.aggregate(name, options)`. Supply a start
  value or factory and a step function. The optional result function
  transforms the accumulated state. Adding inverse enables window queries
  and uses result for the current window.
- Control SQL actions with `db.setAuthorizer(callback)`. The callback
  receives actionCode, arg1, arg2, dbName and triggerOrView. Return
  SQLITE_OK, SQLITE_DENY or SQLITE_IGNORE. Invalid results and exceptions
  abort the operation. Pass null to remove the authorizer.
- Toggle defensive mode with `db.enableDefensive(active)`. Loading a shared
  library via `db.loadExtension(path, entryPoint)` requires allowExtension
  at construction. Only then can `db.enableLoadExtension(allow)` toggle it.

## Handle errors

Inspect `error.code` before retrying. SQLite failures include `errcode` and
`errstr`. Function and aggregate callbacks propagate the original exception.

| Code | What to check |
| --- | --- |
| ERR_SQLITE_ERROR | SQL syntax, constraints or callback result |
| ERR_INVALID_STATE | Closed handle, disabled extension or reentry from an authorizer or function |
| ERR_INVALID_ARG_TYPE | Parameter types |
| ERR_OUT_OF_RANGE | Integer precision |
| ERR_LOAD_SQLITE_EXTENSION | Extension path and entry point |

The module omits StatementSync.expandedSQL, the legacy database.limits
accessor and streaming cursors. Its Rust bindings use rusqlite with bundled
SQLite. Building session support requires libclang, included in the Nix shell.
