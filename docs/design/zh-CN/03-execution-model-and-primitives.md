---
kind: normative
applies_to: 0.4.1
tracks:
  - src/core/types.ts
  - src/extension.ts
---

# 03. 执行模型与原语

## 1. 选择流程

按顺序回答三个问题。第一个决定作用域。第二个决定绑定。第三个只决定是否在同一轮内调用 `shell_await`。

1. **它必须活过 Pi 退出吗？** 是 -> `scope: "workspace"`（默认 `notifyOnCompletion: false`）。否 -> `scope: "session"`，即默认值。在单次宿主（`pi -p` 文本或 JSON）中，只需要活到完成唤醒的工作仍属于 `session`：落定边界会等待它。必须活过最终会话关闭的工作才回答“是”。
2. **程序会检测 `isatty()`、发出提示，或驱动 TUI 吗？** 否 -> `binding: "pipe"`。是 -> `binding: "pty"`。两个答案是穷尽的：终端交互属于 Agent，通过 `shell_send` 与 `ptyView` 完成（R3）。
3. **有可以先做的独立工作吗？** 有，就先启动执行，稍后再 `shell_await`。如果没有别的工作，结束轮次比等待更便宜：驻留会话会挂起直到完成，单次宿主则会在落定边界等待待唤醒执行。

两条守卫来自模型本身，而不是策略：

- 每个作用域与每个绑定都能组合。两种绑定都能从 `session` 提升到 `workspace`，无需重启，也没有日志切换（R2、R4）。
- 驻留会话的轮次边界让 `session` 执行继续运行。在单次宿主中，落定边界等待待唤醒执行，并把已就绪或不唤醒 Agent 的工作交给最终关闭回收。没有更窄的作用域，也没有落时错误。需要在一轮之内建立因果屏障时，调用者调用 `shell_await`。调用者保持同一个所有者。

当输出不需要活过本次调用时，预计一两秒内完成的命令应使用内置 `bash`。`shell_start` 会增加一个句柄、一个日志目录与一次工具往返。行内落定窗口（§3.1）消掉了第二次往返。句柄与日志目录仍然存在。两者在 `git status` 上都不划算。

---

## 2. 句柄身份与状态

每次执行都会得到一个形如 `sh_<8 位十六进制>` 的 ID 与一个持久目录。状态是：

```
starting -> running -> { completed | failed | cancelled | timed-out | lost }
                 |
                 +--> ready (milestone timestamp, not a state)
```

- 就绪标记出现时，`ready` 最多设置一次。它让终态保持不变，也让进程继续运行。
- `lost` 仅存在于 `scope: "workspace"`。后续 Pi 进程找到了元数据，但无法按 `01-overview.md` 的 C6 证明存活。身份是 `boot_id` + pid + 进程启动时间。
- 元数据记录封存后，终态不可变。所有等待者在那一刻解除等待。
- 终态记录会进入 GC 候选。落定不会删除它。默认保留 24 小时与 100 条终态记录（`04-runtime-architecture.md` §7）。

---

## 3. 契约

工具声明承载调用事实、默认值和截断上限。分布在五个工具上的六条路由提示准则只覆盖加载 `skills/async-shell/SKILL.md` 之前必须做出的决定；渐进暴露生效时，`shell_start` 直接声明，其余延迟操作经 `tool_search` 到达模型；不生效时，全部七个定义直接声明。工作流细节留在该 skill 中（`06-skill-boundaries.md` §3）。渐进暴露只在 `tool_search` 活动且 `codemode.mode` 不为 `only` 时生效，或在设置了 `PI_ASYNC_SHELL_EXPOSURE=native` 且 `tool_search` 活动时生效。生效期间，`shell_start` 保持 direct，其余六个定义在 `jobs` 命名空间下带 deferred 暴露，不改名也不改 Schema。`tool_search` 未活动时，全部七个工具保持 direct 并处于活动状态，避免任何延迟工具依赖不可达的发现路径；扩展自身绝不把 `tool_search` 或 `codemode` 加入活动集。在 `codemode.mode` 为 `only` 或设置了 `PI_ASYNC_SHELL_EXPOSURE=direct` 时，全部七个工具保持 direct；当 `codemode` 活动时，Pi 隐藏其面向 provider 的声明，在 `codemode` 段落中把它们列为独立脚本声明，并经 `ctx.executeTool()` 调用。暴露选择在 `session_start` 和 `before_agent_start` 重新评估，且只在所选暴露变化时重新注册工具。Pi 1.10.0 是已验证的最低宿主版本，旧宿主在扩展加载时失败。

