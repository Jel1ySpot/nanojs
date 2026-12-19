import { createWebSocket } from "./websocket.js";
import native from "njs:native/fetch";
import codec from "./codec.js";
export { CloseEvent } from "./websocket.js";

function connect(url, headers, options, { upgrade, receive, fail, finish }) {
    if (options.agent || options.proxyEnv)
        throw new TypeError("Proxy agents require the node feature");
    const pending = native.upgrade(url.href.replace(/^ws/, "http"), Object.entries(headers));
    let timer,
        writes = Promise.resolve();
    function destroy() {
        if (socket.destroyed) return;
        socket.destroyed = true;
        socket.writable = false;
        clearTimeout(timer);
        native.socketClose(pending.id);
    }
    const socket = {
        writable: true,
        destroyed: false,
        destroy,
        write(data, done) {
            writes = writes
                .then(() => native.socketWrite(pending.id, data))
                .then(done)
                .catch(fail);
        },
        end() {
            this.writable = false;
            writes.then(() => {
                destroy();
                finish();
            });
        },
        setTimeout(ms, fn) {
            timer = setTimeout(fn, ms);
        },
    };
    pending
        .then(async (head) => {
            if (socket.destroyed) return;
            const lines = codec.bytesToBinaryString(head).split("\r\n");
            const statusCode = /^HTTP\/1\.1 101(?: |$)/.test(lines.shift()) ? 101 : 0;
            const fields = Object.create(null);
            for (const line of lines) {
                if (!line) break;
                const i = line.indexOf(":");
                if (i < 1) throw new TypeError("Invalid upgrade header");
                const key = line.slice(0, i).toLowerCase();
                fields[key] = (fields[key] ? fields[key] + "," : "") + line.slice(i + 1).trim();
            }
            upgrade({ statusCode, headers: fields }, socket, new Uint8Array());
            while (socket.writable) {
                const bytes = await native.socketRead(pending.id);
                if (!bytes.length) {
                    socket.end();
                    break;
                }
                receive(bytes);
            }
        })
        .catch(() => {
            if (!socket.destroyed) {
                destroy();
                fail();
            }
        });
    return socket;
}
export const WebSocket = createWebSocket(connect);
