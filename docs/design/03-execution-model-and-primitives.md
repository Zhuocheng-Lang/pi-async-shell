---
kind: normative
applies_to: 0.4.1
tracks:
  - src/core/types.ts
  - src/extension.ts
---

# 03. Execution Model and Primitives

## 1. Selection Procedure

Answer three questions, in this order. The first sets the scope. The second sets the binding. The third decides only whether to call `shell_await` in the same turn.

1. **Must it survive Pi exiting?** Yes -> `scope: "workspace"` (defaults `notifyOnCompletion: false`). No -> `scope: "session"`, the default. In a single-shot host (`pi -p` text or JSON), work needed only until its completion wake-up remains `session`: the settle boundary waits for it. Work that must outlive final session shutdown answers Yes.
2. **Does the program test `isatty()`, prompt, or drive a TUI?** No -> `binding: "pipe"`. Yes -> `binding: "pty"`. The two answers are exhaustive: terminal interaction belongs to the agent, through `shell_send` and `ptyView` (R3).
3. **Is there independent work to do first?** If yes, start the execution first and `shell_await` later. If no other work remains, ending the turn is cheaper than waiting: a resident session suspends until completion, and a single-shot host holds settlement for pending wake-ups.

Two guards follow from the model, not from policy:

- Every scope combines with every binding. Both bindings promote from `session` to `workspace` without a respawn or a log transition (R2, R4).
- A turn boundary in a resident session leaves a `session` execution running. In a single-shot host, the settle boundary holds pending wake-ups and releases ready or non-waking work to final shutdown. No narrower scope and no settle-time error exist. When the caller needs a causal barrier inside one turn, it calls `shell_await`. The caller keeps the same owner.

When the output does not need to outlive the call, a command expected to finish in a second or two belongs on built-in `bash`. `shell_start` adds a handle, a log directory and a tool round-trip. The inline settle window (§3.1) removes the second round trip. The handle and the log directory remain. Neither pays for itself on `git status`.

---

## 2. Handle Identity and State

Every execution gets an id of the form `sh_<8 hex chars>` and a durable directory. The states are:

```
starting -> running -> { completed | failed | cancelled | timed-out | lost }
                 |
                 +--> ready (milestone timestamp, not a state)
```

- When the ready marker appears, `ready` is set at most once. It leaves terminal state unchanged, and it leaves the process running.
- `lost` exists only for `scope: "workspace"`. A later Pi process found the metadata but could not prove liveness under contract C6 in `01-overview.md`. Identity is `boot_id` + pid + process start time.
- When the metadata record is sealed, terminal states become immutable. Any waiter resolves at that instant.
- A terminal record becomes eligible for GC. Settle leaves it in place. The default retention is 24 hours and 100 terminal records (`04-runtime-architecture.md` §7).

---

## 3. Contracts

Tool declarations carry call facts, defaults, and clamps. Six routing guidelines over five tools cover only decisions needed before loading `skills/async-shell/SKILL.md`; when progressive exposure applies, `shell_start` is declared directly and the deferred operations reach the model through `tool_search`, and otherwise all seven definitions are declared directly. Workflow detail stays in that skill (`06-skill-boundaries.md` §3). Progressive exposure applies only when `tool_search` is active and `codemode.mode` is not `only`, or when `PI_ASYNC_SHELL_EXPOSURE=native` is set and `tool_search` is active. While it applies, `shell_start` stays direct and the other six definitions carry deferred exposure in the `jobs` namespace without renaming them or changing their schemas. When `tool_search` is inactive, all seven stay direct and active so no deferred tool depends on an unreachable discovery path, and the extension never adds `tool_search` or `codemode` to the active set itself. In `codemode.mode` `only`, or with `PI_ASYNC_SHELL_EXPOSURE=direct`, all seven stay direct; when `codemode` is active, Pi hides their provider declarations, lists them as independent script declarations in the `codemode` section, and runs them through `ctx.executeTool()`. Exposure re-evaluates at `session_start` and `before_agent_start` and re-registers tools only when the selected exposure changes. Pi 1.10.0 is the verified minimum host, and older hosts fail at extension load.

### 3.1 `shell_start`