### 3.1 `shell_start`

它接纳一次执行并返回句柄。它只等成功接纳：进程已启动，元数据已写入。它还会为行内落定固定等待至多 1000ms（§3.1），该窗口不可配置。

```ts
interface ShellStartParams {
  command: string;
  /** 2-6 word label for the footer status and the handle list. */
  name?: string;
  cwd?: string;
  /** Explicit values also restore a sensitive variable removed by the default filter. */
  env?: Record<string, string>;
  /** Owner of this execution. Default: "session". */
  scope?: "session" | "workspace";
  /** stdio topology. Default: "pipe". Readiness/prompt use implies "pty". */
  binding?: "pipe" | "pty";
  /** Wall-clock limit. Transitions to timed-out via the cancellation ladder. */
  timeoutSeconds?: number;
  /** Deliver a completion event when nothing is awaiting. Default: true for session, false for workspace. */
  notify?: boolean;
  /** Caller-supplied replay key. Two starts with one request produce one execution. */
  request?: string;
  /** Observe a readiness pattern from spawn; first match sets readyAt without blocking start. */
  ready?: { pattern: string; stream?: "combined" | "stdout" | "stderr" | "ptyView" };
}

interface ShellHandle {
  id: string;
  name: string;
  command: string;
  cwd: string;
  scope: "session" | "workspace";
  binding: "pipe" | "pty";
  status: "starting" | "running" | "completed" | "failed" | "cancelled" | "timed-out" | "lost";
  pid?: number;
  pgid?: number;
  startedAt: number;
  readyAt?: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  log: { dir: string; stdout: string; stderr: string; combined: string; ptyView?: string };
  bytes: { stdout: number; stderr: number; combined: number; capReached: boolean };
  error?: string;
  consumedByAwait?: boolean;
  notifyOnCompletion?: boolean;
  triggerOnCompletion?: boolean;
  delivery?: "steer" | "settle";
  timeoutSeconds?: number;
  ready?: { pattern: string; stream?: "combined" | "stdout" | "stderr" | "ptyView" };
}

// Returned by start, wait and promote, not the full handle.
interface ExecutionView {
  id: string;
  name: string;
  status: ShellStatus;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  output?: string;
  truncated?: boolean;
  ready?: boolean;
}
```

声明的 `ready: {pattern, stream?}` 从 spawn 起观察，首次匹配时记录 `readyAt`，不阻塞启动。命令也可以自行证明健康并创建 `$PI_ASYNC_SHELL_EXEC_DIR/ready`；标记仍是带外的就绪事实。在两种来源之前退出的进程保持 `readyAt` 未设置：退出不会制造就绪。

**行内落定窗口。** 在接纳所需的时间里就结束的命令只花一次工具调用，而不是两次。因此 `shell_start` 会为自己的结果最多挂住固定的 1000ms，同时等待该执行落定。执行落定时，这次调用返回终态句柄与其输出尾部。工具结果本身就是投递，所以落定只到达一次。执行没有落定时，这次调用按原样返回句柄，并释放认领。稍后才落定的命令仍会通过完成通道（§4）到达 Agent。`structuredContent.settledInline` 说明程序收到的是哪一种。

该窗口是便利，不是持久性保证。到期不取消任何东西，也没有任何执行因为某次启动调用不再等待而改变状态。实测从接纳到落定的延迟约为 `pipe` 50ms、`pty` 260ms。默认值覆盖了它该覆盖的范围。

### 3.1a 结果通道

按宿主约定，每个工具返回三个通道。`content` 服务于模型，它有界且人类可读。`structuredContent` 服务于 `codemode` 脚本之类的程序。它有类型，并按 `outputSchema` 校验。`details` 服务于 UI。`structuredContent` 从不进入会话记录。模型读取有类型的值，而不是原始结构化值。

高频结果使用 `ExecutionView`，只含 id、name、status、退出诊断、`ready` 标记以及可选的有界输出/截断标记。`shell_start`、`shell_await` 和 `shell_promote` 返回该视图；完成通知使用同样的紧凑字段。完整 `ShellHandle`（PID、路径、字节统计、策略与所有权）只由显式 `shell_status` 检查返回。TUI 使用完整描述，面向模型的文本保持精简。

