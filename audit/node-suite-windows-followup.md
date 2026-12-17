# Windows Node 24 复测与失败归因

Windows x64 MSVC，默认功能，内置字节码。上游版本 [Node.js v24.24.0](https://github.com/nodejs/node/tree/v24.24.0/test)。运行时代码 `23c6bffb4e5feda45f9ac2723c32f4074e95e266`，release 二进制 SHA-256 为 `70bc857e375b3acd530697afc5252e5cd577a12144c5ac15a532658b37796051`。

| 测试轮次 | 通过 | 失败 | 静态排除 | 上游跳过 | Overlay | 通过率 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 上一轮基线 | 3318 | 286 | 863 | 424 | 19 | 92.1% |
| 第一次全量复测 | 3382 | 236 | 863 | 410 | 19 | 93.5% |
| 第二次全量复测 | 3387 | 231 | 863 | 410 | 19 | 93.6% |
| 最终全量复测 | 3391 | 227 | 863 | 410 | 19 | 93.7% |

各轮均含 4,910 个文件。通过率仅以通过和失败为分母。最终 227 个失败文件中有 194 项退出码为 1、27 项 TAP 失败、6 项超时。平台能力变化会改变上游跳过数量。没有将原失败转入静态排除或 overlay。

与基线相比，61 个失败文件恢复通过，原通过文件没有转为失败。14 个原跳过文件进入执行范围，其中 12 个通过、2 个失败。

## 七项新增失败的复测

| 文件 | 复测结果 |
| --- | --- |
| [`parallel/test-permission-fs-write-report.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-permission-fs-write-report.js) | passed |
| [`parallel/test-runner-global-setup-watch-mode.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-global-setup-watch-mode.mjs) | passed |
| [`parallel/test-stdin-script-child.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-stdin-script-child.js) | passed |
| [`parallel/test-http2-connect.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http2-connect.js) | passed |
| [`parallel/test-tls-client-allow-partial-trust-chain.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-client-allow-partial-trust-chain.js) | passed |
| [`parallel/test-dns-perf_hooks.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dns-perf_hooks.js) | passed |
| [`parallel/test-dns-setserver-when-querying.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dns-setserver-when-querying.js) | passed |

## 本轮边界与验证

- 本次变更涉及 Windows 目录监听、自发信号、网络接口、子进程、管道、TCP、TLS、HTTP/2、fork 和 cluster。上游快照、静态排除和 overlay 规则均未更改。
- IPC 先校验命名管道对端身份，再向该进程复制 Winsock 套接字。已验证 TCP 连接和监听器、双向传递 TCP 预绑定句柄、UDP 收发和两种 cluster 调度。worker_threads 转移、跨进程命名管道句柄和额外 stdio 描述符仍有缺口。
- 在 Windows 上，主线程自发且有监听器的 SIGINT 和 SIGTERM 通过 nextTick 交付。SIGWINCH 对子进程抛 ENOSYS，保留其存活状态。
- 在相同作业约束下，Node 24.24.0 也在首个链路本地 IPv6 接口上超时，在多地址测试中也只尝试了前两个候选。另有 11 项在仅添加 Git 的 usr/bin 后通过。宿主对照结果不回填全量统计。
- Windows 上的 cluster 共享 UDP 操作目前能进入绑定成功路径。上游 Windows 分支仅等候 ENOTSUP。这个行为差异仍保留为失败，未按预期差异豁免。
- 两种内部模块模式的 Cargo 测试各通过 325 项，失败 19 项，忽略 5 项，Windows 专项各通过 35 项。分类器单测通过 11 项，另有 1 项跳过。
- 本机使用 Node 24.24.0 对照。Hono、Nest、Express、Fastify 各自的 CJS 与 ESM 在 Node 和 nanojs 上共 16 项通过，esbuild 打包验收也通过。
- TCP 连接限定在回环地址时通过 Winsock 设置 SYN 重传策略。21 次连续连接拒绝在定向复测中用时 0.28 秒。远端连接保持默认策略。
- 第二轮二进制上，cluster-disconnect 单独复跑一次超时、一次通过，cluster-shared-leak 两次通过。最终二进制上，双栈 cluster 单独复测一次通过、一次超时，tls-ticket-cluster 两次通过。多 worker 连接与关闭仍有竞态。
- 第二轮 fs-cp-async-no-errors-force-false 误判不同文件为同一实体，单独复跑两次均通过。copy.js 用 Number 对比完整文件标识，文件索引精度是待查方向。
- 验证中 Windows 记录了磁盘事件 153，构建曾停滞后恢复。不能据此直接将上游超时归入宿主问题。
- `cargo check` 在无默认功能及 `async-io`、`std-api`、`winter-tc`、`wasm`、`node`、`node,async-io` 七种配置下通过。格式检查通过，中英文文档构建 78 页。
- 独立 UDP 验证中两个 cluster worker 同时绑定相同的回环端口，数据报可送达，随后两端完成 disconnect。该运行结果与上游 Windows 分支要求的错误通知有差异。
- 最终全量报告的 6 个超时涉及 cluster 双栈监听、TLS 票据、UDP 共享绑定、IPv6 链路本地收发和两个 HTTP/2 用例。以下分类保留全部失败。

## 复现和证据

从仓库根目录使用默认功能构建，另选一个结果目录可保留此前运行记录。Windows runner 需要 pywin32。

```powershell
cargo build --release --locked -p nanojs -j 1
python -X utf8 tests/node-suite/run.py --results-dir target/node-suite/windows-followup
python -X utf8 -c "import sys, pathlib; sys.path.insert(0, 'tests/node-suite'); import report; report.windows_report(pathlib.Path('target/node-suite/windows-followup'))"
python -X utf8 -m unittest discover -s tests/node-suite -p test_runner.py
```

运行器生成原始结果及摘要。逐文件归因结合本轮失效日志、原审计、受影响文件的复现和对照实验，另行保存。定向重跑不替换完整运行的状态。连接拒绝及 TCP 读取错误的处理参考 [libuv Windows TCP 实现](https://github.com/libuv/libuv/blob/v1.x/src/win/tcp.c)。进程间套接字复制使用 [WSADuplicateSocketW](https://learn.microsoft.com/en-us/windows/win32/api/winsock2/nf-winsock2-wsaduplicatesocketw) 和 [WSASocketW](https://learn.microsoft.com/en-us/windows/win32/api/winsock2/nf-winsock2-wsasocketw)。

## 失败清单

以下每项均保留在 failed。行号取本次输出中首次出现的上游用例位置。超时与时序错误列出已观察到的阻断阶段，未证实的底层原因保留待查。

### 未解缺陷（72）

| 上游用例 | 结果 | 归因与复现条件 |
| --- | --- | --- |
| [`parallel/test-assert-first-line.js:11`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-assert-first-line.js#L11) | TAP failure | 断言生成消息未恢复调用点的原表达式。JS 层只输出布尔比较，需检查 Windows 源位置与表达式获取。 |
| [`parallel/test-assert.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-assert.js) | TAP failure | 断言生成消息未恢复调用点的原表达式。JS 层只输出布尔比较，需检查 Windows 源位置与表达式获取。 |
| [`parallel/test-async-hooks-fatal-error.js:49`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-async-hooks-fatal-error.js#L49) | exit 1 | async_hooks 致命异常 stderr 用 LF 拼接，上游按 os.EOL 分割后首行包含两次 Error: null。 |
| [`parallel/test-async-hooks-recursive-stack-runInAsyncScope.js:9`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-async-hooks-recursive-stack-runInAsyncScope.js#L9) | exit 1 | 嵌套 1000 次 runInAsyncScope 经过多层 JS 回调，AsyncResource 构造时已超过 QuickJS 的安全栈界限。 |
| [`parallel/test-async-local-storage-deep-stack.js:12`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-async-local-storage-deep-stack.js#L12) | exit 1 | AsyncLocalStorage.run 的 1000 层递归包含多层 JS 帧，8 MiB 原生栈下仍在 AsyncContextFrame 触发 RangeError。 |
| [`parallel/test-buffer-constructor-node-modules-paths.js:20`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-buffer-constructor-node-modules-paths.js#L20) | exit 1 | Windows node_modules 路径下 Buffer 构造仍向 stderr 发出 DEP0005，依赖目录识别有误。 |
| [`parallel/test-child-process-exec-any-shells-windows.js:19`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-exec-any-shells-windows.js#L19) | exit 1 | 自选 shell 的含空格路径副本 bash_1.exe 在 spawn 阶段报 EIO，未执行到输出断言。 |
| [`parallel/test-child-process-send-returns-boolean.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-send-returns-boolean.js) | exit 1 | 发送后立即 kill 时，Windows 管道对端尚未连接或尚未完成写入，发送回调得到 EPIPE。待完善连接前的写请求与进程退出之间的交付顺序。 |
| [`parallel/test-cli-permission-deny-fs.js:153`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cli-permission-deny-fs.js#L153) | exit 1 | 权限拒绝的 resource 在 Windows 下使用命名空间路径，stderr 中的路径与拒绝资源断言不一致。 |
| [`parallel/test-cluster-net-listen-ipv6only-false.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-net-listen-ipv6only-false.js) | timeout | 三个 worker 共享 IPv6 双栈监听器，向 0.0.0.0 发起 IPv4 连接后应全部退出。修复地址转换后不再报 EADDRNOTAVAIL，但最终版单独两次仍有一次超时，worker 退出竞态未解。 |
| [`parallel/test-datetime-change-notify.js:36`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-datetime-change-notify.js#L36) | exit 1 | Windows 的 Date 或默认时区没有随 TZ 变化更新，东部时间或环境文件中的时区断言失败。 |
| [`parallel/test-dgram-send-cb-quelches-error.js:24`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dgram-send-cb-quelches-error.js#L24) | exit 1 | UDP send 失败时回调未获得预期错误对象，WinSock 发送结果与回调传播需核对。 |
| [`parallel/test-dgram-send-queue-info.js:21`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dgram-send-queue-info.js#L21) | exit 1 | UDP 发送队列字节数在预期已清空时仍为 10，完成通知和队列记账不同步。 |
| [`parallel/test-dotenv-node-options.js:61`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dotenv-node-options.js#L61) | TAP failure | Windows 的 Date 或默认时区没有随 TZ 变化更新，东部时间或环境文件中的时区断言失败。 |
| [`parallel/test-fastutf8stream-flush-sync.js:61`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fastutf8stream-flush-sync.js#L61) | exit 1 | 快速 UTF-8 流面对临时 EAGAIN 时在同步刷新或重试路径直接暴露异常。 |
| [`parallel/test-fastutf8stream-retry.js:43`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fastutf8stream-retry.js#L43) | exit 1 | 快速 UTF-8 流面对临时 EAGAIN 时在同步刷新或重试路径直接暴露异常。 |
| [`parallel/test-find-package-json.js:33`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-find-package-json.js#L33) | TAP failure | findPackageJSON 对 file URL 字符串的 Windows 解析结果与 import.meta.resolve 所指包目录不一致。 |
| [`parallel/test-fs-cp-async-verbatim-dir-symlinks-with-filter.mjs:45`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-cp-async-verbatim-dir-symlinks-with-filter.mjs#L45) | exit 1 | cp 在 verbatimSymlinks 加过滤器时没有保留目录链接类型，复制后跟随链接的 stat 返回 EACCES。 |
| [`parallel/test-fs-cp-sync-verbatim-dir-symlinks-with-filter.mjs:45`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-cp-sync-verbatim-dir-symlinks-with-filter.mjs#L45) | exit 1 | cp 在 verbatimSymlinks 加过滤器时没有保留目录链接类型，复制后跟随链接的 stat 返回 EACCES。 |
| [`parallel/test-fs-mkdir-recursive-eaccess.js:55`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-mkdir-recursive-eaccess.js#L55) | exit 1 | 递归创建目录遭拒时返回 EACCES，上游要求相应 mkdir 操作返回 EPERM。 |
| [`parallel/test-fs-mkdir.js:90`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-mkdir.js#L90) | exit 1 | 递归 mkdir 路径的中间组件为文件，实际返回 EEXIST，未区分祖先 ENOTDIR。 |
| [`parallel/test-fs-readfilesync-enoent.js:19`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-readfilesync-enoent.js#L19) | exit 1 | realpathSync 可返回常规 UNC，但共享根末尾缺少路径分隔符，结果与 path.resolve 的根路径不一致。 |
| [`parallel/test-fs-realpath-on-substed-drive.js:38`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-realpath-on-substed-drive.js#L38) | exit 1 | 规范化路径展开了 SUBST 虚拟盘符，返回目标卷路径。 |
| [`parallel/test-fs-rmdir-recursive-throws-on-file.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-rmdir-recursive-throws-on-file.js#L14) | exit 1 | 递归 rmdir 作用于文件时返回 ENOTDIR，Windows 删除路径预期 ENOENT。 |
| [`parallel/test-fs-rmSync-special-char-additional-error.js:61`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-rmSync-special-char-additional-error.js#L61) | exit 1 | icacls 已设置拒绝删除的 ACL。rmSync 后清理命令报告文件不存在，删除操作没有按预期保留文件。清理异常遮住了原始断言，尚需隔离父目录的删除权限。 |
| [`parallel/test-fs-stream-windows-handle.js:15`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-stream-windows-handle.js#L15) | exit 1 | 文件流 windowsHandle 分支报 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM，实际 Windows 平台应报 ERR_METHOD_NOT_IMPLEMENTED。 |
| [`parallel/test-http-agent-free-socket-pending-read.js:25`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-agent-free-socket-pending-read.js#L25) | exit 1 | HTTP Agent 复用空闲连接时，探测待接收数据的条件在截止前未成立，需核对 WinSock 可读状态。 |
| [`parallel/test-http-agent-reuse-drained-socket-only.js:73`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-agent-reuse-drained-socket-only.js#L73) | exit 1 | HTTP Agent 复用了写队列仍有数据的连接，writableLength 尚未归零。 |
| [`parallel/test-http-client-spurious-aborted.js:40`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-client-spurious-aborted.js#L40) | exit 1 | HTTP 客户端对完整响应触发了意外的 aborted 或失败回调，需核对读端 EOF 与响应完成顺序。 |
| [`parallel/test-http-outgoing-destroyed.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-outgoing-destroyed.js) | exit 1 | HTTP 连接收尾发生未处理的 socket hang up，读写销毁和消息结束顺序有差异。 |
| [`parallel/test-http-server-unconsume-consume.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-server-unconsume-consume.js) | exit 1 | HTTP 连接收尾发生未处理的 socket hang up，读写销毁和消息结束顺序有差异。 |
| [`parallel/test-http2-compat-client-upload-reject.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http2-compat-client-upload-reject.js) | timeout | 服务端在 POST 上传完成前回复 400。独立复现已收到 response、end 和双向 GOAWAY，随后未收到流与会话 close。写端取消与活动流释放尚未完成。 |
| [`parallel/test-http2-max-settings.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http2-max-settings.js) | timeout | 服务端拒绝超限 SETTINGS 后发出 ERR_HTTP2_ERROR。连续连接复现中首个客户端只收到 close，未收到 error，因此触发第二次连接的回调未执行。 |
| [`parallel/test-http2-respond-file-error-dir.js:15`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http2-respond-file-error-dir.js#L15) | exit 1 | respondWithFile 对目录在 open 阶段报 EISDIR，缺少 HTTP/2 的目录错误转换。 |
| [`parallel/test-listen-fd-ebadf.js:45`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-listen-fd-ebadf.js#L45) | exit 1 | 监听无效 fd 时在 Windows 返回 ENOTSUP，未先验证描述符是否为 socket。 |
| [`parallel/test-module-loading-error.js:58`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-module-loading-error.js#L58) | exit 1 | 模块加载错误的 Windows 路径或诊断内容没有通过上游校验函数。 |
| [`parallel/test-net-better-error-messages-path.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-better-error-messages-path.js) | exit 1 | 普通文件路径被管道前缀检查直接拒绝为 EACCES，未区分目标不存在、非 socket 和连接拒绝。 |
| [`parallel/test-net-connect-options-path.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-connect-options-path.js) | exit 1 | 并发客户端已能等待可用管道实例，但客户端 end() 关闭命名管道的两个方向，服务端尚未写出的响应收到 EPIPE。 |
| [`parallel/test-net-listen-fd0.js:32`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-listen-fd0.js#L32) | exit 1 | 监听无效 fd 时在 Windows 返回 ENOTSUP，未先验证描述符是否为 socket。 |
| [`parallel/test-net-pingpong.js:119`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-pingpong.js#L119) | exit 1 | 最终一轮数据与 end() 交错时丢失最后一个响应。Windows 命名管道的关闭路径尚未保证写入和接收同时排空。 |
| [`parallel/test-net-pipe-connect-errors.js:65`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-pipe-connect-errors.js#L65) | exit 1 | 普通文件路径被管道前缀检查直接拒绝为 EACCES，未区分目标不存在、非 socket 和连接拒绝。 |
| [`parallel/test-node-run.js:175`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-node-run.js#L175) | TAP failure | --run 已能发现并启动脚本，Windows cmd 对额外位置参数的引号或空字符串转义丢失。 |
| [`parallel/test-openssl-ca-options.js:17`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-openssl-ca-options.js#L17) | exit 1 | CLI 互斥 CA 参数错误信息以 LF 结束，Windows 用例按 CRLF 比较。 |
| [`parallel/test-os.js:205`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-os.js#L205) | exit 1 | 优先级读写已经通过，networkInterfaces 在 Windows 未枚举回环接口，测试对缺失的接口数组调用 filter。 |
| [`parallel/test-permission-fs-read-entrypoint.js:37`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-permission-fs-read-entrypoint.js#L37) | exit 1 | 权限模型对空入口执行绝对化转换，启动阶段提前报错。 |
| [`parallel/test-permission-fs-read.js:96`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-permission-fs-read.js#L96) | exit 1 | 目录读取拒绝的 resource 加入了扩展路径前缀，上游此入口使用普通绝对目录名。 |
| [`parallel/test-repl-mode.js:54`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-mode.js#L54) | exit 1 | REPL 求值模式转换后的输出不满足脚本的模式断言。 |
| [`parallel/test-repl-require.js:40`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-require.js#L40) | exit 1 | REPL 的 require 相对路径求值没有输出模块导出值。 |
| [`parallel/test-repl-save-load.js:55`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-save-load.js#L55) | exit 1 | REPL 保存和重载脚本后的 inner.o 自动补全结果为空，缺少 inner.one。 |
| [`parallel/test-repl-tab-complete.js:31`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-tab-complete.js#L31) | TAP failure | REPL 跨作用域补全的可见名称集合错误，加载脚本后名称缺失或局部变量泄漏。 |
| [`parallel/test-require-package-map.js:381`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-require-package-map.js#L381) | TAP failure | createRequire 混合路径分隔符时 package map 解析失败，子进程写出异常。 |
| [`parallel/test-runner-assert.js:27`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-assert.js#L27) | TAP failure | t.assert.ok 的失败信息未能包含原始断言表达式，Windows 源位置提取有差异。 |
| [`parallel/test-runner-cli-randomize.js:39`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-cli-randomize.js#L39) | TAP failure | 测试文件发现阶段未匹配传入的 Windows 路径，随机种子排序未执行。 |
| [`parallel/test-runner-coverage-source-map.js:150`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-coverage-source-map.js#L150) | exit 1 | describe 返回值缺少上游使用的 then 接口，链式调用产生 TypeError。后续还依赖 V8 覆盖率。 |
| [`parallel/test-runner-entry-file.mjs:29`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-entry-file.mjs#L29) | TAP failure | 隔离进程转发的 test:enqueue 事件把文件归属标为错误的入口。 |
| [`parallel/test-runner-error-reporter.js:19`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-error-reporter.js#L19) | TAP failure | 错误报告器未收到预期的两条失败事件，实际计数为零。 |
| [`parallel/test-runner-extraneous-async-activity.js:13`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-extraneous-async-activity.js#L13) | exit 1 | 测试结束后产生的异步错误未按上游规则附上测试名称及位置。 |
| [`parallel/test-runner-module-mocking.js:478`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-module-mocking.js#L478) | TAP failure | 模块 mock 对 Windows 盘符说明符的错误分类与期望不同，解析提前返回模块缺失。 |
| [`parallel/test-runner-reporters.js:114`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-reporters.js#L114) | TAP failure | 自定义 reporter 启动过程向 stderr 输出额外错误文本，报告事件流未满足断言。 |
| [`parallel/test-runner-test-rerun-failures.js:110`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-test-rerun-failures.js#L110) | TAP failure | 失败重跑状态文件保存的测试标识使用了不同的路径分隔符或相对路径。 |
| [`parallel/test-security-revert-unknown.js:11`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-security-revert-unknown.js#L11) | exit 1 | 未知 security-revert 参数的 CLI 诊断与上游 Windows 行尾格式不同。 |
| [`parallel/test-set-process-debug-port.js:17`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-set-process-debug-port.js#L17) | exit 1 | debugPort 赋值后仍保留字符串 0，缺少数字转换和范围校验。 |
| [`parallel/test-tls-cipher-list.js:22`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-cipher-list.js#L22) | exit 1 | TLS 默认 cipher 列表探测的子进程返回空文本，未产生期望的套件字符串。 |
| [`parallel/test-tls-disable-renegotiation.js:60`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-disable-renegotiation.js#L60) | exit 1 | 禁止重协商后仍报告可以启动重协商，TLS 状态校验未在调用处生效。 |
| [`parallel/test-tls-ticket-cluster.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-ticket-cluster.js) | timeout | 共享 TLS 监听器已能传递。多 worker 票据重用与关闭序列在并发全量中超时，单独运行可完成。未定位到具体丢失的会话或退出事件。 |
| [`parallel/test-url-parse-invalid-input.js:20`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-url-parse-invalid-input.js#L20) | exit 1 | 旧版 url.parse 接受了非法方括号 IPv4 主机名，未抛出预期异常。 |
| [`parallel/test-webcrypto-cryptokey-hidden-slots.js:98`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-webcrypto-cryptokey-hidden-slots.js#L98) | exit 1 | WebCrypto 密钥算法元数据包含只读 hash 属性，用户修改时触发 TypeError，缺少隔离的可写视图。 |
| [`parallel/test-worker-track-unmanaged-fds.js:82`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-worker-track-unmanaged-fds.js#L82) | exit 1 | worker 关闭时非托管文件描述符的跟踪和警告回调没有按期交付。 |
| [`sequential/test-buffer-creation-regression.js:33`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-buffer-creation-regression.js#L33) | exit 1 | 大 ArrayBuffer 分配在 Windows 进程内存限制下触发 RangeError，需单独区分宿主提交额度与引擎分配上限。 |
| [`sequential/test-dgram-bind-shared-ports.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-dgram-bind-shared-ports.js) | timeout | Windows 分支只监听主进程 Worker 的 ENOTSUP。实际 UDP 句柄成功传递，子进程已绑定后等待退出指令，主进程等待错误，形成双向等待。平台兼容范围待确认，超时保留为失败。 |
| [`sequential/test-http-keep-alive-large-write.js:32`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-http-keep-alive-large-write.js#L32) | exit 1 | HTTP keep-alive 大量写入后未在期限内恢复可写 |
| [`sequential/test-without-async-context-frame.mjs:24`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-without-async-context-frame.mjs#L24) | exit 1 | 禁用 async context frame 后 AsyncLocalStorage 深递归触发栈上限 |

### 待实现能力（126）

| 上游用例 | 结果 | 归因与复现条件 |
| --- | --- | --- |
| [`parallel/test-child-process-fork-stdio.js:23`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-fork-stdio.js#L23) | exit 1 | Windows fork 只建立一个 IPC 通道，stdio 数组里额外的双向管道或继承描述符槽尚未实现。 |
| [`parallel/test-child-process-send-boundsocket.js:43`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-send-boundsocket.js#L43) | exit 1 | TCP 地址的预绑定和 IPC 转移已可用。该文件还要求以 path 预留命名管道，Windows 的 BoundSocket 目前对此返回 ENOTSUP。 |
| [`parallel/test-child-process-server-close.js:28`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-server-close.js#L28) | exit 1 | Windows 尚不支持以 Socket 作为子进程 stdio，原生桥接明确拒绝该操作。 |
| [`parallel/test-child-process-spawn-argv0.js:18`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-spawn-argv0.js#L18) | exit 1 | Rust Windows Command 启动路径没有独立设置 argv[0]，子进程读到可执行文件路径。 |
| [`parallel/test-cluster-eaccess.js:50`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-eaccess.js#L50) | exit 1 | cluster 无法分发 Windows 命名管道监听器，绑定被 ENOTSUP 阻断，因而没有执行原生独占绑定以得到 EADDRINUSE。 |
| [`parallel/test-cluster-fork-stdio.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-fork-stdio.js#L14) | exit 1 | Windows fork 只建立一个 IPC 通道，stdio 数组里额外的双向管道或继承描述符槽尚未实现。 |
| [`parallel/test-debug-process.js:13`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debug-process.js#L13) | exit 1 | 初次运行找不到 pwd。补齐工具后在 process._debugProcess 私有调试接口捕获到的异常中缺失所需的原始 errno 2。 |
| [`parallel/test-debugger-auto-resume.mjs:26`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-auto-resume.mjs#L26) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-backtrace.js:20`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-backtrace.js#L20) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-break.js:17`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-break.js#L17) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-breakpoint-exists.js:16`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-breakpoint-exists.js#L16) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-clear-breakpoints.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-clear-breakpoints.js) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-exceptions.js:20`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-exceptions.js#L20) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-exec-scope.mjs:20`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-exec-scope.mjs#L20) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-exec.js:15`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-exec.js#L15) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-extract-function-name.mjs:32`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-extract-function-name.mjs#L32) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-heap-profiler.js:23`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-heap-profiler.js#L23) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-help.mjs:16`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-help.mjs#L16) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-inspect-help-forwarding.mjs:20`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-inspect-help-forwarding.mjs#L20) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-inspect-help.js:26`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-inspect-help.js#L26) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-list.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-list.js#L14) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-low-level.js:17`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-low-level.js#L17) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-object-type-remote-object.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-object-type-remote-object.js#L14) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-preserve-breaks.js:19`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-preserve-breaks.js#L19) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-activation.js:36`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-activation.js#L36) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-bound-never-hit.js:13`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-bound-never-hit.js#L13) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-cond-invalid.js:12`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-cond-invalid.js#L12) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-cond-max-hit.js:16`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-cond-max-hit.js#L16) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-cond-shared.js:15`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-cond-shared.js#L15) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-cond-throws.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-cond-throws.js#L14) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-cond.js:15`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-cond.js#L15) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-explicit-column.js:17`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-explicit-column.js#L17) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-expression-throws.js:21`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-expression-throws.js#L21) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-failure-hang-during-evaluate.js:31`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-failure-hang-during-evaluate.js#L31) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-failure-process-exit.js:25`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-failure-process-exit.js#L25) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-failure-resume.js:42`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-failure-resume.js#L42) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-global-option-order.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-global-option-order.js#L14) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-json-preview.js:16`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-json-preview.js#L16) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-json-special-values.js:16`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-json-special-values.js#L16) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-json.js:16`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-json.js#L16) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-late-resolution.js:16`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-late-resolution.js#L16) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-launch.js:24`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-launch.js#L24) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-max-hit-invalid.js:13`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-max-hit-invalid.js#L13) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-max-hit-miss.js:13`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-max-hit-miss.js#L13) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-max-hit-partial.js:15`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-max-hit-partial.js#L15) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-max-hit-shared.js:15`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-max-hit-shared.js#L15) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-max-hit-text.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-max-hit-text.js#L14) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-max-hit.js:15`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-max-hit.js#L15) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-miss.js:12`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-miss.js#L12) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-missing-expr.js:12`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-missing-expr.js#L12) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-multi-location.js:16`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-multi-location.js#L16) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-narrow-suffix.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-narrow-suffix.js#L14) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-no-column-indent.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-no-column-indent.js#L14) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-script-throws.js:31`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-script-throws.js#L31) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-target-syntax-error.js:26`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-target-syntax-error.js#L26) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-text-special-values.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-text-special-values.js#L14) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-text.js:13`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-text.js#L13) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-timeout.js:24`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-timeout.js#L24) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-probe-typescript.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-typescript.js#L14) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-profile-command.js:18`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-profile-command.js#L18) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-profile.js:33`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-profile.js#L33) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-random-port.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-random-port.js) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-restart-message.js:23`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-restart-message.js#L23) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-run-after-quit-restart.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-run-after-quit-restart.js) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-sb-before-load.js:23`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-sb-before-load.js#L23) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-scripts.js:18`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-scripts.js#L18) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-set-context-line-number.mjs:49`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-set-context-line-number.mjs#L49) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-unavailable-port.js:29`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-unavailable-port.js#L29) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-use-strict.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-use-strict.js) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-watch-validation.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-watch-validation.js#L14) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-watchers.mjs:55`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-watchers.mjs#L55) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-websocket-secret-mismatch.js:49`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-websocket-secret-mismatch.js#L49) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-fs-chown-negative-one.js:28`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-chown-negative-one.js#L28) | exit 1 | Win32 适配器缺少 chown 系列接口，两个参数均为 -1 的调用也报 ENOSYS。 |
| [`parallel/test-fs-fchown-negative-one.js:36`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-fchown-negative-one.js#L36) | exit 1 | Win32 适配器缺少 chown 系列接口，两个参数均为 -1 的调用也报 ENOSYS。 |
| [`parallel/test-fs-lchown-negative-one.js:30`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-lchown-negative-one.js#L30) | exit 1 | Win32 适配器缺少 chown 系列接口，两个参数均为 -1 的调用也报 ENOSYS。 |
| [`parallel/test-fs-rmSync-eperm-retries.js:43`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-rmSync-eperm-retries.js#L43) | exit 1 | 缺少 UV_FS_O_EXLOCK 对应的 Windows 独占句柄模式，无法稳定建立锁定文件并验证 rmSync 的 EPERM 重试。 |
| [`parallel/test-fs-utimes.js:177`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-utimes.js#L177) | exit 1 | Windows open 未支持使用可写目录句柄更新目录时间戳，r+ 在 futimes 前报 EISDIR。 |
| [`parallel/test-heap-prof-exec-argv.js:23`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-heap-prof-exec-argv.js#L23) | exit 1 | 上游助手将 --heap-prof 传入 Worker。QuickJS 缺少 V8 堆采样器，execArgv 校验拒绝该参数。 |
| [`parallel/test-inspector-async-hook-setup-at-inspect-brk.js:52`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-async-hook-setup-at-inspect-brk.js#L52) | exit 1 | 上游 inspector 助手需要远端调试端口和发现端点，当前 CLI 缺少 --inspect-brk 远程后端。 |
| [`parallel/test-inspector-async-stack-traces-promise-then.js:74`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-async-stack-traces-promise-then.js#L74) | exit 1 | 上游 inspector 助手需要远端调试端口和发现端点，当前 CLI 缺少 --inspect-brk 远程后端。 |
| [`parallel/test-inspector-async-stack-traces-set-interval.js:50`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-async-stack-traces-set-interval.js#L50) | exit 1 | 上游 inspector 助手需要远端调试端口和发现端点，当前 CLI 缺少 --inspect-brk 远程后端。 |
| [`parallel/test-inspector-break-e.js:24`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-break-e.js#L24) | exit 1 | 上游 inspector 助手需要远端调试端口和发现端点，当前 CLI 缺少 --inspect-brk 远程后端。 |
| [`parallel/test-inspector-inspect-brk-node.js:31`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-inspect-brk-node.js#L31) | exit 1 | 上游 inspector 助手需要远端调试端口和发现端点，当前 CLI 缺少 --inspect-brk 远程后端。 |
| [`parallel/test-inspector-open-coverage.js:21`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-open-coverage.js#L21) | exit 1 | 本地 inspector 未提供 V8 的覆盖率文件收集能力。 |
| [`parallel/test-inspector-reported-host.js:19`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-reported-host.js#L19) | exit 1 | 上游 inspector 助手需要远端调试端口和发现端点，当前 CLI 缺少 --inspect-brk 远程后端。 |
| [`parallel/test-inspector-stress-http.js:31`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-stress-http.js#L31) | exit 1 | 上游 inspector 助手需要远端调试端口和发现端点，当前 CLI 缺少 --inspect-brk 远程后端。 |
| [`parallel/test-net-boundsocket-transfer-worker.js:46`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-boundsocket-transfer-worker.js#L46) | exit 1 | 跨进程 TCP 预绑定句柄可转移，worker_threads 的结构化克隆转移表尚未支持 Windows 网络句柄，moveNetwork 报平台不可用。 |
| [`parallel/test-net-boundsocket.js:261`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-boundsocket.js#L261) | exit 1 | TCP 地址的预绑定和 IPC 转移已可用。该文件还要求以 path 预留命名管道，Windows 的 BoundSocket 目前对此返回 ENOTSUP。 |
| [`parallel/test-net-server-listen-path.js:59`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-server-listen-path.js#L59) | exit 1 | Windows 命名管道尚未实现 readableAll 或 writableAll 所需 ACL 配置，显式返回 ENOTSUP。 |
| [`parallel/test-net-server-transfer-worker.js:37`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-server-transfer-worker.js#L37) | exit 1 | 跨 worker 转移服务器句柄需要 Windows socket 复制和所有权交接，已显式报告平台不支持。 |
| [`parallel/test-net-socket-constructor.js:9`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-socket-constructor.js#L9) | exit 1 | Windows fork 只建立一个 IPC 通道，stdio 数组里额外的双向管道或继承描述符槽尚未实现。 |
| [`parallel/test-net-socket-tos.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-socket-tos.js) | exit 1 | Windows 缺少 IP traffic class 的 socket 选项适配。 |
| [`parallel/test-net-socket-transfer-worker-http.js:43`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-socket-transfer-worker-http.js#L43) | exit 1 | worker 无法接收已建立的 TCP socket，转移时显式返回 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM。 |
| [`parallel/test-net-socket-transfer-worker.js:35`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-socket-transfer-worker.js#L35) | exit 1 | worker 无法接收已建立的 TCP socket，转移时显式返回 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM。 |
| [`parallel/test-net-transfer-guards.js:22`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-transfer-guards.js#L22) | exit 1 | TCP 地址的预绑定和 IPC 转移已可用。该文件还要求以 path 预留命名管道，Windows 的 BoundSocket 目前对此返回 ENOTSUP。 |
| [`parallel/test-npm-install.js:42`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-npm-install.js#L42) | exit 1 | npm 安装集成依赖 Node 发行包和相关工具链，安装目录未产生期望的 node_modules 内容。 |
| [`parallel/test-process-dlopen-error-message-crash.js:19`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-process-dlopen-error-message-crash.js#L19) | exit 1 | 缺少 Node 原生 addon 动态加载 ABI，dlopen 调用没有生成预期 ERR_DLOPEN_FAILED。 |
| [`parallel/test-repl-custom-eval-previews.js:67`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-custom-eval-previews.js#L67) | TAP failure | 自定义 eval 预览依赖无副作用表达式求值，当前未生成预览文本。 |
| [`parallel/test-repl-preview-newlines.js:18`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-preview-newlines.js#L18) | exit 1 | QuickJS REPL 缺少 V8 调试求值所需的预览语义，输入行缺失预览或严格模式诊断。 |
| [`parallel/test-repl-preview.js:254`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-preview.js#L254) | exit 1 | QuickJS REPL 缺少 V8 调试求值所需的预览语义，输入行缺失预览或严格模式诊断。 |
| [`parallel/test-repl-strict-mode-previews.js:46`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-strict-mode-previews.js#L46) | exit 1 | QuickJS REPL 缺少 V8 调试求值所需的预览语义，输入行缺失预览或严格模式诊断。 |
| [`parallel/test-runner-coverage-default-exclusion.mjs:60`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-coverage-default-exclusion.mjs#L60) | TAP failure | QuickJS 没有 V8 块覆盖率采集器，无法产生覆盖文件、事件、报告或阈值统计。 |
| [`parallel/test-runner-coverage-isolation-none-api.mjs:43`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-coverage-isolation-none-api.mjs#L43) | TAP failure | QuickJS 没有 V8 块覆盖率采集器，无法产生覆盖文件、事件、报告或阈值统计。 |
| [`parallel/test-runner-coverage-thresholds.js:72`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-coverage-thresholds.js#L72) | TAP failure | QuickJS 没有 V8 块覆盖率采集器，无法产生覆盖文件、事件、报告或阈值统计。 |
| [`parallel/test-runner-coverage.js:90`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-coverage.js#L90) | TAP failure | QuickJS 没有 V8 块覆盖率采集器，无法产生覆盖文件、事件、报告或阈值统计。 |
| [`parallel/test-runner-run-coverage.mjs:182`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-run-coverage.mjs#L182) | TAP failure | QuickJS 没有 V8 块覆盖率采集器，无法产生覆盖文件、事件、报告或阈值统计。 |
| [`parallel/test-shadow-realm-custom-loaders.js:22`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-shadow-realm-custom-loaders.js#L22) | exit 1 | 自定义加载器依赖 ShadowRealm 能力，当前 QuickJS 环境无法执行该模块。 |
| [`parallel/test-source-map-enable.js:32`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-source-map-enable.js#L32) | exit 1 | QuickJS 没有 V8 块覆盖率采集器，无法产生覆盖文件、事件、报告或阈值统计。 |
| [`parallel/test-tls-certificate-compression.js:11`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-certificate-compression.js#L11) | exit 1 | 所链接 OpenSSL 的证书压缩算法发现能力未提供，API 显式报告不可用。 |
| [`parallel/test-tls-tlswrap-segfault.js:36`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-tlswrap-segfault.js#L36) | exit 1 | 测试要求套接字底层数值 fd，Winsock 句柄没有对应的 Unix 描述符接口。 |
| [`parallel/test-v8-collect-gc-profile-exit-before-stop.js:7`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-v8-collect-gc-profile-exit-before-stop.js#L7) | exit 1 | QuickJS 无 V8 GCProfiler 事件采集后端，构造时显式报告不支持。 |
| [`parallel/test-v8-collect-gc-profile-using.js:8`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-v8-collect-gc-profile-using.js#L8) | exit 1 | QuickJS 无 V8 GCProfiler 事件采集后端，构造时显式报告不支持。 |
| [`parallel/test-v8-coverage.js:29`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-v8-coverage.js#L29) | exit 1 | QuickJS 没有 V8 块覆盖率采集器，无法产生覆盖文件、事件、报告或阈值统计。 |
| [`parallel/test-v8-stop-coverage.js:16`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-v8-stop-coverage.js#L16) | exit 1 | QuickJS 没有 V8 块覆盖率采集器，无法产生覆盖文件、事件、报告或阈值统计。 |
| [`parallel/test-v8-take-coverage.js:16`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-v8-take-coverage.js#L16) | exit 1 | QuickJS 没有 V8 块覆盖率采集器，无法产生覆盖文件、事件、报告或阈值统计。 |
| [`parallel/test-worker-cleanup-handles.js:13`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-worker-cleanup-handles.js#L13) | exit 1 | 测试要求套接字底层数值 fd，Winsock 句柄没有对应的 Unix 描述符接口。 |
| [`parallel/test-worker-heap-statistics.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-worker-heap-statistics.js) | exit 1 | 跨线程 Inspector 检查未实现，无法获取 worker 堆报告或调试器视图中的名称。 |
| [`parallel/test-worker-name.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-worker-name.js) | exit 1 | 跨线程 Inspector 检查未实现，无法获取 worker 堆报告或调试器视图中的名称。 |
| [`sequential/test-cpu-prof-worker-argv.js:22`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-cpu-prof-worker-argv.js#L22) | exit 1 | worker 的 execArgv 不支持 V8 CPU profiler |
| [`sequential/test-debug-prompt.js:37`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debug-prompt.js#L37) | exit 1 | inspect 调试 CLI 和 V8 调试协议未实现，子进程无法进入交互调试会话 |
| [`sequential/test-debugger-custom-port.js:26`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debugger-custom-port.js#L26) | exit 1 | inspect 调试 CLI 和 V8 调试协议未实现，子进程无法进入交互调试会话 |
| [`sequential/test-debugger-invalid-args.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debugger-invalid-args.js#L14) | exit 1 | inspect 调试 CLI 和 V8 调试协议未实现，子进程无法进入交互调试会话 |
| [`sequential/test-debugger-launch.mjs:36`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debugger-launch.mjs#L36) | exit 1 | inspect 调试 CLI 和 V8 调试协议未实现，子进程无法进入交互调试会话 |
| [`sequential/test-debugger-pid.js:23`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debugger-pid.js#L23) | exit 1 | inspect 调试 CLI 和 V8 调试协议未实现，子进程无法进入交互调试会话 |
| [`sequential/test-debugger-quit-after-exit.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debugger-quit-after-exit.js) | exit 1 | inspect 调试 CLI 和 V8 调试协议未实现，子进程无法进入交互调试会话 |
| [`wasi/test-wasi-pthread.js:7`](https://github.com/nodejs/node/blob/v24.24.0/test/wasi/test-wasi-pthread.js#L7) | exit 1 | WASI 线程 worker 未支持指定的 preview1 execArgv |

### 宿主依赖（14）

| 上游用例 | 结果 | 归因与复现条件 |
| --- | --- | --- |
| [`parallel/test-child-process-double-pipe.js:121`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-double-pipe.js#L121) | exit 1 | 默认 PATH 缺少所需的 grep 和 sed。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-child-process-execfile-maxbuf.js:8`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-execfile-maxbuf.js#L8) | exit 1 | 默认 PATH 无独立 echo 可执行文件。execFile 直接启动程序，shell 内建 echo 不可用，回调在输出超过限制前已得到启动错误。Node 24.24.0 在相同环境也未得到 RangeError。 |
| [`parallel/test-child-process-spawn-event.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-spawn-event.js#L14) | exit 1 | 默认 PATH 缺少所需的 echo。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-child-process-spawnsync-input.js:79`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-spawnsync-input.js#L79) | exit 1 | 默认 PATH 缺少所需的 cat。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-child-process-spawnsync.js:34`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-spawnsync.js#L34) | exit 1 | 默认 PATH 缺少所需的 sleep。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-child-process-stdin.js:37`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-stdin.js#L37) | exit 1 | 默认 PATH 缺少所需的 cat。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-child-process-stdio-inherit.js:55`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-stdio-inherit.js#L55) | exit 1 | 默认 PATH 缺少所需的 cat。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-child-process-stdio-merge-stdouts-into-cat.js:10`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-stdio-merge-stdouts-into-cat.js#L10) | exit 1 | PATH 缺少 cat.exe，未创建目标管道。只加入 Git 的 usr/bin 后两个子进程和父进程共享同一输入流，原用例通过。 |
| [`parallel/test-dgram-udp6-link-local-address.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dgram-udp6-link-local-address.js) | timeout | 测试使用首个链路本地 IPv6 接口。接口 62 上同机 Node 24.24.0 与 nanojs 均无法回送数据包，其他五个接口在双运行时对照中均能完成传输。 |
| [`parallel/test-http-chunk-problem.js:89`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-chunk-problem.js#L89) | exit 1 | 默认 PATH 缺少所需的 cat。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-module-readonly.js:27`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-module-readonly.js#L27) | exit 1 | 测试依赖 icacls 和 %USERNAME%。隔离环境未传入 USERNAME，配置只读 ACL 的命令失败，未进入 require。 |
| [`parallel/test-net-autoselectfamily.js:84`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-autoselectfamily.js#L84) | exit 1 | 模拟 DNS 包含公网地址，宿主在第二个候选地址就建立了连接，未进入后续四个地址。相同 PATH 和网络下 Node 24.24.0 也只尝试前两项。 |
| [`parallel/test-pipe-head.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-pipe-head.js) | exit 1 | 默认 PATH 缺少所需的 head。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-process-kill-null.js:29`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-process-kill-null.js#L29) | exit 1 | 默认 PATH 缺少所需的 cat。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |

### 预期差异待核验（15）

| 上游用例 | 结果 | 归因与复现条件 |
| --- | --- | --- |
| [`parallel/test-assert-deep.js:1179`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-assert-deep.js#L1179) | TAP failure | Proxy 的 ownKeys 遗漏 length 时两端均抛 TypeError，QuickJS 不带键名。单一 TAP 子项 28 失败，当前规则拒绝 TAP 失败。 |
| [`parallel/test-cli-eval.js:273`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cli-eval.js#L273) | exit 1 | 第 273 行要求 V8 的 Unexpected end of input。QuickJS 对同一非法表达式给出不同诊断。该文件还含其他 CLI 行为，未纳入 overlay。 |
| [`parallel/test-node-output-console.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-node-output-console.mjs) | TAP failure | Node 输出快照包含 Node.js 版本页脚、V8 诊断及调用栈格式。文件包含多个 TAP 子项，未以单一差异整文件豁免。 |
| [`parallel/test-node-output-errors.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-node-output-errors.mjs) | TAP failure | Node 输出快照包含 Node.js 版本页脚、V8 诊断及调用栈格式。文件包含多个 TAP 子项，未以单一差异整文件豁免。 |
| [`parallel/test-node-output-sourcemaps.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-node-output-sourcemaps.mjs) | TAP failure | Node 输出快照包含 Node.js 版本页脚、V8 诊断及调用栈格式。文件包含多个 TAP 子项，未以单一差异整文件豁免。 |
| [`parallel/test-node-output-vm.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-node-output-vm.mjs) | TAP failure | Node 输出快照包含 Node.js 版本页脚、V8 诊断及调用栈格式。文件包含多个 TAP 子项，未以单一差异整文件豁免。 |
| [`parallel/test-repl-unsafe-array-iteration.js:42`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-unsafe-array-iteration.js#L42) | exit 1 | QuickJS 在迭代器不可用时只报告 value is not iterable。此文件还出现过异步拒绝，可变输出继续计为失败。 |
| [`parallel/test-runner-mocking.js:587`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-mocking.js#L587) | TAP failure | 构造器 mock 对缺失的私有字段抛 TypeError，QuickJS 文案不同。TAP 文件保持失败。 |
| [`parallel/test-trace-env.js:17`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-trace-env.js#L17) | exit 1 | 上游环境变量跟踪断言要求 Node 的 ICU 初始化读取 NODE_ICU_DATA。Windows 使用内嵌 ICU4X。 |
| [`parallel/test-vm-measure-memory-multi-context.js:26`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-vm-measure-memory-multi-context.js#L26) | exit 1 | 内存报告按实际 QuickJS realm 计数为 10，上游按 Windows 的 V8 上下文约定要求 11。 |
| [`parallel/test-vm-syntax-error-stderr.js:24`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-vm-syntax-error-stderr.js#L24) | exit 1 | VM 非法前缀操作的语法诊断未使用 V8 的 Invalid left-hand side 文案。 |
| [`parallel/test-worker-eval-typescript.js:49`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-worker-eval-typescript.js#L49) | TAP failure | worker TypeScript 求值的语法错误与 V8 的 Missing initializer 诊断不同，TAP 文件保持失败。 |
| [`parallel/test-worker-message-port-transfer-fake-js-transferable.js:35`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-worker-message-port-transfer-fake-js-transferable.js#L35) | exit 1 | 伪造 transferable 的拒绝原因依赖 Node 内部模块体系，nanojs 不提供该私有模块。 |
| [`sequential/test-fs-watch.js:145`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-fs-watch.js#L145) | exit 1 | 白盒用例替换未公开的 _handle 并要求 FSEvent 内部断言。nanojs 将句柄和访问检查保存在私有字段，访问 _handle.close 时对象不存在。 |
| [`sequential/test-watch-mode-restart-esm-loading-error.mjs:135`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-watch-mode-restart-esm-loading-error.mjs#L135) | exit 1 | watch 已在 ESM 加载错误后重启。第三次输出中的 QuickJS 语法诊断与上游规定的 V8 文案不匹配。多步断言仍按失败报告。 |

## 测试状态变化

| 文件 | 基线 | 本轮 |
| --- | --- | --- |
| [`parallel/test-child-process-detached.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-detached.js) | failed | passed |
| [`parallel/test-child-process-exec-maxbuf.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-exec-maxbuf.js) | failed | passed |
| [`parallel/test-child-process-fork-closed-channel-segfault.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-fork-closed-channel-segfault.js) | failed | passed |
| [`parallel/test-child-process-fork-detached.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-fork-detached.js) | failed | passed |
| [`parallel/test-child-process-fork-getconnections.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-fork-getconnections.js) | failed | passed |
| [`parallel/test-child-process-fork-net-server.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-fork-net-server.js) | failed | passed |
| [`parallel/test-child-process-fork-net-socket.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-fork-net-socket.js) | failed | passed |
| [`parallel/test-child-process-fork-net.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-fork-net.js) | failed | passed |
| [`parallel/test-child-process-kill.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-kill.js) | failed | passed |
| [`parallel/test-child-process-send-keep-open.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-send-keep-open.js) | failed | passed |
| [`parallel/test-cluster-basic.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-basic.js) | failed | passed |
| [`parallel/test-cluster-bind-twice.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-bind-twice.js) | failed | passed |
| [`parallel/test-cluster-disconnect-unshared-tcp.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-disconnect-unshared-tcp.js) | failed | passed |
| [`parallel/test-cluster-disconnect.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-disconnect.js) | failed | passed |
| [`parallel/test-cluster-listening-port.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-listening-port.js) | failed | passed |
| [`parallel/test-cluster-message.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-message.js) | failed | passed |
| [`parallel/test-cluster-net-listen-backlog.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-net-listen-backlog.js) | failed | passed |
| [`parallel/test-cluster-net-listen-ipv6only-false.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-net-listen-ipv6only-false.js) | skipped | failed |
| [`parallel/test-cluster-net-listen.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-net-listen.js) | failed | passed |
| [`parallel/test-cluster-net-send.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-net-send.js) | failed | passed |
| [`parallel/test-cluster-primary-kill.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-primary-kill.js) | failed | passed |
| [`parallel/test-cluster-process-disconnect.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-process-disconnect.js) | failed | passed |
| [`parallel/test-cluster-rr-handle-keep-loop-alive.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-rr-handle-keep-loop-alive.js) | failed | passed |
| [`parallel/test-cluster-send-deadlock.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-send-deadlock.js) | failed | passed |
| [`parallel/test-cluster-send-handle-twice.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-send-handle-twice.js) | failed | passed |
| [`parallel/test-cluster-send-socket-to-worker-http-server.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-send-socket-to-worker-http-server.js) | failed | passed |
| [`parallel/test-cluster-server-restart-none.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-server-restart-none.js) | failed | passed |
| [`parallel/test-cluster-server-restart-rr.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-server-restart-rr.js) | failed | passed |
| [`parallel/test-cluster-shared-handle-bind-error.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-shared-handle-bind-error.js) | failed | passed |
| [`parallel/test-cluster-shared-leak.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-shared-leak.js) | failed | passed |
| [`parallel/test-cluster-worker-disconnect.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-worker-disconnect.js) | failed | passed |
| [`parallel/test-cluster-worker-exit.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-worker-exit.js) | failed | passed |
| [`parallel/test-cluster-worker-kill-signal.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-worker-kill-signal.js) | failed | passed |
| [`parallel/test-cluster-worker-kill.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-worker-kill.js) | failed | passed |
| [`parallel/test-dgram-bind-default-address.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dgram-bind-default-address.js) | skipped | passed |
| [`parallel/test-dgram-ipv6only.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dgram-ipv6only.js) | skipped | passed |
| [`parallel/test-dgram-udp6-link-local-address.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dgram-udp6-link-local-address.js) | skipped | failed |
| [`parallel/test-dgram-udp6-send-default-host.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dgram-udp6-send-default-host.js) | skipped | passed |
| [`parallel/test-dns-perf_hooks.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dns-perf_hooks.js) | failed | passed |
| [`parallel/test-dns-setserver-when-querying.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dns-setserver-when-querying.js) | failed | passed |
| [`parallel/test-http-client-with-create-connection.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-client-with-create-connection.js) | failed | passed |
| [`parallel/test-http-conn-reset.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-conn-reset.js) | failed | passed |
| [`parallel/test-http2-close-destroy-queued-body.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http2-close-destroy-queued-body.js) | failed | passed |
| [`parallel/test-http2-close-while-writing.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http2-close-while-writing.js) | failed | passed |
| [`parallel/test-http2-connect.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http2-connect.js) | failed | passed |
| [`parallel/test-https-connect-address-family.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-https-connect-address-family.js) | skipped | passed |
| [`parallel/test-net-autoselectfamily-commandline-option.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-autoselectfamily-commandline-option.js) | failed | passed |
| [`parallel/test-net-autoselectfamily-default.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-autoselectfamily-default.js) | failed | passed |
| [`parallel/test-net-connect-options-ipv6.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-connect-options-ipv6.js) | skipped | passed |
| [`parallel/test-net-listen-handle-in-cluster-1.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-listen-handle-in-cluster-1.js) | failed | passed |
| [`parallel/test-net-listen-twice.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-listen-twice.js) | failed | passed |
| [`parallel/test-net-socket-has-pending-read-pipe.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-socket-has-pending-read-pipe.js) | failed | passed |
| [`parallel/test-permission-fs-write-report.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-permission-fs-write-report.js) | failed | passed |
| [`parallel/test-runner-force-exit-failure.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-force-exit-failure.js) | failed | passed |
| [`parallel/test-runner-global-setup-watch-mode.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-global-setup-watch-mode.mjs) | failed | passed |
| [`parallel/test-runner-watch-mode-complex.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-watch-mode-complex.mjs) | failed | passed |
| [`parallel/test-stdin-script-child.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-stdin-script-child.js) | failed | passed |
| [`parallel/test-tls-client-allow-partial-trust-chain.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-client-allow-partial-trust-chain.js) | failed | passed |
| [`parallel/test-tls-connect-address-family.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-connect-address-family.js) | skipped | passed |
| [`parallel/test-tls-session-reuse-different-servername.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-session-reuse-different-servername.js) | failed | passed |
| [`parallel/test-tls-session-unauthorized-resume.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-session-unauthorized-resume.js) | failed | passed |
| [`sequential/test-child-process-execsync.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-child-process-execsync.js) | failed | passed |
| [`sequential/test-child-process-pass-fd.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-child-process-pass-fd.js) | failed | passed |
| [`sequential/test-cluster-net-listen-ipv6only-none.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-cluster-net-listen-ipv6only-none.js) | skipped | passed |
| [`sequential/test-cluster-net-listen-ipv6only-rr.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-cluster-net-listen-ipv6only-rr.js) | skipped | passed |
| [`sequential/test-cluster-send-handle-large-payload.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-cluster-send-handle-large-payload.js) | failed | passed |
| [`sequential/test-http2-max-session-memory.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-http2-max-session-memory.js) | failed | passed |
| [`sequential/test-net-connect-local-error.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-net-connect-local-error.js) | skipped | passed |
| [`sequential/test-net-listen-ipv6only.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-net-listen-ipv6only.js) | skipped | passed |
| [`sequential/test-net-listen-shared-ports.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-net-listen-shared-ports.js) | failed | passed |
| [`sequential/test-net-reconnect-error.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-net-reconnect-error.js) | failed | passed |
| [`sequential/test-net-server-address.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-net-server-address.js) | skipped | passed |
| [`sequential/test-net-server-listen-ipv6-link-local.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-net-server-listen-ipv6-link-local.js) | skipped | passed |
| [`sequential/test-watch-mode-watch-flags.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-watch-mode-watch-flags.mjs) | failed | passed |
| [`sequential/test-watch-mode-worker.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-watch-mode-worker.mjs) | failed | passed |

## Windows Cargo 验证

默认功能，分别设定 NANOJS_BYTECODE 为 0 和 1。

`cargo test --locked --offline -p nanojs -j 1 --no-fail-fast -- --test-threads=1`

| 模式 | 通过 | 失败 | 忽略 | Windows 专项通过 |
| --- | ---: | ---: | ---: | ---: |
| source | 325 | 19 | 5 | 35 |
| bytecode | 325 | 19 | 5 | 35 |

| 用例 | source | bytecode | 阻断点 |
| --- | --- | --- | --- |
| `fetch::fetch_streaming_body_abort_and_clone` | 失败 | 失败 | 取消响应体时先报告 Content-Length 未达到，未按预期传播取消原因。 |
| `fetch_abort_closes_pending_body_and_pre_header_sockets` | 失败 | 失败 | 响应头到达前连接中止。独立复跑 4 次有 3 次通过。Windows accept 继承非阻塞模式，测试服务将请求未到达时的 WouldBlock 当成超时，存在关闭竞争。 |
| `filesystem::node_fixture_fs_extra` | 失败 | 失败 | 创建 mode 0 文件，Windows 只读属性对应 0444，测试期望 POSIX 模式。 |
| `fixtures::child_exec_output_and_errors` | 失败 | 失败 | ENOBUFS 的 Windows 数值为 -4060，测试要求 Linux 的 -105。 |
| `fixtures::node_fixture_child_process` | 失败 | 失败 | 固定的 /bin/sh 在 Windows 返回 ENOENT。 |
| `fixtures::node_fixture_child_process_extra` | 失败 | 失败 | spawnSync 的 Unix 命令没有产生期望退出码 3。 |
| `fixtures::node_fixture_constants` | 失败 | 失败 | EAGAIN 与 EWOULDBLOCK 的 Win32 和 Winsock 数值不同，测试假定两者相同。 |
| `fixtures::node_fixture_data_extra` | 失败 | 失败 | 测试要求默认 path 等同于 path.posix。 |
| `fixtures::node_fixture_js_extra` | 失败 | 失败 | testUtil 使用 Unix errno -2 和 -13 查询系统错误名。 |
| `fixtures::node_fixture_net_extra` | 失败 | 失败 | 测试向 /tmp 路径绑定 Unix socket，Windows 命名管道拒绝该路径。 |
| `fixtures::node_fixture_platform_extra` | 失败 | 失败 | mkdtempSync 的 Windows 权限位与断言的 0700 有差异。 |
| `fixtures::node_fixture_stream_compat` | 失败 | 失败 | Windows 默认 highWaterMark 为 16384，测试期望 65536。 |
| `fixtures::node_fixture_url` | 失败 | 失败 | file URL 尾部分隔符按 POSIX 校验。 |
| `fixtures::node_fixture_util` | 失败 | 失败 | getSystemErrorMessage 的固定错误号按 Unix 映射校验。 |
| `fixtures::node_fixture_worker_threads` | 失败 | 失败 | worker 刷新文件描述符时 fsync 返回 EACCES。 |
| `fixtures::unicode_assertion_columns_and_proxy_rendering` | 失败 | 失败 | 断言消息缺少预期的 Unicode 源码表达式。 |
| `node_platform_extra_fixture` | 失败 | 失败 | 共享平台夹具要求 mkdtempSync 的 POSIX 权限 0700。 |
| `test_runner::late_errors_keep_their_test_and_hook_locations` | 失败 | 失败 | 异步错误报告中的钩子位置和测试文件路径未通过校验。 |
| `test_runner::module_mocks_share_cached_values_and_restore_real_modules` | 失败 | 失败 | 模块 mock 从仓库目录查找相对依赖 dep.cjs，未使用测试脚本目录。 |
