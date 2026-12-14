import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const nanojs = process.argv[2] ?? "./target/debug/nanojs";
const fixtures = [
    { entry: "hono.js" },
    { entry: "nest.ts" },
    { entry: "express.js" },
    { entry: "fastify.js", extra: [["/echo", 400, undefined, post("{}")]] },
];
const out = mkdtempSync(join(tmpdir(), "nanojs-frameworks-"));

function post(body) {
    return { method: "POST", headers: { "content-type": "application/json" }, body };
}

async function checkServer(runtime, bundle, extra = []) {
    const child = spawn(runtime, [bundle], { stdio: ["ignore", "pipe", "pipe"] });
    await once(child, "spawn");
    const closed = once(child, "close");
    let log = "";
    child.stderr.setEncoding("utf8").on("data", (data) => (log += data));
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    try {
        let port;
        for await (const line of createInterface({ input: child.stdout })) {
            log += line + "\n";
            const ready = /^READY (\d+)$/.exec(line);
            if (ready) {
                port = Number(ready[1]);
                break;
            }
        }
        assert.ok(port, "server did not start");
        const url = "http://127.0.0.1:" + port;
        const body = { ok: true, message: "こんにちは", values: [1, 2] };
        const requests = [
            ["/hello/42?q=hello%20world", 200, { id: "42", q: "hello world" }],
            ["/hello/42", 200, undefined, { method: "HEAD" }],
            ["/echo", 400, undefined, post("{")],
            ["/echo", 200, body, post(JSON.stringify(body))],
            ["/missing", 404],
            ...extra,
        ];
        for (const [path, status, expected, options] of requests) {
            const response = await fetch(url + path, {
                ...options,
                signal: AbortSignal.timeout(4000),
            });
            const text = await response.text();
            assert.equal(response.status, status, path + " " + text);
            if (options?.method === "HEAD") assert.equal(text, "");
            if (expected) {
                assert.match(response.headers.get("content-type"), /^application\/json/);
                assert.deepEqual(JSON.parse(text), expected);
            }
        }
    } catch (error) {
        throw new Error(error.message + "\n" + log, { cause: error });
    } finally {
        clearTimeout(timer);
        child.kill("SIGKILL");
        await closed;
    }
}

function build(format, extension, ...flags) {
    execFileSync(
        process.env.ESBUILD ?? "esbuild",
        [
            ...fixtures.map(({ entry }) => entry),
            "--bundle",
            "--platform=node",
            "--target=es2022",
            "--format=" + format,
            ...flags,
            "--outdir=" + out,
            "--out-extension:.js=" + extension,
            "--external:@nestjs/microservices",
            "--external:@nestjs/websockets",
            "--external:class-transformer",
            "--external:class-validator",
        ],
        { cwd: fileURLToPath(new URL("./frameworks/", import.meta.url)) }
    );
    return fixtures.map(({ entry, extra }) => ({
        bundle: join(out, entry.replace(/\.\w+$/, extension)),
        extra,
    }));
}

try {
    const bundles = [
        ...build("cjs", ".cjs"),
        // CommonJS dependencies in ESM bundles require Node built-ins at runtime.
        ...build(
            "esm",
            ".mjs",
            '--banner:js=import { createRequire as createBundleRequire } from "node:module"; const require = createBundleRequire(import.meta.url);'
        ),
    ];
    for (const { bundle, extra } of bundles) {
        for (const runtime of [process.execPath, nanojs]) {
            await test(basename(bundle) + " on " + runtime, () =>
                checkServer(runtime, bundle, extra)
            );
        }
    }
} finally {
    rmSync(out, { recursive: true, force: true });
}
