# Node.js v24.24.0 逐文件失败账本

审查目标为 9082b8664a635c228ff6deb2da9ad6381bd0b10f。测试环境为 WSL Ubuntu x86_64、默认 feature、release、系统 OpenSSL 3.5.5。运行器使用仓库归档和独立网络命名空间，以 root 身份运行。

共 4910 个文件。通过 3565，失败 141，静态排除 876，上游跳过 328。分母只包含通过和失败。未增添排除规则，未将任何失败折算为通过。

## 复核方法

在仓库根目录执行以下命令。将示例文件名替换为表中对应的文件名可复跑单项。完整测试结果写入 `target/node-suite/results.json`。

```sh
cargo build --release --locked
bash tests/node-suite/local.sh
bash tests/node-suite/local.sh test-vm-basic.js
```

下表按实际阻断测试的首个可核实原因归类。每行链接到对应版本的测试源码和本次运行的输出。部分文件含多个子测试，首个阻断点不代表其余行为均已验证。原运行器仅保留每项前 2,000 字符。对截断项，另以相同运行器复跑，读取分类前的日志。补充证据不参与计分。

环境对照使用相同的只读根目录和隔离网络。权限用例单独挂载可写的临时目录，再以 nobody 身份执行。网络对照用最小脚本在同一命名空间调用 listen(0) 后把 server.address() 传给 socket.connect()。WSL 的 /etc/hosts 将 ::1 映射到 ip6-localhost 和 ip6-loopback，未映射到 localhost。Node 参考脚本在套件的地址空间上限外执行，以满足 V8 的虚拟地址保留需求。

代码版本为 `f771af1`，包含 `b46f2c6` 的 QuickJS 诊断调整。原始 results.json 的 SHA-256 为 `e6413cecefdf58378227628e332c90b06e82d736d972f9facf2145b766ee3b53`。

## 与合入前的对照

合入 b46f2c6 前的同环境清理版为 3,580 通过、125 失败、876 排除、329 跳过。这次共有 16 个文件改变状态。以下变化只描述观测结果，不能单凭两次运行断言每处变化都由同一提交引起。

| 文件 | 前次 | 本次 |
| --- | --- | --- |
| `parallel/test-assert-deep.js` | passed | failed |
| `parallel/test-buffer-constants.js` | passed | failed |
| `parallel/test-fs-promises.js` | passed | failed |
| `parallel/test-process-exit-code-validation.js` | passed | failed |
| `parallel/test-repl-save-load.js` | passed | failed |
| `parallel/test-repl-unsafe-array-iteration.js` | passed | failed |
| `parallel/test-runner-mocking.js` | passed | failed |
| `parallel/test-runner-no-isolation-load-error.js` | passed | failed |
| `parallel/test-util-format.js` | passed | failed |
| `parallel/test-vm-global-non-writable-properties.js` | passed | failed |
| `parallel/test-vm-global-property-interceptors.js` | passed | failed |
| `parallel/test-vm-strict-assign.js` | passed | failed |
| `parallel/test-vm-syntax-error-stderr.js` | passed | failed |
| `parallel/test-worker-eval-typescript.js` | passed | failed |
| `sequential/test-buffer-creation-regression.js` | skipped | failed |
| `sequential/test-watch-mode-restart-esm-loading-error.mjs` | passed | failed |

## 归因汇总

| 编号 | 根因 | 文件数 |
| --- | --- | ---: |
| 1 | 引擎或架构差异 | 3 |
| 2 | 明确不支持的能力 | 99 |
| 3 | 上游或宿主环境假设 | 26 |
| 4 | 功能缺口或 Bug | 13 |

本地 Inspector 支持触发了上游对调试器、预览与覆盖率的检测。独立的远程端点和 V8 分析器属于第 2 类。已实现的 REPL 或测试 API 暴露出的行为差异列在第 4 类。第 3 类中的宿主权限假设与品牌假设分开说明。

## 1　引擎或架构差异

