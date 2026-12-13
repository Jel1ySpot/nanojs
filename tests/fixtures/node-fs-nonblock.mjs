import fs from "node:fs";
import fsp from "node:fs/promises";

const fifo = process.env.NJS_FIFO;
const expectedNonblock = Number(process.env.NJS_O_NONBLOCK);

if (fs.constants.O_NONBLOCK !== expectedNonblock) {
    throw new Error(
        `fs.constants.O_NONBLOCK ${fs.constants.O_NONBLOCK} != native ${expectedNonblock}`,
    );
}

const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;

function expectEagain(error, label) {
    if (!error || error.code !== "EAGAIN") {
        throw new Error(`${label}: expected EAGAIN, got ${error && error.code}: ${error}`);
    }
}

const fd = fs.openSync(fifo, flags);
try {
    fs.readSync(fd, Buffer.alloc(16), 0, 16, null);
    throw new Error("sync read unexpectedly succeeded");
} catch (error) {
    expectEagain(error, "sync");
} finally {
    fs.closeSync(fd);
}

const handle = await fsp.open(fifo, flags);
try {
    await handle.read(Buffer.alloc(16), 0, 16, null);
    throw new Error("async read unexpectedly succeeded");
} catch (error) {
    expectEagain(error, "async");
} finally {
    await handle.close();
}

process.stdout.write("eagain-ok\n");
