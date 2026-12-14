# Node.js test results

Linux x64 · nanojs release with default features · 4,746 files from
[Node.js v24.22.3](https://github.com/nodejs/node/tree/v24.22.3/test)
in `parallel` and `sequential`. Each file counts once. The pass rate is
passed ÷ (passed + failed). A dash means no files contributed to the rate.

| Module | Passed | Failed | Ignored | Skipped | Pass rate |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Total** | 534 | 2333 | 668 | 1211 | 18.6% |
| `assert` | 5 | 10 | 3 | 1 | 33.3% |
| `async_hooks` | 9 | 32 | 13 | 2 | 22.0% |
| `buffer` | 12 | 35 | 23 | 0 | 25.5% |
| `child_process` | 10 | 92 | 16 | 2 | 9.8% |
| `cluster` | 0 | 85 | 2 | 1 | 0.0% |
| `console` | 7 | 13 | 2 | 0 | 35.0% |
| `constants` | 0 | 0 | 1 | 0 | — |
| `crypto` | 0 | 1 | 38 | 179 | 0.0% |
| `dgram` | 21 | 44 | 18 | 1 | 32.3% |
| `diagnostics_channel` | 19 | 16 | 5 | 20 | 54.3% |
| `dns` | 5 | 15 | 12 | 0 | 25.0% |
| `domain` | 0 | 46 | 3 | 1 | 0.0% |
| `events` | 15 | 24 | 8 | 0 | 38.5% |
| `fs` | 64 | 273 | 48 | 9 | 19.0% |
| `http` | 56 | 326 | 24 | 7 | 14.7% |
| `http2` | 0 | 1 | 40 | 254 | 0.0% |
| `https` | 0 | 0 | 2 | 69 | — |
| `inspector` | 0 | 13 | 18 | 129 | 0.0% |
| `module` | 14 | 49 | 12 | 11 | 22.2% |
| `net` | 32 | 128 | 11 | 2 | 20.0% |
| `os` | 0 | 6 | 2 | 0 | 0.0% |
| `other` | 44 | 234 | 152 | 56 | 15.8% |
| `path` | 10 | 6 | 0 | 1 | 62.5% |
| `perf_hooks` | 4 | 27 | 8 | 0 | 12.9% |
| `process` | 29 | 105 | 28 | 21 | 21.6% |
| `querystring` | 4 | 0 | 0 | 0 | 100.0% |
| `quic` | 0 | 74 | 5 | 175 | 0.0% |
| `readline` | 6 | 9 | 7 | 0 | 40.0% |
| `repl` | 1 | 84 | 16 | 3 | 1.2% |
| `sqlite` | 0 | 1 | 5 | 14 | 0.0% |
| `stream` | 72 | 124 | 16 | 1 | 36.7% |
| `stream/iter` | 0 | 43 | 0 | 0 | 0.0% |
| `stream/web` | 7 | 20 | 16 | 0 | 25.9% |
| `string_decoder` | 2 | 1 | 0 | 0 | 66.7% |
| `test` | 3 | 69 | 9 | 2 | 4.2% |
| `timers` | 26 | 16 | 19 | 0 | 61.9% |
| `tls` | 0 | 3 | 16 | 223 | 0.0% |
| `trace_events` | 0 | 20 | 5 | 4 | 0.0% |
| `tty` | 1 | 1 | 1 | 0 | 50.0% |
| `url` | 7 | 25 | 6 | 6 | 21.9% |
| `util` | 1 | 24 | 17 | 5 | 4.0% |
| `v8` | 5 | 6 | 8 | 4 | 45.5% |
| `vm` | 19 | 75 | 6 | 0 | 20.2% |
| `worker_threads` | 5 | 117 | 20 | 7 | 4.1% |
| `zlib` | 19 | 40 | 7 | 1 | 32.2% |

Ignored files by first matching reason — V8 memory flag (81), deprecation (62), error wording (83), node-gyp (3), private API (439).
Skipped files reported a skip from the upstream harness. Module names
follow filename prefixes. `other` covers the remaining tests.

[Method and local commands](https://jel1yspot.github.io/nanojs/docs/development/#nodejs-test-suite) ·
[Per-file results in Actions](https://github.com/Jel1ySpot/nanojs/actions/workflows/docs.yml)
