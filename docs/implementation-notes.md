---
kind: notes
applies_to: 0.4.0
tracks:
  - src/application/types.ts
  - src/application/shell-service.ts
  - src/application/completion-coordinator.ts
  - src/application/result-views.ts
  - src/core/log-cursor.ts
  - src/core/registry.ts
  - src/core/records.ts
  - src/core/log-manager.ts
  - src/core/keys.ts
  - src/core/utf8.ts
  - src/core/pattern.ts
  - src/core/spawn.ts
  - src/core/platform/capabilities.ts
  - src/core/platform/linux.ts
  - src/core/platform/darwin.ts
  - src/core/platform/containment.ts
  - src/core/platform/containment-core.ts
  - src/core/platform/identity.ts
  - src/core/paths.ts
  - src/presentation.ts
  - src/extension.ts
  - src/feedback/types.ts
  - src/feedback/preferences.ts
  - src/feedback/observer.ts
  - src/feedback/card.ts
  - src/feedback/delivery.ts
  - src/feedback/controller.ts
  - src/feedback/mount.ts
  - src/feedback/version.ts
  - scripts/prompt-surface.ts
  - scripts/check-layer-boundaries.ts
---

# Implementation Notes

**Status:** 0.2.0. The full test suite passes. The type checker is clean. The comparison benchmark in [`bench/REPORT.md`](../bench/REPORT.md) reproduces every claim the design makes about scope, binding, output, and persistence. §6 records what changed in 0.2.0.

This document records what the code does and the decisions that are easy to get wrong. It names the test that proves each contract and the limits a reader knows before relying on the package.

---

## 1. What exists

| Phase (from `04-runtime-architecture.md` §8) | State |
|---|---|
| Phase 1 — registry, `pipe`, `session` scope, log manager, await, cancel, containment, reload handoff | Implemented |
| Phase 2 — `pty`, `shell_send`, ready marker and pattern waits, the durable socket recipe, `ptyView` | Implemented |
| Phase 3 — `workspace` scope, re-adoption, `lost`, writer lock, GC, `/async-shell` | Implemented |
| 0.2.0 — universal pipe supervisor, lossless promotion, Linux/procfs guards, credential filter, ready marker, partial-line patterns | Implemented |
| Unreleased — deterministic friction observer, deferred opt-in, zero-payload card, `gh` delivery, `/async-shell-feedback` | Implemented |
| Unreleased — incident-anchored cards, recovery-aware fallback, failure classification, wait facts in a trace | Implemented |
| Unreleased — macOS support through capability-selected identity and containment, Node-written pid.json, portable timestamps | Implemented |
| Unreleased — node-pty on Linux and macOS, socket-based PTY input, stdin owner watches | Implemented; Windows phase 1 is staged and disabled in this release |

Layout:

```text
src/extension.ts            Pi Adapter: composition, 7 tools, lifecycle, commands, footer status
src/application/types.ts    ShellKernel, completion port, call context, Application input/output types
src/application/shell-service.ts seven execution use cases, clamps, previews, completion consumption
src/application/completion-coordinator.ts wait ownership, notification outbox, delivery and recovery
src/application/result-views.ts compact start/wait projections of the internal execution record
src/core/log-cursor.ts opaque per-consumer log positions with generation checks
src/presentation.ts         every string a person or a model reads back, types only below it
src/core/registry.ts        handles, scopes, waiters, completion, cancel ladder, adoption, GC
src/core/spawn.ts           supervisor launch, environment filtering, PTY geometry and IPC paths
src/core/supervisor/pipe-supervisor.mjs detached pipe owner: file logs, cap, stdin watch, exit record
src/core/supervisor/pty-supervisor.mjs  detached node-pty owner: recording, socket input, exit record
src/core/supervisor/supervisor-control.mjs stdin owner watch and platform cancellation
src/core/supervisor/supervisor-io.mjs the two records a supervisor writes, in plain JavaScript
src/core/supervisor/recording-writer.mjs bounded pty recording: consume, append to the cap, drop the rest
src/core/records.ts         atomic JSON, log deltas, the stdin IPC client, a replay key's file name
src/core/log-manager.ts     durable output, sparse line index, drain-not-kill cap, read modes
src/core/utf8.ts            where a byte window may end
src/core/keys.ts            key names to the bytes a terminal would have sent
src/core/pattern.ts         the bounded pattern compiler shared by grep and await
src/core/screen.ts          terminal replay: escape parsing, cursor addressing, viewport
src/core/platform/capabilities.ts  capability values (procfs, signals, pty, ipc, identity) and assertSupported
src/core/platform/linux.ts         procfs identity and containment implementation
src/core/platform/darwin.ts        sysctl/ps identity and containment implementation
src/core/platform/win32.ts         CIM identity, ppid-only containment, and taskkill implementation
src/core/platform/containment.ts   portable facade over the selected platform fence
src/core/platform/containment-core.ts shared tag + identity + group fence algorithm
src/core/platform/identity.ts      portable facade over the selected platform identity
src/core/shell-policy.ts    POSIX and Windows shell resolution, dialect arguments, pipeline status
src/core/readiness.ts       the $PI_ASYNC_SHELL_EXEC_DIR/ready marker
src/core/paths.ts           registry layout, .gitignore, garbage collection
src/core/reload-hub.ts      process-global /reload handoff slot with a claim deadline
src/core/workspace-lock.ts  one-writer lock with stale-holder detection
src/feedback/               friction observer, preference, card, delivery, and the deferred prompt
tests/                      process, durability, and real Pi SDK tests driven by a faux provider
bench/                      comparison harness, scenarios, and the generated report
```

---

## 2. Evidence

Run:

```bash
node scripts/link-host.ts   # link the Pi host packages into ./node_modules
pnpm typecheck               # tsc --noEmit
pnpm check:layers            # Kernel/Application cannot import Pi or the Adapter
pnpm test                    # node --test --test-concurrency=1 tests/
pnpm bench                   # writes bench/REPORT.md and bench/out/results.json
```

Windows parser and path tests use injected fixtures and run on any host. `tests/windows-smoke.test.ts` runs its owner-exit, adoption, cancellation, and ConPTY cases only on `win32`. This document does not record a successful real-Windows run or Windows-specific ConPTY fixtures. Those remain acceptance evidence, not a claim inferred from POSIX results.

### Exposure and execution contracts

[RFC 0005](rfcs/0005-shell-exposure-and-contracts.md) separates declaration size from execution behaviour.
`pnpm run surface:check` checks the shipped definitions. `pnpm test` exercises
the observable contracts below. A candidate must pass the same checks for
outcomes and notifications before it can replace the current tools.

Contract-to-evidence map:

