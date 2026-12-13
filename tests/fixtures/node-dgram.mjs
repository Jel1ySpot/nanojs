import dgram, {
    Socket,
    createSocket,
    _createSocketHandle,
} from "node:dgram";

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(message + ": expected " + String(expected) + ", received " + String(actual));
    }
}

function assertThrowsCode(fn, code, message) {
    let error = null;
    try {
        fn();
    } catch (value) {
        error = value;
    }
    assert(error !== null, message + ": expected an exception");
    assertEqual(error.code, code, message + " code");
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, message) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
        if (predicate()) return;
        await sleep(5);
    }
    throw new Error(message || "condition was not met");
}

function eventOnce(emitter, name) {
    return new Promise((resolve, reject) => {
        function cleanup() {
            emitter.removeListener(name, onEvent);
            if (name !== "error") emitter.removeListener("error", onError);
        }
        function onEvent(...args) {
            cleanup();
            resolve(args);
        }
        function onError(error) {
            cleanup();
            reject(error);
        }
        emitter.once(name, onEvent);
        if (name !== "error") emitter.once("error", onError);
    });
}

function bind(socket, port, address) {
    return new Promise((resolve, reject) => {
        function onError(error) {
            socket.removeListener("listening", onListening);
            reject(error);
        }
        function onListening() {
            socket.removeListener("error", onError);
            resolve();
        }
        socket.once("error", onError);
        socket.once("listening", onListening);
        socket.bind(port, address);
    });
}

function close(socket) {
    return new Promise((resolve) => {
        if (!socket._closed) {
            socket.close(() => resolve());
        } else {
            resolve();
        }
    });
}

function send(socket, ...args) {
    return new Promise((resolve, reject) => {
        socket.send(...args, (error, bytes) => {
            if (error) reject(error);
            else resolve(bytes);
        });
    });
}

async function validationTest() {
    assert(dgram.Socket === Socket, "Socket export identity");
    assert(dgram.createSocket === createSocket, "createSocket export identity");
    assert(dgram._createSocketHandle === _createSocketHandle, "_createSocketHandle identity");
    const legacyPrototype = [
        "_bindState",
        "_handle",
        "_healthCheck",
        "_queue",
        "_receiving",
        "_reuseAddr",
        "_stopReceiving",
        "addSourceSpecificMembership",
        "bindSync",
        "connectSync",
        "dropSourceSpecificMembership",
        "getSendQueueCount",
        "getSendQueueSize",
        "sendto",
        "setMulticastInterface",
    ];
    for (const name of legacyPrototype) {
        assert(
            Object.prototype.hasOwnProperty.call(Socket.prototype, name),
            "Socket.prototype missing " + name,
        );
    }
    const prototypeOrder = [
        "constructor",
        "bind", "bindSync", "connect", "connectSync", "disconnect", "sendto",
        "send", "close", "address", "remoteAddress", "setBroadcast", "setTTL",
        "setMulticastTTL", "setMulticastLoopback", "setMulticastInterface",
        "addMembership", "dropMembership", "addSourceSpecificMembership",
        "dropSourceSpecificMembership", "ref", "unref", "setRecvBufferSize",
        "setSendBufferSize", "getRecvBufferSize", "getSendBufferSize",
        "getSendQueueSize", "getSendQueueCount", "_handle", "_receiving",
        "_bindState", "_queue", "_reuseAddr", "_healthCheck", "_stopReceiving",
    ];
    assertEqual(
        Object.getOwnPropertyNames(Socket.prototype).join(","),
        prototypeOrder.join(","),
        "Socket.prototype property order",
    );
    assertEqual(Socket.prototype.bindSync.length, 0, "bindSync length");
    assertEqual(
        Object.prototype.propertyIsEnumerable.call(Socket.prototype, "bind"),
        true,
        "Socket.prototype methods are enumerable like Node",
    );
    assertEqual(
        Object.getOwnPropertyDescriptor(Socket.prototype, "_handle").configurable,
        false,
        "deprecated accessors are non-configurable like Node",
    );
    assertThrowsCode(() => createSocket("udp5"), "ERR_SOCKET_BAD_TYPE", "bad type");
    assertThrowsCode(() => new Socket(), "ERR_SOCKET_BAD_TYPE", "Socket requires a type");
    assertThrowsCode(
        () => createSocket({ type: "udp4", recvBufferSize: -1 }),
        "ERR_SOCKET_BAD_BUFFER_SIZE",
        "negative receive buffer",
    );

    const direct = new Socket("udp4");
    assertEqual(direct.type, "udp4", "constructor type");
    assertEqual(typeof direct._handle, "object", "_handle is a handle object");
    assertEqual(direct.unref() === direct, true, "unref is chainable");
    assertEqual(direct.ref() === direct, true, "ref is chainable");
    assertEqual(direct._receiving, false, "_receiving before bind");
    assertEqual(direct._bindState, 0, "_bindState before bind");
    assertEqual(direct._queue, undefined, "_queue default");
    direct._healthCheck();
    assertEqual(direct.getSendQueueSize(), 0, "send queue size");
    assertEqual(direct.getSendQueueCount(), 0, "send queue count");
    await close(direct);
}