It admits an execution and returns its handle. It waits only for successful admission: the process is spawned and the metadata is written. The one wait it can add is bounded and opt-out: `inlineSettleMs`.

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
  notifyOnCompletion?: boolean;
  /** Start a follow-up turn when that event fires while Pi is idle. Default: true. */
  triggerOnCompletion?: boolean;
  /** When a completion reaches a running agent. Default: "steer". */
  delivery?: "steer" | "settle";
  /** Caller-supplied replay key. Two starts with one request produce one execution. */
  request?: string;
  /** Observe a readiness pattern from spawn; first match sets readyAt without blocking start. */
  ready?: { pattern: string; stream?: "combined" | "stdout" | "stderr" | "ptyView" };
  /** Hold this call open for an immediate settle. Default 1000; 0 returns the handle at once. */
  inlineSettleMs?: number;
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

Declared `ready: {pattern, stream?}` is observed from spawn and records `readyAt` on the first match, without blocking start. A command that proves its own health may instead create `$PI_ASYNC_SHELL_EXEC_DIR/ready`; the marker remains an out-of-band readiness fact. A process that exits before either source keeps `readyAt` unset: exit does not manufacture readiness.

**The inline settle window.** A command that finishes in about the time that admission takes pays one tool call, not two. `shell_start` therefore holds its own result for at most `inlineSettleMs` (default 1000ms) while it waits for the execution to settle. When the execution settles, the call returns the terminal handle and a tail of its output. The tool result is the delivery, so the settle arrives once. When the execution does not settle, the call returns the handle exactly as before and releases the claim. A command that settles later still reaches the agent through the completion channel (§4). `structuredContent.settledInline` says which of the two a program received.

The window is a convenience, not a durability guarantee. Expiry cancels nothing, and no execution changes state because a start call stops waiting. Measured admission-to-settle latency is about 50ms for `pipe` and about 260ms for `pty`. The default covers what it is meant to cover.

### 3.1a Result channels

By host convention, every tool returns three channels. `content` serves the model, and it is bounded and human-readable. `structuredContent` serves programs such as `codemode` scripts. It is typed and validated against `outputSchema`. `details` serves the UI. `structuredContent` never enters the session transcript. The model reads the typed value instead of the raw structured value.

High-frequency results use an `ExecutionView` with id, name, status, exit diagnostics, a `ready` marker and an optional bounded output/truncation marker. Start, wait and promote return this view; completion notices carry the same compact fields. The full `ShellHandle` (PID, paths, byte counts, policy, ownership) is returned only by explicit `shell_status` inspection. TUI uses the full description while model-facing text stays compact.

### 3.2 `shell_await`

It narrows one or more executions into the current tool call. **It keeps ownership fixed, and a timeout kills nothing.** This is the `errgroup.Wait` / `TaskGroup` / `StructuredTaskScope` surface.

This call blocks for as long as it waits, because a tool call in `pi-coding-agent` cannot be suspended. It is therefore the **short form**. When a wait is long enough that crossing a turn boundary is cheaper, end the turn. Let the completion event resume the conversation (`01-overview.md` C9).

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
        since?: number | "now";       // legacy byte anchor when no Cursor exists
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

The three conditions:

- When the execution reaches a terminal state, `exit` is satisfied.
- When `readyAt` is set by the declared start pattern or by `$PI_ASYNC_SHELL_EXEC_DIR/ready`, `ready` is satisfied while the process may keep running. A command that exits before either source ends the wait with a terminal outcome but leaves `readyAt` unset, so ready and exit remain distinct.
- A line matching `pattern` on the declared stream satisfies `output`. A partial final line satisfies it too. `from` resolves a Cursor to its byte offset; when a caller has no Cursor, `since` remains a legacy byte anchor and `since: "now"` records the current end offset. A repeated await therefore cannot re-match an already answered prompt. A match reports the line and byte offset; a wait ended by settlement reports no match.

`mode: "any"` returns as soon as one handle satisfies the condition. `mode: "all"` waits for every handle. A handle that settles during its caller's await is marked `consumedByAwait`. No completion message duplicates it.

In an output wait, `stream: "ptyView"` reads the terminal recording's bytes. For a `pty` execution, that is the same file as `combined`. A `pipe` falls back to `combined`. A `ptyView` Cursor resolves against the same recording and rejects a truncated or rolled generation before matching new bytes. The rendered screen is a `shell_read` view, not a wait stream.

