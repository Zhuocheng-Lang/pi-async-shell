---
kind: notes
applies_to: 0.5.1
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
  - src/core/platform/win32.ts
  - src/core/platform/win32-job-broker.mjs
  - src/core/platform/win32-job-source.mjs
  - src/core/platform/containment.ts
  - src/core/platform/containment-core.ts
  - src/core/platform/identity.ts
  - src/core/paths.ts
  - src/presentation.ts
  - src/extension.ts
  - scripts/prompt-surface.ts
  - scripts/check-layer-boundaries.ts
---

# Implementation Notes

**Status:** 0.2.0. The full test suite passes. The type checker is clean. The comparison benchmark in [`bench/REPORT.md`](../bench/REPORT.md) reproduces every claim the design makes about scope, binding, output, and persistence. §6 records what changed in 0.2.0.

This document records what the code does and the decisions that are easy to get wrong. It names the test that proves each contract and the limits a reader should know before relying on the package.

---

## 1. What exists

| Phase (from `04-runtime-architecture.md` §8) | State |
|---|---|
| Phase 1 — registry, `pipe`, `session` scope, log manager, await, cancel, containment, reload handoff | Implemented |
| Phase 2 — `pty`, `shell_send`, ready marker and pattern waits, the durable socket recipe, `ptyView` | Implemented |
| Phase 3 — `workspace` scope, re-adoption, `lost`, writer lock, GC, `/async-shell` | Implemented |
| 0.2.0 — universal pipe supervisor, lossless promotion, Linux/procfs guards, credential filter, ready marker, partial-line patterns | Implemented |
| Unreleased — macOS support through capability-selected identity and containment, Node-written pid.json, portable timestamps | Implemented |
| Unreleased — node-pty on Linux, macOS and Windows, socket and named-pipe PTY input, stdin owner watches, Windows Phase 1 | Implemented on Linux, macOS and Windows Phase 1 |
| Unreleased — non-blocking Windows CIM startup, owned exit and containment probes | Implemented |
| Unreleased — Windows Job Object containment, kernel accounting verification, kill-on-close crash reaping, and atomic rename retries | Implemented on Windows (CIM and taskkill fallback preserved) |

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
src/core/supervisor/supervisor-io.mjs supervisor exit and atomic JSON writers with Windows rename retries
src/core/supervisor/recording-writer.mjs bounded pty recording: consume, append to the cap, drop the rest
src/core/records.ts         atomic JSON, log deltas, the stdin IPC client, a replay key's file name
src/core/log-manager.ts     durable output, sparse line index, drain-not-kill cap, read modes
src/core/utf8.ts            where a byte window may end
src/core/keys.ts            key names to the bytes a terminal would have sent
src/core/pattern.ts         the bounded pattern compiler shared by grep and await
src/core/screen.ts          terminal replay: escape parsing, cursor addressing, viewport
src/core/platform/capabilities.ts  capability values (procfs, jobObjects, signals, pty, identity) and assertSupported
src/core/platform/linux.ts         procfs identity and containment implementation
src/core/platform/darwin.ts        sysctl/ps identity and containment implementation
src/core/platform/win32.ts         CIM identity, Job Object fence/verification plus CIM/taskkill fallback, notes
src/core/platform/win32-job-broker.mjs broker cache/compiler, JobBrokerClient, createJobControl, quoting, records
src/core/platform/win32-job-source.mjs C# 5 Job Object broker source (PASJOB1: stdio protocol)
src/core/platform/containment.ts   portable facade over the selected platform fence
src/core/platform/containment-core.ts shared tag + identity + group fence algorithm
src/core/platform/identity.ts      portable facade over the selected platform identity
src/core/shell-policy.ts    POSIX and Windows shell resolution, dialect arguments, pipeline status
src/core/readiness.ts       the $PI_ASYNC_SHELL_EXEC_DIR/ready marker
src/core/paths.ts           registry layout, .gitignore, garbage collection
src/core/reload-hub.ts      process-global /reload handoff slot with a claim deadline
src/core/workspace-lock.ts  one-writer lock with stale-holder detection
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

Windows parser and path tests use injected fixtures and run on any host. `tests/windows-smoke.test.ts` runs its owner-exit, adoption, cancellation and ConPTY cases on `win32`, and CI's `windows` job runs the full `tests/**/*.test.ts` suite on `windows-latest` with `fetch-depth: 0` on Node.js 22.24.0 and 26. On 2026-12-28, full-suite run [52285972822](https://github.com/Zhuocheng-Lang/pi-async-shell/actions/runs/52285972822) (attempt 1, commit `84ecdc82`) passed all seven jobs and recorded on Windows **366 tests, 360 pass, 0 fail, 6 skipped** (test duration 319.1 s; Ubuntu 22.24 and 26 passed 358 / 8 skip each, macOS 22.24 and 26 passed 356 / 10 skip each). The six Windows skips are capability or ACL limits only: NTFS ACLs versus POSIX `0700` modes, `procfs` `SigIgn` mask, POSIX signal exit statuses, `setsid(1)`, POSIX environment-tag lookup, and POSIX `SIGTERM` graceful ladder. ConPTY `ptyView` is verified against a real ConPTY recording fixture `tests/fixtures/conpty-redraw.ansi` captured on `windows-latest` in run [52277652971](https://github.com/Zhuocheng-Lang/pi-async-shell/actions/runs/52277652971), plus live ConPTY tests in `pty.test.ts` and `windows-smoke.test.ts`.

### Exposure and execution contracts

[RFC 0005](rfcs/0005-shell-exposure-and-contracts.md) separates declaration size from execution behaviour.
`pnpm run surface:check` checks the shipped definitions. `pnpm test` exercises
the observable contracts below. A candidate must pass the same checks for
outcomes and notifications before it can replace the current tools.

At factory load the extension registers the candidate `native` set (`shell_start`
direct, six `deferred` tools in the `jobs` namespace), because Pi action methods such as
`pi.getSettings()` and `pi.getActiveTools()` throw during extension loading. At `session_start`
and `before_agent_start`, `resolveExposure` resolves the runtime exposure:
`PI_ASYNC_SHELL_EXPOSURE=direct` or `codemode.mode: "only"` selects `direct`; any other
non-`only` case selects `native` only when `pi.getActiveTools()` includes `tool_search`, and
otherwise falls back to `direct`. `syncExposure` re-runs `registerTools()` only when the
resolved exposure differs from the current one. Pi's same-name re-registration activates
tools whose exposure changed from `deferred` to `direct` and preserves tools that
`tool_search` already loaded into the active set. The extension never calls
`pi.setActiveTools()` to turn on `tool_search` or `codemode`. See
[ADR 0021](adr/0021-gate-deferred-exposure-on-active-tool-search.md).

Contract-to-evidence map:

| Contract | Evidence |
|---|---|
| Application use cases need no Pi session | `shell-service.test.ts` (all eleven tests, including "ShellService executes real Kernel use cases with no Pi session") |
| Kernel and Application import only Node builtins and their own layers | `layer-boundaries.test.ts` (positive and negative fixtures, including unlisted packages and paths), `pnpm check:layers` in `pnpm verify` |
| Start readiness and unified wait conditions | `workflow.test.ts` (spawn observation, exit-before-ready, output Cursor wait, PTY workflow, budget separation), `extension-e2e-waits.test.ts` (real Pi readiness/output contract) |
| Compact result views and bound log cursors | `result-views.test.ts`, `log-cursor.test.ts`, `extension-e2e.test.ts` (opaque cursor resume), `bench/result-cost.ts` |
| Completion ownership, coalescing, failure and recovery | `completion-coordinator.test.ts` (thirteen deterministic and randomized tests), `pnpm run spec` |
| Completion delivery — one report per outcome across overlapping waits | `extension-e2e.test.ts` ("two waits on one handle both report the exit and neither is announced"), `extension-e2e-waits.test.ts` ("an await in mode all holds a sibling's settle until both are reported", "an aborted await hands its held settle back to the completion channel") |
| Expiry, abort and readiness never consume an exit | `extension-e2e-waits.test.ts` ("a wait that expires before the exit leaves the outcome to the completion channel"), `registry.test.ts` ("an expired await does not kill the work", "aborting an await detaches the waiter only") |
| Candidate exposure preserves seven operations and stays under the shipped cost | `exposure-contract.test.ts` |
| Deferred exposure requires an active `tool_search`; fresh default hosts reach all seven directly | `extension-sessions.test.ts` ("deferred tools are used only while tool_search is active to discover them"), `extension-e2e.test.ts` ("a fresh default host keeps every shell tool callable without tool_search or codemode") |
| R1 — scope decides who reaps; the wait decides who proceeds | `registry.test.ts` (await all/any, expiry does not kill), `extension-e2e.test.ts` ("a default session execution survives agent settling in a resident session", "print mode holds settlement for waking session work", "json mode holds settlement for waking session work", "print mode releases ready and non-waking companions to session shutdown", "a disposed single-shot session releases its hold without reading a stale context"), `registry.test.ts` ("turn scope is rejected instead of acquiring settle-time semantics") |
| R2 — `workspace` + `pty` is reachable | `pty.test.ts` ("workspace + pty is a reachable cell, not a coercion"), `registry.test.ts` ("promotion widens default pipe and pty sessions to workspace"), `pty-durability.test.ts` ("a workspace pty survives a hard Pi exit and is re-adopted", "a promoted pty survives the Pi that promoted it") |
| R3 — no attach surface; terminal interaction is agent-only | `registry.test.ts` ("shell_send refuses on a pipe binding"), `extension-e2e.test.ts` (the seven-tool list is asserted) |
| R4 — `pipe` keeps its data path out of the owner process | `workspace.test.ts` ("a workspace execution survives its parent and is re-adopted"), `pty-durability.test.ts` ("a promoted default pipe survives the Pi that promoted it") |
| C1 — states; readiness is a milestone | `registry.test.ts` ("the ready marker works without any shell_start readiness declaration", "timeoutSeconds settles as timed-out through the ladder") |
| C2 — readiness is a wait condition | `registry.test.ts` ("a ready marker works without any shell_start readiness declaration"), `registry.test.ts` ("an await pattern observes only the selected stream", "an output wait from a cursor cannot re-match an answered prompt", "an await pattern matches a prompt before a newline arrives", "an output wait finds a match beyond the first scan chunk in a settled log") |
| C3 — completion is an event, not a poll | `extension-e2e.test.ts` ("three completions coalesce into one message") |
| A settle is reported once | `extension-e2e.test.ts` ("a command that settles inside the start call returns its result there", "an await that reports the settle does not announce it again", "a command that outlives the inline window keeps the handle and still notifies", "a command inside the 1s inline window settles inline without a completion notice"), `extension-e2e-waits.test.ts` ("an await in mode all holds a sibling's settle until both are reported", "an aborted await hands its held settle back to the completion channel", "inline settle handles undefined and aborted signals without losing notifications") |
| C4 — cancellation ladder + verification | `registry.test.ts` ("cancel proves the tree is gone, including a setsid escapee", "the fence reaches a child that cleared its env and lost its parent", "graceful cancel uses SIGTERM before the fence") |
| C5 — drain, never stop reading | `registry.test.ts` ("the session pipe log cap drains instead of killing or blocking the child", "the workspace pipe log cap drains instead of killing or blocking the child"), `pty.test.ts` ("a pty recording stops at the log cap without killing the command") |
| C6 — `(boot_id, pid, start)` identity | `workspace.test.ts` ("a workspace execution that exited while Pi was away is finalized on adoption", "an unprovable workspace record becomes lost, never completed", "adoption stops at the restart limit and records the reason"), `src/core/platform/identity.ts` |
| C7 — terminal interaction never changes semantics | `pty.test.ts` ("ptyView is the rendered screen, not the raw stream", "a ptyView read is a viewport, and only a byte stream names a next page"), `screen.test.ts` (fourteen cases) |
| C8 — replay safety is declared | `registry.test.ts` ("a request id makes shell_start replay-safe"), `pty.test.ts` ("a request id makes shell_send replay-safe") |
| C9 — `shell_await` is the short form | Prompt guidelines; `extension-e2e.test.ts` uses it for a short command |
| C10 — one writer, read-only observers | `workspace.test.ts` ("one writer owns the workspace; a second process is read-only", "workspace locks recover stale or corrupt holders and never release another pid", "releaseWorkspaceLock requires both the current pid and the matching ownerToken", "a read-only observer never adopts workspace handles", "a read-only observer can inspect but cannot mutate workspace executions") |
| `/reload` handoff | `reload.test.ts` ("a claimed registry keeps its live handles across the reload"), `extension-e2e.test.ts` ("/reload hands live handles to the new activation") |
| Session isolation | `extension-e2e-waits.test.ts` ("a disposed session cannot deliver completions into its replacement") |
| GC safety | `maintenance.test.ts` ("GC removes expired terminal history but never running or current-session records", "GC count eviction keeps the newest terminal records and observes a grace period", "registry initialization creates a non-destructive gitignore") |
| Shell policy, credential filter, platform capabilities | `maintenance.test.ts` ("the default command shell is bash, not the ambient non-POSIX login shell", "sensitive ambient variables are filtered and explicit env values win"), `platform.test.ts` ("platform capabilities select the supported implementation", "darwin boot id parses sysctl kern.boottime", "darwin process table parses one ps snapshot"), `win32.test.ts` (CIM fixture parsing), `windows-paths.test.ts` (junction target normalization) |
| Windows runtime acceptance | `windows-smoke.test.ts` ("Windows hard owner exit with a session pipe", "Windows hard owner exit with a workspace pipe", "ConPTY redraw recording produces the expected fixture viewport", "shell_cancel tool output text states the Windows Job Object containment guarantee", "shell_cancel tool output text states the Windows weak containment note when Job Objects are disabled") and `windows-job-live.test.ts` (Job Object escapee, crash-kill, adoption, breakaway and ConPTY cases) and `pty.test.ts` ("ptyView replays a recording captured from real Windows ConPTY bytes") |
| Log reads | `log-manager.test.ts` (index and rebuild, head, tail, offset by line and byte, disjoint grep, maxBytes, ANSI, UTF-8 paging, long-line paging, truthful byte-truncated ranges, screen reads, empty log) |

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

