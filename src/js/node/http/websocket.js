import { createWebSocket } from "../../websocket.js";
import { getBuiltin } from "../../registry.js";
import { Buffer } from "../buffer.js";
export { MessageEvent, CloseEvent } from "../../websocket.js";

function connect(url, headers, options, { upgrade, receive, fail, finish }) {
    const transport = getBuiltin(url.protocol === "wss:" ? "https" : "http");
    const req = transport.get({
        hostname: url.hostname,
        port: url.port || undefined,
        path: url.pathname + url.search,
        agent:
            options.agent ??
            (options.proxyEnv ? new transport.Agent({ proxyEnv: options.proxyEnv }) : false),
        headers,
    });
    req.once("error", fail);
    req.once("response", (res) => {
        res.destroy();
        fail();
    });
    req.once("upgrade", (res, socket, head) => {
        socket.on("error", fail);
        socket.on("data", receive);
        socket.once("end", () => socket.end());
        socket.once("close", finish);
        upgrade(res, socket, head);
    });
    return req;
}
const compression = {
    deflate(bytes) {
        const zlib = getBuiltin("zlib");
        return zlib
            .deflateRawSync(bytes, { finishFlush: zlib.constants.Z_SYNC_FLUSH })
            .subarray(0, -4);
    },
    inflater(keep, limit, windowBits) {
        const zlib = getBuiltin("zlib");
        const history = 1 << windowBits;
        let dictionary;
        return (bytes) => {
            const out = zlib.inflateRawSync(Buffer.concat([bytes, Buffer.from([0, 0, 255, 255])]), {
                finishFlush: zlib.constants.Z_SYNC_FLUSH,
                maxOutputLength: limit,
                windowBits,
                dictionary,
            });
            if (keep)
                dictionary = Buffer.from(
                    Buffer.concat([dictionary ?? Buffer.alloc(0), out.subarray(-history)]).subarray(
                        -history
                    )
                );
            return out;
        };
    },
};
export const WebSocket = createWebSocket(connect, compression);
