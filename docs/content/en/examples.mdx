# Examples

Run each example with the default release build. Save the code as a file with the indicated name, then run `nanojs filename.mjs`. Stop a running example with **Ctrl+C**.

## Uptime monitor

On Linux, save as `monitor.mjs`. This is the same workload used in the [memory comparison](../benchmarks/).

```js
import { readFileSync } from "node:fs";

function sample() {
  const uptime = readFileSync("/proc/uptime", "utf8");
  console.log(Math.floor(Number(uptime.split(" ")[0])));
}

sample();
setInterval(sample, 1000);
```

## Local agent

On Linux, create `task.txt` before starting `agent.mjs`. Update the file in place with `echo status > task.txt` in another terminal. This simple agent accepts a fixed command and ignores other input.

```js
import { watch, readFileSync } from "node:fs";

watch("task.txt", () => {
  const task = readFileSync("task.txt", "utf8").trim();
  if (task === "status") console.log(njs.os.hostname(), "ready");
});
```

File notifications can repeat. Keep handlers idempotent.

## Status panel

Save as `panel.mjs` and open http://127.0.0.1:8080/ locally. Refresh the page to read the latest QuickJS allocation count.

```js
import { createServer } from "node:http";

createServer((req, res) => {
  const bytes = njs.heap.statistics().memoryUsedSize;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<h1>Online</h1><p>QuickJS memory: ${bytes} bytes</p>`);
}).listen(8080, "127.0.0.1");
```

## Command bot

Save as `bot.mjs`. A local chat adapter can send a command to this endpoint and forward the response to a channel. Test with `curl http://127.0.0.1:8081/ping`.

```js
import { createServer } from "node:http";

createServer((req, res) => {
  res.end(req.url === "/ping" ? "pong\n" : "Try /ping\n");
}).listen(8081, "127.0.0.1");
```
