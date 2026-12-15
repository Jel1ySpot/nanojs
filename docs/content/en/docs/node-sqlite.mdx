# `node:sqlite`

Synchronous SQLite built directly into the runtime via `rusqlite` and the bundled SQLite amalgamation (included with the `node` feature). Always import with the `node:` prefix.

## Quick example

Save as `starts.mjs` and run `nanojs starts.mjs` twice—the output increments from `1` to `2`:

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

Pass `":memory:"` for an ephemeral in-memory database.

## Opening databases

`new DatabaseSync(path, options)` accepts filesystem paths, `file:` URLs, or `":memory:"`. `db.location()` returns the database path (or `null` for in-memory).

| Option | Effect |
| --- | --- |
| `readOnly` | Open an existing database read-only |
| `timeout` | Busy timeout in milliseconds |
| `open` | Set to `false` to open later with `db.open()` |
| `enableForeignKeyConstraints` | Enforce foreign keys (default `true`) |
| `defensive` | Enable SQLite defensive mode (default `true`) |
| `allowExtension` | Allow loading SQLite extensions (default `false`) |
| `enableDoubleQuotedStringLiterals` | Allow double-quoted string literals (default `false`) |

Use `db.isOpen` and `db.isTransaction` to inspect state, and `db.exec()` for multi-statement or DDL/transaction SQL (`BEGIN`, `COMMIT`, `ROLLBACK`).

## Parameter binding

Bind positional parameters (`?`) or named parameters (`:name`, `@name`, `$name`):

```js
const query = db.prepare("SELECT * FROM starts WHERE service = :service");
const rows = query.all({ service: "monitor" });
console.log(rows.length);
```

Both bare and prefixed keys work by default; toggle matching with `setAllowBareNamedParameters()` and `setAllowUnknownNamedParameters()`.

Supported parameter types: `null`, `number`, `bigint`, `string`, `Uint8Array`, `Buffer`, `ArrayBuffer`, and `boolean` (stored as `0` / `1`). Passing `undefined` throws.

## Statements & results

| `StatementSync` method | Purpose |
| --- | --- |
| `run(...)` | Execute a write and return `{ changes, lastInsertRowid }` |
| `get(...)` | Fetch the first row |
| `all(...)` | Fetch all rows |
| `iterate(...)` | Iterate over materialized result rows |
| `columns()` | Inspect column names, origins, and declared types |
| `close()` | Release the statement |

- `run()` drains any `RETURNING` rows and executes once. `changes` reflects the connection's last write.
- Result rows use a `null` prototype (duplicate column aliases keep the last value); `BLOB` columns return `Uint8Array`.
- Call `setReturnArrays(true)` for array rows and `setReadBigInts(true)` for 64-bit integers outside JS safe integer range.
- Both `all()` and `iterate()` materialize rows in memory—paginate large result sets in SQL. `prepare()` accepts a single SQL statement.

## Tagged query cache

`db.createTagStore(maxSize)` creates an LRU statement cache (default capacity: 1,000) keyed by SQL template text, binding interpolated values as positional parameters:

```js
const sql = db.createTagStore();
const service = "monitor";
console.log(sql.get`SELECT count(*) AS n FROM starts WHERE service = ${service}`);
```

Supports `sql.get`, `sql.all`, `sql.iterate`, `sql.run`, `sql.size`, `sql.capacity`, `sql.db`, and `sql.clear()`.

## Backups & serialization

```js
import { backup } from "node:sqlite";

const pages = await backup(db, "backup.db", { rate: 100 });
console.log(pages);
```

- Destination accepts a path string, `Buffer`, or `file:` URL. Options: `source`, `target`, `rate` (default `100` pages/step), and `progress({ remainingPages, totalPages })`.
- The copy runs synchronously and locks the source connection against reentry, so avoid running huge backups inside latency-sensitive handlers.
- Use `db.serialize(dbName)` to snapshot a database to a `Uint8Array`, and `db.deserialize(buffer, { dbName })` to load a writable in-memory copy.

## Sessions & changesets

1. Start tracking with `const session = db.createSession({ db, table })` (omit `table` to track all tables).
2. Read binary diffs via `session.changeset()` or `session.patchset()` as needed while open.
3. Apply on a target database with `db.applyChangeset(bytes, { filter, onConflict })`, returning `true` if applied.
4. Close with `session.close()` (closing `db` also closes its sessions).

`filter(table)` selects tables to apply; `onConflict(code)` returns `SQLITE_CHANGESET_OMIT`, `SQLITE_CHANGESET_REPLACE`, or `SQLITE_CHANGESET_ABORT` (default) from `constants`.

## Custom functions, authorizer & extensions

- **Scalar functions** — `db.function(name, options, fn)` (`deterministic`, `directOnly`, `varargs`, `useBigIntArguments`; default arity is `fn.length`). Return `null`/`undefined` (NULL), `number` (REAL), `bigint` (INTEGER), `string` (TEXT), or binary data (BLOB).
- **Aggregates & window functions** — `db.aggregate(name, { start, step, result, inverse })`. Supplying `inverse` enables window queries.
- **Authorizer** — `db.setAuthorizer(cb)` receives `(actionCode, arg1, arg2, dbName, triggerOrView)` and returns `SQLITE_OK`, `SQLITE_DENY`, or `SQLITE_IGNORE`. Pass `null` to clear.
- **Defensive mode & extensions** — Toggle defensive mode with `db.enableDefensive(active)`. Load shared extensions with `db.loadExtension(path, entryPoint)` when `allowExtension: true` was passed at construction (toggle via `db.enableLoadExtension(allow)`).

## Errors & omissions

SQLite errors include `code`, `errcode`, and `errstr`; user-defined function exceptions propagate directly.

| Error code | Cause |
| --- | --- |
| `ERR_SQLITE_ERROR` | SQL syntax, constraint violation, or invalid UDF return value |
| `ERR_INVALID_STATE` | Closed handle, disabled extension, or reentrant callback |
| `ERR_INVALID_ARG_TYPE` | Invalid argument type |
| `ERR_OUT_OF_RANGE` | Integer out of range |
| `ERR_LOAD_SQLITE_EXTENSION` | Extension load failure |

`StatementSync.expandedSQL`, `database.limits`, and lazy streaming cursors are not implemented. Building session support requires `libclang` (included in the Nix shell).
