import { readFileSync } from "node:fs";
import tls from "node:tls";

const cert = readFileSync(process.argv[2], "utf8");
const key = readFileSync(process.argv[3], "utf8");

const server = tls.createServer({ cert, key }, (socket) => {
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
        socket.write(Buffer.concat([Buffer.from("nanojs:"), chunk]));
    });
    socket.on("end", () => socket.end());
});
server.listen(0, "127.0.0.1", () => {
    process.stdout.write("PORT:" + server.address().port + "\n");
});
