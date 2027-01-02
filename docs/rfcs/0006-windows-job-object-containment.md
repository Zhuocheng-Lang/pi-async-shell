# RFC 0006. Windows Job Object containment

- **Status:** Accepted
- **Author:** Zhuocheng-Lang
- **Design:** `04-runtime-architecture.md` §3, `05-durability-and-containment.md` §5
- **Spec:** none (the handle ownership and delivery model in `handle-lifecycle.qnt` does not change)

This RFC supersedes decision 3 and the `jobObjects` phase 1 limit of [RFC 0004](0004-windows-platform-support.md) and
[ADR 0025](../adr/0025-contain-windows-executions-in-job-objects.md) records the implementation trade-offs.

## Problem

Phase 1 made Windows usable: commands run through Git Bash, `pty` runs through ConPTY, stdin watches
session owners, and identity uses CIM `(boot_id, pid, start)`. Containment stayed an observation
mechanism rather than an ownership mechanism.

1. `taskkill /PID <pid> /T /F` walks the observed parent tree while it is being torn down. A process
   started during the walk, reparented after an intermediate wrapper exits, or started with a detached
   flag sits outside the walk. Clearing `PI_ASYNC_SHELL_EXEC` is not even needed to escape because
   Windows has no environment-tag lookup.
2. Killing the supervisor itself (`TerminateProcess` or `taskkill /F` without `/T`) leaves its
   command tree running, because the process that was supposed to run `taskkill` is already dead.
   The same happens for `pty` sessions whose supervisor crashes.
3. Verification is only as good as the last CIM snapshot. A failed PowerShell query forces
   `verifiedGone` to `false`, a fresh CIM round trip costs tens of milliseconds on a warm helper,
   and detached descendants never appear in the descendant closure at all.
4. Crashed native children can sit in Windows Error Reporting instead of exiting, holding consoles and
   pipes open after the command is gone.

## Proposal

Contain every Windows `pipe` and `pty` execution in its own kernel Job Object and report containment
truthfully for the mode that actually ran.

### Job object policy

- Each execution gets one session-local named job `Local\pi-async-shell-<32 lowercase hex>` (128 bits
  from a CSPRNG). `Local` is used rather than `Global` because non-elevated users need no global
  namespace privilege.
- The job is created with a protected security descriptor `D:P(A;;GA;;;<UserSid>)`: Generic All for the
  creating user's SID and no inherited ACEs. Registry processes of the same user open the job by name
  for query and termination, including after adopting a workspace execution in a new Pi process.
- Limits are `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION`.
  `JOB_OBJECT_LIMIT_BREAKAWAY_OK` and `JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK` stay clear, so a child
  calling `CreateProcessW` with `CREATE_BREAKAWAY_FROM_JOB` fails with `ERROR_ACCESS_DENIED`.
  Processes cannot be removed from a Windows job once assigned, so membership outlives reparenting,
  environment clearing, and group or session changes.
- No CPU, memory, or active-process quotas are imposed: builds and test runners are allowed to use the
  machine. Only lifetime, breakaway, and unhandled-exception behavior are constrained.

### Broker process and build

Node.js 22.24 has no Win32 Job Object binding and `node:ffi` is not present on the supported floor, so
Win32 calls run in a small C# broker process. The C# 5 source ships as data in
`src/core/platform/win32-job-source.mjs` inside `src/`, so `pnpm pack` ships it and the
plain-JavaScript supervisor packaging test copies it with the rest of `.mjs`.

On first use per source SHA-256 prefix, `ensureJobBrokerBinary` finds inbox `csc.exe` under
`%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319` (then `Framework`) and compiles with
`/langversion:5` to a temporary file in `%LOCALAPPDATA%\pi-async-shell\job-broker` (temp directory
fallback when `LOCALAPPDATA` is unset), then renames it to
`job-broker-<sha256-prefix>.exe`. Rename retries handle concurrent builders and Windows file locks.
No install script runs, nothing is downloaded, and no native npm dependency is added.

Each supervisor starts one dedicated broker child over anonymous stdio pipes (`stdio: ["pipe", "pipe", "inherit"]`) and never opens a listening socket. Protocol lines are compact JSON prefixed with
`PASJOB1:`, written under a single writer lock and read from a UTF-8 stream. Operations are `create`,
`assign`, `launch`, `terminate`, `query`, `close`, and `ping`. The C# broker rejects any job name
that does not match `Local\pi-async-shell-[0-9a-f]{32}`, so even a malformed request cannot touch a
foreign job object.

