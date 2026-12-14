# nanojs 开发指引

nanojs 是基于 Rust 和 QuickJS 的 JavaScript 运行时，主要运行 esbuild 打包的 ESM、CommonJS 和 IIFE。产物应能在没有 Node 和 npm 运行时依赖的环境中独立运行。以 `README.md` 和 `docs/` 声明的 Node 与 WinterTC 支持范围为准。Node 可用于测试对照和互操作，运行时不得调用 Node 补齐 API。

## 架构与兼容性修复

- 遵循现有分层和单一职责原则。先将框架故障缩减为可独立复现的 API 或引擎行为差异，再在负责该语义的层修复根因，复用共享实现。
- 拒绝补丁式修复。禁止在运行时按框架名称、包版本、调用栈或打包产物内容添加特判，禁止篡改待测框架及其依赖、吞掉异常或返回占位值来通过测试。
- 用最小回归用例锁定底层行为，再用真实框架的打包产物验证端到端行为。HTTP 框架验收命令见 `docs/development.md`。

## 文档同步与写作

- 每次更改后，核对 `README.md` 和 `docs/` 中的相关内容，在同一次变更中同步更新受影响的说明。验证涉及的命令、示例和链接，确保文档与当前实现一致。
- 默认读者能准确理解定语所限定的范围。凡是能用定语说清的，直接写明适用范围，禁止再用 “not …” 或同类否定句补充限定。例如，写 “nanojs supports selected Node.js APIs” 即可。

## 从哪里改起

| 任务 | 主要入口 |
| --- | --- |
| 模块名称、别名、实现文件、导出对象和特性条件 | `src/builtins/catalog.rs` |
| ESM 解析和加载、原生模块声明与求值 | `src/engine/loader.rs`、`src/builtins.rs` |
| 内置模块缓存、命名导出推导、CJS 加载与钩子 | `src/js/registry.js`、`src/js/core.js`、`src/js/node/compat_module.js` |
| 内部 ESM 索引、字节码编译与同步加载 | `build.rs`、`build/javascript.rs`、`src/engine/internal.rs` |
| 全局对象、启动顺序、Node 兼容层 | `src/engine/mod.rs` 的 `bootstrap()`、`src/js/node.js`、`src/js/node/` |
| 系统操作、原生绑定与异步交付 | `src/native/`、`src/engine/loop.rs`、`src/engine/jobs.rs` |

Rust 负责系统操作，通过 `rquickjs` 的 loader 和宏接入 QuickJS。公开系统原语放在 `njs`，参数重载、错误形态和对象行为优先在 JS 兼容层实现。Node 与 WinterTC 共享底层能力时，复用已有原语和构造器，分别控制公开范围。

## 特性与平台

默认构建启用以下四项特性。修改时同时检查 Cargo 依赖、Rust 的 `#[cfg]`、内嵌文件集合和启动路径。

| 特性 | 启用范围 |
| --- | --- |
| `async-io` | 事件循环、定时器和异步 I/O。不引入 Tokio 或 libuv 依赖。 |
| `std-api` | 公开 `globalThis.njs` 和系统原语。 |
| `winter-tc` | 依赖 `async-io`，安装 Web 全局。单独启用时不暴露 `njs` 或 Node 模块。 |
| `node` | 依赖 `std-api`，安装 Node 全局和内置模块。单独启用时支持同步入口。 |

按实际依赖组合特性。共用的私有原语应在各自支持的组合中可用。平台专属能力按目标平台选择，构建脚本读取 `CARGO_CFG_TARGET_OS`，运行时代码使用对应的 `#[cfg(target_os = "...")]`。例如 Linux 文件监听需要同时检查平台和异步 I/O。

## 新增或修改 Node 内置模块

1. 先用目标版本的 Node 文档和本地 Node 复现。区分模块不可用、某种加载方式缺失、属性不存在、值为 `undefined` 和调用行为不同。复用 `tests/fixtures/`，为差异添加回归用例。
2. 在内部 ESM 中导出公开对象或函数。在 `src/builtins/catalog.rs` 维护唯一的公开清单，构建脚本和运行时共用它。以下是已有条目的写法，文件路径相对 `src/js/`，省略 `.js`。

   ```rust
   builtin!("events", "node/events"),
   builtin!("dns/promises", "node/dns").binding("promises").io(),
   builtin!(prefixed "node:sqlite", "node/sqlite"),
   ```

   普通条目同时支持裸名和 `node:` 名称。仅允许前缀的模块使用 `prefixed`。默认读取内部模块的 `default`，共享实现时用 `.binding(...)` 指定导出，需要异步 I/O 时用 `.io()`。
3. 公开入口由清单自动纳入构建。新增私有辅助文件时，在 `build/javascript.rs` 的 `files()` 中按特性加入。内部依赖用相对导入，避免新增 `globalThis.__njs_*` 中转变量。不要让应用代码或自定义 VM 文件名进入 `njs:internal/` 或 `njs:builtin:` 命名空间。
4. 保持内部模块同步可求值。同步 `require()` 不得执行应用已排队的微任务。仅将安装全局、注册钩子和扩展共享对象等启动必需的副作用加入 `bootstrap()`。检查静态依赖是否意外提前加载大型模块。
5. 验证公开 API 的实际行为。缺少底层能力时明确报告不支持，避免占位导出和虚假成功。将新增入口、重载、错误和平台限制写入对应文档。

