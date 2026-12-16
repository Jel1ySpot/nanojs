import { Buffer } from "../buffer.js";
const client = Buffer.from("\0nodejs:tls:session:2\0"),
    server = Buffer.from("\0nodejs:tls:server-session:2\0");
function identity(options) {
    return options.servername || options.host || options.socket?._host || "localhost";
}
export function encodeSession(options, raw, authorized) {
    const local = typeof options === "string";
    const host = Buffer.from(local ? options : identity(options));
    const header = Buffer.alloc(3);
    header[0] = authorized ? 1 : 0;
    header.writeUInt16BE(host.length, 1);
    return Buffer.concat([local ? server : client, header, host, raw]);
}
export function decodeSession(options, data) {
    if (!data) return null;
    const local = typeof options === "string";
    const bytes = Buffer.from(data, "latin1");
    const prefix = local ? server : client;
    const strict = !local && options.rejectUnauthorized !== false;
    if (!bytes.subarray(0, prefix.length).equals(prefix)) return !local && !strict ? bytes : null;
    const start = prefix.length + 3;
    if (bytes.length < start || (strict && !(bytes[prefix.length] & 1))) return null;
    const end = start + bytes.readUInt16BE(prefix.length + 1);
    return end < bytes.length &&
        bytes.toString("utf8", start, end) === (local ? options : identity(options))
        ? bytes.subarray(end)
        : null;
}
