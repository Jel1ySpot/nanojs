import native from "njs:native/net";
import { callableConstructor } from "../compat_helpers.js";
import { Socket } from "./socket.js";
import { Server } from "./server.js";
import { BlockList, SocketAddress } from "./blocklist.js";
import {
    normalizeConnectArgs,
    isIP,
    isIPv4,
    isIPv6,
    getDefaultAutoSelectFamily,
    getDefaultAutoSelectFamilyAttemptTimeout,
    setDefaultAutoSelectFamily,
    setDefaultAutoSelectFamilyAttemptTimeout,
} from "./address.js";
function connect(...args) {
    const options = args[0];
    const socket = new Socket(options && typeof options === "object" ? options : undefined);
    return socket.connect(normalizeArgs(args));
}
function createServer(options, listener) {
    return new Server(options, listener);
}
import { BoundSocket } from "./bound.js";
const kNnormalizedArgs = Symbol("normalizedArgs");

function normalizeArgs(args) {
    const parsed = normalizeConnectArgs(args);
    const result = [parsed.options, parsed.callback];
    result[kNnormalizedArgs] = true;
    return result;
}

function createServerHandle(address, port, addressType, fd, flags) {
    void address;
    void port;
    void addressType;
    void fd;
    void flags;
    return native._createServer();
}

const publicSocket = callableConstructor(Socket);
const net = {
    Socket: publicSocket,
    Server: callableConstructor(Server),
    Stream: publicSocket,
    BlockList: BlockList,
    SocketAddress: SocketAddress,
    BoundSocket: BoundSocket,
    _TransferredBoundSocket: class _TransferredBoundSocket extends BoundSocket {},
    _createServerHandle: createServerHandle,
    _normalizeArgs: normalizeArgs,
    createServer: createServer,
    createConnection: connect,
    connect,
    isIP: isIP,
    isIPv4: isIPv4,
    isIPv6: isIPv6,
    getDefaultAutoSelectFamily: getDefaultAutoSelectFamily,
    setDefaultAutoSelectFamily: setDefaultAutoSelectFamily,
    getDefaultAutoSelectFamilyAttemptTimeout: getDefaultAutoSelectFamilyAttemptTimeout,
    setDefaultAutoSelectFamilyAttemptTimeout: setDefaultAutoSelectFamilyAttemptTimeout,
};

export default net;