The convention is a `ready` file in `PI_ASYNC_SHELL_EXEC_DIR`, so every spawn exports `PI_ASYNC_SHELL_EXEC_DIR` (and `PI_ASYNC_SHELL_EXEC` for containment). A bash program writes `touch "$PI_ASYNC_SHELL_EXEC_DIR/ready"` and a PowerShell 7 program writes `New-Item -ItemType File -Force "$env:PI_ASYNC_SHELL_EXEC_DIR/ready"`; the registry observes it on the next poll or await. Without the variable the convention would be unusable from a command that does not know its own execution directory.

### 3.6 The shell policy selects a dialect explicitly

When the environment sets `PI_ASYNC_SHELL`, `resolveShell` resolves that value. On POSIX it otherwise selects `/bin/bash` and then `/bin/sh`, ignoring ambient `$SHELL`. On Windows it selects PowerShell 7 (`pwsh.exe`) as the first-class default, finding it on `PATH` or in standard MSI machine/user directories, WinGet Links and Scoop locations; `cmd.exe` is only a last-resort fallback when no PowerShell 7 binary is found. Git Bash is never auto-selected on Windows; it is opt-in through `PI_ASYNC_SHELL=git-bash`, `PI_ASYNC_SHELL=gitbash`, `PI_ASYNC_SHELL=bash`/`bash.exe` (bare names, resolved to non-WSL Git Bash), or a full `bash.exe` path. `PI_ASYNC_SHELL=pwsh` pins PowerShell 7 explicitly and `PI_ASYNC_SHELL=cmd` selects `cmd.exe`. The POSIX shell set excludes `fish`, and diagnostics classify an explicit `PI_ASYNC_SHELL=fish` as non-POSIX. The `shell_start` description carries the chosen shell, dialect and origin. Windows PowerShell 5.x (`powershell.exe`) is unsupported everywhere: it never appears in default candidates, never runs internal CIM queries, and explicit `PI_ASYNC_SHELL=powershell`/`powershell.exe` (or a `powershell.exe` path) throws `UnsupportedShellError`. `ShellRegistry` catches that configuration error at construction so session startup succeeds, and `start` rejects immediately with the migration message; `extension.ts` likewise renders the message in the policy text rather than failing extension load.

On Windows PowerShell 7, `registry` writes the user command verbatim as UTF-8 (no BOM) `command.ps1` in the execution directory (`writePowerShellLaunchFiles`) and invokes `pwsh.exe` with `-NoLogo -NoProfile -OutputFormat Text -ExecutionPolicy Bypass`, plus `-NonInteractive` on `pipe` (omitted on `pty` so `Read-Host` prompts work through `shell_send`) and `-EncodedCommand` carrying a fixed-size bootstrap whose command line length never depends on user script size. The bootstrap sets UTF-8 `[Console]::OutputEncoding` and `$OutputEncoding`, `$ProgressPreference = 'SilentlyContinue'`, `$PSStyle.OutputRendering = 'PlainText'` (when `$PSStyle` exists, for PowerShell 7.0/7.1 compatibility), and `$PSNativeCommandArgumentPassing = 'Standard'` (when the preference variable exists). It reads `command.ps1` as UTF-8 and pre-parses it with `[System.Management.Automation.Language.Parser]::ParseInput` before any user code runs: on syntax errors it writes clean `ParserError: <path>:<line>:<col>` records with the exact source line, caret and localized message in UTF-8 and calls `$Host.SetShouldExit(1)`, so a parse error has zero side effects and never emits CLIXML or empty stderr. Otherwise `Invoke-Expression` executes the command text plus an epilogue that captures the inner `$?` and reads `$LASTEXITCODE` through `Get-Variable` in the evaluated scope, because a user script that enables `Set-StrictMode` makes a direct read of an unset `$LASTEXITCODE` emit an error into stderr. The epilogue exits 0 when `$?` is true; when `$?` is false it preserves a non-zero `$LASTEXITCODE` if the failure was native (no cmdlet error, or a `NativeCommand*`/`ProgramExitedWithNonZeroCode` error record such as `$PSNativeCommandUseErrorActionPreference = $true` output) and otherwise exits 1; `$Host.SetShouldExit` is used instead of `exit` so formatted object pipelines (for example `Get-Process | Select-Object`) flush their tables completely before the host exits. Unhandled `throw` and user `exit N` propagate natively. Non-pipeline multi-statement scripts therefore follow last-statement status like bash without `set -e`, while `$?` on PowerShell pipelines reflects any failed stage; `applyPipelineStatus` reports `exitSource: "pipefail"` for PowerShell commands containing an unquoted, uncommented single pipe (using a PowerShell-aware scanner that skips single/double quotes, here-strings, backtick escapes, `<# #>` and `#` comments, and excludes `||` pipeline chains). `cmd.exe` receives `/d /s /c` and reports `exitSource: "last-command"`. User commands are stored verbatim at line 1 of `command.ps1`, so reported line numbers are user line numbers.

For explicit Git Bash on `win32`, `resolveShell` probes `%ProgramFiles%\Git\bin\bash.exe`, `%ProgramFiles(x86)%\Git\bin\bash.exe`, `git var GIT_SHELL_PATH` and non-WSL `PATH` `bash.exe` entries, excluding WSL `bash.exe` under `System32`, `Sysnative` and `WindowsApps`; when no Git Bash is found for an explicit Git Bash request it throws `UnsupportedShellError`. `shellCommandEnvironment` places the command text in `PI_ASYNC_SHELL_COMMAND` (applied on both pipe and PTY spawn paths) and `shellArguments` passes `WINDOWS_ENV_COMMAND_RUNNER`, which asserts the variable is present and runs `eval` on `unset PI_ASYNC_SHELL_COMMAND; $PI_ASYNC_SHELL_COMMAND` — the `unset` runs after the double-quoted expansion string is built and before `eval` executes the command, so the variable is absent from the command's own environment. Multiline scripts, heredocs and commands above 16 KB stay intact, and WSL is never selected by that path.

When a PowerShell 7 executable path contains a `WindowsApps` segment (Microsoft Store MSIX package paths or app execution aliases), Windows grants the process package identity and places its child processes in the package silo job rather than a caller-assigned Job Object; measured on PowerShell 7.7.1 from the Store, child processes and `CREATE_BREAKAWAY_FROM_JOB` escaped a job that contained `pwsh.exe`. `ensureUnpackagedPowerShell7` (`src/core/platform/win32-pwsh-runtime.ts`) therefore resolves the real `$PSHOME` and materializes that package directory once into a version-keyed cache directory under `%LOCALAPPDATA%\pi-async-shell\pwsh-runtime` (falling back to the temporary directory when `LOCALAPPDATA` is unset), copying through a `.staging-*` sibling and publishing with an atomic directory rename plus a `runtime-complete.json` marker recording the exact source `$PSHOME`. Concurrent processes share one published cache; incomplete destinations are replaced, and an existing valid winner from a concurrent rename is reused. Only stale staging directories older than one hour are cleaned; published version caches are never deleted out from under running processes. If materialization fails, the policy keeps the original `pwsh.exe` path and sets `jobObjectsDisabled: true`, causing `registry` to pass `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT=1` in `envOverrides` for both pipe and PTY so containment falls back to CIM plus `taskkill /T /F` and reports the weak `WINDOWS_CONTAINMENT_NOTE` truthfully instead of claiming Job Object verification. Unpackaged MSI/portable `pwsh.exe` paths are used directly with no copy.

Measured on Windows 11 build 26300 with Store PowerShell 7.7.1 by `bench/powershell7.ts` (`pnpm bench:pwsh`, same materialized unpackaged `pwsh.exe` binary on both sides): the pre-change `-EncodedCommand` `$LASTEXITCODE` wrapper passed 2 of 8 behavioral checks against 8 of 8 for the new bootstrap. Legacy reported exit 0 on default non-terminating `Get-Item` failure (with 745 bytes of CLIXML stderr versus 90 bytes of plain UTF-8 text now), `Write-Error` (181 versus 18 bytes), and a failing upstream native stage piped into a succeeding last native stage (exit 0 versus exit 1); legacy returned 0 stderr bytes on syntax errors (versus 190 bytes now), emitted 2 bytes without the formatted table for `Get-Process -Id $PID | Select-Object Id,ProcessName` (versus 54 bytes with the table), and produced 28 non-UTF-8 bytes for `Write-Output '中文🚀测试'` instead of the exact 18-byte UTF-8 string. Script probes at 8,000 and 12,000 characters passed for both, 12,500 through 500,000 characters failed with `ENAMETOOLONG` on legacy and passed on the new path (41.7x larger tested size ceiling). Direct unsupervised `spawnSync` mean wall time for `Write-Output 'ping'` after warmup was 202.7 ms for legacy and 265.5 ms for the new bootstrap (the parser pre-check and encoding setup cost about 63 ms per cold process, well inside the 1 s inline window).