### 3.2 `shell_await`

它把一次或多次执行收窄进当前工具调用。**它保持所有权不变，超时不杀死任何东西。** 这是 `errgroup.Wait`／`TaskGroup`／`StructuredTaskScope` 那一面。

这次调用会一直阻塞到它等完，因为 `pi-coding-agent` 里的工具调用无法挂起。因此它是**短形式**。等待长到跨一次轮次边界更便宜时，结束轮次。让完成事件把对话接回来（`01-overview.md` C9）。

```ts
interface ShellAwaitParams {
  ids: string | string[];
  /** all = every handle satisfies the condition; any = first one wins. Default: all. */
  mode?: "all" | "any";
  /** Wait condition. Default: { kind: "exit" }. */
  until?:
    | { kind: "exit" }
    | { kind: "ready" }
    | {
        kind: "output";
        pattern: string;
        stream?: "combined" | "stdout" | "stderr" | "ptyView";
        from?: string;                // opaque Cursor from a previous read/wait
      };
  /** Cap on this call's blocking time. Default 30000, max 50000. Expiry does not terminate anything. */
  waitMs?: number;
  /** Include a bounded tail preview per handle. Default: true. */
  includeOutputPreview?: boolean;
}

interface ShellAwaitResult {
  condition: "exit" | "ready" | "output";
  settled: boolean;              // every requested handle reached a terminal state
  timedOutWaiting: boolean;      // the wait ended by deadline or abort, not by satisfaction
  waitMs: number;                // the wait granted, after the tool applied its ceiling
  matched?: { id: string; line: string; byteOffset: number };
  outcomes: ExecutionView[];     // handles that were terminal when the wait returned
  stillRunning: ExecutionView[]; // handles not terminal then; ready:true marks a readiness match
}
```

三种条件：

- 执行到达终态时，`exit` 满足。
- 声明的启动模式或 `$PI_ASYNC_SHELL_EXEC_DIR/ready` 设置 `readyAt` 时，`ready` 满足，进程可以继续运行。在两种来源之前退出的命令以终态结果结束等待，但保持 `readyAt` 未设置，因此就绪与退出保持区分。
- 声明流上匹配 `pattern` 的一行满足 `output`。未换行的最后一行同样满足。`from` 把 `shell_read` 返回的 Cursor 解析为字节偏移，因此从该游标重复 await 不会再次匹配已应答的提示。省略 `from` 时从字节 0 开始。匹配会报告该行及其字节偏移；因执行落定而结束的等待不报告匹配。

`mode: "any"` 在任一 handle 满足条件时立即返回。`mode: "all"` 等待每个 handle。调用者 await 期间落定的 handle 会被标记 `consumedByAwait`。没有完成消息重复它。

输出等待中，`stream: "ptyView"` 读取终端录制的字节。对 `pty` 执行来说，这与 `combined` 是同一个文件。`pipe` 回退到 `combined`。`ptyView` Cursor 在同一份录制上解析，匹配新字节前会拒绝被截断或滚动的世代。渲染后的屏幕是 `shell_read` 的视图，不是等待流。

### 3.3 `shell_read`

有界检索。每次调用的硬上限是 2000 行或 50 KiB，先到者为准。要从开头读取，传入 `mode: "head"` 用满一次读取预算，超出部分用 `mode: "offset"` 翻页。字节流读取还会返回不透明 `nextCursor`。在相同执行、流与 `consumer` 下把该字符串作为 `cursor` 传回，即可续读新增字节；没有共享的服务端上次读取状态。Cursor 绑定执行 ID、流、消费者、字节位置、文件世代、前缀指纹与校验和，在截断、原地滚动或重写、替换时 fail closed。`ptyView` 读取也会返回带世代校验的 `nextCursor`，尽管视口不可翻页。

`ptyView` 读取是例外。它返回的是视口行，不是文件行，因此不给出下一页：`nextByte` 与 `nextLine` 缺席，附注说明视口不可翻页。它仍返回 `nextCursor`：传回为 `cursor` 会校验录制保持相同世代与前缀指纹，然后重放当前视口；录制被截断、滚动或替换时 fail closed，而不是静默读取偏移错误的行为。回放只覆盖录制的尾部，所以窗口化回放会报告 `truncated`，附注指出窗口范围。窗口内没有换行时，回放改以回车对齐。两者都没有时，附注说明视口无法重建，并指向 `combined`。