Lifetime is coupled in both directions:

- The broker holds the job handles. If the broker crashes or is killed, Windows closes its handles and
  `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` terminates every process in those jobs.
- The broker reads requests from its stdin pipe. If the supervisor exits or is killed for any reason,
  the pipe closes, the broker's read loop ends, and its `finally` block closes every job handle before
  exiting. Commands and their descendants never inherit the broker's stdin handle.

### Assignment per binding

- `pipe`: `pipe-supervisor.mjs` sends `launch` with the shell path, a libuv-compatible quoted command
  line (`buildWindowsCommandLine`), and the working directory. The broker calls `CreateProcessW` with
  `CREATE_SUSPENDED` and a `STARTUPINFOEXW` handle list containing only NUL stdin and the two output
  pipe write ends. It assigns the suspended process to the job, verifies `IsProcessInJob`, and only then
  calls `ResumeThread`. No instruction of the command runs before containment applies. Output bytes are
  pumped back to the supervisor as base64 events (`type: "out"`) so `stdout.log`, `stderr.log`, and
  `combined.log` keep their exact separation and arrival order. The `exit` event is emitted only after
  the child handle signals and both output pumps reach EOF, matching Node's `close` ordering.
- `pty`: `pty-supervisor.mjs` creates and warms the broker and `create`s the job before calling
  `pty.spawn`, then immediately issues `assign` for `child.pid` over the connected pipe before any
  other await, verifying `IsProcessInJob`. `supervisor-ready.json` is written only after assignment
  (or an explicit recorded fallback) completes. `node-pty` does not expose a suspended-create flag to
  JavaScript, so `pty` retains a sub-millisecond-to-millisecond post-`CreateProcess` window for the
  root shell; pre-creating and warming the job removes broker startup from that window.

When job setup or launch fails for any reason (no `csc.exe`, compiler error, job creation or assignment
failure, broker timeout or exit before spawn), the supervisor disposes the broker and falls back to
spawning the shell directly, which preserves Phase 1 availability and exact Node spawn error reporting.

### Records, cancellation, and verification

Each supervisor publishes `containment.json` beside `pid.json` (never writing `pid.json`, which the
parent process also writes):

- `{ "version": 1, "mode": "job", "jobName", "pid", "binding" }` when the job owns the command; or
- `{ "version": 1, "mode": "taskkill", "reason" }` when it fell back.

`capabilitiesFor("win32").jobObjects` is `true` while `signals` and `procfs` remain `false`. A
tri-state reader (`readContainmentJobName` returning the job name, `null` for recorded fallback, or
`undefined` when not yet published) lets `ShellRegistry` cache the decision in `Execution.jobName`
without caching a pre-publication miss. `containmentJobName` returns `null` on non-Windows platforms.

