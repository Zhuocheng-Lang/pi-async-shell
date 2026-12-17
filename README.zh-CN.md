<p align="center">
  <img alt="pi-async-shell logo" src="docs/assets/logo.svg" width="128">
</p>

# pi-async-shell

Pi 的受监督异步、后台与交互式 Shell 执行扩展。启动开发服务器、慢构建、测试套件或交互式 CLI 时无需阻塞当前轮次：输出从进程启动起直接落盘并支持正则检索，真实 PTY 接收按键输入，且执行可跨 Pi 重启存活并被后续会话无缝接管。

[English](README.md)

状态：beta · 0.x，API 可能随次版本变动 · 支持 Linux 与 macOS。

## 为什么用 `scope` × `binding` 解构“后台任务”？

Pi 内置的 `bash` 工具会一直阻塞到进程退出，无法驱动常驻开发服务器或交互式提示。大多数后台扩展只做进程分离，是因为“放到后台跑（background）”把三个原本正交的决策揉在了一起：**谁负责回收进程**、**是否挂载终端**、**调用方何时等待**。把三者绑死，就会迫使 Agent 陷入 sleep 轮询循环、在 Pi 退出时因 `SIGPIPE` 连带杀掉子进程、把上万字节日志灌进上下文窗口，或者在弹出 `[y/N]` 确认时彻底卡死。

`pi-async-shell` 将这三个维度拆解为 `scope: "session" | "workspace"`、`binding: "pipe" | "pty"` 与 `shell_await`：

- **无需轮询即可等待就绪。** `shell_await` 支持等待进程退出、输出正则命中（如 `Listening on :3000`）或 `$PI_ASYNC_SHELL_EXEC_DIR/ready` 标记文件。1 次工具调用即可替代 7–8 次“sleep + 查状态”轮询。
- **在 20 万行日志中精准检索而不撑爆上下文。** `stdout`、`stderr` 和 `combined` 从 spawn 起直接落盘。`shell_read({ mode: "grep" })` 只提取命中行及上下文，不把几十兆日志灌进模型提示词。读取会返回不透明 `nextCursor`；在相同执行、流与消费者下传回即可只读取新增字节，跨轮次和重启保持有效。到达日志容量上限后只停止写入并继续排空管道，绝不会因为输出量大而杀掉命令。
- **驱动交互式 CLI 与 TUI。** `binding: "pty"` 分配真实的落盘伪终端。Agent 可以匹配不带换行符的输入提示符，通过 `shell_send` 发送文本或组合键，并通过 `stream: "ptyView"` 读取渲染后的终端屏幕。
- **活过 Pi 崩溃与重启。** `scope: "workspace"` 执行独立于 Pi 进程存活，后续会话启动后会自动接管并保留完整日志历史。`shell_promote` 可将正在运行的 `session` 执行原地提升为 `workspace` 所有权，无需重启进程，也不丢任何输出。
- **完成通知主动唤醒 Agent。** 未被同步等待的 `session` 执行在轮次中途结束时，会在下一次 LLM 决策前自动送达一条含退出码与输出摘录的通知。而在 `inlineSettleMs`（默认 1000 ms）内快速结束的命令，会在 `shell_start` 当次调用中直接带回结果，无需额外调用 `shell_await`。单次运行（`pi -p` 或 `--mode json`）同样成立：落定边界会等待仍存活、未就绪的 session 工作，完成记录会继续本次运行，而不是随会话一起被回收。
- **上报工具摩擦，但不交出会话。**（`/async-shell-feedback`）扩展静默观察自己的工具调用，识别四类契约摩擦：工具级硬失败、工具失败或伴随异常迹象（轮询、连续等待超时、屏幕停滞或未确认清理成功）的取消后调用同步 `bash`、疑似轮询、以及发送按键后屏幕不再变化的 PTY。回合结束后才询问一次是否发送结构化轨迹。每条信号都指向产生它的轨迹行，因此卡片打印失败前后的调用和运行的结尾，而不是只保留最后四十行；预算放不下的行会被标出来，而不是照样点名。agent 用同一个工具修好之后，那次失败不会弹窗打断你，之后的 `bash` 调用也不会再被当作对它的绕行。日志增长会清空轮询序列；仍触发信号时，卡片分别列出 `shell_read` 和 `shell_status` 的次数。检测只比较日志字节数，不保留日志正文。卡片由白名单生成，绝不复制命令、路径、环境变量、按键、正则或输出正文；投递前你在编辑器里逐字审阅。无界面的 `pi -p` 运行只把有界的轨迹留在本地，供后续交互会话的 `/async-shell-feedback` 读取。