async function syncApiTest() {
    const receiver = createSocket("udp4");
    const received = [];
    receiver.on("message", (message) => received.push(message.toString()));
    const receiverAddress = receiver.bindSync({ port: 0, address: "127.0.0.1" });
    assert(receiverAddress.port > 0, "bindSync returns a bound port");
    assertEqual(receiverAddress.address, "127.0.0.1", "bindSync address");
    assertEqual(receiver.address().port, receiverAddress.port, "bindSync address()");
    assertEqual(receiver._bindState, 2, "bindSync bind state");
    let listening = 0;
    receiver.on("listening", () => {
        listening += 1;
    });

    const sender = createSocket({ type: "udp4", reuseAddr: true });
    assertEqual(sender._reuseAddr, true, "_reuseAddr reflects option");
    sender.bindSync();
    assertEqual(sender._bindState, 2, "wildcard bindSync");
    sender.setMulticastInterface("0.0.0.0");
    await new Promise((resolve, reject) => {
        sender.sendto(
            Buffer.from("sendto"),
            0,
            6,
            receiverAddress.port,
            "127.0.0.1",
            (error) => {
                if (error) reject(error);
                else resolve();
            },
        );
    });
    await waitFor(() => received.length === 1, "sendto datagram was not received");
    assertEqual(received.shift(), "sendto", "sendto payload");
    await waitFor(() => listening === 1, "bindSync did not emit listening");

    const connector = createSocket("udp4");
    let connectEvents = 0;
    connector.on("connect", () => {
        connectEvents += 1;
    });
    assertEqual(
        connector.connectSync(receiverAddress.port, "127.0.0.1"),
        undefined,
        "connectSync return",
    );
    assertEqual(connector.remoteAddress().port, receiverAddress.port, "connectSync remote");
    await send(connector, "connected-sync");
    await waitFor(() => received.length === 1, "connectSync datagram was not received");
    assertEqual(received.shift(), "connected-sync", "connectSync payload");
    await waitFor(() => connectEvents === 1, "connectSync did not emit connect");

    const unbound = createSocket("udp4");
    assertThrowsCode(
        () => unbound.bindSync({ address: "localhost" }),
        "ERR_INVALID_ARG_VALUE",
        "bindSync refuses DNS names",
    );
    assertThrowsCode(
        () => unbound.setMulticastInterface("0.0.0.0"),
        "EBADF",
        "setMulticastInterface before bind",
    );
    await close(unbound);
    try {
        sender.addSourceSpecificMembership("127.0.0.1", "239.255.0.1", "127.0.0.1");
        sender.dropSourceSpecificMembership("127.0.0.1", "239.255.0.1", "127.0.0.1");

        const lazyMembership = createSocket("udp4");
        lazyMembership.addSourceSpecificMembership("127.0.0.1", "239.255.0.1");
        assert(lazyMembership.address().port > 0, "membership lazily binds the socket");
        assertEqual(
            lazyMembership._bindState,
            0,
            "lazy membership bind leaves the JS bind state unbound",
        );
        await close(lazyMembership);
    } catch (error) {
        if (error.code !== "ENOTSUP" && error.code !== "ERR_NANOJS_UNSUPPORTED") throw error;
    }

    await close(connector);
    await close(sender);
    await close(receiver);

    const handle = _createSocketHandle("127.0.0.1", 0, "udp4", -1, 0);
    assert(handle !== null && typeof handle === "object", "_createSocketHandle handle");
    handle.unref();
    handle.ref();
    handle.close();
}