When `jobName` is valid and a job control client is available, `createWin32Containment` handles
`fence` and `verifyGone` through one lazy per-process warm `JobBrokerClient` (`createJobControl`,
unref'd when idle, killed on process exit, rebuilt after failure with a 1000 ms cooldown):

- `fence` calls `TerminateJobObject` (idempotent, returning success for an already deleted job) and
  polls `QueryInformationJobObject` until `ActiveProcesses` is 0 or the job object no longer exists.
- `verifyGone` queries `ActiveProcesses` and `JobObjectBasicProcessIdList`. Zero active processes or a
  non-existent job proves every process that was assigned to the job is dead, so it returns
  `gone: true`, `jobVerified: true`, and `WINDOWS_JOB_CONTAINMENT_NOTE`. Non-zero counts return the
  exact surviving PIDs in `remaining`.
- Job results carry `jobVerified: true`, so `guardUnrootedContainment` does not force rootless job
  cancellations back to `gone: false`: kernel membership, not PID identity roots, is the proof. When
  `jobControl` reports transport failure or returns `ok: false`, both `fence` and `verifyGone` fall
  back to the existing asynchronous CIM and `taskkill` path for the remaining budget, with
  `WINDOWS_CONTAINMENT_NOTE`.

Setting `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT=1` (or `true`, `yes`, `on`) disables Job Object use in both
supervisors and the registry containment client for troubleshooting. On the fallback path
`shell_cancel` prints `WINDOWS_CONTAINMENT_NOTE` stating that containment verifies observed processes
and detached descendants may survive.

## Alternatives

| Alternative | What it costs | Why it is not proposed |
|---|---|---|
| Ship a native N-API `.node` addon with prebuilds for Node 22/26 on x64 and arm64 | Prebuild CI matrix, binary signing and provenance, optional native download or packaging rules, `allowBuilds` policy changes, and fallback behavior for a missing prebuild | The broker gives the same Win32 syscalls with inbox `csc.exe`, one source file, and zero downloaded binaries or new dependencies |
| Use `node:ffi` in-process on Node 26 and another path on Node 22 | Two Win32 implementations with diverging behavior, experimental API surface, and a second mechanism to test and document | One broker protocol serves every supported Node version and architecture with identical semantics |
| PowerShell `Add-Type` in the existing CIM helper for every job operation | `Add-Type` compilation per helper process, ~300 ms cold PowerShell spawns when not warm, and named-pipe protocol coupling to the CIM helper's backoff policy | Dedicated broker starts in ~43 ms once compiled and answers `query`/`terminate` in well under a millisecond |
| Put the supervisor itself inside the job it manages and call `TerminateJobObject` on cancel | `TerminateJobObject` also terminates the supervisor before it can close logs and seal `exit.json`, turning clean cancels into unsealed exits | Keep the supervisor and broker outside the job and put only the command tree inside |

## Cost

- Each supervisor runs one extra small process (the C# broker) and, for `pipe`, pumps child output through
  base64 JSON frames instead of direct pipe handles. Broker startup adds roughly 45–60 ms to command
  spawn inside the supervisor; registry admission does not block on it. Output throughput is still
  pipe-backed and verified by the log-cap and multi-megabyte tests.
- The first execution after installing or upgrading the package compiles the broker once (measured at
  about 175 ms on a developer Windows machine); later executions reuse the content-addressed cache.
- The broker source must stay C# 5 because inbox .NET Framework `csc.exe` predates Roslyn. The test
  suite pins this with a source guard and real compilation tests.
- Kernel job accounting proves only what was assigned. On `pty` a root-spawned child created before
  `assign` could sit outside the job, and on any execution that fell back to `taskkill` mode the Phase
  1 limits apply. `containment.json` and `note` keep that distinction visible rather than claiming
  kernel containment for a fallback execution.
- Job Objects are not a sandbox: they constrain process lifetime, not file, network, or token access.

## Open questions

None open for this decision. PowerShell and `cmd.exe` remain limited non-Git-Bash fallback dialects, and
Phase 2 PowerShell dialect work tracked by RFC 0004 is separate from containment.

## Evidence

On a local Windows 11 machine (non-elevated user, Node 26.15.1), a prototype and the production broker
verified: cold C# compilation in ~175 ms; broker startup in ~43 ms; suspended launch completing in ~61 ms;
`TerminateJobObject` and `query` round trips below 1 ms; a mean warm job `query` of 0.09 ms versus a mean
fresh CIM identity query of 26.34 ms on the same machine. Live tests prove all three escape classes
(Node detached with empty environment, PowerShell `Start-Process`, and a child of an exited intermediate)
are kernel job members and die on cancel, that a 12-process immediate burst is fully contained with zero
pre-assignment escapes, that hard-killing either the supervisor (without `/T`) or the broker reaps the
whole job, that an adopting process terminates a job across process boundaries, and that
`CREATE_BREAKAWAY_FROM_JOB` fails with error 5.

Evidence: `windows-job-live.test.ts` — "Windows Job Objects catch detached, reparented and env-cleared escapees and kill them atomically", "Windows pipe suspended creation assigns before the first instruction so an immediate fork burst cannot escape", "hard-killing a Windows pipe supervisor without /T kills its whole job via KILL_ON_JOB_CLOSE", "hard-killing the job broker itself triggers KILL_ON_JOB_CLOSE and seals a clean supervisor exit", "Windows PTY jobs contain detached escapees and verify cancellation through kernel accounting", "workspace Job Object containment survives hard owner exit and is enforced by an adopting process", "the Windows Job Object kernel rejects CREATE_BREAKAWAY_FROM_JOB from inside the command tree".
Evidence: `windows-smoke.test.ts` — "shell_cancel tool output text states the Windows Job Object containment guarantee", "shell_cancel tool output text states the Windows weak containment note when Job Objects are disabled".
