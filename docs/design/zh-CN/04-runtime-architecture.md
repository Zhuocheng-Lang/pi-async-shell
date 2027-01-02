---
kind: normative
applies_to: 0.5.1
tracks:
  - src/application/types.ts
  - src/application/shell-service.ts
  - src/application/completion-coordinator.ts
  - src/application/result-views.ts
  - src/core/log-cursor.ts
  - src/core/spawn.ts
  - src/core/supervisor/pipe-supervisor.mjs
  - src/core/registry.ts
  - src/core/platform/capabilities.ts
  - src/core/platform/linux.ts
  - src/core/platform/darwin.ts
  - src/core/platform/win32.ts
  - src/core/supervisor/pty-supervisor.mjs
  - src/core/supervisor/supervisor-control.mjs
  - src/core/platform/identity.ts
  - src/core/platform/containment.ts
  - src/extension.ts
  - scripts/check-layer-boundaries.ts
---

# 04. 运行时架构

> 本文件原名 `03-carrier-and-runtime-architecture.md`。现在叫 `04-runtime-architecture.md`。`carrier` 已不再是本设计中的概念（见 `00-terminology.md` §10）。`05-durability-and-containment.md` §8 记录了改名，旧链接因此有据可查。

## 1. 概览

两种绑定、两套 spawn 配方、一个注册表。绑定加作用域就是 `carrier` 一词过去的意思。把两者分开，才使 `workspace` + `pipe` 与 `workspace` + `pty` 得以存在。

每次执行的输出从启动那一刻起就绑定到文件。`pipe` 执行运行在持有子进程 stdout 与 stderr 管道的脱离监督器之下。`pty` 执行运行在持有终端与有界录制的脱离 `node-pty` 监督器之下。两种绑定下 Pi 都留在数据路径之外。唯一随作用域变化的部分是监督器的 stdin 所有者监视。提升会释放该监视。

注册表、spawn 配方、遏制、取消与日志管理构成 Kernel。Kernel 继续拥有监督器、持久日志、执行记录、平台选择与进程遏制，并且对 Pi 的消息机制一无所知。`src/application/shell-service.ts` 位于 Kernel 与 `src/extension.ts` 之间。`ShellService` 面向两个结构化端口实现 start、wait、read、send、cancel、promote 与 status：只读观察用 `ShellObservationPort` 承载 read 与 status，变更控制用 `ShellControlPort` 承载 start、wait、send、cancel 与 promote。`ShellKernel` 组合两者，而 `ShellRegistry` 满足这个组合端口。只读路径只持有 `ShellObservationPort`，因此变更方法不在其编译期类型边界内；工作区锁仍是对非所有者进程的运行时保障。`ShellStartInput` 在既有启动参数上增加 inline 观察窗口；其他输入保留既有 core 类型。`ShellStartApplicationResult`、`ShellAwaitApplicationResult` 与既有 core 结果类型定义输出。`ShellCallContext` 只携带调用者的 `AbortSignal`。这些 Application 用例不需要 Pi 会话。

`src/application/result-views.ts` 将内部执行记录投影为精简的 start/wait 视图；Pi Adapter 拥有工具 Schema、结构化外层、结果格式化、宿主通知传输、TUI 与生命周期钩子。`src/core/log-cursor.ts` 签发并校验不透明的按消费者日志位置，绑定执行、流与文件世代。字节流与 `ptyView` 共用该令牌：它携带前缀指纹与校验和，会拒绝其他消费者、执行或流，并在截断、原地滚动或重写、替换时按 fail-closed 处理。`CompletionCoordinator` 实现 `ShellCompletionPort`，拥有等待认领、结果消费、待投递 outbox 以及 Unreported、Held、Pending、Consumed、Delivered 状态。所有状态变更都经过纯函数 `reduceCompletion(state, event)` 归约器，宿主副作用单独返回；等待者使用 `withClaim(ids, fn)` 词法租约，因此释放总会执行。它合并每个宿主投递批次，在发送失败后恢复状态，并在 reload 与 workspace 恢复中保留投递状态。落定仍产生事件，由 Adapter 决定是否把它作为后续消息传输。投递 ID 由稳定执行 ID 与结束时间戳组成；宿主接受与本地状态不是同一事务，因此崩溃恢复不承诺严格 exactly-once。单次宿主的内部生命周期等待仍是宿主观察，并以 `{ consumeSettles: false }` 调用 Kernel；它不是面向工具的 `shell_await` 用例。这种分离买到的是可测试性，不是宿主可移植性。`pi-coding-agent` 是唯一目标。`pnpm check:layers` 对 `src/core/` 与 `src/application/` 只允许 Node 内置模块与层内导入（Application 也可导入 Kernel）；任何 Pi 宿主、Adapter、其他包或 Kernel 到 Application 的导入都会失败。`05-durability-and-containment.md` 说明了从哪里读过什么、又留在了哪里。