| Contract | Evidence |
|---|---|
| Application use cases need no Pi session | `shell-service.test.ts` (all eleven tests, including "ShellService executes real Kernel use cases with no Pi session") |
| Kernel and Application import only Node builtins and their own layers | `layer-boundaries.test.ts` (positive and negative fixtures, including unlisted packages and paths), `pnpm check:layers` in `pnpm verify` |
| Start readiness and unified wait conditions | `workflow.test.ts` (spawn observation, exit-before-ready, output Cursor wait, PTY workflow, budget separation), `extension-e2e.test.ts` (real Pi readiness/output contract) |
| Compact result views and bound log cursors | `result-views.test.ts`, `log-cursor.test.ts`, `extension-e2e.test.ts` (opaque cursor resume), `bench/result-cost.ts` |
| Completion ownership, coalescing, failure and recovery | `completion-coordinator.test.ts` (thirteen deterministic and randomized tests), `pnpm run spec` |
| Completion delivery — one report per outcome across overlapping waits | `extension-e2e.test.ts` ("two waits on one handle both report the exit and neither is announced", "an await in mode all holds a sibling's settle until both are reported", "an aborted await hands its held settle back to the completion channel") |
| Expiry, abort and readiness never consume an exit | `extension-e2e.test.ts` ("a wait that expires before the exit leaves the outcome to the completion channel"), `registry.test.ts` ("an expired await does not kill the work", "aborting an await detaches the waiter only") |
| Candidate exposure preserves seven operations and stays under the shipped cost | `exposure-contract.test.ts` |
| R1 — scope decides who reaps; the wait decides who proceeds | `registry.test.ts` (await all/any, expiry does not kill), `extension-e2e.test.ts` ("a default session execution survives agent settling in a resident session", "print mode holds settlement for waking session work", "json mode holds settlement for waking session work", "print mode releases ready and non-waking companions to session shutdown", "a disposed single-shot session releases its hold without reading a stale context"), `registry.test.ts` ("turn scope is rejected instead of acquiring settle-time semantics") |
| R2 — `workspace` + `pty` is reachable | `pty.test.ts` ("workspace + pty is a reachable cell, not a coercion"), `registry.test.ts` ("promotion widens default pipe and pty sessions to workspace"), `pty-durability.test.ts` ("a workspace pty survives a hard Pi exit and is re-adopted", "a promoted pty survives the Pi that promoted it") |
| R3 — no attach surface; terminal interaction is agent-only | `registry.test.ts` ("shell_send refuses on a pipe binding"), `extension-e2e.test.ts` (the seven-tool list is asserted) |
| R4 — `pipe` keeps its data path out of the owner process | `workspace.test.ts` ("a workspace execution survives its parent and is re-adopted"), `pty-durability.test.ts` ("a promoted default pipe survives the Pi that promoted it") |
| C1 — states; readiness is a milestone | `registry.test.ts` ("the ready marker works without any shell_start readiness declaration", "timeoutSeconds settles as timed-out through the ladder") |
| C2 — readiness is a wait condition | `registry.test.ts` ("a ready marker works without any shell_start readiness declaration"), `registry.test.ts` ("an await pattern observes only the selected stream", "a pattern wait with since=now cannot re-match an answered prompt", "an await pattern matches a prompt before a newline arrives") |
| C3 — completion is an event, not a poll | `extension-e2e.test.ts` ("three completions coalesce into one message") |
| A settle is reported once | `extension-e2e.test.ts` ("a command that settles inside the start call returns its result there", "an await that reports the settle does not announce it again", "an await in mode all holds a sibling's settle until both are reported", "an aborted await hands its held settle back to the completion channel", "a command that outlives the inline window keeps the handle and still notifies", "inlineSettleMs: 0 returns at once and leaves the completion channel alone", "inline settle handles undefined and aborted signals without losing notifications") |
| C4 — cancellation ladder + verification | `registry.test.ts` ("cancel proves the tree is gone, including a setsid escapee", "the fence reaches a child that cleared its env and lost its parent", "graceful cancel uses SIGTERM before the fence") |
| C5 — drain, never stop reading | `registry.test.ts` ("the session pipe log cap drains instead of killing or blocking the child", "the workspace pipe log cap drains instead of killing or blocking the child"), `pty.test.ts` ("a pty recording stops at the log cap without killing the command") |
| C6 — `(boot_id, pid, start)` identity | `workspace.test.ts` ("a workspace execution that exited while Pi was away is finalized on adoption", "an unprovable workspace record becomes lost, never completed", "adoption stops at the restart limit and records the reason"), `src/core/platform/identity.ts` |
| C7 — terminal interaction never changes semantics | `pty.test.ts` ("ptyView is the rendered screen, not the raw stream", "a ptyView read is a viewport, and only a byte stream names a next page"), `screen.test.ts` (fourteen cases) |
| C8 — replay safety is declared | `registry.test.ts` ("a request id makes shell_start replay-safe"), `pty.test.ts` ("a request id makes shell_send replay-safe") |
| C9 — `shell_await` is the short form | Prompt guidelines; `extension-e2e.test.ts` uses it for a short command |
| C10 — one writer, read-only observers | `workspace.test.ts` ("one writer owns the workspace; a second process is read-only", "workspace locks recover stale or corrupt holders and never release another pid", "a read-only observer never adopts workspace handles", "a read-only observer can inspect but cannot mutate workspace executions") |
| `/reload` handoff | `reload.test.ts` ("a claimed registry keeps its live handles across the reload"), `extension-e2e.test.ts` ("/reload hands live handles to the new activation") |
| Session isolation | `extension-e2e.test.ts` ("a disposed session cannot deliver completions into its replacement") |
| GC safety | `maintenance.test.ts` ("GC removes expired terminal history but never running or current-session records", "GC count eviction keeps the newest terminal records and observes a grace period", "registry initialization creates a non-destructive gitignore") |
| Shell policy, credential filter, platform capabilities | `maintenance.test.ts` ("the default command shell is bash, not the ambient non-POSIX login shell", "sensitive ambient variables are filtered and explicit env values win", "platform capabilities select the supported implementation"), `platform.test.ts` ("darwin boot id parses sysctl kern.boottime", "darwin process table parses one ps snapshot"), `win32.test.ts` (CIM fixture parsing), `windows-paths.test.ts` (junction target normalization) |
| Windows runtime acceptance | `windows-smoke.test.ts` runs owner-exit, adoption, cancellation, and ConPTY smoke cases only on Windows; no passing real-Windows result is recorded here |
| Log reads | `log-manager.test.ts` (index and rebuild, head, tail, offset by line and byte, disjoint grep, maxBytes, ANSI, UTF-8 paging, screen reads, empty log) |

---

## 3. Implementation Decisions Worth Recording

### 3.1 Every execution's output is file-backed from spawn

The first design gave `session` pipes an in-process tee and only `workspace` pipes a file. That made promotion impossible for the default binding. A live process's descriptors cannot be rebound. A promoted pipe would have kept writing into a pipe whose reader died with Pi.

0.2.0 makes the detached pipe supervisor universal. At both scopes the child's stdout and stderr are pipes owned by `pipe-supervisor.mjs`, which writes `stdout.log`, `stderr.log` and `combined.log`. The only scope difference is the owner watch on the supervisor's stdin. Promotion writes `release\n` into that watch, and the supervisor stops watching without touching the command. The same process, pid and files continue. No byte is lost at the transition.

Evidence: `pty-durability.test.ts` — "a promoted default pipe survives the Pi that promoted it". `registry.test.ts` — "promotion widens default pipe and pty sessions to workspace".

### 3.2 `ptyView` is a rendered screen, and the runtime writes the recording

`pty-supervisor.mjs` owns the terminal through `node-pty` and passes each `onData` chunk to the bounded recording writer for `combined.log`. A PTY merges stdout and stderr, so the log manager maps the `stdout` and `ptyView` stream names to that same recording instead of creating symlinks. `stderr` reads and waits also map to `combined` and say so.

`shell_read({ stream: "ptyView" })` returns the viewport instead of those bytes. It replays the tail of the recording through the screen model in `src/core/screen.ts`. A carriage return overwrites the line. Cursor addressing redraws in place. An erased line is gone. Output that scrolled past the height is out of view. A prompt that was drawn forty times answers "what is on the screen" with one frame. The raw stream is still available as `combined`.

