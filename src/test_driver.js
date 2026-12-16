async function runTests(options, patterns, requires, imports, names, destinations, force) {
    const fs = require("node:fs");
    const path = require("node:path");
    const reporters = require("node:test/reporters");
    const { PassThrough } = require("node:stream");
    const { run } = require("node:test");
    process.env.NODE_TEST_WORKER_ID = "1";
    if (options.globalSetupPath === null) delete options.globalSetupPath;
    if (options.rerunFailuresFilePath === null) delete options.rerunFailuresFilePath;
    if (patterns.length) {
        const matches = new Set(options.files);
        for (const pattern of patterns)
            for (const name of fs.globSync(path.resolve(pattern)))
                if (fs.statSync(name).isFile()) matches.add(fs.realpathSync(name));
        if (!matches.size) throw new Error("No test files matched " + patterns.join(", "));
        options.files = [...matches];
    }
    options.setup = async () => {
        for (const name of requires) require(name);
        for (const name of imports) await import(name);
    };
    const active = new Set();
    const outputs = [],
        streams = [];
    const inputs = [];
    let interrupted = false;
    let failed = false;
    const cancel = () => {
        interrupted = true;
        process.exitCode = 1;
        for (const file of active)
            process.stdout.write("# Interrupted while running: " + file + "\n");
        source.destroy();
    };
    function failure(error, stream) {
        if (failed) return;
        failed = true;
        process.exitCode = 7;
        process.stderr.write(
            String(error) +
                "\n" +
                (error.stack ?? "") +
                (stream
                    ? "\nEmitted 'error' event on " + stream.constructor.name + " instance\n"
                    : "\n")
        );
        source.destroy();
    }
    const transforms = [];
    for (const name of names.length ? names : ["spec"]) {
        let transform;
        if (Object.hasOwn(reporters, name)) transform = reporters[name];
        else {
            transform = (await import(name)).default;
            if (typeof transform !== "function" && typeof transform?.pipe !== "function") {
                process.exitCode = 7;
                throw new TypeError(
                    "ERR_INVALID_ARG_TYPE: a test reporter must be a function or a stream"
                );
            }
        }
        transforms.push(transform);
    }
    options.forceExit = force;
    const source = run(options);
    source.on("test:enqueue", (data) => {
        if (!data.nesting && data.name === data.file) active.add(data.file);
    });
    source.on("test:complete", (data) => {
        if (!data.nesting && data.name === data.file) active.delete(data.file);
    });
    source.on("test:summary", (s) => {
        if (!s.success && !process.exitCode) process.exitCode = 1;
    });
    source.on("error", (error) => {
        process.stderr.write(String(error) + "\n" + (error.stack ?? ""));
        process.exitCode = 1;
    });
    process.once("SIGINT", cancel);
    if (!names.every((name) => Object.hasOwn(reporters, name)))
        process.once("uncaughtException", (error) =>
            failure(error, outputs.length === 1 ? streams[0] : undefined)
        );
    for (let i = 0; i < transforms.length; i++) {
        const input = new PassThrough({ objectMode: true });
        inputs.push(input);
        const output = input.compose(transforms[i]);
        streams.push(output);
        output.on("error", (error) => failure(error, output));
        const dest = destinations[i] ?? "stdout";
        const file = dest !== "stdout" && dest !== "stderr";
        const sink = file ? fs.createWriteStream(dest) : process[dest];
        outputs.push(
            new Promise((resolve, reject) => {
                if (file) {
                    sink.once("finish", resolve);
                    sink.on("error", reject);
                } else output.once("end", () => sink.write("", resolve));
                output.once("error", reject);
            })
        );
        if (options.isolation === "none" && (names[i] ?? "spec") === "spec") {
            const chunks = [];
            output.on("data", (chunk) => chunks.push(chunk));
            output.prependOnceListener("end", () =>
                file ? sink.end(chunks.join("")) : sink.write(chunks.join(""))
            );
        } else output.pipe(sink, { end: file });
    }
    source.once("close", () => {
        for (const input of inputs) if (!input.writableEnded) input.end();
    });
    for (const input of inputs) source.pipe(input);
    await Promise.all(outputs);
    process.off("SIGINT", cancel);
    if (force || interrupted) process.exit(process.exitCode ?? 0);
}
