const queueOverhead = 256;
function buffered(stream) {
    return (
        stream.readableLength +
        (stream._readableState.buffer.length - stream._readableState.bufferIndex) * queueOverhead
    );
}
export function account(session, stream) {
    const current = stream.destroyed
        ? 0
        : buffered(stream) + (stream._request ? buffered(stream._request) : 0);
    session._buffered += current - (stream._memory ?? 0);
    stream._memory = current;
    if (session.destroyed) return;
    if (session._buffered >= session._budget && !session._paused) {
        session._paused = true;
        session._transport.pause();
    } else if (session._paused && session._buffered < session._budget / 2) {
        session._paused = false;
        session._transport.resume();
    }
}
export function admit(session, headers) {
    let size = 0;
    for (const [name, value] of headers) size += name.length + value.length + 32;
    if (session._headerMemory + session._buffered + session._queued + size > session._budget)
        return 0;
    session._headerMemory += size;
    return size;
}