The replay reports what it did. It covers the tail of the recording, so a read whose window did not start at byte 0 reports `truncated`, and its note names the window. A window that holds no line break aligns on a carriage return instead: a progress bar that only draws with `\r` has no newline to align on, and reading "no newline" as "nothing to replay" reported an empty screen for 300 KiB of output. A window with neither boundary says the viewport could not be reconstructed and points at `combined`, because an unreconstructable screen is not an empty one. The geometry comes from the `pty-size` record the spawn wrote, so the replay uses the size the child got; a record that cannot be read is reported as assumed. `shell_send` reaches the viewport through the same path instead of re-entering the tool-facing read, so the screen it returns cannot disagree with a `shell_read`.

The model covers the sequences a terminal UI emits (CR, LF, BS, TAB, CSI cursor motion and erase). It also covers line and character insertion and deletion, and save/restore. It consumes the rest without printing it. The model omits wide characters and the alternate screen buffer. §4 lists both.

### 3.3 `node-pty` runs the configured shell directly

The PTY supervisor passes the resolved shell and its dialect-specific argument array to `pty.spawn`. No ambient `$SHELL`, generated launcher, or second command parser sits between the runtime and the command. The supervisor loads the optional native module itself, so a missing or incompatible backend fails that one `pty` request through the startup handshake, never loads native code into Pi, and leaves `pipe` available.

### 3.4 `combined.log` has one writer per binding

A `pipe` execution's combined log is the supervisor's arrival-order tee of stdout and stderr, which is the ordering a terminal would show. A `pty` execution's combined log is the `node-pty` recording, which carries terminal control sequences, CRLF where the backend emits it, and echoed input. Both are observations of one stream, not a second source of truth. `shell_read` normalizes CRLF for a line-oriented read.

### 3.5 The ready marker needs a path the program can write

The convention is `$PI_ASYNC_SHELL_EXEC_DIR/ready`, so every spawn exports `PI_ASYNC_SHELL_EXEC_DIR` (and `PI_ASYNC_SHELL_EXEC` for containment). A program writes `touch "$PI_ASYNC_SHELL_EXEC_DIR/ready"`, and the registry observes it on the next poll or await. Without the variable the convention would be unusable from a command that does not know its own execution directory.

### 3.6 The shell policy selects a dialect explicitly

When the environment sets `PI_ASYNC_SHELL`, `resolveShell` returns that value. On POSIX it otherwise selects `/bin/bash` and then `/bin/sh`, ignoring ambient `$SHELL`. On Windows it probes the standard Git Bash installation and `bash.exe` on `PATH` before last-resort PowerShell and `cmd.exe` candidates. Git Bash is the phase 1 Windows dialect. PowerShell receives an encoded command and an explicit exit-status handoff; PowerShell and `cmd.exe` report `exitSource: "last-command"`, never `pipefail`. The `shell_start` description carries the chosen shell and its origin. The POSIX shell set excludes `fish`, and diagnostics classify an explicit `PI_ASYNC_SHELL=fish` as non-POSIX.

Evidence: `maintenance.test.ts` — "the default command shell is bash, not the ambient non-POSIX login shell".

### 3.7 Completion coalescing has a short debounce, and steering is the default

Three commands that settle within a few milliseconds of each other would otherwise produce three messages for one decision. Deliveries therefore wait one 150 ms window. Every record is still delivered. Only the number of messages collapses. A `workspace` record never starts a turn. Its `notifyOnCompletion` defaults to false. The runtime delivers a record surfaced at `session_start` as a next-turn message.

While the agent is running, the runtime steers a record in before the next LLM call. A completion that lands mid-run therefore informs the next decision instead of arriving after the run is over. `delivery: "settle"` holds it for `agent_before_settle`, which injects it with `continue: true` and keeps the run alive for it. This package's settle boundary defines the second mode, not Pi's `deliverAs: "followUp"`. A follow-up message arrives at the same tool-batch boundary as a steer message. It is not an opt-out from mid-run delivery.

Evidence: `extension-e2e.test.ts` — "three completions coalesce into one message". The same file covers "a completion steers into the next LLM call of a running turn". It also covers "delivery settle holds a completion until the run has no more work".

### 3.8 `/async-shell` is a list plus a select menu

The design describes a list plus per-handle actions. 0.2.0 renders the list through `ctx.ui.notify` and offers `read tail` / `cancel` through `ctx.ui.select`, plus the `run`, `cancel`, and `read` subcommands. The footer status widget matches the design. A full overlay would be presentation work that does not change any contract.

### 3.9 The `pty` recipe is detached, file-bound and socket-fed

The first `pty` recipe spawned `script` with three pipes owned by Pi. That made the PTY a child of the Pi process in every way that matters. A `kill -9` left `script` and its grandchild alive with their output silently discarded. No later Pi process could reach them. The old design text turned that accident into a rule ("a PTY master cannot outlive Pi"), which was wrong.

The detached `pty-supervisor.mjs` now owns the terminal through `node-pty`, writes `pid.json` through the shared identity module, and seals `exit.json` from the PTY exit event. Its `onData` callback feeds the bounded `combined.log` writer. Nothing in the data path belongs to Pi, so a workspace execution survives a hard exit and can be adopted later.

Input uses a `net` server in the supervisor. The endpoint is `stdin.sock` on POSIX, with a short temporary-directory fallback for long socket paths, or an execution-scoped `\\.\pipe\pi-async-shell-...` name on Windows. `shell_send` connects with a write timeout and waits for the supervisor's acknowledgement; Windows named pipes cannot half-close before receiving it, so the receiver ends the socket with an explicit status byte. The old FIFO, nonblocking-open loop, generated shell wrapper and launcher, fd 3/fd 4 plumbing, and `stty` call are gone. Geometry is a `node-pty` constructor argument recorded in `pty-size`, so replay still uses the child's dimensions. Both bindings use the same supervisor-stdin owner watch as the pipe path.

### 3.10 Adoption requires the writer lock

Unless this process owns the workspace lock, `adoptWorkspace()` returns nothing. An observer still reads status and logs from disk, but it never becomes an owner by accident (C10). Starting or promoting into the workspace, sending to a workspace terminal, and cancelling a live workspace execution require the same writer lock. Surfacing a workspace completion also writes a `.surfaced` marker, so it is writer-only for the same reason.

### 3.11 Sensitive environment variables are filtered by default