async function bindTest() {
    const socket = createSocket("udp4");
    const order = [];
    socket.on("listening", () => order.push("listening"));
    await new Promise((resolve, reject) => {
        socket.once("error", reject);
        socket.bind(0, "127.0.0.1", () => {
            order.push("callback");
            resolve();
        });
    });
    const address = socket.address();
    assertEqual(address.address, "127.0.0.1", "bound address");
    assertEqual(address.family, "IPv4", "bound family");
    assert(address.port > 0, "ephemeral bind port");
    assertEqual(order.join(","), "listening,callback", "bind event order");
    assertThrowsCode(
        () => socket.bind(0, "127.0.0.1"),
        "ERR_SOCKET_ALREADY_BOUND",
        "double bind",
    );
    await close(socket);
    assertEqual(socket._handle, null, "_handle is null after close");
    assertEqual(socket._bindState, 2, "bind state is retained after close");
    assertThrowsCode(
        () => socket.close(),
        "ERR_SOCKET_DGRAM_NOT_RUNNING",
        "double close",
    );
    assertThrowsCode(
        () => socket.address(),
        "ERR_SOCKET_DGRAM_NOT_RUNNING",
        "address after close",
    );
    assertThrowsCode(
        () => socket.bind(0, "127.0.0.1"),
        "ERR_SOCKET_DGRAM_NOT_RUNNING",
        "bind after close",
    );

    const unbound = createSocket("udp4");
    const closeOrder = [];
    unbound.on("close", () => closeOrder.push("close"));
    await new Promise((resolve) => unbound.close(() => {
        closeOrder.push("callback");
        resolve();
    }));
    assertEqual(closeOrder.join(","), "close,callback", "unbound close order");
    assertThrowsCode(() => unbound.close(), "ERR_SOCKET_DGRAM_NOT_RUNNING", "close unbound twice");

    const unboundOption = createSocket("udp4");
    assertThrowsCode(() => unboundOption.address(), "EBADF", "address before bind");
    assertThrowsCode(
        () => unboundOption.setBroadcast(true),
        "EBADF",
        "setBroadcast before bind",
    );
    assertThrowsCode(
        () => unboundOption.getRecvBufferSize(),
        "ERR_SOCKET_BUFFER_SIZE",
        "getRecvBufferSize before bind",
    );
    assertThrowsCode(
        () => unboundOption.setRecvBufferSize(4096),
        "ERR_SOCKET_BUFFER_SIZE",
        "setRecvBufferSize before bind",
    );
    assertThrowsCode(
        () => unboundOption.bind(70000, "127.0.0.1"),
        "ERR_SOCKET_BAD_PORT",
        "bind port range",
    );
    await close(unboundOption);
}

