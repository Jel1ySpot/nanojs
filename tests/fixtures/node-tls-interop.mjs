import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import tls from "node:tls";

const nanojs = process.argv[2];
const ca = readFileSync(process.argv[3], "utf8");
const cert = readFileSync(process.argv[4], "utf8");
const key = readFileSync(process.argv[5], "utf8");
const fixtures = dirname(fileURLToPath(import.meta.url));

function waitForLine(child, prefix, timeout = 10000) {
    return new Promise((resolve, reject) => {
        let buffer = "";
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error("timed out waiting for " + prefix));
        }, timeout);
        function cleanup() {
            clearTimeout(timer);
            child.stdout.removeListener("data", onData);
            child.removeListener("exit", onExit);
        }
        function onData(chunk) {
            buffer += chunk.toString();
            let index;
            while ((index = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, index);
                buffer = buffer.slice(index + 1);
                if (line.startsWith(prefix)) {
                    cleanup();
                    resolve(line.slice(prefix.length));
                }
            }
        }
        function onExit(code) {
            cleanup();
            reject(new Error("child exited before " + prefix + ": " + code));
        }
        child.stdout.on("data", onData);
        child.once("exit", onExit);
    });
}

function once(emitter, name, timeout = 10000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error("timed out waiting for " + name));
        }, timeout);
        function cleanup() {
            clearTimeout(timer);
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

async function nodeClientToNanojsServer() {
    const child = spawn(nanojs, [
        join(fixtures, "node-tls-interop-server.mjs"),
        process.argv[4],
        process.argv[5],
    ], { stdio: ["ignore", "pipe", "inherit"] });
    try {
        const port = Number(await waitForLine(child, "PORT:"));
        const socket = tls.connect({
            port,
            host: "127.0.0.1",
            servername: "localhost",
            ca,
        });
        await once(socket, "secureConnect");
        socket.write("node-client");
        const [data] = await once(socket, "data");
        if (data.toString() !== "nanojs:node-client") {
            throw new Error("nanojs server echoed " + data.toString());
        }
        socket.destroy();
        await once(socket, "close");
    } finally {
        child.kill("SIGTERM");
        await new Promise((resolve) => child.once("exit", resolve));
    }
}

async function nanojsClientToNodeServer() {
    const server = tls.createServer({ cert, key }, (socket) => {
        socket.on("error", () => {});
        socket.on("data", (chunk) => {
            socket.write(Buffer.concat([Buffer.from("node:"), chunk]));
        });
        socket.on("end", () => socket.end());
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.removeListener("error", reject);
            resolve();
        });
    });
    const port = server.address().port;
    try {
        const child = spawn(nanojs, [
            join(fixtures, "node-tls-interop-client.mjs"),
            String(port),
            process.argv[3],
        ], { stdio: ["ignore", "pipe", "inherit"] });
        let output = "";
        child.stdout.on("data", (chunk) => {
            output += chunk.toString();
        });
        const code = await new Promise((resolve) => child.once("exit", resolve));
        if (code !== 0 || !output.includes("CLIENT_OK")) {
            throw new Error("nanojs client failed with exit " + code + ": " + output);
        }
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

await nodeClientToNanojsServer();
await nanojsClientToNodeServer();
process.stdout.write("node-tls-interop ok\n");