## 与内置 `bash` 及 8 个 npm 后台扩展的实测对比

以下数据全部来自 [`bench/REPORT.md`](bench/REPORT.md)（由 `node bench/run-bench.ts` 在真实 Pi SDK 会话中实测生成），横向对比内置 `bash` 与 npm 上下载量最高的 8 个后台/Shell 扩展（`pi-background-tasks`、`pi-better-background-tasks`、`pi-background`、`pi-patty-bg-tasks`、`pi-async`、`@tduyng/pi-shell`、`pi-shell-jobs`、`pi-exec-command`）：

| 实测场景 | 内置 `bash` | `pi-async-shell` | 其余 8 个 npm 后台扩展 |
|---|---|---|---|
| **启动 Dev Server 并确认端口就绪** | 永久阻塞 | **1 次调用**（通过输出正则等待，耗时 `1.30 s`） | 6 个扩展需 **7–8 次轮询调用**；2 个固定盲等 `5.3 s` / `30.3 s` |
| **从 2.5 s 嘈杂命令中提取结果** | 灌入上下文 `11,913 B` | **仅 `677 B` 进入上下文**（通过 `shell_read` grep） | 6 个扩展向模型灌入 `6.4 KB–17.4 KB`；仅 1 个其他扩展支持日志 grep。2 个更少（`pi-background` 573 B、`pi-patty-bg-tasks` 342 B），因为它们返回的输出更少 |
| **在 4,000 行输出后回答 `[y/N]` 提问** | 无法写入 stdin | **`373 ms` 完成回答**（`binding: "pty"` + `shell_send`） | 5 个因无 stdin 直接失败；2 个耗时 `5.4 s` / `30.4 s`; 仅 1 个 pipe 工具能快速回答 |
| **任务在父进程硬退出后存活** | 无法启动 | **`25/25` 行** | 仅 `pi-patty-bg-tasks` 同样存活（`25/25`）；其余 7 个只写出 0–6 行 |
| **Pi 被杀并重启后找回日志输出** | 全部丢失（`0/40` 行） | **完整恢复 `40/40` 行**（`scope: "workspace"`） | **其余 8 个扩展全部归零（`0/40` 行）** |
| **清理失控进程树并保留已有日志** | 仅在轮次中止时强杀 | **信号阶梯优雅退场 + 无受追踪进程存活 + 日志可读** | 1 个无取消工具；1 个取消后丢失全部输出 |

这些数值来自报告中记录的 Linux 运行，进程树收容结果属于 POSIX 证据。

完整的测试方法、各包逐项耗时及能力矩阵见 [bench/REPORT.md](bench/REPORT.md)。

## 安装与 30 秒极速试用

环境要求：Linux 或 macOS、Node.js 22.24 或更高版本、Pi 1.10.0 或更高版本。旧版 Pi 会在扩展加载时被明确拒绝，因为它们没有经过验证的原生发现契约。`pty` 绑定使用可选的 `node-pty` 依赖。没有可用的原生后端时，启动 `pty` 会报告能力错误，`pipe` 仍可使用。

Windows 阶段 1 已经在代码树里（`src/core/win32.ts`、shell 方言层、一个非阻塞的 CI 作业），但本版本不支持：`package.json` 的 `os` 不含 `win32`，所有入口都会拒绝该平台。它的 pty 绑定还没有在 ConPTY 上打通输入与 `^C`。