```ts
interface ShellReadParams {
  id: string;
  /** ptyView is the rendered terminal screen, binding pty only; not a substitute for the byte log. */
  stream?: "combined" | "stdout" | "stderr" | "ptyView";
  mode?: "tail" | "head" | "offset" | "grep";
  lines?: number;      // default 200, max 2000
  maxBytes?: number;   // default 16384, max 51200
  lineOffset?: number; // 1-based, mode=offset
  byteOffset?: number; // 0-based, mode=offset
  pattern?: string;    // regex, mode=grep
  context?: number;    // default 2, max 20, mode=grep
  stripAnsi?: boolean; // default true
}

interface ShellReadResult {
  id: string;
  status: ShellHandle["status"];
  stream: "combined" | "stdout" | "stderr" | "ptyView";
  text: string;
  truncated: boolean;
  range: { startLine?: number; endLine?: number; startByte?: number; endByte?: number; nextLine?: number; nextByte?: number };
  nextCursor?: string;
  note?: string;
}
```

`pipe` 执行有独立的 `stdout.log`、`stderr.log` 与 `combined.log`。如果 `workspace` 的 `pipe` 执行所请求的 `stdout` 或 `stderr` 文件为空，`shell_read` 会返回 `combined` 并附注。监督器仍为两个作用域写出独立文件。`pty` 执行把两个流合并进一份录制。它的 `stdout` 与 `ptyView` 流名映射到 `combined.log`，而不是第二个文件，因此读取 `stderr` 会报告它已合并。`pipe` 句柄上的 `ptyView` 回退到 `combined` 并附注。

### 3.4 `shell_promote`

它把运行中的 `session` 执行移到 `workspace` 所有权。这就是人们口中的“放到后台”，只是叫法诚实些。

```ts
interface ShellPromoteParams {
  id: string;
  /** `"workspace"` is the only move, and omitting `to` means it. */
  to?: "workspace";
  /** Set notifyOnCompletion on the promoted record. Omitted: leave the current value. */
  adopterNotification?: boolean;
}
```

提升是单向的，运行时把它记录在持久元数据中。已落定的执行不再可提升。`to: "workspace"` 是这次移动，省略 `to` 的调用执行同一次移动。设计不提供降级，因为事后收窄所有权需要重建模型要维护的不变量。`to: "session"` 曾经对已经是 `session` 的执行被当作无操作接受；它命名了一个提升从未有过的方向，现已退役。schema 只提供 `"workspace"`，仍请求 `"session"` 的调用方会得到原因，而不是静默成功（[ADR 0006](../../adr/0006-retire-session-promotion.md)）。要停止已提升的执行，使用 `shell_cancel`。

提升对两种绑定都无损。执行保留同一个进程、同一批日志文件与同一个 pid。运行时释放监督器 stdin 上的所有者监视，写入工作区链接，并在元数据中持久化 `scope: "workspace"`。运行时不重启任何东西。转换时不会丢字节。

### 3.5 `shell_cancel`

```ts
interface ShellCancelParams {
  ids: string | string[];
  /** graceful: SIGTERM to the group, or ^C into a PTY, then wait graceMs. force: skip straight to SIGKILL. */
  ladder?: "graceful" | "force";
  graceMs?: number;  // default 3000
}
```

POSIX 上，它只在进程树缺席被*验证*之后才返回，而不是仅仅发过信号。Windows 上，`verifiedGone` 只覆盖父子闭包可见的进程，结果附注会说明脱离的后代可能存活。验证失败会以 `failed` 加后代泄漏诊断呈现。取消本进程不拥有的执行会返回 `verifiedGone: true` 并附注没有可取消的东西。陌生进程收不到任何信号。

### 3.6 `shell_send`

它通过 stdin IPC 端点向 `pty` 监督器写入：POSIX 上是 Unix domain socket，Windows 上是命名管道。它在 `pipe` 上拒绝，执行落定后也拒绝。写入不要求调用进程拥有执行。因此从重启后认领句柄的 Pi 里也能工作。

```ts
interface ShellSendParams {
  id: string;
  text?: string;
  keys?: string[];            // e.g. ["Enter"], ["Down", "Enter"], ["Ctrl c"]
  /** Wait this long for the screen to change, then return the screen. Default 500ms, max 10000ms. */
  settleMs?: number;
  /** Caller-supplied replay key. A second send with one request sends nothing. */
  request?: string;
}
```

