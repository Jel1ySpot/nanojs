# main 验证记录

运行时代码取自 `f771af1`，包含 `b46f2c6`。测试在 WSL Ubuntu 26.04 x86_64 上运行，使用 Rust 1.100.1、Node 24.24.0 和系统 OpenSSL 3.5.5。对照工作区，`af3f1ff` 只改动开发指南。

## 构建与 Rust 测试

表中 `default`、`source`、`bytecode` 对应 `cargo test` 以及设置 `NANOJS_BYTECODE=0` 和 `NANOJS_BYTECODE=1` 的两次独立运行。其余各行均加 `--no-default-features`，`none` 为空组合，其它行使用 `--features` 和首列所列的值。工作区测试包含默认成员。补充的十组测试只运行 nanojs 包，使用单独构建目录和 `CARGO_PROFILE_TEST_DEBUG=0`。

| 模式或 feature | 范围 | 通过 | 失败 | 忽略 | 说明 |
| --- | --- | ---: | ---: | ---: | --- |
| `default` | `cargo test` | 350 | 0 | 2 | 首次 |
| `source` | `cargo test` | 350 | 0 | 2 | 首次 |
| `bytecode` | `cargo test` | 350 | 0 | 2 | 首次 |
| `none` | `cargo test` | 38 | 0 | 0 | 首次 |
| `async-io` | `cargo test` | 38 | 0 | 0 | 首次 |
| `std-api` | `cargo test` | 43 | 0 | 0 | 首次 |
| `winter-tc` | `cargo test` | 61 | 0 | 0 | 首次 |
| `wasm` | `cargo test` | 38 | 0 | 0 | 首次 |
| `node` | `cargo test` | 169 | 0 | 0 | 首次 |
| `node,async-io` | `cargo test` | 286 | 0 | 0 | 整组原样复跑 |
| `winter-tc,std-api,wasm` | `cargo test -p nanojs` | 53 | 0 | 0 | 首次 |
| `winter-tc,node` | `cargo test -p nanojs` | 296 | 0 | 0 | 整组单线程复跑 |
| `std-api,wasm` | `cargo test -p nanojs` | 30 | 0 | 0 | 首次 |
| `node,wasm` | `cargo test -p nanojs` | 158 | 0 | 0 | 首次 |
| `async-io,wasm` | `cargo test -p nanojs` | 25 | 0 | 0 | 首次 |
| `async-io,std-api` | `cargo test -p nanojs` | 30 | 0 | 0 | 首次 |
| `async-io,std-api,wasm` | `cargo test -p nanojs` | 30 | 0 | 0 | 首次 |
| `node,async-io,wasm` | `cargo test -p nanojs` | 277 | 0 | 0 | 首次 |
| `winter-tc,wasm` | `cargo test -p nanojs` | 48 | 0 | 0 | 首次 |
| `winter-tc,std-api` | `cargo test -p nanojs` | 53 | 0 | 0 | 首次 |

## 间歇性失败

`fixtures::worker_lock_queues_and_abort_transfers` 在 `node,async-io` 首轮失败，整组原样复跑通过。`winter-tc,node` 首轮、整组并行复跑和四线程复跑均出现同一失败，单线程运行 `RUST_TEST_THREADS=1` 通过。四线程复跑期间还在进行并发探测。两个组合分别单独执行该用例 12 次，24 次均通过。这是仍需跟进的生命周期问题。

原始异常为 `top-level await is still pending, but no timers, I/O operations, or Promise jobs remain`。独立脚本复用了该用例的工作流。在每次等待前同步记录阶段，12 路并发各执行两个组合 60 次，共 120 次，其中 1 次在 `await aborted` 处提前退出。此时锁交接、Worker 终止与接收信号副本均已完成。该复现能定位此次阻塞阶段，不能证明每次未插桩运行都阻塞于同一阶段。

`src/js/structured_clone.js` 的信号通道会取消两端的事件循环引用。`src/js/node/worker_threads.js` 在最后一个消息监听器移除时也会取消引用。应核查已排队消息的派发与退出顺序，区分“投递已就绪的通知”和“让无引用端口长期维持进程”。本次保留原有事件循环和测试，不增加等待或保活。

## 其它检查

- `./scripts/format.sh --check`、`git diff --check` 和 `cargo build --workspace` 通过。`bash tests/njx_commands.sh` 与 `bash tests/njx_readonly.sh` 通过。
- 在各单项 feature、无默认 feature 和 `node,async-io` 上核对 `cargo tree -p nanojs` 与 `ldd`。仅启用 Node 的组合链接系统 libssl 和 libcrypto。Cargo.lock 不含 openssl-src。
- `cargo build --release --locked` 通过。`node tests/node_builtin_parity.mjs ./target/release/nanojs` 核对了 59 个内建模块及 1,424 个导出。此检查只覆盖公开表面。
- `NANOJS=./target/release/nanojs bash tests/esbuild_acceptance.sh` 通过。`node tests/frameworks.mjs ./target/release/nanojs` 的 16 项验证通过。
- 在 `docs/` 运行 `npm run build` 成功生成 78 页。测试运行器自身的 Python 单元测试在 Ubuntu 通过 8 项，跳过 2 项。
- [Node 兼容套件的逐项失败归因](node-suite-linux.md)保留运行器实际结果。Rust 集成测试的忽略数与上游运行器单独统计。
- 部分构建报告了未使用依赖、导入或字段的编译警告。未在 macOS 或原生 Windows 验证。