```sh
pi -e npm:pi-async-shell         # 单次会话免安装试用（试一试总没坏处 XD）
pi install npm:pi-async-shell    # 安装到日常环境
```

包内提供两个 Skill。`async-shell` 面向日常使用，涵盖服务器、就绪标记、测试、所有权提升和 PTY 工作流。`async-shell-maintainer` 面向本包自身的开发与维护；只有 `async-shell` 会自动展示，贡献者需通过 `/skill:async-shell-maintainer` 显式加载维护 Skill。渐进暴露让 `shell_start` 保持 direct，确保首次启动无需查询。默认模式下，其余六个操作保留原名与 Schema，归入 deferred `jobs` namespace，通过 `tool_search` 发现。`codemode.mode: "only"` 下七个操作都作为独立脚本声明直接可见，避免真实任务中测得的发现开销。direct 启动声明和 `jobs` 条目符合 Pi 默认的 3,000-token codemode 目录预算。

**如果你是受托评估本扩展的 Agent 或人类开发者**，在 `pi -e npm:pi-async-shell` 会话中粘贴下面这句话，即可在一个轮次内验证“输出正则等待 + PTY 交互输入 + 日志 grep”全流程：

> 使用 `shell_start`（设置 `binding: "pty"` 与 `ready: { pattern: "\\[y/N\\]" }`）运行 `python3 -u -c "import time; print('booting...'); time.sleep(0.5); ans = input('Deploy now? [y/N] '); print('RESULT=' + ans)"`。用 `shell_await`（`until.kind: "ready"`）等待就绪，用 `shell_send` 发送 `y`，等待进程退出后用 `shell_read` grep 提取 `RESULT=`。

## 三个高频实战工作流

### 1. 启动开发服务器并等待就绪（零轮询）

```ts
const srv = await shell_start({
  command: "pnpm run dev -- --port 3000",
  cwd: "/repo",
  name: "dev server",
  // 从 spawn 起观察，不会在调用间隙漏掉快速输出的就绪行。
  ready: { pattern: "Local:.*3000" },
});

// 就绪与退出是不同条件；等待超时绝不杀死服务。
await shell_await({
  ids: srv.id,
  until: { kind: "ready" },
  waitMs: 15000,
});
```

### 2. 在真实 PTY 中驱动交互式提示或 REPL

```ts
const cli = await shell_start({
  command: "python3 -q",
  binding: "pty",
  name: "python repl",
});

await shell_await({
  ids: cli.id,
  until: { kind: "output", pattern: ">>>" },
});
await shell_send({ id: cli.id, text: "print(21 * 2)", keys: ["Enter"] });
const screen = await shell_read({ id: cli.id, stream: "ptyView" });
```

### 3. 运行大输出测试套件、检索报错并原地提升到 workspace

```ts
const job = await shell_start({ command: "pnpm test", cwd: "/repo" });

// 发现耗时比预期长？原地提升为 workspace 所有权，即使重启 Pi 也不会中断
await shell_promote({ id: job.id, to: "workspace" });

await shell_await({ ids: job.id, waitMs: 45000 });
const failures = await shell_read({
  id: job.id,
  mode: "grep",
  pattern: "FAIL|Error",
  context: 3,
});
```

等待超时不会终止正在运行的进程。结果提示会说明完成事件能否接续这次等待：能接续就结束当前轮次，不能就报告已观察到的状态。

## 七个核心工具

`shell_start` 为 direct；默认模式下其余六个工具在 `jobs` 下按需发现，codemode-only 下七个工具直接可见。权限与工具事件扩展看到的仍是下表中的真实名称。

