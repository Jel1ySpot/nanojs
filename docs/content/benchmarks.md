# Memory benchmarks

How much memory does a small background task use shortly after startup? These measurements compare the same JavaScript files on one Linux x86_64 host.

## Workloads

- **Monitor** reads /proc/uptime once per second and prints whole seconds.
- **Timer** increments a counter every 100 milliseconds.

Each bar shows the median of five independent launches. For each launch the harness discards stdout, waits three seconds, then reads VmRSS from /proc/PID/status. RSS includes resident shared pages. These samples do not measure peak memory, long-term growth or throughput.

## Reproduce

Use Linux with Python 3, Node.js and Bun on PATH. From the repository root run the [benchmark scripts](https://github.com/Jel1ySpot/nanojs/tree/main/docs/bench) with a default release build.

```sh
cargo build --release --locked
python3 docs/bench/rss.py
```

The [recorded results](https://github.com/Jel1ySpot/nanojs/blob/main/docs/bench/results.json) are a snapshot. Runtime versions, build flags and system libraries can change the outcome.
