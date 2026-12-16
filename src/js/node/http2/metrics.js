import { beginTiming } from "../perf_hooks/observe.js";
import { getBuiltin } from "../../registry.js";
import native from "njs:native/http2";
import { kId, kStreams, kClient } from "./symbols.js";
const debug = getBuiltin("util").debuglog("http2");
let warned = false;
export function trackSession(session) {
    const type = session[kClient] ? "client" : "server";
    if (debug.enabled) {
        if (!warned) {
            warned = true;
            process.emitWarning(
                "Setting the NODE_DEBUG environment variable to 'http2' can expose sensitive data (such as passwords, tokens and authentication headers) in the resulting log."
            );
        }
        session._logName = "Http2Session " + type + " (" + session[kId] + ")";
    }
    const record = beginTiming("http2");
    if (!record) return;
    session._metrics = {
        record,
        type,
        streamCount: 0,
        maxConcurrentStreams: 0,
        bytesWritten: 0,
        bytesRead: 0,
        pingRTT: 0,
        duration: 0,
    };
}
export function finishSession(session) {
    const metrics = session._metrics;
    if (!metrics) return;
    const { record, duration, ...detail } = metrics;
    [detail.framesReceived, detail.framesSent] = native._frameCounts(session[kId]);
    detail.streamAverageDuration = duration / (detail.streamCount || 1);
    record("Http2Session", detail);
}
export function trackStream(stream) {
    const session = stream.session;
    if (session._logName)
        stream._logName =
            "HttpStream " + stream.id + " (" + stream.id + ") [" + session._logName + "]";
    const stats = session._metrics;
    if (!stats) return;
    stats.streamCount++;
    stats.maxConcurrentStreams = Math.max(stats.maxConcurrentStreams, session[kStreams].size + 1);
    const record = beginTiming("http2");
    if (!record) return;
    const metrics = (stream._metrics = {
        start: performance.now(),
        bytesRead: 0,
        bytesWritten: 0,
        timeToFirstHeader: 0,
        timeToFirstByte: 0,
        timeToFirstByteSent: 0,
    });
    stream.once("close", () => {
        const { start, ...detail } = metrics;
        stats.duration += performance.now() - start;
        record("Http2Stream", detail);
    });
}
export { debug };
