# Changelog

All notable changes to pi-async-shell are documented here. The format follows Keep a Changelog, and versions follow Semantic Versioning.

## [Unreleased]

### Added

- Windows Job Object containment by default (`capabilitiesFor("win32").jobObjects` is true): `pipe` commands are created suspended, assigned to a per-execution Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, `JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION` and breakaway rights disabled, and verified with `IsProcessInJob` before `ResumeThread`; `pty` ConPTY shells are assigned through a pre-created warm broker channel before readiness is published. Cancellation and timeout use kernel `TerminateJobObject` and verify `ActiveProcesses` and `JobObjectBasicProcessIdList` without spawning `taskkill.exe` or refreshing CIM, reporting `WINDOWS_JOB_CONTAINMENT_NOTE` in `shell_cancel`. Jobs are named `Local\\pi-async-shell-<32 hex>` with a protected DACL limited to the current user SID, and the per-supervisor C# broker holds handles and reads stdin so hard-killing either the supervisor or the broker closes job handles and reaps every process in the job. The broker is compiled on demand by Microsoft's inbox `csc.exe` from shipped C# 5 source into a per-user cache (no new npm dependency, install script, or binary download) and falls back automatically to CIM plus `taskkill /T /F` with `WINDOWS_CONTAINMENT_NOTE` if job containment is unavailable or `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT=1` is set. See [RFC 0006](docs/rfcs/0006-windows-job-object-containment.md) and [ADR 0025](docs/adr/0025-contain-windows-executions-in-job-objects.md).

### Changed

- **Breaking on Windows — PowerShell 7 is now the default command shell, and Windows PowerShell 5.x support is retired.** `resolveShell` on Windows resolves `pwsh.exe` (PowerShell 7) from `PATH`, standard MSI machine/user directories, WinGet Links and Scoop, falling back to `cmd.exe` only when PowerShell 7 is absent; Git Bash is no longer selected by default. `PI_ASYNC_SHELL` now accepts `pwsh` and Git Bash opt-in aliases `git-bash`/`bash` (resolved to non-WSL Git Bash excluding `System32`/`Sysnative`/`WindowsApps`) in addition to full paths, and `powershell.exe`/`powershell` overrides are rejected with `UnsupportedShellError` surfaced as an actionable tool error rather than silently running 5.x. All Windows CIM process queries (`win32.ts` and the persistent `win32-cim-helper.ts` helper) also use PowerShell 7 with UTF-8 protocol output instead of `powershell.exe`. See [ADR 0026](docs/adr/0026-powershell-7-first-on-windows.md).
- Microsoft Store (MSIX/`WindowsApps`) PowerShell 7 installations run from a cached, unpackaged copy of the runtime materialized atomically under `%LOCALAPPDATA%\pi-async-shell\pwsh-runtime` (one cache directory per PowerShell version). Without this, Windows places child processes of packaged MSIX processes outside caller-assigned Job Objects, letting detached children and `CREATE_BREAKAWAY_FROM_JOB` escape containment. If cache creation fails, executions fall back to CIM plus `taskkill` containment with `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT=1` and report the weak containment note truthfully.

### Fixed

- `shell_read` now keeps UTF-8 characters and the `maxBytes` budget intact when a truncation boundary falls inside a multi-byte character, reports `endLine`/`nextLine`/`startLine`/`startByte` from the lines it actually returned, and returns bounded prefix or suffix slices for lines longer than the 64 KiB read window instead of dropping them so byte and line offset paging can continue through them.
- A settled `shell_await` with `until.kind: "output"` now drains the complete log backlog instead of stopping after the first 256 KiB scan chunk and reporting success with no match when the pattern appears later.
- `shell_send` validates every key in `keys` before writing `text` or earlier keys to the PTY, so an unknown key no longer leaves partial input in the terminal.
- The PowerShell 7 bootstrap epilogue reads `$LASTEXITCODE` without tripping a user script's `Set-StrictMode -Version Latest`, which previously emitted a strict-mode variable error into stderr on successful commands.
- Rebuilt the PowerShell command engine around a verbatim UTF-8 script file plus a fixed-size `-EncodedCommand` bootstrap (`-OutputFormat Text`, `-ExecutionPolicy Bypass`, `-NoProfile`, `-NoLogo`; `-NonInteractive` on pipe only so `Read-Host` works on PTY). It eliminates CLIXML XML garbage on stderr, pre-parses scripts with `Parser::ParseInput` so syntax errors fail with exit code 1, exact file/line/column, source line and caret before any side effects (previously stderr was empty on parse errors), fixes UTF-8 mojibake on non-ASCII PowerShell output and error messages on OEM code pages such as 936, flushes formatted object tables via `$Host.SetShouldExit` instead of truncating them with `exit`, preserves native and explicit `exit N` exit codes, fails on default non-terminating cmdlet errors (previously exit 0), reports pipeline failure across stages (`exitSource: "pipefail"`, previously last-stage-only), enables `$PSNativeCommandArgumentPassing = 'Standard'`, and removes the ~12.5 KB CreateProcess command-line script limit (verified up to 500 KB scripts).
- On Windows, atomic JSON record writes (`writeJsonAtomic` and `writeJsonAtomicSync`) retry transient `EPERM`, `EACCES`, and `EBUSY` rename failures with bounded backoff and remove temporary files when a write fails, so antivirus or indexer locks no longer fail `shell_start` intermittently. A post-launch `meta.json` persist failure now reports through `onDiagnostic` and keeps the already-spawned execution tracked and cancellable instead of rejecting `shell_start` while leaving a live, unindexed supervisor running.
- `shell_read` grep now returns a match on an unterminated final line, floors fractional `context` values instead of dropping context or printing `undefined` rows, and reports `truncated: true` when `lines` omits output. The screen model and ANSI stripper consume CSI sequences with intermediate bytes (such as `ESC[2 q`) and DCS/APC/PM/SOS control strings instead of leaking their payload as text.
- `/reload` carries the workspace writer token through its handoff, so a later session shutdown or expired handoff releases the workspace lock and the next session can own the workspace; an abandoned registry also closes its exit watchers, answer timers and index cache entries.
- Replay keys are scoped to the session for `shell_start` and to the execution for `shell_send`, so two sessions or two terminals using the same key no longer miss their own record or suppress each other's input.

## [0.5.1] - 2026-12-31

### Added

- Renovate dependency automation: `.github/renovate.json` and a self-hosted Renovate workflow (`.github/workflows/renovate.yml`) that keep the `packageManager` pnpm pin updated and merge it once required CI checks pass, and open reviewable pull requests for development dependencies, `node-pty` and GitHub Actions versions while leaving `peerDependencies`, Node engine and CI matrix floors, and `bench/vendors` benchmark pins untouched.

### Changed

- On Windows, supervisor identity lookup at spawn, containment `fence`/`verifyGone` refreshes (with `taskkill`), and `acquireWorkspaceLockAsync` liveness probes now use non-blocking asynchronous CIM queries instead of `execFileSync` PowerShell calls on the Node event loop: default async CIM queries run on one lazily spawned persistent `powershell.exe` helper per Node process (executing a fresh `Get-CimInstance` per request, `unref`ed when idle, exiting on stdin EOF so a hard-killed owner leaves no orphan, and killed/rebuilt after a 2500 ms timeout or query error), while keeping the 250 ms snapshot cache, 2500 ms timeout, 1000 ms failure backoff, and fail-closed `snapshotVerified` and lock-liveness semantics. Spawn performs one shared `processIdentityAsync` lookup for both `pid.json` and the in-memory identity, and owned executions seal `exit.json` from the supervisor `ChildProcess` exit instead of probing liveness through CIM; adopted executions without a local child handle still verify supervisor liveness. When a fast execution settles during `start` admission, `flushCompletions` holds its unclaimed pending completion record until admission finishes so an inline-settled result consumes its completion claim before the completion channel can deliver it, while `onSettle` still fires synchronously in `finalize` before terminal state is observable.
- CI runs the full Windows test suite on Node.js 22.24.0 and 26 (`windows-latest`, without `continue-on-error`), so Windows covers both the `engines.node` floor and the current release like Linux and macOS.
- Decision records now match 0.5.0's removal of friction feedback: ADR 0023 supersedes ADR 0010, 0011, 0012, 0013 and 0015, and RFC 0001 is marked `Withdrawn` (a new RFC lifecycle status). The ADR and RFC indexes list every record with its current status, and `AGENTS.md` no longer contains a machine-specific absolute path.
- All seven `shell_*` tools set `additionalProperties: false` on their root parameter schemas, and `shell_start` does the same on `ready` and `shell_await` on each `until` variant. Unknown input fields — including misspelled names and fields removed in 0.5.0 such as `notifyOnCompletion`, `triggerOnCompletion`, `delivery`, `inlineSettleMs`, and `until.since` — now fail parameter validation instead of being silently ignored.

### Fixed

- The publish workflow validates the tag's `CHANGELOG.md` release notes section before `pnpm publish`, so a missing or empty section fails before npm receives the version instead of failing at GitHub release creation.
- The registry root moves to `<agent-dir>/pi-async-shell/<sanitized cwd>-<hash>/` when `<cwd>/.pi/async-shell` cannot be initialized because that location is not writable (`EPERM`, `EACCES` or `EROFS`), stays there for later sessions of the same working directory, and the move is reported through the diagnostic channel. `<agent-dir>` is the `agentDir` option, else `PI_CODING_AGENT_DIR` with `~` expanded like Pi's `getAgentDir()`, else `~/.pi/agent`; the adapter passes `getAgentDir()`. Pi started from `C:\Windows\System32` or another read-only directory no longer fails in `session_start` with every `shell_*` tool left without a registry, and other initialization failures still raise. See [ADR 0024](docs/adr/0024-move-the-registry-root-under-the-agent-directory.md).

