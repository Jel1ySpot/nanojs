import C from "./core.js";

if (!C || typeof C.call !== "function") {
    throw new Error("nanojs:Intl locale hooks require the Intl core");
}

// Constructors are captured after all backends installed; later changes to
// the Intl object or globals cannot alter hook behavior.
const NumberFormatIntrinsic = C.get("NumberFormat");
const CollatorIntrinsic = C.get("Collator");
const DateTimeFormatIntrinsic = C.get("DateTimeFormat");

const fromCharCode = String.fromCharCode;
function caseMap(op, locales, text) {
    const mapped = C.call("locale", op, [caseLocale(locales), C.utf16Hex(text)]);
    if (typeof mapped === "string") return mapped;
    let result = "";
    for (let i = 0; i < mapped.length; i++) result += fromCharCode(mapped[i]);
    return result;
}

const numberValueOf = Number.prototype.valueOf;
const dateGetTime = Date.prototype.getTime;
const bigintValueOf = typeof BigInt === "function" ? BigInt.prototype.valueOf : undefined;

function toLength(value) {
    let number = +value;
    if (!(number > 0)) return 0;
    if (number === Infinity) return Number.MAX_SAFE_INTEGER;
    number = Math.floor(number);
    return number > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : number;
}

function requireCoercible(value, method) {
    if (value === null || value === undefined) {
        throw new TypeError("String.prototype." + method + " called on null or undefined");
    }
    return C.toString(value);
}

