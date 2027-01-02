# 0025. Contain Windows executions in kernel Job Objects through an inbox-compiled broker

- **Status:** Accepted
- **Applies to:** all versions
- **Supersedes:** the Windows containment limit of [RFC 0004](../rfcs/0004-windows-platform-support.md) (decision 3 and the `jobObjects` phase 1 row)
- **Design:** `docs/design/04-runtime-architecture.md` §3, `docs/design/05-durability-and-containment.md` §5

## Context

Phase 1 contained Windows executions with a CIM parent-process closure and `taskkill /PID <pid> /T /F`.
That closure misses detached processes, processes reparented after an intermediate wrapper exits, and
anything spawned while `taskkill` walks the tree. It also dies with the supervisor: hard-killing a
supervisor leaves its command running. Verification needs a fresh PowerShell CIM snapshot, fails closed
when CIM fails even after `taskkill` succeeded, and costs tens of milliseconds per fresh query through
the warm helper. `node` on the declared engine floor (`22.24.0`) exposes no Win32 Job Object API and no
built-in FFI module.

RFC 0004 anticipated Job Objects as phase 2 and assumed native prebuilds would share `node-pty`'s build
and signing story. Re-reading that assumption with Windows 8+ nested jobs, per-user DACLs and the inbox
.NET Framework compiler available on every supported Windows installation changes the packaging answer:
we do not need a native Node addon at all.

## Options

| Option | What it costs | Why it was not taken |
|---|---|---|
| Prebuilt N-API addon (`.node`) loaded from the Pi or supervisor process | Per-Node-ABI and per-architecture prebuild matrix, code-signing and supply-chain review, a download or optional-native packaging story, install policy changes, and a degraded mode when prebuilds are missing | The same kernel calls run outside the Node process with no shipped binary, no ABI coupling and no download |
| `node:ffi` on Node 26 plus a second fallback on Node 22 | Two Win32 call paths with different failure modes and an experimental module whose API and permission flags vary by release | One broker protocol covers Node 22.24 and 26 on x64 and arm64 identically |
| Persistent `powershell.exe` broker using `Add-Type` | PowerShell startup per helper generation, slower cold compile and P/Invoke reflection invocation on each command, and heavier process footprint than a tiny compiled exe | Inbox `csc.exe` compiles once in ~175 ms into a native-started .NET exe (~43 ms startup, sub-millisecond calls) |
| C# broker exe compiled once per source hash into the per-user cache and spoken to over private stdio pipes | Inbox `csc.exe` dependency (present on supported Windows), C# 5 language level constraint, and an extra small helper process per execution | Taken |

## Decision

- **One broker source, shipped inside JavaScript.** `src/core/platform/win32-job-source.mjs` exports
  the C# 5 source string and protocol prefix `PASJOB1:`. Keeping it in an `.mjs` module under `src/core`
  means `pipe-supervisor.mjs` imports only plain JavaScript, satisfying both the `node_modules` type
  stripping rule and the installed-layout packaging test.
- **Content-addressed user cache, local compilation only.** `ensureJobBrokerBinary` resolves
  `csc.exe` from `SystemRoot` `Framework64` then `Framework` `v4.0.30319`, compiles to a unique
  temporary file with a UTF-8 BOM and `/codepage:65001`, and renames to
  `job-broker-<sha256-16>.exe` in `%LOCALAPPDATA%\pi-async-shell\job-broker` (temp fallback).
  Concurrent callers in one process share one build promise, cross-process races tolerate a peer
  producing the same content-addressed target, and transient Windows rename errors (`EPERM`,
  `EACCES`, `EBUSY`) retry with short asynchronous backoff. Temporary `.cs` files are always
  removed. `package.json` gains no dependency, install script or postinstall hook, and
  `pnpm-workspace.yaml` `allowBuilds` is unchanged.
- **Kernel-enforced lifetime, both failure directions.** Jobs are named
  `Local\pi-async-shell-<32 lowercase hex>` and carry DACL `D:P(A;;GA;;;<UserSid>)`. Limits are
  `KILL_ON_JOB_CLOSE | DIE_ON_UNHANDLED_EXCEPTION` with breakaway flags clear. Job handles are created
  non-inheritable; the broker passes an explicit `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` to
  `CreateProcessW` containing only NUL stdin and child stdout/stderr pipe write ends, so command
  processes never hold the job handle or the broker control pipe open. Because the broker owns the
  handles and reads supervisor commands on stdin, broker death closes handles in the kernel and
  supervisor death closes broker stdin (the broker's loop exits into a `finally` that closes every
  handle). Either failure kills every job member, including detached escapees.
- **Zero-race `pipe` spawn, warm pre-created `pty` assignment.** `pipe` uses `launch`, which creates
  the command `CREATE_SUSPENDED`, assigns and verifies `IsProcessInJob` before `ResumeThread`, and
  pumps stdout and stderr bytes separately as base64 frames followed by an `exit` event emitted after
  pump EOF. Command-line quoting matches MS C runtime rules in `buildWindowsCommandLine` and is tested
  against real Node spawn round trips. `pty` creates and warms its job before `pty.spawn`, issues
  `assign` immediately on return over the connected pipe, verifies `IsProcessInJob`, and publishes
  readiness only afterwards. `node-pty` 1.1.0's native `connect` does not pass `CREATE_SUSPENDED`, so
  the `pty` root has a bounded post-`CreateProcess` window that is stated in the design documents
  rather than hidden.