`filterEnvironment` drops keys matching `*_API_KEY`, `*_API_SECRET`, `*_SECRET_KEY`, `*_ACCESS_TOKEN`, `*_AUTH_TOKEN`, `*_SESSION_TOKEN`, `*_PRIVATE_KEY`. It also drops an exact set of common cloud and registry tokens: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AZURE_CLIENT_SECRET`, `DOCKER_AUTH_CONFIG`, `GH_TOKEN`, `GITHUB_TOKEN`, `GITLAB_TOKEN`, `GOOGLE_APPLICATION_CREDENTIALS`, `HF_TOKEN`, `NPM_TOKEN`. Explicit `shell_start.env` values win, which is also how a caller restores one variable deliberately. The filter is not a sandbox. A command still has the user's filesystem and network permissions. Tool arguments can enter the session transcript.

Evidence: `maintenance.test.ts` — "sensitive ambient variables are filtered and explicit env values win".

### 3.12 GC removes only sealed, terminal records

The registry creates `.pi/async-shell/.gitignore` containing `*` with the no-replace flag, then runs GC at construction and hourly. It removes terminal records older than 24 hours, and terminal records beyond the newest 100 once they are at least five minutes old. GC leaves untouched a running or nonterminal record, a record protected by a loaded handle, and a record in the current session directory. The same pass removes orphan request records older than the retention window.

Evidence: `maintenance.test.ts` — the three GC and gitignore tests.

### 3.13 A settle is claimed by the call that reports it

For `inlineSettleMs`, `shell_start` holds its own result. A command that ends immediately then costs one tool round trip instead of two. The ordering is the whole design. `finalize` hands the record to `onSettle` before any waiter observes the terminal state. A wait that starts afterwards is therefore too late to suppress the completion message.

The fix is a claim taken before the wait, not a flag applied after it. A call that will report outcomes claims every id it names, and `onSettle` holds a record for a claimed id instead of queueing it. A held record starts no coalescing window, so a settle that lands while the call still waits for a sibling cannot leave as a completion message. When the call returns and it was not aborted, it consumes the terminal outcomes it reports: the held record is dropped, any record already in the queue is withdrawn, and the id is marked delivered. Releasing the claim returns whatever it still holds to the completion channel. That release is what keeps an abort, an expired wait, a readiness wait and a `mode: "any"` wait whose other handles settle later correct. Claims are reference-counted, because two waits can name one handle.

An aborted wait is not a delivery, because its result may never reach the model. `awaitHandles` therefore marks `consumedByAwait` only for a waiter that can still report: an abort returns the outcomes it observed and leaves the flag, its metadata and the completion record alone.

The same rule covers a `workspace` record. An await that consumed one already delivered it as a tool result, so `workspaceCompletions` marks the record `.surfaced` instead of offering it at the next `session_start` as news from an unwatched execution.

No execution changes state because a call stopped waiting.

Evidence: `extension-e2e.test.ts` — "an await in mode all holds a sibling's settle until both are reported", "an aborted await hands its held settle back to the completion channel"; `workspace.test.ts` — "a workspace completion an await reported is not surfaced again".

### 3.14 Timeout and await observe finalized cleanup, not status labels

`enforceTimeout` sets the `timed-out` label early. The runtime seals the record only after the graceful signal, the grace period, the fence and `verifyGone`. While the captured identity is still alive, the exit watcher refuses to finalize. A supervisor's `exit.json` therefore cannot make a still-running tree look settled. `shell_cancel` waits for the same `finalized` event rather than for a status string. This is what makes "cancel returns after the tree is gone" true rather than aspirational.

### 3.15 A result note belongs in both channels

By host convention, `content` is what the model reads and `structuredContent` is what a program reads. The clamping notices (`waitMs` above 50 s, `inlineSettleMs` above 10 s) and the end-the-turn advice after a full-length wait existed only in `content`, so a `codemode` script that read `tools.shell_await(...)` lost them: it saw a bounded wait with no explanation and no instruction about what to do next. Both results now carry a `note` field with the same text, and `ShellStartResult` and `ShellAwaitResult` name it in the type.

The timeout advice answers capability rather than duration. `shell_await` reads the handles it left running: a live `session` handle that notifies and triggers a turn after it settles can resume the work through a completion event, so the note ends the turn. A `workspace` handle, a handle that already reached readiness, or a readiness or pattern condition promises no such continuation, and the note says so instead. Asking for 45 s rather than the 50 s ceiling no longer changes what the note recommends, which is what issue #4 showed: three blocking waits on one handle, and advice that invited a fourth.

Evidence: `extension-e2e.test.ts` — "oversized wait and inline-settle values are clamped with a visible note", "an expired wait ends the turn only when completion can resume it".

### 3.16 A terminal no longer inherits a shell wrapper's signal dispositions

The removed POSIX wrapper created a signal-disposition trap: a shell could start its terminal process as an asynchronous job, which POSIX starts with SIGINT and SIGQUIT ignored. A non-interactive shell cannot reliably reset dispositions inherited that way, so an echoed `^C` could appear in the recording without interrupting the foreground command.

`pty-supervisor.mjs` now calls `node-pty` directly. No intermediate asynchronous shell job sets the command's dispositions. `shell_send` still encodes Ctrl+C as `0x03` and delivers it through the input socket. After the grace period, cancellation enters the platform fence: POSIX can signal process groups, while Windows uses the observable descendant tree and `taskkill /T /F`. The Windows smoke test covers terminal input and rendered output only when it runs on Windows; this document does not claim that result.

Evidence: `pty.test.ts` — "a pty does not hand its command an ignored SIGINT", "a pty cancel interrupts the terminal instead of waiting out the grace period"; `pty-durability.test.ts` — "a workspace pty survives a hard Pi exit and is re-adopted". These are POSIX regression references, not real-Windows evidence.

### 3.17 A record is only replayed for the key and the tool that wrote it

A `request` key becomes a file name, and the sanitizer is lossy: `"build one"`
and `"build/one"` both reduce to `build_one`. Replaying on the sanitized name
alone would answer the second call with the first call's handle, so the command
never runs and the tool reports success. A key the sanitizer changed therefore
carries a digest of the exact string the caller passed. The tool is part of the
name as well, because `shell_start` and `shell_send` share one key space and a
start record must never answer for a keystroke.

Evidence: `registry.test.ts` — "two request keys that sanitize alike stay two executions"; `pty.test.ts` — "a start request key and a send request key are separate namespaces".

### 3.18 A pty recording is bounded inside its supervisor

The old terminal program wrote the recording into `combined.log` itself, so the file grew for as long as the terminal ran. Its own output-limit option was rejected because it ended the session at the limit, turning a logging cap into a command failure. That is the one thing C5 forbids.

The `node-pty` supervisor now passes every output chunk through `openRecording` in `src/core/supervisor/recording-writer.mjs`. The supervisor keeps consuming terminal output while the writer appends at most `maxLogBytes`, drops the rest, and writes `log-cap.json` — the same file, the same cap and the same meaning the pipe supervisor gives them. The PTY exit event supplies the execution status directly; no shell pipeline or pipeline-status side file remains.

The retained bytes are the beginning of the recording. A prefix keeps every byte
offset the line index has cached, which front truncation and rotation would both
break, and it matches the pipe path, which keeps the head and drops the tail too.

Evidence: `pty.test.ts` — "a pty recording stops at the log cap without killing the command"; `pty-durability.test.ts` — "an unpromoted session pty stops when its owner is killed".

---

### 3.19 A module is split by change reason, not by layer

`node scripts/dsm.ts` builds the import matrix, partitions it by strongly
connected component and reports propagation cost. It is a report, not a gate: it
runs in `pnpm dsm` and not in `pnpm verify`, and `docs/adr/0008-read-coupling-from-a-matrix.md`
records why no analyser dependency was added for it.

The matrix orders a module before the modules that depend on it, so a
below-diagonal mark is structure and an above-diagonal mark is a feedback edge.
The tree has none of the second kind. What it had was two nodes holding 52% of
the lines, and one of them carried five unrelated change reasons. Four of them
were already leaves, so they moved out unchanged: `keys.ts` (the key table),
`utf8.ts` (the window boundary both readers need), `records.ts` (atomic JSON,
log deltas, the FIFO, a replay key's name) and `presentation.ts` (every string a
person or a model reads back).

The fourth is worth naming. Formatting sat at the top of the graph, inside the
file that registers the tools, so a wording change ran through the module every
other module depends on. It now imports types and nothing else, and
`readOutcomeExcerpt` takes the one method it needs (`LogReader.read`) instead of
the registry that happens to have it.

The registry remained the centre because the state machine, write lock and
adoption path share one invariant. The later Application extraction did not
split that invariant. It moved tool-facing orchestration out of the extension
and left supervisor, logging, adoption and containment code in place. ADR 0016
records the boundary; §3.21 records the implementation and its evidence.
### 3.20 A pair of files is a claim the history can check

`node scripts/cochange.ts` reads the part of the tree the import graph cannot
see: two files that changed in the same commit. It is a report and not a gate,
like the matrix, and `pnpm cochange` runs it;
`docs/adr/0009-read-change-coupling-from-the-history.md` records why a
whole-tree commit is cut out and why a pair seen once stays below the threshold.

The history is short enough to state in full, and it is stated at the split of
0.2.3, `965667f4`, so that a commit count in this section does not have to be
rewritten by every commit after it. Forty-one commits were reachable from git
HEAD then, which is `jj log -r '::@-'` without jj's virtual root, and the
working-copy commit was excluded because it carries a session as a single commit.
Eighteen of them touched `src/`, nine of those with two or more files, and two of
those touched most of the tree — the import and the split. The matrix therefore
rests on nine observations, and the report says so above every table.

`pnpm cochange` prints this, with eleven pairs held back by the threshold:

| A | B | n | P(B given A) | P(A given B) | Jaccard |
|---|---|---|---|---|---|
| `registry.ts` | `extension.ts` | 4 | 66.7% | 80.0% | 0.57 |
| `types.ts` | `extension.ts` | 2 | 66.7% | 40.0% | 0.33 |
| `registry.ts` | `types.ts` | 2 | 33.3% | 66.7% | 0.29 |

The first row is the one that settles a question. Read it as the tool prints it,
with A the first name: 66.7% of the commits that touched `registry.ts` touched
`extension.ts`, and 80.0% of the commits that touched `extension.ts` touched
`registry.ts`. The direction is `extension.ts` pulling `registry.ts`, so neither
file is a thin shell over the other. Rows two and three are the same claim about
`types.ts`: two of its three commits also touched `extension.ts` and two also
touched `registry.ts`, one with each and one with both, so no edit to it stood
alone. Fan-in ten is a blast radius rather than a tidy pile of declarations.

Eight pairs have no import edge between them and every one of them is a single
commit, which is a hypothesis and not a finding. Four of them are disconnected in
the graph, and each has a mechanism: `paths.ts` with `pipe-supervisor.mjs` (the
runtime directory, and the mode the supervisor opens files with), `spawn.ts` with
`recording-writer.mjs` (the symlink the wrapper is launched through), and
`ansi.ts` with `screen.ts` (one escape grammar, parsed twice). That is the rule
§3.19 needed: the two modules the DSM shows as isolated are the two this tree
runs as separate processes, so an island in the import graph is not independence.

`pnpm cochange --scope src,tests` adds the test coupling, and one row dominates
it: `tests/extension-e2e.test.ts` and `src/extension.ts` changed in seven of
seven commits, at 100% in both directions. `--max-share 1` keeps the import and
the split, and that is how the filters were chosen: they lift three pairs to
n=3 whose whole evidence is those two commits.

`tests/cochange.test.ts` pins the machinery and not the numbers above, because a
history that grows moves them. It states the arithmetic once — one co-change
count in, the two rates and Jaccard out — then the three filters that decide
which commits and which paths may make a pair, then the four names the import
graph can give one. A rename has no instance in this history, so the test builds
the two commits that would expose the bug, a `git mv` and an edit to the other
file, and reads them back through the same code: without the alias rewrite the
pair is seen once instead of twice. The stages are exported and the stages that
read git take the repository directory, which is what makes a fixture possible;
the CLI is spawned only for the exit codes and the two payloads, and its output
is byte-identical before and after that change. The end-to-end tests run against
this history and allow it to grow: they pin the rank order, the pair the table
above leans on, and that every rate in the payload follows from the payload's own
counts.

Evidence: `cochange.test.ts` — "P(B|A), P(A|B) and Jaccard all follow from the
one count", "a renamed file keeps one history under the name it carries today",
"the report on this repository derives every rate from its own counts".

### 3.21 ShellService owns execution use cases, not host presentation

`src/application/types.ts` defines the boundary. `ShellKernel` is the
structural port `ShellRegistry` already satisfies, so unit tests can substitute
an in-memory Kernel without a Pi session. `ShellStartInput` adds
`inlineSettleMs` to the existing start parameters; every other input is the
core parameter type the registry already used. `ShellCallContext` contains only
the caller's `AbortSignal`.

Extension tool schemas wrap `StringEnum` in `Type.Unsafe` because the object
`StringEnum` returns carries no TypeBox `~kind` brand: without it `Static` reads
enum parameters as `unknown`, while `Type.Unsafe` keeps the JSON schema
byte-identical and gives handlers the literal union.

`src/application/shell-service.ts` owns all seven use cases. Start and wait
keep their clamps, completion claims, outcome consumption and optional preview
reads. Their Application results add only the facts the Adapter needs to render
the unchanged response: reported handle, inline-settle state, previews and
notes. Read, send, cancel, promote and status delegate their inputs and outputs
without reshaping them. No Pi tool envelope, text renderer, notification or TUI
type crosses this boundary.

`ShellCompletionPort` keeps the current claim/consume/release calls connected
to the Adapter's pending queue and delivered set. It does not move completion
ownership. The single-shot lifecycle wait is deliberately not routed through
this tool-facing use case: it remains a host observation with
`{ consumeSettles: false }`. The `/async-shell run` command passes
`inlineSettleMs: 0`, preserving its pre-extraction immediate return rather
than inheriting the tool's one-second default.

`scripts/check-layer-boundaries.ts` scans `src/core/` and
`src/application/`. It is an allowlist: Kernel may import Node builtins and
`src/core/` files, and Application may also import `src/application/`; every
other package, path, Pi host or Adapter module fails without a name edit in the
script. `pnpm check:layers` runs this gate, and `pnpm verify` includes it
before the tests. Negative fixtures prove the check can fail; the repository
scan proves the current layers satisfy it.

Evidence: `shell-service.test.ts` — "start preserves parameters, clamps inline settle, consumes the outcome, and returns its preview", "wait releases its claim when the kernel rejects", "read, send, promote, cancel, and status delegate exact inputs and outputs without Pi", "ShellService executes real Kernel use cases with no Pi session"; `layer-boundaries.test.ts` — "Kernel and Application have no Pi host or adapter imports", "the layer gate rejects direct Pi host imports and adapter references", "the layer gate rejects a Kernel dependency on Application", "the layer gate rejects any dependency outside the allowlist".

## 4. Known limits of 0.2.0

- **Platform support is selected by capability.** `src/core/platform/capabilities.ts` reports `procfs`, `signals`, `pty`, `ipc`, `identity` and the other values the runtime branches on. Linux implements identity and containment through procfs. macOS uses `sysctl -n kern.boottime`, one `ps -axo pid=,ppid=,pgid=,lstart=` snapshot, and `ps -E` for environment tags. Windows derives a boot id from uptime in a 10-second bucket and reads `ProcessId`, `ParentProcessId`, and `CreationDate` from a CIM snapshot cached for 250 ms. The CIM query formats `CreationDate` with `ToString('o')` before JSON conversion because Windows PowerShell versions otherwise emit different DateTime representations, and `parseCreationDate` accepts both `CIM_DATETIME` and ISO forms. An unreadable platform process table fails explicitly rather than inventing an empty tree.
- **macOS process start times have one-second precision.** `lstart` has no sub-second field, so `start` is seconds since the epoch rather than clock ticks. Two processes that reuse one pid within the same second can be indistinguishable to the identity check. The boot id still separates a reboot, and the `since` bound still rejects a process group that predates the execution.
- **`pty` needs its optional native backend.** Linux and macOS use `node-pty`, and the Windows path is staged and disabled; there is no system `script(1)`, `mkfifo(1)`, or `stty(1)` requirement. If the module or a compatible binary is unavailable, the supervisor reports it through `exit.json` and `shell_start` fails that request with the reason; `pipe` remains usable. ConPTY can synthesize and rewrite control sequences, so Windows `ptyView` needs captured Windows fixtures and the Windows-only acceptance tests. No successful real-Windows verification is recorded here.
- **The writer lock is advisory.** The lock uses `O_EXCL` plus a liveness check on the holder's identity. A process that ignores the lock can still write.
- **`pty` has no separate stderr.** A PTY is one stream. `stderr.log` stays empty, and `shell_read` says so.
- **A `pty`'s `combined.log` is the terminal recording.** The child owns a real PTY. The file therefore carries CRLF and echoed input rather than the child's raw bytes. Reads normalize CRLF. `stripAnsi: false` returns the recording verbatim.
- **A `pty` recording is capped by a writer, and a capped recording is a prefix.** `PI_ASYNC_SHELL_MAX_LOG_BYTES` (default 100 MiB) bounds `combined.log` on both bindings, and neither binding kills the process at the cap. For a `pty`, the supervisor keeps consuming `node-pty` output while its writer appends up to the cap and then discards, so the retained bytes are the first ones the terminal produced. After `capReached`, `mode: "tail"` and `ptyView` describe the end of that prefix, not the end of the program's output.
- **`ptyView` is a viewport, not a scrollback.** The replay window is the tail of the recording (256 KiB minimum), and a windowed replay reports `truncated` so a reconstructed screen is never read as a complete log. A `ptyView` read names no next page: `nextByte` and `nextLine` are absent, because viewport rows are not file lines. The screen model omits wide characters and the alternate screen buffer. A TUI that paints with wide glyphs can render narrower than the real terminal did.
- **A `workspace` handle without an exit record and without provable liveness is `lost`.** It is never reported as `completed`.
- **POSIX containment has a detection floor.** The fence unions three views: environment tag, ppid tree, and owned process groups. A child that runs `env -i` and outlives its parent is still found. One case stays out of reach: a child that also calls `setsid(2)` between scans. It has no tag, no parent edge, and no group of ours.
- **Windows containment verifies observed processes only.** The staged phase 1 has no environment-tag or process-group channel. It follows the CIM parent/child closure and runs `taskkill /T /F` for observed roots. A child that detaches from that tree is invisible afterwards, so `shell_cancel` names the weaker guarantee in `note` instead of claiming the whole original tree is gone. Job Objects are phase 2.
- **`shell_await` blocks the tool call.** A tool call cannot be suspended here. A long wait ends the turn and lets the completion message resume it. `waitMs` defaults to 30 s and caps at 50 s.
- **Single-shot settlement holds pending wake-ups only.** In `print` and `json` modes, `agent_before_settle` waits for live, unready `session` executions with `notifyOnCompletion !== false` and `triggerOnCompletion !== false`. The internal wait observes exit or readiness in 50 s rounds without setting `consumedByAwait`; settled records enter the normal boundary message and continue the run. The host runs this boundary between runs, so `ctx.signal` is undefined there and no abort can arrive: the wait ends when its work settles or becomes ready, or when this activation stops owning the registry. It reads the context before its first `await` and treats an unreadable context as no reason to hold, because a host that disposes the session mid-hold still emits the boundary that follows the continuation. A ready companion and a non-waking execution hold nothing. Final `session_shutdown` still reaps every remaining `session` execution. Evidence: `extension-e2e.test.ts` — the print/JSON waking-work tests, the companion shutdown test and the disposed-session hold test.
- **A wait starts only when a later action depends on its outcome.** Every wake-up this package can deliver comes from an execution that settled, so an external refresh — a registry index, a CDN cache, a CI queue — has no event to wait on. The prompt guidelines and the skill ask for the causal test before any wait: when nothing later in the task needs the new state, the verified result is the answer, and a poll and a watcher are both waste. When something does depend on it, one command that exits on the change, with `timeoutSeconds`, plus one `shell_await` is the whole mechanism; a second blocking await only spends the turn.
- **Completion coalescing uses a fixed 150 ms idle window.** Three commands that settle together produce one wake-up. The window does not adapt.
- **A pattern match runs on the main thread.** `shell_read` `mode: "grep"` and `shell_await` `until.kind: "output"` compile and run a JavaScript regular expression in the event loop, and Node cannot interrupt one. The guard rejects a source longer than 512 characters and a quantifier applied to a group that already repeats, which is the shape the classic blowups need. It is a floor, not a proof: a pattern under both limits that avoids the nested form can still be quadratic on a very large log.
- **A `pty` records one stream.** `node-pty` merges terminal output into one recording. Both the read and the wait map `stderr` onto `combined` and say so, rather than opening an empty file: a wait on a file that can never grow can only expire.
- **Runtime-state privacy depends on the platform.** On POSIX, `.pi/async-shell` and its subdirectories are created `0700`, and socket and log files use owner-only modes. The mode is not a boundary against a process running as the same user, and a filesystem without POSIX modes keeps whatever it has. On Windows, these mode bits are not ACLs and do not keep another local user from reading a recording or writing to a named pipe. `SECURITY.md` describes the required Windows ACL boundary.
- **The credential filter is a default, not a guarantee.** The filter misses an unusually named variable. It also misses a secret on a command line.

---

## 5. Benchmark Summary

Full report: [`bench/REPORT.md`](../bench/REPORT.md). The committed run executed on Linux, so every benchmark claim — especially process-tree containment and zero leftovers — is POSIX-only and is not real-Windows verification. Each implementation loads alone into a real Pi SDK session, and the harness invokes its registered tools directly. The numbers therefore compare the implementations rather than a model. The field holds Pi's built-in `bash`, `pi-async-shell`, and eight packages: `pi-background-tasks@2.6.10`, `pi-better-background-tasks@0.18.0`, `pi-background@0.4.4`, `pi-patty-bg-tasks@1.1.6`, `pi-async@0.4.4`, `@tduyng/pi-shell@0.0.6`, `pi-shell-jobs@0.1.2`, and `pi-exec-command@0.3.10`.

The first table asks what someone adopting this would notice. The second asks why the difference exists. Both quote the committed run, generated on 2026-11-25 by `node bench/run-bench.ts` against `@earendil-works/pi-coding-agent@1.6.0`, with a load average of 2.79 when the run started. It is a run of the code in this repository, so the `pi-async-shell` rows include `inlineSettleMs` and pipeline status.

| What a user gets | pi-async-shell | pi-background-tasks |
|---|---|---|
| A dev server started in one turn answers in the next | yes, 1 call to know it is ready | yes, 8 log polls |
| A prompt after a 4000-line burst can be answered | yes, PTY, answered | no, prompt visible, no stdin |
| One 2.5 s command: time, context, calls to the answer | 2555 ms, 677 B, 3 calls | 2523.7 ms, 12.9 KB, 3 calls |
| Cancel a runaway: output kept, nothing left running | yes, 0 leftovers | yes, 0 leftovers |
| Output recovered after the agent is killed and restarted | yes, 40/40 lines | no, no handle, no log |
| A task survives a hard parent exit | yes, 25/25 lines | no, 4/25 lines |

| Mechanism | pi-async-shell | pi-background-tasks |
|---|---|---|
| In-turn causal barrier | yes (0 turn boundaries) | no (1 turn boundary) |
| 30 MiB log does not kill the process | yes, 31.4 MB logged | no, killed at 20 MiB |
| One line of a 200k-line log is reachable | yes, 362 bytes, 1 call | no, 102 KB, 2 calls |
| Three parallel commands overlap | yes, 452 ms | yes, 433 ms |

Two rows are not a contest, and the report says so. Both implementations leave nothing running after a cancel. Both keep a dev server reachable across a turn boundary. What differs in the dev-server row is the cost of knowing the server is up, not whether it works. `patty` also survives a hard parent exit (25/25 lines). It is the only other package in the field that does.

The harness measures admission latency after one unmeasured warmup call. The percentiles therefore describe the start path rather than module loading:

| Admission | pi-async-shell | pi-background-tasks | pi-better-background-tasks |
|---|---|---|---|
| median | 5.8 ms | 6.8 ms | 106.2 ms |
| p95 | 9.2 ms | 12.1 ms | 153.7 ms |
| first call in the process | 6.0 ms | 4.9 ms | 111.6 ms |

The median is the stable number, and even it moves with machine load. The committed run started at a load average of 2.79 and recorded 5.8 ms for `pi-async-shell`; the run before it, at 3.74, recorded 6.5 ms, and an isolated rerun of the same ten samples under no other load measured 3.3 ms. The report quotes the run it came from, and the load it started under, rather than the friendliest number. The first call in a process is module loading and JIT, not admission.

---

## 6. What Changed in 0.2.0

### Removed

- **`turn` scope**, its `agent_before_settle` forced cancellation, and the `async-shell-error` continuation injection. A turn boundary no longer kills a `session` execution.
- **`shell_start.readiness`** and the `marker` / `pattern` / `immediate` declaration. The ready marker is `$PI_ASYNC_SHELL_EXEC_DIR/ready`, and patterns are `shell_await` conditions.
- **`cancelOnFirstFailure`**, which only had meaning inside a turn-scoped group.
- **The rule that a `pipe` execution cannot be promoted.** It described parent-held pipes, not the model.

### Added

- **A universal detached pipe supervisor** with file logs, a stdin owner watch, and an explicit `release` line. Both bindings promote to `workspace` without a respawn.
- **A single readiness marker** at `$PI_ASYNC_SHELL_EXEC_DIR/ready`, and output-pattern waits that can match a partial, non-newline prompt.
- **Linux and procfs guards** with explicit errors on unsupported systems.
- **Automatic `.pi/async-shell/.gitignore`** plus startup and hourly GC for expired terminal records and orphan request keys.
- **Default credential filtering** with explicit `shell_start.env` overrides.
- **A bundled async-shell skill** for server, test, readiness, promotion, and PTY workflows.
- **Publishing metadata** and a dry-run-verified npm package layout.

### Changed

- Commands use `/bin/bash -c` by default, falling back to `/bin/sh`. Ambient `$SHELL` no longer selects a non-POSIX command interpreter. `PI_ASYNC_SHELL` is the explicit override.
- Both pipe scopes use detached, file-backed logging. The pipe log cap drains surplus output without killing or blocking the command.
- `shell_await` `waitMs` now defaults to 30000 and has a maximum of 50000 to fit codemode's 60-second default budget.
- Tool schemas and prompt guidance use the smaller `session`/`workspace` contract.
- Benchmark readiness now comes from `shell_await` output patterns. The harness regenerates `bench/REPORT.md`.

### Fixed

- Active prompt guidelines carry the shell policy.
- Timeout and cancellation waits observe finalized cleanup rather than premature terminal labels or supervisor exit records.
- Promoted executions retain durable metadata and workspace adoption links.
- Long-lived children no longer inherit common LLM keys, tokens, and credential variables by default.
- The `protected-paths` extension in this machine's global Pi extensions covers `bash` redirections. It is a local extension, not part of this package, and it does not see `shell_start` commands or `shell_send` input.

---

## 7. Agent experience feedback

The extension is operated by an agent and permitted by a person. When a tool call
is awkward enough that the agent works around it, nothing crashes and nobody
hears about it. `src/feedback/` closes that gap without adding a prompt token or
letting a business payload onto the path:

| Module | Responsibility |
|---|---|
| `src/feedback/types.ts` | Vocabulary, and the closed sets a trace and a card may print. |
| `src/feedback/preferences.ts` | `preferences.json`, the cooldown rule, and the bounded spool. |
| `src/feedback/observer.ts` | Ring buffer over `tool_call` and `tool_result`, and the four detectors. |
| `src/feedback/card.ts` | Allowlist serializer, Markdown card, pre-filled issue URL. |
| `src/feedback/delivery.ts` | `gh issue create`, the unlabelled retry, the default close, and the local-file fallback. |
| `src/feedback/controller.ts` | Deferred opt-in, cooldown, editor gate, and `/async-shell-feedback`. |
| `src/feedback/mount.ts` | The hooks and the command registration. |

The four signals, and what each one deliberately ignores:

| Signal | Fires on | Ignores |
|---|---|---|
| Hard failure | a `shell_*` result with `isError`, classified into a closed-set `errorKind` | a command that exits non-zero: that is an outcome, not a defect |
| Fallback to `bash` | a `bash` call within 60 s of a `shell_*` failure or cancel, in the same turn, with no successful retry of the failed tool in between | a `bash` call on its own, a marker from an earlier turn, and a failure the same tool later answered |
| Possible polling | three live inspections of one handle with no await, send or log growth between | a finished log, a growing log, an offset page, and one deliberate inspection |
| PTY blindness | two sends that left the screen digest unchanged, then a cancel | a session whose screen advances |

The polling detector compares `totalBytes` between non-paging reads of one live
handle. Growth is evidence of work, so it resets the read and status counts
without retaining any log text. Three unchanged live inspections still report a
"possible polling pattern": the observer sees calls, not intent. The evidence
carries `readCount` and `statusCount`, so a mixed sequence says how many calls
each tool contributed instead of naming only the tool that reached the
threshold. The trace anchors remain the first and triggering calls.

A resolved signal is a failure the agent answered with a successful retry. It
keeps its place in the buffer, prints "answered by the agent" in a manual
report, and opens no dialog: `onSettled` prompts with the unresolved signals
only. A second failure of the same tool in that turn reopens it.

The fallback label is "bash after a shell failure or cancel" rather than
"fallback to bash". Both triggers are named, because a cancel fires the signal
too. The detector sees a sequence and a gap, never the agent's intent, and the
recovery rule exists because the first real report showed the difference: issue
#2 recorded a `shell_await` error, then a `shell_status` that found the real
handle, then two successful awaits, and a `bash` call 28.5 s later that was
doing something else entirely. A marker is therefore cleared by a successful
call to the tool that failed, and dropped when the turn that produced it ends.

Thresholds are constants in `observer.ts` (`POLL_THRESHOLD`, `PTY_BLIND_SENDS`,
`FALLBACK_WINDOW_MS`), and every buffer is bounded: 128 trace rows, 16 signals,
32 handles. A turn is one agent run, `agent_start` to `agent_settled`.

### 7.1 A card prints a signal's own evidence

A signal without its rows is a claim nobody can check. Each `FrictionEvent`
therefore carries the `TraceEntry.index` values its detector fired on, and the
card selects rows instead of taking the tail:

- Every anchor contributes `TRACE_INCIDENT_BEFORE` rows before it and
  `TRACE_INCIDENT_AFTER` after it.
- `TRACE_TAIL_ROWS` rows from the end are chosen first but dropped before any
  anchor, so the report still says how the run ended whenever the budget has
  room for both.
- `MAX_TRACE_ROWS` bounds printed lines, not selected rows: a `⋯` count costs a
  line too, so the budget is spent in three tiers, oldest position first within
  each — the context around a signal, then the tail, then the rows a signal
  names. ADR 0012 records the tie-break; before it, a four-signal card printed
  rows 110 and 160, named `#20` and `#60`, and showed the end of the run.
