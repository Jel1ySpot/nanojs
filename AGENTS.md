# nanojs 项目指引

## 文档同步与写作

- 每次更改后，核对 `README.md` 和 `docs/` 中的相关内容，在同一次变更中同步更新受影响的说明。验证涉及的命令、示例和链接，确保文档与当前实现一致。
- 默认读者能准确理解定语所限定的范围。凡是能用定语说清的，直接写明适用范围，禁止再用 “not …” 或同类否定句补充限定。例如，写 “nanojs supports selected Node.js APIs” 即可。

## 目标与架构

nanojs 是 Rust 实现的 JavaScript 运行时。目标是运行 esbuild 生成、无需安装 npm 运行时依赖的 ESM、CJS 和 IIFE bundle。以仓库明确支持的 Node 和 WinterTC API 为兼容范围。

- 使用 `rquickjs` 的 loader 和 macro 集成 QuickJS。模块解析在 `src/engine/loader.rs`，内置模块的别名、可用性和 ESM 导出在 `src/builtins.rs`，启动顺序在 `src/engine/mod.rs`。
- 事件循环在 `src/engine/loop.rs`，参考 libuv 的事件循环和句柄生命周期，使用 `async-io` 驱动 I/O。保持 QuickJS jobs、I/O 完成通知、定时器以及回调后的微任务顺序。纯 pending Promise 或已 `unref()` 的句柄不能单独维持进程。依赖图不引入 Tokio 或 libuv。
- Rust 负责系统操作，原生绑定集中在 `src/native/`，公开的系统原语挂到 `njs`。通过 `src/js/node/` 与 `src/js/node.js` 的 JavaScript 层实现 Node 兼容行为。WinterTC 的全局 API 和 Node 模块可复用底层原语与构造器。
- 异步原生工作通过已有的 `TaskDelivery` 与事件循环交付结果。跨线程只传 Rust 自有数据，在持有 QuickJS context 的线程构造 JS 值。保持取消、关闭和 `ref()`/`unref()` 的真实行为。
- Node 可用作本地测试对照或互操作端，nanojs 的运行时不通过调用 Node 进程补齐 API。

## Cargo 特性

| 特性 | 职责 |
| --- | --- |
| `async-io` | 事件循环、定时器与异步 I/O 的原生实现。 |
| `std-api` | 公开 `globalThis.njs` 和系统原语。 |
| `winter-tc` | 安装 WinterTC Web 全局，依赖 `async-io`。WinterTC 单独启用时不暴露 `njs` 或 Node 模块。 |
| `node` | 安装 Node 内置模块及 Node 全局，依赖 `std-api`。需要异步 I/O 的模块同时受 `async-io` 门控。 |

按实际依赖使用 `#[cfg(feature = "...")]` 或组合条件。两侧共用的私有原语应在各自支持的特性组合中可用。平台专属功能用目标平台条件限定，并让加载器、JS bootstrap 和文档反映实际可用性。维护无特性、单独启用特性和默认构建。

## Node 兼容改动

- 先用对应版本的 Node 文档和本地 Node 对照，复现出错的入口、参数或事件顺序。兼容性盘点区分整模块缺失、仅 ESM/CJS 缺失、绑定值为 `undefined` 和已有 API 的行为差异。
- 新增入口或方法时同步核对 Rust resolver、ESM 命名导出、JS 注册对象与初始化顺序。验证 ESM 默认导出的类型、命名导出的值、CJS `require()`、`module.isBuiltin()` 和 `module.builtinModules`。按 Node 的规则保持对象身份和别名，不给仅允许 `node:` 前缀的新模块自动添加裸名。
- 补齐功能与导出；只有确认已有方法能真实工作时，才把修复限定为导出补接。避免导出空占位或把不支持的操作报告为成功。涉及参数重载、错误、事件或平台的支持边界写入对应文档。
- 优先复用已有原生绑定、注册表、定时器和测试 fixture。修改文件句柄、Socket 或进程时，覆盖正常关闭、失败、取消及进程退出路径。兼容性测试优先使用临时文件、回环网络和本地子进程。