### 对象身份与导入行为

- `src/js/registry.js` 按执行上下文缓存公开值。`require()`、`process.getBuiltinModule()` 和 ESM 默认导出应共享同一个对象或函数。保留可调用导出，例如 `node:test`。ESM 命名空间是独立对象。
- 同一规范 ID 的别名共享命名空间，例如 `fs` 与 `node:fs`。`path` 与 `path/posix` 的规范 ID 不同，默认对象相同，命名空间不同。
- 首次公开加载时，`publicRecord()` 从对象自身可枚举的字符串键推导命名导出，排除 `default`。检查属性描述符和原型，避免把私有字段暴露为命名导出。内部初始化使用 `getBuiltin()` 时不会提前固定导出名。
- `src/builtins.rs` 通过 `ModuleDef` 声明和初始化原生 ESM 绑定。`syncBuiltinESMExports()` 只刷新已求值模块的既有命名绑定。删除的自有属性同步为 `undefined`，新增属性不产生新绑定，默认对象身份保持不变。
- `module.builtinModules`、`module.isBuiltin()` 和 `require.resolve()` 查询清单时不能触发初始化。分别测试已启用、特性禁用、未知名称和仅前缀入口。未知 `node:` 名称在导入或加载时报告 `ERR_UNKNOWN_BUILTIN_MODULE`，在 `require.resolve()` 中报告 `MODULE_NOT_FOUND`。

## QuickJS 与事件循环

- 开发构建默认嵌入源码，Release 默认由宿主机上的同版本 QuickJS 编译内部 ESM。修改 JS 后重新运行 Cargo。生成的索引和字节码保留在 `OUT_DIR`，只反序列化本次构建内嵌的可信字节码。用户文件仍走源码加载器。
- 升级 QuickJS 或修改原生模块时，核对 `vendor/rquickjs-sys/quickjs/quickjs.c` 中的 `njs_import_sync` 和 `njs_sync_builtin`，检查模块状态、异常传播、引用计数和绑定更新。保持构建端与运行端使用相同的引擎版本和补丁。
- JS 值只在持有 QuickJS 上下文的线程创建和访问。跨线程传递 Rust 自有数据，通过 `TaskDelivery` 在事件循环中完成 Promise。
- 保持 `nextTick`、QuickJS jobs、就绪 I/O、immediate 和定时器的既有顺序，保留 ESM 入口及每次 JS 回调后的微任务检查点。单独的 pending Promise 或已 `unref()` 的句柄不能阻止进程退出。
- 改动文件句柄、Socket、定时器或子进程时，覆盖成功、失败、取消、关闭、`ref()`、`unref()` 和退出路径。优先使用临时文件、回环网络与本地子进程。

## 代码格式化

- 修改运行时代码后，从仓库根目录运行 `./scripts/format.sh` 写入格式，提交前运行 `./scripts/format.sh --check` 只读检查。工具由 `nix develop path:./nix` 提供。
- Rust 使用 rustfmt（`rustfmt.toml`），`src/js/**/*.js` 和 `tests/*.mjs` 使用 Prettier（`.prettierrc.json`），`src/native/intl/` 中的 C++ 使用 clang-format（`.clang-format`）。
- 保留内嵌第三方代码的 `src/js/web_streams.js` 以及 `vendor/`、`fixtures/` 和 `tests/fixtures/` 的原始格式。调整格式规则时同步更新对应配置和开发文档。

## 验证

从仓库根目录执行。可用 `nix develop path:./nix` 进入开发环境，工具链和原生依赖见 `docs/development.md`。按改动范围选择检查，先跑相关用例，再扩大范围。

```sh
./scripts/format.sh --check
cargo test --test cli native_builtin_facades_and_lazy_loading
cargo test
git diff --check
```

修改内部 ESM、加载器或构建流程时，分别验证源码与字节码。以下命令显式指定模式，第一条可替代上面的默认测试。

```sh
NANOJS_BYTECODE=0 cargo test
NANOJS_BYTECODE=1 cargo test
cargo build --release
NANOJS=./target/release/nanojs bash tests/esbuild_acceptance.sh
```

修改特性条件、共享原语或启动顺序时，覆盖无特性和独立组合。默认构建由上面的 `cargo test` 覆盖。

```sh
cargo test --no-default-features
for features in async-io std-api winter-tc node node,async-io; do
    cargo test --no-default-features --features "$features" || exit 1
done
```

在 Linux 上对照 Node 24 时，先构建默认特性的 Release，再运行 `node tests/node_builtin_parity.mjs ./target/release/nanojs`。脚本检查当前清单的公开名称、对象身份、命名空间和导出类型，允许 README 记录的扩展。方法行为、错误码和事件顺序仍需专门测试。
