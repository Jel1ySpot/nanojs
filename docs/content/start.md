# Get started

nanojs runs JavaScript from the command line. Build the runtime once, then run your bundled service without installing Node.js or npm on the target machine.

## Build from source

With Git and Nix (flakes enabled), run these commands on Linux or macOS. The development shell includes Rust, ICU and the native build tools. See [Development](./development/) for other setups and the ICU shared libraries needed when moving the binary to another host.

```sh
git clone https://github.com/Jel1ySpot/nanojs.git
cd nanojs
nix develop path:./nix
cargo build --release --locked
export PATH="$PWD/target/release:$PATH"
```

## Run a heartbeat

Save this as `heartbeat.mjs`. The timer keeps the process alive and prints the hostname every five seconds.

```js
const host = njs.os.hostname();
setInterval(() => console.log(host, "alive"), 5000);
```

```sh
nanojs heartbeat.mjs
```

Press **Ctrl+C** to stop it. Try a [status panel](../examples/#status-panel) next.

## Choose a module format

| Entry | Default |
| --- | --- |
| `.js`, `.mjs` | ES module |
| `.cjs` | CommonJS |
| `.njc` | Trusted bytecode with its entry format in the header |

`nanojs run heartbeat.mjs` and `nanojs heartbeat.mjs` are equivalent. Use `nanojs --format cjs app.js` to override the default. Arguments following the filename appear in `process.argv.slice(2)`. Uncaught exceptions print a stack trace and exit with a nonzero status.