## [0.5.0] - 2026-12-28

### Added

- Windows Phase 1 support: `package.json` `os` adds `win32`, `assertSupported("win32")` allows Windows, `pty`/`identity`/`supported` capabilities are true for `win32` (`signals` and `procfs` remain false), and CI runs the full test suite on `windows-latest` as a required job (`fetch-depth: 0`, no `continue-on-error`). Git Bash is the Phase 1 command dialect with WSL bash excluded and PowerShell/`cmd.exe` limited fallback only; Git Bash command text travels in `PI_ASYNC_SHELL_COMMAND` and is unset before evaluation. `pty` runs `node-pty` ConPTY with named-pipe input and a Windows exit path that closes recording and socket handles before exit. Containment verifies observed processes only (`taskkill /T /F` on the ppid closure, no Job Objects, POSIX `chmod` modes are not ACLs): `shell_cancel` prints the Windows containment note, rootless unconfirmed cancels never report `verifiedGone`, and failed CIM queries never confirm a tracked tree is gone.
- REUSE 3.x compliance: `LICENSES/` carries the MPL-2.0 text and the upstream third-party license texts, `REUSE.toml` covers documentation, configuration, lockfiles, assets and the pinned benchmark vendor manifests, and `pnpm check:license` verifies headers, annotations, license texts and published files. CI runs `reuse lint` as a compliance job.
- SPDX 2.3 JSON SBOM generation with `pnpm sbom` from `package.json`, `pnpm-lock.yaml` and installed dependency licenses. The publish workflow validates the document with `spdx-tools`, uploads it as an artifact and attaches it to the GitHub release. Published files include `LICENSES/` and `REUSE.toml`.

### Changed

- **Breaking:** `shell_start` renames `notifyOnCompletion` to `notify` and fixes completion delivery to `steer` with turn triggering enabled for non-workspace session work; its inline settle window is fixed at 1 second instead of accepting a caller-supplied duration. `handle.notifyOnCompletion`, `handle.triggerOnCompletion`, and `handle.delivery` remain on full handle and `meta.json` outputs for compatibility, not as tool inputs.
- `/async-shell run <cmd>` now starts session work with `notify: true` and the same 1-second inline window as `shell_start`. If the command settles later, completion delivery steers into the active run when busy or sends a follow-up and starts a model turn when idle; workspace records still start no turn.
- Pipe executions isolate `stdout` and `stderr` reads from the combined stream, fix tail reads at file boundaries, and harden the workspace writer lock against stale-holder and rename races with owner tokens.
- The `shell_start` fixed 1 s inline settle window runs after admission (the fixed post-admission `awaitHandles` window) and its deadline is checked against monotonic time inside `awaitHandles`, so a command that settles after the deadline during an event-loop stall is left to the completion channel instead of being reported as `settledInline` and consumed (`consumeOnTimeout: false`).

### Removed

- Removed `shell_start` inputs `triggerOnCompletion`, `delivery`, and `inlineSettleMs`, the `until.since` byte anchor on `shell_await` (pass `from` with a `shell_read` cursor instead), and `mode: "all"` on `shell_read` (use `mode: "head"`). `shell_await` keeps `mode: "all" | "any"`.
- Removed the agent-experience friction feedback subsystem (`src/feedback/`), its unit tests and `test:feedback:mutation` mutation gate, and the `/async-shell-feedback` command. The extension no longer observes tool calls for friction, shows no feedback prompts, writes no feedback preferences or spool files, and never invokes `gh` to file or close issues. Existing local files from earlier releases (default `~/.pi/agent/pi-async-shell/`, or `PI_ASYNC_SHELL_FEEDBACK_DIR`) are left untouched for you to review or delete yourself.

### Fixed

- Workspace lock creation, stale reclamation and release run inside a Bakery file-ticket gate so stale cleanup can never delete or displace a live competitor's lock; on Windows PowerShell CIM queries are bounded to one 2500 ms call with 1000 ms failure backoff, lock liveness fails closed on `unknown`, and orphan descendants of exited supervisors are still found and cleaned.
- PTY graceful cancel waits for a `CAT_READY` marker after `exec cat` before timing cancellation so shell startup cannot swallow `^C` and exhaust the grace period on macOS.
- Each session in a multi-session Pi host owns an isolated shell registry and completion channel, so disposing one session cannot deliver completions into or reap executions of a replacement session.
- Bounded regex pattern carry and scan matches throughout long newline-free bursts on macOS and Linux without dropping markers on unterminated lines.
- Deferred shell tools now require `tool_search` to be active. In a fresh default Pi configuration where `tool_search` and `codemode` are registered but inactive, all seven `shell_*` tools stay `direct` and callable instead of failing with `Tool <name> not found` (and sending the model to an inactive `tool_search`). Exposure is re-evaluated at `session_start` and `before_agent_start` without changing the host's active tool selection. See ADR 0021.
- Corrected `CONTRIBUTING.md` requirements and CI descriptions that still described Windows Phase 1 as disabled, excluded from `os`, and running as a non-blocking smoke subset.

## [0.4.1] - 2026-12-21

### Added

- `ptyView` reads and `from` waits validate an opaque cursor generation with a bounded prefix fingerprint, so a truncated, rolled or replaced recording fails closed instead of silently shifting the viewport.

### Changed

- Completion ownership transitions run through the pure `reduceCompletion` reducer, and waits lease their claims through `withClaim`; a callback that throws releases its claim instead of leaving a settled record held.
- `ShellKernel` is split into observation and control ports, so read-only Application paths cannot reach mutation methods at compile time.
- Platform and containment modules moved under `src/core/platform/` and supervisor modules under `src/core/supervisor/`; repository helper scripts migrated from `.mjs` to `.ts` and run through Node type stripping, with the same `pnpm` script names.
- `tests/cochange.test.ts` uses isolated temporary git repositories for history, rename, range, DSM and CLI cases, and the single live-repository test asserts only schema, count-derived rates and DSM consistency instead of drifting historical thresholds.
- Removed narrative code comments across `src/`, `tests/`, `scripts/` and `bench/` under the repository comment policy; remaining comments are legal headers, external constraints, directives and public API contracts.

### Fixed

- A completion wait callback that throws releases its claim instead of leaving a settled record in the coordinator's held set.

## [0.4.0] - 2026-12-17

### Added

- RFC 0005 defines the comparison of direct, Lean and deferred shell tools and the execution contracts that a replacement must preserve.

- `pnpm run exposure` and `pnpm run exposure:sdk` measure candidate surfaces by characters and by the tokens Pi sends, each against the same host with no shell tools. `pnpm run exposure:tasks` runs paired real-provider Direct/Native task trials and saves raw transcripts.

- Progressive exposure keeps `shell_start` direct and places the other six tool definitions behind the deferred `jobs` namespace in default mode; their names and operations are unchanged. Codemode-only keeps all seven directly visible after paired real-provider trials measured discovery overhead. Pi 1.10.0 is the minimum verified host.

### Changed

- **Breaking:** `shell_await` `until` accepts only `{kind: "exit"}`, `{kind: "ready"}` and `{kind: "output", pattern, stream?, from?, since?}`; the `{kind: "pattern", regex}` form is rejected. `shell_start`, `shell_await` and `shell_promote` return a compact `ExecutionView` instead of the full handle, and `shell_read` keeps `range` while replacing `totalLines`, `totalBytes` and `fullLogPath` with `nextCursor`. Migrate by replacing `pattern` waits with `output` and `regex` with `pattern`, calling `shell_status` for the full handle (PID, scope, binding, byte counts, `exitSource`, log paths), and paging byte streams with `cursor`/`nextCursor`.

- The seven execution use cases now run through a Pi-independent `ShellService` behind structural Kernel and completion ports. The extension retains registration, formatting, notifications, TUI and lifecycle behavior; no tool name, parameter, result schema or default changes. `pnpm verify` now runs `pnpm check:layers` to reject Pi host or Adapter imports from Kernel and Application.

- `shell_start` accepts an optional `ready: {pattern, stream?}` declaration observed from spawn; `shell_await` now uses the unified `until` family `exit`, `ready`, and `output` with `pattern`, `from` Cursor and advanced `since`. Results report the awaited `condition` and readiness is distinct from exit. `waitMs`, `inlineSettleMs` and `timeoutSeconds` keep independent effects.

- Start, wait and promote return compact execution views; completion notices omit repeated paths, scope, binding and policy. `shell_status` remains the full inspection with PID, paths, bytes and policy. `shell_read` accepts an opaque per-consumer `cursor` and returns `nextCursor`; cursors bind execution, stream, consumer and file generation, failing closed on truncation or replacement. `bench/result-cost.ts` compares Phase 4 and Phase 5 model-visible result/notification tokens.

- A Pi-independent `CompletionCoordinator` now owns wait claims, result consumption, notification coalescing and delivery recovery. Reload and workspace recovery use the same ownership state, and completion message details include stable delivery IDs. Tool names, parameters and execution behavior remain unchanged apart from the breaking result projection and wait union above.

- Both READMEs open with a copy-paste one-session trial, follow with server, restart and PTY task prompts, and close with a compact tool reference and the measured comparison.

