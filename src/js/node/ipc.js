import { getBuiltin } from "../registry.js";
import net from "njs:native/net";
import runtime from "njs:native/runtime";
import { Buffer } from "./buffer.js";
import { networkTransfers } from "../clone_state.js";
import { codedError, invalidArgType, missingArgs } from "./errors.js";

// Control frames share the ordered IPC write queue. A raw NUL cannot begin
// JSON, so application messages never collide with the cluster protocol.
const channels = new WeakMap();
const controlFrames = new WeakSet();

export function registerChannel(peer, enqueue, advanced) {
    channels.set(peer, { enqueue, advanced });
}

export function onControl(peer, receive) {
    channels.get(peer).receive = receive;
}

export function sendControl(peer, message, callback, handle) {
    if (!peer.connected) return false;
    if (peer === process && !handle) {
        const frame = { cmd: "NODE_CLUSTER", ...message };
        controlFrames.add(frame);
        return peer.send(frame, callback);
    }
    channels.get(peer).enqueue({ text: "\0" + JSON.stringify(message), callback, handle });
    return true;
}

let nextSocket = 1;
function track(peer, socket) {
    const server = socket.server;
    if (!server || !socket._serverClose) return "";
    const channel = channels.get(peer);
    if (!channel.sockets) {
        channel.sockets = new Map();
        peer.once("disconnect", () => {
            for (const release of channel.sockets.values()) release();
            channel.sockets.clear();
        });
    }
    const token = nextSocket++;
    const release = socket._serverClose;
    socket.off("close", release);
    socket._serverClose = null;
    server._workers ??= [];
    if (!server._workers.includes(peer)) server._workers.push(peer);
    channel.sockets.set(token, () => {
        channel.sockets.delete(token);
        if (![...channel.sockets.values()].some((item) => item.server === server))
            server._workers.splice(server._workers.indexOf(peer), 1);
        release();
    });
    channel.sockets.get(token).server = server;
    return String(token);
}
function transfer(peer, socket, options, callback, text) {
    const item = { text, callback };
    if (socket == null) return item;
    const { Server, Socket, BoundSocket } = getBuiltin("net");
    const server = clusterIO.serverHandles.get(socket);
    if (server) socket = server;
    if (socket instanceof Server) {
        if (socket._handle) {
            item.text = "\x02" + text;
            item.handle = { id: socket._handle.id, kind: "listener" };
        }
        return item;
    }
    if (socket instanceof BoundSocket) {
        const state = networkTransfers.get(socket);
        const id = state.handle();
        if (!id) {
            let pipe = false;
            try {
                pipe = socket.isPipe;
            } catch (error) {
                if (error.code !== "ERR_SOCKET_HANDLE_ADOPTED") throw error;
            }
            if (pipe)
                throw codedError(
                    "ERR_INVALID_HANDLE_TYPE",
                    "This handle type cannot be sent",
                    TypeError
                );
            throw codedError(
                "ERR_WORKER_HANDLE_NOT_TRANSFERABLE",
                "The socket is not transferable"
            );
        }
        state.detach();
        item.text = "\x03" + text;
        item.handle = { id, kind: "bound" };
        item.callback = (err) => {
            net._releaseBound(id);
            if (callback) callback(err);
            else if (err) peer.emit("error", err);
        };
        return item;
    }
    if (socket instanceof getBuiltin("dgram").Socket) {
        item.handle = { id: socket.__handleId, kind: "udp" };
        item.text = (socket.type === "udp4" ? "\x04" : "\x06") + text;
        return item;
    }
    if (!(socket instanceof Socket))
        throw codedError("ERR_INVALID_HANDLE_TYPE", "This handle type cannot be sent", TypeError);
    const id = socket._handle?.id;
    if (!id) return item;
    item.handle = { id, kind: "stream" };
    const token = options?.keepOpen ? "" : track(peer, socket);
    item.text = "\x01" + token + ":" + text;
    if (!options?.keepOpen) {
        net._detachSocket(id);
        socket._handle = null;
        socket.destroy();
        item.callback = (error) => {
            net._releaseSocket(id);
            if (error && token) channels.get(peer).sockets.get(Number(token))?.();
            if (callback) callback(error);
            else if (error) peer.emit("error", error);
        };
    }
    return item;
}

