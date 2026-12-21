import { permission, check as checkPermission } from "./permission.js";
import codec from "../codec.js";
import urlClasses from "../url.js";
import { getBuiltin } from "../registry.js";

const { URL } = urlClasses;

import { subscribed } from "./diagnostics.js";
import sqlite from "njs:native/sqlite";

if (
    !sqlite ||
    typeof sqlite.DatabaseSync !== "function" ||
    typeof sqlite.StatementSync !== "function" ||
    typeof sqlite.SqliteSession !== "function" ||
    typeof sqlite.backupSync !== "function"
) {
    throw new Error("nanojs:node:sqlite requires the native sqlite bindings");
}

const nativeDatabase = sqlite.DatabaseSync;
const dbOptions = new WeakMap();
const limitNames = [
    "length",
    "sqlLength",
    "column",
    "exprDepth",
    "compoundSelect",
    "vdbeOp",
    "functionArg",
    "attach",
    "likePatternLength",
    "variableNumber",
    "triggerDepth",
];
function type(name, expected) {
    throw nodeError(
        "ERR_INVALID_ARG_TYPE",
        'The "' + name + '" argument must be ' + expected + ".",
        TypeError
    );
}
function string(name, value) {
    if (typeof value !== "string") type(name, "a string");
}
function object(name, value) {
    if (value === null || typeof value !== "object") type(name, "an object");
}
function booleans(options, names) {
    for (const name of names)
        if (options[name] !== undefined && typeof options[name] !== "boolean")
            type("options." + name, "a boolean");
}
function limitValue(value, name) {
    if (!name && value === Infinity) return 0x7fffffff;
    if (!Number.isInteger(value) || value > 0x7fffffff) {
        if (name) type("options.limits." + name, "an integer");
        throw nodeError(
            "ERR_INVALID_ARG_TYPE",
            "Limit value must be a non-negative integer or Infinity",
            TypeError
        );
    }
    if (value < 0)
        throw nodeError(
            "ERR_OUT_OF_RANGE",
            (name ? "options.limits." + name : "Limit value") + " must be non-negative",
            RangeError
        );
    return value;
}
function makeLimits(db) {
    const limits = {};
    limitNames.forEach((name, index) =>
        Object.defineProperty(limits, name, {
            enumerable: true,
            get() {
                return db.limit(index, -1);
            },
            set(value) {
                db.limit(index, limitValue(value));
            },
        })
    );
    return limits;
}
function applyLimits(db) {
    const limits = dbOptions.get(db).limits;
    if (!limits) return;
    for (const key of Object.keys(limits)) db.limits[key] = limits[key];
}
function blob(value) {
    if (ArrayBuffer.isView(value) && !(value instanceof Uint8Array))
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (value instanceof SharedArrayBuffer) return new Uint8Array(value);
    return value;
}
function bind(value) {
    if (typeof value === "bigint" && BigInt.asIntN(64, value) !== value)
        throw nodeError("ERR_INVALID_ARG_VALUE", "BigInt value is too large to bind.", RangeError);
    return blob(value);
}
function parameters(args) {
    for (let i = 0; i < args.length; i++) {
        const value = bind(args[i]);
        if (
            i === 0 &&
            value &&
            typeof value === "object" &&
            !(value instanceof Uint8Array) &&
            !(value instanceof ArrayBuffer)
        ) {
            const named = Object.create(null);
            for (const key of Object.keys(value)) named[key] = bind(value[key]);
            args[i] = named;
        } else args[i] = value;
    }
    return args;
}
function udf(callback) {
    const wrapped = function (...args) {
        const result = callback(...args);
        if (result instanceof Promise)
            throw nodeError(
                "ERR_SQLITE_ERROR",
                "Asynchronous user-defined functions are not supported"
            );
        if (typeof result === "bigint" && BigInt.asIntN(64, result) !== result)
            throw nodeError("ERR_SQLITE_ERROR", "BigInt value is too large for SQLite");
        return blob(result);
    };
    Object.defineProperty(wrapped, "length", { value: callback.length });
    return wrapped;
}
const functionFlags = ["useBigIntArguments", "deterministic", "directOnly", "varargs"];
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