- The benchmark field adds `pi-simple-background-tasks@0.6.0` and refreshes its pinned peers to eleven implementations. Report rendering leads with answer cost and cross-turn outcomes, labels the target release with `--target`, isolates `PI_CODING_AGENT_DIR`, bounds scripted turns at 10 s, and writes quick or subset runs to `bench/out/preview.md` instead of replacing `bench/REPORT.md`.

### Fixed

- `bench/impls.ts` resolves vendor extension paths on access instead of at module load, so `tests/bench-adapters.test.ts` passes in a checkout where `bench/vendors/node_modules` is not installed.

- `scripts/check-docs.mjs` skips citations under ignored local evidence directories (`.pi/` and `bench/out/`), so a local trial note cannot fail the document contract on a fresh checkout.

- A completion waiting in the coalescing window now survives a Pi `/reload`: `CompletionCoordinator` and its outbox travel with the live registry in the reload handoff, so the reloaded activation delivers the record once and keeps consumed and delivered identities. Previously pending records lived only in module state and were not part of the handoff; only workspace records had a disk-backed `.surfaced` fallback.

## [0.3.3] - 2026-12-16

### Changed

- Feedback cards distinguish pattern matches from process exits, label the wait budget, and summarize cancellation results without recording process IDs.

- A supervisor's import graph is plain JavaScript by contract: only `node:` modules and `.mjs` files. The two records it writes moved to `supervisor-io.mjs`, which `records.ts` re-exports, and the owner protocol and signals live in `supervisor-control.mjs` with no TypeScript imports.
- `pid.json` is written by the spawning side, which has the supervisor's pid, reads the identity with the shared platform module, and knows the endpoint it published. The supervisors no longer write it, and `identity-error.json` now records a failure on the spawn path. Adoption still reads both the identity and the PTY input endpoint from this one record.
- A supervisor's own stderr goes to `supervisor.log` in the execution directory rather than being discarded, so a supervisor that dies at startup explains itself.
- Pushing a `v*` tag now creates the GitHub release from the matching `CHANGELOG.md` section as well as publishing the npm package. The publish workflow grants `contents: write` for the release step, skips an existing release, and marks a tag containing a hyphen as a prerelease.

### Fixed

