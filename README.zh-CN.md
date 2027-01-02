<p align="center">
  <img alt="pi-async-shell logo" src="docs/assets/logo.svg" width="128">
</p>

# pi-async-shell

**命令在后台跑，你可以继续和 Pi 工作。** 让 Pi 启动开发服务器，等服务就绪就检查接口，下一轮对话还能接着用。测试刷了几千行日志？让 Pi 只找出失败的那几行。

[English](README.md) · [使用指南](skills/async-shell/SKILL.md) · [基准测试](bench/REPORT.md)

## 先在一次 Pi 会话里试用

`pi-async-shell` 是一款测试阶段的 Pi 扩展，支持 Linux、macOS 和 Windows，需要 Pi 1.10.0+ 和 Node.js 22.24+。

在 Windows 上，命令通过 **Git Bash** 运行，沿用 POSIX `bash` 语法与 `pipefail`。扩展排除 WSL `bash`（`System32`、`Sysnative` 或 `WindowsApps`），绝不回落到 WSL。PowerShell 与 `cmd.exe` 只是保持扩展可加载的有限最后兜底。执行默认运行在 Windows Job Object 内（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 且不授予 breakaway 权限）：`pipe` 命令在第一条指令执行前就被加入 job，取消通过 `TerminateJobObject` 终止整个 job，由内核 job 记账验证 `verifiedGone`；即使监督器或 job broker 被硬杀，job 句柄关闭也会收割整棵 job 树。`shell_cancel` 的 `note` 报告内核 job 记账结果。如果 broker 或 job 无法创建，或设置了 `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT=1`，Windows 回落到 CIM 闭包加 `taskkill /T /F` 并报告 `WINDOWS_CONTAINMENT_NOTE`，此时脱离的后代可能存活。

```sh
pi -e npm:pi-async-shell
```

把下面这段话粘贴给 Pi。命令会模拟 1,000 条测试结果，其中一条失败。你不需要准备项目或安装测试框架。

```text
用 shell_start 运行以下命令：
node -e 'for(let i=1;i<=1000;i++) console.log("test",i,i===742?"FAIL":"PASS"); setTimeout(()=>process.exitCode=1,2000)'
用 shell_await 等待命令退出，再用 shell_read 的 grep 模式搜索 FAIL，上下文设为 0。只告诉我失败的测试和退出码。
```

你应该看到 **`test 742 FAIL`，退出码为 `1`**。这是故意模拟的失败。你还可以追问“它前后两条测试的结果是什么？”，Pi 可以查同一份日志，不用重跑命令。

如果希望以后的会话都能使用这个扩展，在终端执行：

```sh
pi install npm:pi-async-shell
```

## 你可以这样问 Pi

### 服务一启动就检查接口

> 在后台启动开发服务器。等它打印访问地址后，请求这个地址，告诉我 HTTP 状态码。服务器留着别关。

Pi 可以从进程启动时就监听指定的输出，也可以等健康检查通过后再读取[就绪标记](skills/async-shell/SKILL.md)。即使等待超时，服务器也会继续运行。

### 关掉 Pi，让构建继续跑

> 我准备关闭 Pi。请保留正在跑的构建，不要从头开始。下次回到这个工作区时，我还要查进度。

默认任务可以跨对话轮次和 `/reload` 继续运行，会话结束时自动停止。Pi 可以把运行中的任务转交给工作区，无需重启进程。下次在同一工作区打开 Pi，就能找到任务并查看日志。

### 在同一个交互式终端里接着操作

> 在终端里启动 Python 解释器，设置 x = 21，先别退出。等我下一轮提问时，用同一个解释器计算 x * 2。

Pi 通过伪终端（PTY）发送按键、读取屏幕，也能识别末尾没有换行符的提示。交互功能需要可用的 `node-pty`，缺少它时仍可运行普通命令。

## 什么时候值得用它替代 Bash？

短命令、少量输出用 Pi 内置的 `bash` 就够了。如果你想稍后继续操作同一个进程，或只想让 Pi 读一小段日志，就适合用 `pi-async-shell`。

| Linux 实测场景 | 结果 |
|---|---|
| 从大量输出中找出一条答案 | 扩展调用 **3 次，向模型返回 244 字节**；内置 `bash` 调用 **1 次，返回 11,913 字节**。两者耗时都约为 2.6 秒。 |
| 强制结束 Pi，重启后找回日志 | 工作区任务找回了 **全部 40 行**。参与对比的另外 9 款扩展在该测试中均找回 0 行。 |

[完整报告](bench/REPORT.md)列出了参测包、版本和复现步骤。测试通过 Pi SDK 直接调用工具，不计模型响应时间。

## 工具速查

| 工具 | 用途 |
|---|---|
| `shell_start` | 启动命令，默认使用 `scope: "session"` 和 `binding: "pipe"`。需要跨会话运行时选 `workspace`，需要交互时选 `pty`，两者可同时使用。 |
| `shell_await` | 等待进程退出、服务就绪或指定输出出现，无需轮询。 |
| `shell_read` | 搜索日志、查看末尾，或用游标只读新增内容。 |
| `shell_send` | 向 PTY 发送文本或 Enter、Ctrl+C 等按键。 |
| `shell_promote` | 把运行中的会话任务转交给工作区。 |
| `shell_status` | 列出任务，或按 ID 查看单个任务。 |
| `shell_cancel` | 停止任务，并检查是否还有受跟踪的进程在运行。 |

`shell_start` 始终直接声明。默认模式下，如果 `tool_search` 未处于活动状态，其余六个工具也直接声明；当 `tool_search` 活动时，它们归入 `jobs` 命名空间，经 `tool_search` 搜索后按需加载。在 `codemode.mode: "only"` 且 `codemode` 活动时，Pi 会把全部七个工具列在 `codemode` 段落中供脚本调用。

未知的入参字段会触发参数校验错误，而不再被静默忽略。请只传文档列出的参数——例如 `shell_start` 传 `notify`，而不是已移除的 `notifyOnCompletion` 字段。

日志保存在本机磁盘上，位于工作目录下的 `.pi/async-shell/`；当工作目录不可写、无法创建该目录时，日志会改存到 Pi 的 agent 目录下，扩展会显示一条警告。日志达到容量上限后，扩展会停止记录，命令仍会继续运行。详见[存储、清理与限制](docs/implementation-notes.md)。

[更多示例](skills/async-shell/SKILL.md) · [更新记录](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md) · [维护指南](skills/async-shell-maintainer/SKILL.md) · [安全问题](SECURITY.md) · [MPL-2.0](LICENSE)
