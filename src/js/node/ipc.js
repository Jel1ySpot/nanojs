import { getBuiltin } from "../registry.js";
import net from "njs:native/net";
import codec from "njs:native/v8";
import { codedError } from "./errors.js";

// Control frames share the ordered IPC write queue. A raw NUL cannot begin
// JSON, so application messages never collide with the cluster protocol.
const channels = new WeakMap();

export function registerChannel(peer, enqueue, advanced) {
    channels.set(peer, { enqueue, advanced });
}

export function onControl(peer, receive) {
    channels.get(peer).receive = receive;
}

export function sendControl(peer, message, callback, handle) {
    if (!peer.connected) return false;
    channels.get(peer).enqueue({ text: "\0" + JSON.stringify(message), callback, handle });
    return true;
}

// Application frames use JSON or the same data-only object codec as node:v8.
// SOH marks a socket accompanying the frame on the Unix descriptor channel.
export function encodeMessage(peer, message, socket, options, callback) {
    let text;
    try {
        text = channels.get(peer).advanced
            ? Buffer.from(codec.serialize(message)).toString("base64")
            : JSON.stringify(message);
    } catch (cause) {
        const error = codedError("ERR_CHILD_IPC_MESSAGE_NOT_SERIALIZABLE", cause.message);
        error.cause = cause;
        throw error;
    }
    if (typeof text !== "string")
        throw codedError("ERR_CHILD_IPC_MESSAGE_NOT_SERIALIZABLE", "Invalid IPC message");
    if (socket && !(socket instanceof getBuiltin("net").Socket))
        throw codedError("ERR_INVALID_HANDLE_TYPE", "This handle type cannot be sent", TypeError);
    const id = socket?._handle;
    if (id) text = "\x01" + text;
    // Keep in sync with MAX_IPC_FRAME in node_child_process.rs.
    if (Buffer.byteLength(text) > 4 * 1024 * 1024)
        throw codedError("ERR_CHILD_IPC_MESSAGE_TOO_LARGE", "IPC message exceeds 4 MiB");
    const item = { text, callback };
    if (id) {
        item.handle = { id, kind: "stream" };
        if (!options?.keepOpen) {
            net._detachSocket(id);
            socket._handle = null;
            socket.destroy();
            item.callback = (error) => {
                net._releaseSocket(id);
                if (callback) callback(error);
                else if (error) peer.emit("error", error);
            };
        }
    }
    return item;
}

export function decodeMessage(peer, text) {
    if (text[0] === "\0") return { control: JSON.parse(text.slice(1)) };
    const hasSocket = text[0] === "\x01";
    if (hasSocket) text = text.slice(1);
    const message = channels.get(peer).advanced
        ? codec.deserialize(Buffer.from(text, "base64"))
        : JSON.parse(text);
    let socket;
    if (hasSocket) {
        const { Socket } = getBuiltin("net");
        socket = new Socket(net._receiveSocket(peer === process ? undefined : peer._njsId));
    }
    return { message, socket };
}

export function deliverMessage(peer, { control, message, socket }) {
    if (control) channels.get(peer).receive(control);
    else {
        peer.emit("message", message, socket);
        if (socket?._handle) socket.read(0);
    }
}

// Only a cluster worker installs a listener coordinator during bootstrap.
export const clusterIO = { workerId: undefined, listen: undefined, dispatch: new WeakMap() };
