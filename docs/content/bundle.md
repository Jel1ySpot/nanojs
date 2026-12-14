# Bundle an app

nanojs does not resolve packages from npm. Use esbuild on your build machine to put application dependencies into one file. Keep the runtime's [built-in modules](../../api/node/) external.

## Build an ES module

Run this from your app directory with esbuild installed.

```sh
esbuild src/main.js --bundle --platform=node --target=es2022 \
  --format=esm --outfile=service.mjs
nanojs service.mjs
```

## Other targets

For CommonJS, use `--format=cjs --outfile=service.cjs`. For a self-contained script, use `--format=iife --outfile=service.js`. Check for dynamic package imports, native addons and unsupported Node APIs before shipping.

## Bundle an HTTP framework

The [framework tests](../development/#http-framework-tests) cover Hono with
`@hono/node-server`, NestJS with the Express adapter, Express and Fastify.
Use the default nanojs features for these examples. CommonJS bundles can
use `require()` for Node built-ins directly. For ESM bundles containing
CommonJS dependencies, supply a local `require` with esbuild's banner option.

```sh
esbuild src/main.js --bundle --platform=node --target=es2022 --format=esm \
  --banner:js='import { createRequire as createBundleRequire } from "node:module"; const require = createBundleRequire(import.meta.url);' \
  --outfile=service.mjs
```

The NestJS example enables `experimentalDecorators` in `tsconfig.json` and
uses `@Inject` to identify the provider. Its HTTP-only bundle leaves the
optional microservice, WebSocket, transformation and validation packages external.

```sh
esbuild src/main.ts --bundle --platform=node --target=es2022 --format=cjs \
  --external:@nestjs/microservices --external:@nestjs/websockets \
  --external:class-transformer --external:class-validator --outfile=service.cjs
```

## Bundle http-server

With `http-server@14.1.1` installed on the build machine, bundle its CLI as
CommonJS so dependencies can require Node built-ins. The optional `spdy`
dependency belongs to a separate transport. This example serves HTTP/1.1
from an existing `public` directory.

```sh
esbuild node_modules/http-server/bin/http-server --bundle --platform=node \
  --target=es2022 --format=cjs --external:spdy --outfile=server.cjs
nanojs build server.cjs -o standalone
./standalone public -a 127.0.0.1 -p 8080 --cors --log-ip
```

## Compile or package an entry

`compile` writes an unsigned QuickJS bytecode file. `build` packages either
source or an existing NJC file with the running nanojs executable. Both
commands compile only the entry and leave execution to the deployed program.

```sh
nanojs compile service.mjs                 # writes service.njc
nanojs run service.njc --port 8000          # shorthand: nanojs service.njc --port 8000
nanojs build service.njc -o service
./service --port 8000
```

For a one-step build, use `nanojs build service.mjs -o service`. The default
executable name is the entry stem with the platform executable suffix.
Both commands create new files. Choose a fresh output path with `-o` or
`--output` for another build. Use `--format cjs` for CommonJS source in a
`.js` file. NJC stores the format selected during compilation.

Use esbuild first for a single-file app. Relative imports and requires resolve
from the deployed NJC or executable path. The executable uses the build host's
runtime target and still requires its shared libraries. Arguments after the
entry, including CLI options such as `--help`, reach the app unchanged.

Run only bytecode from a trusted producer. QuickJS assumes valid bytecode.
The version and digest checks detect incompatible builds and accidental
corruption. Signature records are parsed without authenticating a signer.

## Keep it running

Copy the release executable and the bundle to a compatible host with the required shared libraries. Start the process in the foreground under a service manager. For example, place this unit in the user systemd directory as `monitor.service` and adjust the paths.

```ini
[Unit]
Description=Local uptime monitor

[Service]
ExecStart=%h/bin/nanojs %h/services/monitor.mjs
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Run `systemctl --user daemon-reload` and `systemctl --user enable --now monitor.service`. Inspect output with `journalctl --user -u monitor.service`. User services normally depend on an active user session.