| 文件 | 结果与日志 | 技术依据 |
| --- | --- | --- |
| [`parallel/test-fs-promises.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-promises.js) | [exit 1](#log-75) | access 缺失文件时 ENOENT、错误类型和消息一致。异步帧的接收者显示 Function.rejects，上游要求 ok.rejects。 |
| [`parallel/test-util-format.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-util-format.js) | [exit 1](#log-116) | 对象原型被置空后 QuickJS 不保存先前的构造器名，format 显示 Object，断言要求 Foo。 |
| [`parallel/test-vm-basic.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-vm-basic.js) | [exit 1](#log-122) | 错误消息和列号 1:7 相同。QuickJS 的 stack 仅含帧，测试要求在首行重复 Error: Sample Error。 |

## 2　明确不支持的能力

| 文件 | 结果与日志 | 技术依据 |
| --- | --- | --- |
| [`parallel/test-debugger-auto-resume.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-auto-resume.mjs) | [exit 1](#log-4) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-backtrace.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-backtrace.js) | [exit 1](#log-5) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-break.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-break.js) | [exit 1](#log-6) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-breakpoint-exists.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-breakpoint-exists.js) | [exit 1](#log-7) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-clear-breakpoints.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-clear-breakpoints.js) | [exit 1](#log-8) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-exceptions.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-exceptions.js) | [exit 1](#log-9) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-exec-scope.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-exec-scope.mjs) | [exit 1](#log-10) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-exec.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-exec.js) | [exit 1](#log-11) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-extract-function-name.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-extract-function-name.mjs) | [exit 1](#log-12) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-heap-profiler.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-heap-profiler.js) | [exit 1](#log-13) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-help.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-help.mjs) | [exit 1](#log-14) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-inspect-help-forwarding.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-inspect-help-forwarding.mjs) | [exit 1](#log-15) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-inspect-help.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-inspect-help.js) | [exit 1](#log-16) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-list.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-list.js) | [exit 1](#log-17) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-low-level.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-low-level.js) | [exit 1](#log-18) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-object-type-remote-object.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-object-type-remote-object.js) | [exit 1](#log-19) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-pid.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-pid.js) | [exit 1](#log-20) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-preserve-breaks.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-preserve-breaks.js) | [exit 1](#log-21) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-activation.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-activation.js) | [exit 1](#log-22) | 本地 Session 不提供 Node inspect 调试器前端。无法启动探针模式，测试要求子进程退出 0。 |
| [`parallel/test-debugger-probe-bound-never-hit.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-bound-never-hit.js) | [exit 1](#log-23) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-cond-invalid.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-cond-invalid.js) | [exit 1](#log-24) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-cond-max-hit.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-cond-max-hit.js) | [exit 1](#log-25) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-cond-shared.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-cond-shared.js) | [exit 1](#log-26) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-cond-throws.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-cond-throws.js) | [exit 1](#log-27) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-cond.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-cond.js) | [exit 1](#log-28) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-explicit-column.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-explicit-column.js) | [exit 1](#log-29) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-expression-throws.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-expression-throws.js) | [exit 1](#log-30) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-failure-hang-during-evaluate.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-failure-hang-during-evaluate.js) | [exit 1](#log-31) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-failure-process-exit.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-failure-process-exit.js) | [exit 1](#log-32) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-failure-resume.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-failure-resume.js) | [exit 1](#log-33) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-global-option-order.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-global-option-order.js) | [exit 1](#log-34) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-json-preview.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-json-preview.js) | [exit 1](#log-35) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-json-special-values.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-json-special-values.js) | [exit 1](#log-36) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-json.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-json.js) | [exit 1](#log-37) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-late-resolution.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-late-resolution.js) | [exit 1](#log-38) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-launch.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-launch.js) | [exit 1](#log-39) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-max-hit-invalid.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-max-hit-invalid.js) | [exit 1](#log-40) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-max-hit-miss.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-max-hit-miss.js) | [exit 1](#log-41) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-max-hit-partial.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-max-hit-partial.js) | [exit 1](#log-42) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-max-hit-shared.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-max-hit-shared.js) | [exit 1](#log-43) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-max-hit-text.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-max-hit-text.js) | [exit 1](#log-44) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-max-hit.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-max-hit.js) | [exit 1](#log-45) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-miss.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-miss.js) | [exit 1](#log-46) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-missing-expr.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-missing-expr.js) | [exit 1](#log-47) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-multi-location.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-multi-location.js) | [exit 1](#log-48) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-narrow-suffix.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-narrow-suffix.js) | [exit 1](#log-49) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-no-column-indent.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-no-column-indent.js) | [exit 1](#log-50) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-script-throws.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-script-throws.js) | [exit 1](#log-51) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-target-syntax-error.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-target-syntax-error.js) | [exit 1](#log-52) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-text-special-values.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-text-special-values.js) | [exit 1](#log-53) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-text.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-text.js) | [exit 1](#log-54) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-timeout.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-timeout.js) | [exit 1](#log-55) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-probe-typescript.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-probe-typescript.js) | [exit 1](#log-56) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-profile-command.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-profile-command.js) | [exit 1](#log-57) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-profile.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-profile.js) | [exit 1](#log-58) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-random-port.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-random-port.js) | [exit 1](#log-59) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-restart-message.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-restart-message.js) | [exit 1](#log-60) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-run-after-quit-restart.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-run-after-quit-restart.js) | [exit 1](#log-61) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-sb-before-load.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-sb-before-load.js) | [exit 1](#log-62) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-scripts.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-scripts.js) | [exit 1](#log-63) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-set-context-line-number.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-set-context-line-number.mjs) | [exit 1](#log-64) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-unavailable-port.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-unavailable-port.js) | [exit 1](#log-65) | 本地 Session 不提供 Node inspect 调试器前端。没有调试器端口占用诊断。 |
| [`parallel/test-debugger-use-strict.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-use-strict.js) | [exit 1](#log-66) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-watch-validation.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-watch-validation.js) | [exit 1](#log-67) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-watchers.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-watchers.mjs) | [exit 1](#log-68) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-debugger-websocket-secret-mismatch.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-debugger-websocket-secret-mismatch.js) | [exit 1](#log-69) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`parallel/test-disable-sigusr1.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-disable-sigusr1.js) | [TAP failure](#log-70) | 没有 SIGUSR1 启动远程调试器的机制，子进程明确拒绝 --disable-sigusr1。 |
| [`parallel/test-heap-prof-exec-argv.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-heap-prof-exec-argv.js) | [exit 1](#log-77) | Worker 拒绝 execArgv 中的 --heap-prof。QuickJS 无此 V8 采样器。 |
| [`parallel/test-inspector-async-hook-setup-at-inspect-brk.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-async-hook-setup-at-inspect-brk.js) | [exit 1](#log-78) | 缺少远程 Inspector HTTP/WebSocket 服务。子进程无法通过 --inspect-brk 启动，测试无法从 /json 获取调试目标。 |
| [`parallel/test-inspector-async-stack-traces-promise-then.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-async-stack-traces-promise-then.js) | [exit 1](#log-79) | 缺少远程 Inspector HTTP/WebSocket 服务。子进程无法通过 --inspect-brk 启动，测试无法从 /json 获取调试目标。 |
| [`parallel/test-inspector-async-stack-traces-set-interval.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-async-stack-traces-set-interval.js) | [exit 1](#log-80) | 缺少远程 Inspector HTTP/WebSocket 服务。子进程无法通过 --inspect-brk 启动，测试无法从 /json 获取调试目标。 |
| [`parallel/test-inspector-break-e.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-break-e.js) | [exit 1](#log-81) | 缺少远程 Inspector HTTP/WebSocket 服务。子进程无法通过 --inspect-brk 启动，测试无法从 /json 获取调试目标。 |
| [`parallel/test-inspector-inspect-brk-node.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-inspect-brk-node.js) | [exit 1](#log-82) | 缺少远程 Inspector HTTP/WebSocket 服务。子进程无法通过 --inspect-brk 启动，测试无法从 /json 获取调试目标。 |
| [`parallel/test-inspector-open-coverage.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-open-coverage.js) | [exit 1](#log-83) | fixtures/inspector-open.js 调用 inspector.open() 开启远程监听，子进程退出 1，尚未进入覆盖率断言。 |
| [`parallel/test-inspector-reported-host.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-reported-host.js) | [exit 1](#log-84) | 缺少远程 Inspector HTTP/WebSocket 服务。子进程无法通过 --inspect-brk 启动，测试无法从 /json 获取调试目标。 |
| [`parallel/test-inspector-stress-http.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-inspector-stress-http.js) | [exit 1](#log-85) | 缺少远程 Inspector HTTP/WebSocket 服务。子进程无法通过 --inspect-brk 启动，测试无法从 /json 获取调试目标。 |
| [`parallel/test-runner-coverage-default-exclusion.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-coverage-default-exclusion.mjs) | [TAP failure](#log-104) | 覆盖率子进程显式拒绝 --experimental-test-coverage，无法产生报告。 |
| [`parallel/test-runner-coverage-isolation-none-api.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-coverage-isolation-none-api.mjs) | [TAP failure](#log-105) | 覆盖率子进程显式拒绝 --experimental-test-coverage，无法产生报告。 |
| [`parallel/test-runner-coverage-thresholds.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-coverage-thresholds.js) | [TAP failure](#log-107) | 覆盖率子进程显式拒绝 --experimental-test-coverage，无法产生报告。 |
| [`parallel/test-runner-coverage.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-coverage.js) | [TAP failure](#log-108) | 覆盖率子进程显式拒绝 --experimental-test-coverage，无法产生报告。 |
| [`parallel/test-runner-run-coverage.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-run-coverage.mjs) | [TAP failure](#log-111) | node:test 缺少 V8 块覆盖率收集器，无法生成用例所需的覆盖率报告或事件。 |
| [`parallel/test-source-map-enable.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-source-map-enable.js) | [exit 1](#log-113) | NODE_V8_COVERAGE 需要 V8 块覆盖率。运行时报告不可用，无法满足静默执行和覆盖率文件断言。 |
| [`parallel/test-tls-certificate-compression.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-certificate-compression.js) | [exit 1](#log-114) | Node TLS 未实现 OpenSSL 证书压缩算法查询，显式抛 ERR_NANOJS_UNSUPPORTED，避免用 Fetch 的 rustls 能力代答。 |
| [`parallel/test-v8-collect-gc-profile-exit-before-stop.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-v8-collect-gc-profile-exit-before-stop.js) | [exit 1](#log-117) | new GCProfiler() 显式抛 ERR_NANOJS_UNSUPPORTED，QuickJS 没有 V8 GC 事件分析器。 |
| [`parallel/test-v8-collect-gc-profile-using.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-v8-collect-gc-profile-using.js) | [exit 1](#log-118) | new GCProfiler() 显式抛 ERR_NANOJS_UNSUPPORTED，QuickJS 没有 V8 GC 事件分析器。 |
| [`parallel/test-v8-coverage.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-v8-coverage.js) | [exit 1](#log-119) | NODE_V8_COVERAGE 需要 V8 块覆盖率。运行时报告不可用，无法满足静默执行和覆盖率文件断言。 |
| [`parallel/test-v8-stop-coverage.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-v8-stop-coverage.js) | [exit 1](#log-120) | NODE_V8_COVERAGE 需要 V8 块覆盖率。运行时报告不可用，无法满足静默执行和覆盖率文件断言。 |
| [`parallel/test-v8-take-coverage.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-v8-take-coverage.js) | [exit 1](#log-121) | NODE_V8_COVERAGE 需要 V8 块覆盖率。运行时报告不可用，无法满足静默执行和覆盖率文件断言。 |
| [`parallel/test-worker-heap-statistics.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-worker-heap-statistics.js) | [exit 1](#log-129) | Worker 尝试跨线程连接 Inspector，得到 ERR_INSPECTOR_NOT_AVAILABLE。当前 Session 限定在所属 QuickJS 上下文。 |
| [`parallel/test-worker-name.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-worker-name.js) | [exit 1](#log-130) | Worker 尝试跨线程连接 Inspector，得到 ERR_INSPECTOR_NOT_AVAILABLE。当前 Session 限定在所属 QuickJS 上下文。 |
| [`sequential/test-cpu-prof-worker-argv.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-cpu-prof-worker-argv.js) | [exit 1](#log-132) | Worker 拒绝 execArgv 中的 --cpu-prof。QuickJS 无此 V8 采样器。 |
| [`sequential/test-debug-prompt.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debug-prompt.js) | [exit 1](#log-133) | 本地 Session 不提供 Node inspect 调试器前端。子进程在调试提示符出现前退出。 |
| [`sequential/test-debugger-custom-port.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debugger-custom-port.js) | [exit 1](#log-134) | 本地 Session 不提供 Node inspect 调试器前端。自定义调试端口无法连接，子进程退出 1。 |
| [`sequential/test-debugger-invalid-args.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debugger-invalid-args.js) | [exit 1](#log-135) | 本地 Session 不提供 Node inspect 调试器前端。参数交给脚本解析，未生成调试器的连接失败消息。 |
| [`sequential/test-debugger-launch.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debugger-launch.mjs) | [exit 1](#log-136) | 本地 Session 不提供 Node inspect 调试器前端。启动调试会话的子进程退出 1。 |
| [`sequential/test-debugger-pid.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debugger-pid.js) | [exit 1](#log-137) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`sequential/test-debugger-quit-after-exit.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-debugger-quit-after-exit.js) | [exit 1](#log-138) | CLI 缺少 inspect 子命令，子进程将 inspect 当作脚本解析并报 MODULE_NOT_FOUND。 |
| [`sequential/test-without-async-context-frame.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-without-async-context-frame.mjs) | [exit 1](#log-140) | 嵌套 tools/test.py 启动 test-async-local-storage-gcable，因 --expose-internals 被拒而返回 1。 |
| [`wasi/test-wasi-pthread.js`](https://github.com/nodejs/node/blob/v24.24.0/test/wasi/test-wasi-pthread.js) | [exit 1](#log-141) | Worker 拒绝无实际行为的 --experimental-wasi-unstable-preview1，尚未执行线程负载。 |

## 3　上游或宿主环境假设

| 文件 | 结果与日志 | 技术依据 |
| --- | --- | --- |
| [`parallel/test-assert-deep.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-assert-deep.js) | [TAP failure](#log-1) | 第 28 个子测试遇到 Proxy ownKeys 缺少必需属性，实际和预期均为 TypeError，上游要求消息明确包含 length。 |
| [`parallel/test-buffer-constants.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-buffer-constants.js) | [exit 1](#log-2) | 字符串超长时实际抛 RangeError，消息 invalid string length 的首字母与断言要求的 Invalid 不同。 |
| [`parallel/test-cli-eval.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-cli-eval.js) | [exit 1](#log-3) | 本轮先在第 273 行失败。--eval !!!! 报 unexpected token in expression，上游要求 Unexpected end of input。另有隐式 crypto.randomBytes 绑定缺口。 |
| [`parallel/test-error-reporting.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-error-reporting.js) | [exit 1](#log-71) | 断言要求 Node.js 品牌和版本，实际异常页脚标识 nanojs。 |
| [`parallel/test-force-repl.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-force-repl.js) | [exit 1](#log-74) | 断言要求 Node.js 品牌和版本，实际REPL 横幅标识 nanojs。 |
| [`parallel/test-fs-rmSync-special-char-additional-error.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fs-rmSync-special-char-additional-error.js) | [exit 1](#log-76) | 宿主权限假设。WSL 以 root 运行时可删除只读目录，测试恢复权限的 chmodSync 遇到 ENOENT。同一隔离环境降权至 nobody 后单项通过。 |
| [`parallel/test-module-version.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-module-version.js) | [exit 1](#log-86) | 断言要求 Node 原生扩展 ABI 元数据。nanojs 没有该 ABI，已移除 modules 与 node_module_version。 |
| [`parallel/test-net-socket-connect-without-cb.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-net-socket-connect-without-cb.js) | [exit 1](#log-87) | 宿主解析假设。监听 IPv6 时默认主机 localhost 仅有 IPv4 映射。隔离环境最小复现中 Node 返回 EAI_AGAIN，nanojs 返回 ENOTFOUND。错误码映射另有差异。 |
| [`parallel/test-node-output-console.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-node-output-console.mjs) | [TAP failure](#log-88) | 错误输出快照要求 Node.js 版本页脚，实际为 nanojs 版本。首个差异见 console/stack_overflow.js。 |
| [`parallel/test-node-output-errors.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-node-output-errors.mjs) | [TAP failure](#log-89) | 错误输出快照要求 Node.js 版本页脚，实际为 nanojs 版本。首个差异见 errors/core_line_numbers.js。 |
| [`parallel/test-node-output-sourcemaps.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-node-output-sourcemaps.mjs) | [TAP failure](#log-90) | 错误输出快照要求 Node.js 版本页脚，实际为 nanojs 版本。首个差异见 source-map/output/source_map_enclosing_function.js。 |
| [`parallel/test-node-output-vm.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-node-output-vm.mjs) | [TAP failure](#log-91) | 错误输出快照要求 Node.js 版本页脚，实际为 nanojs 版本。首个差异见 vm/vm_display_runtime_error.js。 |
| [`parallel/test-process-exit-code-validation.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-process-exit-code-validation.js) | [exit 1](#log-93) | 删除不可配置的 exitCode 抛 TypeError，QuickJS 仅报告 could not delete property，上游要求属性名和进程类型。 |
| [`parallel/test-process-release.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-process-release.js) | [exit 1](#log-94) | 断言要求 process.release.name 为 node，实际为 nanojs。 |
| [`parallel/test-process-versions.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-process-versions.js) | [exit 1](#log-95) | 断言要求完整的 Node 依赖键集合。nanojs 列举自身版本及实际链接库。 |
| [`parallel/test-repl-unsafe-array-iteration.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-unsafe-array-iteration.js) | [exit 1](#log-103) | 数组的迭代器不可调用时抛 TypeError，QuickJS 使用 value is not iterable，上游要求包含数组源码。 |
| [`parallel/test-runner-mocking.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-mocking.js) | [TAP failure](#log-109) | 第 22 个子测试要求 Cannot read private member，QuickJS 对缺失的 #privateValue 抛出同类 TypeError，使用 private class field 文案。 |
| [`parallel/test-runner-no-isolation-load-error.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-no-isolation-load-error.js) | [exit 1](#log-110) | 空值属性访问抛 TypeError，QuickJS 报 cannot read property x of null，测试要求 V8 的复数形式与大小写。 |
| [`parallel/test-vm-global-non-writable-properties.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-vm-global-non-writable-properties.js) | [exit 1](#log-123) | 对只读全局属性 x 的写入被拒，TypeError 来自 Proxy set 路径，断言要求 Cannot assign to read only property。 |
| [`parallel/test-vm-global-property-interceptors.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-vm-global-property-interceptors.js) | [exit 1](#log-124) | 不可配置的属性 f 重定义失败，QuickJS 报 property is not configurable，断言要求 Cannot redefine property。 |
| [`parallel/test-vm-global-setter.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-vm-global-setter.js) | [exit 1](#log-125) | 同为 TypeError，上游要求 Cannot redefine property，QuickJS 报告 proxy: cannot set property。 |
| [`parallel/test-vm-strict-assign.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-vm-strict-assign.js) | [exit 1](#log-126) | 严格赋值被 Proxy 拒绝，QuickJS 报 proxy: cannot set property，断言要求带属性名 x 的只读错误。 |
| [`parallel/test-vm-syntax-error-stderr.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-vm-syntax-error-stderr.js) | [exit 1](#log-127) | 把证书文件解析为脚本时产生 SyntaxError。QuickJS 报 invalid increment/decrement operand，上游要求前缀运算左值文案。 |
| [`parallel/test-worker-eval-typescript.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-worker-eval-typescript.js) | [TAP failure](#log-128) | 第 4 个子测试以 module 模式解析带类型的声明。QuickJS 报 missing initializer for variable，断言要求 Missing initializer in const declaration。 |
| [`sequential/test-buffer-creation-regression.js`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-buffer-creation-regression.js) | [exit 1](#log-131) | 1 GiB 地址空间限制下申请 4 GiB 加 1000 字节。QuickJS 抛 invalid array buffer length，跳过白名单要求大写 Invalid，故上游重抛。 |
| [`sequential/test-watch-mode-restart-esm-loading-error.mjs`](https://github.com/nodejs/node/blob/v24.24.0/test/sequential/test-watch-mode-restart-esm-loading-error.mjs) | [exit 1](#log-139) | 监视模式重启后出现未闭合字符串。QuickJS 报 unexpected end of string，测试要求 Invalid or unexpected token。 |

## 4　功能缺口或 Bug

| 文件 | 结果与日志 | 技术依据 |
| --- | --- | --- |
| [`parallel/test-fastutf8stream-flush-sync.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fastutf8stream-flush-sync.js) | [exit 1](#log-72) | 同步写入遇到 EAGAIN 直接抛出。移除主线程 sleep 后缺少可靠的同步可写等待及重试策略。 |
| [`parallel/test-fastutf8stream-retry.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-fastutf8stream-retry.js) | [exit 1](#log-73) | 同步写入遇到 EAGAIN 直接抛出。移除主线程 sleep 后缺少可靠的同步可写等待及重试策略。 |
| [`parallel/test-permission-fs-read-entrypoint.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-permission-fs-read-entrypoint.js) | [exit 1](#log-92) | 用例首次 spawnSync 传入两个前置空字符串，入口选择将空串作为路径并在绝对化时失败。 |
| [`parallel/test-repl-custom-eval-previews.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-custom-eval-previews.js) | [TAP failure](#log-96) | 启用 preview 并提供自定义 eval 后缺少预览输出，第二个子测试收到非字符串。 |
| [`parallel/test-repl-mode.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-mode.js) | [exit 1](#log-97) | 严格模式下输入未定义标识符 xyz，行编辑器未输出期望的 ReferenceError 预览。 |
| [`parallel/test-repl-preview-newlines.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-preview-newlines.js) | [exit 1](#log-98) | REPL 缺少交互式预览。上游根据 inspector 标志启用了预览检查，本地 Session 未提供该行编辑行为。 |
| [`parallel/test-repl-preview.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-preview.js) | [exit 1](#log-99) | REPL 缺少交互式预览。上游根据 inspector 标志启用了预览检查，本地 Session 未提供该行编辑行为。 |
| [`parallel/test-repl-save-load.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-save-load.js) | [exit 1](#log-100) | 第 55 行在 .save 后补全 inner.o 返回空数组，预期包含词法绑定的 inner.one。此时尚未执行 .load。 |
| [`parallel/test-repl-strict-mode-previews.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-strict-mode-previews.js) | [exit 1](#log-101) | REPL 缺少交互式预览。上游根据 inspector 标志启用了预览检查，本地 Session 未提供该行编辑行为。 |
| [`parallel/test-repl-tab-complete.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-repl-tab-complete.js) | [TAP failure](#log-102) | 第 29 个子测试 works with lexically scoped variables 失败。补全列表缺少词法作用域的变量。 |
| [`parallel/test-runner-coverage-source-map.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-runner-coverage-source-map.js) | [exit 1](#log-106) | 第 150 行对 describe() 的返回值调用 .then() 失败，暴露 node:test 完成通知缺口，尚未进入覆盖率断言。 |
| [`parallel/test-set-process-debug-port.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-set-process-debug-port.js) | [exit 1](#log-112) | process.debugPort 直接保存字符串 "0"，缺失数值转换和端口校验。 |
| [`parallel/test-tls-cipher-list.js`](https://github.com/nodejs/node/blob/v24.24.0/test/parallel/test-tls-cipher-list.js) | [exit 1](#log-115) | --tls-cipher-list=ABC 下 tls.DEFAULT_CIPHERS 正确返回 ABC，内联 crypto 指向 WebCrypto，读取 crypto.constants.defaultCipherList 抛错，标准输出为空。 |

## 日志摘录

以下保留运行器记录的输出，统一临时目录和仓库路径并移除终端控制符。

### log-75

`parallel/test-fs-promises.js` · exit 1

````text
AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
+ actual - expected

  Comparison {
    code: 'ENOENT',
    message: "ENOENT: no such file or directory, access 'this file does not exist'",
    name: 'Error',
+   stack: '    at async <anonymous> (njs:internal/node/fs/async.js:301:9)\n' +
+     '    at async rejection (njs:internal/node/assert/exceptions.js:151:9)\n' +
+     '    at async Function.rejects (njs:internal/node/assert/exceptions.js:165:28)\n'
-   stack: /at async ok\.rejects/
  }

    at rejects (node:internal/assert/exceptions.js:165:5)

nanojs v0.1.0
````

### log-116

`parallel/test-util-format.js` · exit 1

````text
node:assert:39
  throw new AssertionError(obj);
  ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
+ actual - expected

+ '[Object: null prototype] {}'
- '[Foo: null prototype] {}'

    at Object.<anonymous> (<tmp>/test/parallel/test-util-format.js:196:10)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: '[Object: null prototype] {}',
  expected: '[Foo: null prototype] {}',
  operator: 'strictEqual',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-122

`parallel/test-vm-basic.js` · exit 1

````text
AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
+ actual - expected

  Comparison {
    message: 'Sample Error',
+   stack: '    at <anonymous>:1:7\n'
-   stack: 'Error: Sample Error\n    at <anonymous>:1:7'
  }
 {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: Error: Sample Error
      at <anonymous>:1:7,
  expected: {
  message: 'Sample Error',
  stack: 'Error: Sample Error\n    at <anonymous>:1:7'
},
  operator: 'throws',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-4

`parallel/test-debugger-auto-resume.mjs` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (file://<tmp>/test/parallel/test-debugger-auto-resume.mjs:26:3)

nanojs v0.1.0
````

### log-5

`parallel/test-debugger-backtrace.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async runTest (<tmp>/test/parallel/test-debugger-backtrace.js:20:7)

nanojs v0.1.0
````

### log-6

`parallel/test-debugger-break.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (<tmp>/test/parallel/test-debugger-break.js:17:3)

nanojs v0.1.0
````

### log-7

`parallel/test-debugger-breakpoint-exists.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (<tmp>/test/parallel/test-debugger-breakpoint-exists.js:16:5)

nanojs v0.1.0
````

### log-8

`parallel/test-debugger-clear-breakpoints.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)

nanojs v0.1.0
````

### log-9

`parallel/test-debugger-exceptions.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (<tmp>/test/parallel/test-debugger-exceptions.js:20:7)

nanojs v0.1.0
````

### log-10

`parallel/test-debugger-exec-scope.mjs` · exit 1

````text
<tmp>/test/parallel/test-debugger-exec-scope.mjs:20
  assert.doesNotMatch(cli.output, /'encodeURIComponent'/, 'omits global scope');
         ^

Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (file://<tmp>/test/parallel/test-debugger-exec-scope.mjs:13:3)

nanojs v0.1.0
````

### log-11

`parallel/test-debugger-exec.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async waitInitialBreak (<tmp>/test/parallel/test-debugger-exec.js:15:5)

nanojs v0.1.0
````

### log-12

`parallel/test-debugger-extract-function-name.mjs` · exit 1

````text
<tmp>/test/parallel/test-debugger-extract-function-name.mjs:32
  assert.match(cli.output, /\[GeneratorFunction\]/);
         ^

Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (file://<tmp>/test/parallel/test-debugger-extract-function-name.mjs:15:3)

nanojs v0.1.0
````

### log-13

`parallel/test-debugger-heap-profiler.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/test/.tmp.0/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async waitInitialBreak (<tmp>/test/parallel/test-debugger-heap-profiler.js:23:7)

nanojs v0.1.0
````

### log-14

`parallel/test-debugger-help.mjs` · exit 1

````text
<tmp>/test/parallel/test-debugger-help.mjs:16
  assert.match(cli.output, /run, restart, r\s+/m);
         ^

Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (file://<tmp>/test/parallel/test-debugger-help.mjs:13:3)

nanojs v0.1.0
````

### log-15

`parallel/test-debugger-inspect-help-forwarding.mjs` · exit 1

````text
<tmp>/test/parallel/test-debugger-inspect-help-forwarding.mjs:20
    return cli.output;
               ^

Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async getEvaluatedArgv (file://<tmp>/test/parallel/test-debugger-inspect-help-forwarding.mjs:17:5)
    at async checkForwardedHelp (file://<tmp>/test/parallel/test-debugger-inspect-help-forwarding.mjs:27:18)
    at async <anonymous> (file://<tmp>/test/parallel/test-debugger-inspect-help-forwarding.mjs:33:1)

nanojs v0.1.0
````

### log-16

`parallel/test-debugger-inspect-help.js` · exit 1

````text
[process 3183]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3183]: --- stdout ---

[process 3183]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-inspect-help.js:26:3)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-17

`parallel/test-debugger-list.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (<tmp>/test/parallel/test-debugger-list.js:14:3)

nanojs v0.1.0
````

### log-18

`parallel/test-debugger-low-level.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async testDebuggerLowLevel (<tmp>/test/parallel/test-debugger-low-level.js:17:7)

nanojs v0.1.0
````

### log-19

`parallel/test-debugger-object-type-remote-object.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (<tmp>/test/parallel/test-debugger-object-type-remote-object.js:14:3)

nanojs v0.1.0
````

### log-20

`parallel/test-debugger-pid.js` · exit 1

````text
<tmp>/test/parallel/test-debugger-pid.js:29
  assert.strictEqual(line, 'Target process: 655555 doesn\'t exist.');
         ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
+ actual - expected

+ "nanojs: Error: Cannot find module '<tmp>/inspect'"
- "Target process: 655555 doesn't exist."

    at <tmp>/test/parallel/test-debugger-pid.js:29:10
    at <tmp>/test/common/index.js:481:15
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:282:40)
    at onData (<tmp>/test/parallel/test-debugger-pid.js:22:16)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:282:40)
    at addChunk (node:internal/stream/readable.js:509:16)
    at readableAddChunkPushByteMode (node:internal/stream/readable.js:461:5)
    at node:internal/stream/readable.js:344:11

nanojs v0.1.0
````

### log-21

`parallel/test-debugger-preserve-breaks.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (<tmp>/test/parallel/test-debugger-preserve-breaks.js:19:5)

nanojs v0.1.0
````

### log-22

`parallel/test-debugger-probe-activation.js` · exit 1

````text
<tmp>/test/parallel/test-debugger-probe-activation.js:36
    assert.strictEqual(code, 0);
           ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

1 !== 0

    at <tmp>/test/parallel/test-debugger-probe-activation.js:36:12

nanojs v0.1.0
````

### log-23

`parallel/test-debugger-probe-bound-never-hit.js` · exit 1

````text
[process 3219]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3219]: --- stdout ---

[process 3219]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-bound-never-hit.js:13:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-24

`parallel/test-debugger-probe-cond-invalid.js` · exit 1

````text
[process 3224]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3224]: --- stdout ---

[process 3224]: status = 1, signal = null
Error: - process terminated with status 1, expected 9
    at assertProbeCliError (<tmp>/test/common/debugger-probe.js:92:3)
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-cond-invalid.js:12:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-25

`parallel/test-debugger-probe-cond-max-hit.js` · exit 1

````text
[process 3229]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3229]: --- stdout ---

[process 3229]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-cond-max-hit.js:16:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-26

`parallel/test-debugger-probe-cond-shared.js` · exit 1

````text
[process 3235]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3235]: --- stdout ---

[process 3235]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-cond-shared.js:15:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-27

`parallel/test-debugger-probe-cond-throws.js` · exit 1

````text
[process 3242]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3242]: --- stdout ---

[process 3242]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-cond-throws.js:14:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-28

`parallel/test-debugger-probe-cond.js` · exit 1

````text
[process 3252]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3252]: --- stdout ---

[process 3252]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-cond.js:15:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-29

`parallel/test-debugger-probe-explicit-column.js` · exit 1

````text
[process 3247]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3247]: --- stdout ---

[process 3247]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-explicit-column.js:17:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-30

`parallel/test-debugger-probe-expression-throws.js` · exit 1

````text
[process 3248]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3248]: --- stdout ---

[process 3248]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-expression-throws.js:21:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-31

`parallel/test-debugger-probe-failure-hang-during-evaluate.js` · exit 1

````text
[process 3259]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3259]: --- stdout ---

[process 3259]: status = 1, signal = null
Error: - stdout did not match expectation, checker throws:
SyntaxError: Unexpected end of JSON input
    at <input>:1:1
    at parse (native)
    at assertProbeJson (<tmp>/test/common/debugger-probe.js:64:56)
    at stdout (<tmp>/test/parallel/test-debugger-probe-failure-hang-during-evaluate.js:31:5)
    at checkOutput (<tmp>/test/common/child_process.js:52:7)
    at expectSyncExit (<tmp>/test/common/child_process.js:129:32)
    at spawnSyncAndExit (<tmp>/test/common/child_process.js:143:10)
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-failure-hang-during-evaluate.js:22:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-failure-hang-during-evaluate.js:22:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-32

`parallel/test-debugger-probe-failure-process-exit.js` · exit 1

````text
[process 3263]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3263]: --- stdout ---

[process 3263]: status = 1, signal = null
Error: - stdout did not match expectation, checker throws:
SyntaxError: Unexpected end of JSON input
    at <input>:1:1
    at parse (native)
    at assertProbeJson (<tmp>/test/common/debugger-probe.js:64:56)
    at stdout (<tmp>/test/parallel/test-debugger-probe-failure-process-exit.js:25:5)
    at checkOutput (<tmp>/test/common/child_process.js:52:7)
    at expectSyncExit (<tmp>/test/common/child_process.js:129:32)
    at spawnSyncAndExit (<tmp>/test/common/child_process.js:143:10)
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-failure-process-exit.js:17:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-failure-process-exit.js:17:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-33

`parallel/test-debugger-probe-failure-resume.js` · exit 1

````text
[process 3270]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3270]: --- stdout ---

[process 3270]: status = 1, signal = null
Error: - stdout did not match expectation, checker throws:
SyntaxError: Unexpected end of JSON input
    at <input>:1:1
    at parse (native)
    at stdout (<tmp>/test/parallel/test-debugger-probe-failure-resume.js:42:25)
    at checkOutput (<tmp>/test/common/child_process.js:52:7)
    at expectSyncExit (<tmp>/test/common/child_process.js:129:32)
    at spawnSyncAndExit (<tmp>/test/common/child_process.js:143:10)
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-failure-resume.js:22:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-failure-resume.js:22:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-34

`parallel/test-debugger-probe-global-option-order.js` · exit 1

````text
[process 3285]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3285]: --- stdout ---

[process 3285]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-global-option-order.js:14:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-35

`parallel/test-debugger-probe-json-preview.js` · exit 1

````text
[process 3281]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3281]: --- stdout ---

[process 3281]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-json-preview.js:16:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-36

`parallel/test-debugger-probe-json-special-values.js` · exit 1

````text
[process 3277]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3277]: --- stdout ---

[process 3277]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-json-special-values.js:16:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-37

`parallel/test-debugger-probe-json.js` · exit 1

````text
[process 3289]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3289]: --- stdout ---

[process 3289]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-json.js:16:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-38

`parallel/test-debugger-probe-late-resolution.js` · exit 1

````text
[process 3299]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3299]: --- stdout ---

[process 3299]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-late-resolution.js:16:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-39

`parallel/test-debugger-probe-launch.js` · exit 1

````text
[process 3295]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3295]: --- stdout ---

[process 3295]: status = 1, signal = null
Error: - stderr did not match expectation, checker throws:
AssertionError [ERR_ASSERTION]: The input did not match the regular expression /bad option: --not-a-real-node-flag/. Input:

"nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'\n  code: 'MODULE_NOT_FOUND'"

    at stderr (<tmp>/test/parallel/test-debugger-probe-launch.js:24:12)
    at checkOutput (<tmp>/test/common/child_process.js:52:7)
    at expectSyncExit (<tmp>/test/common/child_process.js:122:32)
    at spawnSyncAndExit (<tmp>/test/common/child_process.js:143:10)
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-launch.js:13:1)
    at cjsEvaluate (node:internal/core.js:822:17) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: "nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'\n" +
    "  code: 'MODULE_NOT_FOUND'",
  expected: /bad option: --not-a-real-node-flag/,
  operator: 'match',
  diff: 'simple'
}
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-launch.js:13:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-40

`parallel/test-debugger-probe-max-hit-invalid.js` · exit 1

````text
[process 3307]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3307]: --- stdout ---

[process 3307]: status = 1, signal = null
Error: - process terminated with status 1, expected 9
    at assertProbeCliError (<tmp>/test/common/debugger-probe.js:92:3)
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-max-hit-invalid.js:13:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-41

`parallel/test-debugger-probe-max-hit-miss.js` · exit 1

````text
[process 3311]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3311]: --- stdout ---

[process 3311]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-max-hit-miss.js:13:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-42

`parallel/test-debugger-probe-max-hit-partial.js` · exit 1

````text
[process 3318]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3318]: --- stdout ---

[process 3318]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-max-hit-partial.js:15:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-43

`parallel/test-debugger-probe-max-hit-shared.js` · exit 1

````text
[process 3325]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3325]: --- stdout ---

[process 3325]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-max-hit-shared.js:15:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-44

`parallel/test-debugger-probe-max-hit-text.js` · exit 1

````text
[process 3317]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3317]: --- stdout ---

[process 3317]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-max-hit-text.js:14:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-45

`parallel/test-debugger-probe-max-hit.js` · exit 1

````text
[process 3329]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3329]: --- stdout ---

[process 3329]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-max-hit.js:15:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-46

`parallel/test-debugger-probe-miss.js` · exit 1

````text
[process 3336]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3336]: --- stdout ---

[process 3336]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-miss.js:12:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-47

`parallel/test-debugger-probe-missing-expr.js` · exit 1

````text
[process 3341]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3341]: --- stdout ---

[process 3341]: status = 1, signal = null
Error: - process terminated with status 1, expected 9
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-missing-expr.js:12:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-48

`parallel/test-debugger-probe-multi-location.js` · exit 1

````text
[process 3352]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3352]: --- stdout ---

[process 3352]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-multi-location.js:16:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-49

`parallel/test-debugger-probe-narrow-suffix.js` · exit 1

````text
[process 3345]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3345]: --- stdout ---

[process 3345]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-narrow-suffix.js:14:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-50

`parallel/test-debugger-probe-no-column-indent.js` · exit 1

````text
[process 3356]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3356]: --- stdout ---

[process 3356]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-no-column-indent.js:14:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-51

`parallel/test-debugger-probe-script-throws.js` · exit 1

````text
[process 3360]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3360]: --- stdout ---

[process 3360]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-script-throws.js:31:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-52

`parallel/test-debugger-probe-target-syntax-error.js` · exit 1

````text
[process 3370]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3370]: --- stdout ---

[process 3370]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-target-syntax-error.js:26:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-53

`parallel/test-debugger-probe-text-special-values.js` · exit 1

````text
[process 3365]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3365]: --- stdout ---

[process 3365]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-text-special-values.js:14:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-54

`parallel/test-debugger-probe-text.js` · exit 1

````text
[process 3377]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3377]: --- stdout ---

[process 3377]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-text.js:13:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-55

`parallel/test-debugger-probe-timeout.js` · exit 1

````text
[process 3382]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3382]: --- stdout ---

[process 3382]: status = 1, signal = null
Error: - stdout did not match expectation, checker throws:
SyntaxError: Unexpected end of JSON input
    at <input>:1:1
    at parse (native)
    at assertProbeJson (<tmp>/test/common/debugger-probe.js:64:56)
    at stdout (<tmp>/test/parallel/test-debugger-probe-timeout.js:24:5)
    at checkOutput (<tmp>/test/common/child_process.js:52:7)
    at expectSyncExit (<tmp>/test/common/child_process.js:129:32)
    at spawnSyncAndExit (<tmp>/test/common/child_process.js:143:10)
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-timeout.js:13:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-timeout.js:13:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-56

`parallel/test-debugger-probe-typescript.js` · exit 1

````text
[process 3386]: --- stderr ---
nanojs: Error: Cannot find module '<tmp>/test/fixtures/debugger/inspect'
  code: 'MODULE_NOT_FOUND'

[process 3386]: --- stdout ---

[process 3386]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-debugger-probe-typescript.js:14:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-57

`parallel/test-debugger-profile-command.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (<tmp>/test/parallel/test-debugger-profile-command.js:18:3)

nanojs v0.1.0
````

### log-58

`parallel/test-debugger-profile.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (<tmp>/test/parallel/test-debugger-profile.js:33:7)

nanojs v0.1.0
````

### log-59

`parallel/test-debugger-random-port.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)

nanojs v0.1.0
````

### log-60

`parallel/test-debugger-restart-message.js` · exit 1

````text
Error: Child exited, code 1 while waiting for / ok\n/; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async onWaitForInitialBreak (<tmp>/test/parallel/test-debugger-restart-message.js:23:7)

nanojs v0.1.0
````

### log-61

`parallel/test-debugger-run-after-quit-restart.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)

nanojs v0.1.0
````

### log-62

`parallel/test-debugger-sb-before-load.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (<tmp>/test/parallel/test-debugger-sb-before-load.js:23:3)

nanojs v0.1.0
````

### log-63

`parallel/test-debugger-scripts.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (<tmp>/test/parallel/test-debugger-scripts.js:18:7)

nanojs v0.1.0
````

### log-64

`parallel/test-debugger-set-context-line-number.mjs` · exit 1

````text
<tmp>/test/parallel/test-debugger-set-context-line-number.mjs:49
  onFatal(error);
  ^

Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (file://<tmp>/test/parallel/test-debugger-set-context-line-number.mjs:24:3)

nanojs v0.1.0
````

### log-65

`parallel/test-debugger-unavailable-port.js` · exit 1

````text
<tmp>/test/parallel/test-debugger-unavailable-port.js:29
    assert.ok(
           ^

AssertionError [ERR_ASSERTION]: Tells the user that the port wasn't available
    at <tmp>/test/parallel/test-debugger-unavailable-port.js:29:12

nanojs v0.1.0
````

### log-66

`parallel/test-debugger-use-strict.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)

nanojs v0.1.0
````

### log-67

`parallel/test-debugger-watch-validation.js` · exit 1

````text
Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (<tmp>/test/parallel/test-debugger-watch-validation.js:14:3)

nanojs v0.1.0
````

### log-68

`parallel/test-debugger-watchers.mjs` · exit 1

````text
<tmp>/test/parallel/test-debugger-watchers.mjs:55
  onFatal(error);
  ^

Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async Object.waitForInitialBreak (<tmp>/test/common/debugger.js:118:7)
    at async <anonymous> (file://<tmp>/test/parallel/test-debugger-watchers.mjs:19:3)

nanojs v0.1.0
````

### log-69

`parallel/test-debugger-websocket-secret-mismatch.js` · exit 1

````text
<tmp>/test/parallel/test-debugger-websocket-secret-mismatch.js:49
    assert.match(stderr, /\bWebSocket secret mismatch\b/);
           ^

AssertionError [ERR_ASSERTION]: The input did not match the regular expression /\bWebSocket secret mismatch\b/. Input:

"nanojs: Error: Cannot find module '<tmp>/inspect'\n  code: 'MODULE_NOT_FOUND'\n"

    at <tmp>/test/parallel/test-debugger-websocket-secret-mismatch.js:49:12
    at <tmp>/test/common/index.js:481:15
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:282:40)
    at node:internal/child_process/spawn.js:493:19

nanojs v0.1.0
````

### log-70

`parallel/test-disable-sigusr1.js` · TAP failure

````text
AssertionError [ERR_ASSERTION]: function should not have been called at <tmp>/test/parallel/test-disable-sigusr1.js:15
called with arguments: '<repo>/target/release/nanojs: bad option: --disable-sigusr1'
    at mustNotCall (<tmp>/test/common/index.js:539:12)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:282:40)
    at onStderrLine (<tmp>/test/common/inspector-helper.js:399:10)
    at <anonymous> (<tmp>/test/common/inspector-helper.js:367:25)
    at <anonymous> (<tmp>/test/common/inspector-helper.js:44:7)
    at invokeListener (node:internal/events.js:241:28)
TAP version 13
not ok 1 - should not attach a debugger with SIGUSR1
  ---
  message: "Promise resolution is still pending at exit"
  stack: |-
        at pendingAtExit (njs:internal/node/test.js:1135:27)
        at wrapper (njs:internal/node/events.js:113:24)
        at invokeListener (njs:internal/node/events.js:241:28)
        at emit (njs:internal/node/events.js:285:52)
        at exit (njs:internal/node/process.js:818:21)
        at tearDown (<tmp>/test/common/inspector-helper.js:52:13)
        at invokeListener (njs:internal/node/events.js:241:28)
        at emit (njs:internal/node/events.js:282:40)
        at emitUnhandledRejection (njs:internal/node/process.js:895:29)
        at rejection (njs:internal/node/async_hooks.js:143:16)

  ...
1..1
# tests 1
# suites 0
# pass 0
# fail 1
# cancelled 0
# skipped 0
# todo 0
# duration_ms 12.810
1
````

### log-77

`parallel/test-heap-prof-exec-argv.js` · exit 1

````text
[process 5046]: --- stderr ---
<tmp>/test/fixtures/workload/allocation-worker-argv.js:5
new Worker(path.join(__dirname, 'allocation.js'), {
^

Error: Initiated Worker with invalid execArgv flags: --heap-prof
    at new Worker (node:internal/worker_threads.js:563:27)
    at Object.<anonymous> (<tmp>/test/fixtures/workload/allocation-worker-argv.js:5:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  code: 'ERR_WORKER_INVALID_EXEC_ARGV'
}

nanojs v0.1.0

[process 5046]: --- stdout ---

[process 5046]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-heap-prof-exec-argv.js:23:29)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-78

`parallel/test-inspector-async-hook-setup-at-inspect-brk.js` · exit 1

````text
[test] Connecting to a child Node process
[test] Testing /json/list
[err] <repo>/target/release/nanojs: bad option: --inspect-brk
[err]
Mismatched noop function calls. Expected exactly 1, actual 0.
    at mustCall (<tmp>/test/common/index.js:439:10)
    at Object.<anonymous> (<tmp>/test/parallel/test-inspector-async-hook-setup-at-inspect-brk.js:52:24)
    at cjsEvaluate (njs:internal/core.js:822:17)
    at cjsExecuteEntry (njs:internal/core.js:939:12)
````

### log-79

`parallel/test-inspector-async-stack-traces-promise-then.js` · exit 1

````text
[test] Connecting to a child Node process
[test] Testing /json/list
[err] <repo>/target/release/nanojs: bad option: --inspect-brk
[err]
Mismatched noop function calls. Expected exactly 1, actual 0.
    at mustCall (<tmp>/test/common/index.js:439:10)
    at Object.<anonymous> (<tmp>/test/parallel/test-inspector-async-stack-traces-promise-then.js:74:24)
    at cjsEvaluate (njs:internal/core.js:822:17)
    at cjsExecuteEntry (njs:internal/core.js:939:12)
````

### log-80

`parallel/test-inspector-async-stack-traces-set-interval.js` · exit 1

````text
[test] Connecting to a child Node process
[test] Testing /json/list
[err] <repo>/target/release/nanojs: bad option: --inspect-brk
[err]
Mismatched noop function calls. Expected exactly 1, actual 0.
    at mustCall (<tmp>/test/common/index.js:439:10)
    at Object.<anonymous> (<tmp>/test/parallel/test-inspector-async-stack-traces-set-interval.js:50:24)
    at cjsEvaluate (njs:internal/core.js:822:17)
    at cjsExecuteEntry (njs:internal/core.js:939:12)
````

### log-81

`parallel/test-inspector-break-e.js` · exit 1

````text
[test] Connecting to a child Node process
[test] Testing /json/list
[err] <repo>/target/release/nanojs: bad option: --inspect-brk
[err]
Mismatched noop function calls. Expected exactly 1, actual 0.
    at mustCall (<tmp>/test/common/index.js:439:10)
    at Object.<anonymous> (<tmp>/test/parallel/test-inspector-break-e.js:24:24)
    at cjsEvaluate (njs:internal/core.js:822:17)
    at cjsExecuteEntry (njs:internal/core.js:939:12)
````

### log-82

`parallel/test-inspector-inspect-brk-node.js` · exit 1

````text
[test] Connecting to a child Node process
[test] Testing /json/list
[err] <repo>/target/release/nanojs: bad option: --inspect-brk-node
[err]
Mismatched noop function calls. Expected exactly 1, actual 0.
    at mustCall (<tmp>/test/common/index.js:439:10)
    at Object.<anonymous> (<tmp>/test/parallel/test-inspector-inspect-brk-node.js:31:23)
    at cjsEvaluate (njs:internal/core.js:822:17)
    at cjsExecuteEntry (njs:internal/core.js:939:12)
````

### log-83

`parallel/test-inspector-open-coverage.js` · exit 1

````text
node:assert:39
  throw new AssertionError(obj);
  ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

1 !== 0

    at Object.<anonymous> (<tmp>/test/parallel/test-inspector-open-coverage.js:21:8)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: 1,
  expected: 0,
  operator: 'strictEqual',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-84

`parallel/test-inspector-reported-host.js` · exit 1

````text
[test] Testing /json
[err] <repo>/target/release/nanojs: bad option: --inspect-brk
[err]
Mismatched noop function calls. Expected exactly 1, actual 0.
    at mustCall (<tmp>/test/common/index.js:439:10)
    at Object.<anonymous> (<tmp>/test/parallel/test-inspector-reported-host.js:19:20)
    at cjsEvaluate (njs:internal/core.js:822:17)
    at cjsExecuteEntry (njs:internal/core.js:939:12)
````

### log-85

`parallel/test-inspector-stress-http.js` · exit 1

````text
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/list
[test] Testing /json/lis
````

复跑补充摘录

````text
[err] <repo>/target/release/nanojs: bad option: --inspect-brk
````

### log-104

`parallel/test-runner-coverage-default-exclusion.mjs` · TAP failure

````text
[process 9978]: --- stderr ---
<repo>/target/release/nanojs: bad option: --experimental-test-coverage

[process 9978]: --- stdout ---

[process 9978]: status = 9, signal = null
[process 9995]: --- stderr ---
<repo>/target/release/nanojs: bad option: --no-experimental-strip-types

[process 9995]: --- stdout ---

[process 9995]: status = 9, signal = null
[process 9999]: --- stderr ---
<repo>/target/release/nanojs: bad option: --experimental-test-coverage

[process 9999]: --- stdout ---

[process 9999]: status = 9, signal = null
[process 10011]: --- stderr ---
<repo>/target/release/nanojs: bad option: --no-experimental-strip-types

[process 10011]: --- stdout ---

[process 10011]: status = 9, signal = null
TAP version 13
not ok 1 - should override default exclusion setting --test-coverage-exclude
  ---
  message: "- process terminated with status 9, expected 0"
  stack: |-
        at <anonymous> (<tmp>/test/parallel/test-runner-coverage-default-exclusion.mjs:60:5)
        at runBody (njs:internal/node/test.js:569:44)
        at runWithPlan (njs:internal/node/test.js:589:11)
        at invokeTest (njs:internal/node/test.js:608:71)
        at <anonymous> (njs:internal/node/test.js:733:49)
        at run (njs:internal/node/async_hooks.js:281:20)
        at trackActivity (njs:internal/node/test/activity.js:29:31)
        at executeBody (njs:internal/node/test.js:733:19)
        at <anonymous> (njs:internal/node/test.js:690:37)
        at run (njs:internal/node/async_hooks.js:281:20)

  ...
not ok 2 - should exclude test files from coverage by default
  ---
  message: "- process terminated with status 9, expected 0"
  stack: |-
        at <anonymous> (<tmp>/test/parallel/test-runner-coverage-default-exclusion.mjs:76:5)
        at runBody (njs:internal/node/test.js:569:44)
        at runWithPlan (njs:internal/node/test.js:589:11)
        at invokeTest (njs:internal/node/test.js:608:
````

复跑补充摘录

````text
<repo>/target/release/nanojs: bad option: --experimental-test-coverage
<repo>/target/release/nanojs: bad option: --no-experimental-strip-types
not ok 1 - should override default exclusion setting --test-coverage-exclude
not ok 2 - should exclude test files from coverage by default
not ok 3 - should exclude ts test files
not ok 4 - should exclude dotfile test files from coverage by default
not ok 5 - test runner coverage default exclusion
````

### log-105

`parallel/test-runner-coverage-isolation-none-api.mjs` · TAP failure

````text
(node:10040) Warning: coverage could not be collected: the V8 inspector is unavailable
(Use `nanojs --trace-warnings ...` to show where the warning was created)
(node:10040) Warning: coverage could not be collected: the V8 inspector is unavailable
TAP version 13
not ok 1 - reports src coverage and excludes test files by default (isolation=none)
  ---
  message: "test:coverage event must fire"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: test:coverage event must fire
        at <anonymous> (<tmp>/test/parallel/test-runner-coverage-isolation-none-api.mjs:43:14)
        at processTicksAndRejections (njs:internal/node/process.js:871:20)
  ...
not ok 2 - reports src coverage and excludes test files by default (isolation=process)
  ---
  message: "test:coverage event must fire"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: test:coverage event must fire
        at <anonymous> (<tmp>/test/parallel/test-runner-coverage-isolation-none-api.mjs:43:14)
        at processTicksAndRejections (njs:internal/node/process.js:871:20)
  ...
not ok 3 - is idempotent when --experimental-test-coverage is also passed
  ---
  message: "exited with 9\nstderr: <repo>/target/release/nanojs: bad option: --experimental-test-coverage\n\nstdout: \n\n9 !== 0\n"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: exited with 9
    stderr: <repo>/target/release/nanojs: bad option: --experimental-test-coverage

    stdout:

    9 !== 0

        at <anonymous> (<tmp>/test/parallel/test-runner-coverage-isolation-none-api.mjs:65:12)
        at runBody (njs:internal/node/test.js:569:44)
        at runWithPlan (njs:internal/node/test.js:589:11)
        at invokeTest (njs:internal/node/test.js:608:71)
        at <anonymous> (njs:internal/node/test.js:733:49)
        at run (njs:internal/node/async_hooks.js:281:20)
        at trackActiv
````

复跑补充摘录

````text
not ok 1 - reports src coverage and excludes test files by default (isolation=none)
not ok 2 - reports src coverage and excludes test files by default (isolation=process)
not ok 3 - is idempotent when --experimental-test-coverage is also passed
  message: "exited with 9\nstderr: <repo>/target/release/nanojs: bad option: --experimental-test-coverage\n\nstdout: \n\n9 !== 0\n"
    stderr: <repo>/target/release/nanojs: bad option: --experimental-test-coverage
not ok 4 - run() coverage with isolation: none
````

### log-107

`parallel/test-runner-coverage-thresholds.js` · TAP failure

````text
[process 10152]: --- stderr ---
<repo>/target/release/nanojs: bad option: --experimental-test-coverage

[process 10152]: --- stdout ---

[process 10152]: status = 9, signal = null
[process 10230]: --- stderr ---
<repo>/target/release/nanojs: bad option: --experimental-test-coverage

[process 10230]: --- stdout ---

[process 10230]: status = 9, signal = null
[process 10312]: --- stderr ---
<repo>/target/release/nanojs: bad option: --experimental-test-coverage

[process 10312]: --- stdout ---

[process 10312]: status = 9, signal = null
TAP version 13
not ok 1 - test passing --test-coverage-lines
  ---
  message: "The expression evaluated to a falsy value:\n\n  assert(stdout.includes(getTapCoverageFixtureReport()))\n"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value:

      assert(stdout.includes(getTapCoverageFixtureReport()))

        at <anonymous> (<tmp>/test/parallel/test-runner-coverage-thresholds.js:72:5)
        at runBody (njs:internal/node/test.js:569:44)
        at runWithPlan (njs:internal/node/test.js:589:11)
        at invokeTest (njs:internal/node/test.js:608:71)
        at <anonymous> (njs:internal/node/test.js:733:49)
        at run (njs:internal/node/async_hooks.js:281:20)
  ...
not ok 2 - test passing --test-coverage-lines with custom reporter
  ---
  message: "Unexpected end of JSON input"
  stack: |-
        at <input>:1:1
        at parse (native)
        at <anonymous> (<tmp>/test/parallel/test-runner-coverage-thresholds.js:88:25)
        at runBody (njs:internal/node/test.js:569:44)
        at runWithPlan (njs:internal/node/test.js:589:11)
        at invokeTest (njs:internal/node/test.js:608:71)
        at <anonymous> (njs:internal/node/test.js:733:49)
        at run (njs:internal/node/async_hooks.js:281:20)
        at trackActivity (njs:internal/node/test/activity.js:29:31)
        at executeBod
````

复跑补充摘录

````text
<repo>/target/release/nanojs: bad option: --experimental-test-coverage
not ok 1 - test passing --test-coverage-lines
not ok 2 - test passing --test-coverage-lines with custom reporter
not ok 3 - test failing --test-coverage-lines with red color
not ok 4 - test failing --test-coverage-lines
not ok 5 - test failing --test-coverage-lines with custom reporter
not ok 6 - test out-of-range --test-coverage-lines (too high)
  message: "The input did not match the regular expression /The value of \"--test-coverage-lines/. Input:\n\n'<repo>/target/release/nanojs: bad option: --experimental-test-coverage\\n'\n"
    '<repo>/target/release/nanojs: bad option: --experimental-test-coverage\n'
not ok 7 - test out-of-range --test-coverage-lines (too low)
not ok 8 - test failing --test-coverage-lines with dot reporter
not ok 9 - test passing --test-coverage-functions
not ok 10 - test passing --test-coverage-functions with custom reporter
not ok 11 - test failing --test-coverage-functions with red color
not ok 12 - test failing --test-coverage-functions
not ok 13 - test failing --test-coverage-functions with custom reporter
not ok 14 - test out-of-range --test-coverage-functions (too high)
  message: "The input did not match the regular expression /The value of \"--
````

### log-108

`parallel/test-runner-coverage.js` · TAP failure

````text
TAP version 13
ok 1 - handles the inspector not being available
  ---
  duration_ms: 0.688
  ...
ok 2 - test coverage report
  ---
  duration_ms: 1.480
  ...
not ok 3 - coverage is reported and dumped to NODE_V8_COVERAGE if present
  ---
  message: "status: 9\nsignal: null\nstdout:\n\nstderr:\n<repo>/target/release/nanojs: bad option: --experimental-test-coverage\n"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: status: 9
    signal: null
    stdout:

    stderr:
    <repo>/target/release/nanojs: bad option: --experimental-test-coverage

        at assertIncludesReport (<tmp>/test/parallel/test-runner-coverage.js:90:3)
        at <anonymous> (<tmp>/test/parallel/test-runner-coverage.js:132:5)
        at runBody (njs:internal/node/test.js:569:44)
        at runWithPlan (njs:internal/node/test.js:589:11)
        at invokeTest (njs:internal/node/test.js:608:71)
        at <anonymous> (njs:internal/node/test.js:733:49)
  ...
not ok 4 - coverage is reported without NODE_V8_COVERAGE present
  ---
  message: "status: 9\nsignal: null\nstdout:\n\nstderr:\n<repo>/target/release/nanojs: bad option: --experimental-test-coverage\n"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: status: 9
    signal: null
    stdout:

    stderr:
    <repo>/target/release/nanojs: bad option: --experimental-test-coverage

        at assertIncludesReport (<tmp>/test/parallel/test-runner-coverage.js:90:3)
        at <anonymous> (<tmp>/test/parallel/test-runner-coverage.js:150:5)
        at runBody (njs:internal/node/test.js:569:44)
        at runWithPlan (njs:internal/node/test.js:589:11)
        at invokeTest (njs:internal/node/test.js:608:71)
        at <anonymous> (njs:internal/node/test.js:733:49)
  ...
not ok 5 - test tap coverage reporter
  ---
  message: "status: 9\nsignal: null\nstdout:\n\nstd
````

复跑补充摘录

````text
not ok 3 - coverage is reported and dumped to NODE_V8_COVERAGE if present
  message: "status: 9\nsignal: null\nstdout:\n\nstderr:\n<repo>/target/release/nanojs: bad option: --experimental-test-coverage\n"
    <repo>/target/release/nanojs: bad option: --experimental-test-coverage
not ok 4 - coverage is reported without NODE_V8_COVERAGE present
not ok 5 - test tap coverage reporter
not ok 6 - coverage is reported and dumped to NODE_V8_COVERAGE if present
not ok 7 - coverage is reported without NODE_V8_COVERAGE present
not ok 8 - test spec coverage reporter
not ok 9 - single process coverage is the same with --test
  message: "Expected values to be strictly equal:\n+ actual - expected\n\n+ '<repo>/target/release/nanojs: bad option: --experimental-test-coverage\\n'\n- ''\n"
    + '<repo>/target/release/nanojs: bad option: --experimental-test-coverage\n'
not ok 10 - coverage is combined for multiple processes
not ok 12 - coverage reports on lines, functions, and branches
not ok 13 - coverage with ESM hook - source irrelevant
not ok 14 - coverage with ESM hook - source transpiled
not ok 15 - coverage with excluded files
not ok 16 - coverage with included files
not ok 17 - coverage with included and excluded files
not ok 18 - coverage does not
````

### log-111

`parallel/test-runner-run-coverage.mjs` · TAP failure

````text
(node:10860) Warning: coverage could not be collected: the V8 inspector is unavailable
(Use `nanojs --trace-warnings ...` to show where the warning was created)
(node:10860) Warning: coverage could not be collected: the V8 inspector is unavailable
(node:10860) Warning: coverage could not be collected: the V8 inspector is unavailable
(node:10860) Warning: coverage could not be collected: the V8 inspector is unavailable
(node:10860) Warning: coverage could not be collected: the V8 inspector is unavailable
TAP version 13
ok 1 - should only allow boolean in options.coverage
  ---
  duration_ms: 1.511
  ...
ok 2 - should only allow string|string[] in options.coverageExcludeGlobs
  ---
  duration_ms: 1.137
  ...
ok 3 - should only allow string|string[] in options.coverageIncludeGlobs
  ---
  duration_ms: 0.796
  ...
ok 4 - should only allow an int within range in options.lineCoverage
  ---
  duration_ms: 1.051
  ...
ok 5 - should only allow an int within range in options.branchCoverage
  ---
  duration_ms: 0.851
  ...
ok 6 - should only allow an int within range in options.functionCoverage
  ---
  duration_ms: 0.959
  ...
ok 7 - validation
  ---
  duration_ms: 7.552
  ...
ok 8 - should run with coverage
  ---
  duration_ms: 59.056
  ...
ok 9 - should run with coverage and exclude by glob
  ---
  duration_ms: 55.352
  ...
ok 10 - should run with coverage and include by glob
  ---
  duration_ms: 61.320
  ...
ok 11 - should run while including and excluding globs
  ---
  duration_ms: 60.337
  ...
not ok 12 - should run with coverage and fail when below line threshold
  ---
  message: "Expected values to be strictly deep-equal:\n+ actual - expected\n\n+ []\n- [\n-   'branch',\n-   'function',\n-   'line'\n- ]\n"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
    + actual - expected

    + []
    - [
    -   'branch',
    -   'function',
    -   'line'
    - ]

        at <anonymous> (<tmp>/
````

复跑补充摘录

````text
not ok 12 - should run with coverage and fail when below line threshold
not ok 13 - run with coverage
not ok 14 - require('node:test').run coverage settings
````

### log-113

`parallel/test-source-map-enable.js` · exit 1

````text
node:assert:39
  throw new AssertionError(obj);
  ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
+ actual - expected

+ '(node:12001) Warning: The inspector is disabled, coverage could not be collected\n' +
+   '(Use `nanojs --trace-warnings ...` to show where the warning was created)\n'
- ''

    at Object.<anonymous> (<tmp>/test/parallel/test-source-map-enable.js:32:10)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: '(node:12001) Warning: The inspector is disabled, coverage could not be collected\n' +
    '(Use `nanojs --trace-warnings ...` to show where the warning was created)\n',
  expected: '',
  operator: 'strictEqual',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-114

`parallel/test-tls-certificate-compression.js` · exit 1

````text
node:tls:20
    throw codedError(
    ^

Error [ERR_NANOJS_UNSUPPORTED]: OpenSSL certificate compression discovery is unavailable
    at codedError (node:internal/errors.js:17:33)
    at getCertificateCompressionAlgorithms (node:internal/tls.js:20:11)
    at Object.<anonymous> (<tmp>/test/parallel/test-tls-certificate-compression.js:11:27)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  code: 'ERR_NANOJS_UNSUPPORTED'
}

nanojs v0.1.0
````

### log-117

`parallel/test-v8-collect-gc-profile-exit-before-stop.js` · exit 1

````text
node:v8:596
    constructor() {
        ^

Error [ERR_NANOJS_UNSUPPORTED]: QuickJS GC event profiling is unavailable
    at codedError (node:internal/errors.js:17:33)
    at new GCProfiler (node:internal/v8.js:596:15)
    at Object.<anonymous> (<tmp>/test/parallel/test-v8-collect-gc-profile-exit-before-stop.js:7:20)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  code: 'ERR_NANOJS_UNSUPPORTED'
}

nanojs v0.1.0
````

### log-118

`parallel/test-v8-collect-gc-profile-using.js` · exit 1

````text
node:v8:596
    constructor() {
        ^

Error [ERR_NANOJS_UNSUPPORTED]: QuickJS GC event profiling is unavailable
    at codedError (node:internal/errors.js:17:33)
    at new GCProfiler (node:internal/v8.js:596:15)
    at Object.<anonymous> (<tmp>/test/parallel/test-v8-collect-gc-profile-using.js:8:20)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  code: 'ERR_NANOJS_UNSUPPORTED'
}

nanojs v0.1.0
````

### log-119

`parallel/test-v8-coverage.js` · exit 1

````text
node:assert:39
  throw new AssertionError(obj);
  ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
+ actual - expected

+ '(node:13549) Warning: The inspector is disabled, coverage could not be collected\n' +
+   '(Use `nanojs --trace-warnings ...` to show where the warning was created)\n'
- ''

    at Object.<anonymous> (<tmp>/test/parallel/test-v8-coverage.js:29:10)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: '(node:13549) Warning: The inspector is disabled, coverage could not be collected\n' +
    '(Use `nanojs --trace-warnings ...` to show where the warning was created)\n',
  expected: '',
  operator: 'strictEqual',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-120

`parallel/test-v8-stop-coverage.js` · exit 1

````text
[process 13553]: --- stderr ---
nanojs: Error: v8.stopCoverage() is not supported by nanojs: QuickJS does not collect V8 block coverage
    at coverageUnsupported (node:internal/v8.js:569:23)
    at stopCoverage (node:internal/v8.js:587:12)
    at Object.<anonymous> (<tmp>/test/fixtures/v8-coverage/stop-coverage.js:3:4)
    at cjsEvaluate (njs:internal/core.js:822:17)
    at _compile (node:internal/compat_module.js:163:12)
    at compileJavaScript (node:internal/compat_module.js:1153:12)
    at load (node:internal/compat_module.js:185:5)
    at <anonymous> (node:internal/compat_module.js:1104:55)
    at cjsLoadResolved (njs:internal/core.js:886:29)
    at load (njs:internal/core.js:751:16)


[process 13553]: --- stdout ---

[process 13553]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-v8-stop-coverage.js:16:21)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-121

`parallel/test-v8-take-coverage.js` · exit 1

````text
[process 13566]: --- stderr ---
(node:13566) Warning: The inspector is disabled, coverage could not be collected
(Use `nanojs --trace-warnings ...` to show where the warning was created)
node:v8:576
        throw error;
        ^

Error: v8.takeCoverage() is not supported by nanojs: QuickJS does not collect V8 block coverage
    at coverageUnsupported (node:internal/v8.js:569:23)
    at takeCoverage (node:internal/v8.js:583:12)
    at <tmp>/test/fixtures/v8-coverage/take-coverage.js:5:6
    at run (node:internal/async_hooks.js:66:24)
    at runResource (node:internal/async_context.js:24:18)
    at <anonymous> (node:internal/timer_refs.js:183:13) {
  code: 'ERR_NANOJS_UNSUPPORTED'
}

nanojs v0.1.0

[process 13566]: --- stdout ---

[process 13566]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/parallel/test-v8-take-coverage.js:16:21)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-129

`parallel/test-worker-heap-statistics.js` · exit 1

````text
nanojs: Uncaught exception in a Promise job:
Error [ERR_INSPECTOR_NOT_AVAILABLE]: Cross-thread inspection is not available in QuickJS
    at codedError (node:internal/errors.js:17:33)
    at unavailable (node:internal/inspector/index.js:13:11)
    at connectToMainThread (node:internal/inspector/index.js:53:9)
    at Object.<anonymous> (<tmp>/test/fixtures/worker-name.js:8:9)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  code: 'ERR_INSPECTOR_NOT_AVAILABLE'
}
````

### log-130

`parallel/test-worker-name.js` · exit 1

````text
nanojs: Uncaught exception in a Promise job:
Error [ERR_INSPECTOR_NOT_AVAILABLE]: Cross-thread inspection is not available in QuickJS
    at codedError (node:internal/errors.js:17:33)
    at unavailable (node:internal/inspector/index.js:13:11)
    at connectToMainThread (node:internal/inspector/index.js:53:9)
    at Object.<anonymous> (<tmp>/test/fixtures/worker-name.js:8:9)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  code: 'ERR_INSPECTOR_NOT_AVAILABLE'
}
````

### log-132

`sequential/test-cpu-prof-worker-argv.js` · exit 1

````text
[process 15331]: --- stderr ---
<tmp>/test/fixtures/workload/fibonacci-worker-argv.js:5
new Worker(path.join(__dirname, 'fibonacci.js'), {
^

Error: Initiated Worker with invalid execArgv flags: --cpu-prof
    at new Worker (node:internal/worker_threads.js:563:27)
    at Object.<anonymous> (<tmp>/test/fixtures/workload/fibonacci-worker-argv.js:5:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  code: 'ERR_WORKER_INVALID_EXEC_ARGV'
}

nanojs v0.1.0

[process 15331]: --- stdout ---

[process 15331]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at Object.<anonymous> (<tmp>/test/sequential/test-cpu-prof-worker-argv.js:22:29)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-133

`sequential/test-debug-prompt.js` · exit 1

````text
<tmp>/test/sequential/test-debug-prompt.js:37
        reject(new Error(
               ^

Error: Debugger exited before showing the prompt (code 1, signal null); output:
    at <tmp>/test/sequential/test-debug-prompt.js:37:16
    at <tmp>/test/common/index.js:481:15
    at wrapper (node:internal/events.js:113:24)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:282:40)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async <anonymous> (<tmp>/test/sequential/test-debug-prompt.js:19:3)

nanojs v0.1.0
````

### log-134

`sequential/test-debugger-custom-port.js` · exit 1

````text
<tmp>/test/sequential/test-debugger-custom-port.js:26
    assert.strictEqual(code, 0);
           ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

1 !== 0

    at <tmp>/test/sequential/test-debugger-custom-port.js:26:12

nanojs v0.1.0
````

### log-135

`sequential/test-debugger-invalid-args.js` · exit 1

````text
<tmp>/test/sequential/test-debugger-invalid-args.js:14
  assert.strictEqual(code, 9);
         ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

1 !== 9

    at <tmp>/test/sequential/test-debugger-invalid-args.js:14:10

nanojs v0.1.0
````

### log-136

`sequential/test-debugger-launch.mjs` · exit 1

````text
node:assert:39
  throw new AssertionError(obj);
  ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

1 !== 0

    at <anonymous> (file://<tmp>/test/sequential/test-debugger-launch.mjs:36:10) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: 1,
  expected: 0,
  operator: 'strictEqual',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-137

`sequential/test-debugger-pid.js` · exit 1

````text
Error: Child exited, code 1 while waiting for />\s+$/; found: undefined
 STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'
  code: 'MODULE_NOT_FOUND'

    at onChildClose (<tmp>/test/common/debugger.js:90:18)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at node:internal/child_process/spawn.js:308:35
    at run (node:internal/async_hooks.js:66:24)
    at node:internal/async_hooks.js:108:24
    at async <anonymous> (<tmp>/test/sequential/test-debugger-pid.js:23:5)

nanojs v0.1.0
````

### log-138

`sequential/test-debugger-quit-after-exit.js` · exit 1

````text
AssertionError [ERR_ASSERTION]: The input did not match the regular expression /Child exited while waiting/. Input:

"Error: Child exited, code 1 while waiting for />\\s+$/; found: undefined\n STDERR: nanojs: Error: Cannot find module '<tmp>/inspect'\n  code: 'MODULE_NOT_FOUND'\n"

    at rejects (node:internal/assert/exceptions.js:165:5)

nanojs v0.1.0
````

### log-140

`sequential/test-without-async-context-frame.mjs` · exit 1

````text
[00:00|%   0|+   0|-   0]: release test-async-local-storage-args

[00:00|%   0|+   0|-   0]: release test-async-local-storage-async-await

[00:00|%   0|+   0|-   0]: release test-async-local-storage-async-functions

[00:00|%   0|+   0|-   0]: release test-async-local-storage-bind

[00:00|%   0|+   0|-   0]: release test-async-local-storage-contexts

[00:00|%   0|+   0|-   0]: release test-async-local-storage-deep-stack

[00:00|%   0|+   0|-   0]: release test-async-local-storage-dgram

[00:00|%   0|+   0|-   0]: release test-async-local-storage-enable-disable

[00:00|%   0|+   0|-   0]: release test-async-local-storage-enter-with

[00:00|%   0|+   0|-   0]: release test-async-local-storage-enter-with

[00:00|%   0|+   0|-   0]: release test-async-local-storage-errors

[00:00|%   0|+   0|-   0]: release test-async-local-storage-exit-does-not-l...

[00:00|%   0|+   0|-   0]: release test-async-local-storage-gcable

[00:00|%   0|+   0|-   0]: release test-async-local-storage-http

[00:00|%   0|+   0|-   0]: release test-
````

复跑补充摘录

````text
=== release test-async-local-storage-gcable ===
Path: async-hooks/test-async-local-storage-gcable
<repo>/target/release/nanojs: bad option: --expose-internals
````

### log-141

`wasi/test-wasi-pthread.js` · exit 1

````text
Testing with --turbo-fast-api-calls: --target=wasm32-wasip1-threads pthread
[process 16113]: --- stderr ---
(node:16113) ExperimentalWarning: WASI is an experimental feature and might change at any time
(Use `nanojs --trace-warnings ...` to show where the warning was created)
Error: Initiated Worker with invalid execArgv flags: --experimental-wasi-unstable-preview1
    at new Worker (node:internal/worker_threads.js:563:27)
    at spawn (<tmp>/test/fixtures/wasi-preview-1.js:84:22)
    at thread-spawn (<tmp>/test/fixtures/wasi-preview-1.js:165:18)
    at execute (node:internal/wasm.js:309:60)
    at 11 (node:internal/wasm.js:334:28)
    at start (node:internal/wasi.js:114:21)
    at <tmp>/test/fixtures/wasi-preview-1.js:194:20

nanojs v0.1.0

[process 16113]: --- stdout ---

[process 16113]: status = 1, signal = null
Error: - process terminated with status 1, expected 0
    at testWasiPreview1 (<tmp>/test/common/wasi.js:18:3)
    at Object.<anonymous> (<tmp>/test/wasi/test-wasi-pthread.js:7:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-1

`parallel/test-assert-deep.js` · TAP failure

````text
TAP version 13
ok 1 - deepEqual
  ---
  duration_ms: 1.613
  ...
ok 2 - loose deepEqual
  ---
  duration_ms: 2.985
  ...
ok 3 - date
  ---
  duration_ms: 1.857
  ...
ok 4 - regexp
  ---
  duration_ms: 1.581
  ...
ok 5 - deepEqual should pass for these weird cases
  ---
  duration_ms: 33.352
  ...
ok 6 - es6 Maps and Sets
  ---
  duration_ms: 118.365
  ...
ok 7 - GH-6416. Make sure circular refs do not throw
  ---
  duration_ms: 3.197
  ...
ok 8 - GH-14441. Circular structures should be consistent
  ---
  duration_ms: 3.446
  ...
ok 9 - deepStrictEqual handles shared expected array elements after cycle detection
  ---
  duration_ms: 0.528
  ...
ok 10 - deepStrictEqual handles cross-root aliases after cycle detection
  ---
  duration_ms: 0.320
  ...
ok 11 - Ensure reflexivity of deepEqual with `arguments` objects.
  ---
  duration_ms: 10.831
  ...
ok 12 - More checking that arguments objects are handled correctly
  ---
  duration_ms: 3.632
  ...
ok 13 - Handle sparse arrays
  ---
  duration_ms: 7.031
  ...
ok 14 - Handle sets and maps with mixed keys
  ---
  duration_ms: 9.485
  ...
ok 15 - Handle different error messages
  ---
  duration_ms: 2.017
  ...
ok 16 - Handle NaN
  ---
  duration_ms: 0.299
  ...
ok 17 - Handle boxed primitives
  ---
  duration_ms: 8.143
  ...
ok 18 - Minus zero
  ---
  duration_ms: 0.635
  ...
ok 19 - Handle symbols (enumerable only)
  ---
  duration_ms: 5.375
  ...
ok 20 - Additional tests
  ---
  duration_ms: 9.019
  ...
ok 21 - Having the same number of owned properties && the same set of keys
  ---
  duration_ms: 1.827
  ...
ok 22 - Having an identical prototype property
  ---
  duration_ms: 1.315
  ...
ok 23 - Primitives
  ---
  duration_ms: 30.872
  ...
ok 24 - Additional tests
  ---
  duration_ms: 3.770
  ...
ok 25 - Having the same number of owned properties && the same set of keys
  ---
  duration_ms: 1.190
  ...
ok 26 - Prototype check
  ---
  duration_ms: 1.394
  ...
ok 27 - Check extra properties on errors
  ---
  duration_ms: 1.
````

复跑补充摘录

````text
not ok 28 - Check proxies
````

### log-2

`parallel/test-buffer-constants.js` · exit 1

````text
<tmp>/test/parallel/test-buffer-constants.js:11
assert.throws(() => ' '.repeat(MAX_STRING_LENGTH + 1),
                        ^

AssertionError [ERR_ASSERTION]: The input did not match the regular expression /^RangeError: Invalid string length$/. Input:

'RangeError: invalid string length'

    at Object.<anonymous> (<tmp>/test/parallel/test-buffer-constants.js:11:8)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: RangeError: invalid string length
      at repeat (native)
      at <anonymous> (<tmp>/test/parallel/test-buffer-constants.js:11:25)
      at capture (njs:internal/node/assert/exceptions.js:126:9)
      at throws (njs:internal/node/assert/exceptions.js:159:27)
      at Object.<anonymous> (<tmp>/test/parallel/test-buffer-constants.js:11:8)
      at cjsEvaluate (njs:internal/core.js:822:17)
      at cjsExecuteEntry (njs:internal/core.js:939:12),
  expected: /^RangeError: Invalid string length$/,
  operator: 'throws',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-3

`parallel/test-cli-eval.js` · exit 1

````text
nanojs: Uncaught exception in a Promise job:
The expression evaluated to a falsy value:

  assert.ok(stderr.indexOf('SyntaxError: Unexpected end of input') > 0)

AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value:

  assert.ok(stderr.indexOf('SyntaxError: Unexpected end of input') > 0)

    at <anonymous> (<tmp>/test/parallel/test-cli-eval.js:273:12)
    at <anonymous> (<tmp>/test/common/index.js:481:15)
    at <anonymous> (node:internal/child_process/exec.js:64:9)
    at wrapper (node:internal/events.js:113:24)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:282:40) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: false,
  expected: true,
  operator: '==',
  diff: 'simple'
}
````

### log-71

`parallel/test-error-reporting.js` · exit 1

````text
nanojs: Uncaught exception in a Promise job:
The input did not match the regular expression /throw {\r?\n\^\r?\n{ toString: \[Function: toString] }\r?\n\r?\nNode\.js \S+\r?\n$/. Input:

'\n<tmp>/test/fixtures/throws_error7.js:1\nthrow {\n^\n{ toString: [Function: toString] }\n\nnanojs v0.1.0\n'

AssertionError [ERR_ASSERTION]: The input did not match the regular expression /throw {\r?\n\^\r?\n{ toString: \[Function: toString] }\r?\n\r?\nNode\.js \S+\r?\n$/. Input:

'\n<tmp>/test/fixtures/throws_error7.js:1\nthrow {\n^\n{ toString: [Function: toString] }\n\nnanojs v0.1.0\n'

    at <anonymous> (<tmp>/test/parallel/test-error-reporting.js:86:10)
    at <anonymous> (<tmp>/test/common/index.js:481:15)
    at <anonymous> (<tmp>/test/parallel/test-error-reporting.js:39:5)
    at <anonymous> (<tmp>/test/common/index.js:481:15)
    at <anonymous> (node:internal/child_process/exec.js:64:9)
    at wrapper (node:internal/events.js:113:24) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: '\n' +
    '<tmp>/test/fixtures/throws_error7.js:1\n' +
    'throw {\n' +
    '^\n' +
    '{ toString: [Function: toString] }\n' +
    '\n' +
    'nanojs v0.1.0\n',
  expected: /throw {\r?\n\^\r?\n{ toString: \[Function: toString] }\r?\n\r?\nNode\.js \S+\r?\n$/,
  operator: 'match',
  diff: 'simple'
}
````

### log-74

`parallel/test-force-repl.js` · exit 1

````text
node:assert:39
  throw new AssertionError(obj);
  ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
+ actual - expected

+ 'Welcome to nanojs v0.1.0.\nType ".help" for more information.\n> '
- 'Welcome to Node.js v24.24.0.\nType ".help" for more information.\n> '

    at <tmp>/test/parallel/test-force-repl.js:18:10
    at <tmp>/test/common/index.js:481:15
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:282:40)
    at endReadableNT (node:internal/stream/readable.js:1688:16)
    at process.processTicksAndRejections (node:internal/std_api.js:291:47) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: 'Welcome to nanojs v0.1.0.\nType ".help" for more information.\n> ',
  expected: 'Welcome to Node.js v24.24.0.\nType ".help" for more information.\n> ',
  operator: 'strictEqual',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-76

`parallel/test-fs-rmSync-special-char-additional-error.js` · exit 1

````text
<tmp>/test/parallel/test-fs-rmSync-special-char-additional-error.js:64
    fs.chmodSync(dirPath, 0o755); // Restore full permissions to the directory
       ^

Error: ENOENT: no such file or directory, chmod '<tmp>/test/.tmp.0/速_dir'
    at chmodSync (node:internal/fs/sync.js:286:14)
    at Object.<anonymous> (<tmp>/test/parallel/test-fs-rmSync-special-char-additional-error.js:64:8)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  code: 'ENOENT'
}

nanojs v0.1.0
````

### log-86

`parallel/test-module-version.js` · exit 1

````text
node:assert:26
    throw failure(this, value, true, "==", message, generated);
    ^

AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value:

  assert(Object.hasOwn(process.config.variables, 'node_module_version'))

    at Object.<anonymous> (<tmp>/test/parallel/test-module-version.js:6:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: false,
  expected: true,
  operator: '==',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-87

`parallel/test-net-socket-connect-without-cb.js` · exit 1

````text
node:dns:92
        throw dnsError(info);
        ^

Error: getaddrinfo ENOTFOUND localhost
    at dnsError (node:internal/dns.js:75:19)
    at nativePromise (node:internal/dns.js:92:15)
    at async resolve (node:internal/net/address.js:123:21)
    at async connectTCP (node:internal/net/address.js:169:23) {
  code: 'ENOTFOUND'
}
Emitted 'error' event on Socket instance at:
    at emit (node:internal/net/socket.js:547:22)
    at emitErrorNT (node:internal/stream/destroy.js:153:10)
    at emitErrorCloseNT (node:internal/stream/destroy.js:116:9)
    at process.processTicksAndRejections (node:internal/std_api.js:291:47)

nanojs v0.1.0
````

### log-88

`parallel/test-node-output-console.mjs` · TAP failure

````text
TAP version 13
ok 1 - console/2100bytes.js
  ---
  duration_ms: 145.612
  ...
ok 2 - console/console_low_stack_space.js
  ---
  duration_ms: 186.177
  ...
ok 3 - console/console.js
  ---
  duration_ms: 324.253
  ...
ok 4 - console/hello_world.js
  ---
  duration_ms: 248.191
  ...
not ok 5 - console/stack_overflow.js
  ---
  message: "Expected values to be strictly equal:\n+ actual - expected\n\n  'before\\n' +\n    '<project-root>/test/fixtures/console/stack_overflow.js:39\\n' +\n    'JSON.stringify(array);\\n' +\n    '     ^\\n' +\n    '\\n' +\n    '[RangeError: Maximum call stack size exceeded]\\n' +\n    '\\n' +\n+   'nanojs v0.1.0\\n'\n-   'Node.js <node-version>\\n'\n"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
    + actual - expected

      'before\n' +
        '<project-root>/test/fixtures/console/stack_overflow.js:39\n' +
        'JSON.stringify(array);\n' +
        '     ^\n' +
        '\n' +
        '[RangeError: Maximum call stack size exceeded]\n' +
        '\n' +
    +   'nanojs v0.1.0\n'
    -   'Node.js <node-version>\n'

        at assertSnapshot (<tmp>/test/common/assertSnapshot.js:173:12)
  ...
not ok 6 - console output
1..6
# tests 5
# suites 1
# pass 4
# fail 1
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1281.114
````

### log-89

`parallel/test-node-output-errors.mjs` · TAP failure

````text
TAP version 13
ok 1 - errors/async_error_eval_cjs.js
  ---
  duration_ms: 268.751
  ...
ok 2 - errors/async_error_eval_esm.js
  ---
  duration_ms: 279.928
  ...
ok 3 - errors/async_error_microtask_main.js
  ---
  duration_ms: 150.769
  ...
ok 4 - errors/async_error_nexttick_main.js
  ---
  duration_ms: 209.986
  ...
ok 5 - errors/async_error_sync_main.js
  ---
  duration_ms: 134.306
  ...
not ok 6 - errors/core_line_numbers.js
  ---
  message: "Expected values to be strictly equal:\n+ actual - expected\n... Skipped lines\n\n  'node:punycode:<line>\\n' +\n    '\\tthrow new RangeError(errors[type]);\\n' +\n    '\\t^\\n' +\n    '\\n' +\n    'RangeError: Invalid input\\n' +\n...\n    '\\n' +\n+   'nanojs v0.1.0\\n'\n-   'Node.js <node-version>\\n'\n"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
    + actual - expected
    ... Skipped lines

      'node:punycode:<line>\n' +
        '\tthrow new RangeError(errors[type]);\n' +
        '\t^\n' +
        '\n' +
        'RangeError: Invalid input\n' +
    ...
        '\n' +
    +   'nanojs v0.1.0\n'
    -   'Node.js <node-version>\n'

        at assertSnapshot (<tmp>/test/common/assertSnapshot.js:173:12)
  ...
ok 7 - errors/async_error_sync_esm.mjs
  ---
  duration_ms: 226.811
  ...
ok 8 - errors/test-no-extra-info-on-fatal-exception.js
  ---
  duration_ms: 125.497
  ...
not ok 9 - errors/error_aggregateTwoErrors.js
  ---
  message: "Expected values to be strictly equal:\n+ actual - expected\n\n+ '<repo>/target/release/nanojs: bad option: --expose-internals\\n'\n- '<project-root>/test/fixtures/errors/error_aggregateTwoErrors.js:15\\n' +\n-   'throw aggregateTwoErrors(err, originalError);\\n' +\n-   '^\\n' +\n-   '\\n' +\n-   'AggregateError: original\\n' +\n-   '    at Object.<anonymous> (<project-root>/test/fixtures/errors/error_aggregateTwoErrors.js:15:7) {\\n' +\n-   \"  code: 'ERR0',\\n\" +\n-   '  [errors]: [\\n' +\
````

复跑补充摘录

````text
not ok 6 - errors/core_line_numbers.js
not ok 9 - errors/error_aggregateTwoErrors.js
  message: "Expected values to be strictly equal:\n+ actual - expected\n\n+ '<repo>/target/release/nanojs: bad option: --expose-internals\\n'\n- '<project-root>/test/fixtures/errors/error_aggregateTwoErrors.js:15\\n' +\n-   'throw aggregateTwoErrors(err, originalError);\\n' +\n-   '^\\n' +\n-   '\\n' +\n-   'AggregateError: original\\n' +\n-   '    at Object.<anonymous> (<project-root>/test/fixtures/errors/error_aggregateTwoErrors.js:15:7) {\\n' +\n-   \"  code: 'ERR0',\\n\" +\n-   '  [errors]: [\\n' +\n-   '    Error: original\\n' +\n-   '        at Object.<anonymous> (<project-root>/test/fixtures/errors/error_aggregateTwoErrors.js:9:23) {\\n' +\n-   \"      code: 'ERR0'\\n\" +\n-   '    },\\n' +\n-   '    Error: second error\\n' +\n-   '        at Object.<anonymous> (<project-root>/test/fixtures/errors/error_aggregateTwoErrors.js:10:13) {\\n' +\n-   \"      code: 'ERR1'\\n\" +\n-   '    }\\n' +\n-   '  ]\\n' +\n-   '}\\n' +\n-   '\\n' +\n-   'Node.js <node-version>\\n'\n"
    + '<repo>/target/release/nanojs: bad option: --expose-internals\n'
not ok 10 - errors/error_exit.js
not ok 11 - errors/error_with_nul.js
not ok 12 - errors/events_unhandled_error_common_trace.js
not o
````

### log-90

`parallel/test-node-output-sourcemaps.mjs` · TAP failure

````text
TAP version 13
ok 1 - source-map/output/source_map_assert_source_line.ts # SKIP
ok 2 - source-map/output/source_map_disabled_by_api.js
  ---
  duration_ms: 174.424
  ...
ok 3 - source-map/output/source_map_disabled_by_process_api.js
  ---
  duration_ms: 178.897
  ...
ok 4 - source-map/output/source_map_enabled_by_api.js
  ---
  duration_ms: 176.922
  ...
ok 5 - source-map/output/source_map_enabled_by_api_node_modules.js
  ---
  duration_ms: 162.677
  ...
ok 6 - source-map/output/source_map_enabled_by_process_api.js
  ---
  duration_ms: 214.161
  ...
not ok 7 - source-map/output/source_map_enclosing_function.js
  ---
  message: "Expected values to be strictly equal:\n+ actual - expected\n... Skipped lines\n\n  '<project-root>/test/fixtures/source-map/enclosing-call-site.js:26\\n' +\n    '  throw err\\n' +\n    '  ^\\n' +\n    '\\n' +\n    'Error: an error!\\n' +\n...\n    '\\n' +\n+   'nanojs v0.1.0\\n'\n-   'Node.js <node-version>\\n'\n"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
    + actual - expected
    ... Skipped lines

      '<project-root>/test/fixtures/source-map/enclosing-call-site.js:26\n' +
        '  throw err\n' +
        '  ^\n' +
        '\n' +
        'Error: an error!\n' +
    ...
        '\n' +
    +   'nanojs v0.1.0\n'
    -   'Node.js <node-version>\n'

        at assertSnapshot (<tmp>/test/common/assertSnapshot.js:173:12)
  ...
not ok 8 - source-map/output/source_map_eval.js
  ---
  message: "Expected values to be strictly equal:\n+ actual - expected\n... Skipped lines\n\n  '<project-root>/synthesized/workspace/tabs-source-url.coffee:26\\n' +\n    '\\talert \"I knew it!\"\\n' +\n    '\\t^\\n' +\n    '\\n' +\n    'ReferenceError: alert is not defined\\n' +\n...\n    '\\n' +\n+   'nanojs v0.1.0\\n'\n-   'Node.js <node-version>\\n'\n"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
    + ac
````

复跑补充摘录

````text
not ok 7 - source-map/output/source_map_enclosing_function.js
not ok 8 - source-map/output/source_map_eval.js
not ok 9 - source-map/output/source_map_no_source_file.js
not ok 11 - source-map/output/source_map_reference_error_tabs.js
not ok 13 - source-map/output/source_map_throw_async_stack_trace.mjs
not ok 16 - source-map/output/source_map_throw_construct.mjs
not ok 17 - source-map/output/source_map_throw_first_tick.js
not ok 18 - source-map/output/source_map_throw_icu.js
not ok 19 - source-map/output/source_map_throw_set_immediate.js
not ok 20 - sourcemaps output
````

### log-91

`parallel/test-node-output-vm.mjs` · TAP failure

````text
TAP version 13
ok 1 - vm/vm_caught_custom_runtime_error.js
  ---
  duration_ms: 143.042
  ...
not ok 2 - vm/vm_display_runtime_error.js
  ---
  message: "Expected values to be strictly equal:\n+ actual - expected\n... Skipped lines\n\n  'beginning\\n' +\n    'test.vm:1\\n' +\n    'throw new Error(\"boo!\")\\n' +\n    '^\\n' +\n    '\\n' +\n...\n    '\\n' +\n+   'nanojs v0.1.0\\n'\n-   'Node.js <node-version>\\n'\n"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
    + actual - expected
    ... Skipped lines

      'beginning\n' +
        'test.vm:1\n' +
        'throw new Error("boo!")\n' +
        '^\n' +
        '\n' +
    ...
        '\n' +
    +   'nanojs v0.1.0\n'
    -   'Node.js <node-version>\n'

        at assertSnapshot (<tmp>/test/common/assertSnapshot.js:173:12)
  ...
not ok 3 - vm/vm_display_syntax_error.js
  ---
  message: "Expected values to be strictly equal:\n+ actual - expected\n\n  'beginning\\n' +\n    'foo.vm:1\\n' +\n    'var 4;\\n' +\n    '    ^\\n' +\n    '\\n' +\n+   'SyntaxError: variable name expected\\n' +\n-   'SyntaxError: Unexpected number\\n' +\n    '    at <node-internal-frames>\\n' +\n    '    at Object.<anonymous> (<project-root>/test/fixtures/vm/vm_display_syntax_error.js:31:6)\\n' +\n    'test.vm:1\\n' +\n    'var 5;\\n' +\n    '    ^\\n' +\n    '\\n' +\n+   'SyntaxError: variable name expected\\n' +\n-   'SyntaxError: Unexpected number\\n' +\n    '    at <node-internal-frames>\\n' +\n    '    at Object.<anonymous> (<project-root>/test/fixtures/vm/vm_display_syntax_error.js:36:4)\\n' +\n    '\\n' +\n+   'nanojs v0.1.0\\n'\n-   'Node.js <node-version>\\n'\n"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
    + actual - expected

      'beginning\n' +
        'foo.vm:1\n' +
        'var 4;\n' +
        '    ^\n' +
        '\n' +
    +   'SyntaxError: variable name expected\n
````

复跑补充摘录

````text
not ok 2 - vm/vm_display_runtime_error.js
not ok 3 - vm/vm_display_syntax_error.js
not ok 4 - vm/vm_dont_display_runtime_error.js
not ok 5 - vm/vm_dont_display_syntax_error.js
not ok 6 - vm output
````

### log-93

`parallel/test-process-exit-code-validation.js` · exit 1

````text
<tmp>/test/parallel/test-process-exit-code-validation.js:114
    assert.throws(() => (process.exitCode = arg.code), new RegExp(arg.pattern));
                                          ^

AssertionError [ERR_ASSERTION]: The input did not match the regular expression /Cannot delete property 'exitCode' of #<process>/. Input:

'TypeError: could not delete property'

    at Object.<anonymous> (<tmp>/test/parallel/test-process-exit-code-validation.js:121:10)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: TypeError: could not delete property
      at <anonymous> (<tmp>/test/parallel/test-process-exit-code-validation.js:122:12)
      at capture (njs:internal/node/assert/exceptions.js:126:9)
      at throws (njs:internal/node/assert/exceptions.js:159:27)
      at Object.<anonymous> (<tmp>/test/parallel/test-process-exit-code-validation.js:121:10)
      at cjsEvaluate (njs:internal/core.js:822:17)
      at cjsExecuteEntry (njs:internal/core.js:939:12),
  expected: /Cannot delete property 'exitCode' of #<process>/,
  operator: 'throws',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-94

`parallel/test-process-release.js` · exit 1

````text
node:assert:39
  throw new AssertionError(obj);
  ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

'nanojs' !== 'node'

    at Object.<anonymous> (<tmp>/test/parallel/test-process-release.js:8:8)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: 'nanojs',
  expected: 'node',
  operator: 'strictEqual',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-95

`parallel/test-process-versions.js` · exit 1

````text
node:assert:39
  throw new AssertionError(obj);
  ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
+ actual - expected

  [
    'node',
-   'acorn',
-   'ada',
-   'ares',
    'brotli',
    'cldr',
    'icu',
+   'nanojs',
-   'llhttp',
-   'merve',
-   'modules',
-   'napi',
-   'nbytes',
-   'ncrypto',
    'nghttp2',
-   'nghttp3',
-   'ngtcp2',
    'openssl',
-   'simdjson',
-   'simdutf',
    'sqlite',
    'tz',
    'unicode',
-   'uv',
-   'uvwasi',
-   'v8',
-   'zlib',
    'zstd'
  ]

    at Object.<anonymous> (<tmp>/test/parallel/test-process-versions.js:64:8)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: [Array],
  expected: [Array],
  operator: 'deepStrictEqual',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-103

`parallel/test-repl-unsafe-array-iteration.js` · exit 1

````text
<tmp>/test/parallel/test-repl-unsafe-array-iteration.js:42
      assert.match(data.toString('utf8'), expectedOutput)
             ^

AssertionError [ERR_ASSERTION]: The input did not match the regular expression /Uncaught TypeError: \[3,2,1\] is not iterable/. Input:

'Uncaught TypeError: value is not iterable\n> '

    at <tmp>/test/parallel/test-repl-unsafe-array-iteration.js:42:14
    at <tmp>/test/common/index.js:481:15
    at wrapper (node:internal/events.js:113:24)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:285:52)
    at addChunk (node:internal/stream/readable.js:509:16)

nanojs v0.1.0
````

### log-109

`parallel/test-runner-mocking.js` · TAP failure

````text
TAP version 13
ok 1 - spies on a function
  ---
  duration_ms: 0.261
  ...
ok 2 - spies on a bound function
  ---
  duration_ms: 0.170
  ...
ok 3 - spies on a constructor
  ---
  duration_ms: 0.113
  ...
ok 4 - a no-op spy function is created by default
  ---
  duration_ms: 0.086
  ...
ok 5 - internal no-op function can be reused
  ---
  duration_ms: 0.092
  ...
ok 6 - functions can be mocked multiple times at once
  ---
  duration_ms: 0.090
  ...
ok 7 - internal no-op function can be reused as methods
  ---
  duration_ms: 0.152
  ...
ok 8 - methods can be mocked multiple times but not at the same time
  ---
  duration_ms: 0.128
  ...
ok 9 - spies on an object method
  ---
  duration_ms: 0.155
  ...
ok 10 - spies on a getter
  ---
  duration_ms: 0.145
  ...
ok 11 - spies on a setter
  ---
  duration_ms: 0.124
  ...
ok 12 - spy functions can be bound
  ---
  duration_ms: 0.228
  ...
ok 13 - mocks prototype methods on an instance
  ---
  duration_ms: 0.229
  ...
ok 14 - spies on async static class methods
  ---
  duration_ms: 3.203
  ...
ok 15 - given null to a mock.method it throws an invalid argument error
  ---
  duration_ms: 0.190
  ...
ok 16 - it should throw given an inexistent property on a object instance
  ---
  duration_ms: 0.207
  ...
ok 17 - spy functions can be used on classes inheritance
  ---
  duration_ms: 0.148
  ...
ok 18 - spy functions don't affect the prototype chain
  ---
  duration_ms: 0.190
  ...
ok 19 - mocked functions report thrown errors
  ---
  duration_ms: 0.166
  ...
ok 20 - mocked constructors report thrown errors
  ---
  duration_ms: 0.393
  ...
ok 21 - mocks a function
  ---
  duration_ms: 0.209
  ...
not ok 22 - mocks a constructor
  ---
  message: "The input did not match the regular expression /TypeError: Cannot read private member #privateValue /. Input:\n\n\"TypeError: private class field '#privateValue' does not exist\"\n"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: The input did not match the regular
````

复跑补充摘录

````text
not ok 22 - mocks a constructor
````

### log-110

`parallel/test-runner-no-isolation-load-error.js` · exit 1

````text
AssertionError [ERR_ASSERTION]: The input did not match the regular expression /TypeError: Cannot read properties of null/. Input:

"TypeError: cannot read property 'x' of null"

    at <anonymous> (<tmp>/test/parallel/test-runner-no-isolation-load-error.js:19:10)
    at <anonymous> (<tmp>/test/common/index.js:481:15)
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:282:40)
    at push (node:internal/test/events.js:79:12)
    at reporterEvent (node:internal/test.js:1447:16) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: "TypeError: cannot read property 'x' of null",
  expected: /TypeError: Cannot read properties of null/,
  operator: 'match',
  diff: 'simple'
}
Emitted 'error' event on TestsStream instance at:
    at emitErrorNT (node:internal/stream/destroy.js:153:10)
    at emitErrorCloseNT (node:internal/stream/destroy.js:116:9)
    at process.processTicksAndRejections (node:internal/std_api.js:291:47)

nanojs v0.1.0
````

### log-123

`parallel/test-vm-global-non-writable-properties.js` · exit 1

````text
node:vm:105
        throw error;
        ^

AssertionError [ERR_ASSERTION]: The input did not match the regular expression /Cannot assign to read only property 'x'/. Input:

'TypeError: proxy: cannot set property'

    at Object.<anonymous> (<tmp>/test/parallel/test-vm-global-non-writable-properties.js:13:8)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: TypeError: proxy: cannot set property { stack: 'evalmachine.<anonymous>:1\n"use strict"; x = 0\n              ^\n\nTypeError: proxy: cannot set property\n    at evalmachine.<anonymous>:1:15\n    at execute (node:internal/vm.js:45:22)\n    at runInContext (node:internal/vm.js:116:12)\n    at <anonymous> (<tmp>/test/parallel/test-vm-global-non-writable-properties.js:13:24)\n    at capture (node:internal/assert/exceptions.js:126:9)\n    at throws (node:internal/assert/exceptions.js:159:27)\n    at Object.<anonymous> (<tmp>/test/parallel/test-vm-global-non-writable-properties.js:13:8)\n    at cjsEvaluate (node:internal/core.js:822:17)\n    at cjsExecuteEntry (node:internal/core.js:939:12)' },
  expected: /Cannot assign to read only property 'x'/,
  operator: 'throws',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-124

`parallel/test-vm-global-property-interceptors.js` · exit 1

````text
node:vm:105
        throw error;
        ^

AssertionError [ERR_ASSERTION]: The input did not match the regular expression /TypeError: Cannot redefine property: f/. Input:

'TypeError: property is not configurable'

    at Object.<anonymous> (<tmp>/test/parallel/test-vm-global-property-interceptors.js:126:8)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: TypeError: property is not configurable { stack: "evalmachine.<anonymous>:3\nObject.defineProperty(this, 'f', { value: 'newF' });\n       ^\n\nTypeError: property is not configurable\n    at defineProperty (native)\n    at evalmachine.<anonymous>:3:8\n    at execute (node:internal/vm.js:45:22)\n    at runInContext (node:internal/vm.js:116:12)\n    at <anonymous> (<tmp>/test/parallel/test-vm-global-property-interceptors.js:126:24)\n    at capture (node:internal/assert/exceptions.js:126:9)\n    at throws (node:internal/assert/exceptions.js:159:27)\n    at Object.<anonymous> (<tmp>/test/parallel/test-vm-global-property-interceptors.js:126:8)\n    at cjsEvaluate (node:internal/core.js:822:17)\n    at cjsExecuteEntry (node:internal/core.js:939:12)" },
  expected: /TypeError: Cannot redefine property: f/,
  operator: 'throws',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-125

`parallel/test-vm-global-setter.js` · exit 1

````text
<tmp>/test/parallel/test-vm-global-setter.js:149
      throw new Error('setter called');
      ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
+ actual - expected

  Comparison {
+   message: 'proxy: cannot set property',
-   message: 'Cannot redefine property: nonWritableProp',
    name: 'TypeError'
  }

    at Object.<anonymous> (<tmp>/test/parallel/test-vm-global-setter.js:115:8)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: TypeError: proxy: cannot set property
      at <anonymous> (<tmp>/test/parallel/test-vm-global-setter.js:116:45)
      at capture (njs:internal/node/assert/exceptions.js:126:9)
      at throws (njs:internal/node/assert/exceptions.js:159:27)
      at Object.<anonymous> (<tmp>/test/parallel/test-vm-global-setter.js:115:8)
      at cjsEvaluate (njs:internal/core.js:822:17)
      at cjsExecuteEntry (njs:internal/core.js:939:12),
  expected: TypeError: Cannot redefine property: nonWritableProp
      at Object.<anonymous> (<tmp>/test/parallel/test-vm-global-setter.js:117:3)
      at cjsEvaluate (njs:internal/core.js:822:17)
      at cjsExecuteEntry (njs:internal/core.js:939:12),
  operator: 'throws',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-126

`parallel/test-vm-strict-assign.js` · exit 1

````text
node:vm:105
        throw error;
        ^

AssertionError [ERR_ASSERTION]: The input did not match the regular expression /Cannot assign to read only property 'x'/. Input:

'TypeError: proxy: cannot set property'

    at Object.<anonymous> (<tmp>/test/parallel/test-vm-strict-assign.js:18:8)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: TypeError: proxy: cannot set property { stack: 'evalmachine.<anonymous>:1\n"use strict"; x = 0\n              ^\n\nTypeError: proxy: cannot set property\n    at evalmachine.<anonymous>:1:15\n    at execute (node:internal/vm.js:45:22)\n    at runInContext (node:internal/vm.js:116:12)\n    at <anonymous> (<tmp>/test/parallel/test-vm-strict-assign.js:18:24)\n    at capture (node:internal/assert/exceptions.js:126:9)\n    at throws (node:internal/assert/exceptions.js:159:27)\n    at Object.<anonymous> (<tmp>/test/parallel/test-vm-strict-assign.js:18:8)\n    at cjsEvaluate (node:internal/core.js:822:17)\n    at cjsExecuteEntry (node:internal/core.js:939:12)' },
  expected: /Cannot assign to read only property 'x'/,
  operator: 'throws',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-127

`parallel/test-vm-syntax-error-stderr.js` · exit 1

````text
<tmp>/test/parallel/test-vm-syntax-error-stderr.js:24
  assert.match(output, /Invalid left-hand side expression in prefix operation/);
         ^

AssertionError [ERR_ASSERTION]: The input did not match the regular expression /Invalid left-hand side expression in prefix operation/. Input:

'node:path:819\n                throw error;\n                ^\n\n<tmp>/test/fixtures/keys/rsa_cert.crt:1\n-----BEGIN CERTIFICATE-----\n           ^\n\nSyntaxError: invalid increment/decrement operand\n    at <tmp>/test/fixtures/keys/rsa_cert.crt:1:12\n    at cjsEvaluate (node:internal/core.js:796:36)\n    at _compile (node:internal/compat_module.js:163:12)\n    at compileJavaScript (node:internal/compat_module.js:1153:12)\n    at load (node:internal/compat_module.js:185:5)\n    at node:internal/compat_module.js:1104:55\n    at cjsLoadResolved (node:internal/core.js:886:29)\n    at load (node:internal/core.js:751:16)\n    at require (node:internal/core.js:762:15)\n    at Object.<anonymous> ([eval]:1:1)\n\nnanojs v0.1.0\n'

    at <tmp>/test/parallel/test-vm-syntax-error-stderr.js:24:10
    at <tmp>/test/common/index.js:481:15
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:282:40)
    at endReadableNT (node:internal/stream/readable.js:1688:16)
    at process.processTicksAndRejections (node:internal/std_api.js:291:47) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: 'node:path:819\n' +
    '                throw error;\n' +
    '                ^\n' +
    '\n' +
    '<tmp>/test/fixtures/keys/rsa_cert.crt:1\n' +
    '-----BEGIN CERTIFICATE-----\n' +
    '           ^\n' +
    '\n' +
    'SyntaxError: invalid increment/decrement operand\n' +
    '    at <tmp>/test/fixtures/keys/rsa_cert.crt:1:12\n' +
    '...',
  expected: /Invalid left-hand side expression in prefix
````

### log-128

`parallel/test-worker-eval-typescript.js` · TAP failure

````text
TAP version 13
ok 1 - Worker eval module typescript without input-type # SKIP
ok 2 - Worker eval module typescript with --input-type=module-typescript # SKIP
ok 3 - Worker eval module typescript with --input-type=commonjs-typescript # SKIP
not ok 4 - Worker eval module typescript with --input-type=module
  ---
  message: "The input did not match the regular expression /Missing initializer in const declaration/. Input:\n\n'missing initializer for variable'\n"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: The input did not match the regular expression /Missing initializer in const declaration/. Input:

    'missing initializer for variable'

        at <anonymous> (<tmp>/test/parallel/test-worker-eval-typescript.js:49:10)
  ...
ok 5 - Worker eval commonjs typescript without input-type # SKIP
ok 6 - Worker eval commonjs typescript with --input-type=commonjs-typescript # SKIP
ok 7 - Worker eval commonjs typescript with --input-type=module-typescript # SKIP
1..7
# tests 7
# suites 0
# pass 0
# fail 1
# cancelled 0
# skipped 6
# todo 0
# duration_ms 42.677
````

### log-131

`sequential/test-buffer-creation-regression.js` · exit 1

````text
<tmp>/test/sequential/test-buffer-creation-regression.js:33
  throw e;
  ^

RangeError: invalid array buffer length
    at new ArrayBuffer (native)
    at Object.<anonymous> (<tmp>/test/sequential/test-buffer-creation-regression.js:29:17)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-139

`sequential/test-watch-mode-restart-esm-loading-error.mjs` · exit 1

````text
<tmp>/test/sequential/test-watch-mode-restart-esm-loading-error.mjs:135
  assert.deepStrictEqual(stdout3, [
         ^

AssertionError [ERR_ASSERTION]: The input did not match the regular expression /SyntaxError: Invalid or unexpected token/. Input:

'nanojs: SyntaxError: unexpected end of string\n    at <tmp>/test/.tmp.0/0.mjs:1:13\n\n'

    at <anonymous> (file://<tmp>/test/sequential/test-watch-mode-restart-esm-loading-error.mjs:121:10) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: 'nanojs: SyntaxError: unexpected end of string\n' +
    '    at <tmp>/test/.tmp.0/0.mjs:1:13\n' +
    '\n',
  expected: /SyntaxError: Invalid or unexpected token/,
  operator: 'match',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-72

`parallel/test-fastutf8stream-flush-sync.js` · exit 1

````text
<tmp>/test/parallel/test-fastutf8stream-flush-sync.js:61
        throw err;
        ^

Error: EAGAIN
    at <tmp>/test/parallel/test-fastutf8stream-flush-sync.js:59:21
    at <tmp>/test/common/index.js:481:15
    at #flushSyncUtf8Bufs (node:internal/fs/utf8_stream.js:751:32)
    at #flushSyncUtf8 (node:internal/fs/utf8_stream.js:730:18)
    at node:internal/fs/utf8_stream.js:169:49
    at flushSync (node:internal/fs/utf8_stream.js:219:21)
    at <tmp>/test/parallel/test-fastutf8stream-flush-sync.js:77:12
    at <tmp>/test/common/index.js:481:15
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:282:40) {
  code: 'EAGAIN'
}

nanojs v0.1.0
````

### log-73

`parallel/test-fastutf8stream-retry.js` · exit 1

````text
<tmp>/test/parallel/test-fastutf8stream-retry.js:43
          throw err;
          ^

Error: EAGAIN
    at runTests (<tmp>/test/parallel/test-fastutf8stream-retry.js:37:17)
    at Object.<anonymous> (<tmp>/test/parallel/test-fastutf8stream-retry.js:28:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  code: 'EAGAIN'
}
Emitted 'error' event on Utf8Stream instance at:
    at #release (node:internal/fs/utf8_stream.js:381:22)
    at #actualWriteUtf8 (node:internal/fs/utf8_stream.js:647:22)
    at node:internal/fs/utf8_stream.js:170:51
    at #writeUtf8 (node:internal/fs/utf8_stream.js:944:18)
    at node:internal/fs/utf8_stream.js:167:45
    at write (node:internal/fs/utf8_stream.js:211:21)
    at <tmp>/test/parallel/test-fastutf8stream-retry.js:67:24
    at <tmp>/test/common/index.js:481:15
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:282:40)

nanojs v0.1.0
````

### log-92

`parallel/test-permission-fs-read-entrypoint.js` · exit 1

````text
node:assert:39
  throw new AssertionError(obj);
  ^

AssertionError [ERR_ASSERTION]:  Error: nanojs: cannot make an empty path absolute


1 !== 0

    at <tmp>/test/parallel/test-permission-fs-read-entrypoint.js:37:10
    at forEach (native)
    at Object.<anonymous> (<tmp>/test/parallel/test-permission-fs-read-entrypoint.js:27:3)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: false,
  code: 'ERR_ASSERTION',
  actual: 1,
  expected: 0,
  operator: 'strictEqual',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-96

`parallel/test-repl-custom-eval-previews.js` · TAP failure

````text
TAP version 13
ok 1 - doesn't show previews by default
  ---
  duration_ms: 4.997
  ...
not ok 2 - does show previews if `preview` is set to `true`
  ---
  message: "The \"string\" argument must be of type string. Received type undefined (undefined)"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: The "string" argument must be of type string. Received type undefined (undefined)
        at <anonymous> (<tmp>/test/parallel/test-repl-custom-eval-previews.js:67:12)
  ...
not ok 3 - with previews
1..3
# tests 2
# suites 1
# pass 1
# fail 1
# cancelled 0
# skipped 0
# todo 0
# duration_ms 17.175
````

### log-97

`parallel/test-repl-mode.js` · exit 1

````text
node:vm:105
        throw error;
        ^

AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value:

  assert.ok(

    at testStrictModeTerminal (<tmp>/test/parallel/test-repl-mode.js:54:10)
    at <tmp>/test/parallel/test-repl-mode.js:18:3
    at forEach (native)
    at Object.<anonymous> (<tmp>/test/parallel/test-repl-mode.js:17:7)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: false,
  expected: true,
  operator: '==',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-98

`parallel/test-repl-preview-newlines.js` · exit 1

````text
node:assert:39
  throw new AssertionError(obj);
  ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
+ actual - expected

+ '"\\n"()'
- '"\\n"()\n\x1b[90mTypeError: "\x1b[39m\x1b[7G\x1b[1A'
          ^

    at Object.<anonymous> (<tmp>/test/parallel/test-repl-preview-newlines.js:18:10)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: '"\\n"()',
  expected: '"\\n"()\n\x1b[90mTypeError: "\x1b[39m\x1b[7G\x1b[1A',
  operator: 'strictEqual',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-99

`parallel/test-repl-preview.js` · exit 1

````text
Testing foo
Testing foo
Testing foo
Testing foo
Testing foo
Testing koo
Testing koo
Testing koo
Testing a
Testing a
Testing a
Testing  { b: 1 }['b'] === 1
Testing  { b: 1 }['b'] === 1
Testing  { b: 1 }['b'] === 1
Testing { b: 1 }['b'] === 1;
Testing { b: 1 }['b'] === 1;
Testing { b: 1 }['b'] === 1;
Testing { a: true }
Testing { a: true }
Testing { a: true }
Testing { a: true };
Testing { a: true };
Testing { a: true };
Testing  	 { a: true};
Testing  	 { a: true};
Testing  	 { a: true};
Testing 1n + 2n
Testing 1n + 2n
Testing 1n + 2n
Testing {};1
Testing {};1
Testing {};1
Testing aaaa
Testing aaaa
Testing aaaa
Testing /0
Testing /0
Testing /0
Testing {})
Testing {})
Testing {})
Testing { a: '{' }
Testing { a: '{' }
Testing { a: '{' }
Testing {'{':0}
Testing {'{':0}
Testing {'{':0}
<tmp>/test/parallel/test-repl-preview.js:254
      assert.deepStrictEqual(lines, preview);
             ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
+ actual - expected

  [
+   'foo\r',
-   'foo',
-   '\x1b[90m[Function: foo]\x1b[39m\x1b[11G\x1b[1A\x1b[1B\x1b[2K\x1b[1A\r',
    '\x1b[36m[Function: foo]\x1b[39m'
  ]

    at tests (<tmp>/test/parallel/test-repl-preview.js:254:14)
    at processTicksAndRejections (node:internal/process.js:871:20)

nanojs v0.1.0
````

### log-100

`parallel/test-repl-save-load.js` · exit 1

````text
node:assert:39
  throw new AssertionError(obj);
  ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
+ actual - expected

  [
+   [],
-   [
-     'inner.one'
-   ],
    'inner.o'
  ]

    at <tmp>/test/parallel/test-repl-save-load.js:55:10
    at <tmp>/test/common/index.js:446:17
    at <tmp>/test/common/index.js:481:15
    at complete (node:internal/repl/completer.js:161:5)
    at Object.<anonymous> (<tmp>/test/parallel/test-repl-save-load.js:54:12)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: [Array],
  expected: [Array],
  operator: 'deepStrictEqual',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-101

`parallel/test-repl-strict-mode-previews.js` · exit 1

````text
<tmp>/test/parallel/test-repl-strict-mode-previews.js:46
  assert.match(
         ^

AssertionError [ERR_ASSERTION]: The input did not match the regular expression /\/\/ ReferenceError: xyz is not defined/. Input:

'\x1b[1G\n\x1b[0J\n> \n\x1b[3G\nx\ny\nz\n'

    at Object.<anonymous> (<tmp>/test/parallel/test-repl-strict-mode-previews.js:46:10)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: '\x1b[1G\n\x1b[0J\n> \n\x1b[3G\nx\ny\nz\n',
  expected: /\/\/ ReferenceError: xyz is not defined/,
  operator: 'match',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-102

`parallel/test-repl-tab-complete.js` · TAP failure

````text
TAP version 13
ok 1 - does not break with variable declarations without an initialization
  ---
  duration_ms: 9.075
  ...
ok 2 - does not break in an object literal
  ---
  duration_ms: 5.137
  ...
ok 3 - works with optional chaining
  ---
  duration_ms: 4.307
  ...
ok 4 - returns object completions
  ---
  duration_ms: 4.581
  ...
ok 5 - does not break in a ternary operator with ()
  ---
  duration_ms: 4.765
  ...
ok 6 - works on literals
  ---
  duration_ms: 6.042
  ...
not ok 7 - does not return a function's local variable
  ---
  message: "Expected values to be strictly deep-equal:\n+ actual - expected\n\n+ [\n+   'inner.one'\n+ ]\n- []\n"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
    + actual - expected

    + [
    +   'inner.one'
    + ]
    - []

        at <anonymous> (<tmp>/test/parallel/test-repl-tab-complete.js:31:12)
        at <anonymous> (<tmp>/test/common/index.js:446:17)
        at <anonymous> (<tmp>/test/common/index.js:481:15)
        at complete (njs:internal/node/repl/completer.js:161:5)
        at <anonymous> (<tmp>/test/parallel/test-repl-tab-complete.js:162:16)
        at runBody (njs:internal/node/test.js:569:44)
        at runWithPlan (njs:internal/node/test.js:589:11)
        at invokeTest (njs:internal/node/test.js:608:71)
        at <anonymous> (njs:internal/node/test.js:733:49)
        at run (njs:internal/node/async_hooks.js:281:20)
  ...
not ok 8 - does not return a function's local variable even when the function has parameters
  ---
  message: "Expected values to be strictly deep-equal:\n+ actual - expected\n\n+ [\n+   'inner.one'\n+ ]\n- []\n"
  code: "ERR_ASSERTION"
  stack: |-
    AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
    + actual - expected

    + [
    +   'inner.one'
    + ]
    - []

        at <anonymous> (/tm
````

复跑补充摘录

````text
not ok 7 - does not return a function's local variable
not ok 8 - does not return a function's local variable even when the function has parameters
not ok 9 - does not return a function's local variableeven if the scope is nested inside an immediately executed function
not ok 10 - does not return a function's local variableeven if the scope is nested inside an immediately executed function(the definition has the params and { on a separate line)
not ok 11 - currently does not work, but should not break (local inner)
not ok 12 - currently does not work, but should not break (local inner parens next line)
not ok 29 - works with lexically scoped variables
not ok 30 - REPL tab completion (core functionality)
````

### log-106

`parallel/test-runner-coverage-source-map.js` · exit 1

````text
<tmp>/test/parallel/test-runner-coverage-source-map.js:150
}).then(common.mustCall());
   ^

TypeError: not a function
    at Object.<anonymous> (<tmp>/test/parallel/test-runner-coverage-source-map.js:150:4)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12)

nanojs v0.1.0
````

### log-112

`parallel/test-set-process-debug-port.js` · exit 1

````text
node:assert:39
  throw new AssertionError(obj);
  ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

'0' !== 0

    at check (<tmp>/test/parallel/test-set-process-debug-port.js:17:10)
    at Object.<anonymous> (<tmp>/test/parallel/test-set-process-debug-port.js:28:1)
    at cjsEvaluate (node:internal/core.js:822:17)
    at cjsExecuteEntry (node:internal/core.js:939:12) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: '0',
  expected: 0,
  operator: 'strictEqual',
  diff: 'simple'
}

nanojs v0.1.0
````

### log-115

`parallel/test-tls-cipher-list.js` · exit 1

````text
node:assert:39
  throw new AssertionError(obj);
  ^

AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

'' !== 'ABC'

    at <tmp>/test/parallel/test-tls-cipher-list.js:22:14
    at <tmp>/test/common/index.js:481:15
    at invokeListener (node:internal/events.js:241:28)
    at emit (node:internal/events.js:282:40)
    at endReadableNT (node:internal/stream/readable.js:1688:16)
    at process.processTicksAndRejections (node:internal/std_api.js:291:47) {
  generatedMessage: true,
  code: 'ERR_ASSERTION',
  actual: '',
  expected: 'ABC',
  operator: 'strictEqual',
  diff: 'simple'
}

nanojs v0.1.0
````