### 3.3 `shell_read`

Bounded retrieval. The hard cap per call is 2000 lines or 50 KiB, whichever comes first. `mode: "all"` is a bounded alias for a head read. It arrived as an agent assumption in real sessions, so it answers with one full read budget and a note that names `nextLine` and `nextByte`; page past it with `mode: "offset"`. A byte-stream read also returns an opaque `nextCursor`. Passing that string as `cursor` with the same execution, stream and `consumer` resumes appended bytes; no server-side last-read state is shared. A cursor binds the execution id, stream, consumer, byte position, file generation, a prefix fingerprint and checksum, and fails closed on truncation, an in-place roll or rewrite, or replacement. A `ptyView` read returns a generation-checked `nextCursor` as well, even though the viewport is not pageable.

A `ptyView` read is the exception. It returns viewport rows rather than file lines, so it names no next page: `nextByte` and `nextLine` are absent, and the note says the viewport is not pageable. It still returns `nextCursor`: passing it as `cursor` checks that the recording kept the same generation and prefix fingerprint, then replays the current viewport; a truncated, rolled or replaced recording fails closed instead of silently reading shifted rows. The replay covers the tail of the recording, so a windowed replay reports `truncated`, and its note names the window. When the window holds no line break, the replay aligns on a carriage return instead. When it holds neither, the note says the viewport could not be reconstructed and points at `combined`.

```ts
interface ShellReadParams {
  id: string;
  /** ptyView is the rendered terminal screen, binding pty only; not a substitute for the byte log. */
  stream?: "combined" | "stdout" | "stderr" | "ptyView";
  mode?: "tail" | "head" | "offset" | "grep" | "all";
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
  totalLines: number;
  totalBytes: number;
  range: { startLine?: number; endLine?: number; startByte?: number; endByte?: number; nextLine?: number; nextByte?: number };
  fullLogPath: string;
  note?: string;
}
```

A `pipe` execution has separate `stdout.log` and `stderr.log` as well as `combined.log`. If a requested `stdout` or `stderr` file of a `workspace` `pipe` execution is empty, `shell_read` returns `combined` with a note. The supervisor still writes separate files at both scopes. A `pty` execution merges both streams into one recording. Its `stdout` and `ptyView` stream names map to `combined.log` rather than to a second file, so a read of `stderr` reports that it is merged. `ptyView` on a `pipe` handle falls back to `combined` with a note.

### 3.4 `shell_promote`

It moves a live `session` execution to `workspace` ownership. This is the operation people call "backgrounding", named honestly.

```ts
interface ShellPromoteParams {
  id: string;
  /** `"workspace"` is the only move, and omitting `to` means it. */
  to?: "workspace";
  /** Set notifyOnCompletion on the promoted record. Omitted: leave the current value. */
  adopterNotification?: boolean;
}
```

Promotion is one-directional, and the runtime records it in the durable metadata. A settled execution is no longer eligible for promotion. `to: "workspace"` is the move, and a call that omits `to` performs the same move. The design offers no demotion, because narrowing ownership after the fact would require re-establishing invariants that the model exists to preserve. The value `to: "session"` used to be accepted as a no-op on an execution that was already `session`; it named a direction promotion never had, and it is retired. The schema offers `"workspace"` alone, and a caller that still asks for `"session"` gets the reason instead of a silent success ([ADR 0006](../adr/0006-retire-session-promotion.md)). To stop a promoted execution, use `shell_cancel`.

Promotion is lossless for both bindings. The execution keeps the same process, the same log files and the same pid. The runtime releases the supervisor's stdin owner watch, writes a workspace link, and persists `scope: "workspace"` in the metadata. The runtime respawns nothing. No byte is lost at the transition.

### 3.5 `shell_cancel`

```ts
interface ShellCancelParams {
  ids: string | string[];
  /** graceful: SIGTERM to the group, or ^C into a PTY, then wait graceMs. force: skip straight to SIGKILL. */
  ladder?: "graceful" | "force";
  graceMs?: number;  // default 3000
}
```

