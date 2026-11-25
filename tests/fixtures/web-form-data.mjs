const assert = (condition, message) => {
    if (!condition) throw new Error(message);
};

const fd = new FormData();
assert(Object.prototype.toString.call(fd) === "[object FormData]", "toStringTag");
assert(Object.keys(fd).length === 0 && JSON.stringify(fd) === "{}", "internal state is not enumerable");

fd.append("a", "1");
fd.append("a", "2");
fd.append("b", "3");
assert(fd.get("a") === "1", "get first");
assert(fd.get("missing") === null, "get missing");
assert(fd.getAll("a").join(",") === "1,2", "getAll duplicates");
assert(fd.getAll("missing").length === 0, "getAll missing");
assert(fd.has("b") && !fd.has("missing"), "has");
assert(JSON.stringify([...fd.keys()]) === '["a","a","b"]', "keys order");
assert(JSON.stringify([...fd.values()]) === '["1","2","3"]', "values order");
assert(
    JSON.stringify([...fd]) === '[["a","1"],["a","2"],["b","3"]]',
    "entries iterator",
);
assert(JSON.stringify([...fd.entries()]) === JSON.stringify([...fd]), "entries method");

let callerThis = null;
const seen = [];
fd.forEach(function (value, name, owner) {
    assert(owner === fd, "forEach owner");
    callerThis = this;
    seen.push(name + "=" + value);
}, "token");
assert(callerThis === "token", "forEach thisArg");
assert(seen.join(",") === "a=1,a=2,b=3", "forEach order");

fd.set("a", "9");
assert(fd.getAll("a").join(",") === "9", "set collapses duplicates");
assert(JSON.stringify([...fd.entries()]) === '[["a","9"],["b","3"]]', "set order");
fd.set("c", "4");
assert(JSON.stringify([...fd.entries()]) === '[["a","9"],["b","3"],["c","4"]]', "set appends");
fd.delete("b");
assert(JSON.stringify([...fd.entries()]) === '[["a","9"],["c","4"]]', "delete");

const usv = new FormData();
usv.append("n\uD800", "v\uDC00");
assert([...usv.keys()][0] === "n\uFFFD", "USVString name");
assert(usv.get("n\uFFFD") === "v\uFFFD", "USVString value");
usv.append(1, null);
assert(usv.get("1") === "null", "string conversion");
usv.append("key\u{1F600}", "value\u{1F600}");
assert(usv.get("key\u{1F600}") === "value\u{1F600}", "surrogate pairs preserved");
usv.append("ignored", "value", "ignored.txt");
assert(usv.get("ignored") === "value", "string filename ignored");

const file = new File(["payload"], 'a"b.txt', { type: "TEXT/plain" });
const withFile = new FormData();
withFile.append("file", file);
withFile.append("renamed", file, "override\n.txt");
const stored = withFile.get("file");
assert(stored === file, "append preserves File identity");
assert(stored.name === 'a"b.txt' && stored.type === "text/plain" && stored.size === 7, "file metadata");
assert((await stored.text()) === "payload", "file bytes");
assert(withFile.get("renamed").name === "override\n.txt", "filename override");
const stamped = new File(["stamped"], "stamped.txt", { lastModified: 12345 });
withFile.append("stamped", stamped);
assert(withFile.get("stamped") === stamped, "File lastModified identity");
withFile.append("stamped-override", stamped, "renamed.txt");
assert(
    withFile.get("stamped-override").lastModified === 12345 &&
        withFile.get("stamped-override").name === "renamed.txt",
    "filename override preserves lastModified",
);
assert(FormData.length === 0, "constructor length");
assert(FormData.prototype.append.length === 2, "append length");
assert(FormData.prototype.set.length === 2, "set length");
assert(FormData.prototype.entries.length === 0, "entries length");
assert(FormData.prototype.forEach.length === 1, "forEach length");
assert(
    FormData.prototype[Symbol.iterator] === FormData.prototype.entries,
    "iterator aliases entries",
);
let immediateBrandError = false;
try {
    FormData.prototype.entries.call({});
} catch (error) {
    immediateBrandError = error instanceof TypeError;
}
assert(immediateBrandError, "entries brand checks eagerly");
const blobFile = withFile.get("blob-not-present");
assert(blobFile === null, "missing blob field");
const binary = new Uint8Array([0, 13, 10, 255, 128]);
withFile.append("binary", new Blob([binary], { type: "application/octet-stream" }));
const binaryStored = withFile.get("binary");
assert(binaryStored instanceof File && binaryStored.name === "blob", "blob becomes File blob");
assert(binaryStored.size === binary.length, "blob bytes size");
withFile.append("named-blob", new Blob(["named"]), "override.bin");
assert(withFile.get("named-blob").name === "override.bin", "Blob filename override");