async function transferTest() {
    const receiver = createSocket("udp4");
    const received = [];
    receiver.on("message", (message, rinfo) => {
        received.push({
            bytes: Array.from(message),
            text: message.toString(),
            rinfo: {
                size: rinfo.size,
                address: rinfo.address,
                port: rinfo.port,
                family: rinfo.family,
            },
        });
    });
    await bind(receiver, 0, "127.0.0.1");
    const receiverPort = receiver.address().port;

    const sender = createSocket("udp4");
    await bind(sender, 0, "127.0.0.1");
    const senderPort = sender.address().port;

    const payload = Buffer.from([10, 20, 30, 40, 50]);
    const sent = await send(sender, payload, 1, 3, receiverPort, "127.0.0.1");
    assertEqual(sent, 3, "offset send byte count");
    await waitFor(() => received.length === 1, "offset datagram was not received");
    const offsetMessage = received.shift();
    assertEqual(offsetMessage.bytes.join(","), "20,30,40", "offset/length slice");
    assertEqual(offsetMessage.rinfo.size, 3, "rinfo size");
    assertEqual(offsetMessage.rinfo.address, "127.0.0.1", "rinfo address");
    assertEqual(offsetMessage.rinfo.port, senderPort, "rinfo sender port");
    assertEqual(offsetMessage.rinfo.family, "IPv4", "rinfo family");

    const emptySent = await send(sender, Buffer.alloc(0), receiverPort, "127.0.0.1");
    assertEqual(emptySent, 0, "empty datagram byte count");
    await waitFor(() => received.length === 1, "empty datagram was not received");
    const emptyMessage = received.shift();
    assertEqual(emptyMessage.bytes.length, 0, "empty datagram length");
    assertEqual(emptyMessage.rinfo.size, 0, "empty datagram size");

    await send(sender, "héllo", receiverPort, "127.0.0.1");
    await waitFor(() => received.length === 1, "string datagram was not received");
    assertEqual(received.shift().text, "héllo", "utf8 string datagram");

    await send(sender, "hello", 1, 2, receiverPort, "127.0.0.1");
    await waitFor(() => received.length === 1, "string slice was not received");
    assertEqual(received.shift().text, "el", "string offset/length slice");

    await send(sender, "port-only", receiverPort);
    await waitFor(() => received.length === 1, "default-address datagram was not received");
    assertEqual(received.shift().text, "port-only", "default send address");

    assertThrowsCode(
        () => sender.send(payload, -1, 2, receiverPort, "127.0.0.1"),
        "ERR_BUFFER_OUT_OF_BOUNDS",
        "negative offset",
    );
    assertThrowsCode(
        () => sender.send(payload, 0, 99, receiverPort, "127.0.0.1"),
        "ERR_BUFFER_OUT_OF_BOUNDS",
        "oversized length",
    );
    assertThrowsCode(
        () => sender.send(payload, 6, 0, receiverPort, "127.0.0.1"),
        "ERR_BUFFER_OUT_OF_BOUNDS",
        "offset past end",
    );
    assertThrowsCode(
        () => sender.send("x", 0, "127.0.0.1"),
        "ERR_SOCKET_BAD_PORT",
        "send port zero",
    );
    assertThrowsCode(
        () => sender.send("x", 65536, "127.0.0.1"),
        "ERR_SOCKET_BAD_PORT",
        "send port range",
    );
    assertThrowsCode(
        () => sender.send("x"),
        "ERR_SOCKET_BAD_PORT",
        "unconnected send without port",
    );

    const lazy = createSocket("udp4");
    let listening = 0;
    lazy.on("listening", () => {
        listening += 1;
    });
    await send(lazy, "lazy", receiverPort);
    await waitFor(() => received.length === 1, "implicit-bind datagram was not received");
    const lazyMessage = received.shift();
    assertEqual(lazyMessage.text, "lazy", "implicit-bind payload");
    const lazyAddress = lazy.address();
    assertEqual(listening, 1, "implicit bind emits listening once");
    assertEqual(lazyAddress.address, "0.0.0.0", "implicit bind wildcard address");
    assert(lazyAddress.port > 0, "implicit bind port");
    assertEqual(lazyMessage.rinfo.port, lazyAddress.port, "implicit bind source port");

    await close(lazy);
    await close(sender);
    await close(receiver);
}

