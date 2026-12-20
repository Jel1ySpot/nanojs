import { Buffer } from "../buffer.js";
const FRAME_HEADER = 9;
function* segments(bytes) {
    let at = 0;
    if (bytes[0] === 80 && bytes[1] === 82 && bytes[2] === 73) {
        yield bytes.subarray(0, 24);
        at = 24;
    }
    while (at < bytes.length) {
        const start = at;
        const length = (bytes[at] << 16) | (bytes[at + 1] << 8) | bytes[at + 2];
        const type = bytes[at + 3],
            flags = bytes[at + 4];
        at += FRAME_HEADER + length;
        if (type !== 0 || !length) {
            yield bytes.subarray(start, at);
            continue;
        }
        const payload = start + FRAME_HEADER;
        yield bytes.subarray(start, payload);
        if (flags & 8) {
            const padding = bytes[payload];
            yield bytes.subarray(payload, payload + 1);
            if (at - padding > payload + 1) yield bytes.subarray(payload + 1, at - padding);
            if (padding) yield bytes.subarray(at - padding, at);
        } else yield bytes.subarray(payload, at);
    }
}
export function send(socket, output) {
    const bytes = Buffer.from(output.buffer, output.byteOffset, output.byteLength);
    // Keep a backpressured batch in one write. Splitting it across a JS
    // Duplex would start more writes after the peer reset the stream.
    if (socket._handle || bytes.length >= socket.writableHighWaterMark) return socket.write(bytes);
    let ready = true;
    for (const chunk of segments(bytes)) if (!socket.write(chunk)) ready = false;
    return ready;
}
