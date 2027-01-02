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

# 04. Runtime Architecture

> This file was named `03-carrier-and-runtime-architecture.md`. It is now `04-runtime-architecture.md`. `carrier` is no longer a concept in this design (see `00-terminology.md` §10). `05-durability-and-containment.md` §8 records the rename, so old links are accounted for.

## 1. Overview

Two bindings, two spawn recipes, one registry. A binding plus a scope is what the word `carrier` used to mean. Keeping the two apart is what allows `workspace` + `pipe` and `workspace` + `pty` to exist at all.

Every execution's output is file-backed from the moment it starts. A `pipe` execution runs under a detached pipe supervisor that owns the child's stdout and stderr pipes. A `pty` execution runs under a detached `node-pty` supervisor that owns the terminal and bounded recording. Pi stays outside the data path for both bindings. The only scope-dependent part is the supervisor's stdin owner watch. Promotion releases that watch.

The registry, the spawn recipes, containment, cancellation and log management form the Kernel. The Kernel continues to own supervisors, durable logs, execution records, platform selection and process containment, and it knows nothing about Pi's messaging. `src/application/shell-service.ts` sits between that Kernel and `src/extension.ts`. `ShellService` implements start, wait, read, send, cancel, promote and status against two structural ports: `ShellObservationPort` for read and status, and `ShellControlPort` for start, wait, send, cancel and promote. `ShellKernel` combines both, and `ShellRegistry` satisfies it. Read-only paths hold only `ShellObservationPort`, so mutation methods stay outside their compile-time type boundary; the workspace lock remains the runtime guard for non-owner processes. `ShellStartInput` adds the inline observation window to the existing start parameters; the other inputs keep their existing core types. `ShellStartApplicationResult`, `ShellAwaitApplicationResult` and the existing core result types define outputs. `ShellCallContext` carries only the caller's `AbortSignal`. These Application use cases need no Pi session.

`src/application/result-views.ts` projects the internal execution record into the compact start/wait views; the Pi Adapter owns tool schemas, structured envelopes, result formatting, host notification transport, TUI and lifecycle hooks. `src/core/log-cursor.ts` issues and verifies opaque per-consumer log positions bound to the execution, stream and file generation. Both byte streams and `ptyView` use the token: it carries a prefix fingerprint and checksum, rejects another consumer, execution or stream, and fails closed on truncation, an in-place roll or rewrite, or replacement. `CompletionCoordinator` implements `ShellCompletionPort` and owns wait claims, result consumption, the pending outbox and Unreported, Held, Pending, Consumed and Delivered states. All state changes pass through the pure `reduceCompletion(state, event)` reducer, which returns host effects separately; waiters use the `withClaim(ids, fn)` lexical lease so release always runs. It coalesces each host batch, restores a failed send and carries delivery state through reload and workspace recovery. A settle still produces an event, and the Adapter decides whether to transport it as a follow-up message or not at all. A delivery ID combines the stable execution ID and end timestamp; host acceptance and local state are not one transaction, so crash recovery does not claim strict exactly-once delivery. The single-shot lifecycle wait remains host observation and calls the Kernel with `{ consumeSettles: false }`; it is not the tool-facing `shell_await` use case. This separation buys testability, not host portability. `pi-coding-agent` is the only target. `pnpm check:layers` allows only Node builtins and imports inside the layer (Application may also import Kernel) from `src/core/` and `src/application/`; any Pi host, Adapter, other package or Kernel-to-Application import fails. `05-durability-and-containment.md` explains what was read from elsewhere and what was left there.

Platform support is a capability layer, not one OS check. `src/core/platform/capabilities.ts` reports `procfs`, `signals`, `pty` and the other values the runtime branches on. `src/core/platform/linux.ts` implements identity and containment through procfs. `src/core/platform/darwin.ts` implements the same contract through `sysctl -n kern.boottime`, one `ps -axo pid=,ppid=,pgid=,lstart=` snapshot, and `ps -E` for environment tags. `src/core/platform/identity.ts` and `src/core/platform/containment.ts` are portable facades over the selected implementation. `src/core/platform/win32.ts` implements identity through a cached CIM process table and containment through Windows Job Objects (`jobObjects: true` in `capabilitiesFor("win32")`, with `capabilitiesFor("win32").supported` true and PowerShell 7 command execution) or, when job setup or assignment is unavailable or disabled, the CIM ppid closure plus `taskkill /T /F`. Win32 job calls run in a small broker compiled on demand by inbox `csc.exe` from `win32-job-source.mjs` and spoken to over private stdio pipes by `win32-job-broker.mjs`, which never imports TypeScript. Linux, macOS and Windows use `node-pty` for `pty`; the optional native backend is loaded only for that binding.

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