export function encodeMessage(peer, message, socket, options, callback) {
    if (controlFrames.delete(message)) return { text: "\0" + JSON.stringify(message), callback };
    if (message === undefined) throw missingArgs("message");
    if (!["string", "object", "number", "boolean"].includes(typeof message))
        throw invalidArgType("message", ["string", "object", "number", "boolean"], message);
    let text;
    try {
        text = channels.get(peer).advanced
            ? runtime.load("structured_clone.js").encodeProcessMessage(message, Buffer)
            : JSON.stringify(message);
    } catch (cause) {
        const error = codedError("ERR_CHILD_IPC_MESSAGE_NOT_SERIALIZABLE", cause.message);
        error.cause = cause;
        throw error;
    }
    if (typeof text !== "string")
        throw codedError("ERR_CHILD_IPC_MESSAGE_NOT_SERIALIZABLE", "Invalid IPC message");
    const limit = channels.get(peer).advanced ? 16 : 4;
    if (Buffer.byteLength(text) + (socket ? 18 : 0) > limit * 1024 * 1024)
        throw codedError(
            "ERR_CHILD_IPC_MESSAGE_TOO_LARGE",
            "IPC message exceeds " + limit + " MiB"
        );
    return transfer(peer, socket, options, callback, text);
}

export function decodeMessage(peer, text) {
    if (text[0] === "\0") return { control: JSON.parse(text.slice(1)) };
    const kind = text.charCodeAt(0);
    if (kind === 5) {
        channels.get(peer).sockets?.get(Number(text.slice(1)))?.();
        return;
    }
    const hasSocket = [1, 2, 3, 4, 6].includes(kind);
    if (hasSocket) text = text.slice(1);
    let token;
    if (kind === 1) {
        const end = text.indexOf(":");
        token = text.slice(0, end);
        text = text.slice(end + 1);
    }
    const message = channels.get(peer).advanced
        ? runtime.load("structured_clone.js").decodeProcessMessage(text, Buffer)
        : JSON.parse(text);
    let socket;
    if (hasSocket) {
        const peerId = peer === process ? undefined : peer._njsId;
        if (kind === 2 || kind === 3) {
            const { receivedBound } = runtime.load("node/net/bound.js");
            const bound = receivedBound(net._receiveServer(peerId).reservation);
            socket = kind === 2 ? getBuiltin("net").createServer().listen(bound) : bound;
        } else if (kind === 4 || kind === 6) {
            socket = runtime.load("node/dgram.js").receiveDatagram("udp" + kind, peerId);
        } else {
            socket = new (getBuiltin("net").Socket)(net._receiveSocket(peerId));
            if (token)
                socket.once("close", () => {
                    if (peer.connected) channels.get(peer).enqueue({ text: "\x05" + token });
                });
        }
    }
    return { message, socket };
}

export function deliverMessage(peer, frame) {
    if (!frame) return;
    const { control, message, socket } = frame;
    if (control) channels.get(peer).receive(control);
    else {
        peer.emit(
            typeof message?.cmd === "string" &&
                message.cmd.startsWith("NODE_") &&
                message.cmd.length > 5
                ? "internalMessage"
                : "message",
            message,
            socket
        );
        if (socket?._handle && socket.read) socket.read(0);
    }
}

// Only a cluster worker installs a listener coordinator during bootstrap.
export const clusterIO = {
    serverHandles: new WeakMap(),
    workerId: undefined,
    listen: undefined,
    dispatch: new WeakMap(),
    settings: new WeakMap(),
};
