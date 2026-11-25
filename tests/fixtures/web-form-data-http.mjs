const assert = (condition, message) => {
    if (!condition) throw new Error(message);
};

const base = "__BASE_URL__";
const form = new FormData();
form.append("field", "hello");
form.append("field", "again");
form.append("file", new File(["payload"], 'a"b.txt', { type: "text/plain" }));

const response = await fetch(base + "/echo", { method: "POST", body: form });
assert(response.status === 200, "status " + response.status);
const echoed = await response.text();
assert(echoed.startsWith("echo:"), "echo prefix");
const body = echoed.slice("echo:".length);
const match = /^--([^\r\n]+)\r\n/.exec(body);
assert(match, "multipart boundary");
const boundary = match[1];
assert(body.endsWith("--" + boundary + "--\r\n"), "multipart terminator");
assert(body.includes('Content-Disposition: form-data; name="field"\r\n\r\nhello\r\n'), "first field");
assert(body.includes('Content-Disposition: form-data; name="field"\r\n\r\nagain\r\n'), "duplicate field");
assert(body.includes('filename="a%22b.txt"'), "escaped filename");
assert(body.includes("Content-Type: text/plain\r\n\r\npayload\r\n"), "file part");
console.log("form-data-http-ok");