const errors = [
    () => withFile.append("x"),
    () => withFile.get(),
    () => withFile.getAll(),
    () => withFile.has(),
    () => withFile.delete(),
    () => withFile.set("x"),
    () => withFile.forEach(),
    () => new FormData({}),
    () => withFile.append.call({}, "x", "y"),
];
for (const attempt of errors) {
    let typeError = false;
    try {
        attempt();
    } catch (error) {
        typeError = error instanceof TypeError;
    }
    assert(typeError, "expected TypeError from " + attempt);
}

const serialized = new FormData();
serialized.append("line\nname", "a\nb\rc\r\nd");
serialized.append("quoted\"name", "quoted");
serialized.append("file", new File([binary], 'x"y\r\nz.bin', { type: "application/octet-stream" }));
const response = new Response(serialized);
const contentType = response.headers.get("content-type");
const match = /^multipart\/form-data; boundary=(.+)$/.exec(contentType || "");
assert(match, "inferred Response content type: " + contentType);
const boundary = match[1];
const body = new Uint8Array(await response.arrayBuffer());
const text = new TextDecoder("utf-8", { fatal: false }).decode(body);
assert(text.startsWith("--" + boundary + "\r\n"), "leading boundary");
assert(text.endsWith("--" + boundary + "--\r\n"), "closing boundary");
assert(text.includes('Content-Disposition: form-data; name="line%0D%0Aname"\r\n\r\na\r\nb\r\nc\r\nd\r\n'), "CRLF normalization");
assert(text.includes('name="quoted%22name"'), "quoted name escaping");
assert(text.includes('filename="x%22y%0D%0Az.bin"'), "quoted filename escaping");
assert(text.includes("Content-Type: application/octet-stream\r\n\r\n"), "file content type");
let binaryAt = -1;
for (let index = 0; index + binary.length <= body.length; index += 1) {
    let equal = true;
    for (let offset = 0; offset < binary.length; offset += 1) {
        if (body[index + offset] !== binary[offset]) {
            equal = false;
            break;
        }
    }
    if (equal) {
        binaryAt = index;
        break;
    }
}
assert(binaryAt >= 0, "file bytes preserved");
assert(!text.includes("blob-not-present"), "unexpected field");

const otherResponse = new Response(serialized);
const otherType = otherResponse.headers.get("content-type");
assert(otherType !== contentType, "fresh boundary per body");

const empty = new FormData();
const emptyResponse = new Response(empty);
const emptyContentType = emptyResponse.headers.get("content-type") || "";
const emptyBoundary = emptyContentType.slice("multipart/form-data; boundary=".length);
assert(emptyBoundary.length > 0, "empty FormData still has a boundary");
assert((await emptyResponse.text()) === "--" + emptyBoundary + "--\r\n", "empty FormData body");

const untyped = new FormData();
untyped.append("untyped", new Blob([new Uint8Array([1, 2])]));
const untypedResponse = new Response(untyped);
const untypedText = await untypedResponse.text();
assert(untyped.get("untyped").type === "", "untyped Blob stays untyped");
assert(
    untypedText.includes(
        'name="untyped"; filename="blob"\r\nContent-Type: application/octet-stream\r\n\r\n',
    ),
    "untyped Blob part content type",
);

const request = new Request("http://example.test/upload", { method: "POST", body: serialized });
const requestType = request.headers.get("content-type");
assert(/^multipart\/form-data; boundary=/.test(requestType || ""), "inferred Request content type");
const requestBoundary = requestType.slice("multipart/form-data; boundary=".length);
const requestBody = await request.text();
assert(requestBody.startsWith("--" + requestBoundary + "\r\n"), "Request body boundary");
assert(requestBody.endsWith("--" + requestBoundary + "--\r\n"), "Request body terminator");
assert(
    new Request("http://example.test/upload", {
        method: "POST",
        headers: { "content-type": "application/custom" },
        body: serialized,
    }).headers.get("content-type") === "application/custom",
    "explicit Request content type is preserved",
);
assert(
    new Response(serialized, { headers: { "content-type": "application/custom" } })
        .headers.get("content-type") === "application/custom",
    "explicit Response content type is preserved",
);

const blobResponse = new Response(new Blob(["blob-body"], { type: "text/plain" }));
assert(blobResponse.headers.get("content-type") === "text/plain", "Blob content type");
assert((await blobResponse.text()) === "blob-body", "Blob body");
const fileResponse = new Response(new File(["file-body"], "body.txt"));
assert(fileResponse.headers.get("content-type") === null, "untyped File content type");
assert((await fileResponse.text()) === "file-body", "File body");

console.log("form-data-ok");
