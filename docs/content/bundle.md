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
