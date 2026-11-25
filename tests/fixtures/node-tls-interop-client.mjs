import { readFileSync } from "node:fs";
import tls from "node:tls";

const port = Number(process.argv[2]);
const ca = readFileSync(process.argv[3], "utf8");

const socket = tls.connect({ port, host: "localhost", ca });
socket.on("secureConnect", () => {
    socket.write("nanojs-client");
});
socket.on("data", (chunk) => {
    if (chunk.toString() !== "node:nanojs-client") {
        process.stderr.write("unexpected data: " + chunk.toString() + "\n");
        process.exit(1);
    }
    process.stdout.write("CLIENT_OK\n");
    socket.end();
});
socket.on("error", (error) => {
    process.stderr.write("client error: " + (error && error.message) + "\n");
    process.exit(1);
});
