import { subscribed } from "../diagnostics.js";
export function streamChannel(server, event) {
    return subscribed((server ? "http2.server.stream." : "http2.client.stream.") + event);
}
export function created(stream, server, headers) {
    streamChannel(server, "created")?.publish({ stream, headers });
    if (!stream.pending) started(stream, server, headers);
}
export function started(stream, server, headers) {
    streamChannel(server, "start")?.publish({ stream, headers });
}
export function bodyChunk(stream, chunks) {
    const channel = streamChannel(false, "bodyChunkSent");
    if (!channel) return;
    const data = chunks.allBuffers
        ? chunks.map(({ chunk }) => chunk)
        : chunks.map(({ chunk, encoding }) => ({ chunk, encoding }));
    channel.publish({ stream, data, writev: true, encoding: "" });
}