function queryPublisher(database) {
    const channel = subscribed("sqlite.db.query");
    if (channel) return (sql, duration) => channel.publish({ sql, duration, database });
}

class StatementIterator extends Iterator {
    #read;
    #handle;
    #finish;
    #rows;
    #index = 0;

    constructor(handle, read, finish, token) {
        if (token !== statementToken)
            throw nodeError("ERR_ILLEGAL_CONSTRUCTOR", "Illegal constructor", TypeError);
        super();
        this.#handle = handle;
        this.#finish = finish;
        this.#read = read;
    }
    next() {
        if (this.#read) {
            this.#handle.checkIdle();
            try {
                this.#rows = this.#read(this.#rows);
            } catch (error) {
                this.return();
                throw error;
            }
            if (this.#index < this.#rows.length) {
                return { __proto__: null, done: false, value: this.#rows[this.#index++] };
            }
        }
        return this.return();
    }
    return() {
        this.#handle?.checkIdle();
        const finish = this.#finish;
        this.#handle = this.#read = this.#rows = this.#finish = undefined;
        finish?.();
        return { __proto__: null, done: true, value: null };
    }
}

class StatementSync {
    #iteration;
    #database;

    constructor(native, token, database) {
        if (token !== statementToken) {
            throw nodeError("ERR_ILLEGAL_CONSTRUCTOR", "Illegal constructor", TypeError);
        }
        this[statementState] = native;
        this.#database = database;
    }

    get expandedSQL() {
        return this[statementState].expandedSQL;
    }

    get sourceSQL() {
        return this[statementState].sourceSQL;
    }

    setAllowBareNamedParameters(value) {
        this[statementState].checkIdle();
        if (typeof value !== "boolean") type("allowBareNamedParameters", "a boolean");
        this[statementState].setAllowBareNamedParameters(value);
    }

    setAllowUnknownNamedParameters(value) {
        this[statementState].checkIdle();
        if (typeof value !== "boolean") type("enabled", "a boolean");
        this[statementState].setAllowUnknownNamedParameters(value);
    }

    setReadBigInts(value) {
        this[statementState].checkIdle();
        if (typeof value !== "boolean") type("readBigInts", "a boolean");
        this[statementState].setReadBigInts(value);
    }

    setReturnArrays(value) {
        this[statementState].checkIdle();
        if (typeof value !== "boolean") type("returnArrays", "a boolean");
        this[statementState].setReturnArrays(value);
    }

    close() {
        this[statementState].close();
    }

    #invalidateIteration() {
        if (!this.#iteration) return;
        // A rejected call from a SQL function must leave the active read intact.
        this[statementState].checkIdle();
        this.#iteration = undefined;
    }

