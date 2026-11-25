(function bootstrapNodeSqlite() {
"use strict";

const sqlite = globalThis.njs && globalThis.njs.sqlite;
if (
    !sqlite ||
    typeof sqlite.DatabaseSync !== "function" ||
    typeof sqlite.StatementSync !== "function" ||
    typeof sqlite.SqliteSession !== "function" ||
    typeof sqlite.backupSync !== "function"
) {
    throw new Error("nanojs:node:sqlite requires the native sqlite bindings");
}
if (typeof globalThis.__njs_register_builtin !== "function") {
    throw new Error("nanojs:node:sqlite requires the built-in registry");
}

const nativeDatabase = sqlite.DatabaseSync;
const nativeBackup = sqlite.backupSync;
const databaseState = Symbol("nanojs.sqlite.database");
const statementState = Symbol("nanojs.sqlite.statement");
const statementToken = Symbol("nanojs.sqlite.statement.token");
const sessionState = Symbol("nanojs.sqlite.session");
const sessionToken = Symbol("nanojs.sqlite.session.token");
const tagStoreState = Symbol("nanojs.sqlite.tagStore");

function nodeError(code, message, Constructor) {
    const error = new (Constructor || Error)(message);
    error.code = code;
    return error;
}

function copyRow(row) {
    if (row === undefined || row === null || Array.isArray(row)) return row;
    const output = Object.create(null);
    for (const key of Object.keys(row)) output[key] = row[key];
    return output;
}

function copyColumn(column) {
    const output = Object.create(null);
    for (const key of Object.keys(column)) output[key] = column[key];
    return output;
}

class StatementSync {
    constructor(native, token) {
        if (token !== statementToken) {
            throw new TypeError("Illegal constructor");
        }
        this[statementState] = native;
    }

    get sourceSQL() {
        return this[statementState].sourceSQL;
    }

    setAllowBareNamedParameters(value) {
        this[statementState].setAllowBareNamedParameters(Boolean(value));
    }

    setAllowUnknownNamedParameters(value) {
        this[statementState].setAllowUnknownNamedParameters(Boolean(value));
    }

    setReadBigInts(value) {
        this[statementState].setReadBigInts(Boolean(value));
    }

    setReturnArrays(value) {
        this[statementState].setReturnArrays(Boolean(value));
    }

    close() {
        this[statementState].close();
    }

    get(...parameters) {
        return copyRow(this[statementState].get(...parameters));
    }

    all(...parameters) {
        return this[statementState].all(...parameters).map(copyRow);
    }

    run(...parameters) {
        return this[statementState].run(...parameters);
    }

    columns() {
        return this[statementState].columns().map(copyColumn);
    }

    iterate(...parameters) {
        return this.all(...parameters)[Symbol.iterator]();
    }
}

function tagStatement(store, strings, values) {
    const state = store[tagStoreState];
    const sql = templateSQL(strings, values);
    const cached = state.cache.get(sql);
    if (cached !== undefined) {
        state.cache.delete(sql);
        state.cache.set(sql, cached);
        return [cached, values];
    }
    const statement = state.db.prepare(sql);
    state.cache.set(sql, statement);
    if (state.cache.size > state.capacity) {
        const oldest = state.cache.keys().next().value;
        const evicted = state.cache.get(oldest);
        state.cache.delete(oldest);
        try {
            evicted.close();
        } catch {
            // The statement may already be finalized by a database close.
        }
    }
    return [statement, values];
}

function templateSQL(strings, values) {
    if (!Array.isArray(strings) || !Array.isArray(strings.raw)) {
        throw nodeError(
            "ERR_INVALID_ARG_TYPE",
            "First argument must be an array of strings (template literal).",
            TypeError,
        );
    }
    let sql = strings[0];
    for (let index = 0; index < values.length; index += 1) {
        sql += "?" + strings[index + 1];
    }
    return sql;
}

class SQLTagStore {
    constructor(db, maxSize) {
        let capacity = 1000;
        if (maxSize !== undefined) {
            if (typeof maxSize !== "number") {
                throw nodeError(
                    "ERR_INVALID_ARG_TYPE",
                    'The "maxSize" argument must be a positive integer.',
                    TypeError,
                );
            }
            if (!Number.isInteger(maxSize) || maxSize <= 0) {
                throw nodeError(
                    "ERR_OUT_OF_RANGE",
                    'The "maxSize" argument must be a positive integer.',
                    RangeError,
                );
            }
            capacity = maxSize;
        }
        this[tagStoreState] = {
            db,
            capacity,
            cache: new Map(),
        };
    }

    get db() {
        return this[tagStoreState].db;
    }

    get size() {
        return this[tagStoreState].cache.size;
    }

    get capacity() {
        return this[tagStoreState].capacity;
    }

    get(strings, ...values) {
        return tagStatement(this, strings, values)[0].get(...values);
    }

    all(strings, ...values) {
        return tagStatement(this, strings, values)[0].all(...values);
    }

    run(strings, ...values) {
        return tagStatement(this, strings, values)[0].run(...values);
    }

    iterate(strings, ...values) {
        return this.all(strings, ...values)[Symbol.iterator]();
    }

    clear() {
        const state = this[tagStoreState];
        for (const statement of state.cache.values()) {
            try {
                statement.close();
            } catch {
                // Ignore statements finalized by a database close.
            }
        }
        state.cache.clear();
    }
}

class Session {
    constructor(native, token) {
        if (token !== sessionToken) {
            throw new TypeError("Illegal constructor");
        }
        this[sessionState] = native;
    }

    changeset() {
        return this[sessionState].changeset();
    }

    patchset() {
        return this[sessionState].patchset();
    }

    close() {
        this[sessionState].close();
    }
}

class DatabaseSync {
    constructor(path, options) {
        this[databaseState] = options === undefined
            ? new nativeDatabase(path)
            : new nativeDatabase(path, options);
    }

    get isOpen() {
        return this[databaseState].isOpen;
    }

    get isTransaction() {
        return this[databaseState].isTransaction;
    }

    open() {
        return this[databaseState].open();
    }

    close() {
        return this[databaseState].close();
    }

    exec(sql) {
        return this[databaseState].exec(sql);
    }

    prepare(sql) {
        return new StatementSync(this[databaseState].prepare(sql), statementToken);
    }

    function(name, options, callback) {
        if (typeof options === "function" && callback === undefined) {
            return this[databaseState].function(name, options);
        }
        return this[databaseState].function(name, options, callback);
    }

    aggregate(name, options) {
        return this[databaseState].aggregate(name, options);
    }

    createTagStore(maxSize) {
        return new SQLTagStore(this, maxSize);
    }

    createSession(options) {
        const native = options === undefined
            ? this[databaseState].createSession()
            : this[databaseState].createSession(options);
        return new Session(native, sessionToken);
    }

    applyChangeset(changeset, options) {
        return options === undefined
            ? this[databaseState].applyChangeset(changeset)
            : this[databaseState].applyChangeset(changeset, options);
    }

    enableLoadExtension(allow) {
        return this[databaseState].enableLoadExtension(Boolean(allow));
    }

    enableDefensive(active) {
        return this[databaseState].enableDefensive(Boolean(active));
    }

    loadExtension(path, entryPoint) {
        return entryPoint === undefined
            ? this[databaseState].loadExtension(path)
            : this[databaseState].loadExtension(path, entryPoint);
    }

    serialize(dbName) {
        return dbName === undefined
            ? this[databaseState].serialize()
            : this[databaseState].serialize(dbName);
    }

    deserialize(buffer, options) {
        return options === undefined
            ? this[databaseState].deserialize(buffer)
            : this[databaseState].deserialize(buffer, options);
    }

    setAuthorizer(callback) {
        return this[databaseState].setAuthorizer(callback);
    }

    location() {
        return this[databaseState].location();
    }
}

if (typeof Symbol.dispose === "symbol") {
    Object.defineProperty(StatementSync.prototype, Symbol.dispose, {
        configurable: true,
        value() {
            this.close();
        },
    });
    Object.defineProperty(Session.prototype, Symbol.dispose, {
        configurable: true,
        value() {
            try {
                this.close();
            } catch (error) {
                if (!error || error.code !== "ERR_INVALID_STATE") throw error;
            }
        },
    });
    Object.defineProperty(DatabaseSync.prototype, Symbol.dispose, {
        configurable: true,
        value() {
            if (this[databaseState].isOpen) this[databaseState].close();
        },
    });
}

function normalizeBackupPath(path) {
    if (typeof path === "string") return path;
    if (path !== null && typeof path === "object") {
        if (typeof URL !== "undefined" && path instanceof URL) {
            if (path.protocol !== "file:") {
                throw nodeError(
                    "ERR_INVALID_URL_SCHEME",
                    "The URL must use the file: protocol.",
                    TypeError,
                );
            }
            return decodeURIComponent(path.pathname);
        }
        if (ArrayBuffer.isView(path)) {
            const bytes = new Uint8Array(path.buffer, path.byteOffset, path.byteLength);
            if (globalThis.Buffer) return globalThis.Buffer.from(bytes).toString();
            return new TextDecoder().decode(bytes);
        }
    }
    throw nodeError(
        "ERR_INVALID_ARG_TYPE",
        'The "path" argument must be a string, Buffer, or URL.',
        TypeError,
    );
}

function backup(sourceDb, path) {
    const options = arguments.length > 2 ? arguments[2] : undefined;
    return new Promise((resolve) => {
        const database = sourceDb && sourceDb[databaseState];
        if (!database) {
            throw nodeError(
                "ERR_INVALID_ARG_TYPE",
                'The "sourceDb" argument must be a DatabaseSync instance.',
                TypeError,
            );
        }
        const target = normalizeBackupPath(path);
        resolve(options === undefined
            ? nativeBackup(database, target)
            : nativeBackup(database, target, options));
    });
}

const moduleExports = {
    DatabaseSync,
    StatementSync,
    Session,
    constants: sqlite.constants,
    backup,
};

globalThis.__njs_register_builtin("node:sqlite", moduleExports);
})();