On POSIX, it resolves only after tree absence is *verified*, not merely signalled. On Windows, `verifiedGone` covers only processes visible to the parent/child closure, and the result note states that detached descendants may survive. A verification failure surfaces as `failed` with a descendant-leak diagnostic. Cancelling an execution that this process does not own returns `verifiedGone: true` with a note that there is nothing to cancel. A stranger's process receives no signal.

### 3.6 `shell_send`

It writes to the `pty` supervisor through its stdin IPC endpoint: a Unix domain socket on POSIX or a named pipe on Windows. It refuses on `pipe`, and it refuses once the execution has settled. The write does not need the calling process to own the execution. It therefore works from a Pi that adopted the handle after a restart.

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

`wrote: false` means the supervisor did not acknowledge the bytes. The endpoint may be unavailable, the write may have timed out, or this request id may already have sent once. The returned `screen` is the rendered `ptyView` after `settleMs`. It is a convenience, not the contract.

`shell_send` plus `shell_await(until: {kind: "output", pattern, from})` is the manual form of the `expect` loop. The mature declarative form is a sequence of `(pattern, response)` steps. 0.2.0 omits it, for two reasons. It is strictly more tool surface for the same reachable behaviour. A wrong pattern in a declarative spec fails silently. A wrong pattern in an await produces a timeout that the agent can see.

### 3.7 `shell_status`

Point-in-time inspection of one handle or of all handles. Its prompt guideline forbids polling in a loop. `shell_await` provides synchronisation. Ending the turn provides idle waiting. The result reports `running`, `ready` and whether this process owns the workspace writer lock.

---

## 4. Completion Semantics

These facts determine whether a completion event is delivered:

| Fact | Effect |
|---|---|
| A `shell_await` on this handle returns its terminal state | `consumedByAwait = true`; no follow-up event |
| The settle lands inside a `shell_start` inline window | the start result carries it; no follow-up event |
| `notifyOnCompletion` is true and no await consumed it | enqueue a completion record |
| The agent is busy, `delivery: "steer"` (default) | records are coalesced and steered before the next LLM call |
| The agent is busy, `delivery: "settle"` | records are coalesced and injected once at `agent_before_settle` |
| The agent is idle in a resident session | one follow-up message after a 150 ms coalescing window; `triggerOnCompletion` decides whether a turn starts |
| A single-shot host reaches `agent_before_settle` | live, unready `session` work with notification and triggering enabled holds the boundary until exit or readiness; settled records are injected with `continue: true` |
| Owner is `session` and final `session_shutdown` fires | every remaining execution is reaped through the cancellation ladder, including ready and non-waking work |
| Owner is `workspace` and Pi exits first | record persists; surfaced on the next `session_start` when notification is enabled |

The single-shot hold requires all of these properties: `scope: "session"`, a live status, no `readyAt`, `notifyOnCompletion !== false`, and `triggerOnCompletion !== false`. Its internal wait observes exit or readiness without setting `consumedByAwait`; the normal completion channel remains the delivery. A service that becomes ready stops holding even while it keeps running.

Coalescing matters. A batch of twelve commands that finish within a second would otherwise produce twelve wake-ups and twelve model turns for one decision. A `workspace` record starts no turn by itself. `notifyOnCompletion` defaults to false for that scope, and a record surfaced at `session_start` is delivered as a next-turn message.

Steering is the default. A completion is information for the next decision, not a postscript to the run. `delivery: "settle"` keeps the earlier behaviour for a plan that must run uninterrupted. The record is held and injected at `agent_before_settle` with `continue: true`, so the run stays alive for it. This package's settle boundary defines the second mode, not Pi's `deliverAs: "followUp"`. A follow-up message is delivered at the same tool-batch boundary as a steer message. It is no opt-out from mid-run delivery.

---

## 5. Surfaces

- `/async-shell` — list of handles with id, name, status, exit code, duration, scope, binding, readiness, bytes and log cap. It offers `read tail` / `cancel` through `ctx.ui.select`.
- `/async-shell run <cmd>` — user-initiated, `scope: session`, `notifyOnCompletion: true`, `triggerOnCompletion: false`. It reports back but does not fire a model turn.
- `/async-shell cancel <id>` and `/async-shell read <id>` — direct actions without the menu.
- Footer widget: `async-shell: 3 running, 1 ready`. It clears when no handle is running or starting.