- An anchor the budget could not reach prints as `#12 (not printed)`, and a cell
  holding more than `MAX_ANCHOR_ROWS` anchors ends with `+N more`, so the table
  never names a row the reader was not given and never truncates in silence.
- A skipped span prints as one `⋯` row with the count, and so does a run of
  tools the allowlist cannot name longer than `MAX_OTHER_RUN`. The count is a
  difference of trace indices, so a row a signal pinned is still counted when it
  is no longer in the trace array.
- A fallback's `bash` row is added when that call's result arrives, not
  predicted from the call. Several `bash` calls can be pending at once
  (`PENDING_ANCHOR_CAPACITY`), and each result claims its own entry.

The ring holds `TRACE_CAPACITY` rows, which is fewer than a long run produces.
`recordFriction` therefore copies the rows a signal names into a bounded pinned
buffer (`PINNED_CAPACITY`), and `trace()` returns the ring plus any pinned row
the ring has already dropped, sorted by index. Without the copy the signal table
would name a row the card could not print.

A trace with no anchors, which is what a spool written by 0.2.6 holds, is
pointed at the end of its own incident by the merge. `selectTrace` is exported
and tested on its own, because the selection is the part that silently loses
evidence.

The card's Source row says which stacks contributed: this session, an earlier one
from the local spool, or both. It is the reader's only cue about provenance, so
it names what the card actually holds rather than the spool whenever a stored
entry happens to carry a signal. The failure classifier reads every text block of
a failed result, line by line, because a result can put an image or a generic
line ahead of the message that names the kind; the text is matched and dropped,
so nothing but the enum survives the call.