- Pattern waits on PTY `ptyView` match visible rows instead of overwritten output. Use `combined` to search history (#15).
- Routine cancellation followed by `bash` no longer triggers a fallback report without other signs of trouble (#15, #16).

- Every execution read `running` forever when pi-async-shell was installed as a package. The supervisors are started with a bare `node` from `node_modules`, where Node refuses to strip types (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), and their import graph reached `records.ts`, `identity.ts` and `supervisor-control.mjs`'s TypeScript imports. A static import fails at link time, before any code runs, so the supervisor died before it opened a log or sealed an exit record — and `d840744`'s fail-soft identity write could not catch it, because the throw happened before that module was evaluated. It only worked from a source checkout, which is where the tests ran.
- A supervisor that stops before it seals an outcome now fails its execution instead of leaving it `running`. The registry settles from `exit.json` when the supervisor exits, and from an unsealed exit as a failure that names `supervisor.log`. A cancellation that was already requested still reports `cancelled`.
- Three durable writes that run from a callback could reject into the host process. `markReady` and the consume-on-await update persisted without a handler, and the timeout timer called `enforceTimeout` without one, so a write that lost its directory — an execution directory removed underneath it is enough — surfaced as an unhandled rejection and could take every other execution with it. They now report through `onDiagnostic`, which is what `finalizeLater` already documented and did.
- A settle now reaches `onSettle` before `finalize` awaits the `meta.json` write, so a waiter woken by a sibling's emit cannot observe a terminal handle before its completion record is queued. This closes the race that let the single-shot settle boundary deliver two completion messages instead of one.
- The graceful-cancel test waits for its TERM trap through the readiness marker instead of racing a fixed 200 ms sleep, which on a slow macOS runner sent SIGTERM to the supervisor before the shell installed the trap.

## [0.3.2] - 2026-12-15

### Changed

- The toolchain moved to caret ranges and the latest releases: Pi host packages 1.10.0, `@types/node` 22.20.8 on the Node 22 line, `@informalsystems/quint` 0.35.0, TypeScript 7.0.2, `fast-check` 4.11.0, optional `node-pty` `^1.1.0`, and pnpm 12.29.0. The Pi host packages and `typebox` are declared once in `peerDependencies` and resolved through pnpm's `autoInstallPeers` instead of repeating them in `devDependencies`. The Node floor is 22.24.0 in `.nvmrc`, `.node-version`, `engines.node` and the CI floor job, while `devEngines.runtime` follows the latest Node 26 LTS, 26.15.0, through a caret range; `pnpm-lock.yaml` records the resolved versions.
- `scripts/prompt-surface.mjs` measures the Pi 1.10 codemode catalogue through `createCodemodeSection`; Pi 1.10 moved the section out of `prepareLoadout`'s returned descriptions, which broke the prompt-surface test on the upgrade.
- The [Pi package gallery](https://pi.dev/packages/pi-async-shell) reads a landscape frame, so the square icon was fitted to it and its transparent margins showed as bands down either side. `docs/assets/banner.svg` redraws the same stepped prompt, execution tracks and log bar on an opaque Evening Blue field at 1280x720, `docs/assets/banner.png` is the published 16:9 render, and `pi.image` points at the banner. `docs/assets/logo.svg` still fronts both READMEs.

## [0.3.1] - 2026-12-13

### Changed

- Reviewed friction reports now use the short title `friction report`, carry `friction` plus `friction/<signal>` labels, and are closed as `not planned` after filing so they stay out of the open backlog. The old `feedback/friction` default and long signal-name titles are retired. A missing-label creation still retries without labels, the close has its own five-second deadline so a hung `gh` cannot hold the settled turn for a second full timeout, and a close failure reports the created issue without filing a duplicate. Reopen a closed report when it needs maintainer action.

## [0.3.0] - 2026-12-09

### Added

- One `node-pty` supervisor replaces the `script(1)` PTY wrapper. PTY input moves from a stdin FIFO to a Unix socket, both supervisor kinds watch their owner through stdin, and the `stdout.log`/`ptyView.log` symlinks become stream names that map to `combined.log`. The recording is bounded by the same writer and the same cap as a pipe log.
- `pty` on macOS. The binding was a capability that platform did not have; it is now the same supervisor Linux uses.

### Changed

- Windows phase 1 — the `win32.ts` identity and containment implementation, the shell dialect layer, and a non-blocking CI job — is staged in the tree and disabled. `package.json` omits `win32` from `os` and `assertSupported` refuses the platform: the PTY binding does not deliver input or `^C` through ConPTY yet.

### Fixed

- `pty` starts on macOS. node-pty publishes its darwin `spawn-helper` prebuild at mode 644 and pnpm preserves that mode, so `posix_spawnp` failed with EACCES; the supervisor restores the execute bit before the first spawn (microsoft/node-pty#850).
- A `pty` execution killed by a signal now reports that signal by name and carries no exit code. `node-pty` numbers a signal and keeps `exitCode: 0` beside it, so the live status path read a death and the adoption path read a success: one execution was `failed` while Pi watched and `completed` after a restart. Both paths now read one normalized exit record.
- An exit record now names a signal only when there was one: a `pipe` record no longer writes `signal: null`, and a clean `pty` exit no longer writes `signal: 0`.
- A `pty` input endpoint is published in `pid.json` instead of being re-derived from the execution directory. A second process that normalized that path differently derived a different name and every write silently reported `wrote: false`.
- The optional `node-pty` module loads only inside the PTY supervisor. A missing or incompatible native backend now fails one `pty` request through the startup handshake instead of loading native code into Pi.

## [0.2.10] - 2026-12-08

### Fixed

- macOS pipe executions now settle when their supervisor exits. The Darwin process probe treats a vanished PID as absent and rejects out-of-range PIDs in workspace records before calling `ps`.
- CI streams assertion failures as they happen and bounds test execution. The co-change rename fixture now includes the import graph script.

## [0.2.9] - 2026-12-08

### Added

- `pnpm surface` and `pnpm surface:check` measure the seven registered tool declarations, model-facing prose, prompt guidelines, visible skill entries and Pi's codemode catalogue selection. `tests/prompt-surface.test.ts` enforces the same ceilings at test speed, fails closed when Pi's catalogue renderer is unreachable, and pins registration order, parameter sets, skill visibility and every result field set.

### Changed

- RFC 0003's declaration diet reduces the default prompt surface to 8,259 characters and the codemode `mode: "only"` sections to 11,750, so the default 3,000-token catalogue lists all seven tools. Six routing guidelines replace ten; workflow detail remains in `skills/async-shell/SKILL.md`, and no execution behavior, parameter, default or result field changes. `async-shell-maintainer` now requires explicit `/skill:async-shell-maintainer` invocation instead of appearing in every session's automatic skill list.

## [0.2.8] - 2026-12-07

### Added

- macOS support through a capability layer. `src/core/platform.ts` reports `procfs`, `signals`, `pty` and the other values the runtime branches on, and `assertSupported` replaces the single Linux check. Linux keeps the procfs implementation in `src/core/linux.ts`; macOS implements the same identity and containment contract in `src/core/darwin.ts` with `sysctl -n kern.boottime`, one `ps -axo pid=,ppid=,pgid=,lstart=` snapshot, and `ps -E` environment tags. `identity.ts` and `containment.ts` are portable facades over the selected implementation, and `containment-core.ts` holds the shared fence algorithm.
- `macos-latest` CI coverage alongside Linux, with fixture-based unit tests for the Darwin boot-id and process-table parsers so the macOS paths are exercised without a macOS host.
- `docs/rfcs/0002-node-pty-pty-backend.md`, the required RFC before the `script(1)` PTY wrapper can be replaced by `node-pty`. The `script(1)` backend remains in place in this release.

### Fixed

- `shell_await` bases timeout guidance on whether completion can resume the work, regardless of the wait duration. Readiness and pattern waits no longer promise an automatic continuation (issue #4).
- Feedback no longer calls three mixed log reads and status checks a definite polling anti-pattern. A growing log resets the sequence, a remaining signal is labelled "possible polling pattern", and its evidence reports the `shell_read` and `shell_status` counts separately. Only `totalBytes` is compared, so log content stays out of the observer and the card. Issue #3 exposed both the growing-log false positive and the ambiguous evidence.

### Changed

- `pid.json` is written by Node, not by shell. `pipe-supervisor.mjs` writes its own identity through the shared platform identity module, and the pty wrapper invokes `pid-json.mjs`, which writes the wrapper's identity through the same module. The shell no longer reads `/proc/<pid>/stat`, which silently produced `starttime: 0` on macOS. The pty exit record also gets `endedAt` from Node instead of the GNU-only `date +%s%3N`.
- `package.json` declares `os: ["linux", "darwin"]`. `assertLinux` is gone from all seven call sites; `assertSupported` is driven by the capability values. `spawnPty` refuses with a capability error on macOS, where `binding: "pipe"` is the supported path, instead of failing inside a util-linux `script(1)` command line.
- The `maintenance`, `pty`, `pty-durability` and `registry` suites assert capabilities and skip PTY or signal-specific cases on platforms that lack them.

- macOS process start times come from `lstart` and have one-second precision. A pid reused within the same second can be indistinguishable, where Linux clock ticks would separate it.
- macOS `pty` is not available yet. The `script(1)` wrapper uses util-linux flags, and replacing it is the subject of the new RFC.

## [0.2.7] - 2026-12-02

### Added

- A friction signal names the trace rows it came from, and the card prints them. `FrictionEvent.trace` holds the `TraceEntry.index` values a detector fired on, and `renderFeedbackCard` selects each signal's window (`TRACE_INCIDENT_BEFORE` / `TRACE_INCIDENT_AFTER`) plus the end of the run (`TRACE_TAIL_ROWS`) inside the same 40-row budget. A skipped span prints as a counted `⋯` row, and a run of tools the allowlist cannot name folds to `MAX_OTHER_RUN` rows. The first real report, issue #2, was the reason: it recorded a `shell_await` failure at row 2, printed rows 361 to 400, and left 28 of those 40 rows naming a tool as `other`.
- A hard failure carries a closed-set `errorKind` — `unknown-handle`, `not-owned`, `invalid-input`, `invalid-pattern`, `no-registry`, `read-only`, `aborted` or `internal` — classified from the tool's own message while the result is in hand. The message is matched and dropped, so the enum reaches a card without the handle or path that named it.
- A `shell_await` records what the wait did: `waitedMs`, `waitClamped`, `timedOutWaiting`, `outcomeCount` and `stillRunningCount`. `shell_await` also reports the wait it granted as `waitMs` in its structured result, so a request above the 50 s ceiling is visible to the caller and not only in the note.
- `shell_read` `mode: "all"` reaches a trace. It was accepted by the tool and missing from `READ_MODE_VALUES`, so a call whose mode was the interesting part printed `ids=1` and nothing else.

### Changed

- A hard failure the agent answers with a successful retry no longer opens a dialog. It stays in the buffer, so `/async-shell-feedback file` still reports it with "answered by the agent", and a second failure of the same tool in that turn reopens it. Issue #2 asked a person about a call the agent had already fixed.
- The `bash-fallback` signal reads "bash after a shell failure or cancel" instead of "fallback to bash". The detector measures a sequence, not intent, and it fires on a cancel as well as a failure; the recovery rule below shows how often the agent had already fixed the call.
- The manual report merges every incident with its own trace instead of pairing every spooled signal with one session's rows, so a signal from an earlier session no longer points at a row that run never produced.

### Fixed

- A `bash` call no longer counts as a workaround after the agent already recovered. A successful call to the tool that failed clears the failure marker, so the sequence in issue #2 — a guessed handle, a `shell_status` that found the real one, two successful awaits, then an unrelated `bash` call 28.5 s later — produces one hard failure and no fallback signal.
- A failure marker no longer survives the turn that produced it. The next turn's `bash` call answers a new decision, and the old failure was being offered as its cause.
- A signal's row survives the trace ring. The observer keeps 128 rows, so a failure at row 2 of a 400-row run was named by the signal table and already evicted from the trace it pointed at. Rows a signal names are copied into a bounded pinned buffer (`PINNED_CAPACITY`) and returned by `trace()`, which is what makes the report checkable in a long run.
- A recovery is per tool, not per marker. A turn in which two tools fail could only ever answer the last one, because the fallback marker holds one failure; the other stayed open and promptable. Resolution now looks up the tool that succeeded.
- Two `bash` calls pending at once each keep their own row. The pending anchor was a single slot, so the second call overwrote the first and that signal printed its failing row and no call after it.
- A repeated failure names the row that is still open. The signal stays one per tool and turn, but `reopenFailure` now adds the new row; before, the card printed the classification of the latest failure beside the row of the first.
- A headless run's spooled snapshots no longer duplicate calls. Each turn appends a snapshot of the whole trace, so the merge printed the same call once per snapshot and invented a longer chronology; entries now carry a session id, and `mergeIncidents` groups, unites by row index, and renumbers once.
- A signal from a 0.2.6 spool keeps its evidence. An entry with no anchors was answered with the tail of the whole merged trace, which the live session could push out entirely; it is now pointed at the end of its own incident.
- The card's 40-row budget counts printed lines rather than selected rows, so a long `⋯` count can no longer push the table past the budget, and the end of the run is the last thing dropped instead of the first.
- A `⋯` count is a difference of trace indices, not of array positions, so a row pinned out of the ring is still counted as a call the reader was not shown.
- The 40-row budget is spent on evidence before the end of the run. It dropped the oldest selected row whatever that row was, so a card with four signals printed traces 110 and 160, named `#20` and `#60` in its signal table, and printed the end of the run instead: a signal whose evidence the card had folded away. The context around a signal goes first, then the tail, then the oldest anchor, and a card holding the 16 signals one turn can produce prints all 16.
- A signal table cannot name a row the trace did not print. An anchor the budget could not reach prints as `#12 (not printed)`, and a cell holding more than `MAX_ANCHOR_ROWS` anchors ends with `+N more` instead of truncating in silence.
- A failure whose message sits in a later text block is classified. Only the first text block was read, so a result that carried an image, a thinking block or a generic line ahead of the error arrived as `internal`. The classifier now reads each line in order and keeps the first closed-set kind it recognises.
- The card's Source row says which stacks contributed. A report holding the live session and a spooled one said only "an earlier session (local spool)", because any stored signal was enough to name the spool.

## [0.2.6] - 2026-12-02

### Changed

- Bridge "background" search intent to the `scope` × `binding` execution model at the discovery surface without reintroducing retired design terms: `package.json` description and keywords, `skills/async-shell/SKILL.md` trigger description, and both READMEs (which now present the 2 × 2 `session`/`workspace` × `pipe`/`pty` space up front).

## [0.2.5] - 2026-12-01

### Added

- An agent-experience feedback mechanism, in `src/feedback/` and `/async-shell-feedback`. The extension observes its own tool calls through the `tool_call` and `tool_result` hooks and classifies four contract-friction patterns: a `shell_*` result with `isError` (a command that exits non-zero is an outcome, not a defect), a `bash` call within 60 s of a failure or cancel, three live inspections of one handle with no `shell_await` or `shell_send` between them (a page through a finished log resets the count, and so does an offset read of a live one), and two `shell_send` calls that left the `ptyView` digest unchanged and ended in a `shell_cancel`. Nothing is asked during a turn: `agent_settled` is the only interactive entry point, it prompts only when `ctx.hasUI` is true, and it never reads the extension context, which a host invalidates when it disposes a session mid-run. A `pi -p` run is never blocked; it writes a bounded local spool instead.
- A zero-payload feedback card, built by an allowlist serializer rather than by redacting a transcript. `command`, `cwd`, `env`, PTY input, regex literals, `stdout`/`stderr`/`ptyView` text and file paths have no field to travel in: the renderer prints only enum values from closed sets and bounded numbers, and an unknown key is dropped rather than cleaned. `tests/feedback-card.test.ts` builds a card from fields stuffed with a command, a path, a credential, a regex and output text, and asserts that none of it appears while the allowlisted shape flags survive. The person reviews the card in `ctx.ui.editor()`, and the bytes they submit are the bytes that leave.
- Deferred opt-in, a preference file and a cooldown. The first settled turn that used a shell tool asks once — enable prompts, manual only, or disable — and stores the answer in `~/.pi/agent/pi-async-shell/preferences.json`. Proactive prompts are limited to one per session and one per 24 hours, whichever is stricter, and the cooldown starts when the prompt is shown rather than when it is answered. `off` suppresses capture as well as prompts, and clears the spool.
- `gh` delivery with a fallback that keeps the card. `gh issue create` files a `feedback/friction` issue, retried once without the label when the repository does not have it yet; when `gh` is missing, unauthenticated or offline, the card is written to a private local file and a pre-filled issue URL is shown. There is deliberately no clipboard step: `wl-copy` stays resident to serve a selection, which would hold a settled turn open.
- `/async-shell-feedback` accepts `file`, `prefs`, `on`, `manual` and `off`, and opens a menu when it has a UI. Without one it writes the card to `last-report.md` and files nothing, because there is no editor and therefore no consent.
- 115 tests in six files over the mechanism itself and nothing else: the four detectors in both directions, the allowlist under hostile input, the cooldown arithmetic, the headless path, the `gh` degradation ladder, and the hooks a Pi session actually emits. A seventh assertion in `tests/extension-e2e.test.ts` checks that a real Pi session registers the command and raises no prompt in print mode. The suite goes from 210 to 326 tests, `test:unit` runs the six files, and `docs/rfcs/0001-agent-experience-feedback.md` and `docs/adr/0010-deterministic-friction-observation-and-principal-gated-feedback.md` are Accepted.

## [0.2.4] - 2026-11-27

### Added

- A Design Structure Matrix for the source tree, in `scripts/dsm.mjs` and `pnpm dsm`. It builds the import graph with no dependency, partitions it by strongly connected component so that a dependency sits below the diagonal, and reports propagation cost, feedback edges, longest chain and per-module fan-in, fan-out and reach. The tree it describes has 22 modules, 38 edges, a propagation cost of 11.4% and no cycle. It prints a report and enforces nothing; `docs/adr/0008-read-coupling-from-a-matrix.md` records why no analyser package was added for it, with the direct dependency counts that decided the question.
- A change coupling matrix over the history, in `scripts/cochange.mjs` and `pnpm cochange`. It reads which files each commit touched, counts the pairs, and classifies every pair against the import graph: structural when an edge exists either way, indirect when the two files are two or three hops apart, hidden when they are disconnected, and outside when either file is not in the graph at all. Three filters keep the counts readable — a one-file commit makes no pair, a commit touching more than 30% of the files in scope is a restatement of the tree rather than an observation (the import and the split, both listed in the output), and a generated file records what a tool produced — and `--max-share 1` is what shows they earn their place: keeping those two commits lifts three pairs to a count of three whose whole evidence they are. Over the forty-one commits that history held, nine of them informative, the strongest pair is `src/core/registry.ts` with `src/extension.ts` (4 commits, Jaccard 0.57), and the direction is `extension.ts` pulling `registry.ts` in 80.0% of its commits against 66.7% the other way, so neither file is a thin shell over the other and the next split has to cut across both. Every one of the three `src/core/types.ts` commits touched one of those two, which makes its fan-in of ten a blast radius rather than a pile of declarations. Eight pairs have no import edge and every one of them is a single commit; the four that are disconnected from the graph each name a mechanism, and two of those are the modules `src/` runs as separate processes (`pipe-supervisor.mjs` with `paths.ts`, `recording-writer.mjs` with `spawn.ts`), which is why an island in the DSM is not independence. `pnpm cochange --scope src,tests` adds the test coupling, where `tests/extension-e2e.test.ts` and `src/extension.ts` changed in seven of seven commits, at 100% in both directions. It prints a report and enforces nothing; `docs/adr/0009-read-change-coupling-from-the-history.md` records the filters, the rejected weighting and the rule about islands.
- Add an `async-shell-maintainer` skill for development of the package itself. Keep the `async-shell` skill focused on consumer workflows, and record the routing and content boundary in `docs/design/06-skill-boundaries.md` and its Chinese mirror.
- Directed tests for the four modules the split produced, which between them had one tested symbol. `tests/properties.test.ts` states `completeUtf8Length` as a `fast-check` property over arbitrary text and arbitrary window ends — the prefix never decodes a partial character, and a second window resumed at the returned offset reconstructs the input — and pins the empty buffer, a window of continuation bytes and a four-byte character cut at each of its positions. `tests/records.test.ts` pins the two rules whose failure is silent: a request name the sanitizer changed carries a twelve-character digest of the exact key, so `"build one"` and `"build/one"` share no record and a start record cannot answer a keystroke, and a delta read stops on a character boundary instead of advancing past the character it split, measured on 90 000 three-byte characters crossing the 256 KiB window. The rest of that module is pinned with it: no `.tmp` beside a completed write, a truncated or non-JSON record reading as absent, `sizeOf` on a missing path, and a `writeFifo` that answers `false` with no reader instead of blocking. `tests/pty.test.ts` covers all 26 `Ctrl+<letter>` mappings and the message an unknown name throws, and `tests/presentation.test.ts` pins the byte and duration boundaries, the excerpt cap and its first-error block, the one call an excerpt makes on the registry, and the completion envelope. The suite goes from 140 to 174 tests, `test:unit` runs both new files, and no dependency was added.
- Directed tests for the change coupling matrix, in `tests/cochange.test.ts`, and the split that makes them possible. The script keeps its output byte for byte — every table, note, section limit and payload key was captured before the refactor and diffed after it — but its stages are now exported, the stages that read git take the repository directory, and `buildReport` and `renderText` are named sub-stages instead of two functions of cyclomatic complexity 44 and 22. That is what a test can hold: the arithmetic (one co-change count in, P(B|A), P(A|B) and Jaccard out, and a one-file commit that makes no pair), the three filters (the size cap and its floor of four, a generated path recognised by its shape rather than by a list of names, a path deleted before the tip), the four classifications and the degradation to `outside` when the import graph cannot be read, and the argument contract down to the exit code the shell sees. A rename has no instance in this history — no commit in it carries an `R` line — so the test builds the two commits that would expose the bug: a `git mv` plus an edit to the other file, read back through the same code, where the alias rewrite is what makes the pair count twice instead of once. The end-to-end tests run against this history and allow it to grow, pinning the rank order, the pair the ADR leans on, and that every rate in the payload follows from the payload's own counts. `test:unit` runs the file, and the suite goes from 174 to 210 tests.

### Changed

- The two largest modules are split by change reason, not by layer. `src/core/registry.ts` (1628 lines) held five unrelated reasons to change, four of which were already leaves and moved out unchanged: `src/core/keys.ts` holds the key table, `src/core/utf8.ts` holds the window boundary that the log reader and the registry's delta poll both need, `src/core/records.ts` holds atomic JSON, log deltas, the stdin FIFO and a replay key's file name. `src/extension.ts` (1363 lines) held every string a person or a model reads back, so a wording change sat at the top of the graph; that is now `src/presentation.ts`, which imports types and nothing else and takes the one method it needs (`LogReader.read`) instead of the registry that happens to have it. `registry.ts` is 1450 lines and `extension.ts` is 1249, their share of `src/` falls from 52% to 45%, propagation cost falls from 13.3% to 11.4%, and reading bytes out of a log no longer depends on the terminal replay model. The centre did not move: both files still orchestrate 12 and 7 dependencies, and splitting them further needs an explicit context object instead of today's closures, which `docs/rfcs/` owns.
- The terminal geometry has one declaration. `PtySize`, its bounds and its clamp live in `src/core/types.ts`, the `pty-size` record is written and read by `src/core/spawn.ts`, and the screen model clamps with the same numbers. Three copies of "20-500 columns, 4-200 rows, 80x24 default" are how a child and a replay end up disagreeing about the width while the note reports the replay's own default as the terminal's size. `readPtySize` returns `undefined` for a record it cannot read, and the note then says the default was assumed.
- `shell_send` reports the viewport through the same path as `shell_read`. It re-entered the public `read` with `mode: "tail", lines: 80`, which tied the write path to a tool-facing mode, note and range it discarded, and asked for a line count no viewport has.
- Assign each prompt guideline to its owning tool. Move shell policy and parameter behavior into tool descriptions and parameter schemas. Remove repeated guidance and internal lifecycle names from model-facing text.

### Fixed

- CI and publishing check out the full Git history before running the suite. The co-change end-to-end tests inspect at least the 41 commits of `0.2.3`, but `actions/checkout` defaults to `fetch-depth: 1`: both Node.js jobs failed five history-dependent assertions, and the same shallow tag checkout would fail `prepublishOnly`. Both workflows now set `fetch-depth: 0`; the documentation job keeps the shallow default because none of its checks reads history.
- `shell_send` `keys` reads a single character by code point instead of by UTF-16 unit. The early return that passes one character through as literal input compared `key.length`, so `keys: ["中"]` passed through while `keys: ["🙂"]` fell to the named-key table and threw `does not know the key "🙂"`: one character in two encodings, two outcomes, decided by the width of the encoding rather than by anything the caller wrote. The branch now counts code points, and no other branch widens — ASCII, a control character, a combining sequence of two code points and every named key take the path they took before, and `tests/pty.test.ts` pins both the BMP and the astral character.
- `shell_read` with `stream: "ptyView"` no longer reports a viewport it could not reconstruct as an empty screen. The replay covers the tail of the recording and could only start at a newline, so a program that redraws with `\r` and never writes one — a progress bar is the ordinary case — was replayed from nothing: 348 890 bytes of output answered `text: ""`, `truncated: false`, and a note that said only "rendered 80x24 terminal screen". The window now aligns on a carriage return as well, a windowed replay reports `truncated`, the note names the window, and a window with no boundary at all says the viewport could not be reconstructed and points at `combined`.
- A `mode: "all"` `ptyView` read no longer offers a next page. Its range reported `nextByte` equal to the file size and `nextLine` counting viewport rows, so following the note's advice to page with them jumped straight to EOF. A screen read now omits `nextByte` and `nextLine` and says the viewport is not pageable; a byte stream keeps the note and the offsets unchanged.
- A `ptyView` read says which terminal it replayed at. The geometry came from a `pty-size` parse that fell back to `{}` on any failure, and the screen model then rendered at its own 80x24 while the note presented that as the terminal's size: at `COLUMNS=200` a 150-character line wrapped in two where the child saw one. The size now comes from the record's owner, and an unreadable record is reported as assumed.
- An SS3 sequence is consumed instead of printing its final byte. `ESC O` was treated as an unknown two-byte escape, so `ESC O P` left the `P` in the grid: an echoed F1 reached the screen as a stray letter, and `keyToBytes` emits exactly that form for `f1` to `f4`.
- A single-shot `pi -p` or `pi --mode json` run no longer reaps a `session` execution before its completion can continue the run. Those modes dispose the session as soon as the prompt settles, so a command started and then left to wake the agent was cancelled by `session_shutdown` at exit: the wake-up the agent was waiting for could not arrive. `agent_before_settle` now holds that boundary for every live, unready `session` execution with `notifyOnCompletion` and `triggerOnCompletion` enabled, and injects the settled records as one boundary message with `continue: true`. The hold only observes: the registry's completion channel still delivers, so an execution is announced once and `consumedByAwait` stays false. Readiness ends the wait as surely as exit, which keeps a companion service with a ready marker from holding the host open, and executions with either option false hold nothing at all. Final `session_shutdown` still reaps them, because work that must outlive the run is `scope: "workspace"`. Resident `tui` and `rpc` sessions keep the behaviour they had. `ShellRegistry.awaitHandles` takes the delivery decision as an internal option rather than a tool parameter, and the `shell_start` scope parameter description, the `async-shell` skill and both design series state which executions hold a single-shot run open.

## [0.2.3] - 2026-11-26

### Added

- The Quint checker is a pinned development dependency, and `pnpm run spec` runs it. `npx @informalsystems/quint@latest` named no toolchain: the version behind it changes between machines and between days, so "the model checks clean" was a claim about whatever the registry served. `@informalsystems/quint@0.34.0` is now in `devDependencies` and locked, and `spec:typecheck`, `spec:run` and the `spec` script that runs both expand to `pnpm exec quint …`. The pinned version was validated before it was pinned: `typecheck` reported nothing and `run --max-samples=5000 --max-steps=20 --invariant=invariants` reported `[ok] No violation found`. The install needed no supply-chain exclusion — the lockfile passed pnpm's policy check unchanged — and no new `allowBuilds` entry, because the checker declares no `preinstall`, `install` or `postinstall` script and the `protobufjs@7.6.6` it depends on is the version the root list already denies. It also installs no evaluator: the `rust` backend of `quint run` fetches one into `~/.quint/` on first use, which is one reason the three scripts stay out of `pnpm verify` (`spec/README.md`, `CONTRIBUTING.md`).

### Changed

- A `pty` recording is bounded by the same cap as a pipe log. `script(1)` wrote `combined.log` itself, so the file grew for as long as the terminal ran; the recording now passes through `src/core/recording-writer.mjs`, which keeps reading, appends at most `PI_ASYNC_SHELL_MAX_LOG_BYTES`, drops the rest and writes `log-cap.json`. util-linux's own `--output-limit` was measured first and rejected: it ends the session at the limit, so a full log would have become a failed command. The retained bytes are the beginning of the recording, which is what keeps the cached byte offsets in the line index valid; after `capReached`, a tail read describes the end of that prefix (ADR 0007).
- `shell_promote` `to` accepts `workspace` alone, and omitting it performs the same move. `to: "session"` was an accepted no-op write on a session execution and a refusal on a workspace one, so the only other value the type offered was the one direction the model forbids. The schema now offers `workspace`, the registry refuses `session` with the reason, and a repeated `shell_promote` on a workspace execution still returns its handle unchanged (ADR 0006).
- Tool parameters are typed from their own schemas. Seven handlers forwarded `params as never` into registry methods typed with the `Shell*Params` types, which is where a schema that drifted from the registry would have gone unnoticed. `StringEnum` now returns a schema whose TypeBox static type is the literal union, carried by a hidden `~` property, so the JSON that reaches the model is byte-identical; `agent_before_settle` builds `SessionBoundaryDraft[]` instead of casting its result. `src/extension.ts` contains no `as never`.
- The benchmark vendor manifest pins all eight competitors. `pi-background-tasks` was read from the machine's global Pi store, so the field depended on whatever that machine happened to have installed; it is now `pi-background-tasks@2.6.10` in `bench/vendors`, loaded through the entry the package declares for itself. `bench/vendors/pnpm-workspace.yaml` also rewrites the three `file:` subdependencies that `pi-exec-command@0.3.10` publishes, which pnpm 11.29 and later refuse with `ERR_PNPM_LOCAL_SUBDEP_NOT_ALLOWED`; each override names the version the tarball already bundles, so the installed code is unchanged.
- `bench/REPORT.md` is a run of the current code, generated 2026-11-25 against `@earendil-works/pi-coding-agent@1.6.0`. The previous report was dated 2026-11-17, before `inlineSettleMs` and before pipeline status, and both READMEs and §5 of the implementation notes quoted it. It was regenerated when the Pi host packages moved to 1.6.0, because the harness loads the SDK that `devDependencies` pins, and a report whose environment block named 1.5.2 would have described a toolchain no checkout installs. The environment block records the SDK versions that were actually loaded, which are not the `pi` on `PATH`, and the load average at the start of the run, because admission latency follows machine load: this run measured a 5.8 ms median at a load average of 2.79, and the run before it measured 6.5 ms at 3.74. Every number in `bench/REPORT.md`, both READMEs and §5 comes from this one run.
- Nearly every tool argument carries a `description`. `binding`, `scope`, `keys`, `request`, `graceMs` and the read offsets could only be inferred from the prose guidelines, so a caller had to read 14 KB of them to learn what a parameter accepts.
- The documentation no longer claims a `protected-paths` integration this package does not contain. The hook belongs to the local Pi configuration, it covers the `bash` tool alone, and `SECURITY.md` listed it as a guard this package provides. Both READMEs also counted the benchmark field as nine extensions while the report, the commit and `implementation-notes.md` §5 count eight, and the comparison table left out the two rows where `pi-patty-bg-tasks` matches or beats this package. §5 now quotes the committed run's numbers instead of a different run's.
- The prompt guidelines and the bundled skill ask whether a later action depends on the external state before any wait starts. Nothing here wakes a turn for a bare condition, so the earlier shape of the rule — start one watcher that exits when the state changes, end the turn — invited a watcher for a refresh that no later action needed, such as a registry index after a publish that had already succeeded. The rule now says to report what is verified and stop in that case, and to start one watcher only when a later action depends on it, await it once, then end the turn. The skill also tells a `codemode` caller to read `settled`, `timedOutWaiting` and `note`, not `outcomes` alone.
- `devDependencies` is the whole toolchain and every entry is an exact version. `typescript`, `@types/node` and `fast-check` carried caret ranges, which left `package.json` and `pnpm-lock.yaml` disagreeing about what an install produces; the ranges became the versions the lockfile already resolved, so a toolchain bump is a manifest edit, an install and a lockfile change in one commit. The audit found nothing to remove and nothing to declare: `typebox`, imported by `src/extension.ts`, and `fast-check`, imported by `tests/properties.test.ts`, were both already direct entries rather than hoisted ones, and `vale` and `lychee` stay off npm because they are documentation gates that do not belong to this package's install. The two entries that do duplicate a dependency stay: `@earendil-works/pi-ai` and `typebox` arrive through `@earendil-works/pi-coding-agent`, but `autoInstallPeers` fills an undeclared peer from its `*` range, so removing either resolves the peer to the newest release — a fresh resolution of this manifest without the `typebox` pin installs 1.4.7 against the 1.3.27 Pi ships. Each of the seven entries resolves to one version in the tree, at the pin, and every name that appears at more than one version is transitive, where different consumers require different majors. The Quint tree is the one real cost, and its `chalk@4` also gives the Pi host packages a second `supports-color` peer variant, so their lockfile entries re-resolve at the same version. The pins then moved to the newest versions the release-age policy allows: `typescript` 7.0.2, the native compiler, whose `tsc --noEmit` and full suite pass unchanged; `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` 1.6.0, the release the `pi` on `PATH` runs, where 1.5.2 was what the old pins resolved; and `fast-check` 4.11.0. Two entries deliberately did not move. `@types/node` stays at 22.20.5 rather than 22.20.6, which was published hours before this change and still sits inside the release-age window pnpm enforces, so taking it would have cost a policy exclusion for a patch bump; and `typebox` stays at 1.3.27, the version `@earendil-works/pi-coding-agent@1.6.0` itself depends on, because the dev copy exists to be the same module Pi supplies. Together, the install went from 128 to 207 packages and `node_modules` from 324 MB to 375 MB on this machine. `.vscode/settings.json` no longer sets `typescript.tsdk`: it pointed at `node_modules/typescript/lib`, which held `tsserver.js` under 6.0.3 and holds only `tsc.js` under 7.0.2, so the editor falls back to its own TypeScript and `pnpm typecheck` stays the check of record.
- `bench/probe-tools.ts` probes the field `bench/impls.ts` pins instead of its own list of packages. That list had drifted both ways: it named `pi-process-monitor` and `@alignfirst/pi-background`, which the report records as probed and dropped, and it did not name `pi-exec-command`, which the report measures. A vendor directory name as an argument still probes a candidate before it joins the field, so the use the list was written for survives. `bench/README.md` documents the probe, which nothing else mentioned.
- `src/core/pipe-supervisor.mjs` carries the SPDX header the other fourteen sources under `src/` carry. It was the only file a license grep missed, and the header is the whole change.

### Fixed

- The changelog record for `0.2.0-beta.1` said the version was never published. The registry says otherwise: `npm view pi-async-shell time` carries `0.2.0-beta.1` at 2026-11-20T08:28:53Z, and its tarball still downloads. The staged upload reported itself wedged, and the version was published minutes after the `0.0.0-stage` placeholder that the staged flow leaves behind.
- `shell_start` and `shell_await` put their note in structured content as well as in the text result. A `codemode` script reads `structuredContent`, so a clamped `waitMs` or `inlineSettleMs`, and the end-the-turn guidance after a full-length wait, never reached it: the wait looked bounded for no stated reason, and the instruction that follows a full-length wait was lost.
- A settle that `shell_await` reports is no longer announced a second time, including while the call still waits on another handle. The settle reaches the completion channel before the await can observe it, so every awaited run also produced a completion message, and a caller that already read the outcome paid for the same result twice. A wait now claims the ids it reports before it waits, which holds their records instead of announcing them: the call consumes the terminal outcomes it delivers, and hands anything it did not report back to the completion channel. An aborted call claims nothing, because its outcome may never reach the model, and a workspace record that an await consumed is no longer surfaced at the next `session_start`.
- A `pty` command keeps the signal dispositions it started with. `script(1)` now runs in the foreground of the wrapper, so SIGINT and SIGQUIT are no longer `SIG_IGN` inside the recorded terminal. POSIX sets them to ignored in the child of an asynchronous list and a non-interactive shell cannot reset what it inherited as ignored: on a host whose `/bin/sh` is `dash`, which is Debian and Ubuntu, `^C` reached the line discipline and the recording but never the foreground process group, and a graceful cancel could only wait out `graceMs` and escalate. Only the owner watcher is asynchronous now, it stops on SIGKILL rather than on the signal that means owner loss, and the wrapper traps SIGTERM so a group signal cannot take it down before it seals `exit.json`.
- A `pty` starts in a workspace whose path contains a space. The launcher path travels in `PI_ASYNC_SHELL_EXEC_DIR` instead of being pasted unquoted into `script -c`.
- `shell_read` and `shell_await` agree on what a `pty` records. `stderr` used to name an empty file: a read returned nothing and a pattern wait spent its whole budget on a file that cannot grow. Both map the request onto `combined` and say so in the note.
- Two `request` keys that sanitize alike stay two executions. `"build one"` and `"build/one"` both reduced to `build_one`, so the second `shell_start` returned the first handle and never ran its command while reporting success. A key the sanitizer changed now carries a digest of the exact string, and the record's tool is part of its name, so a start record cannot answer for a keystroke.
- `shell_send` `keys` accepts the spellings the documentation uses — `Ctrl+C`, `ctrl c`, `CTRL+C`, `PageUp`, `F5` — and refuses a name it does not know. An unknown name used to be written as literal text and reported as `wrote: true`, which reads as a delivered keystroke the program ignored.
- `shell_cancel` and both READMEs say "no tracked process survived" instead of "tree verified gone". The fence unions three views — environment tag, ppid tree, owned process groups — and a child that calls `setsid(2)` between scans stays out of reach, so the prose now claims exactly what the check delivers; the structured field keeps the name `verifiedGone`, and a leaked pid is still reported as a leak.
- A record write that fails inside `finalize` reports a diagnostic instead of raising an unhandled rejection. A full disk, a removed record directory or a permission change took the whole Pi process down, and with it every other execution.
- `shell_read` `mode: "grep"` and `shell_await` `until.kind: "pattern"` match a character that straddles a read chunk. The scan decodes through `StringDecoder` and the wait's delta read stops on a character boundary, so a line holding a multi-byte character is no longer invisible to a pattern that spans the boundary.
- A pattern that can backtrack catastrophically is refused before it runs. The source is limited to 512 characters and a quantifier applied to a group that already repeats is rejected. The match still runs on the main thread, so §4 of the implementation notes records this as a floor.
- `shell_cancel` `graceMs` is clamped to 30000 like every other wait, and an empty `sessions/<id>-<pid>/` directory is collected once it is older than the retention window. A process that never ran a command left its directory behind for good, and every workspace scan walked it.

### Removed

- `LogWriter`, `processTreeSize` and `allProcessCount`. The first duplicated the pipe supervisor's cap logic and had no caller; the other two had none either.
- The duplicate 250 ms log poll. The exit watcher already ran the same refresh, readiness check and UI update on the same interval.

### Security

- `.pi/async-shell` and its subdirectories are created `0700`, the stdin FIFO `0600` and the log files `0600`. `SECURITY.md` already lists another local user reading a pty recording or writing to a stdin FIFO as in scope, and the default umask did neither.

## [0.2.2] - 2026-11-23

### Fixed

- The manifest declares `pi.image`, so the [Pi package gallery](https://pi.dev/packages/pi-async-shell) shows the project icon instead of the placeholder frame. `0.2.1` shipped `docs/assets/logo.png` but never pointed the manifest at it, and the gallery reads that field alone, so the icon stayed unsynced even though the file was public. `tests/manifest.test.ts` keeps the field on an absolute `https` URL and resolves a `raw.githubusercontent.com` preview back to a file in the checkout.

## [0.2.1] - 2026-11-22

### Added

- A project icon drawn in the Earendil Works house style. `docs/assets/logo.svg` pairs the `pi.dev` Evening Blue slate (#161D27) and Tidal Blue frame (#4B607C) with the Elanor Coral Red (#F09082) stepped prompt, the Cerulean Blue (#4D9ABF) session stream and the Cream Yellow (#F1BE58) readiness block, and the 62%/38% active stripe reproduces `pi.dev`'s `--active-stripe`. `docs/assets/logo-glyph.svg` is the frameless tri-color variant, `docs/assets/favicon.svg` follows the `pi.dev` `prefers-color-scheme` monochrome convention, and `docs/assets/logo.png` is the 512px export. Both READMEs now open with the icon, matching the `earendil-works/pi` layout.

## [0.2.0] - 2026-11-22

The version number stops being a prerelease, so npm's `latest` points at it and tooling treats it as a normal release. The project is still pre-1.0: a minor version may change the API, and the README says so.

### Added

- `shell_read` accepts `mode: "all"` as a bounded head read (2000 lines / 50 KiB) with paging guidance in the note.
- Pipeline commands record `exitSource`: `pipefail` on bash-like shells, `last-command` on the POSIX fallback. Completion messages and await results include exit codes and bounded output excerpts.
- A documentation toolchain. `scripts/check-docs.mjs` checks the cross-references, the bilingual mirror, the frontmatter version, the `Evidence:` test titles and every tool name, and it needs nothing but Node. Vale enforces the retired vocabulary of `00-terminology.md` section 10, lychee checks relative links and anchors, and both run in a separate CI job.
- `docs/adr/` holds decisions in MADR format, `docs/rfcs/` holds proposals, and `spec/handle-lifecycle.qnt` models the completion and promotion contract in Quint. ADR 0001 to 0004 backfill the decisions the design series had been carrying as history.
- The design series opens with frontmatter naming the version it applies to and the sources it tracks, and `tests/properties.test.ts` adds property tests over the ANSI stripper, the screen model and the log reader. `fast-check` is a devDependency.

### Changed

- `CONTRIBUTING.md` requires [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/). The commits before it were reworded to match, which changes their hashes without changing a single tree.
- `pnpm verify` now runs the document contract check after the test suite. `pnpm run docs` adds the two gates that need a binary, and CI runs all three as its own job.
- `docs/design/03-execution-model-and-primitives.md` documents `shell_read` `mode: "all"`, which the runtime has accepted since this release, and `docs/design/04-runtime-architecture.md` names `carrier` as code and calls the absent `shell_start` parameter a readiness option.

### Fixed

- `shell_await.waitMs` and `shell_start.inlineSettleMs` accept values above their practical caps and clamp them in the handler with a visible note instead of failing schema validation.
- Bash-like shells launch pipeline commands with `set -o pipefail`, so a failing stage no longer hides behind a successful `tail`.
- An aborted inline-settle call no longer consumes the completion; the notification channel still reports the execution.
- The publish workflow treats a version the registry already has as done. Rewriting the history moved `v0.2.0-beta.3` to the reworded commit without changing a tree, GitHub reported the re-push as a new tag event, and npm answered the second upload of that version with a 403, so the release run went red for a release that had already shipped. The job now reads the version from the registry over HTTPS, which no credential can hide, and uploads only when the version is absent.

### Security

- The design survey cites `~` rather than an absolute home path, and the benchmark resolves Pi's global package store from the home directory, with `PI_GLOBAL_NODE_MODULES` as the override. Both had published a local account name, in the docs and in the history that carried them, and that history is rewritten.

## [0.2.0-beta.3] - 2026-11-20

### Changed

- `publishConfig.tag` is gone. npm honoured it while pnpm ignored it, so a manual `npm publish` went to `beta` and a `pnpm publish` went to `latest`. npm now refuses a prerelease without an explicit `--tag`, which is the honest failure; the release workflow always passes one.

## [0.2.0-beta.2] - 2026-11-20

### Added

- `PI_ASYNC_SHELL_COALESCE_MS` sets the window in which settles merge into one completion message. The default stays 150 ms; `0` sends every settle on its own.
- `shell_start inlineSettleMs` (default `1000`). A command that settles inside the window returns its status, exit code and output tail in the start call itself, so a fast command costs one tool round trip instead of two and no `shell_await` follows. The settle is then not announced again as a completion message. A command that outlives the window keeps the handle it always returned and still announces its own completion. `0` restores the return-immediately behaviour. A trivial `pipe` command settles in about 50ms and a `pty` one in about 260ms in the end-to-end suite.
- `shell_start delivery: "steer" | "settle"`. A completion that lands while the agent is running is steered in before the next LLM call; `settle` holds it for the settle boundary.
- CONTRIBUTING.md, CODE_OF_CONDUCT.md, SECURITY.md, issue and pull request templates, a CI workflow, and .editorconfig.
- `typescript`, `@types/node` and the three Pi host packages as pinned devDependencies. `pnpm install` now builds the whole toolchain, so `pnpm typecheck` and `pnpm test` no longer depend on a global `tsc`, a Pi installation or the `NODE_PATH` Pi exports.
- .node-version and .nvmrc, both pinning 22.19.0, the floor `engines` declares.
- .gitattributes, normalizing line endings and marking the generated lockfiles and benchmark results.
- A `prepublishOnly` script that runs `pnpm verify` before a publish.
- A CI matrix over Node.js 22.19.0 and the current release, plus a `pnpm pack --dry-run` step so the published file list is visible in every run.
- `engineStrict` in pnpm-workspace.yaml, which makes `engines.node` a hard install requirement instead of a warning.

### Changed

- Completion delivery steers while a run is in progress instead of holding every record for the settle boundary. The record now reaches the model before its next decision, and the prompt guidelines say so.
- The project license is MPL-2.0 instead of MIT. The change is forward-looking: releases up to and including 0.2.0-beta.1 stay MIT. Source files carry SPDX headers, and the npm tarball now ships CONTRIBUTING.md, CODE_OF_CONDUCT.md and SECURITY.md.
- pnpm replaces npm as the package manager. package.json pins pnpm 12.21.0 through packageManager, the verify script and every documented command call pnpm, and bench/vendors ships a pnpm-lock.yaml instead of a package-lock.json. pnpm-workspace.yaml turns off pnpm's pre-run dependency check, because the benchmark's symlinks would otherwise look like a stale install.
- The dev toolchain is declared instead of discovered. TypeScript 6.0.3, @types/node 22.20.5, @earendil-works/pi-coding-agent 1.5.2, @earendil-works/pi-ai 1.5.2 and typebox 1.3.27 are devDependencies locked in pnpm-lock.yaml; the host packages stay in peerDependencies with a `*` range, which is the Pi package convention.
- `tsconfig.json` turns on `checkJs`, so the shipped `src/core/pipe-supervisor.mjs` and `scripts/link-host.mjs` are type-checked. Annotating them needed no behaviour change; the supervisor's owner stream is now a local const so the narrowing survives into its callbacks.
- CI installs from the lockfile with `pnpm install --frozen-lockfile` instead of npm-installing the host packages into a temporary directory and a global TypeScript.
- `scripts/link-host.mjs` is now additive. It reports the host packages pnpm already installed, links only what is missing, and mirrors Pi's module store for the benchmark without touching a package pnpm manages. It is no longer part of the setup.
- pnpm-workspace.yaml uses `allowBuilds`. pnpm 11 removed `onlyBuiltDependencies` and `ignoredBuiltDependencies` in favour of it.

### Fixed

- `pnpm typecheck` failed from a clean checkout with `TS2688: Cannot find type definition file for 'node'`. `@types/node` was never declared; it only resolved because the dev machine's Pi installation happened to be linked into `node_modules`.
- `pnpm install` resolved the peer dependencies to whatever the registry served that day, including typebox 1.4.7 where Pi 1.5.2 ships 1.3.27. The host packages are pinned now.
- `pnpm install` failed with `ERR_PNPM_IGNORED_BUILDS` wherever pnpm's `strictDepBuilds` keeps its default of true, which includes CI. The two transitive install scripts are denied explicitly.
- `scripts/link-host.mjs` replaced packages pnpm had installed, and in a checkout with no `NODE_PATH` it could link a package to its own path. Both are fixed; the script is idempotent and skips anything the manifest declares.
- `pnpm install --dir bench/vendors` failed with `ERR_PNPM_IGNORED_BUILDS` under pnpm's default `strictDepBuilds`. The three install scripts in the vendor field are now denied explicitly in `bench/vendors/pnpm-workspace.yaml`, which leaves the benchmark environment exactly as it was when `bench/REPORT.md` was generated.
- `pnpm test` discovers the TypeScript test files on Node.js 22. `node --test tests/` matched no `.ts` files on the declared minimum version and failed with `MODULE_NOT_FOUND`; both test scripts now pass an explicit glob to the test runner, which discovers the same test files on Node.js 22.19.0 and 26.13.1.

## [0.2.0-beta.1] - 2026-11-17

_Published. This note said the opposite, and the registry disagrees: `npm view pi-async-shell time` records `0.0.0-stage` at 2026-11-20T08:25:45Z and `0.2.0-beta.1` at 2026-11-20T08:28:53Z, and the tarball still downloads. The staged upload reported itself wedged (npm/cli#9889), yet it landed three minutes after the placeholder. `0.0.0-stage` is that placeholder, 365 bytes with `"stub": true` and no code in it, not a release. `0.2.0-beta.2` followed with the same tree: the two tarballs differ only in `package.json` and `CHANGELOG.md`._

### Added

- Lossless promotion of default pipe sessions to workspace scope through detached supervisors and an explicit fd 3 release protocol.
- A single readiness marker at $PI_ASYNC_SHELL_EXEC_DIR/ready and output-pattern waits through shell_await.
- Linux and procfs guards with explicit errors on unsupported systems.
- Automatic .pi/async-shell/.gitignore creation plus startup and hourly garbage collection for expired terminal records and orphan request keys.
- Default filtering of common credentials and API-key environment variables, with explicit shell_start.env overrides.
- A bundled async-shell skill for server, test, readiness, promotion, and PTY workflows.
- Publishing metadata and a dry-run-verified npm package layout.

### Changed

- Commands use /bin/bash -c by default, falling back to /bin/sh. Ambient $SHELL no longer selects a non-POSIX command interpreter; PI_ASYNC_SHELL is the explicit override.
- Both pipe scopes use detached, file-backed logging. The pipe log cap drains surplus output without killing or blocking the command.
- shell_await waitMs now defaults to 30000 and has a maximum of 50000 to fit codemode's 60-second default budget.
- Tool schemas and prompt guidance use the smaller session/workspace contract.
- Benchmark readiness is measured through shell_await output patterns, and bench/REPORT.md is regenerated.

### Removed

- scope turn, its agent_before_settle forced cancellation, and async-shell-error continuation injection.
- `shell_start.readiness` and the turn-only `cancelOnFirstFailure` option.

### Fixed

- shell policy is included in active prompt guidelines.
- Timeout and cancellation waits now observe finalized cleanup rather than premature terminal labels or supervisor exit records.
- Promoted executions retain durable metadata and workspace adoption links.

### Security

- Long-lived children no longer inherit common LLM keys, tokens, and credential variables by default.
- The `protected-paths` extension in the local Pi configuration covers `bash` redirections. It is a local extension and never covered this package's commands, which spawn through their own supervisor.

[Unreleased]: https://github.com/Zhuocheng-Lang/pi-async-shell/compare/v0.3.2...HEAD
[0.3.2]: https://github.com/Zhuocheng-Lang/pi-async-shell/releases/tag/v0.3.2
[0.3.1]: https://github.com/Zhuocheng-Lang/pi-async-shell/releases/tag/v0.3.1
[0.3.0]: https://github.com/Zhuocheng-Lang/pi-async-shell/releases/tag/v0.3.0
[0.2.10]: https://github.com/Zhuocheng-Lang/pi-async-shell/releases/tag/v0.2.10
[0.2.9]: https://github.com/Zhuocheng-Lang/pi-async-shell/releases/tag/v0.2.9
[0.2.8]: https://github.com/Zhuocheng-Lang/pi-async-shell/releases/tag/v0.2.8
[0.2.7]: https://github.com/Zhuocheng-Lang/pi-async-shell/releases/tag/v0.2.7
[0.2.6]: https://github.com/Zhuocheng-Lang/pi-async-shell/releases/tag/v0.2.6
[0.2.5]: https://github.com/Zhuocheng-Lang/pi-async-shell/releases/tag/v0.2.5
[0.2.4]: https://github.com/Zhuocheng-Lang/pi-async-shell/releases/tag/v0.2.4
[0.2.3]: https://github.com/Zhuocheng-Lang/pi-async-shell/releases/tag/v0.2.3
[0.2.2]: https://github.com/Zhuocheng-Lang/pi-async-shell/releases/tag/v0.2.2
[0.2.1]: https://github.com/Zhuocheng-Lang/pi-async-shell/releases/tag/v0.2.1
[0.2.0]: https://github.com/Zhuocheng-Lang/pi-async-shell/releases/tag/v0.2.0
[0.2.0-beta.1]: https://github.com/Zhuocheng-Lang/pi-async-shell/releases/tag/v0.2.0-beta.1
