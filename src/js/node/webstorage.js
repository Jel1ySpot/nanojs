import { codedError, invalidArgValue, nativeError } from "./errors.js";
import { getBuiltin } from "../registry.js";
import codec from "../codec.js";
import web from "../web_platform.js";

const stores = new WeakMap();
const quota = 10 * 1024 * 1024;
const encode = (value) => codec.encodeString(`${value}`, "utf16le");
const decode = (value) => codec.decodeBytes(value, "utf16le");

// Keep quota accounting in the same SQLite statement as each mutation.
function open(file) {
    const { DatabaseSync } = getBuiltin("node:sqlite");
    const db = new DatabaseSync(file, { timeout: 5000 });
    try {
        db.exec(`BEGIN IMMEDIATE;
 CREATE TABLE IF NOT EXISTS nodejs_webstorage(key BLOB PRIMARY KEY NOT NULL, value BLOB NOT NULL) STRICT;
 CREATE TABLE IF NOT EXISTS nodejs_webstorage_state(
 max_size INTEGER NOT NULL DEFAULT ${quota}, total_size INTEGER NOT NULL,
 schema_version INTEGER NOT NULL DEFAULT 0,single_row_ INTEGER PRIMARY KEY DEFAULT 1 CHECK(single_row_=1)) STRICT;
 INSERT OR IGNORE INTO nodejs_webstorage_state(single_row_,total_size,schema_version) VALUES(1,0,1);
 CREATE TRIGGER IF NOT EXISTS nodejs_quota_insert AFTER INSERT ON nodejs_webstorage BEGIN
 UPDATE nodejs_webstorage_state SET total_size=total_size+length(NEW.key)+length(NEW.value);
 SELECT RAISE(ABORT,'QuotaExceeded') FROM nodejs_webstorage_state WHERE total_size>max_size; END;
 CREATE TRIGGER IF NOT EXISTS nodejs_quota_update AFTER UPDATE ON nodejs_webstorage BEGIN
 UPDATE nodejs_webstorage_state SET total_size=total_size+length(NEW.value)+length(NEW.key)-length(OLD.value)-length(OLD.key);
 SELECT RAISE(ABORT,'QuotaExceeded') FROM nodejs_webstorage_state WHERE total_size>max_size; END;
 CREATE TRIGGER IF NOT EXISTS nodejs_quota_delete AFTER DELETE ON nodejs_webstorage BEGIN
 UPDATE nodejs_webstorage_state SET total_size=total_size-length(OLD.key)-length(OLD.value); END;
 COMMIT;`);
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}
function database(self, method, count = 0, required = method ? 1 : 0) {
    const state = stores.get(self);
    if (!state) throw new TypeError("Illegal invocation");
    if (count < required)
        throw codedError(
            "ERR_MISSING_ARGS",
            `Failed to execute '${method}' on 'Storage': ${required} argument${required === 1 ? "" : "s"} required`,
            TypeError
        );
    return (state.db ??= open(state.file));
}
function get(db, key) {
    const row = db.prepare("SELECT value FROM nodejs_webstorage WHERE key=?").get(encode(key));
    return row ? decode(row.value) : null;
}
export class Storage {
    constructor() {
        throw nativeError("ERR_ILLEGAL_CONSTRUCTOR", "Illegal constructor");
    }
    get length() {
        return database(this).prepare("SELECT count(*) AS n FROM nodejs_webstorage").get().n;
    }
    clear() {
        database(this).exec("DELETE FROM nodejs_webstorage");
    }
    getItem(key) {
        return get(database(this, "getItem", arguments.length), key);
    }
    key(index) {
        const row = database(this, "key", arguments.length)
            .prepare("SELECT key FROM nodejs_webstorage ORDER BY key LIMIT 1 OFFSET ?")
            .get(index >>> 0);
        return row ? decode(row.key) : null;
    }
    removeItem(key) {
        database(this, "removeItem", arguments.length)
            .prepare("DELETE FROM nodejs_webstorage WHERE key=?")
            .run(encode(key));
    }
    setItem(key, value) {
        const db = database(this, "setItem", arguments.length, 2);
        const k = encode(key),
            v = encode(value);
        try {
            db.prepare(
                "INSERT INTO nodejs_webstorage(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
            ).run(k, v);
        } catch (error) {
            if (error.code !== "ERR_SQLITE_ERROR" || error.message !== "QuotaExceeded") throw error;
            throw new web.DOMException(
                "Setting the value exceeded the quota",
                "QuotaExceededError"
            );
        }
    }
}
for (const name of ["length", "clear", "getItem", "key", "removeItem", "setItem"])
    Object.defineProperty(Storage.prototype, name, {
        enumerable: true,
        configurable: name !== "length",
    });
const { removeItem, setItem } = Storage.prototype;
const handler = {
    get(target, key, receiver) {
        if (typeof key !== "string" || Reflect.has(target, key))
            return Reflect.get(target, key, receiver);
        return get(database(target), key) ?? undefined;
    },
    set(target, key, value) {
        if (typeof key !== "string") return Reflect.set(target, key, value);
        setItem.call(target, key, value);
        return true;
    },
    has(target, key) {
        return (
            Reflect.has(target, key) ||
            (typeof key === "string" && get(database(target), key) !== null)
        );
    },
    deleteProperty(target, key) {
        if (typeof key !== "string") return Reflect.deleteProperty(target, key);
        removeItem.call(target, key);
        return true;
    },
    ownKeys(target) {
        const keys = database(target)
            .prepare("SELECT key FROM nodejs_webstorage ORDER BY key")
            .all()
            .map((row) => decode(row.key));
        return keys.concat(Reflect.ownKeys(target));
    },
    getOwnPropertyDescriptor(target, key) {
        if (typeof key !== "string" || Reflect.has(target, key))
            return Reflect.getOwnPropertyDescriptor(target, key);
        const value = get(database(target), key);
        if (value !== null) return { value, writable: true, configurable: true, enumerable: true };
    },
    defineProperty(target, key, descriptor) {
        if (typeof key !== "string") return Reflect.defineProperty(target, key, descriptor);
        if (!("value" in descriptor) || descriptor.configurable === false) return false;
        setItem.call(target, key, descriptor.value);
        return true;
    },
    preventExtensions() {
        return false;
    },
};
export function createStorage(file) {
    if (!file)
        throw invalidArgValue("--localstorage-file", "", "is an invalid localStorage location");
    const target = Object.create(Storage.prototype),
        proxy = new Proxy(target, handler);
    const state = { file };
    stores.set(target, state);
    stores.set(proxy, state);
    return proxy;
}