## 2. Spawn Recipes

### 2.1 `pipe`

Every pipe execution, at either scope, is one invocation of `src/core/supervisor/pipe-supervisor.mjs`. The shared supervisor launcher passes the execution directory, resolved shell, dialect-specific argument array, owner-watch flag, and log cap:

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

The spawning side writes `pid.json` on a best-effort basis after spawning the supervisor. It starts one `processIdentityAsync` lookup through the shared platform module and uses that single result both for the atomic `pid.json` write (recording pid, start time, boot id and the PTY input endpoint when there is one, while preserving other fields already in `pid.json`) and for the registry's in-memory supervisor identity. On Windows the default lookup runs asynchronously through a per-process warm PowerShell CIM helper (with `execFileCimAsync` for custom async runners and `execFile` fallback) rather than `execFileSync`. Exit and error listeners on the supervisor `ChildProcess` are attached before awaiting the lookup, so a supervisor that exits during the query is still observed. The supervisor does not wait for `pid.json` before starting the command, and if the lookup fails the failure is recorded in `identity-error.json` and a later `watchExitRecord` poll can heal `pid.json`.

The supervisor and everything it imports is plain JavaScript. It is started with a bare `node` from wherever the package was installed, which is always under `node_modules`, and Node refuses to strip types there (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`); a static import of a `.ts` module fails at link time, before any code runs. So the supervisor's import graph holds only `node:` modules and `.mjs` files: the records it writes come from `supervisor-io.mjs`, and the owner protocol and signals from `supervisor-control.mjs`.

It starts the resolved shell directly and owns the child's stdout and stderr pipes:

```js
const child = spawn(shell, JSON.parse(argsArgument), {
  cwd: process.cwd(), env: process.env, stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.on("data", (chunk) => append(chunk, stdout));
child.stderr.on("data", (chunk) => append(chunk, stderr));
```

`append` writes to `stdout.log` or `stderr.log` and to `combined.log` in arrival order, up to the cap. Past the cap it keeps consuming the pipes and discards the surplus. It writes `log-cap.json` once. When the child closes, the supervisor seals `exit.json` (`exitCode`, `signal`, `endedAt`) and exits.

On Windows with Job Objects enabled (`PI_ASYNC_SHELL_DISABLE_JOB_OBJECT` unset), the pipe supervisor starts one broker from `win32-job-broker.mjs` and sends `launch` with `buildWindowsCommandLine(shell, shellArgs, verbatim)` and `cwd`. The broker creates the shell suspended (`CREATE_SUSPENDED`), assigns it to the job, verifies `IsProcessInJob`, and calls `ResumeThread` before any instruction of the command runs, with only NUL stdin and the stdout and stderr pipe write ends inherited (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`). Output arrives as `out` events and completion as an `exit` event after pipe EOF. If broker startup, job creation, or launch fails, the supervisor falls back to the direct spawn above and records `mode: "taskkill"` with the reason.

The supervisor's stdin is the only scope-dependent control channel. A `session` execution receives a pipe from Pi. The line `release` means ownership moved to the workspace, so the supervisor stops watching and keeps running. EOF means the owning Pi process died. On POSIX the supervisor signals its process group, then escalates after one second. On Windows with an active job it sends `terminate` (`TerminateJobObject`) to its broker with a timed `killWindowsTree` fallback; on job fallback it invokes `taskkill /T /F` for the command tree. When the supervisor itself is killed before running any cleanup, broker stdin reaches EOF, the broker closes its job handles, and `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` terminates the job in the kernel.

### 2.2 `pty`

One detached `src/core/supervisor/pty-supervisor.mjs` serves both scopes on Linux, macOS, and Windows. The supervisor loads the optional `node-pty` module itself, so a missing or incompatible native backend fails that one `pty` request through the startup handshake and never pulls native code into Pi; `pipe` remains available. `spawnPty` records geometry in `pty-size` and passes the same shell arguments and stdin owner-watch flag as the pipe path.

```js
const child = pty.spawn(shell, JSON.parse(argsArgument), {
  cwd: process.cwd(), env: process.env, name: "xterm-256color",
  cols: Number(cols), rows: Number(rows),
});
child.onData((data) => recording.append(data));
```

The supervisor sends every `onData` chunk through the bounded writer for `combined.log`, and seals `exit.json` from the PTY exit event. It owns the PTY master directly; no POSIX shell wrapper, generated launcher, `script(1)`, `mkfifo(1)`, or `stty(1)` remains.

Input uses a `net` server in the supervisor. POSIX uses `stdin.sock`, with a short temporary-directory fallback when the workspace path exceeds the Unix socket limit. Windows uses an execution-scoped `\\.\pipe\pi-async-shell-...` name. `shell_send` connects with a write timeout and waits for an acknowledgement, replacing the old FIFO and nonblocking-open loop. The endpoint is published in `pid.json`, so an adopting process connects to the name the supervisor listened on instead of re-deriving one from the directory. Geometry is a `node-pty` constructor argument, and the `pty-size` record keeps replay at the child's dimensions.

On Windows, `pty-supervisor.mjs` creates and warms its job before `pty.spawn` and sends `assign` for `child.pid` immediately on return, verifying `IsProcessInJob` before publishing `containment.json` (`mode: "job"` or `mode: "taskkill"`) and `supervisor-ready.json`. Because `node-pty` creates the ConPTY child without a suspended flag, `pty` root assignment follows `CreateProcess` over the already-connected broker pipe.

A PTY merges stdout and stderr into one terminal recording. The log manager maps `stdout`, `stderr`, and `ptyView` requests to `combined.log` instead of creating stream symlinks. `ptyView` replays that recording into the rendered screen. ConPTY synthesizes and rewrites control sequences, so Windows replay fidelity is verified on a real Windows runner against ConPTY recordings, the captured fixture `tests/fixtures/conpty-redraw.ansi`, and the Windows PTY suite in CI.

### 2.3 Promotion

`shell_promote({ to: "workspace" })` changes ownership without touching the process:

1. The registry writes `release\n` into the supervisor's stdin owner watch and closes it. The command receives no signal.
2. It creates `workspace/<id>` pointing at the execution directory under `sessions/`: a directory symlink on POSIX or a junction on Windows. The adoption scan sees the record without moving a directory the child still writes into.
3. When the caller supplies `adopterNotification`, the registry sets `notifyOnCompletion` from it. The registry also sets `scope: "workspace"` and `durable: true` in `meta.json`.

Nothing is respawned. No log file changes. No byte is lost. Both bindings promote because their stdio belongs to a detached supervisor rather than to Pi.

---

## 3. Cancellation Ladder

```
graceful:  pty -> write ^C into the PTY input IPC endpoint (SIGTERM if it has no reader)
           pipe -> SIGTERM to -pgid
           wait graceMs (default 3s; 1.5s on shutdown, 1s on an abandoned reload handoff)

force:     set = tagged(PI_ASYNC_SHELL_EXEC = id)
                 ∪ liveDescendants(known (pid, start) identities)
                 ∪ liveMembers(owned process groups, since leader start)
                 ∪ liveDescendants(tagged identities)
           re-read start for each pid, then SIGKILL
           repeat scan-and-kill until empty or deadline (5s)

verify:    empty set
           failure -> status failed + descendant-leak diagnostic
```

Signalling a group is a delivery mechanism, not a containment guarantee. `setsid(2)` puts a child in a new session and a new group. After that, `-pgid` reaches nothing. `nohup … &` is an ordinary thing for an agent to type. On POSIX the group is the cheap graceful path, and the tag closes the other observation gaps. Windows has no POSIX process groups or environment-tag channel: on a job-backed execution the force fence calls `TerminateJobObject` once (idempotently) and polls `QueryInformationJobObject` accounting until `ActiveProcesses` is zero or the job object is gone, then reports `WINDOWS_JOB_CONTAINMENT_NOTE`. Kernel job membership holds even for detached, reparented or environment-cleared processes, and breakaway is denied. `jobVerified` tells `guardUnrootedContainment` that kernel membership proves emptiness without PID identity roots. On fallback (`jobName` absent, disabled through `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT`, or broker failure) the fence runs the CIM descendant closure with `taskkill /PID <pid> /T /F` and reports `WINDOWS_CONTAINMENT_NOTE`, under which detached descendants may survive.

On POSIX the three views cover three different escapes. The tag survives a reparented child but not `env -i`. The ppid tree survives `env -i` but not reparenting. The owned process group survives both, and only `setsid(2)` defeats it. The `since` bound is the leader's start time. A reused group id therefore cannot match a stranger that predates the execution. `05-durability-and-containment.md` §5 gives the provenance and the required test.

Four more rules are essential:

- The runtime captures the group id and the `(pid, start)` identity at spawn. It reconstructs neither from metadata for a live process. `start` is re-read immediately before each signal, so a reused pid is never killed.
- `signalGroup` refuses a pgid of 0 or 1, Pi's own pid, and Pi's own process group. A mistaken group id cannot signal the agent.
- Aborting a `shell_await` (Escape, or a codemode script abandoning the promise) detaches the waiter only. This ladder stays untouched. Cancelling a consumer is not cancelling a producer.
- Timeout and cancellation wait for *finalized cleanup*, not for a status label. `enforceTimeout` marks the handle `timed-out`, runs the ladder, verifies absence, and only then seals the record. `shell_cancel` waits for the same finalization. For an owned execution (one with a local `ChildProcess` handle), `watchExitRecord` never probes process liveness for `exit.json`: the `ChildProcess` `exit` event (or an already-set exit code) seals a present `exit.json` once the supervisor process has actually exited, which on Windows happens after the supervisor writes `exit.json` and calls `process.exit(0)`. For an adopted execution with no local child handle, the exit watcher still checks `identityAlive` and refuses to finalize while the captured supervisor identity is alive, so a still-running tree never looks settled.

---

## 4. Durable Output and Backpressure

Layout under `.pi/async-shell/{sessions/<sessionId>-<pid>|workspace}/<id>/`:

| File | Written by | Meaning |
|---|---|---|
| `meta.json` | registry, atomic rename | handle, scope, binding, status, identity, byte counts |
| `stdout.log` | supervisor (pipe); mapped to `combined.log` (pty) | stdout bytes |
| `stderr.log` | supervisor (pipe) or empty for pty | stderr bytes |
| `combined.log` | supervisor (pipe) or the bounded recording writer (pty) | arrival-ordered stream / terminal recording |
| `ptyView` stream | mapped to `combined.log` (pty only), without a second file | recording replayed as a screen |
| `pty-size` | spawn path (pty only) | rows and columns given to the PTY |
| `pid.json` | spawn path | pid, optional pgid, start time, and the input endpoint; written on a best-effort basis from one asynchronous identity lookup after spawning the supervisor, without blocking the supervisor |
| `containment.json` | supervisor on Windows | `mode: "job"` with job name and command pid, or `mode: "taskkill"` with the fallback reason |
| `exit.json` | either supervisor | exit code, signal, end time |
| `completion.json` | registry | the durable completion record |
| `log-cap.json` | supervisor or recording writer | the cap was reached |
| `stdin.sock` (POSIX, removed at exit) or a Windows named pipe | PTY supervisor | terminal input; its address is published in `pid.json` |
| `supervisor-ready.json` | PTY supervisor | the PTY exists and accepts input; written once at startup |
| `identity-error.json` | spawn path, only on failure | why `pid.json` could not be written; the execution continues without it |
| `supervisor.log` | spawn path, appended by the supervisor's own stderr | why a supervisor stopped before it could seal an outcome |
| `.surfaced` | registry (workspace only) | this completion was delivered once |

The cap is a *logging* policy, so it must not become a *process* policy. When `PI_ASYNC_SHELL_MAX_LOG_BYTES` (default 100 MiB) is reached:

1. The supervisor stops appending beyond the cap.
2. It **keeps draining the pipes**, discarding the surplus.
3. The supervisor writes `log-cap.json` and sets `bytes.capReached` in metadata.
4. The process is untouched.

Step 2 is the step that is easy to get wrong. Linux pipes hold 64 KiB by default. A cap implemented as "stop reading" turns a full pipe into a blocked child. It also turns a logging decision into a hang. This is the single largest behavioural difference from `pi-background-tasks`, whose 20 MiB cap kills the task (`registry.ts:72`, `background-task-runtime.md`).

The cap covers every execution, on both bindings. A `pipe` execution is capped by its supervisor, which owns the pipes at both scopes. A `pty` recording is capped by the bounded writer inside `pty-supervisor.mjs`: it consumes every `node-pty` chunk, appends at most the cap, drops the rest and writes `log-cap.json` ([ADR 0007](../adr/0007-bound-the-pty-recording-without-touching-the-process.md)). The retained bytes are the beginning of the recording, because a prefix keeps every cached byte offset in the line index and a rotating file would not. util-linux's own `--output-limit` was measured and rejected: it ends the session, which would turn a full log into a failed command.

Line and byte indexing uses sparse checkpoints every 256 lines. `mode: "offset"` can therefore `pread` instead of scanning. A read checks `signal.aborted` *before* it opens the file. Passing a pre-aborted signal to `createReadStream` raises an unhandled `error` event. That is the bug that `~/.pi/agent/extensions/read-abort-guard.ts` exists to patch.

---

## 5. Readiness and Wait Conditions

`shell_start` accepts an optional `ready: {pattern, stream?}` contract. The registry initializes its pattern offset at spawn, checks it on every log poll (250 ms owned, 500 ms adopted) and scans from byte 0, so a readiness line emitted before the first await is not missed. The first match sets `readyAt`, persists it and fires `onReady` without blocking start. A command can instead create `$PI_ASYNC_SHELL_EXEC_DIR/ready`; the marker is out of band and sets the same milestone. A process that exits before either source keeps `readyAt` unset.

`shell_await` uses one `until` family for the three distinct conditions:

| Condition | Mechanism | Analogue |
|---|---|---|
| `until: {kind: "ready"}` | Declared start pattern or `$PI_ASYNC_SHELL_EXEC_DIR/ready` sets `readyAt` | `sd_notify(READY=1)` / `Type=notify` |
| `until: {kind: "output", pattern, stream, from}` | Regex over the declared stream (default `combined`) from a Cursor (byte streams or `ptyView`) or byte 0 | `expect` |
| `until: {kind: "exit"}` | The execution reaches a terminal state | `wait(2)` |

The result reports which `condition` was awaited; a ready match is still `settled: false` with a running handle, while an exit stays terminal. An output wait is incremental. It resolves `from` to a Cursor byte offset, or starts at byte 0 when `from` is omitted, reads new bytes, splits lines, and keeps the last partial line for the next chunk. A `ptyView` Cursor verifies the recording generation before matching. A match reports the line and its byte offset. A partial final line is still output, so a non-newline prompt can satisfy the pattern while the process keeps running. If the execution settles without a match, the wait ends with no `matched` value.

A `pipe` keeps separate `stdout.log` and `stderr.log`, so `stream: "stderr"` cannot be satisfied by a `stdout` line. A `pty` merges both streams into one recording. Its `stdout` name maps to that recording, so both names observe the same bytes without a symlink. For a `pty`, `stream: "ptyView"` in an output wait reads the same recording file as `combined`. `shell_read` applies the screen model, not a wait, and returns a generation-checked `nextCursor` for a `ptyView` viewport.

---

## 6. Reload Handoff and Re-Adoption

### 6.1 Same process, `/reload`

`session_shutdown(reason: "reload")` transfers live handles to a process-global slot, `Symbol.for("pi-async-shell.reload-hub.v1")`, keyed by `(pid, sessionId, realpath(cwd))` with a 30s claim deadline. Child processes, streams, waiters and cumulative byte counts move. Nothing restarts, and no byte is lost. A fresh activation that never claims the slot lets it expire. The handles then follow the normal cancellation ladder rather than staying unowned.

### 6.2 Cross process, `scope: "workspace"`

On `session_shutdown(reason: quit|new|resume|fork)` the runtime leaves workspace handles running and releases its watchers. On the next `session_start` in the same workspace, the runtime acquires the writer lock and scans the workspace records, including promoted session records. It classifies each record:

| Observation | Result |
|---|---|
| `exit.json` present | finalise to `completed`/`failed` with the recorded code and signal |
| No `exit.json`, identity alive or the log still advancing | restore as `running`, resume tailing |
| No `exit.json`, liveness unprovable | `lost` |
| More than five adoption attempts | `lost` with a restart-limit diagnostic |

Liveness identity is `(boot_id, pid, starttime)`. A bare pid is insufficient. After a reboot the kernel reuses the number space. Adopting a stranger's process to report its exit code is worse than reporting `lost`. On Linux `starttime` comes from `/proc/<pid>/stat` field 22, and the boot id comes from `/proc/sys/kernel/random/boot_id`. On macOS the boot id comes from `sysctl -n kern.boottime`, and `starttime` is the `lstart` value in the `ps` snapshot. Linux start times are clock ticks; macOS start times are seconds, so macOS identity has a one-second precision limit. Both are stable for the lifetime of the process.

For any `workspace` execution, the child holding the log fd corroborates liveness as well. If the file's size or mtime advances over a 120 ms sample, the writer is alive, even when `/proc` is unreadable. A `pty` execution that is merely idle — waiting at a prompt — is alive by identity and quiet in the log. The runtime therefore checks identity first.

A completion that settled while no Pi process was watching, and whose notification is enabled, is surfaced once at `session_start` as an `<async-shell-workspace>` message. The writer records `.surfaced` in the execution directory, so a later session does not repeat it. Only the lock owner surfaces records. A read-only observer never writes the marker.

The writer lock is `.pi/async-shell/workspace/.lock`, created with `O_EXCL` and a holder identity. A lock whose holder is no longer alive is stale and is replaced. Creation and stale replacement of `.lock` are serialized by a file-ticket gate in `.lock-gate` (Bakery ordering by ticket number and unique token; dead tickets are removed by exact filename and unreadable tickets fail closed). Inside the gate a stale lock is unlinked only when its raw bytes still equal the bytes whose holder was just proven dead, and a new lock is created with exclusive `wx` write. Release unlinks `.lock` only on matching pid and `ownerToken`. A process that cannot take the lock opens the registry read-only. It may read status and logs, while `shell_promote`, `shell_send` and `shell_cancel` refuse rather than race the owner. On Windows, holder liveness `unknown` also opens the registry read-only without touching `.lock`.

---

## 7. Storage and Garbage Collection

`ensureRegistryDirs` creates `.pi/async-shell/`, `sessions/`, `workspace/` and `requests/`, and writes a `.gitignore` containing `*` with the no-replace flag. The no-replace flag leaves an existing `.gitignore` unchanged.

`registryPaths` chooses the root and never writes. It returns the fallback root `<agent-dir>/pi-async-shell/<sanitized cwd>-<sha256 prefix>/`, where `<agent-dir>` is the agent directory (`agentDir`, else `PI_CODING_AGENT_DIR` with `~` expanded, else `~/.pi/agent`), when its initialized `requests` directory (the last one `ensureRegistryDirs` creates) already exists, and `<cwd>/.pi/async-shell` otherwise. `initializeRegistry` runs `ensureRegistryDirs` on the preferred paths and, when that fails with `EPERM`, `EACCES` or `EROFS`, on the fallback paths, then reports the move through `onDiagnostic`; other failures raise. Every path in this section is read relative to the chosen root. Because that `requests` directory is the marker, the same working directory maps to one root for every process before and after the working directory becomes writable, so the writer lock and the read-only observers behave there as in the workspace ([ADR 0024](../adr/0024-move-the-registry-root-under-the-agent-directory.md)).

GC runs when the registry is constructed and then hourly. It removes only sealed, terminal records:

| Rule | Default | Knob |
|---|---|---|
| Terminal record age | 24 hours | `PI_ASYNC_SHELL_GC_RETENTION_MS` |
| Terminal record count | 100 | `PI_ASYNC_SHELL_GC_MAX_RECORDS` |
| Count-eviction grace | 5 minutes of age | fixed |

Running records, nonterminal records, records protected by a loaded handle, and records in the current session directory stay untouched. A crashed owner leaves live workspace processes in place. When a record is removed, its promoted symlink is removed too. An empty session directory is pruned. Orphan request records older than the retention window and not naming a known execution are removed in the same pass.

---

## 8. Implementation Order

**Phase 1 — registry, `pipe`, `session` scope.** The phase ships the handle registry, sealed metadata, and the detached pipe supervisor. That supervisor owns file-bound logs and the drain-not-kill cap. It ships `shell_start`/`await`/`read`/`cancel`/`status`, completion coalescing, `consumedByAwait` suppression, and `/reload` handoff. It ships the containment fence that makes cancellation mean something.

**Phase 2 — `pty` (historical).** The original phase shipped a POSIX wrapper. The current implementation ships the detached `node-pty` supervisor, IPC input, `shell_send`, the ready marker and pattern waits, and `ptyView` reads.

**Phase 3 — `workspace` scope.** The phase ships workspace adoption and `shell_promote`. It ships the re-adoption scan, `lost` handling, and PID-reuse-safe identity. It ships the writer lock, GC, and the `/async-shell` list.

Each phase is independently shippable. Phase 1 already satisfies the original three requirements, without a PTY and without cross-process persistence.

**0.2.0** removed `turn` scope and its settle-time error. It removed the old `shell_start.readiness` object. It made the pipe supervisor universal, so both bindings promote losslessly. It added the Linux/procfs guards, the credential filter, the ready marker, partial-line output waits, and the GC pass. **0.4.0** later added the narrower optional `ready: {pattern, stream?}` start contract and the unified `output` wait condition; the old `marker`/`immediate` readiness object remains removed.