    get(...args) {
        this.#invalidateIteration();
        return copyRow(
            this[statementState].get(queryPublisher(this.#database), ...parameters(args))
        );
    }
    all(...args) {
        this.#invalidateIteration();
        return this[statementState]
            .all(queryPublisher(this.#database), false, ...parameters(args))
            .map(copyRow);
    }
    run(...args) {
        this.#invalidateIteration();
        return this[statementState].run(queryPublisher(this.#database), ...parameters(args));
    }
    columns() {
        return this[statementState].columns().map(copyColumn);
    }

    iterate(...args) {
        const handle = this[statementState];
        handle.bindIteration(...parameters(args));
        const iteration = (this.#iteration = {});
        // The native read materializes the rows. Hold its profile until the
        // caller exhausts or returns the iterator, never publish from GC.
        let profile;
        return new StatementIterator(
            handle,
            (rows) => {
                if (this.#iteration !== iteration)
                    throw nodeError("ERR_INVALID_STATE", "iterator was invalidated");
                if (rows) return rows;
                const capture = subscribed("sqlite.db.query")
                    ? (sql, duration) => {
                          profile = { sql, duration };
                      }
                    : undefined;
                return handle.all(capture, true).map(copyRow);
            },
            () => {
                if (this.#iteration !== iteration) return;
                this.#iteration = undefined;
                handle.finishIteration();
                if (profile) queryPublisher(this.#database)?.(profile.sql, profile.duration);
            },
            statementToken
        );
    }
}

function tagStatement(store, strings, values) {
    const state = store[tagStoreState];
    const sql = templateSQL(strings, values);
    const cached = state.cache.get(sql);
    const statement = cached ?? state.db.prepare(sql);
    // Check every call, including cache hits where a literal ? can produce
    // the same SQL text as a previous interpolation.
    if (statement[statementState].parameterCount !== values.length)
        throw nodeError(
            "ERR_INVALID_ARG_VALUE",
            "SQL parameters must be bound using template literal placeholders.",
            TypeError
        );
    if (cached !== undefined) {
        state.cache.delete(sql);
        state.cache.set(sql, cached);
        return [cached, values];
    }
    state.cache.set(sql, statement);
    if (state.cache.size > state.capacity) {
        const oldest = state.cache.keys().next().value;
        const evicted = state.cache.get(oldest);
        state.cache.delete(oldest);
        evicted[statementState].dispose();
    }
    return [statement, values];
}

function templateSQL(strings, values) {
    if (!Array.isArray(strings) || !Array.isArray(strings.raw)) {
        throw nodeError(
            "ERR_INVALID_ARG_TYPE",
            "First argument must be an array of strings (template literal).",
            TypeError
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
                    TypeError
                );
            }
            if (!Number.isInteger(maxSize) || maxSize <= 0 || maxSize > 0x7fffffff) {
                throw nodeError(
                    "ERR_OUT_OF_RANGE",
                    'The "maxSize" argument must be a positive integer.',
                    RangeError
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
        return tagStatement(this, strings, values)[0].iterate(...values);
    }

    clear() {
        const state = this[tagStoreState];
        for (const statement of state.cache.values()) statement[statementState].dispose();
        state.cache.clear();
    }
}

class Session {
    #database;
    constructor(native, token, database) {
        if (token !== sessionToken) {
            throw new TypeError("Illegal constructor");
        }
        this[sessionState] = native;
        this.#database = database;
    }

    changeset() {
        return this[sessionState].changeset();
    }

    patchset() {
        return this[sessionState].patchset();
    }

    close() {
        this[sessionState].close();
        this.#database = undefined;
    }
}

function databasePath(path) {
    if (path instanceof Uint8Array) path = codec.decodeBytes(path, "utf8");
    else if (path && typeof path === "object" && typeof path.href === "string") {
        const url = new URL(path.href);
        if (url.protocol !== "file:")
            throw nodeError("ERR_INVALID_URL_SCHEME", "The URL must be of scheme file:", TypeError);
        path = url.search ? url.href : getBuiltin("url").fileURLToPath(url);
    }
    if (typeof path !== "string" || path.includes("\0"))
        type("path", "a string, Uint8Array, or URL without null bytes");
    return path;
}

// SQLite roots the trampoline. Only the JS database owns the user callback,
// so QuickJS can collect a callback that closes over a statement or tag store.
function authorizerBridge(reference) {
    return (...args) => reference.deref()(...args);
}

class DatabaseSync {
    #authorizer;
    constructor(path, options = {}) {
        path = databasePath(path);
        object("options", options);
        options = { ...options };
        booleans(options, [
            "open",
            "readOnly",
            "enableForeignKeyConstraints",
            "enableDoubleQuotedStringLiterals",
            "allowExtension",
            "defensive",
            "allowBareNamedParameters",
            "allowUnknownNamedParameters",
            "returnArrays",
            "readBigInts",
        ]);
        if (
            options.timeout !== undefined &&
            (!Number.isInteger(options.timeout) ||
                options.timeout < 0 ||
                options.timeout > 0x7fffffff)
        )
            type("options.timeout", "an integer");
        if (options.limits !== undefined) {
            object("options.limits", options.limits);
            const limits = {};
            for (const name of limitNames) {
                const value = options.limits[name];
                if (value !== undefined) limits[name] = limitValue(value, name);
            }
            options.limits = limits;
        }
        if (path !== ":memory:") {
            checkPermission("fs.read", String(path));
            if (!options?.readOnly) checkPermission("fs.write", String(path));
        }
        dbOptions.set(this, options);
        const database = new nativeDatabase(path, options);
        this[databaseState] = database;
        Object.defineProperty(this, "limits", { value: makeLimits(database), enumerable: true });
        this[Symbol.for("sqlite-type")] = "node:sqlite";
        if (database.isOpen) applyLimits(this);
    }

    get isOpen() {
        return this[databaseState].isOpen;
    }

    get isTransaction() {
        return this[databaseState].isTransaction;
    }

    open() {
        this[databaseState].open();
        applyLimits(this);
    }

    close() {
        this[databaseState].close();
        this.#authorizer = undefined;
    }

    exec(sql) {
        this[databaseState].checkAccess();
        string("sql", sql);
        return this[databaseState].exec(sql, queryPublisher(this));
    }

    prepare(sql, options) {
        this[databaseState].checkAccess();
        string("sql", sql);
        let opts = dbOptions.get(this);
        if (options !== undefined) {
            object("options", options);
            booleans(options, [
                "allowUnknownNamedParameters",
                "allowBareNamedParameters",
                "readBigInts",
                "returnArrays",
            ]);
            opts = { ...opts, ...options };
        }
        const statement = new StatementSync(this[databaseState].prepare(sql), statementToken, this);
        if (opts.readBigInts) statement.setReadBigInts(true);
        if (opts.returnArrays) statement.setReturnArrays(true);
        if (opts.allowBareNamedParameters === false) statement.setAllowBareNamedParameters(false);
        if (opts.allowUnknownNamedParameters) statement.setAllowUnknownNamedParameters(true);
        return statement;
    }

    function(name, options, callback) {
        string("name", name);
        if (arguments.length < 3) {
            callback = options;
            options = {};
        }
        object("options", options);
        booleans(options, functionFlags);
        if (typeof callback !== "function") type("function", "a function");
        return this[databaseState].function(name, options, udf(callback));
    }

    aggregate(name, options) {
        string("name", name);
        object("options", options);
        booleans(options, functionFlags);
        if (options.start === undefined) type("options.start", "a function or a primitive value");
        for (const key of ["step", "inverse", "result"])
            if (
                (key === "step" || options[key] !== undefined) &&
                typeof options[key] !== "function"
            )
                type("options." + key, "a function");
        return this[databaseState].aggregate(name, options);
    }

    createTagStore(maxSize) {
        this[databaseState].checkAccess();
        return new SQLTagStore(this, maxSize);
    }

    createSession(options = {}) {
        this[databaseState].checkAccess();
        object("options", options);
        const { db, table } = options;
        if (db !== undefined) string("options.db", db);
        if (table !== undefined) string("options.table", table);
        return new Session(this[databaseState].createSession(db, table), sessionToken, this);
    }

    applyChangeset(changeset, options = {}) {
        this[databaseState].checkAccess();
        if (!(changeset instanceof Uint8Array)) type("changeset", "a Uint8Array");
        object("options", options);
        const { filter, onConflict } = options;
        if (filter !== undefined && typeof filter !== "function")
            type("options.filter", "a function");
        if (onConflict !== undefined && typeof onConflict !== "function")
            type("options.onConflict", "a function");
        return this[databaseState].applyChangeset(changeset, filter, onConflict);
    }

    enableLoadExtension(allow) {
        return this[databaseState].enableLoadExtension(Boolean(allow));
    }

    enableDefensive(active) {
        return this[databaseState].enableDefensive(Boolean(active));
    }

    loadExtension(path, entryPoint) {
        if (permission)
            throw Object.assign(
                new Error("Cannot load SQLite extensions when the permission model is enabled"),
                { code: "ERR_LOAD_SQLITE_EXTENSION" }
            );
        return entryPoint === undefined
            ? this[databaseState].loadExtension(path)
            : this[databaseState].loadExtension(path, entryPoint);
    }

    serialize(dbName) {
        if (dbName !== undefined) string("dbName", dbName);
        return dbName === undefined
            ? this[databaseState].serialize()
            : this[databaseState].serialize(dbName);
    }

    deserialize(buffer, options) {
        if (!this.isOpen) throw nodeError("ERR_INVALID_STATE", "database is not open");
        if (!(buffer instanceof Uint8Array)) type("buffer", "a Uint8Array");
        if (!buffer.length)
            throw nodeError(
                "ERR_INVALID_ARG_VALUE",
                'The "buffer" argument must not be empty.',
                TypeError
            );
        if (options !== undefined) {
            object("options", options);
            if (options.dbName !== undefined) string("options.dbName", options.dbName);
        }
        return options === undefined
            ? this[databaseState].deserialize(buffer)
            : this[databaseState].deserialize(buffer, options);
    }

    setAuthorizer(callback) {
        const bridge =
            typeof callback === "function" ? authorizerBridge(new WeakRef(callback)) : callback;
        this[databaseState].setAuthorizer(bridge);
        this.#authorizer = callback;
    }

    location(dbName = "main") {
        string("dbName", dbName);
        return this[databaseState].location(dbName);
    }
}

if (typeof Symbol.dispose === "symbol") {
    Object.defineProperty(StatementSync.prototype, Symbol.dispose, {
        configurable: true,
        value() {
            this[statementState].dispose();
        },
    });
    Object.defineProperty(Session.prototype, Symbol.dispose, {
        configurable: true,
        value() {
            this[sessionState].dispose();
        },
    });
    Object.defineProperty(DatabaseSync.prototype, Symbol.dispose, {
        configurable: true,
        value() {
            if (this[databaseState].isOpen) this.close();
        },
    });
}

function backup(sourceDb, path) {
    object("sourceDb", sourceDb);
    const database = sourceDb[databaseState];
    if (!database) type("sourceDb", "a DatabaseSync instance");
    const target = databasePath(path);
    database.checkAccess();
    const options = arguments.length > 2 ? arguments[2] : {};
    object("options", options);
    const { source = "main", target: destination = "main", rate = 100, progress } = options;
    string("options.source", source);
    string("options.target", destination);
    if (!Number.isInteger(rate) || rate < -2147483648 || rate > 2147483647)
        type("options.rate", "an integer");
    if (rate <= 0)
        throw nodeError(
            "ERR_OUT_OF_RANGE",
            'The "options.rate" argument must be a positive integer.',
            RangeError
        );
    if (progress !== undefined && typeof progress !== "function")
        type("options.progress", "a function");
    if (target !== ":memory:") checkPermission("fs.write", target);
    return Promise.resolve().then(() =>
        nativeBackup(database, target, source, destination, rate, progress)
    );
}

// The native SQLite namespace has a distinct, anonymous constructor.
const moduleExports = new (function () {
    this.DatabaseSync = new Proxy(DatabaseSync, {
        apply() {
            throw nodeError(
                "ERR_CONSTRUCT_CALL_REQUIRED",
                "Cannot call constructor without `new`",
                TypeError
            );
        },
    });
    DatabaseSync.prototype.constructor = this.DatabaseSync;
    this.StatementSync = StatementSync;
    this.Session = Session;
    this.constants = sqlite.constants;
    this.backup = backup;
})();

export default moduleExports;
