(function bootstrapWebFormData() {
"use strict";

// Non-DOM FormData. Entry values are strings or File objects; the multipart
// encoder is synchronous because the buffered fetch transport consumes the
// complete body before dispatch. Blob and File live in nanojs:blob and expose
// byte-backed storage that File copies through the codec-backed Blob path.

const codec = globalThis.__njs_codec;
if (!codec) {
    throw new Error("nanojs:FormData requires the codec bootstrap");
}

const BlobClass = globalThis.__njs_blob_class;
const FileClass = globalThis.__njs_file_class;
if (typeof BlobClass !== "function" || typeof FileClass !== "function") {
    throw new Error("nanojs:FormData requires the Blob bootstrap");
}

const CRLF = codec.encodeString("\r\n", "utf8");

function toDOMString(value) {
    if (typeof value === "symbol") {
        throw new TypeError("Cannot convert a Symbol value to a string");
    }
    return String(value);
}

// Web IDL USVString conversion: replace unpaired UTF-16 surrogates with U+FFFD.
function toUSVString(value) {
    const input = toDOMString(value);
    let output = "";
    for (let index = 0; index < input.length; index += 1) {
        const code = input.charCodeAt(index);
        if (code >= 0xd800 && code <= 0xdbff) {
            const next = index + 1 < input.length ? input.charCodeAt(index + 1) : 0;
            if (next >= 0xdc00 && next <= 0xdfff) {
                output += input[index] + input[index + 1];
                index += 1;
            } else {
                output += "\ufffd";
            }
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            output += "\ufffd";
        } else {
            output += input[index];
        }
    }
    return output;
}

function requireArguments(count, required, method) {
    if (count < required) {
        throw new TypeError(
            "FormData." + method + " requires at least " + required + " argument" +
                (required === 1 ? "" : "s"),
        );
    }
}

function entryList(formData) {
    if (!(formData instanceof FormData)) {
        throw new TypeError("Illegal invocation");
    }
    return formData._entries;
}

function entryFromValue(name, value, filename) {
    if (value instanceof FileClass) {
        // A File keeps its identity unless a filename override is requested.
        if (filename === undefined) return { name: name, value: value };
        return {
            name: name,
            value: new FileClass([value], toUSVString(filename), {
                type: value.type,
                lastModified: value.lastModified,
            }),
        };
    }
    if (value instanceof BlobClass) {
        const blobName = filename === undefined ? "blob" : toUSVString(filename);
        return {
            name: name,
            value: new FileClass([value], blobName, {
                type: value.type,
                lastModified: Date.now(),
            }),
        };
    }
    // The Web IDL string overload ignores a supplied filename argument.
    return { name: name, value: toUSVString(value) };
}

function normalizeLineBreaks(value) {
    return value.replace(/\r\n|\r|\n/g, "\r\n");
}

function escapeMultipartName(value) {
    return normalizeLineBreaks(value)
        .replace(/\r\n/g, "%0D%0A")
        .replace(/\r/g, "%0D")
        .replace(/\n/g, "%0A")
        .replace(/"/g, "%22");
}

let boundaryCounter = 0;

function randomBoundary() {
    const cryptoObject = globalThis.crypto;
    if (cryptoObject && typeof cryptoObject.randomUUID === "function") {
        return "----nanojs-formdata-" + cryptoObject.randomUUID();
    }
    if (cryptoObject && typeof cryptoObject.getRandomValues === "function") {
        const bytes = cryptoObject.getRandomValues(new Uint8Array(16));
        boundaryCounter += 1;
        let suffix = "-" + boundaryCounter.toString(36) + "-";
        for (let index = 0; index < bytes.length; index += 1) {
            suffix += bytes[index].toString(16).padStart(2, "0");
        }
        return "----nanojs-formdata" + suffix;
    }
    throw new Error("nanojs:FormData multipart encoding requires WebCrypto");
}

function concatenate(chunks) {
    let length = 0;
    for (const chunk of chunks) length += chunk.length;
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return bytes;
}

function* entryIterator(entries) {
    for (const entry of entries) {
        yield [entry.name, entry.value];
    }
}

function* keyIterator(entries) {
    for (const entry of entries) {
        yield entry.name;
    }
}

function* valueIterator(entries) {
    for (const entry of entries) {
        yield entry.value;
    }
}

function encodeFormData(formData) {
    const entries = entryList(formData);
    const boundary = randomBoundary();
    const boundaryLine = codec.encodeString("--" + boundary, "utf8");
    const chunks = [];
    for (const entry of entries) {
        chunks.push(boundaryLine, CRLF);
        if (entry.value instanceof BlobClass) {
            const file = entry.value;
            const filename = file instanceof FileClass ? file.name : "blob";
            const contentType = file.type || "application/octet-stream";
            chunks.push(codec.encodeString(
                "Content-Disposition: form-data; name=\"" +
                    escapeMultipartName(entry.name) +
                    "\"; filename=\"" +
                    escapeMultipartName(filename) +
                    "\"\r\n" +
                    "Content-Type: " +
                    contentType +
                    "\r\n\r\n",
                "utf8",
            ));
            chunks.push(file._bytes, CRLF);
        } else {
            chunks.push(codec.encodeString(
                "Content-Disposition: form-data; name=\"" +
                    escapeMultipartName(entry.name) +
                    "\"\r\n\r\n",
                "utf8",
            ));
            chunks.push(codec.encodeString(normalizeLineBreaks(entry.value), "utf8"), CRLF);
        }
    }
    chunks.push(codec.encodeString("--" + boundary + "--\r\n", "utf8"));
    return {
        bytes: concatenate(chunks),
        contentType: "multipart/form-data; boundary=" + boundary,
    };
}

class FormData {
    constructor(form = undefined) {
        if (arguments.length > 0 && form !== undefined) {
            throw new TypeError(
                "nanojs:FormData(HTMLFormElement) is not supported in a non-DOM runtime",
            );
        }
        Object.defineProperty(this, "_entries", {
            configurable: true,
            enumerable: false,
            writable: true,
            value: [],
        });
    }

    append(name, value, filename = undefined) {
        requireArguments(arguments.length, 2, "append");
        const entries = entryList(this);
        entries.push(entryFromValue(toUSVString(name), value, filename));
    }

    delete(name) {
        requireArguments(arguments.length, 1, "delete");
        const entries = entryList(this);
        const target = toUSVString(name);
        for (let index = entries.length - 1; index >= 0; index -= 1) {
            if (entries[index].name === target) entries.splice(index, 1);
        }
    }

    get(name) {
        requireArguments(arguments.length, 1, "get");
        const entries = entryList(this);
        const target = toUSVString(name);
        for (const entry of entries) {
            if (entry.name === target) return entry.value;
        }
        return null;
    }

    getAll(name) {
        requireArguments(arguments.length, 1, "getAll");
        const entries = entryList(this);
        const target = toUSVString(name);
        const values = [];
        for (const entry of entries) {
            if (entry.name === target) values.push(entry.value);
        }
        return values;
    }

    has(name) {
        requireArguments(arguments.length, 1, "has");
        const entries = entryList(this);
        const target = toUSVString(name);
        for (const entry of entries) {
            if (entry.name === target) return true;
        }
        return false;
    }

    set(name, value, filename = undefined) {
        requireArguments(arguments.length, 2, "set");
        const entries = entryList(this);
        const target = toUSVString(name);
        const replacement = entryFromValue(target, value, filename);
        let first = -1;
        for (let index = 0; index < entries.length; index += 1) {
            if (entries[index].name === target) {
                first = index;
                break;
            }
        }
        if (first === -1) {
            entries.push(replacement);
            return;
        }
        entries[first] = replacement;
        for (let index = entries.length - 1; index > first; index -= 1) {
            if (entries[index].name === target) entries.splice(index, 1);
        }
    }

    forEach(callback, thisArg = undefined) {
        requireArguments(arguments.length, 1, "forEach");
        if (typeof callback !== "function") {
            throw new TypeError("FormData.forEach callback must be a function");
        }
        const entries = entryList(this);
        for (const entry of entries) {
            callback.call(thisArg, entry.value, entry.name, this);
        }
    }

    entries() {
        return entryIterator(entryList(this));
    }

    keys() {
        return keyIterator(entryList(this));
    }

    values() {
        return valueIterator(entryList(this));
    }
}

Object.defineProperty(FormData.prototype, Symbol.iterator, {
    configurable: true,
    writable: true,
    value: FormData.prototype.entries,
});

Object.defineProperty(FormData.prototype, Symbol.toStringTag, {
    configurable: true,
    value: "FormData",
});

Object.defineProperty(globalThis, "FormData", {
    configurable: true,
    enumerable: false,
    writable: true,
    value: FormData,
});

Object.defineProperty(globalThis, "__njs_form_data_encode", {
    configurable: true,
    enumerable: false,
    writable: false,
    value: encodeFormData,
});
})();