- **Published containment mode, tri-state caching and sidecar record.** Each Windows supervisor writes
  `containment.json` (`mode: "job"` with `jobName`, `pid`, `binding`, or `mode: "taskkill"` with
  `reason`). It never shares `pid.json` with the spawning parent. `readContainmentJobName` returns
  the job name, `null` for a recorded fallback, or `undefined` while undecided; `ShellRegistry`
  caches only non-`undefined` values in `Execution.jobName`.
- **Kernel kill and accounting first, CIM plus `taskkill` as fallback.** `createJobControl` maintains a
  lazy warm broker client in the registry process, unref'd whenever idle so it never keeps Pi or
  `node --test` alive, ref'd while starting or pending, and dropped with a 1000 ms cooldown on
  transport failure or timeout (`createJobControl` defaults to 2000 ms per call and `win32.ts` passes 1500 ms).
  `createWin32Containment` takes an optional fourth `jobControl` parameter (unit tests inject a fake
  and never spawn real helpers; production defaults to the shared control only when `exec` is the
  default runner on `win32` and `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT` is not set). With a valid
  `jobName`, `fence` calls `TerminateJobObject` and polls accounting; `verifyGone` reports `gone`
  from `ActiveProcesses === 0` or `exists === false` with `jobVerified: true` and returns exact job
  PIDs in `remaining` when active count is non-zero. Any `ok: false` or transport failure falls back
  to the existing CIM and `taskkill` implementation, which keeps `WINDOWS_CONTAINMENT_NOTE`.
  `guardUnrootedContainment` accepts `jobVerified` because kernel membership is independent of root
  PID identity tracking. `containment.ts` exports `containmentJobName` and `ShellRegistry` calls it from
  `ShellRegistry` on `fence` and every `verifyGone` call.
- **Tool schemas do not change.** Seven tools, their parameter schemas and prompt descriptions stay
  byte-identical; `note` text and `capabilitiesFor("win32").jobObjects` carry the stronger guarantee.

## Consequences

- Detached `Start-Process` children, `detached` Node children with cleared environments, reparented
  orphans and 12-child immediate fork bursts stay inside the job and die on cancel, timeout or
  supervisor/broker death. Kernel `CREATE_BREAKAWAY_FROM_JOB` attempts fail with `ERROR_ACCESS_DENIED`.
- On this developer machine, warm job `query` averaged 0.09 ms against 26.34 ms for a fresh CIM identity
  lookup (~290x faster on that probe), and job verification succeeds even if PowerShell or CIM is broken.
  Workspace executions keep their job after a hard owner kill because the supervisor and its broker keep
  running, and an adopting Pi process opens the named job through its user DACL to terminate and verify it.
- The broker binary is cached outside `.pi/async-shell` in the user's profile. Same-user processes
  share that trust boundary (documented in `SECURITY.md`); named jobs cannot be squatted or hijacked
  across users because of the protected DACL and random 128-bit names, and the broker allowlists the
  exact `Local\pi-async-shell-<32 hex>` pattern.
- Fallback is honest and observable: `containment.json` records `mode: "taskkill"` and `reason`,
  `note` states the weaker guarantee, and rootless unconfirmed fallback cancellations still report
  `verifiedGone: false`. `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT=1` gives users and tests a deterministic
  switch to exercise that path.

## Evidence

Real Windows 11 runs of `windows-job-live.test.ts` verify kernel membership of every escapee before
cancel, zero survivors after cancel, supervisor hard-kill without `/T`, broker hard-kill, ConPTY `pty`
containment, cross-process adoption and cancellation, and kernel breakaway rejection with error 5.
`windows-smoke.test.ts` runs the real registered `shell_cancel` tool on both the job path (strong note)
and the disabled fallback path (Phase 1 weak note). Cross-platform unit tests run in Linux and macOS CI
with injected clients and compilers.

Evidence: `windows-job-live.test.ts` — "Windows Job Objects catch detached, reparented and env-cleared escapees and kill them atomically", "Windows pipe suspended creation assigns before the first instruction so an immediate fork burst cannot escape", "hard-killing a Windows pipe supervisor without /T kills its whole job via KILL_ON_JOB_CLOSE", "hard-killing the job broker itself triggers KILL_ON_JOB_CLOSE and seals a clean supervisor exit", "Windows PTY jobs contain detached escapees and verify cancellation through kernel accounting", "workspace Job Object containment survives hard owner exit and is enforced by an adopting process", "the Windows Job Object kernel rejects CREATE_BREAKAWAY_FROM_JOB from inside the command tree".
Evidence: `win32-job.test.ts` — "job verification uses kernel job accounting without CIM or taskkill and proves empty or deleted jobs gone", "job fence terminates the job atomically and polls kernel accounting without taskkill", "job fence falls back to legacy CIM plus taskkill when terminate fails", "JobBrokerClient times out a request, disposes its session and rejects later calls", "ensureJobBrokerBinary compiles once, deduplicates concurrent builds and cleans temporary files".
Evidence: `windows-smoke.test.ts` — "shell_cancel tool output text states the Windows Job Object containment guarantee", "shell_cancel tool output text states the Windows weak containment note when Job Objects are disabled".