async function connectTest() {
    const receiver = createSocket("udp4");
    const received = [];
    receiver.on("message", (message, rinfo) => {
        received.push({ text: message.toString(), rinfo: rinfo });
    });
    await bind(receiver, 0, "127.0.0.1");
    const receiverPort = receiver.address().port;

    const connector = createSocket("udp4");
    let connectEvents = 0;
    connector.on("connect", () => {
        connectEvents += 1;
    });
    await new Promise((resolve, reject) => {
        connector.connect(receiverPort, "127.0.0.1", (error) => {
            if (error) reject(error);
            else resolve();
        });
    });
    assertEqual(connectEvents, 1, "connect event count");
    const remote = connector.remoteAddress();
    assertEqual(remote.address, "127.0.0.1", "remote address");
    assertEqual(remote.family, "IPv4", "remote family");
    assertEqual(remote.port, receiverPort, "remote port");
    const local = connector.address();
    assertEqual(local.address, "127.0.0.1", "kernel-selected local address");
    assert(local.port > 0, "connected local port");

    await send(connector, "connected");
    await waitFor(() => received.length === 1, "connected datagram was not received");
    const connectedMessage = received.shift();
    assertEqual(connectedMessage.text, "connected", "connected payload");
    assertEqual(connectedMessage.rinfo.address, local.address, "connected source address");
    assertEqual(connectedMessage.rinfo.port, local.port, "connected source port");

    assertThrowsCode(
        () => connector.send("x", receiverPort, "127.0.0.1"),
        "ERR_SOCKET_DGRAM_IS_CONNECTED",
        "explicit send while connected",
    );
    assertEqual(connector.disconnect(), undefined, "disconnect return");
    assertThrowsCode(
        () => connector.remoteAddress(),
        "ERR_SOCKET_DGRAM_NOT_CONNECTED",
        "remoteAddress after disconnect",
    );
    assertThrowsCode(
        () => connector.disconnect(),
        "ERR_SOCKET_DGRAM_NOT_CONNECTED",
        "double disconnect",
    );

    await send(connector, "after-disconnect", receiverPort, "127.0.0.1");
    await waitFor(() => received.length === 1, "post-disconnect datagram was not received");
    assertEqual(received.shift().text, "after-disconnect", "post-disconnect payload");

    await close(connector);
    await close(receiver);
}

async function errorTest() {
    const first = createSocket("udp4");
    await bind(first, 0, "127.0.0.1");
    const port = first.address().port;

    const second = createSocket("udp4");
    const bindError = new Promise((resolve) => second.once("error", resolve));
    let bindCallback = false;
    second.bind(port, "127.0.0.1", () => {
        bindCallback = true;
    });
    const error = await bindError;
    assertEqual(error.code, "EADDRINUSE", "bind error code");
    assertEqual(error.syscall, "bind", "bind error syscall");
    assertEqual(error.port, port, "bind error port");
    assertEqual(bindCallback, false, "bind error skips callback");

    await bind(second, 0, "127.0.0.1");
    assert(second.address().port > 0, "bind retry after error");
    await close(second);
    await close(first);

    const sender = createSocket("udp4");
    await bind(sender, 0, "127.0.0.1");
    let sendError = null;
    await new Promise((resolve) => {
        // An overlong DNS label fails locally even with wildcard DNS.
        sender.send("x", 9, "a".repeat(64) + ".invalid", (value) => {
            sendError = value;
            resolve();
        });
    });
    assertEqual(sendError.code, "ENOTFOUND", "send resolution error code");
    assertEqual(sendError.syscall, "getaddrinfo", "send resolution syscall");
    await close(sender);
}

