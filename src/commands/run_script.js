const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const [name, ...args] = process.argv.slice(1);
const cwd = process.cwd();
const bins = [];
let manifest;
for (let dir = cwd; ;) {
    const bin = path.join(dir, "node_modules", ".bin");
    if (fs.existsSync(bin) && fs.statSync(bin).isDirectory()) bins.push(bin);
    if (!manifest) {
        const candidate = path.join(dir, "package.json");
        if (fs.existsSync(candidate)) manifest = candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
}
if (!manifest) throw Error("Can't find package.json for directory " + cwd);
const text = fs.readFileSync(manifest, "utf8");
let pkg;
try {
    pkg = JSON.parse(text);
} catch (error) {
    throw Error("Can't parse " + manifest + ": " + error.message);
}
const scripts = pkg?.scripts;
if (!scripts || typeof scripts !== "object" || Array.isArray(scripts))
    throw Error('Can\'t find "scripts" field in ' + manifest);
if (!Object.hasOwn(scripts, name) || typeof scripts[name] !== "string") {
    if (name)
        process.stderr.write(
            "Missing script: " + JSON.stringify(name) + " for " + manifest + "\n\n"
        );
    process.stderr.write("Available scripts are:\n");
    for (const [id, command] of Object.entries(scripts))
        if (typeof command === "string") process.stderr.write("  " + id + ": " + command + "\n");
    process.exitCode = name ? 1 : 9;
} else {
    const env = {
        ...process.env,
        NODE_RUN_SCRIPT_NAME: name,
        NODE_RUN_PACKAGE_JSON_PATH: manifest,
    };
    const pathKey = process.platform === "win32"
        ? Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH"
        : "PATH";
    if (env[pathKey]) bins.push(env[pathKey]);
    env[pathKey] = bins.join(path.delimiter);
    // spawn with shell:true passes raw shell source. Preserve argument
    // boundaries when appending user arguments to a trusted cmd script.
    const shellArgs=process.platform==="win32"?args.map(arg=>{
        if(/[\r\n]/.test(arg))throw new TypeError("Script arguments cannot contain line breaks");
        if(/^[a-zA-Z0-9_./:\\-]+$/.test(arg))return arg;
        return '"'+arg.replace(/"/g,'""').replace(/%/g,'^%')+'"';
    }):args;
    const result = spawnSync(scripts[name], shellArgs, {
        cwd: path.dirname(manifest),
        env,
        shell: true,
        stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.signal) process.kill(process.pid, result.signal);
    else process.exitCode = result.status;
}