The card also merges incidents before it renders. A headless run appends a
snapshot of its whole trace every turn, so `mergeIncidents` groups the entries of
one session, unites their rows by `TraceEntry.index`, numbers the result once
across the card, and remaps each anchor through the row it actually names. A
signal from an earlier session therefore cannot point at a row this run
produced, and a snapshot cannot duplicate a call the previous snapshot held.

Three files, all under `~/.pi/agent/pi-async-shell/` (`PI_ASYNC_SHELL_FEEDBACK_DIR`
moves that directory), all `0600` in a `0700` directory:

| File | Holds |
|---|---|
| `preferences.json` | `prompt`, `manual` or `off`, plus when and where a prompt was last shown |
| `pending-feedback.json` | at most 20 headless traces, oldest dropped first |
| last-report.md | the card the last fallback wrote (a run-time artefact, so it is not backticked here) |

Delivery is `gh issue create` with the constant title `friction report`, the
`friction` parent label, and one `friction/<signal>` sublabel per observed kind.
Creation is retried once without labels when the repository rejects them. A
created issue is then closed as `not planned`, keeping the report searchable
without adding it to the open backlog. Closing does not mean fixed; reopen a
report that needs work. A close failure leaves the created issue visible and
warns the person instead of creating a duplicate. The close runs on a five-second
deadline of its own, because the report is already filed and a hung close must not
add a second full timeout to the settled turn. The five labels are repository
state rather than code, so `gh label list` is the check and ADR 0015 carries the
commands that create them. When creation fails, the fallback is a local file plus
a pre-filled issue URL. There is no clipboard step: `wl-copy` stays resident to
serve a selection, which would hold a settled turn open. ADR 0015 records the
backlog and per-report labeling trade-off.

