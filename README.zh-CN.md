<p align="center">
  <img alt="pi-async-shell logo" src="docs/assets/logo.svg" width="128">
</p>

# pi-async-shell

**命令在后台跑，你可以继续和 Pi 工作。** 让 Pi 启动开发服务器，等服务就绪就检查接口，下一轮对话还能接着用。测试刷了几千行日志？让 Pi 只找出失败的那几行。

[English](README.md) · [使用指南](skills/async-shell/SKILL.md) · [基准测试](bench/REPORT.md)

## 先在一次 Pi 会话里试用

`pi-async-shell` 是一款测试阶段的 Pi 扩展，支持 Linux、macOS 和 Windows，需要 Pi 1.10.0+ 和 Node.js 22.24+。

在 Windows 上，命令默认在 **PowerShell 7**（`pwsh.exe`）中运行，使用 PowerShell 7 语法（`$env:NAME`），支持管道失败检测、原生退出码透传，以及干净的 UTF-8 纯文本错误输出（不再出现 CLIXML XML 乱码）。**不再支持 Windows PowerShell 5.x（`powershell.exe`）**，命令执行与内部进程查询都不会调用它。**Git Bash 改为可选**，通过设置 `PI_ASYNC_SHELL` 启用（见[命令解释器](#命令解释器)）。执行默认运行在 Windows Job Object 内（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 且不授予 breakaway 权限）：`pipe` 命令在第一条指令执行前就被加入 job，取消通过 `TerminateJobObject` 终止整个 job，由内核 job 记账验证 `verifiedGone`；即使监督器或 job broker 被硬杀，job 句柄关闭也会收割整棵 job 树。`shell_cancel` 的 `note` 报告内核 job 记账结果。如果 broker 或 job 无法创建，或设置了 `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT=1`，Windows 回落到 CIM 闭包加 `taskkill /T /F` 并报告 `WINDOWS_CONTAINMENT_NOTE`，此时脱离的后代可能存活。当安装的是微软商店版 PowerShell 7 时，扩展会把其运行时一次性物化为普通目录下的非打包缓存副本（`%LOCALAPPDATA%\pi-async-shell\pwsh-runtime`），因为 Windows 会把 MSIX 打包进程派生的子进程放到调用方 Job Object 之外。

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

## 命令解释器

运行时忽略环境变量 `SHELL`。在 Windows 上，扩展会在 `PATH`、标准 MSI 安装目录（`Program Files\PowerShell\7`、用户级 `Programs\PowerShell\7`）、WinGet Links 和 Scoop 中查找 PowerShell 7。命令以 `-NoLogo -NoProfile -ExecutionPolicy Bypass` 启动（`pipe` 附加 `-NonInteractive`；`pty` 保留 `Read-Host` 等交互提示能力），使用 UTF-8 输入输出编码、标准原生参数引号规则，以及管道级失败状态（`exitSource: "pipefail"`）。用户命令原样保存为 UTF-8（无 BOM）的 `command.ps1`，执行前先整体语法预解析：语法错误以退出码 1 结束，给出可读的文件名、行列号与源码片段，且不会产生任何部分执行副作用。非终止型 cmdlet 错误（如 `Write-Error`、默认 `ErrorActionPreference` 下的 `Get-Item` 失败）会正确返回退出码 1；无管道的多语句命令与不带 `set -e` 的 bash 一致，以最后一条语句的状态为准。

| `PI_ASYNC_SHELL` 取值 | 行为 |
|---|---|
| Windows 上未设置 | PowerShell 7（`pwsh.exe`）；仅在未安装 PowerShell 7 时兜底到 `cmd.exe`。默认绝不选 Git Bash 或 `powershell.exe`。 |
| Linux / macOS 上未设置 | `/bin/bash -c`；无 `bash` 时为 `/bin/sh -c`。 |
| `pwsh` 或 `pwsh.exe` 完整路径 | 显式指定 PowerShell 7。 |
| `git-bash`、`bash` 或 Git `bash.exe` 完整路径 | 可选启用非 WSL Git Bash（排除 `System32`、`Sysnative`、`WindowsApps` 下的 WSL `bash`；命令文本通过 `PI_ASYNC_SHELL_COMMAND` 环境变量传入，不进 argv，并启用 `set -o pipefail`）。 |
| `cmd` 或 `cmd.exe` 完整路径 | Windows 命令提示符（`/d /s /c`，末段状态）。 |
| `powershell.exe` 或 `powershell` | 拒绝执行，并向工具调用方返回清晰的 PowerShell 7 迁移提示，扩展本身保持可用。 |

## 你可以这样问 Pi

### 服务一就绪就检查接口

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
| `shell_read` | 搜索日志、查看末尾，或用游标只读取新增内容。 |
| `shell_send` | 向 PTY 发送文本或 Enter、Ctrl+C 等按键。 |
| `shell_promote` | 把运行中的会话任务转交给工作区。 |
| `shell_status` | 列出任务，或按 ID 查看单个任务。 |
| `shell_cancel` | 停止任务，并检查是否还有受跟踪的进程在运行。 |

`shell_start` 始终直接声明。默认模式下，如果 `tool_search` 未处于活动状态，其余六个工具也直接声明；当 `tool_search` 活动时，它们归入 `jobs` 命名空间，经 `tool_search` 搜索后按需加载。在 `codemode.mode: "only"` 且 `codemode` 活动时，Pi 会把全部七个工具列在 `codemode` 段落中供脚本调用。

未知的入参字段会触发参数校验错误，而不再被静默忽略。请只传文档列出的参数——例如 `shell_start` 传 `notify`，而不是已移除的 `notifyOnCompletion` 字段。

日志保存在本机磁盘上，位于工作目录下的 `.pi/async-shell/`；当工作目录不可写、无法创建该目录时，日志会改存到 Pi 的 agent 目录下，扩展会显示一条警告。日志达到容量上限后，扩展会停止记录，命令仍会继续运行。`shell_read` 的字节预算不会截断 UTF-8 字符，超长行仍可按字节偏移继续翻页；已结束任务的 `shell_await` 会搜索完整日志；`shell_send` 会先校验所有按键再写入任何内容。详见[存储、清理与限制](docs/implementation-notes.md)。

[更多示例](skills/async-shell/SKILL.md) · [更新记录](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md) · [维护指南](skills/async-shell-maintainer/SKILL.md) · [安全问题](SECURITY.md) · [MPL-2.0](LICENSE)