async function optionTest() {
    const sender = createSocket("udp4");
    await bind(sender, 0, "127.0.0.1");

    const tuned = createSocket({
        type: "udp4",
        reuseAddr: true,
        recvBufferSize: 65536,
        sendBufferSize: 65536,
    });
    await bind(tuned, 0, "127.0.0.1");
    assert(tuned.getRecvBufferSize() > 0, "receive buffer size");
    assert(tuned.getSendBufferSize() > 0, "send buffer size");
    assertEqual(tuned.setBroadcast(true), undefined, "setBroadcast return");
    assertEqual(tuned.setTTL(4), 4, "setTTL return");
    assertEqual(tuned.setMulticastTTL(3), 3, "setMulticastTTL return");
    assertEqual(tuned.setMulticastLoopback(false), false, "setMulticastLoopback return");
    tuned.setRecvBufferSize(32768);
    assert(tuned.getRecvBufferSize() > 0, "updated receive buffer size");
    tuned.setSendBufferSize(32768);
    assert(tuned.getSendBufferSize() > 0, "updated send buffer size");
    assertThrowsCode(
        () => tuned.setRecvBufferSize(1.5),
        "ERR_SOCKET_BAD_BUFFER_SIZE",
        "fractional buffer size",
    );

    const callbackSocket = createSocket("udp4", (message) => {
        assertEqual(message.toString(), "callback", "createSocket callback payload");
        callbackSocket.close(() => {
            callbackSocket.__done = true;
        });
    });
    await bind(callbackSocket, 0, "127.0.0.1");
    await send(sender, "callback", callbackSocket.address().port, "127.0.0.1");
    await waitFor(() => callbackSocket.__done === true, "createSocket callback was not invoked");

    await close(tuned);
    await close(sender);
}

async function ipv6Test() {
    let receiver = null;
    let sender = null;
    try {
        receiver = createSocket("udp6");
        const received = [];
        receiver.on("message", (message, rinfo) => {
            received.push({ text: message.toString(), rinfo: rinfo });
        });
        await bind(receiver, 0, "::1");
        sender = createSocket("udp6");
        await bind(sender, 0, "::1");
        assertEqual(receiver.address().family, "IPv6", "IPv6 bind family");
        await send(sender, "v6", receiver.address().port, "::1");
        await waitFor(() => received.length === 1, "IPv6 datagram was not received");
        const message = received.shift();
        assertEqual(message.text, "v6", "IPv6 payload");
        assertEqual(message.rinfo.family, "IPv6", "IPv6 rinfo family");
        assertEqual(message.rinfo.address, "::1", "IPv6 rinfo address");
    } catch (error) {
        if (
            error.code !== "EADDRNOTAVAIL"
            && error.code !== "EAFNOSUPPORT"
            && error.code !== "EAI_ADDRFAMILY"
        ) {
            throw error;
        }
        process.stdout.write("node-dgram-ipv6-skip:" + error.code + "\n");
    } finally {
        if (sender !== null) await close(sender);
        if (receiver !== null) await close(receiver);
    }
}

async function unrefTest() {
    const receiver = createSocket("udp4");
    await bind(receiver, 0, "127.0.0.1");
    const sender = createSocket("udp4");
    await bind(sender, 0, "127.0.0.1");

    receiver.unref();
    const received = eventOnce(receiver, "message");
    await send(sender, "unref-still-works", receiver.address().port, "127.0.0.1");
    const [message] = await received;
    assertEqual(message.toString(), "unref-still-works", "unref'd socket still receives");
    receiver.ref();

    await close(sender);
    await close(receiver);
}

async function main() {
    await validationTest();
    await syncApiTest();
    await bindTest();
    await transferTest();
    await connectTest();
    await errorTest();
    await optionTest();
    await ipv6Test();
    await unrefTest();
    process.stdout.write("node-dgram-ok\n");
}

await main();