平台支持是一层能力，而不是一次操作系统判断。`src/core/platform/capabilities.ts` 报告 `procfs`、`signals`、`pty` 与运行时分支所用的其他值。`src/core/platform/linux.ts` 通过 procfs 实现身份与遏制。`src/core/platform/darwin.ts` 通过 `sysctl -n kern.boottime`、一次 `ps -axo pid=,ppid=,pgid=,lstart=` 快照，以及用于环境标签的 `ps -E` 实现同一份契约。`src/core/platform/identity.ts` 与 `src/core/platform/containment.ts` 是所选实现之上的可移植门面。`src/core/platform/win32.ts` 通过缓存的 CIM 进程表实现身份，并通过 Windows Job Object（`capabilitiesFor("win32")` 中 `jobObjects: true`，`capabilitiesFor("win32").supported` 为真，命令经 PowerShell 7 执行）实现遏制；当 job 创建或分配不可用或被禁用时，回落到 CIM ppid 闭包加 `taskkill /T /F`。Win32 job 调用在独立 broker 进程中执行：broker 由随附的 inbox `csc.exe` 按 `win32-job-source.mjs` 按需编译，并由不导入 TypeScript 的 `win32-job-broker.mjs` 通过私有 stdio 管道驱动。Linux、macOS 与 Windows 的 `pty` 使用 `node-pty`；可选原生后端只按该绑定加载。

```
Pi Adapter: extension.ts + presentation.ts
   | schemas, text and structured results, notifications, TUI, lifecycle
Application: ShellService + CompletionCoordinator
   | ShellObservationPort + ShellControlPort (ShellKernel); wait claims, consumption, outbox, recovery
Kernel: registry (handles, scopes, waiters, completion log)
   |
   +-- pipe   : detached pipe-supervisor.mjs, child pipes -> stdout/stderr/combined files
   +-- pty    : detached pty-supervisor.mjs, node-pty recording -> combined.log, stdin from IPC
   |
   +-- log manager : streaming decode, sparse line index, drain-not-kill cap
   +-- supervision : scope exit hooks, cancellation ladder, completion delivery
```

---

## 2. Spawn 配方

### 2.1 `pipe`

两个作用域中的每次管道执行都调用一次 `src/core/supervisor/pipe-supervisor.mjs`。共享的监督器启动路径传入执行目录、解析后的 shell、按方言生成的参数数组、所有者监视开关与日志上限：

```ts
spawn(process.execPath, [
  supervisorPath,
  dir,
  shell,
  JSON.stringify(shellArgs),
  watch ? "1" : "0",
  String(maxLogBytes),
], {
  cwd,
  env,                       // filtered ambient env + execution tag and directory
  detached: true,
  stdio: [watch ? "pipe" : "ignore", "ignore", "ignore"],
  windowsHide: true,
})
```