Evidence: `powershell7.test.ts` — "on Windows the default command shell is PowerShell 7, not Git Bash, ambient SHELL, or Windows PowerShell 5.x", "explicit Windows PowerShell 5.x overrides never start and report an actionable error", "PowerShell 7 preserves native and explicit exit codes and last-statement success", "PowerShell 7 fails on non-terminating and terminating cmdlet errors without CLIXML noise", "PowerShell 7 syntax errors exit 1 before side effects with exact file, line, column and UTF-8 snippet", "PowerShell 7 strict mode scripts do not emit epilogue errors", "PowerShell 7 pipeline pipefail catches upstream stage failures and labels exitSource", "PowerShell 7 flushes formatted object tables and writes no PowerShell ANSI codes to logs", "PowerShell 7 runs scripts far beyond the CreateProcess command-line limit on pipe", "on Windows PowerShell 7 PTY supports Read-Host, exit codes, parse errors and large scripts", "on Windows Git Bash is an explicit opt-in via git-bash, bash and full path without WSL"; `shell-policy.test.ts` — "Windows default selects PowerShell 7 before Git Bash and never Windows PowerShell 5.x", "explicit PI_ASYNC_SHELL supports pwsh and Git Bash opt-in aliases and rejects Windows PowerShell 5.x", "PowerShell commands run from a UTF-8 script file with native exit, pipefail and clean plain text flags"; `win32-pwsh-runtime.test.ts` — "MSIX PowerShell runtime is copied atomically, cached and reused on later calls", "an incomplete destination directory is replaced and concurrent winners are reused", "a failed MSIX runtime materialization disables job objects rather than claiming false containment"; `maintenance.test.ts` — "the default command shell is bash, not the ambient non-POSIX login shell"; `windows-smoke.test.ts` — "Git Bash runs multiline and quoted scripts intact", "Git Bash runs commands longer than 16 KB intact on pipe and PTY".

### 3.23 Windows Job Objects contain process lifetime and broker lifetime

Windows Job Object containment has three parts that share one C# 5 source and one plain-JavaScript client module:

- `src/core/platform/win32-job-source.mjs` exports `JOB_BROKER_CSHARP` (kept within C# 5 because inbox .NET Framework `csc.exe` predates Roslyn) and `JOB_BROKER_PROTOCOL_PREFIX` (`PASJOB1:`). `src/core/platform/win32-job-broker.mjs` is plain JavaScript importing only `node:` builtins and `supervisor-io.mjs`, so both `.mjs` supervisors and `win32.ts` import the same module, and the installed-package supervisor test copies every runtime module it needs. It provides `buildWindowsCommandLine` (MS C runtime quoting plus verbatim `cmd.exe` handling), `ensureJobBrokerBinary`, `JobBrokerClient`, `createJobControl`, `readContainmentJobName` and `writeContainmentRecord`.
- `ensureJobBrokerBinary` hashes the source to 16 hex characters and compiles once per cache path to `job-broker-<hash>.exe` under `%LOCALAPPDATA%\pi-async-shell\job-broker` (fallback under `os.tmpdir()`), using `csc.exe` from `SystemRoot\Microsoft.NET\Framework64\v4.0.30319` (or `Framework`) with `/langversion:5` and `/reference:System.Web.Extensions.dll` (`JavaScriptSerializer` handles protocol JSON). Compilation runs asynchronously via `execFile` (30 s timeout) from a BOM-prefixed temporary `.cs` file to a temporary `.exe`, then `renameSync` with transient Windows rename retries into the content-addressed target. Concurrent callers share one promise keyed by target path; failed builds evict that cache entry so the next caller retries cleanly; both temporary files are unlinked in `finally`. Nothing downloads a binary and no install hook compiles anything.
- Each execution's supervisor spawns one dedicated broker child with `stdio: ["pipe", "pipe", "inherit"]` and `windowsHide: true` (broker stderr lands in `supervisor.log`). The broker never opens a socket. All lines on its stdout carry `PASJOB1:`; replies match requests by `id` and unsolicited events (`out`, `exit`, `ready`) go to event listeners. Writes are serialized under one C# lock so pump threads and the command loop never interleave bytes. The broker validates every `name` field against the job prefix plus 32 lowercase hex digits before opening or creating any job object, and rejects every other name.

Job objects are created named in the Windows session namespace (no global namespace privilege needed) with SDDL `D:P(A;;GA;;;<UserSid>)` converted through `ConvertStringSecurityDescriptorToSecurityDescriptorW` and freed after use with `LocalFree`, and `SetInformationJobObject` sets `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION` with breakaway flags zero. Handle inheritance is closed down explicitly:

- Job handles have `bInheritHandle = 0` and `STARTUPINFOEXW` uses `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` with exactly three handles (inheritable `NUL` read handle, stdout write pipe, stderr write pipe), so a command never inherits the job handle, broker stdio pipes, or the pipe read ends.
- `pipe` `launch` creates the shell with `CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW`, calls `AssignProcessToJobObject`, verifies `IsProcessInJob` and only then calls `ResumeThread`. Every failure after `CreateProcessW` calls `TerminateProcess` on the suspended child before replying so a failed launch never leaks a suspended process. Two pump threads read the anonymous stdout/stderr pipes and emit base64 `out` events; the exit thread waits on the process handle, joins both pumps, then emits `exit` with a signed 32-bit exit code (matching libuv's interpretation of `uint32` exit codes). Thus all `out` events precede `exit` on the broker pipe and `pipe-supervisor.mjs` writes its log streams and `exit.json` before exiting, just as with direct spawn. Because an instant command can emit `out` and `exit` lines before the caller's `await` on the `launch` reply has resumed, `pipe-supervisor.mjs` attaches its `onEvent` and `onClose` listeners before sending `launch` and buffers messages in `earlyJobEvents` until `jobAccepted` flips, replaying them in arrival order (and handling a close that raced the acknowledgement) rather than relying on microtask ordering. Likewise, `JobBrokerClient` removes its `process` exit listener and unrefs streams on every child `close` event, even when the broker exited without an explicit `dispose()`, and keeps request/startup timeout timers ref'd until they are cleared so a pending promise never outlives the last ref'd handle.
- Lifetime coupling works in both failure directions without polling. The broker's main thread blocks on `StreamReader.ReadLine()` over UTF-8 stdin. If the supervisor dies for any reason (including `taskkill /F` without `/T`), Windows closes the supervisor's pipe write handle; `ReadLine` returns `null` (or throws into the loop guard), the `finally` block closes every job handle in `ownedJobs`, and `KILL_ON_JOB_CLOSE` terminates every remaining process in each job. Conversely, if the broker is killed, the kernel closes all of its handles, which is the last job reference while a job execution runs (registry `query`/`terminate` open transient handles and close them before replying, and never store handles in `ownedJobs`), so `KILL_ON_JOB_CLOSE` fires immediately. When the supervisor's broker pipe closes before an `exit` event, `pipe-supervisor.mjs` seals `exit.json` with `exitCode: null` and an explicit broker-exit error instead of hanging.

`pty-supervisor.mjs` starts `jobStartup` concurrently with `server.listen` (broker spawn plus `create`), then awaits it before calling `pty.spawn`. Immediately on `pty.spawn` return it calls `client.call("assign", ...)` with no intervening `await`, and awaits only the acknowledgement (which verifies `IsProcessInJob` and that the process handle is not signaled) before writing `containment.json` and `supervisor-ready.json`. If assignment fails, the broker is disposed and `containment.json` records `mode: "taskkill"` with the reason. On owner loss with an active job, the PTY supervisor asks its broker to `terminate` the job (falling back to `killWindowsTree(child.pid)` on failure) and writes `exit.json` via `writeJsonAtomicAsync` from the PTY exit event. In `pipe-supervisor.mjs`, owner loss calls `terminate` on the active job with a 1500 ms unref'd `killWindowsTree(commandPid)` timer as belt-and-suspenders, and `finally` disposes the broker client, which ends broker stdin.

On the registry side, `capabilities.ts` reports `jobObjects: true` on `win32` and `false` on Linux and macOS. `readContainmentJobName` returns `string | null | undefined` (`string` for a valid job, `null` for a recorded `taskkill` mode, `undefined` when the file is missing or invalid). `containmentJobName` in `containment.ts` returns `null` on non-Windows platforms and delegates on Windows; `ShellRegistry.jobNameOf` caches only non-`undefined` results on `Execution.jobName`, so a lookup right after spawn that precedes `containment.json` is retried on the next fence or verify without caching a stale miss. `ShellRegistry` passes that name to `forceKill`'s `fence` and to `verifyGone` in cancel, timeout and unsealed-supervisor-exit paths.

`createJobControl` (shared lazily by `win32.ts` when its default `nodeExec` and platform are used, and injectable as `createWin32Containment`'s fourth parameter for unit tests) spawns one warm `JobBrokerClient` per process. Like the CIM helper, it `unref()`s the child and `unref()`s stdin/stdout when idle, refs them while requests are pending, disposes on `process.once("exit")`, enforces per-call timeouts (default 2000 ms in `createJobControl`, 1500 ms passed from `win32.ts`, with pending request and startup timers kept ref'd and cleared on settle so a pending call never loses its last event-loop handle) and enters a 1000 ms cooldown after a transport failure or unexpected close so a broken broker cannot trigger a respawn storm. Job names not matching `JOB_NAME_PATTERN` are rejected client-side before any broker call. On `queryJob` transport failure or `ok: false`, `win32.ts` falls back to `legacy.verifyGone`; on `terminateJob` false or `queryJob` failure inside `fenceJob`, it falls back to `legacy.fence` with the remaining deadline budget. An empty or deleted job (`exists === false` or `ActiveProcesses === 0`) returns `gone: true`, `jobVerified: true` and `WINDOWS_JOB_CONTAINMENT_NOTE`; `guardUnrootedContainment` skips its rootless override when `jobVerified` is true. `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT=1` (case-insensitive `1`, `true`, `yes`, `on`) disables job usage in both supervisors and `win32.ts` containment at runtime.

Measured on a local non-elevated Windows 11 machine with Node 26.15.1 during development (before CI confirmation): cold `csc.exe` compile took ~175 ms and produced a broker that started in ~43 ms; suspended `launch` of Git Bash returned in ~61 ms; warm `terminate` and `query` round trips completed in under 1 ms; in `windows-job-live.test.ts` diagnostics, mean warm `jobControl.queryJob` was 0.09 ms versus a mean fresh CIM `processIdentityAsync` lookup of 26.34 ms (a ~290x reduction on that verification call, and immune to PowerShell/CIM outages). For `pipe` commands the shell process output travels through the broker's base64 frames; the log-cap drain test and the full Windows suite pass on this path.

Evidence: `win32-job.test.ts` — "job names are random, session-local and strictly validated", "ensureJobBrokerBinary compiles once, deduplicates concurrent builds and cleans temporary files", "JobBrokerClient times out a request, disposes its session and rejects later calls", "JobBrokerClient releases its process exit listener and stream refs on unexpected close", "JobBrokerClient delivers events that arrive in the same chunk as a reply to pre-attached listeners", "job verification uses kernel job accounting without CIM or taskkill and proves empty or deleted jobs gone", "job verification reports surviving job PIDs and falls back to legacy CIM when the broker query fails", "job fence terminates the job atomically and polls kernel accounting without taskkill", "job fence falls back to legacy CIM plus taskkill when terminate fails".
Evidence: `windows-job-live.test.ts` — "Windows Job Objects catch detached, reparented and env-cleared escapees and kill them atomically", "Windows job pipe launch never loses stdout or exit when commands finish before launch acknowledgement returns", "Windows pipe suspended creation assigns before the first instruction so an immediate fork burst cannot escape", "hard-killing a Windows pipe supervisor without /T kills its whole job via KILL_ON_JOB_CLOSE", "hard-killing the job broker itself triggers KILL_ON_JOB_CLOSE and seals a clean supervisor exit", "Windows PTY jobs contain detached escapees and verify cancellation through kernel accounting", "workspace Job Object containment survives hard owner exit and is enforced by an adopting process", "the Windows Job Object kernel rejects CREATE_BREAKAWAY_FROM_JOB from inside the command tree".
Evidence: `windows-smoke.test.ts` — "shell_cancel tool output text states the Windows Job Object containment guarantee", "shell_cancel tool output text states the Windows weak containment note when Job Objects are disabled".

### 3.24 Atomic record writes retry transient Windows rename locks

On Windows, antivirus real-time scanning and the search indexer briefly open a newly closed JSON file, so `rename` of the temporary file over `meta.json` fails with `EPERM` (`ERROR_ACCESS_DENIED`), `EACCES` or `EBUSY` (reported in issue #46). Both atomic writers live in `supervisor-io.mjs` (declared in `supervisor-io.d.mts` and re-exported by `records.ts`): `writeJsonAtomicSync` retries transient Windows rename failures up to 4 times without blocking sleeps or `Atomics.wait`, and `writeJsonAtomicAsync` retries with asynchronous `setTimeout` backoff of `10, 20, 40, 80, 160, 200` ms. Non-Windows platforms and non-transient codes do not retry. Every writer uses a fresh `randomBytes(4)` temporary suffix and unlinks its temporary file in `finally` when rename did not succeed, keeping the last rename error unwrapped with its original code and stack. `pipe-supervisor.mjs` and `pty-supervisor.mjs` seal `exit.json` through `writeJsonAtomicAsync` so backoff sleeps never block their event loops.

`ShellRegistry.start` previously ran `await this.persist(exec, { sync: false })` after spawning and tracking the supervisor, outside the launch `try/catch`: a persistent `EPERM` rejected `shell_start` with raw rename text while leaving the supervisor running and unindexed on disk. That post-launch persist is now wrapped in its own `try/catch` that reports `could not persist <id> after launch: ...` through `onDiagnostic` (matching `persistLater` and `finalize`) and lets `start` return the live handle so it stays tracked, awaitable and cancellable. The pre-spawn synchronous `meta.json` write still runs before spawn and still fails `start` cleanly through `writeJsonAtomicSync` (with its bounded retries) if it cannot be written at all.

Evidence: `records.test.ts` — "async atomic rename retries EPERM, EACCES and EBUSY on Windows and leaves no temporary file", "async atomic rename does not retry non-Windows locks or non-transient codes and cleans up tmp", "async and sync atomic writers keep the last error after exhausting retries and remove tmp".
Evidence: `windows-smoke.test.ts` — "a post-launch meta.json persist failure retries, reports a diagnostic and keeps the execution cancellable".

### 3.25 A byte budget cuts characters, not bytes, and paging ranges stay truthful

`shell_read` line and grep modes cut on UTF-8 character boundaries and never return more than `maxBytes`, including when the budget lands inside a multi-byte character. Byte-truncated head and offset reads report only the lines whose bytes they returned, so `nextLine` resumes at the first omitted line and `nextByte` resumes after the returned line break; a partial first line omits `nextLine` until `nextByte` enters the line. Tail reads compute `startLine` and `startByte` from the returned suffix. A line longer than the 64 KiB read window is returned as a bounded UTF-8 prefix or suffix instead of being dropped, and byte/line offset paging continues into and through it. The line-index cache also replaces its entry when a file shrinks before regrowing.

Evidence: `log-manager.test.ts` — "maxBytes truncation keeps UTF-8 characters intact and stays under the byte budget", "a byte-truncated line read reports the lines it actually returned", "reads remain pageable across a line longer than the read window".

### 3.26 A settled output wait drains the whole backlog

`scanPattern` reads the log in 256 KiB deltas. It now keeps reading deltas until the pattern matches or no bytes remain, instead of returning `ended` after the first delta when the execution is already settled. An `until.kind: "output"` wait therefore finds a line beyond the first 256 KiB of an execution's complete log. Live scans yield after 32 deltas to the existing periodic observation, while a settled scan drains to EOF.

Evidence: `registry.test.ts` — "an output wait finds a match beyond the first scan chunk in a settled log".

### 3.27 `shell_send` validates every key before writing

`shell_send` resolves all requested key names through `keyToBytes` before opening the PTY input endpoint. An unknown key rejects the call without writing its `text` or any earlier valid keys.

Evidence: `pty.test.ts` — "shell_send rejects an unknown key before writing text or earlier keys".

### 3.7 Completion coalescing has a short debounce, and steering is the default

Three commands that settle within a few milliseconds of each other would otherwise produce three messages for one decision. Deliveries therefore wait one 150 ms window. Every record is still delivered. Only the number of messages collapses. A `workspace` record never starts a turn. Its `notifyOnCompletion` defaults to false. The runtime delivers a record surfaced at `session_start` as a next-turn message.

While the agent is running, the runtime steers a record in before the next LLM call. A completion that lands mid-run therefore informs the next decision instead of arriving after the run is over. When the agent is idle, the runtime delivers a session record as a follow-up and starts a turn for it. `shell_start` exposes only `notify` to opt out of notifications (default true for session, false for workspace); start fixes the handle's `triggerOnCompletion` to true and `delivery` to `steer`, and holds its result for a fixed 1 s inline window. `/async-shell run` also uses that 1 s window with `notify: true`, so a later session completion starts a model turn when idle and steers when busy.

Evidence: `extension-e2e.test.ts` — "three completions coalesce into one message". The same file covers "a completion steers into the next LLM call of a running turn".

### 3.8 `/async-shell` is a list plus a select menu

The design describes a list plus per-handle actions. 0.2.0 renders the list through `ctx.ui.notify` and offers `read tail` / `cancel` through `ctx.ui.select`, plus the `run`, `cancel`, and `read` subcommands. `run <cmd>` starts a `session` execution with `notify: true` and the fixed 1 s inline window rather than returning immediately without a completion event. The footer status widget matches the design. A full overlay would be presentation work that does not change any contract.

### 3.9 The `pty` recipe is detached, file-bound and socket-fed

The first `pty` recipe spawned `script` with three pipes owned by Pi. That made the PTY a child of the Pi process in every way that matters. A `kill -9` left `script` and its grandchild alive with their output silently discarded. No later Pi process could reach them. The old design text turned that accident into a rule ("a PTY master cannot outlive Pi"), which was wrong.

The spawning side writes `pid.json` through one shared asynchronous `processIdentityAsync` lookup, and the detached `pty-supervisor.mjs` owns the terminal through `node-pty` and seals `exit.json` from the PTY exit event. Its `onData` callback feeds the bounded `combined.log` writer. Nothing in the data path belongs to Pi, so a workspace execution survives a hard exit and can be adopted later.

Input uses a `net` server in the supervisor. The endpoint is `stdin.sock` on POSIX, with a short temporary-directory fallback for long socket paths, or an execution-scoped `\\.\pipe\pi-async-shell-...` name on Windows. `shell_send` connects with a write timeout and waits for the supervisor's acknowledgement; Windows named pipes cannot half-close before receiving it, so the receiver ends the socket with an explicit status byte. The old FIFO, nonblocking-open loop, generated shell wrapper and launcher, fd 3/fd 4 plumbing, and `stty` call are gone. Geometry is a `node-pty` constructor argument recorded in `pty-size`, so replay still uses the child's dimensions. Both bindings use the same supervisor-stdin owner watch as the pipe path.

Evidence: `registry.test.ts` — "spawnPipe queries supervisor identity once and merges pid.json without losing concurrent fields", "spawnPty publishes the input endpoint and identity fields with one lookup and records lookup failures"; `pty.test.ts` — "the spawn path publishes pid.json, and it carries the endpoint adoption needs".

### 3.10 Adoption requires the writer lock

Unless this process owns the workspace lock, `adoptWorkspace()` returns nothing. An observer still reads status and logs from disk, but it never becomes an owner by accident (C10). Starting or promoting into the workspace, sending to a workspace terminal, and cancelling a live workspace execution require the same writer lock. Surfacing a workspace completion also writes a `.surfaced` marker, so it is writer-only for the same reason.

### 3.11 Sensitive environment variables are filtered by default

`filterEnvironment` drops keys matching `*_API_KEY`, `*_API_SECRET`, `*_SECRET_KEY`, `*_ACCESS_TOKEN`, `*_AUTH_TOKEN`, `*_SESSION_TOKEN`, `*_PRIVATE_KEY`. It also drops an exact set of common cloud and registry tokens: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AZURE_CLIENT_SECRET`, `DOCKER_AUTH_CONFIG`, `GH_TOKEN`, `GITHUB_TOKEN`, `GITLAB_TOKEN`, `GOOGLE_APPLICATION_CREDENTIALS`, `HF_TOKEN`, `NPM_TOKEN`. Explicit `shell_start.env` values win, which is also how a caller restores one variable deliberately. The filter is not a sandbox. A command still has the user's filesystem and network permissions. Tool arguments can enter the session transcript.

Evidence: `maintenance.test.ts` — "sensitive ambient variables are filtered and explicit env values win".

### 3.12 GC removes only sealed, terminal records

The registry creates `.pi/async-shell/.gitignore` containing `*` with the no-replace flag, then runs GC at construction and hourly. It removes terminal records older than 24 hours, and terminal records beyond the newest 100 once they are at least five minutes old. GC leaves untouched a running or nonterminal record, a record protected by a loaded handle, and a record in the current session directory. The same pass removes orphan request records older than the retention window.

Evidence: `maintenance.test.ts` — the three GC and gitignore tests.

### 3.13 A settle is claimed by the call that reports it

For its fixed 1000ms inline window (`DEFAULT_INLINE_SETTLE_MS`), `shell_start` holds its own result. A command that ends immediately then costs one tool round trip instead of two. The ordering is the whole design. `finalize` hands the record to `onSettle` before any waiter observes the terminal state. A wait that starts afterwards is therefore too late to suppress the completion message.

The fix is a claim taken before the wait, not a flag applied after it. A call that will report outcomes claims every id it names, and `onSettle` holds a record for a claimed id instead of queueing it. A held record starts no coalescing window, so a settle that lands while the call still waits for a sibling cannot leave as a completion message. When the call returns and it was not aborted, it consumes the terminal outcomes it reports: the held record is dropped, any record already in the queue is withdrawn, and the id is marked delivered. Releasing the claim returns whatever it still holds to the completion channel. That release is what keeps an abort, an expired wait, a readiness wait and a `mode: "any"` wait whose other handles settle later correct. Claims are reference-counted, because two waits can name one handle.

An aborted wait is not a delivery, because its result may never reach the model. `awaitHandles` therefore marks `consumedByAwait` only for a waiter that can still report: an abort returns the outcomes it observed and leaves the flag, its metadata and the completion record alone.

A wait ended by its deadline timer (`timedOutWaiting: true`) is likewise not an inline delivery for `shell_start`. On a loaded Windows runner a synchronous PowerShell CIM `execFileSync` call blocks the event loop past the 1000 ms inline timer; when the loop unblocks, an `fs.watch` poll callback and its microtasks can run before the overdue timer callback, so `finalize` settles the handle and `evaluate` calls `finish(false)` with `timedOutWaiting: false` even after the 1000 ms deadline has passed. `holdForSettle` then consumed the record inline and `shell_start` reported `Settled inside the 1.0s inline window` with `consumedByAwait: true`, leaving only the sibling for the single-shot boundary (reproduced with diagnostic snapshots in Windows runs [52277652971](https://github.com/Zhuocheng-Lang/pi-async-shell/actions/runs/52277652971) and [52281339173](https://github.com/Zhuocheng-Lang/pi-async-shell/actions/runs/52281339173); run [52290491811](https://github.com/Zhuocheng-Lang/pi-async-shell/actions/runs/52290491811) also showed that measuring the window from before admission starves inline settles for fast commands when Windows admission takes >1 s). The inline window remains the fixed 1000 ms post-admission `awaitHandles` settle wait; `holdForSettle` now passes `consumeOnTimeout: false` and returns no inline result when `signal.aborted` or `outcome.timedOutWaiting` is set, and `awaitHandles` computes `timedOut` in `finish` as `timedOutWaiting || (waitMs > 0 && performance.now() > deadlineAt)` and leaves `consumedByAwait` unset for `consumeOnTimeout: false` on timeout. Releasing the claim publishes the held record to the normal completion channel. `shell_await` keeps its `consumeOnTimeout` default and consumes the terminal `outcomes` it actually returns in its own tool result. Because admission latency shifts when the post-admission inline window starts relative to a child shell's `sleep` (a `sleep 1.2` failed this way on Ubuntu 26 in run [52293062969](https://github.com/Zhuocheng-Lang/pi-async-shell/actions/runs/52293062969), finishing at 1259 ms inside an admission-shifted window), tests asserting out-of-window completion delivery no longer rely on tight sleeps around 1 s: they hold commands on explicit release gates and release them only after `shell_start` has returned `running`, or after the waiting `shell_await` has started holding them.


The same rule covers a `workspace` record. An await that consumed one already delivered it as a tool result, so `workspaceCompletions` marks the record `.surfaced` instead of offering it at the next `session_start` as news from an unwatched execution.

No execution changes state because a call stopped waiting.

Evidence: `extension-e2e-waits.test.ts` — "an await in mode all holds a sibling's settle until both are reported", "an aborted await hands its held settle back to the completion channel"; `workspace.test.ts` — "a workspace completion an await reported is not surfaced again"; `shell-service.test.ts` — "start hands late settles after the inline deadline to the completion channel without consuming them", "start reports a handle that already settled during admission inline from the inline wait", "start consumes a genuine inline settle so the completion channel never duplicates it"; `registry.test.ts` — "an output wait deadline holds after an event-loop stall instead of reporting a late inline settle", "awaitHandles measures a late settle by monotonic time and separates timeout consumption modes".

### 3.14 Timeout and await observe finalized cleanup, not status labels

`enforceTimeout` sets the `timed-out` label early. The runtime seals the record only after the graceful signal, the grace period, the fence and `verifyGone`.

Owned executions (those with a local `ChildProcess` handle in this process) never probe CIM liveness from `watchExitRecord`: seeing `exit.json` there only refreshes byte counts, readiness and listeners while the supervisor is still exiting, and `watchSupervisorExit` seals `exit.json` from the `ChildProcess` `exit` event (with an already-exited `child.exitCode`/`child.signalCode` fallback when `startPty` attached the watcher after a fast exit). Because `pty-supervisor.mjs` writes `exit.json` before its own `process.exit(0)`, owned finalization therefore happens as soon as the supervisor process actually exits, without a PowerShell query or a 250 ms poll tick.

Adopted executions (restored from disk without a local `ChildProcess` handle) have no `exit` event to wait on, so their exit watcher still checks `identityAlive` and refuses to finalize while the captured supervisor identity is alive. Unsealed supervisor exits still run `handleUnsealedSupervisorExit` (after the startup identity lookup settles so `exec.identities` is populated for containment). Because `watchSupervisorExit` is attached before awaiting the startup identity lookup, a fast supervisor can now exit and seal while `registry.start` is still admitting the handle.

`finalize` always calls `onSettle` synchronously before persisting or emitting, so `onSettle` still precedes any observer of terminal state (`exec.admitting` stays `true` from handle creation until `start` finishes its post-launch `persist` and sets `admitting = false` before its final `emit`; failed `start` calls clear it before throwing, and `isAdmitting(id)` exposes the flag). If the command has not yet been claimed when `coordinator.settle` runs, it enters the coordinator's `pending` list and schedules the normal 150 ms coalesce flush; `flushCompletions` in `src/extension.ts` checks `state.registry.isAdmitting(record.id)` and re-schedules instead of taking any pending records that belong to an admitting execution.

`ShellService.holdForSettle` then claims and consumes an inline settle in its post-`start` microtasks (`consume` removes the record from `pending`), so the next flush finds nothing to deliver, whereas a non-inline settle (for example after inline-window timeout) has already left admission by flush time and is delivered normally. `shell_cancel` waits for the same `finalized` event rather than for a status string. This is what makes "cancel returns after the tree is gone" true rather than aspirational.

Evidence: `registry.test.ts` — "an owned execution with exit.json finalizes on child exit without probing liveness or CIM", "an owned execution that already exited before watcher setup still seals its exit record", "an adopted execution with exit.json still verifies supervisor liveness before finalizing", "onSettle runs synchronously during admission and isAdmitting tracks the start call", "a terminal handle is announced to onSettle before a waiter can observe it", "a supervisor that dies before it seals an outcome fails the execution", "an unexpected supervisor exit cleans up the command without claiming it never ran"; `extension-e2e.test.ts` — "an inline settle that finishes during slow admission is not flushed before the claim"; `win32.test.ts` — "async execFile CIM refresh, fence, verifyGone and lock liveness never call execFileSync", "async fence and verifyGone refresh asynchronously every round and never report gone after a failed refresh".

### 3.15 A result note belongs in both channels

By host convention, `content` is what the model reads and `structuredContent` is what a program reads. The clamping notice (`waitMs` above 50 s) and the end-the-turn advice after a full-length wait existed only in `content`, so a `codemode` script that read `tools.shell_await(...)` lost them: it saw a bounded wait with no explanation and no instruction about what to do next. Both results now carry a `note` field with the same text, and `ShellStartResult` and `ShellAwaitResult` name it in the type.

The timeout advice answers capability rather than duration. `shell_await` reads the handles it left running: a live `session` handle that notifies and triggers a turn after it settles can resume the work through a completion event, so the note advises ending the turn. A `workspace` handle, a handle that already reached readiness, or a readiness or pattern condition promises no such continuation, and the note says so instead. Asking for 45 s rather than the 50 s ceiling no longer changes what the note recommends, which is what issue #4 showed: three blocking waits on one handle, and advice that invited a fourth.

Evidence: `extension-e2e.test.ts` — "oversized wait values are clamped with a note while start uses the 1s inline window", "an expired wait note tells the agent to end the turn only when completion can resume it".

### 3.16 A terminal no longer inherits a shell wrapper's signal dispositions

The removed POSIX wrapper created a signal-disposition trap: a shell could start its terminal process as an asynchronous job, which POSIX starts with SIGINT and SIGQUIT ignored. A non-interactive shell cannot reliably reset dispositions inherited that way, so an echoed `^C` could appear in the recording without interrupting the foreground command.

`pty-supervisor.mjs` now calls `node-pty` directly. No intermediate asynchronous shell job sets the command's dispositions. `shell_send` still encodes Ctrl+C as `0x03` and delivers it through the input socket. After the grace period, cancellation enters the platform fence: POSIX signals process groups, while Windows terminates the job through `TerminateJobObject` when job-backed and otherwise falls back to the observable descendant tree and `taskkill /T /F`. The Windows smoke test covers terminal input and rendered output only when it runs on Windows; this document does not claim that result.

`graceful()` returns whether it actually delivered a graceful interrupt (`writePtyInput` acknowledgement for PTYs, or `signalGroup` returning `true` on POSIX). On Windows, non-PTY pipe executions `processGroups: false` makes `signalGroup` return `false`, so neither `shell_cancel` (`ladder: "graceful"`), timeout escalation, nor session shutdown waits out the grace period for a signal that cannot be sent; they fall through immediately to `forceKill` and the containment fence as [RFC 0006](rfcs/0006-windows-job-object-containment.md) specifies for the job path and RFC 0004 §3 for fallback. PTY graceful interrupts and POSIX `SIGTERM` ladders still observe `graceMs` unchanged.

The graceful cancel regression test gives Windows an explicit `graceMs` of 5000 ms and an elapsed-time budget of 4500 ms, against 3000 ms and 1500 ms on POSIX (`DEFAULT_GRACE_MS` itself stays 3000 ms on every platform). The budget is tighter than `graceMs` on each platform so that an interrupt that never reaches the command waits out the full grace period and fails the budget. The test starts `printf 'CAT_READY\\n'; exec cat` and waits until `CAT_READY` lands in the log before timing `cancel`, so shell startup cannot swallow the interrupt before `cat` replaces the shell (previously a pre-exec `^C` produced full-grace-period failures of ~3220 ms on macOS, e.g. run 52272256707). On Windows CI run [52249288365](https://github.com/Zhuocheng-Lang/pi-async-shell/actions/runs/52249288365) the passing test measured 2399 ms (POSIX passed in 45–205 ms). That 2.4 s is dominated by platform round trips rather than by waiting for `graceMs`: `graceful` sends `0x03` over the `\\.\pipe\pi-async-shell-...` named-pipe channel (`writePtyInput` connect, write, and acknowledgement round trip) into ConPTY, `watchExitRecord` and `watchSupervisorExit` observe the exit record and child exit without probing liveness for an owned supervisor, and `verifyGone` invalidates the snapshot cache via `refreshAsync` and runs a fresh PowerShell `Get-CimInstance Win32_Process` query through the default Windows warm CIM helper (or asynchronous `execFile` when a custom `execAsync` runner is used) before `taskkill` fallback is cleared. The 2399 ms run 52249288365 measurement predates this asynchronous path and included synchronous `execFileSync` stalls in `verifyGone` and `fence`. A 4500 ms budget leaves headroom above the measured 2.4 s for CIM cold-start variance without admitting a full 5 s grace-period timeout. CIM queries themselves are bounded separately on both sync and async paths: one PowerShell query has a 2500 ms timeout (`execFileSync` for synchronous callers, a per-request timer killing the helper on the warm path, or `execFile` with `timeout: 2500` for custom/fallback async runners) with no immediate in-call retry, a failed query backs off retries for 1000 ms while reusing the last successful snapshot, and lock acquisition treats a failed or never-loaded query (`unknown` liveness) as fail-closed rather than as a dead holder.

Evidence: `pty.test.ts` — "a pty does not hand its command an ignored SIGINT", "a pty cancel interrupts the terminal instead of waiting out the grace period"; `pty-durability.test.ts` — "a workspace pty survives a hard Pi exit and is re-adopted"; `registry.test.ts` — "cancel and timeout fall through to the fence without waiting graceMs when graceful delivery fails"; `win32.test.ts` — "default CIM exec enforces a 2500ms timeout and backs off 1000ms after a real timeout", "refreshAsync and lockLivenessAsync share snapshot flags, TTL and 1000ms failure backoff without sync exec", "lockLivenessAsync fresh=false uses the cached snapshot while fresh=true forces a new query", "default async CIM exec passes bounded execFile options and applies failure backoff on timeout, non-zero exit, maxBuffer and bad JSON", "concurrent out-of-order async CIM completions never let an older snapshot or failure overwrite newer state", "Windows verification never reports gone when the latest CIM snapshot query failed".

On Windows, the default asynchronous CIM query path (`createWin32Identity()` without injected `exec`/`execAsync`, and therefore `processIdentityAsync`, `lockLivenessAsync` and `containment` `fence`/`verifyGone` on the default identity) uses one lazily spawned, persistent PowerShell helper per Node process in `src/core/platform/win32-cim-helper.ts` (`createCimHelperExec`) instead of cold-starting a new PowerShell process for every query. Both the warm helper and synchronous/non-helper queries run PowerShell 7 (`resolvePowerShell7`, never `powershell.exe`): the helper launches `pwsh.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -OutputFormat Text -EncodedCommand <script>` and non-helper CIM queries invoke `resolvePowerShell7` with `-NoLogo -NoProfile -NonInteractive -OutputFormat Text -Command <query>`. On POSIX `defaultCimExecAsync` falls back to `execFileCimAsync` (`execFile`), and callers that inject a custom `exec` or `execAsync` keep using that injected function (wrapped in a Promise when only sync `exec` is supplied) so unit tests never silently spawn a real helper. Synchronous callers (`processIdentity`, `lockLiveness`, `acquireWorkspaceLock`) and `adoptWorkspace` continue to use `execFileSync` unchanged, and `taskkill` in `postKillAsync` runs through `execFileCimAsync` directly rather than through the PowerShell helper stdin.

Helper protocol and freshness: PowerShell 7 runs the encoded helper script with a line loop over `[Console]::In.ReadLine()`, after setting `[Console]::OutputEncoding` and `$OutputEncoding` to UTF-8 without BOM and `$PSStyle.OutputRendering` to `PlainText` so protocol lines never depend on the system OEM code page. Each request line is compact JSON `{ "id" }`; on each iteration PowerShell executes the exact same `CIM_ROWS_STATEMENT` (`Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate` formatted with `ToString('o')`) freshly — no snapshot is cached inside PowerShell — serializes `$rows` with the same `ConvertTo-Json -InputObject $rows -Compress`, wraps it as compact single-line JSON `{ id, ok, data }` prefixed with `PASCIM1:`, and calls `[Console]::Out.Flush()`. Node ignores lines without the `PASCIM1:` prefix (and malformed JSON or BOM on the first line), matches replies to pending requests by `id` (so concurrent requests may complete out of order), and feeds `data` to the unchanged `parseCimProcesses` before calling the shared `applySnapshot` or `recordQueryFailure`. Freshness (`250 ms` TTL, `fresh=true` fresh query for `lockLivenessAsync`, `refreshAsync` invalidation, monotonic `queryId` application watermark, `loadedOnce`/`lastQueryOk`/`snapshotVerified`) is therefore identical to the `execFile` path; a per-request Node timer enforces the **2500 ms** timeout (`timeoutMs` default `2500`) and, on timeout, an `ok: false` frame, a stdin write/EPIPE error or unexpected helper exit, kills the helper and drops its session generation so all of its pending requests reject into the shared 1000 ms failure backoff and a clean replacement helper is spawned on the first query after backoff expires.

Helper lifecycle (zero leaks, no test hang, no hard-kill orphans): the helper `ChildProcess` is always `unref()`ed and `process.once("exit")` kills the current helper on normal Node exit (`.close()` removes that listener and kills the helper in tests). `stdin` and `stdout` stream handles are `ref()`ed only while at least one request is pending and `unref()`ed as soon as the session is idle, so an idle helper never keeps `node --test` or a finished Pi process alive and a pending request still resolves within its bounded timer window. PowerShell's loop exits immediately with `[Environment]::Exit(0)` when `ReadLine()` returns `$null` (stdin EOF); because helper stdio pipes are not inherited by supervisor or command children, hard-killing the owning Node process with `SIGKILL` closes the write end and the helper exits without becoming an orphan even though `exit` handlers cannot run. Each helper generation is a separate session object with its own `pending` map and listeners, so a dying old helper can never reject requests or overwrite state on a replacement helper.

Measured on `windows-latest` in run [52912171102](https://github.com/Zhuocheng-Lang/pi-async-shell/actions/runs/52912171102) (P0 commit `bd342827` plus temporary instrumentation that was removed before P1; Windows 22 job `163811996795`, Windows 26 job `163811996879`): cold `execFile` CIM queries averaged **276.3 ms** (p50 272.2 ms) on Node 22 and **370.3 ms** (p50 368.3 ms) on Node 26, whereas warm helper queries averaged **23.4 ms** (p50 23.6 ms, p95 24.1 ms) and **32.7 ms** (p50 32.1 ms, p95 34.4 ms) respectively, with startup plus first query taking **349 ms** and **434 ms**. Tracing `win32.ts` `nodeExec`/`nodeExecAsync` during the Test step recorded **428** real async CIM calls on Win22 (mean 280.2 ms, interval-union wall time **119.9 s**) and **418** on Win26 (mean 390.4 ms, interval-union wall time **163.2 s**), against only **51** and **49** async `taskkill` calls totaling **2.5 s** and **3.3 s**. P0's PR CI run [52911301911](https://github.com/Zhuocheng-Lang/pi-async-shell/actions/runs/52911301911) (before the helper) measured Win26 `Test` 286 s (job 345 s, `duration_ms` sum 276.4 s) and Win22 `Test` 309 s (job 365 s, sum 294.3 s) vs quiet-baseline run [52903710250](https://github.com/Zhuocheng-Lang/pi-async-shell/actions/runs/52903710250) Win26 `Test` 271 s (sum 263.5 s) and Win22 `Test` 285 s (sum 273.8 s) — showing P0's non-blocking conversion alone did not remove PowerShell cold-start latency from sequential `await` paths, and motivating the helper.

With P1 on the PR, run [52913781380](https://github.com/Zhuocheng-Lang/pi-async-shell/actions/runs/52913781380) (commit `c14ea341`, all 8 jobs green, Windows 393 tests with 387 pass and 6 documented skips including all real PowerShell helper tests) measured Win26 `Test` **230 s** (job **285 s**, `duration_ms` sum **215.9 s**, 28 tests ≥2 s totaling 104.4 s) and Win22 `Test` **250 s** (job **307 s**, sum **230.5 s**, 30 tests ≥2 s totaling 116.8 s), with same-run Win26−Ubuntu26 `Test` difference **136 s** and Win22−Ubuntu22 **162 s** (Ubuntu26 `Test` 94 s, job 114 s). Against P0-only run 52911301911 that is −56 s Win26 `Test` and −59 s Win22 `Test`; against quiet baseline 52903710250 it is −41 s Win26 `Test` (−15.1 %) and −35 s Win22 `Test` (−12.3 %) and against `main` HEAD run [52904446855](https://github.com/Zhuocheng-Lang/pi-async-shell/actions/runs/52904446855) it is −92 s (−28.6 %) and −123 s (−33.0 %). Job wall times 285 s (Win26) and 307 s (Win22) are below the best baseline job times (322 s and 330 s). Largest per-file drops on Win26 vs P0-only: `registry.test.ts` 62.5 s → 27.7 s, `extension-e2e.test.ts` 49.4 s → 44.7 s, `pty.test.ts` 26.2 s → 22.3 s; `cancel and timeout fall through to the fence without waiting graceMs when graceful delivery fails` fell from 3286 ms to 1093 ms on Win26 and 3334 ms to 1098 ms on Win22. Remaining Windows-only costs are dominated by items the async helper intentionally does not change: the synchronous `acquireWorkspaceLock` stress (`concurrent contenders never acquire one dead lock simultaneously`, ~23.1–23.7 s on run 52913781380, ~16.5 s on quiet baseline — runner contention sensitive, and locked to synchronous `execFileSync` freshness by design), ConPTY/Git Bash process creation, `taskkill` (2.5–3.3 s total), explicit `settleMs`/`graceMs` budgets, and remaining synchronous CIM reads on adopted paths and test assertions.

A second independent P1 sample on the same code ([run 52914597294](https://github.com/Zhuocheng-Lang/pi-async-shell/actions/runs/52914597294), commit `7d8ef52c`) reproduced Win26 `Test` 231 s / job 288 s / sum 218.3 s and Win22 `Test` 217 s / job 265 s / sum 201.7 s (both Windows jobs and all Linux/macOS 26 jobs green); its single macOS 22 failure was a test-only budget bug in `CIM helper timeout kills helper...` where a fake replacement `node -e` helper was given only an 80 ms wall-clock response timeout and lost to process spawn latency on a loaded runner (`timeoutMs` widened to 400 ms in the final commit; no runtime behavior changed).

Evidence: `win32.test.ts` — "default CIM helper launcher spawns PowerShell 7 with UTF-8 script and never Windows PowerShell 5.x", "CIM helper ignores non-protocol lines, matches concurrent replies by id and cleans up on close", "CIM helper timeout kills helper, enters lockLivenessAsync 1000ms backoff and respawns cleanly afterwards", "CIM helper error frames and unexpected helper exit reject and replace the failed helper", "CIM helper exits on stdin EOF when its parent is hard-killed", "an idle CIM helper that ignores EOF still does not block natural Node exit and is killed on exit", "real PowerShell CIM helper serves fresh queries from one warm process and default async path never calls execFileSync", "real PowerShell CIM helper exits on stdin EOF after its parent is hard-killed", "default production CIM helper on Windows does not keep an idle Node process alive". Run 52249288365 exercised the cancel timing test on Windows; the ignored-SIGINT case reads `/proc/self/status` and is skipped without procfs.

### 3.17 A record is replayed only for the same tool and request key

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
graph can give one. The history-dependent cases run against isolated temporary
git repositories with fixed identities, dates and configuration: a `git mv` and
an edit to the other file prove the rename alias, a revision range proves the
tip and window, and the copied script proves the CLI payload and text report
byte for byte. The one test that reads this repository's live history asserts
only invariants that do not grow with it — payload schema, field types, rank
order, rates derived from their own counts, and classification matching the
current DSM graph. It skips when the checkout has no readable git history.

Evidence: `cochange.test.ts` — "P(B|A), P(A|B) and Jaccard all follow from the
one count", "a renamed file keeps one history under the name it carries today",
"the report on this repository obeys its own contract".

### 3.21 ShellService owns execution use cases, not host presentation

`src/application/types.ts` defines the boundary. `ShellKernel` is the
structural port `ShellRegistry` already satisfies, so unit tests can substitute
an in-memory Kernel without a Pi session. `ShellStartInput` is `ShellStartParams`; its `notify` field maps to the
internal handle's `notifyOnCompletion`, while `triggerOnCompletion` and
`delivery` are fixed internally. `ShellCallContext` contains only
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
`{ consumeSettles: false }`. `/async-shell run` calls `service.start` with `scope: "session"` and
`notify: true`, inheriting the same fixed one-second inline window and waking
the model turn when a later session completion is delivered while idle.

`scripts/check-layer-boundaries.ts` scans `src/core/` and
`src/application/`. It is an allowlist: Kernel may import Node builtins and
`src/core/` files, and Application may also import `src/application/`; every
other package, path, Pi host or Adapter module fails without a name edit in the
script. `pnpm check:layers` runs this gate, and `pnpm verify` includes it
before the tests. Negative fixtures prove the check can fail; the repository
scan proves the current layers satisfy it.

Evidence: `shell-service.test.ts` — "start forwards parameters, settles inline within the 1s window, and returns its preview", "wait releases its claim when the kernel rejects", "read, send, promote, cancel, and status delegate exact inputs and outputs without Pi", "ShellService executes real Kernel use cases with no Pi session"; `layer-boundaries.test.ts` — "Kernel and Application have no Pi host or adapter imports", "the layer gate rejects direct Pi host imports and adapter references", "the layer gate rejects a Kernel dependency on Application", "the layer gate rejects any dependency outside the allowlist".

### 3.22 The registry root moves under the agent directory and stays there

The registry root is `<cwd>/.pi/async-shell` whenever `ensureRegistryDirs` can initialize it. `registryPaths` stays pure: it returns the fallback root `<agent-dir>/pi-async-shell/<sanitized cwd>-<sha256 prefix>/` when a completed relocated registry exists there and the preferred root otherwise. Its completion marker is the initialized `requests` directory — the last directory `ensureRegistryDirs` creates — and both `registryPaths` and `initializeRegistry` check that marker, so a leftover directory from an interrupted move that never created `requests` is ignored rather than treated as sticky. Every process that resolves the same working directory with the same agent directory therefore agrees on one root before and after the working directory becomes writable. `initializeRegistry` makes the choice at construction: it runs the full `ensureRegistryDirs` on the preferred paths and, when that fails with `EPERM`, `EACCES` or `EROFS`, runs it on the fallback paths and reports the move through `onDiagnostic`; any other failure, such as `ENOTDIR` when `.pi` is a regular file, raises without relocating, and a fallback that fails with a permission error raises an error naming both roots with the fallback failure as `cause`. Catching the failure is deliberate: on Windows `fs.accessSync("C:\\Windows\\System32", W_OK)` succeeds while `mkdirSync` returns `EPERM`, so a probe would accept the directory. The agent directory is `RegistryOptions.agentDir`, else `env.PI_CODING_AGENT_DIR` with `~` expanded like Pi's `getAgentDir()`, else `~/.pi/agent`; explicit `agentDir` values passed to `fallbackRegistryRoot` (and so to `registryPaths` and `initializeRegistry`) go through the same expansion. The adapter passes `getAgentDir()` at each `session_start`. [ADR 0024](adr/0024-move-the-registry-root-under-the-agent-directory.md) records the alternatives and the boundaries that remain: a working directory that loses write access while an older session still holds the preferred root's lock, and garbage collection that only reaches the root a session resolves to.

Evidence: `maintenance.test.ts` — "the registry root moves under the agent directory when the working directory cannot hold it", "the registry root stays under a working directory that can hold it", "a registry root that already exists but cannot be written into also moves", "a registry root whose sessions directory cannot be written into also moves", "a registry root failure that is not about permissions still raises", "an unwritable fallback root raises an error naming both roots", "an incomplete relocated directory is not treated as a sticky registry root", "a relocated registry root is reported as a diagnostic", "a relocated registry root stays in use after the working directory becomes writable", "a lock contender resolves the relocated root", "a relocated registry records executions under its root and stays observable", "PI_CODING_AGENT_DIR tilde expands like Pi's getAgentDir()", "registryPaths expands tilde in an explicit agentDir argument".

## 4. Known limits of 0.2.0

- **Platform support is selected by capability.** `src/core/platform/capabilities.ts` reports `procfs`, `signals`, `pty`, `ipc`, `identity` and the other values the runtime branches on. Linux implements identity and containment through procfs. macOS uses `sysctl -n kern.boottime`, one `ps -axo pid=,ppid=,pgid=,lstart=` snapshot, and `ps -E` for environment tags.
  - **Windows CIM snapshots and timeouts.** Windows derives a boot id from uptime in a 10-second bucket and reads `ProcessId`, `ParentProcessId`, and `CreationDate` from a CIM snapshot cached for 250 ms after a successful query. The CIM query formats `CreationDate` with `ToString('o')` before JSON conversion because Windows PowerShell versions otherwise emit different DateTime representations, and `parseCreationDate` accepts both `CIM_DATETIME` and ISO forms. Each PowerShell call has a 2500 ms timeout and runs at most once per lookup; a failed call sets a 1000 ms retry backoff and reuses the last successful snapshot without throwing, while a never-loaded failure returns an empty snapshot to general readers.
  - **Sync and async query paths.** Synchronous callers (`processIdentity`, `lockLiveness`, `acquireWorkspaceLock`) keep `execFileSync`; asynchronous callers go through `processIdentityAsync`, `lockLivenessAsync`, `refreshAsync` plus the async identity readers (`descendantsOfAsync`, `readProcessAsync`, `identityAliveAsync`), which on Windows default production identity use the warm PowerShell helper and otherwise `execFile` (`execFileCimAsync`). Both paths share the snapshot/failure state transitions and lock classification, and monotonic query ids ensure an older async query resolving late never overwrites a newer async or sync snapshot, failure state or backoff, nor crosses a later `refresh()` invalidation. When `createWin32Identity` receives a custom synchronous `exec` without an `execAsync` override, async queries wrap that injected `exec` rather than spawning real PowerShell. POSIX identity probes fail explicitly rather than inventing an empty tree. The CIM query projects only `ProcessId`, `ParentProcessId` and `CreationDate` (`-Property`) to keep provider work small.
  - **Workspace lock liveness.** Workspace lock acquisition does not conflate a failed or stale CIM read with a dead holder: `lockLiveness` forces a fresh query outside failure backoff (never a 250 ms pre-kill cache entry), returns `alive` or `dead` only from a snapshot backed by a successful query and `unknown` otherwise, and `acquireWorkspaceLock` refuses ownership (`owned: false`) on `unknown` instead of removing the lock. `acquireWorkspaceLockAsync` performs its own asynchronous acquisition attempts using `processIdentityAsync` and `lockHolderLivenessAsync` (`lockLivenessAsync`, fresh probe outside backoff for holder checks and cached-first probe inside the gate ticket walk) so none of its liveness probes call `execFileSync`; it hands transient `unknown` or own-identity read failures to bounded async retries (default 8 s budget, 250 ms interval, outside any critical section) and returns the last result when the budget expires, while a confirmed live owner returns immediately. Synchronous `acquireWorkspaceLock` (which the multi-process dead-lock stress fixture calls) deliberately retains its synchronous fresh liveness contract.
  - **Spawn identity lookup.** At spawn `spawnPipe`/`spawnPty` start one `processIdentityAsync` query and share its result between the atomic `pid.json` write (merging existing fields such as `input` rather than clobbering them) and `exec.identity`/`exec.identities`; registry `startPipe`/`startPty` attach error and `watchSupervisorExit` handlers before awaiting that promise, and `startPty` overlaps the query with the PTY readiness handshake. `watchExitRecord` attaches after the lookup resolves so it neither repeats a startup query nor writes `pid.json` from a concurrent fallback. When a cold CIM timeout prevents `pid.json` from being written at spawn (`identity-error.json` records the failure), `watchExitRecord` fills in the supervisor identity from its known child PID on a later poll after backoff and heals `pid.json`.
  - **Link history and liveness verification.** `descendantsOf` keeps a bounded 60 s map of observed `(pid, ppid, start)` links so the parent-closure walk can cross an intermediate wrapper process that already exited before the snapshot, returning only PIDs live in the current `byPid` table. For non-empty roots `verifyGone` also checks `snapshotVerified()` after `refresh` (or `refreshAsync` on the Windows async path, where `containment-core.ts` uses the async identity readers so an expired cache never falls back to `execFileSync`, and `fence` refreshes via `refreshAsync` on every round and runs `postKillAsync` `taskkill` via `execFile`), so a failed latest CIM query reports `gone: false` rather than treating a stale or empty snapshot as proof that a tracked tree is gone (the zero-root probe stays vacuously empty and unrooted cancellations remain gated by `guardUnrootedContainment`).
- **macOS process start times have one-second precision.** `lstart` has no sub-second field, so `start` is seconds since the epoch rather than clock ticks. Two processes that reuse one pid within the same second can be indistinguishable to the identity check. The boot id still separates a reboot, and the `since` bound still rejects a process group that predates the execution.
- **`pty` needs its optional native backend.** Linux, macOS and Windows use `node-pty`; there is no system `script(1)`, `mkfifo(1)` or `stty(1)` requirement on any platform (POSIX uses Unix sockets, Windows uses named pipes). If the module or a compatible binary is unavailable, the supervisor reports it through `exit.json` and `shell_start` fails that request with the reason; `pipe` remains usable. ConPTY synthesizes and rewrites control sequences, so Windows `ptyView` is verified on real Windows CI (full Windows PTY suite and live ConPTY smoke tests in run 52285972822) and against a real ConPTY byte fixture `tests/fixtures/conpty-redraw.ansi` captured on `windows-latest` (121 bytes, 80x24, containing ConPTY private-mode sequences and a Windows Git Bash title OSC). On `win32` the PTY supervisor closes its recording and input server and writes `exit.json` before calling `process.exit(0)` so ConPTY handles do not keep the supervisor process alive after child exit.
- **The writer lock is advisory and gate-serialized.** The lock file `.lock` is created with exclusive `wx` write inside a Bakery file-ticket gate (`.lock-gate/`) that serializes every create and unlink of `.lock` in this protocol. Stale reclamation checks holder liveness outside the gate and unlinks inside the gate only when the lock's raw bytes still equal the inspected dead holder's bytes (corrupt JSON is reclaimed by exact raw bytes too); a lock replaced between inspection and gate entry is never removed. `releaseWorkspaceLock` unlinks only on matching pid and `ownerToken` inside the same gate. On Windows holder liveness is `alive`/`dead`/`unknown`; `unknown` (CIM failure or stale snapshot after a failed refresh) returns `owned: false` without touching `.lock`. `acquireWorkspaceLockAsync` runs asynchronous acquisition attempts (`lockHolderLivenessAsync` and `processIdentityAsync`, including async liveness probes for gate tickets) and retries transient `unknown` or own-identity read failures with async 250 ms sleeps up to an 8 s budget for session startup, and returns immediately on a confirmed live owner. A process that ignores the lock can still write.
- **`pty` has no separate stderr.** A PTY is one stream. `stderr.log` stays empty, and `shell_read` says so.
- **A `pty`'s `combined.log` is the terminal recording.** The child owns a real PTY. The file therefore carries CRLF and echoed input rather than the child's raw bytes. Reads normalize CRLF. `stripAnsi: false` returns the recording verbatim.
- **A `pty` recording is capped by a writer, and a capped recording is a prefix.** `PI_ASYNC_SHELL_MAX_LOG_BYTES` (default 100 MiB) bounds `combined.log` on both bindings, and neither binding kills the process at the cap. For a `pty`, the supervisor keeps consuming `node-pty` output while its writer appends up to the cap and then discards, so the retained bytes are the first ones the terminal produced. After `capReached`, `mode: "tail"` and `ptyView` describe the end of that prefix, not the end of the program's output.
- **`ptyView` is a viewport, not a scrollback.** The replay window is the tail of the recording (256 KiB minimum), and a windowed replay reports `truncated` so a reconstructed screen is never read as a complete log. A `ptyView` read names no next page: `nextByte` and `nextLine` are absent, because viewport rows are not file lines. The screen model omits wide characters and the alternate screen buffer. A TUI that paints with wide glyphs can render narrower than the real terminal did.
- **A `workspace` handle without an exit record and without provable liveness is `lost`.** It is never reported as `completed`.
- **POSIX containment has a detection floor.** The fence unions three views: environment tag, ppid tree, and owned process groups. A child that runs `env -i` and outlives its parent is still found. One case stays out of reach: a child that also calls `setsid(2)` between scans. It has no tag, no parent edge, and no group of ours.
- **Windows containment is Job Object first, with a weaker taskkill fallback.** Windows has `signals: false` and no environment-tag or process-group channel, and `jobObjects: true`. On a job-backed execution (`containment.json` has `mode: "job"` with a valid `jobName`), `fence` and `verifyGone` use a per-process warm broker client (`createJobControl` in `win32-job-broker.mjs`): `TerminateJobObject` terminates the whole job atomically in the kernel without `taskkill` or CIM, and `QueryInformationJobObject` (`ActiveProcesses` plus `JobObjectBasicProcessIdList`) verifies death and reports exact surviving PIDs. Job verification sets `jobVerified: true` and `WINDOWS_JOB_CONTAINMENT_NOTE` and is not gated on `snapshotVerified` or `identities` roots. On fallback (job creation, launch or assignment failed, broker timed out or its transport failed, or `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT` set), containment follows the CIM parent/child closure (bridging exited intermediate wrappers via the 60 s link history) and runs `taskkill /T /F` asynchronously (`postKillAsync` through `execFile` via `execFileCimAsync`), and non-empty root `verifyGone` still requires `snapshotVerified` after `refreshAsync`; rootless cancellations without a confirmed sealed exit are forced to `gone: false` by `guardUnrootedContainment` and report `WINDOWS_CONTAINMENT_NOTE` (detached descendants may survive). Even in job mode, a `pty` root is assigned after `CreateProcess` returns (through an already-connected broker pipe for a pre-created job), and processes assigned to a job are contained for lifetime only, not sandboxed for file, network or token access.
- **`shell_await` blocks the tool call.** A tool call cannot be suspended here. A long wait ends the turn and lets the completion message resume it. `waitMs` defaults to 30 s and caps at 50 s.
- **Single-shot settlement holds pending wake-ups only.** In `print` and `json` modes, `agent_before_settle` waits for live, unready `session` executions with `notifyOnCompletion !== false` on the handle. The internal wait observes exit or readiness in 50 s rounds without setting `consumedByAwait`; settled records enter the normal boundary message and continue the run. The host runs this boundary between runs, so `ctx.signal` is undefined there and no abort can arrive: the wait ends when its work settles or becomes ready, or when this activation stops owning the registry. It reads the context before its first `await` and treats an unreadable context as no reason to hold, because a host that disposes the session mid-hold still emits the boundary that follows the continuation. A ready companion and a `notify: false` execution hold nothing. Final `session_shutdown` still reaps every remaining `session` execution. Evidence: `extension-e2e.test.ts` — the print/JSON waking-work tests, the companion shutdown test and the disposed-session hold test.
- **A wait starts only when a later action depends on its outcome.** Every wake-up this package can deliver comes from an execution that settled, so an external refresh — a registry index, a CDN cache, a CI queue — has no event to wait on. The prompt guidelines and the skill ask for the causal test before any wait: when nothing later in the task needs the new state, the verified result is the answer, and a poll and a watcher are both waste. When something does depend on it, one command that exits on the change, with `timeoutSeconds`, plus one `shell_await` is the whole mechanism; a second blocking await only spends the turn.
- **Completion coalescing uses a fixed 150 ms idle window.** Three commands that settle together produce one wake-up. The window does not adapt.
- **A pattern match runs on the main thread.** `shell_read` `mode: "grep"` and `shell_await` `until.kind: "output"` compile and run a JavaScript regular expression in the event loop, and Node cannot interrupt one. The guard rejects a source longer than 512 characters and a quantifier applied to a group that already repeats, which is the shape the classic blowups need. It is a floor, not a proof: a pattern under both limits that avoids the nested form can still be quadratic on a very large log.
- **A `pty` records one stream.** `node-pty` merges terminal output into one recording. Both the read and the wait map `stderr` onto `combined` and say so, rather than opening an empty file: a wait on a file that can never grow can only expire.
- **Runtime-state privacy depends on the platform.** On POSIX, `.pi/async-shell` and its subdirectories are created `0700`, and socket and log files use owner-only modes. The mode is not a boundary against a process running as the same user, and a filesystem without POSIX modes keeps whatever it has. On Windows, these mode bits are not ACLs and do not themselves keep another local user from reading a recording or writing to a named pipe: real local-user isolation comes from Windows ACLs on the user profile/temp directory and default named-pipe security descriptors, and recordings receive no custom NTFS ACL. Named Job Objects are the exception on the kernel-object side: they carry a protected DACL `D:P(A;;GA;;;<UserSid>)` granting Generic All only to the current user SID, and the broker binary cache lives in `%LOCALAPPDATA%\pi-async-shell\job-broker` under the per-user profile ACLs. `SECURITY.md` states both this boundary and what Windows ACL escape reports are in scope. A root moved under the agent directory gets the same `0700` modes on POSIX and the same user-profile ACLs on Windows, because `~/.pi/agent` lives in the user profile.
- **The credential filter is a default, not a guarantee.** The filter misses an unusually named variable. It also misses a secret on a command line.

---

## 5. Benchmark Summary

Full report: [`bench/REPORT.md`](../bench/REPORT.md). The committed run executed on Linux, so every benchmark claim — especially process-tree containment and zero leftovers — is POSIX-only and is not real-Windows verification. Each implementation loads alone into a real Pi SDK session, and the harness invokes its registered tools directly. The numbers therefore compare the implementations rather than a model. The field holds Pi's built-in `bash`, `pi-async-shell`, and nine packages: `pi-background-tasks@2.6.10`, `pi-better-background-tasks@0.25.1`, `pi-background@0.4.19`, `pi-patty-bg-tasks@1.1.6`, `pi-async@0.5.4`, `pi-simple-background-tasks@0.6.0`, `@tduyng/pi-shell@0.0.7`, `pi-shell-jobs@0.1.2`, and `pi-exec-command@0.3.10`.

The tables below quote the committed run, generated on 2026-12-28 by `node bench/run-bench.ts` from local source (`0.5.0` target) against `@earendil-works/pi-coding-agent@1.10.0` and `@earendil-works/pi-ai@1.10.0` on Node.js `v26.15.0`, with `loadAvg` `2.38 1.95 1.74` when the run started.

| What a user gets | pi-async-shell | pi-background-tasks |
|---|---|---|
| A dev server started in one turn answers in the next | yes, 1 ready check | yes, 8 log polls |
| A prompt after a 4000-line burst can be answered | yes, PTY, answered | no, prompt visible, no stdin |
| One 2.5 s command: time, context, calls to the answer | 2594 ms, 244 B, 3 calls | 2565.7 ms, 12,876 B, 2 calls |
| Cancel a runaway: output kept, nothing left running | yes, 0 leftovers | yes, 0 leftovers |
| Output recovered after the agent is killed and restarted | yes, 40/40 lines | no, 0/40 lines |
| A task survives a hard parent exit | yes, 25/25 lines | no, 4/25 lines |

| Mechanism | pi-async-shell | pi-background-tasks |
|---|---|---|
| In-turn causal barrier | yes (0 turn boundaries) | no (1 turn boundary) |
| 30 MiB log does not kill the process | yes, 31,457,289 B logged | no, killed at the 20.0 MB cap |
| One line of a 200k-line log is reachable | yes, 191 bytes, 1 call | no, 102,668 bytes, 2 calls |
| Three parallel commands overlap | yes, 465.9 ms wall | yes, 451.6 ms wall |

Two rows are not a contest, and the report says so. Both implementations leave nothing running after a cancel and preserve output. Both keep a dev server reachable after a turn boundary. What differs in the dev-server row is the cost of knowing the server is up, not whether it serves HTTP. `patty` and `simple` also survive a hard parent exit (25/25 lines); they are the only other packages in the field that do.

The harness excludes warmup from the admission percentiles, and with ten samples nearest-rank p95 equals the maximum:

| Admission | pi-async-shell | pi-background-tasks | pi-better-background-tasks |
|---|---|---|---|
| median | 44.3 ms | 5.6 ms | 6.6 ms |
| p95 | 47.6 ms | 6.4 ms | 7.7 ms |
| first call in the process | 44.9 ms | 4.1 ms | 7.3 ms |

The median moves with machine load. The committed run started at `loadAvg` `2.38 1.95 1.74` and recorded 44.3 ms for `pi-async-shell`; the report quotes the run it came from rather than the friendliest number. The report labels the first call in a process separately as module load and JIT warmup.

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

## 7. Prompt-surface budget

The seven tools register in a fixed order; `shell_start` is always `direct` and the other
six are `direct` whenever deferred exposure is inactive and use deferred exposure in the
`jobs` namespace when it is active. Their parameter descriptions carry call
facts, defaults and clamps; 2 guidelines on `shell_start` carry pre-call routing
decisions. Result schemas are not part of the default provider declaration and
retain every field. The codemode catalogue does render those result types, so
its sections are measured rather than inferred from provider declarations.

Run `pnpm surface` for the current per-tool table and `pnpm surface:check` to
enforce the same ceilings as the unit suite:

| Surface | Ceiling |
|---|---:|
| Default direct declarations, guidelines and snippets | 8,300 characters |
| Declarations with all seven tools forced direct | 8,300 characters |
| Full codemode sections, default and `mode: "only"` | 11,800 characters each |
| Model-facing prose | 4,700 characters |
| E2E model-facing text | 5,000 characters |
| Schema descriptions on any one tool | 1,300 characters |
| Guidelines | 620 characters, placed on `shell_start` only |
| Visible package skill entries | 440 characters |

The default total sums each JSON tool declaration, its prompt guidelines and
its snippet over the default direct tools (`shell_start`), captured with
`PI_ASYNC_SHELL=/bin/sh` — the same pin the E2E harness uses, so the embedded
command line is stable. The all-seven declaration total runs the same sum with
`PI_ASYNC_SHELL_EXPOSURE=direct`. The codemode total follows RFC 0003 Appendix A:
render at an unbounded budget, subtract the empty section, and sum. At the
default `inlineBudget: 3000`, `surface:check` also requires the default catalogue
to list every default direct tool and the `jobs` namespace and requires the
codemode-only catalogue to list all seven tools. `-- --budget 3500` selects a
different budget for that selection report, and `--budget` without a value is an
error rather than a silent default.

`scripts/prompt-surface.ts` loads Pi's unbundled codemode renderer or finds its
bundled equivalent. If Pi moves that internal, the catalogue column and
selection report `unavailable` with the Pi version; declaration, prose and skill
measurements still run. `surface:check` and the unit test fail closed in that
case, because the catalogue selection checks would otherwise be unmeasured;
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
