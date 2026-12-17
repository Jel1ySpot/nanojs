# Windows 上的 Node.js v24.24.0 测试审计

后续验证见 [Windows 子进程、Winsock 与 IPC 复测](node-suite-windows-followup.md)。以下保留原基线。

运行时版本 `66dd994b8697cc4d7ee89eefe4f3872c5028e52e`，Windows x64 MSVC，默认功能 release，静态 OpenSSL。二进制 SHA-256 为 `b37ee65e8fd1765172fffc6ffe2add572b6bcaa23cfd943493c59477ce41e6f7`。

逐文件执行 4,910 项，通过 3318，失败 286，结构性排除 863，上游跳过 424，命中 overlay 19。通过率 92.1% 的分母仅含通过和失败。

## 结论和实现边界

与基线相比，270 个失败文件恢复通过，7 个通过文件转为失败，另有 3 个原先静态排除的文件进入失败清单。基线中的 567 项失败没有转入静态排除。两次使用同一批上游文件，比对见下方迁移表。

286 项失败中有 166 项缺少平台或工具能力，95 项保留为未解缺陷，14 项包含预期差异但证据不满足整文件豁免条件，11 项受宿主依赖阻断。实测有 245 项退出码 1，32 项由 TAP 明确报错，9 项超时，没有 Windows 异常退出码。超时和竞态的底层根因仍需追踪。

- 文件监听使用 notify。符号链接与目录联接使用标准库及 junction。Windows 本地管道使用 mio，子进程重定向使用标准库管道与 blocking。Win32 进程、卷和错误码操作复用 windows-sys。
- Windows fork 已验证 JSON、高级序列化和立即发送后退出。IPC 传送打开的 socket、cluster 共享监听和额外描述符仍受限。argv0、部分 child.kill 竞态与 --run 参数转义尚未解决。
- WASI 有 24 项通过、1 项跳过、1 项失败。命令退出时释放预打开目录，未再观察到共享冲突。剩余失败为 pthread worker 的启动选项。
- 深层回调仍可能达到 QuickJS 安全栈界限。保留实际运行时品牌和引擎能力。未修改 QuickJS 以迎合错误文案、列号或堆统计。网络接口枚举、Winsock 关闭时序、动态 TZ 和部分权限错误中的路径表示仍需处理。

## 复核方法

在仓库根目录用 PowerShell 执行。全量运行写入 `target/node-suite/windows/`。单项命令按文件名筛选，保留现有全量报告。

```powershell
cargo build --release --locked -p nanojs
python tests/node-suite/run.py
python tests/node-suite/report.py
python tests/node-suite/run.py test-child-process-spawn-argv0.js
```

每个用例在独立工作目录和 Windows Job Object 里运行。每个进程默认限制 1 GiB 提交量，超时 30 秒。上游脚本由运行器先核对归档摘要再解压。测试使用本机 PATH，未全局加入 Git 的 Unix 工具目录。

原始记录见 `results.json`，失败日志见 `failures.json`，规则命中与失配见 `overlay-report.json`。同次审计的 `attribution.json` 按文件名和输出摘要对应每个失败。后续重跑如日志变化应重新审查归因。

## 与本地治理前基线的对照

行表示治理前状态，列表示本次状态。基线与本次均使用相同的上游文件。排除规则、平台能力和调度时序都有变化，状态迁移只表示本机两次观测的差异。

| 基线 → 本次 | passed | failed | ignored | skipped | overlay |
| --- | ---: | ---: | ---: | ---: | ---: |
| passed | 3048 | 7 | 0 | 0 | 0 |
| failed | 270 | 276 | 0 | 2 | 19 |
| ignored | 0 | 3 | 863 | 0 | 0 |
| skipped | 0 | 0 | 0 | 422 | 0 |

### 从通过变为失败的文件

前次通过的文件也在失败清单中逐条归因。单次状态迁移不足以判断是否发生确定性回归。