启动方在启动监督器后尽力写出 `pid.json`。它通过共享平台模块发起一次 `processIdentityAsync` 查询，并把这一次结果同时用于原子写入 `pid.json`（记录 pid、启动时间、boot id 以及存在时的 PTY 输入端点，同时保留 `pid.json` 里已有的其他字段）和注册表的内存监督器身份。在 Windows 上默认查询异步走每个进程一个的长驻 PowerShell CIM helper（自定义异步运行器走 `execFileCimAsync`，回退路径走 `execFile`），而不是 `execFileSync`。等待这次查询之前，监督器 `ChildProcess` 的退出与错误监听器已经挂上，因此查询期间退出的监督器仍会被观察到。监督器启动命令不等待 `pid.json`；查询失败时错误记入 `identity-error.json`，后续 `watchExitRecord` 轮询可以补齐 `pid.json`。

监督器及其导入的一切都是纯 JavaScript。它由裸 `node` 从包安装的位置启动，而那个位置总在 `node_modules` 下，Node 拒绝在那里剥离类型（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`）；对 `.ts` 模块的静态导入会在链接期失败，早于任何代码运行。因此监督器的导入图只包含 `node:` 模块与 `.mjs` 文件：它写的记录来自 `supervisor-io.mjs`，所有者协议与信号来自 `supervisor-control.mjs`。

它直接启动解析后的 shell，并持有子进程的 stdout 与 stderr 管道：

```js
const child = spawn(shell, JSON.parse(argsArgument), {
  cwd: process.cwd(), env: process.env, stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.on("data", (chunk) => append(chunk, stdout));
child.stderr.on("data", (chunk) => append(chunk, stderr));
```

`append` 按到达顺序写入 `stdout.log` 或 `stderr.log` 以及 `combined.log`，直到上限。超过上限后，它继续消费管道并丢弃多余字节，同时写一次 `log-cap.json`。子进程关闭时，监督器封存 `exit.json`（`exitCode`、`signal`、`endedAt`）并退出。

在启用了 Job Object 的 Windows 上（未设置 `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT`），管道监督器启动一个来自 `win32-job-broker.mjs` 的 broker，并发送 `launch`，附带 `buildWindowsCommandLine(shell, shellArgs, verbatim)` 和 `cwd`。broker 以挂起方式创建 shell（`CREATE_SUSPENDED`），将其加入 job，验证 `IsProcessInJob`，并在命令执行任何指令之前调用 `ResumeThread`；只有 NUL stdin 和 stdout、stderr 管道写端被继承（`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`）。输出以 `out` 事件到达，完成以管道 EOF 后的 `exit` 事件到达。如果 broker 启动、job 创建或命令启动失败，监督器回退到上面的直接 spawn，并记录带原因的 `mode: "taskkill"`。

监督器的 stdin 是唯一随作用域变化的控制通道。`session` 执行从 Pi 获得一根管道。`release` 行表示所有权已移到工作区，监督器停止监视并继续运行。EOF 表示拥有它的 Pi 进程死亡。POSIX 上，监督器向自己的进程组发信号，并在 1 秒后升级为强制终止。在 Windows 上若 job 处于活动状态，它向 broker 发送 `terminate`（`TerminateJobObject`）并保留带超时的 `killWindowsTree` 兜底；在 job 回退模式下则对命令树调用 `taskkill /T /F`。如果监督器自身在运行任何清理代码前被杀死，broker 的 stdin 到达 EOF，broker 关闭其 job 句柄，`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 在内核中终止该 job。

### 2.2 `pty`

同一个脱离的 `src/core/supervisor/pty-supervisor.mjs` 在 Linux、macOS 与 Windows 上服务两个作用域。监督器自己加载可选的 `node-pty` 模块，所以原生后端缺失或不兼容只让本次 `pty` 请求经启动握手失败，永远不会把原生代码拉进 Pi；`pipe` 仍可使用。`spawnPty` 把尺寸记录进 `pty-size`，并传入与管道路径相同的 shell 参数和 stdin 所有者监视开关。

```js
const child = pty.spawn(shell, JSON.parse(argsArgument), {
  cwd: process.cwd(), env: process.env, name: "xterm-256color",
  cols: Number(cols), rows: Number(rows),
});
child.onData((data) => recording.append(data));
```

监督器把每个 `onData` 数据块交给 `combined.log` 的有界写者，并从 PTY 退出事件封存 `exit.json`。它直接持有 PTY master，不再存在 POSIX shell 包装器、生成的启动器、`script(1)`、`mkfifo(1)` 或 `stty(1)`。

输入使用监督器里的 `net` 服务器。POSIX 使用 `stdin.sock`，工作区路径超过 Unix socket 限制时改用短临时目录路径。Windows 使用按执行限定作用域的 `\\.\pipe\pi-async-shell-...` 名称。`shell_send` 以写入超时连接并等待确认，取代旧 FIFO 与非阻塞打开循环。端点地址会发布在 `pid.json` 中，因此认领进程会连接监督器实际监听的端点，而不是再根据目录派生名称。尺寸是 `node-pty` 构造参数，`pty-size` 记录让重放继续使用子进程的尺寸。

在 Windows 上，`pty-supervisor.mjs` 在 `pty.spawn` 之前创建并预热 job，返回后立即为 `child.pid` 发送 `assign`，在发布 `containment.json`（`mode: "job"` 或 `mode: "taskkill"`）与 `supervisor-ready.json` 之前验证 `IsProcessInJob`。因为 `node-pty` 未以挂起标志创建 ConPTY 子进程，`pty` 根进程的分配在 `CreateProcess` 之后经已连接的 broker 管道完成。

PTY 把 stdout 与 stderr 合并成一份终端录制。日志管理器把 `stdout`、`stderr` 与 `ptyView` 请求映射到 `combined.log`，不再创建流符号链接。`ptyView` 把这份录制重放成渲染屏幕。ConPTY 会合成和改写控制序列，所以 Windows 重放保真度在真实 Windows 运行器上通过 ConPTY 录制、采集夹具 `tests/fixtures/conpty-redraw.ansi` 以及 CI 中的 Windows PTY 套件验证。

### 2.3 提升

`shell_promote({ to: "workspace" })` 在不触碰进程的情况下改变所有权：

1. 注册表向监督器的 stdin 所有者监视写入 `release\n` 并关闭它。命令不会收到信号。
2. 它创建指向 `sessions/` 下执行目录的 `workspace/<id>`：POSIX 上是目录符号链接，Windows 上是 junction。认领扫描由此看到记录，而不移动子进程仍在写入的目录。
3. 调用方提供 `adopterNotification` 时，注册表据此设置 `notifyOnCompletion`。注册表还在 `meta.json` 中设置 `scope: "workspace"` 与 `durable: true`。

不重启任何进程，不改变日志文件，也不丢字节。两种绑定都能提升，因为它们的 stdio 属于脱离的监督器而不是 Pi。

---

## 3. 取消阶梯

```
graceful:  pty -> 向 PTY 输入 IPC 端点写入 ^C（无读者时改用 SIGTERM）
           pipe -> 向 -pgid 发 SIGTERM
           等待 graceMs（默认 3s；shutdown 1.5s，被放弃的 reload 交接 1s）

force:     set = tagged(PI_ASYNC_SHELL_EXEC = id)
                 ∪ liveDescendants(已知 (pid, start) 身份)
                 ∪ liveMembers(自有进程组，since 为组长启动时间)
                 ∪ liveDescendants(带标签身份)
           对每个 pid 重读 start，然后 SIGKILL
           重复扫描—击杀直到为空或到达截止时间（5s）

verify:    集合为空
           失败 -> 状态 failed + 后代泄漏诊断
```

向进程组发信号是投递机制，不是遏制保证。`setsid(2)` 把子进程放进新会话与新进程组。此后 `-pgid` 什么也触不到。`nohup … &` 是 Agent 会随手打出的东西。POSIX 上，进程组是廉价的优雅路径，标签补足其他观察缺口。Windows 没有 POSIX 进程组与环境标签通道：在由 job 承载的执行上，强制围栏幂等地调用一次 `TerminateJobObject`，并轮询 `QueryInformationJobObject` 记账直到 `ActiveProcesses` 为零或 job 对象已不存在，然后报告 `WINDOWS_JOB_CONTAINMENT_NOTE`。内核 job 成员关系对脱离、改换父进程或清空环境的进程同样成立，且 breakaway 被拒绝。`jobVerified` 告诉 `guardUnrootedContainment` 内核成员关系无需 PID 身份根即可证明为空。在回退时（`jobName` 缺失、通过 `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT` 禁用或 broker 失败），围栏运行 CIM 后代闭包与 `taskkill /PID <pid> /T /F` 并报告 `WINDOWS_CONTAINMENT_NOTE`，此时脱离的后代可能存活。

POSIX 上的三个视图覆盖三种不同的逃逸。标签在子进程改换父进程后仍有效，遇到 `env -i` 则失效。`env -i` 不影响 ppid 树，但改换父进程会让 ppid 链断开。自有进程组两者都能活过，只有 `setsid(2)` 能击败它。`since` 边界是组长的启动时间。复用的组 ID 因此不会匹配早于本次执行的陌生进程。`05-durability-and-containment.md` §5 给出出处与必需的测试。

另外四条规则是必需的：

- 运行时在 spawn 时捕获组 ID 与 `(pid, start)` 身份。对活动进程，它不从元数据重建这两者。每次发信号前立即重读 `start`，所以复用的 pid 永远不会被杀。
- `signalGroup` 拒绝 pgid 为 0 或 1、Pi 自己的 pid，以及 Pi 自己的进程组。错误的组 ID 无法向 Agent 发信号。
- 中断 `shell_await`（Escape，或 codemode 脚本放弃 promise）只分离等待者。这个阶梯不受影响。取消消费者不是取消生产者。
- 超时与取消等待的是*已终结的清理*，不是状态标签。`enforceTimeout` 先把句柄标成 `timed-out`，运行阶梯并验证进程已消失，然后才封存记录。`shell_cancel` 等待同一个终结事件。对自有执行（持有本地 `ChildProcess` 句柄），`watchExitRecord` 从不为 `exit.json` 探测进程存活：由 `ChildProcess` 的 `exit` 事件（或已写入的退出码）在监督器进程真正退出后封存已有的 `exit.json`；在 Windows 上，监督器先写 `exit.json` 再调用 `process.exit(0)`。对没有本地子进程句柄的认领执行，退出监视器仍检查 `identityAlive`，并在捕获的监督器身份仍存活时拒绝终结，所以仍在运行的树不会看起来已落定。

---

## 4. 持久输出与反压

`.pi/async-shell/{sessions/<sessionId>-<pid>|workspace}/<id>/` 下的布局：

| 文件 | 写入者 | 含义 |
|---|---|---|
| `meta.json` | 注册表，原子改名 | 句柄、作用域、绑定、状态、身份、字节计数 |
| `stdout.log` | 监督器（pipe）；pty 下映射到 `combined.log` | stdout 字节 |
| `stderr.log` | 监督器（pipe），pty 下为空 | stderr 字节 |
| `combined.log` | 监督器（pipe）或有界录制写者（pty） | 按到达顺序的流／终端录制 |
| `ptyView` 流 | 映射到 `combined.log`（仅 pty），不创建第二个文件 | 重放为屏幕的录制 |
| `pty-size` | 启动路径（仅 pty） | 给 PTY 的行列数 |
| `pid.json` | 启动路径 | pid、可选 pgid、启动时间，以及输入端点；启动监督器后由一次异步身份查询尽力写出，不阻塞监督器 |
| `containment.json` | 仅 Windows 的监督器 | `mode: "job"`（含 job 名称与命令 pid）或 `mode: "taskkill"`（含回退原因） |
| `exit.json` | 两种监督器之一 | 退出码、信号、结束时间 |
| `completion.json` | 注册表 | 持久完成记录 |
| `log-cap.json` | 监督器或录制写者 | 已到达上限 |
| `stdin.sock`（POSIX，退出时删除）或 Windows 命名管道 | PTY 监督器 | 终端输入；地址记录在 `pid.json` 里 |
| `supervisor-ready.json` | PTY 监督器 | PTY 已存在并可接收输入；启动时写一次 |
| `identity-error.json` | 启动路径，仅失败时 | `pid.json` 为何写不出；执行照常继续 |
| `supervisor.log` | 启动路径，由监督器自身的 stderr 追加 | 监督器在封存结果之前停止的原因 |
| `.surfaced` | 注册表（仅 workspace） | 该完成已投递过一次 |

上限是*日志*策略，所以绝不能变成*进程*策略。到达 `PI_ASYNC_SHELL_MAX_LOG_BYTES`（默认 100 MiB）时：

1. 监督器停止在上限之后追加。
2. 它**继续排空管道**，丢弃多余字节。
3. 监督器写出 `log-cap.json`，并在元数据中设置 `bytes.capReached`。
4. 进程不受影响。

第 2 步是最容易做错的一步。Linux 管道默认只缓冲 64 KiB。把上限实现成“停止读取”，会把写满的管道变成阻塞的子进程。它还会把日志决定变成挂起。这是与 `pi-background-tasks` 最大的行为差异，后者的 20 MiB 上限会杀死任务（`registry.ts:72`、`background-task-runtime.md`）。

上限覆盖两种绑定下的每一次执行。`pipe` 执行由监督器封顶，它在两个作用域都持有管道。`pty` 录制由 `pty-supervisor.mjs` 内的有界写者封顶：它消费每个 `node-pty` 数据块，最多追加到上限，其余丢弃，并写出 `log-cap.json`（[ADR 0007](../../adr/0007-bound-the-pty-recording-without-touching-the-process.md)）。保留的是录制的开头，因为前缀不会让行索引里已缓存的字节偏移失效，而轮转文件会。util-linux 自带的 `--output-limit` 经实测被否决：它会结束会话，从而把写满的日志变成一条失败的命令。

行与字节索引每 256 行设一个稀疏检查点。`mode: "offset"` 因此可以 `pread`，而不是扫描。读取在打开文件*之前*检查 `signal.aborted`。把预先中断的信号传给 `createReadStream` 会抛出未处理的 `error` 事件。这正是 `~/.pi/agent/extensions/read-abort-guard.ts` 要补的 bug。

---

## 5. 就绪与等待条件

`shell_start` 接受可选的 `ready: {pattern, stream?}` 契约。注册表在 spawn 时初始化模式偏移，在每次日志轮询时检查（自有执行 250 ms，已认领 500 ms）并从字节 0 扫描，所以第一次 await 之前输出的就绪行不会漏掉。第一次匹配设置 `readyAt`、持久化并触发 `onReady`，不阻塞启动。命令也可以改为创建 `$PI_ASYNC_SHELL_EXEC_DIR/ready`；标记是带外来源，设置同一个里程碑。在两种来源之前退出的进程保持 `readyAt` 未设置。

`shell_await` 用统一的 `until` 家族表达三种不同条件：

| 条件 | 机制 | 对应机制 |
|---|---|---|
| `until: {kind: "ready"}` | 声明的启动模式或 `$PI_ASYNC_SHELL_EXEC_DIR/ready` 设置 `readyAt` | `sd_notify(READY=1)`／`Type=notify` |
| `until: {kind: "output", pattern, stream, from}` | 从 Cursor（字节流或 `ptyView`）或字节 0 开始，对声明流（默认 `combined`）做正则匹配 | `expect` |
| `until: {kind: "exit"}` | 执行到达终态 | `wait(2)` |

结果报告等待的 `condition`；就绪命中仍是 `settled: false` 且句柄在运行，退出仍是终态。输出等待是增量的。它把 `from` 解析为 Cursor 字节偏移，省略 `from` 时从字节 0 开始，读取新字节，切成行，并把最后一段不完整的行留给下一个块。`ptyView` Cursor 在匹配前先校验录制世代。匹配报告该行及其字节偏移。未换行的最后一行仍是输出，所以没有尾随换行的提示可以在进程继续运行时满足模式。未匹配就落定时，等待以没有 `matched` 值结束。

`pipe` 保留独立的 `stdout.log` 与 `stderr.log`，所以 `stream: "stderr"` 不能被 `stdout` 行满足。`pty` 把两个流合并进一份录制。它的 `stdout` 名字映射到该录制，所以两个名字不需要符号链接就能观察同一批字节。对 `pty` 来说，输出等待中的 `stream: "ptyView"` 读取与 `combined` 相同的录制文件。屏幕模型由 `shell_read` 应用，而不是由等待应用，并为 `ptyView` 视口返回带世代校验的 `nextCursor`。

---

## 6. Reload 交接与重认领

### 6.1 同进程 `/reload`

`session_shutdown(reason: "reload")` 把活动句柄转移到进程全局槽位 `Symbol.for("pi-async-shell.reload-hub.v1")`，键为 `(pid, sessionId, realpath(cwd))`，认领截止 30 秒。子进程、流、等待者与累计字节计数一起转移。没有东西重启，也不丢字节。从未认领槽位的新激活会让它过期。句柄随后走正常取消阶梯，而不是保持无主。

### 6.2 跨进程 `scope: "workspace"`

在 `session_shutdown(reason: quit|new|resume|fork)` 时，运行时让工作区句柄继续运行，并释放自己的监视器。同一工作区的下一次 `session_start`，运行时取得写锁并扫描工作区记录，包括被提升的会话记录。它分类每条记录：

| 观察 | 结果 |
|---|---|
| `exit.json` 存在 | 按记录的退出码与信号终结为 `completed`／`failed` |
| 没有 `exit.json`，身份存活或日志仍在推进 | 恢复为 `running`，继续跟踪 |
| 没有 `exit.json`，存活无法证明 | `lost` |
| 认领尝试超过五次 | `lost`，附重启上限诊断 |

存活身份是 `(boot_id, pid, starttime)`。裸 pid 不够。重启后内核复用号段。认领一个陌生进程来报告它的退出码，比报告 `lost` 更糟。Linux 上 `starttime` 来自 `/proc/<pid>/stat` 第 22 字段，boot id 来自 `/proc/sys/kernel/random/boot_id`。macOS 上 boot id 来自 `sysctl -n kern.boottime`，`starttime` 是 `ps` 快照里的 `lstart` 值。Linux 启动时间是时钟滴答；macOS 启动时间是秒，所以 macOS 身份有一秒精度限制。两者都在进程生命周期内稳定。

对任何 `workspace` 执行，持有日志 fd 的子进程也会佐证存活。如果文件大小或 mtime 在 120 ms 采样内推进，写者就活着，即使 `/proc` 不可读。仅仅空闲——停在提示符——的 `pty` 执行按身份是活的，日志没有新输出。所以运行时先检查身份。

在无人观察时落定、且通知已启用的完成，会在 `session_start` 以 `<async-shell-workspace>` 消息呈现一次。写者在执行目录记录 `.surfaced`，使后续会话不重复它。只有锁持有者呈现记录。只读观察者从不写标记。

写锁是 `.pi/async-shell/workspace/.lock`，用 `O_EXCL` 与持有者身份创建。持有者已不存活的锁是陈旧的，会被替换。`.lock` 的创建与陈旧替换由 `.lock-gate` 中的文件票据闸门串行化（按票据号与唯一令牌做 Bakery 排序；死亡进程的票据按精确文件名删除，无法读取的票据则按 fail-closed 处理）。在闸门内，只有当 `.lock` 原始字节仍等于刚才已证明持有者死亡的锁字节时才删除它，并以排他 `wx` 写入创建新锁。释放时仅在 pid 与 `ownerToken` 都匹配时才删除 `.lock`。拿不到锁的进程以只读方式打开注册表。它可以读取状态与日志，而 `shell_promote`、`shell_send` 与 `shell_cancel` 会拒绝，而不是与所有者竞争。在 Windows 上，持有者存活状态为 `unknown` 时同样以只读方式打开且不改动 `.lock`。

---

## 7. 存储与垃圾回收

`ensureRegistryDirs` 创建 `.pi/async-shell/`、`sessions/`、`workspace/` 与 `requests/`，并写入内容为 `*` 的 `.gitignore`，使用不覆盖标志。不覆盖标志让已存在的 `.gitignore` 保持不变。

`registryPaths` 选定根目录，并且从不写盘。当回退根目录 `<agent-dir>/pi-async-shell/<sanitized cwd>-<sha256 prefix>/` 其已初始化的 `requests` 目录（`ensureRegistryDirs` 最后创建的目录）已存在时返回它，否则返回 `<cwd>/.pi/async-shell`；其中 `<agent-dir>` 是 agent 目录（`agentDir`，否则是展开 `~` 后的 `PI_CODING_AGENT_DIR`，否则是 `~/.pi/agent`）。`initializeRegistry` 先在 preferred 路径上运行 `ensureRegistryDirs`，当它以 `EPERM`、`EACCES` 或 `EROFS` 失败时再在回退路径上运行，然后通过 `onDiagnostic` 报告迁移；其他失败直接抛出。本节的所有路径都相对于选定的根目录。以 `requests` 目录作为标记，因此同一个工作目录在变得可写前后对每个进程都只对应一个根目录，写锁与只读观察者的行为在那里与工作区中一致（[ADR 0024](../../adr/0024-move-the-registry-root-under-the-agent-directory.md)）。

GC 在注册表构造时运行，之后每小时运行。它只删除已封存的终态记录：

| 规则 | 默认 | 旋钮 |
|---|---|---|
| 终态记录年龄 | 24 小时 | `PI_ASYNC_SHELL_GC_RETENTION_MS` |
| 终态记录数量 | 100 | `PI_ASYNC_SHELL_GC_MAX_RECORDS` |
| 数量驱逐宽限 | 记录至少 5 分钟 | 固定 |

运行中记录、非终态记录、被已加载句柄保护的记录，以及当前会话目录中的记录都不受影响。崩溃的所有者会让活动的工作区进程留在原处。记录被删除时，它的提升符号链接也删除。空的会话目录会被清理。超过保留窗口且不指向已知执行的孤儿请求记录在同一趟中删除。

---

## 8. 实现顺序

**阶段 1 —— 注册表、`pipe`、`session` 作用域。** 该阶段交付句柄注册表、封存元数据，以及脱离的管道监督器。该监督器持有文件日志与排空而不杀死的上限。它交付 `shell_start`／`await`／`read`／`cancel`／`status`、完成合并、`consumedByAwait` 抑制与 `/reload` 交接。它交付让取消有意义的遏制围栏。

**阶段 2 —— `pty`（历史）。** 原阶段交付 POSIX 包装器。当前实现交付脱离的 `node-pty` 监督器、IPC 输入、`shell_send`、就绪标记与模式等待，以及 `ptyView` 读取。

**阶段 3 —— `workspace` 作用域。** 该阶段交付工作区认领与 `shell_promote`。它交付重认领扫描、`lost` 处理与抗 PID 复用的身份。它交付写锁、GC 与 `/async-shell` 列表。

每个阶段都可独立发布。阶段 1 已经满足最初的三项需求，不需要 PTY，也不需要跨进程持久化。

**0.2.0** 删除了 `turn` 作用域及其落定时的错误。它删除了旧的 `shell_start.readiness` 对象。它让管道监督器成为通用设施，使两种绑定都无损提升。它新增 Linux／procfs 守卫、凭据过滤器、就绪标记、部分行输出等待，以及 GC 清扫。**0.4.0** 随后加入更窄的可选 `ready: {pattern, stream?}` 启动契约与统一 `output` 等待条件；旧的 `marker`／`immediate` 就绪对象保持删除。
