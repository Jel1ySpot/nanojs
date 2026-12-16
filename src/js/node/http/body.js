import { Buffer } from "../buffer.js";

export function flushChunks(message, coalesce = false) {
    if (!message.socket || !message._chunks.length) return;
    const callbacks = message._writeCallbacks.splice(0);
    const parts = [];
    if (!message._flushed) parts.push(Buffer.from(message._header, "latin1"));
    const chunks =
        coalesce && message.chunkedEncoding && message._chunks.length > 1
            ? [Buffer.concat(message._chunks)]
            : message._chunks;
    for (const body of chunks) {
        if (!body.length) continue;
        if (message.chunkedEncoding)
            parts.push(Buffer.from(body.length.toString(16) + "\r\n"), body, Buffer.from("\r\n"));
        else parts.push(body);
    }
    message._flushed = true;
    message._chunks.length = 0;
    message._length = 0;
    const done = (error) => {
        if (error) message._writeFailure = error;
        else message._scheduleDrain();
        for (const callback of callbacks) callback(error);
    };
    if (!parts.length) process.nextTick(done);
    else message.socket.write(parts.length === 1 ? parts[0] : Buffer.concat(parts), done);
}