`agent_settled` is the only handler that can open a dialog, and it does not read
the extension context. A host that disposes a session while a run is in flight
invalidates that context and every getter throws; the binding from
`session_start` is the live one, and a dialog that cannot be drawn reads as a
dismissal.

| Contract | Evidence |
|---|---|
| Detection is deterministic and payload-free | `tests/feedback-observer.test.ts` (both directions of all four rules, "a growing log resets both reads and status checks", "mixed live inspections name each tool and stay a possible pattern"), `tests/feedback-card.test.ts` (a card built from hostile fields, "mixed inspections report possible polling and a count for each tool") |
| A signal keeps its evidence | `tests/feedback-card.test.ts` ("a signal's rows survive a tail long enough to push them out", "selectTrace keeps a window around each anchor and counts the gaps", "every signal's own row survives the budget before the tail does", "a card holding every signal a turn can produce still prints each anchor"), `tests/feedback-preferences.test.ts` ("merging incidents numbers rows once and moves each signal's anchors with its own rows", "a later snapshot replaces a signal's mutable state") |
| A recovered failure is not a fallback | `tests/feedback-observer.test.ts` ("a successful retry of the failed tool is a recovery, not a fallback", "a failure marker does not survive the turn that produced it", "a different tool succeeding does not clear the failure marker") |
| Prompting is deferred and interactive-only | `tests/feedback-controller.test.ts` (opt-in, cooldown, headless spool), `tests/feedback-mount.test.ts` (hooks and the command, "an error message in a later text block is still classified") |
| Delivery degrades without losing the card | `tests/feedback-delivery.test.ts` (the issue, the unlabelled retry, the fallback) |
| A hand-edited preference or spool is tolerated | `tests/feedback-preferences.test.ts` |