| 工具 | 用途 |
|---|---|
| `shell_start` | 以 `session` 或 `workspace` 所有权、`pipe` 或 `pty` I/O 模式启动命令。可选 `ready: { pattern, stream? }` 从 spawn 起观察就绪，不阻塞启动。 |
| `shell_await` | 使用统一 `until` 条件：`{kind:"exit"}`、`{kind:"ready"}`（声明的模式或 `$PI_ASYNC_SHELL_EXEC_DIR/ready` 标记）以及 `{kind:"output", pattern, stream?, from?, since?}`。`from` 从 Cursor 继续观察；`since` 是高级字节锚点。等待超时不会终止执行。 |
| `shell_read` | 从 `combined`、`stdout`、`stderr` 或 `ptyView` 流中按 `tail`、`head`、`offset`、`grep` 或有界 `all` 视图读取切片。传入 `cursor` 与可选 `consumer` 可续读新增字节；结果包含 `nextCursor`。 |
| `shell_promote` | 将运行中的 `session` 任务原地提升为 `workspace` 所有权，无需重启进程或迁移日志。 |
| `shell_send` | 通过持久 stdin socket 向 `pty` 任务写入文本或按键（如 `Enter`、`Ctrl+C`、方向键）。 |
| `shell_cancel` | 执行从优雅到强制的取消阶梯，并验证进程树已退出。 |
| `shell_status` | 对单个或全部句柄做完整检查（PID、路径、字节统计、策略与就绪状态）；是时点快照而非轮询原语。 |

## 2 × 2 执行空间：所有权 × I/O 绑定

四个象限均可自由组合，不依赖终端复用器，且 `shell_promote` 原地提升无需重启进程：

| 作用域 \ 绑定 | `binding: "pipe"`（默认 — 落盘 `stdout`、`stderr`、`combined`；无 stdin） | `binding: "pty"`（落盘真实终端，支持 `shell_send` 与 `ptyView` 画面） |
|---|---|---|
| **`scope: "session"`**（默认 — 跨轮次和 `/reload` 存活；单次 `pi -p` 中未就绪工作拖住落定边界；随会话退出回收） | **伴随服务。** 绑定当前 Pi 会话的开发服务器、watcher 或测试运行。 | **Agent 驱动的交互程序。** 随当前会话一同清理的交互式提示符或 REPL。 |
| **`scope: "workspace"`**（跨 Pi 退出或崩溃存活；由该工作区的后续会话自动接管） | **持久批处理。** 数小时构建、训练或迁移任务，日志与进程跨 Pi 重启保留。 | **常驻终端。** 跨 Pi 重启存活且仍可通过 socket 继续输入按键的长生命周期终端。 |

## 文档导航

| 文件 | 内容 |
|---|---|
| [skills/async-shell/SKILL.md](skills/async-shell/SKILL.md) | 日常使用工作流：硬性规则、就绪标记、PTY 会话、所有权选择与等待时间预算。 |
| [skills/async-shell-maintainer/SKILL.md](skills/async-shell-maintainer/SKILL.md) | 贡献者路由、验证命令和内部实现索引。 |
| [docs/design/06-skill-boundaries.md](docs/design/06-skill-boundaries.md) | 日常使用与维护 skill 的路由及内容边界。 |
| [bench/REPORT.md](bench/REPORT.md) | 与 Pi 内置 `bash` 及八个 npm 后台/任务扩展的可复现基准测试报告。 |
| [RFC 0005](docs/rfcs/0005-shell-exposure-and-contracts.md) | 七工具、Lean 与原生按需发现的测量方案和行为契约。当前版本为同一组七工具使用原生渐进暴露。 |
| [docs/implementation-notes.md](docs/implementation-notes.md) | 运行时架构、磁盘存储结构、日志上限、垃圾回收与已知限制。 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 开发环境搭建、`pnpm verify`、运行基准测试与发版流程。 |
| [CHANGELOG.md](CHANGELOG.md) · [SECURITY.md](SECURITY.md) | 版本变更历史与安全漏洞报告方式。 |

## 许可证

[MPL-2.0](LICENSE)