`wrote: false` 意味着监督器没有确认这些字节。端点可能不可用、写入可能超时，也可能是该 request id 已经发送过一次。返回的 `screen` 是 `settleMs` 之后的 `ptyView` 渲染结果。它是便利，不是契约。

`shell_send` 加 `shell_await(until: {kind: "output", pattern, from})` 是 `expect` 循环的手工形式。成熟形态是一串 `(pattern, response)` 步骤。0.2.0 不提供它，原因有二。它严格增加工具面，而可达行为相同。声明式规格里的错误模式会静默失败。await 里的错误模式会产生 Agent 看得见的超时。

### 3.7 `shell_status`

对一个句柄或所有句柄做时点检查。它的提示准则禁止循环轮询。同步靠 `shell_await`。空闲等待靠结束轮次。结果报告 `running`、`ready`，以及本进程是否持有工作区写锁。

---

## 4. 完成语义

以下事实决定是否投递完成事件：

| 事实 | 效果 |
|---|---|
| 对该句柄的 `shell_await` 返回了它的终态 | `consumedByAwait = true`；不投递后续事件 |
| 落定发生在某次 `shell_start` 的行内窗口内 | 启动结果携带它；不投递后续事件 |
| 句柄 `notifyOnCompletion` 为真且没有 await 消费它 | 入队一条完成记录 |
| Agent 正忙 | 记录被合并，在下次 LLM 调用前 steer 投递（新启动的 `delivery` 为 `steer`） |
| Agent 在驻留会话中空闲 | 150 ms 合并窗口后投递一条 `followUp` 消息；非 `workspace` 记录会开启一个模型轮次，`workspace` 记录不触发轮次 |
| 单次宿主到达 `agent_before_settle` | 仍存活、未就绪且句柄 `notifyOnCompletion` 启用的 `session` 工作拖住边界，直到退出或就绪；已落定记录连同 `continue: true` 注入 |
| 所有者是 `session` 且最终 `session_shutdown` 触发 | 所有剩余执行都经取消阶梯回收，包括已就绪与不唤醒 Agent 的工作 |
| 所有者是 `workspace` 且 Pi 先退出 | 记录持久化；通知启用时在下次 `session_start` 呈现 |

单次宿主的等待要求同时满足：`scope: "session"`、状态仍存活、没有 `readyAt`，且句柄 `notifyOnCompletion !== false`（由工具入参 `notify` 设置）。内部等待只观察退出或就绪，不设置 `consumedByAwait`；正常完成通道仍负责投递。服务一旦就绪，即使继续运行也不再拖住边界。

合并很重要。一批十二条命令在一秒内完成，否则会产生十二次唤醒与十二次模型轮次，只为做一个决定。`workspace` 记录不会自行开启轮次。该作用域的 `notifyOnCompletion` 默认为 false，在 `session_start` 呈现的记录作为下一轮消息投递。

新工具启动固定使用 steer：注册表启动时把内部句柄字段设为 `triggerOnCompletion: true` 与 `delivery: "steer"`，调用方只设置 `notify`。完成是下一个决策的信息，而不是整轮结束后的附注。持久化的 `delivery` 与 `triggerOnCompletion` 句柄字段仍保留在 `ShellHandle` 与 `meta.json` 中，用于输出与重载兼容，不再是工具入参。

---

## 5. 界面

- `/async-shell` —— 句柄列表，含 ID、名称、状态、退出码、时长、作用域、绑定、就绪、字节与日志上限。它通过 `ctx.ui.select` 提供 `read tail`／`cancel`。
- `/async-shell run <cmd>` —— 用户发起，以 `scope: "session"` 与 `notify: true` 启动。它使用与 `shell_start` 相同的固定 1s 行内窗口：窗口内落定直接返回结果；稍后落定的 `session` 执行在 Agent 空闲时以 `followUp` 投递并开启新模型轮次，忙时 steer 进当前轮次。`workspace` 记录不触发轮次。
- `/async-shell cancel <id>` 与 `/async-shell read <id>` —— 不经菜单的直接操作。
- 页脚组件：`async-shell: 3 running, 1 ready`。没有运行中或启动中的句柄时清除。