---

## 8. Prompt-surface budget

The seven tools remain active `direct` tools in registration order. Their
parameter descriptions carry call facts, defaults and clamps; six guidelines
over five tools carry only pre-call routing decisions. Result schemas are not
part of the default provider declaration and retain every field. The codemode
catalogue does render those result types, so its sections are measured rather
than inferred from provider declarations.

Run `pnpm surface` for the current per-tool table and `pnpm surface:check` to
enforce the same ceilings as the unit suite:

| Surface | Ceiling |
|---|---:|
| Default declarations, guidelines and snippet | 8,300 characters |
| Codemode `mode: "only"` sections | 11,800 characters |
| Model-facing prose | 4,700 characters |
| E2E model-facing text | 5,000 characters |
| Schema descriptions on any one tool | 1,300 characters |
| Guidelines | 6 bullets over 5 tools, 620 characters |
| Visible package skill entries | 440 characters |

The default total sums each JSON tool declaration, its prompt guidelines and
its snippet, captured with `PI_ASYNC_SHELL=/bin/sh` — the same pin the E2E
harness uses, so the embedded command line is stable. The codemode total
follows RFC 0003 Appendix A: render one tool, subtract the empty catalogue, and
sum those section costs. At the default `inlineBudget: 3000`, all seven names
must appear. `-- --budget 3500` selects a different budget for the report, and
`--budget` without a value is an error rather than a silent default.

`scripts/prompt-surface.ts` loads Pi's unbundled codemode renderer or finds its
bundled equivalent. If Pi moves that internal, the catalogue column and
selection report `unavailable` with the Pi version; declaration, prose and skill
measurements still run. `surface:check` and the unit test fail closed in that
case, because the all-seven-tools target would otherwise be unmeasured;
`PI_SURFACE_ALLOW_UNAVAILABLE=1` reports the remaining columns instead. The
script does not maintain a second renderer.

The skill measurement uses Pi's own loader and formatter, then counts only the
visible `<skill>` entries, not the host's fixed skill instructions. The
maintainer skill's `disable-model-invocation: true` removes its entry while
preserving `/skill:async-shell-maintainer`. The daily skill stays visible.

`tests/prompt-surface.test.ts` uses a stub `ExtensionAPI` and no Pi session. It
pins the budgets, registration order, parameter sets and every result field set,
rejects a guideline copied verbatim into the consumer skill, and holds the
visible skill entries to their ceiling with `async-shell` as the only entry. The
real Pi E2E test independently applies the 5,000-character and per-tool
1,300-character ceilings.

Evidence: `prompt-surface.test.ts` — "registered tool prompt surface stays within RFC 0003 ceilings", "the package advertises only its consumer skill, within budget".
