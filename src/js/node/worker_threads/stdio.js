import native from "njs:native/worker_threads";
import { getBuiltin } from "../../registry.js";
import { Buffer } from "../buffer.js";
import { codedError } from "../errors.js";

export function parentStreams(id, options) {
    const { Writable, Readable } = getBuiltin("node:stream");
    const output = (name) => {
        const stream = new Readable({ read() {} });
        if (!options[name])
            stream.on("data", (chunk) => {
                const dest = process[name];
                if (!dest.write(chunk)) {
                    stream.pause();
                    dest.once("drain", () => stream.resume());
                }
            });
        return stream;
    };
    const stdin = options.stdin
        ? new Writable({
              write(chunk, encoding, done) {
                  if (native.writeStdin(id, chunk)) done();
                  else
                      done(
                          codedError(
                              "ERR_STREAM_DESTROYED",
                              "Cannot call write after a stream was destroyed"
                          )
                      );
              },
              final(done) {
                  native.writeStdin(id, null);
                  done();
              },
          })
        : null;
    return { stdin, stdout: output("stdout"), stderr: output("stderr") };
}
export function workerStreams() {
    const { Writable, Readable } = getBuiltin("node:stream");
    const output = (stderr) =>
        new Writable({
            write(chunk, encoding, done) {
                native.output(stderr, chunk);
                done();
            },
        });
    const stdin = new Readable({
        read() {
            if (!native.hasStdin) {
                this.push(null);
                return;
            }
            native.readStdin().then(
                (bytes) => this.push(bytes === null ? null : Buffer.from(bytes)),
                (error) => this.destroy(error)
            );
        },
    });
    return { stdin, stdout: output(false), stderr: output(true) };
}