- [`parallel/test-dns-perf_hooks.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dns-perf_hooks.js) — localhost 的 lookup、lookupService 和 resolveAny 并发运行时未在 30 秒内退出。进程没有输出，尚未触发退出时的 DNS 条目计数断言。单独复跑通过，保留本轮失败。
- [`parallel/test-dns-setserver-when-querying.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dns-setserver-when-querying.js) — 发起 localhost 解析并切换默认 DNS 服务器后未在 30 秒内退出。没有断言输出，待区分解析器完成通知和查询超时。单独复跑通过，保留本轮失败。
- [`parallel/test-http2-connect.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http2-connect.js) — HTTP/2 CONNECT 的流或会话尚未正常收尾时收到 ECONNRESET。
- [`parallel/test-permission-fs-write-report.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-permission-fs-write-report.js) — process.report 的权限错误 resource 被转换为绝对命名空间，丢失调用方传入的相对文件名。
- [`parallel/test-runner-global-setup-watch-mode.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-global-setup-watch-mode.mjs) — Windows 已有 fs.watch，但测试运行器的持续重启和全局钩子生命周期仍缺少 Windows 支持。
- [`parallel/test-stdin-script-child.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-stdin-script-child.js) — stdin 脚本与子进程之间的输入结束或退出清理没有在 30 秒内完成。
- [`parallel/test-tls-client-allow-partial-trust-chain.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-client-allow-partial-trust-chain.js) — 未启用部分信任链的拒绝路径触发 TLSSocket 未处理的 read ECONNABORTED，第二个测试在 Promise 未完成时退出。

## 预期行为核验

只允许退出码 1，要求所有诊断片段存在且完整规范化输出的 SHA-256 匹配。见 [判定规则](../tests/node-suite/overlay.json)。同一错误输出测试的两处并发断言分别校验完整摘要。

| 上游文件 | 类别 | 结果 | 技术依据 |
| --- | --- | --- | --- |
| [`parallel/test-buffer-constants.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-buffer-constants.js) | engine-difference | overlay | QuickJS uses lowercase invalid in the RangeError for a string exceeding the engine limit. |
| [`parallel/test-cli-node-cli-manpage-options.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cli-node-cli-manpage-options.mjs) | upstream-assumption | overlay | The vendored manpage contains LF separators. The upstream search uses Windows CRLF around the dash entry. |
| [`parallel/test-error-reporting.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-error-reporting.js) | upstream-assumption | overlay | The thrown object is printed with the nanojs exception footer. Either concurrent assertion at line 81 or 86 can finish first with the same object and footer. |
| [`parallel/test-force-repl.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-force-repl.js) | upstream-assumption | overlay | The REPL identifies the actual executable and its version. |
| [`parallel/test-fs-promises.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-promises.js) | engine-difference | overlay | The ENOENT access error and message agree. QuickJS names the asynchronous assertion frame Function.rejects where the test expects ok.rejects. |
| [`parallel/test-intl.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-intl.js) | engine-difference | overlay | ICU4X data separates the time and day period with U+202F. The expected literal uses U+0020. |
| [`parallel/test-module-version.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-module-version.js) | honest-metadata | overlay | nanojs has no Node native addon ABI. Line 6 checks ownership of node_module_version. |
| [`parallel/test-process-exit-code-validation.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-process-exit-code-validation.js) | engine-difference | overlay | QuickJS rejects deleting the nonconfigurable exitCode with a generic TypeError. |
| [`parallel/test-process-release.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-process-release.js) | honest-metadata | overlay | The runtime publishes its own release name. |
| [`parallel/test-process-versions.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-process-versions.js) | honest-metadata | overlay | The dependency list describes this build. Node-specific libraries and the addon ABI are absent. |
| [`parallel/test-runner-no-isolation-load-error.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-no-isolation-load-error.js) | engine-difference | overlay | QuickJS names the accessed key in the null property TypeError. |
| [`parallel/test-util-format.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-util-format.js) | engine-difference | overlay | After an object's prototype is removed, QuickJS does not retain the original constructor name for inspection. |
| [`parallel/test-vm-basic.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-vm-basic.js) | engine-difference | overlay | QuickJS exposes the VM error frames without a duplicate error heading. The exception message and source location agree. |
| [`parallel/test-vm-global-non-writable-properties.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-vm-global-non-writable-properties.js) | engine-difference | overlay | The VM global proxy rejects a read-only assignment with a proxy trap TypeError. |
| [`parallel/test-vm-global-property-interceptors.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-vm-global-property-interceptors.js) | engine-difference | overlay | QuickJS rejects redefinition of nonconfigurable f with a generic TypeError. |
| [`parallel/test-vm-global-setter.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-vm-global-setter.js) | engine-difference | overlay | The VM proxy rejects a nonwritable property update with a trap-specific TypeError. |
| [`parallel/test-vm-strict-assign.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-vm-strict-assign.js) | engine-difference | overlay | The VM global proxy rejects a read-only assignment with a proxy trap TypeError. |
| [`wasm-allocation/test-wasm-allocation-memory64.js`](https://github.com/nodejs/node/blob/v24.24.0/test/wasm-allocation/test-wasm-allocation-memory64.js) | platform-semantics | overlay | Windows Job Objects cap committed bytes. The memory64 test relies on RLIMIT_AS counting virtual guard reservations. |
| [`wasm-allocation/test-wasm-allocation.js`](https://github.com/nodejs/node/blob/v24.24.0/test/wasm-allocation/test-wasm-allocation.js) | platform-semantics | overlay | Windows Job Objects cap committed bytes. The memory32 test relies on RLIMIT_AS counting virtual guard reservations. |

## 失败归因

逐文件列出本轮最先能确认的阻断点。链接中的行号取自日志首个上游文件位置，可能指向断言或触发调用。超时、事件时序和未证实的竞态继续计入未解缺陷。需要进一步跟踪的行只描述观察到的失败边界。含有混合失败、缺少唯一诊断或不满足完整摘要的预期差异仍在失败数内。

### 未解缺陷（95）

| 上游文件 | 本次结果 | 阻断原因 |
| --- | --- | --- |
| [`parallel/test-assert-first-line.js:11`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-assert-first-line.js#L11) | TAP failure | 断言生成消息未恢复调用点的原表达式。JS 层只输出布尔比较，需检查 Windows 源位置与表达式获取。 |
| [`parallel/test-assert.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-assert.js) | TAP failure | 断言生成消息未恢复调用点的原表达式。JS 层只输出布尔比较，需检查 Windows 源位置与表达式获取。 |
| [`parallel/test-async-hooks-fatal-error.js:49`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-async-hooks-fatal-error.js#L49) | exit 1 | async_hooks 致命异常 stderr 用 LF 拼接，上游按 os.EOL 分割后首行包含两次 Error: null。 |
| [`parallel/test-async-hooks-recursive-stack-runInAsyncScope.js:9`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-async-hooks-recursive-stack-runInAsyncScope.js#L9) | exit 1 | 嵌套 1000 次 runInAsyncScope 经过多层 JS 回调，AsyncResource 构造时已超过 QuickJS 的安全栈界限。 |
| [`parallel/test-async-local-storage-deep-stack.js:12`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-async-local-storage-deep-stack.js#L12) | exit 1 | AsyncLocalStorage.run 的 1000 层递归包含多层 JS 帧，8 MiB 原生栈下仍在 AsyncContextFrame 触发 RangeError。 |
| [`parallel/test-buffer-constructor-node-modules-paths.js:20`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-buffer-constructor-node-modules-paths.js#L20) | exit 1 | Windows node_modules 路径下 Buffer 构造仍向 stderr 发出 DEP0005，依赖目录识别有误。 |
| [`parallel/test-child-process-detached.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-detached.js) | timeout | detached 子进程仍存活时父级在 30 秒内未收尾。需要追踪继承管道与子进程引用。 |
| [`parallel/test-child-process-exec-any-shells-windows.js:19`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-exec-any-shells-windows.js#L19) | exit 1 | 自选 shell 的含空格路径副本 bash_1.exe 在 spawn 阶段报 EIO，未执行到输出断言。 |
| [`parallel/test-child-process-exec-maxbuf.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-exec-maxbuf.js) | timeout | exec 超出 maxBuffer 后未完成进程终止与管道收尾，30 秒超时。同一用例在前一轮还记录到 child.kill 的 EPERM。单独复跑仍失败（timeout）。 |
| [`parallel/test-child-process-execfile-maxbuf.js:8`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-execfile-maxbuf.js#L8) | exit 1 | execFile 输出超过 maxBuffer 时回调未收到预期的 RangeError，缓冲区越界与进程终止的错误交付有差异。 |
| [`parallel/test-child-process-fork-detached.js:22`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-fork-detached.js#L22) | exit 1 | 中间父进程被终止后，退出回调无法用返回的 PID 终止 detached 孙进程，进程生命周期与访问权限需复核。 |
| [`parallel/test-child-process-kill.js:51`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-kill.js#L51) | exit 1 | Win32 不支持的终止信号路径同步抛 ENOSYS，child.kill 的返回值和 error 事件时序有差异。 |
| [`parallel/test-cli-permission-deny-fs.js:153`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cli-permission-deny-fs.js#L153) | exit 1 | 权限拒绝的 resource 在 Windows 下使用命名空间路径，stderr 中的路径与拒绝资源断言不一致。 |
| [`parallel/test-datetime-change-notify.js:36`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-datetime-change-notify.js#L36) | exit 1 | Windows 的 Date 或默认时区没有随 TZ 变化更新，东部时间或环境文件中的时区断言失败。 |
| [`parallel/test-dgram-send-cb-quelches-error.js:24`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dgram-send-cb-quelches-error.js#L24) | exit 1 | UDP send 失败时回调未获得预期错误对象，WinSock 发送结果与回调传播需核对。 |
| [`parallel/test-dgram-send-queue-info.js:21`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dgram-send-queue-info.js#L21) | exit 1 | UDP 发送队列字节数在预期已清空时仍为 10，完成通知和队列记账不同步。 |
| [`parallel/test-dns-perf_hooks.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dns-perf_hooks.js) | timeout | localhost 的 lookup、lookupService 和 resolveAny 并发运行时未在 30 秒内退出。进程没有输出，尚未触发退出时的 DNS 条目计数断言。单独复跑通过，保留本轮失败。 |
| [`parallel/test-dns-setserver-when-querying.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dns-setserver-when-querying.js) | timeout | 发起 localhost 解析并切换默认 DNS 服务器后未在 30 秒内退出。没有断言输出，待区分解析器完成通知和查询超时。单独复跑通过，保留本轮失败。 |
| [`parallel/test-dotenv-node-options.js:61`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-dotenv-node-options.js#L61) | TAP failure | Windows 的 Date 或默认时区没有随 TZ 变化更新，东部时间或环境文件中的时区断言失败。 |
| [`parallel/test-fastutf8stream-flush-sync.js:59`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fastutf8stream-flush-sync.js#L59) | exit 1 | 快速 UTF-8 流面对临时 EAGAIN 时在同步刷新或重试路径直接暴露异常。 |
| [`parallel/test-fastutf8stream-retry.js:37`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fastutf8stream-retry.js#L37) | exit 1 | 快速 UTF-8 流面对临时 EAGAIN 时在同步刷新或重试路径直接暴露异常。 |
| [`parallel/test-find-package-json.js:33`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-find-package-json.js#L33) | TAP failure | findPackageJSON 对 file URL 字符串的 Windows 解析结果与 import.meta.resolve 所指包目录不一致。 |
| [`parallel/test-fs-cp-async-verbatim-dir-symlinks-with-filter.mjs:45`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-cp-async-verbatim-dir-symlinks-with-filter.mjs#L45) | exit 1 | cp 在 verbatimSymlinks 加过滤器时没有保留目录链接类型，复制后跟随链接的 stat 返回 EACCES。 |
| [`parallel/test-fs-cp-sync-verbatim-dir-symlinks-with-filter.mjs:45`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-cp-sync-verbatim-dir-symlinks-with-filter.mjs#L45) | exit 1 | cp 在 verbatimSymlinks 加过滤器时没有保留目录链接类型，复制后跟随链接的 stat 返回 EACCES。 |
| [`parallel/test-fs-mkdir-recursive-eaccess.js:55`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-mkdir-recursive-eaccess.js#L55) | exit 1 | 递归创建目录遭拒时返回 EACCES，上游要求相应 mkdir 操作返回 EPERM。 |
| [`parallel/test-fs-mkdir.js:164`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-mkdir.js#L164) | exit 1 | 递归 mkdir 路径的中间组件为文件，实际返回 EEXIST，未区分祖先 ENOTDIR。 |
| [`parallel/test-fs-readfilesync-enoent.js:19`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-readfilesync-enoent.js#L19) | exit 1 | realpathSync 可返回常规 UNC，但共享根末尾缺少路径分隔符，结果与 path.resolve 的根路径不一致。单独复跑仍失败（exit 1）。 |
| [`parallel/test-fs-realpath-on-substed-drive.js:38`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-realpath-on-substed-drive.js#L38) | exit 1 | 规范化路径展开了 SUBST 虚拟盘符，返回目标卷路径。 |
| [`parallel/test-fs-rmdir-recursive-throws-on-file.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-rmdir-recursive-throws-on-file.js#L14) | exit 1 | 递归 rmdir 作用于文件时返回 ENOTDIR，Windows 删除路径预期 ENOENT。 |
| [`parallel/test-fs-rmSync-special-char-additional-error.js:61`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-rmSync-special-char-additional-error.js#L61) | exit 1 | icacls 已设置拒绝删除的 ACL。rmSync 后清理命令报告文件不存在，删除操作没有按预期保留文件。清理异常遮住了原始断言，尚需隔离父目录的删除权限。 |
| [`parallel/test-fs-stream-windows-handle.js:31`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-stream-windows-handle.js#L31) | exit 1 | 文件流 windowsHandle 分支报 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM，实际 Windows 平台应报 ERR_METHOD_NOT_IMPLEMENTED。 |
| [`parallel/test-http-agent-free-socket-pending-read.js:25`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-agent-free-socket-pending-read.js#L25) | exit 1 | HTTP Agent 复用空闲连接时，探测待接收数据的条件在截止前未成立，需核对 WinSock 可读状态。单独复跑仍失败（exit 1）。 |
| [`parallel/test-http-agent-reuse-drained-socket-only.js:73`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-agent-reuse-drained-socket-only.js#L73) | exit 1 | HTTP Agent 复用了写队列仍有数据的连接，writableLength 尚未归零。 |
| [`parallel/test-http-client-spurious-aborted.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-client-spurious-aborted.js) | exit 1 | HTTP 客户端对完整响应触发了意外的 aborted 或失败回调，需核对读端 EOF 与响应完成顺序。 |
| [`parallel/test-http-client-with-create-connection.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-client-with-create-connection.js) | exit 1 | 并发连接同一命名管道时全部实例占用，连接直接返回 EBUSY，缺少异步等待可用实例。 |
| [`parallel/test-http-conn-reset.js:46`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-conn-reset.js#L46) | exit 1 | HTTP 连接重置路径直接透出 WSAECONNABORTED，对端重置场景要求 ECONNRESET。 |
| [`parallel/test-http-outgoing-destroyed.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-outgoing-destroyed.js) | exit 1 | HTTP 连接收尾发生未处理的 socket hang up，读写销毁和消息结束顺序有差异。 |
| [`parallel/test-http-server-unconsume-consume.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-server-unconsume-consume.js) | exit 1 | HTTP 连接收尾发生未处理的 socket hang up，读写销毁和消息结束顺序有差异。 |
| [`parallel/test-http2-close-destroy-queued-body.js:27`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http2-close-destroy-queued-body.js#L27) | exit 1 | HTTP/2 关闭时队列仍有正文，流被置为 CANCEL 8，期望正常结束 0。 |
| [`parallel/test-http2-close-while-writing.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http2-close-while-writing.js) | exit 1 | HTTP/2 流关闭和未完成的写操作触发不应执行的回调，写入与关闭交付顺序错误。 |
| [`parallel/test-http2-compat-client-upload-reject.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http2-compat-client-upload-reject.js) | timeout | HTTP/2 兼容层拒绝上传后连接或请求未在 30 秒内收尾，需跟踪取消后的挂起读写。 |
| [`parallel/test-http2-connect.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http2-connect.js) | exit 1 | HTTP/2 CONNECT 的流或会话尚未正常收尾时收到 ECONNRESET。 |
| [`parallel/test-http2-max-settings.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http2-max-settings.js) | timeout | 超出 HTTP/2 SETTINGS 上限后测试仍存活到 30 秒，错误事件与会话关闭链未完成。 |
| [`parallel/test-http2-respond-file-error-dir.js:15`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http2-respond-file-error-dir.js#L15) | exit 1 | respondWithFile 对目录在 open 阶段报 EISDIR，缺少 HTTP/2 的目录错误转换。 |
| [`parallel/test-listen-fd-ebadf.js:45`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-listen-fd-ebadf.js#L45) | exit 1 | 监听无效 fd 时在 Windows 返回 ENOTSUP，未先验证描述符是否为 socket。 |
| [`parallel/test-module-loading-error.js:58`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-module-loading-error.js#L58) | exit 1 | 模块加载错误的 Windows 路径或诊断内容没有通过上游校验函数。 |
| [`parallel/test-net-autoselectfamily-commandline-option.js:41`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-autoselectfamily-commandline-option.js#L41) | exit 1 | 禁用地址族自动选择时连接尝试返回 ECONNREFUSED，预期对该候选地址返回 EADDRNOTAVAIL。 |
| [`parallel/test-net-autoselectfamily-default.js:76`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-autoselectfamily-default.js#L76) | exit 1 | 禁用地址族自动选择时连接尝试返回 ECONNREFUSED，预期对该候选地址返回 EADDRNOTAVAIL。 |
| [`parallel/test-net-autoselectfamily.js:84`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-autoselectfamily.js#L84) | exit 1 | 多地址连接尝试在首组之后提前终止，autoSelectFamilyAttemptedAddresses 缺少剩余候选。 |
| [`parallel/test-net-better-error-messages-path.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-better-error-messages-path.js) | exit 1 | 普通文件路径被管道前缀检查直接拒绝为 EACCES，未区分目标不存在、非 socket 和连接拒绝。 |
| [`parallel/test-net-connect-options-path.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-connect-options-path.js) | exit 1 | 并发连接同一命名管道时全部实例占用，连接直接返回 EBUSY，缺少异步等待可用实例。 |
| [`parallel/test-net-listen-fd0.js:32`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-listen-fd0.js#L32) | exit 1 | 监听无效 fd 时在 Windows 返回 ENOTSUP，未先验证描述符是否为 socket。 |
| [`parallel/test-net-pingpong.js:119`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-pingpong.js#L119) | exit 1 | ping-pong 关闭前收到 1000 次回应，预期还需末次回应。需核对管道写端关闭与待收数据。 |
| [`parallel/test-net-pipe-connect-errors.js:65`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-pipe-connect-errors.js#L65) | exit 1 | 普通文件路径被管道前缀检查直接拒绝为 EACCES，未区分目标不存在、非 socket 和连接拒绝。 |
| [`parallel/test-net-socket-has-pending-read-pipe.js:36`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-socket-has-pending-read-pipe.js#L36) | exit 1 | Windows 管道读就绪查询没有计入 mio 已缓冲的数据，hasPendingRead 返回 false。 |
| [`parallel/test-node-run.js:175`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-node-run.js#L175) | TAP failure | --run 已能发现并启动脚本，Windows cmd 对额外位置参数的引号或空字符串转义丢失。 |
| [`parallel/test-openssl-ca-options.js:17`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-openssl-ca-options.js#L17) | exit 1 | CLI 互斥 CA 参数错误信息以 LF 结束，Windows 用例按 CRLF 比较。 |
| [`parallel/test-os.js:164`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-os.js#L164) | exit 1 | 优先级读写已经通过，networkInterfaces 在 Windows 未枚举回环接口，测试对缺失的接口数组调用 filter。 |
| [`parallel/test-permission-fs-read-entrypoint.js:37`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-permission-fs-read-entrypoint.js#L37) | exit 1 | 权限模型对空入口执行绝对化转换，启动阶段提前报错。 |
| [`parallel/test-permission-fs-read.js:96`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-permission-fs-read.js#L96) | exit 1 | 目录读取拒绝的 resource 加入了扩展路径前缀，上游此入口使用普通绝对目录名。 |
| [`parallel/test-permission-fs-write-report.js:33`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-permission-fs-write-report.js#L33) | exit 1 | process.report 的权限错误 resource 被转换为绝对命名空间，丢失调用方传入的相对文件名。 |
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
| [`parallel/test-runner-force-exit-failure.js:23`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-force-exit-failure.js#L23) | exit 1 | 强制退出的隔离测试没有把子测试的 Error: fails 传回报告器，父进程只收到文件级失败。需核查退出前 IPC 交付。 |
| [`parallel/test-runner-module-mocking.js:478`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-module-mocking.js#L478) | TAP failure | 模块 mock 对 Windows 盘符说明符的错误分类与期望不同，解析提前返回模块缺失。 |
| [`parallel/test-runner-reporters.js:114`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-reporters.js#L114) | TAP failure | 自定义 reporter 启动过程向 stderr 输出额外错误文本，报告事件流未满足断言。 |
| [`parallel/test-runner-test-rerun-failures.js:110`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-test-rerun-failures.js#L110) | TAP failure | 失败重跑状态文件保存的测试标识使用了不同的路径分隔符或相对路径。 |
| [`parallel/test-security-revert-unknown.js:11`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-security-revert-unknown.js#L11) | exit 1 | 未知 security-revert 参数的 CLI 诊断与上游 Windows 行尾格式不同。 |
| [`parallel/test-set-process-debug-port.js:17`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-set-process-debug-port.js#L17) | exit 1 | debugPort 赋值后仍保留字符串 0，缺少数字转换和范围校验。 |
| [`parallel/test-stdin-script-child.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-stdin-script-child.js) | timeout | stdin 脚本与子进程之间的输入结束或退出清理没有在 30 秒内完成。 |
| [`parallel/test-tls-cipher-list.js:22`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-cipher-list.js#L22) | exit 1 | TLS 默认 cipher 列表探测的子进程返回空文本，未产生期望的套件字符串。 |
| [`parallel/test-tls-client-allow-partial-trust-chain.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-client-allow-partial-trust-chain.js) | TAP failure | 未启用部分信任链的拒绝路径触发 TLSSocket 未处理的 read ECONNABORTED，第二个测试在 Promise 未完成时退出。 |
| [`parallel/test-tls-disable-renegotiation.js:30`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-disable-renegotiation.js#L30) | exit 1 | 禁止重协商后仍报告可以启动重协商，TLS 状态校验未在调用处生效。 |
| [`parallel/test-tls-session-reuse-different-servername.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-session-reuse-different-servername.js) | exit 1 | TLS 会话恢复或拒绝路径透出读取 ECONNABORTED，连接关闭与 TLS 会话处理的顺序不一致。 |
| [`parallel/test-tls-session-unauthorized-resume.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-session-unauthorized-resume.js) | exit 1 | TLS 会话恢复或拒绝路径透出读取 ECONNABORTED，连接关闭与 TLS 会话处理的顺序不一致。 |
| [`parallel/test-url-parse-invalid-input.js:40`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-url-parse-invalid-input.js#L40) | exit 1 | 旧版 url.parse 接受了非法方括号 IPv4 主机名，未抛出预期异常。 |
| [`parallel/test-webcrypto-cryptokey-hidden-slots.js:98`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-webcrypto-cryptokey-hidden-slots.js#L98) | exit 1 | WebCrypto 密钥算法元数据包含只读 hash 属性，用户修改时触发 TypeError，缺少隔离的可写视图。 |
| [`parallel/test-worker-track-unmanaged-fds.js:82`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-worker-track-unmanaged-fds.js#L82) | exit 1 | worker 关闭时非托管文件描述符的跟踪和警告回调没有按期交付。 |
| [`sequential/test-buffer-creation-regression.js:29`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-buffer-creation-regression.js#L29) | exit 1 | 大 ArrayBuffer 分配在 Windows 进程内存限制下触发 RangeError，需单独区分宿主提交额度与引擎分配上限。 |
| [`sequential/test-child-process-execsync.js:66`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-child-process-execsync.js#L66) | exit 1 | 同步命令超时后仍等待后代持有的管道，返回耗时超过原 sleep 时长。 |
| [`sequential/test-http-keep-alive-large-write.js:32`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-http-keep-alive-large-write.js#L32) | exit 1 | HTTP keep-alive 大量写入后未在期限内恢复可写 |
| [`sequential/test-http2-max-session-memory.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-http2-max-session-memory.js) | exit 1 | HTTP/2 会话内存上限场景触发非预期 ECONNABORTED。单独复跑仍失败（exit 1）。 |
| [`sequential/test-net-reconnect-error.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-net-reconnect-error.js) | timeout | 连接失败后复用 socket 的重连未结束。单独复跑仍失败（timeout）。 |
| [`sequential/test-watch-mode-watch-flags.mjs:46`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-watch-mode-watch-flags.mjs#L46) | TAP failure | watch 子进程清理阶段 child.kill 返回 EPERM |
| [`sequential/test-watch-mode-worker.mjs:83`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-watch-mode-worker.mjs#L83) | TAP failure | watch 子进程清理阶段 child.kill 返回 EPERM |
| [`sequential/test-without-async-context-frame.mjs:24`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-without-async-context-frame.mjs#L24) | exit 1 | 禁用 async context frame 后 AsyncLocalStorage 深递归触发栈上限 |

### 待实现能力（166）

| 上游文件 | 本次结果 | 阻断原因 |
| --- | --- | --- |
| [`parallel/test-child-process-fork-closed-channel-segfault.js:46`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-fork-closed-channel-segfault.js#L46) | exit 1 | Windows IPC 目前只传消息，跨进程复制 socket 或监听句柄返回 ENOTSUP。共享监听和连接分发依赖此能力。 |
| [`parallel/test-child-process-fork-getconnections.js:71`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-fork-getconnections.js#L71) | exit 1 | Windows IPC 目前只传消息，跨进程复制 socket 或监听句柄返回 ENOTSUP。共享监听和连接分发依赖此能力。 |
| [`parallel/test-child-process-fork-net-server.js:116`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-fork-net-server.js#L116) | exit 1 | Windows IPC 目前只传消息，跨进程复制 socket 或监听句柄返回 ENOTSUP。共享监听和连接分发依赖此能力。 |
| [`parallel/test-child-process-fork-net-socket.js:65`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-fork-net-socket.js#L65) | exit 1 | Windows IPC 目前只传消息，跨进程复制 socket 或监听句柄返回 ENOTSUP。共享监听和连接分发依赖此能力。 |
| [`parallel/test-child-process-fork-net.js:103`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-fork-net.js#L103) | exit 1 | Windows IPC 目前只传消息，跨进程复制 socket 或监听句柄返回 ENOTSUP。共享监听和连接分发依赖此能力。 |
| [`parallel/test-child-process-fork-stdio.js:29`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-fork-stdio.js#L29) | exit 1 | fork 只支持一个 IPC 通道，未实现 stdio 数组中附加的双向管道或句柄槽。 |
| [`parallel/test-child-process-send-boundsocket.js:43`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-send-boundsocket.js#L43) | exit 1 | Windows 尚无 net.BoundSocket 的预绑定和转移实现，构造时报告平台能力不可用。 |
| [`parallel/test-child-process-send-keep-open.js:35`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-send-keep-open.js#L35) | exit 1 | Windows IPC 目前只传消息，跨进程复制 socket 或监听句柄返回 ENOTSUP。共享监听和连接分发依赖此能力。 |
| [`parallel/test-child-process-send-returns-boolean.js:36`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-send-returns-boolean.js#L36) | exit 1 | Windows IPC 目前只传消息，跨进程复制 socket 或监听句柄返回 ENOTSUP。共享监听和连接分发依赖此能力。 |
| [`parallel/test-child-process-server-close.js:28`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-server-close.js#L28) | exit 1 | Windows 尚不支持以 Socket 作为子进程 stdio，原生桥接明确拒绝该操作。 |
| [`parallel/test-child-process-spawn-argv0.js:18`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-spawn-argv0.js#L18) | exit 1 | Rust Windows Command 启动路径没有独立设置 argv[0]，子进程读到可执行文件路径。 |
| [`parallel/test-cluster-basic.js:98`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-basic.js#L98) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-bind-twice.js:84`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-bind-twice.js#L84) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-disconnect-unshared-tcp.js:43`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-disconnect-unshared-tcp.js#L43) | timeout | 该测试仍请求共享监听，绑定先报 ENOTSUP，随后集群未在 30 秒内完成断连。 |
| [`parallel/test-cluster-disconnect.js:41`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-disconnect.js#L41) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-eaccess.js:50`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-eaccess.js#L50) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-fork-stdio.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-fork-stdio.js#L14) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-listening-port.js:18`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-listening-port.js#L18) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-message.js:63`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-message.js#L63) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-net-listen-backlog.js:19`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-net-listen-backlog.js#L19) | exit 1 | cluster worker 调用 listen 时请求主进程共享监听句柄，Windows 尚无此能力，先于 backlog 校验报 ENOTSUP。 |
| [`parallel/test-cluster-net-listen.js:35`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-net-listen.js#L35) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-net-send.js:59`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-net-send.js#L59) | exit 1 | Windows IPC 只支持消息，向其他进程发送打开的 socket 时明确拒绝句柄传递。 |
| [`parallel/test-cluster-primary-kill.js:43`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-primary-kill.js#L43) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-process-disconnect.js:23`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-process-disconnect.js#L23) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-rr-handle-keep-loop-alive.js:22`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-rr-handle-keep-loop-alive.js#L22) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-send-deadlock.js:40`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-send-deadlock.js#L40) | exit 1 | Windows IPC 只支持消息，向其他进程发送打开的 socket 时明确拒绝句柄传递。 |
| [`parallel/test-cluster-send-handle-twice.js:48`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-send-handle-twice.js#L48) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-send-socket-to-worker-http-server.js:16`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-send-socket-to-worker-http-server.js#L16) | exit 1 | Windows IPC 只支持消息，向其他进程发送打开的 socket 时明确拒绝句柄传递。 |
| [`parallel/test-cluster-server-restart-none.js:34`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-server-restart-none.js#L34) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-server-restart-rr.js:42`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-server-restart-rr.js#L42) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-shared-handle-bind-error.js:46`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-shared-handle-bind-error.js#L46) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-shared-leak.js:51`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-shared-leak.js#L51) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-worker-disconnect.js:59`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-worker-disconnect.js#L59) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-worker-exit.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-worker-exit.js) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-worker-kill-signal.js:41`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-worker-kill-signal.js#L41) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-cluster-worker-kill.js:71`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cluster-worker-kill.js#L71) | exit 1 | cluster 共享监听需要将监听或已接入的 socket 转交给 worker。Windows 暂无句柄传输，在共享绑定处返回 ENOTSUP。 |
| [`parallel/test-debug-process.js:13`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debug-process.js#L13) | exit 1 | 初次运行找不到 pwd。补齐工具后在 process._debugProcess 私有调试接口捕获到的异常中缺失所需的原始 errno 2。 |
| [`parallel/test-debugger-auto-resume.mjs:26`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-auto-resume.mjs#L26) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-backtrace.js:20`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-backtrace.js#L20) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-break.js:17`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-break.js#L17) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-breakpoint-exists.js:16`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-breakpoint-exists.js#L16) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-clear-breakpoints.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-clear-breakpoints.js) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-exceptions.js:20`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-exceptions.js#L20) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-exec-scope.mjs:13`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-exec-scope.mjs#L13) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-exec.js:15`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-exec.js#L15) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-extract-function-name.mjs:15`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-extract-function-name.mjs#L15) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-heap-profiler.js:23`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-heap-profiler.js#L23) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-help.mjs:13`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-help.mjs#L13) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-inspect-help-forwarding.mjs:17`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-inspect-help-forwarding.mjs#L17) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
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
| [`parallel/test-debugger-set-context-line-number.mjs:24`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-set-context-line-number.mjs#L24) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-unavailable-port.js:29`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-unavailable-port.js#L29) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-use-strict.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-use-strict.js) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-watch-validation.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-watch-validation.js#L14) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-watchers.mjs:19`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-watchers.mjs#L19) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-debugger-websocket-secret-mismatch.js:49`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-websocket-secret-mismatch.js#L49) | exit 1 | 上游调试器助手启动 inspect 子命令。nanojs 缺少该调试器 CLI，无法建立预期的调试会话。 |
| [`parallel/test-fs-chown-negative-one.js:28`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-chown-negative-one.js#L28) | exit 1 | Win32 适配器缺少 chown 系列接口，两个参数均为 -1 的调用也报 ENOSYS。 |
| [`parallel/test-fs-fchown-negative-one.js:36`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-fchown-negative-one.js#L36) | exit 1 | Win32 适配器缺少 chown 系列接口，两个参数均为 -1 的调用也报 ENOSYS。 |
| [`parallel/test-fs-lchown-negative-one.js:30`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-lchown-negative-one.js#L30) | exit 1 | Win32 适配器缺少 chown 系列接口，两个参数均为 -1 的调用也报 ENOSYS。 |
| [`parallel/test-fs-rmSync-eperm-retries.js:43`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-rmSync-eperm-retries.js#L43) | exit 1 | 缺少 UV_FS_O_EXLOCK 对应的 Windows 独占句柄模式，无法稳定建立锁定文件并验证 rmSync 的 EPERM 重试。 |
| [`parallel/test-fs-utimes.js:119`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-utimes.js#L119) | exit 1 | Windows open 未支持使用可写目录句柄更新目录时间戳，r+ 在 futimes 前报 EISDIR。 |
| [`parallel/test-heap-prof-exec-argv.js:23`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-heap-prof-exec-argv.js#L23) | exit 1 | 上游助手将 --heap-prof 传入 Worker。QuickJS 缺少 V8 堆采样器，execArgv 校验拒绝该参数。 |
| [`parallel/test-inspector-async-hook-setup-at-inspect-brk.js:52`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-async-hook-setup-at-inspect-brk.js#L52) | exit 1 | 上游 inspector 助手需要远端调试端口和发现端点，当前 CLI 缺少 --inspect-brk 远程后端。 |
| [`parallel/test-inspector-async-stack-traces-promise-then.js:74`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-async-stack-traces-promise-then.js#L74) | exit 1 | 上游 inspector 助手需要远端调试端口和发现端点，当前 CLI 缺少 --inspect-brk 远程后端。 |
| [`parallel/test-inspector-async-stack-traces-set-interval.js:50`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-async-stack-traces-set-interval.js#L50) | exit 1 | 上游 inspector 助手需要远端调试端口和发现端点，当前 CLI 缺少 --inspect-brk 远程后端。 |
| [`parallel/test-inspector-break-e.js:24`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-break-e.js#L24) | exit 1 | 上游 inspector 助手需要远端调试端口和发现端点，当前 CLI 缺少 --inspect-brk 远程后端。 |
| [`parallel/test-inspector-inspect-brk-node.js:31`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-inspect-brk-node.js#L31) | exit 1 | 上游 inspector 助手需要远端调试端口和发现端点，当前 CLI 缺少 --inspect-brk 远程后端。 |
| [`parallel/test-inspector-open-coverage.js:21`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-open-coverage.js#L21) | exit 1 | 本地 inspector 未提供 V8 的覆盖率文件收集能力。 |
| [`parallel/test-inspector-reported-host.js:19`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-reported-host.js#L19) | exit 1 | 上游 inspector 助手需要远端调试端口和发现端点，当前 CLI 缺少 --inspect-brk 远程后端。 |
| [`parallel/test-inspector-stress-http.js:31`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-stress-http.js#L31) | exit 1 | 上游 inspector 助手需要远端调试端口和发现端点，当前 CLI 缺少 --inspect-brk 远程后端。 |
| [`parallel/test-net-boundsocket-transfer-worker.js:42`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-boundsocket-transfer-worker.js#L42) | exit 1 | Windows 缺少 net.BoundSocket 的预绑定与转移后端。 |
| [`parallel/test-net-boundsocket.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-boundsocket.js#L14) | exit 1 | Windows 缺少 net.BoundSocket 的预绑定与转移后端。 |
| [`parallel/test-net-listen-handle-in-cluster-1.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-listen-handle-in-cluster-1.js#L14) | exit 1 | 共享服务或连接分发要求跨进程转交监听或 socket 句柄，Windows 目前只传 IPC 消息。 |
| [`parallel/test-net-listen-twice.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-listen-twice.js#L14) | exit 1 | worker 调用 listen 时需要共享 socket，Windows 在重复 listen 检查前已报告 ENOTSUP。 |
| [`parallel/test-net-server-listen-path.js:59`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-server-listen-path.js#L59) | exit 1 | Windows 命名管道尚未实现 readableAll 或 writableAll 所需 ACL 配置，显式返回 ENOTSUP。 |
| [`parallel/test-net-server-transfer-worker.js:37`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-server-transfer-worker.js#L37) | exit 1 | 跨 worker 转移服务器句柄需要 Windows socket 复制和所有权交接，已显式报告平台不支持。 |
| [`parallel/test-net-socket-constructor.js:55`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-socket-constructor.js#L55) | exit 1 | 套接字构造依赖 fork 附加 stdio 管道，Windows 当前只实现单 IPC 通道。 |
| [`parallel/test-net-socket-tos.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-socket-tos.js) | exit 1 | Windows 缺少 IP traffic class 的 socket 选项适配。 |
| [`parallel/test-net-socket-transfer-worker-http.js:43`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-socket-transfer-worker-http.js#L43) | exit 1 | worker 无法接收已建立的 TCP socket，转移时显式返回 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM。 |
| [`parallel/test-net-socket-transfer-worker.js:35`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-socket-transfer-worker.js#L35) | exit 1 | worker 无法接收已建立的 TCP socket，转移时显式返回 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM。 |
| [`parallel/test-net-transfer-guards.js:22`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-transfer-guards.js#L22) | exit 1 | net.BoundSocket 需要 Windows 的预绑定和所有权迁移实现。 |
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
| [`parallel/test-runner-global-setup-watch-mode.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-global-setup-watch-mode.mjs) | TAP failure | Windows 已有 fs.watch，但测试运行器的持续重启和全局钩子生命周期仍缺少 Windows 支持。 |
| [`parallel/test-runner-run-coverage.mjs:182`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-run-coverage.mjs#L182) | TAP failure | QuickJS 没有 V8 块覆盖率采集器，无法产生覆盖文件、事件、报告或阈值统计。 |
| [`parallel/test-runner-watch-mode-complex.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-watch-mode-complex.mjs) | TAP failure | Windows 已有 fs.watch，但测试运行器的持续重启和全局钩子生命周期仍缺少 Windows 支持。 |
| [`parallel/test-shadow-realm-custom-loaders.js:22`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-shadow-realm-custom-loaders.js#L22) | exit 1 | 自定义加载器依赖 ShadowRealm 能力，当前 QuickJS 环境无法执行该模块。 |
| [`parallel/test-source-map-enable.js:32`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-source-map-enable.js#L32) | exit 1 | QuickJS 没有 V8 块覆盖率采集器，无法产生覆盖文件、事件、报告或阈值统计。 |
| [`parallel/test-tls-certificate-compression.js:11`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-certificate-compression.js#L11) | exit 1 | 所链接 OpenSSL 的证书压缩算法发现能力未提供，API 显式报告不可用。 |
| [`parallel/test-tls-ticket-cluster.js:121`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-ticket-cluster.js#L121) | exit 1 | 集群 TLS 票据测试需要共享监听，Windows worker 在 listen 时返回 ENOTSUP。 |
| [`parallel/test-tls-tlswrap-segfault.js:36`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-tlswrap-segfault.js#L36) | exit 1 | 测试要求套接字底层数值 fd，Winsock 句柄没有对应的 Unix 描述符接口。 |
| [`parallel/test-v8-collect-gc-profile-exit-before-stop.js:7`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-v8-collect-gc-profile-exit-before-stop.js#L7) | exit 1 | QuickJS 无 V8 GCProfiler 事件采集后端，构造时显式报告不支持。 |
| [`parallel/test-v8-collect-gc-profile-using.js:8`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-v8-collect-gc-profile-using.js#L8) | exit 1 | QuickJS 无 V8 GCProfiler 事件采集后端，构造时显式报告不支持。 |
| [`parallel/test-v8-coverage.js:29`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-v8-coverage.js#L29) | exit 1 | QuickJS 没有 V8 块覆盖率采集器，无法产生覆盖文件、事件、报告或阈值统计。 |
| [`parallel/test-v8-stop-coverage.js:16`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-v8-stop-coverage.js#L16) | exit 1 | QuickJS 没有 V8 块覆盖率采集器，无法产生覆盖文件、事件、报告或阈值统计。 |
| [`parallel/test-v8-take-coverage.js:16`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-v8-take-coverage.js#L16) | exit 1 | QuickJS 没有 V8 块覆盖率采集器，无法产生覆盖文件、事件、报告或阈值统计。 |
| [`parallel/test-worker-cleanup-handles.js:13`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-worker-cleanup-handles.js#L13) | exit 1 | 测试要求套接字底层数值 fd，Winsock 句柄没有对应的 Unix 描述符接口。 |
| [`parallel/test-worker-heap-statistics.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-worker-heap-statistics.js) | exit 1 | 跨线程 Inspector 检查未实现，无法获取 worker 堆报告或调试器视图中的名称。 |
| [`parallel/test-worker-name.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-worker-name.js) | exit 1 | 跨线程 Inspector 检查未实现，无法获取 worker 堆报告或调试器视图中的名称。 |
| [`sequential/test-child-process-pass-fd.js:62`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-child-process-pass-fd.js#L62) | exit 1 | Windows IPC 尚不能传递套接字句柄，端口共享及跨进程接收遇到 ENOTSUP |
| [`sequential/test-cluster-send-handle-large-payload.js:27`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-cluster-send-handle-large-payload.js#L27) | exit 1 | Windows IPC 尚不能传递套接字句柄，端口共享及跨进程接收遇到 ENOTSUP |
| [`sequential/test-cpu-prof-worker-argv.js:22`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-cpu-prof-worker-argv.js#L22) | exit 1 | worker 的 execArgv 不支持 V8 CPU profiler |
| [`sequential/test-debug-prompt.js:37`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debug-prompt.js#L37) | exit 1 | inspect 调试 CLI 和 V8 调试协议未实现，子进程无法进入交互调试会话 |
| [`sequential/test-debugger-custom-port.js:26`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debugger-custom-port.js#L26) | exit 1 | inspect 调试 CLI 和 V8 调试协议未实现，子进程无法进入交互调试会话 |
| [`sequential/test-debugger-invalid-args.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debugger-invalid-args.js#L14) | exit 1 | inspect 调试 CLI 和 V8 调试协议未实现，子进程无法进入交互调试会话 |
| [`sequential/test-debugger-launch.mjs:36`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debugger-launch.mjs#L36) | exit 1 | inspect 调试 CLI 和 V8 调试协议未实现，子进程无法进入交互调试会话 |
| [`sequential/test-debugger-pid.js:23`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debugger-pid.js#L23) | exit 1 | inspect 调试 CLI 和 V8 调试协议未实现，子进程无法进入交互调试会话 |
| [`sequential/test-debugger-quit-after-exit.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debugger-quit-after-exit.js) | exit 1 | inspect 调试 CLI 和 V8 调试协议未实现，子进程无法进入交互调试会话 |
| [`sequential/test-dgram-bind-shared-ports.js:38`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-dgram-bind-shared-ports.js#L38) | exit 1 | UDP 共享绑定需要在 worker 与主进程间传递 datagram socket，当前共享请求返回 ENOTSUP。 |
| [`sequential/test-net-listen-shared-ports.js:32`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-net-listen-shared-ports.js#L32) | exit 1 | Windows IPC 尚不能传递套接字句柄，端口共享及跨进程接收遇到 ENOTSUP |
| [`sequential/test-watch-mode-restart-esm-loading-error.mjs:84`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-watch-mode-restart-esm-loading-error.mjs#L84) | exit 1 | CLI watch 模式未在 ESM 加载失败后重启 |
| [`wasi/test-wasi-pthread.js:7`](https://github.com/nodejs/node/blob/v24.24.0/test/wasi/test-wasi-pthread.js#L7) | exit 1 | WASI 线程 worker 未支持指定的 preview1 execArgv |

### 预期差异待核验（14）

| 上游文件 | 本次结果 | 阻断原因 |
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
| [`sequential/test-fs-watch.js:141`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-fs-watch.js#L141) | exit 1 | 白盒用例替换未公开的 _handle 并要求 FSEvent 内部断言。nanojs 将句柄和访问检查保存在私有字段，访问 _handle.close 时对象不存在。 |

### 宿主依赖（11）

| 上游文件 | 本次结果 | 阻断原因 |
| --- | --- | --- |
| [`parallel/test-child-process-double-pipe.js:121`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-double-pipe.js#L121) | exit 1 | 默认 PATH 缺少所需的 grep 和 sed。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-child-process-spawn-event.js:14`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-spawn-event.js#L14) | exit 1 | 默认 PATH 缺少所需的 echo。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-child-process-spawnsync-input.js:45`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-spawnsync-input.js#L45) | exit 1 | 默认 PATH 缺少所需的 cat。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-child-process-spawnsync.js:34`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-spawnsync.js#L34) | exit 1 | 默认 PATH 缺少所需的 sleep。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-child-process-stdin.js:37`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-stdin.js#L37) | exit 1 | 默认 PATH 缺少所需的 cat。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-child-process-stdio-inherit.js:55`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-stdio-inherit.js#L55) | exit 1 | 默认 PATH 缺少所需的 cat。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-child-process-stdio-merge-stdouts-into-cat.js:10`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-child-process-stdio-merge-stdouts-into-cat.js#L10) | exit 1 | PATH 缺少 cat.exe，未创建目标管道。只加入 Git 的 usr/bin 后两个子进程和父进程共享同一输入流，原用例通过。 |
| [`parallel/test-http-chunk-problem.js:89`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-http-chunk-problem.js#L89) | exit 1 | 默认 PATH 缺少所需的 cat。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-module-readonly.js:27`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-module-readonly.js#L27) | exit 1 | 测试依赖 icacls 和 %USERNAME%。隔离环境未传入 USERNAME，配置只读 ACL 的命令失败，未进入 require。 |
| [`parallel/test-pipe-head.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-pipe-head.js) | exit 1 | 默认 PATH 缺少所需的 head。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |
| [`parallel/test-process-kill-null.js:29`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-process-kill-null.js#L29) | exit 1 | 默认 PATH 缺少所需的 cat。仅在 PATH 加入 Git 的 usr/bin 后，同一文件复跑通过。 |

## 独立交叉验证

使用 Node 24.0.1 作为本地行为参照。上游测试归档为 v24.24.0。主测试未调用 Node 补充运行时能力。

取 11 个调用外部程序的测试，仅给复跑进程的 PATH 补入 Git 的 usr/bin。重定向修复后的版本 db9d39b 中，10 个文件通过，包括 grep、sed 管道和两个输出共用 cat 输入的场景。test-debug-process.js 在启动 pwd 后仍有私有调试接口差异。这组结果单独留存，未覆盖主测试状态。

同机对照时，短路径文件和目录符号链接都可创建。长目标路径在修复前只有加上 Windows 扩展前缀才能成功。专项回归覆盖了目录、文件、相对目标和 readlink。

## 本地 Cargo 测试

在 Windows x64 上执行 `cargo test -p nanojs --locked --offline -j 1 --no-fail-fast -- --test-threads=4`，分别设置 `NANOJS_BYTECODE=0` 和 `NANOJS_BYTECODE=1`。两种模式均有 310 项通过、20 项失败、5 项忽略。Windows 专项 21 项全部通过。Hono 打包示例通过。使用 cargo check 验证了关闭默认功能的构建，以及 async-io、std-api、winter-tc、wasm、node 和 node,async-io 六种组合。判定器单元测试 11 项通过，1 项为 Linux 专用。下表与上游 Node 文件统计分开。
| 用例 | source | bytecode | 首个阻断点 |
| --- | --- | --- | --- |
| `fetch::fetch_streaming_body_abort_and_clone` | 失败 | 失败 | 取消响应体时先报告 Content-Length 未达到，未按预期传播取消原因。 |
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
| `tls::node_fixture_tls` | 失败 | 失败 | 错误主机证书场景提前遇到网络层错误，未得到 ERR_TLS_CERT_ALTNAME_INVALID。 |
| `tls::tls_rejected_identity_preserves_final_write_order` | 失败 | 失败 | TLS 证书校验拒绝时读端收到 ECONNABORTED，写入与关闭顺序仍需核实。 |