function define(target, name, value, length) {
    if (value.name !== name) {
        Object.defineProperty(value, "name", { value: name, configurable: true });
    }
    Object.defineProperty(target, name, {
        value: value,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    if (length !== undefined) {
        Object.defineProperty(value, "length", { value: length, configurable: true });
    }
}

function caseLocale(locales) {
    const requested = C.canonicalLocales(locales);
    if (requested.length === 0) {
        return C.resolve(undefined, undefined, "String").dataLocale;
    }
    return C.resolve([requested[0]], undefined, "String").dataLocale;
}

function requireConstructor(constructor, name) {
    if (typeof constructor !== "function") {
        throw new Error("nanojs:Intl." + name + " is not installed");
    }
    return constructor;
}

const stringHooks = {
    localeCompare(that, locales, options) {
        const left = requireCoercible(this, "localeCompare");
        const right = C.toString(that);
        return new (requireConstructor(CollatorIntrinsic, "Collator"))(locales, options).compare(
            left,
            right
        );
    },
    toLocaleLowerCase(locales) {
        const text = requireCoercible(this, "toLocaleLowerCase");
        return caseMap("toLower", locales, text);
    },
    toLocaleUpperCase(locales) {
        const text = requireCoercible(this, "toLocaleUpperCase");
        return caseMap("toUpper", locales, text);
    },
};

let defaultNumberFormat = null;

const numberHooks = {
    toLocaleString(locales, options) {
        const value = numberValueOf.call(this);
        const NumberFormat = requireConstructor(NumberFormatIntrinsic, "NumberFormat");
        if (locales === undefined && options === undefined) {
            if (defaultNumberFormat === null) {
                defaultNumberFormat = new NumberFormat();
            }
            return defaultNumberFormat.format(value);
        }
        return new NumberFormat(locales, options).format(value);
    },
};

const bigintHooks = {
    toLocaleString(locales, options) {
        if (typeof bigintValueOf !== "function") {
            throw new TypeError("BigInt is not available");
        }
        const value = bigintValueOf.call(this);
        const NumberFormat = requireConstructor(NumberFormatIntrinsic, "NumberFormat");
        return new NumberFormat(locales, options).format(value);
    },
};

const DATE_FIELDS = ["weekday", "year", "month", "day"];
const TIME_FIELDS = [
    "dayPeriod",
    "hour",
    "minute",
    "second",
    "fractionalSecondDigits",
    "timeZoneName",
];

function defineOption(object, key, value) {
    Object.defineProperty(object, key, {
        value: value,
        writable: true,
        enumerable: true,
        configurable: true,
    });
}

function hasAny(object, fields) {
    for (let index = 0; index < fields.length; index += 1) {
        if (object[fields[index]] !== undefined) return true;
    }
    return false;
}

function dateOptions(value, mode, method) {
    if (value === null) {
        throw new TypeError("Date.prototype." + method + " called on null or undefined");
    }
    const source = value === undefined ? undefined : Object(value);
    // A null-prototype copy keeps Object.prototype pollution out of option
    // resolution while preserving user getters' observed values.
    const options = Object.create(null);
    if (source !== undefined) {
        const keys = Object.getOwnPropertyNames(source);
        for (let index = 0; index < keys.length; index += 1) {
            const key = keys[index];
            defineOption(options, key, source[key]);
        }
    }
    const dateStyle = options.dateStyle !== undefined;
    const timeStyle = options.timeStyle !== undefined;
    const dateFields = hasAny(options, DATE_FIELDS);
    const timeFields = hasAny(options, TIME_FIELDS);
    const addDate = () => {
        defineOption(options, "year", "numeric");
        defineOption(options, "month", "numeric");
        defineOption(options, "day", "numeric");
    };
    const addTime = () => {
        defineOption(options, "hour", "numeric");
        defineOption(options, "minute", "numeric");
        defineOption(options, "second", "numeric");
    };
    if (mode === "date") {
        if (!dateStyle && !dateFields) addDate();
    } else if (mode === "time") {
        if (!timeStyle && !timeFields) addTime();
    } else if (!dateStyle && !timeStyle && !dateFields && !timeFields) {
        addDate();
        addTime();
    }
    return options;
}

function formatDate(receiver, locales, options, mode, method) {
    const time = dateGetTime.call(receiver);
    if (!Number.isFinite(time)) return "Invalid Date";
    const DateTimeFormat = requireConstructor(DateTimeFormatIntrinsic, "DateTimeFormat");
    return new DateTimeFormat(locales, dateOptions(options, mode, method)).format(time);
}

const dateHooks = {
    toLocaleString(locales, options) {
        return formatDate(this, locales, options, "both", "toLocaleString");
    },
    toLocaleDateString(locales, options) {
        return formatDate(this, locales, options, "date", "toLocaleDateString");
    },
    toLocaleTimeString(locales, options) {
        return formatDate(this, locales, options, "time", "toLocaleTimeString");
    },
};

const arrayHooks = {
    toLocaleString(locales, options) {
        if (this === null || this === undefined) {
            throw new TypeError("Array.prototype.toLocaleString called on null or undefined");
        }
        const array = Object(this);
        const length = toLength(array.length);
        let result = "";
        for (let index = 0; index < length; index += 1) {
            const element = array[index];
            if (index !== 0) result += ",";
            if (element === undefined || element === null) continue;
            const method = element.toLocaleString;
            if (typeof method === "function") {
                result += C.toString(method.call(element, locales, options));
            } else {
                result += C.toString(element);
            }
        }
        return result;
    },
};

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);

function isTypedArray(value) {
    return (
        ArrayBuffer.isView(value) && Object.prototype.toString.call(value) !== "[object DataView]"
    );
}

const typedArrayHooks = {
    toLocaleString(locales, options) {
        if (!isTypedArray(this)) {
            throw new TypeError(
                "Method %TypedArray%.prototype.toLocaleString called on incompatible receiver"
            );
        }
        const NumberFormat = requireConstructor(NumberFormatIntrinsic, "NumberFormat");
        const formatter = new NumberFormat(locales, options);
        const length = this.length;
        let result = "";
        for (let index = 0; index < length; index += 1) {
            if (index !== 0) result += ",";
            result += formatter.format(this[index]);
        }
        return result;
    },
};

define(String.prototype, "localeCompare", stringHooks.localeCompare, 1);
define(String.prototype, "toLocaleLowerCase", stringHooks.toLocaleLowerCase, 0);
define(String.prototype, "toLocaleUpperCase", stringHooks.toLocaleUpperCase, 0);
define(Number.prototype, "toLocaleString", numberHooks.toLocaleString, 0);
if (typeof bigintValueOf === "function") {
    define(BigInt.prototype, "toLocaleString", bigintHooks.toLocaleString, 0);
}
const intrinsicString = Date.prototype.toString;
const intrinsicTime = Date.prototype.toTimeString;
let zoneFormat, zoneId;
function withZone(date, stringify) {
    const text = stringify.call(date);
    if (!/GMT[+-]\d{4}$/.test(text)) return text;
    const zone = globalThis.process?.env?.TZ;
    if (!zoneFormat || zone !== zoneId) {
        const options = { timeZoneName: "long" };
        if (zone) options.timeZone = zone;
        try {
            zoneFormat = new DateTimeFormatIntrinsic(undefined, options);
        } catch (error) {
            if (!(error instanceof RangeError)) throw error;
            return text;
        }
        zoneId = zone;
    }
    const name = zoneFormat
        .formatToParts(dateGetTime.call(date))
        .find((part) => part.type === "timeZoneName");
    return name ? text + " (" + name.value + ")" : text;
}
define(
    Date.prototype,
    "toString",
    function toString() {
        return withZone(this, intrinsicString);
    },
    0
);
define(
    Date.prototype,
    "toTimeString",
    function toTimeString() {
        return withZone(this, intrinsicTime);
    },
    0
);
define(Date.prototype, "toLocaleString", dateHooks.toLocaleString, 0);
define(Date.prototype, "toLocaleDateString", dateHooks.toLocaleDateString, 0);
define(Date.prototype, "toLocaleTimeString", dateHooks.toLocaleTimeString, 0);
define(Array.prototype, "toLocaleString", arrayHooks.toLocaleString, 0);
define(typedArrayPrototype, "toLocaleString", typedArrayHooks.toLocaleString, 0);
