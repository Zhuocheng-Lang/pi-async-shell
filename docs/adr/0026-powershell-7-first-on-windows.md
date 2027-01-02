# 0026. Make PowerShell 7 the Windows default and retire Windows PowerShell 5.x

- **Status:** Accepted
- **Applies to:** all versions
- **Supersedes:** the Git Bash-first shell choice in [RFC 0004](../rfcs/0004-windows-platform-support.md) decision 1 and its shell policy section
- **Design:** `docs/design/04-runtime-architecture.md`

## Context

RFC 0004 chose Git Bash as the phase 1 Windows command interpreter and deferred PowerShell to a
last-resort fallback. That made Windows `shell_start` a POSIX dialect that routes every command
through an MSYS bash process and relies on `PI_ASYNC_SHELL_COMMAND` plus `eval` to carry command
text. It also left the PowerShell branch with three concrete failures observed on PowerShell 7.7.1:

- `-EncodedCommand` without `-OutputFormat Text` serializes error records to stderr as CLIXML XML
  with `_x001B_` escapes, and drops parser error output entirely (exit 1 with 0 bytes on stderr).
- Appending `exit $LASTEXITCODE` aborts PowerShell pipeline formatting, so commands such as
  `Get-Process | Select-Object` produce only an empty line; default non-terminating cmdlet errors
  and `Write-Error` exit 0 (false success); upstream native pipeline failures followed by a
  succeeding native stage also exit 0; non-ASCII `Write-Output` text arrives encoded in the
  system OEM code page rather than UTF-8.
- Internal Windows CIM process queries (`win32.ts` and `win32-cim-helper.ts`) still spawned
  `powershell.exe`, the Windows PowerShell 5.x runtime, on every synchronous query and in the
  persistent warm helper.

A second constraint appeared when switching the default to `pwsh` on a machine with the Microsoft
Store build of PowerShell 7: Windows assigns package identity to processes launched from
`WindowsApps` executables (MSIX package paths and app execution aliases). Job Object `launch`
puts such a `pwsh.exe` itself into our job, but its child processes run in the package silo job
instead: measured with `windows-job-live.test.ts`, job accounting listed only `pwsh.exe`, and
`CREATE_BREAKAWAY_FROM_JOB` succeeded from a child of that `pwsh.exe`. Copying the runtime
directory outside `WindowsApps` removes package identity and restores full containment.

## Options

| Option | What it costs | Why it was not taken |
|---|---|---|
| Keep Git Bash default; only fix PowerShell arguments | Keeps MSYS path mangling and `eval` indirection on Windows; PowerShell remains second-class | Contradicts PowerShell 7-first support; leaves Windows-native tooling (cmdlets, `dotnet`, MSBuild switches, native paths) behind a POSIX translation layer |
| Run PowerShell via `pwsh -File command.ps1` with a prelude and `exit N` epilogue | `exit` aborts format flushing (loses tables); a wrapper script calling `&` or `.` changes `exit N` scope semantics, clobbers `$?`, or shifts error positions to wrapper lines | We rejected wrappers that change script `exit` scope or lose formatted output |
| Run PowerShell via `Invoke-Expression` from a short `-EncodedCommand` bootstrap with `-OutputFormat Text` | Adds fixed bootstrap parsing cost per cold process; `#requires` module directives are not enforced as file directives | Chosen: user command is not on argv, so script size has no command-line cap; `exit N` and output formatting behave correctly |
| Use raw MSIX `pwsh.exe` and disable Job Object containment | Loses kernel `TerminateJobObject` and `verifiedGone` guarantees | Only used as an explicit fallback if materializing the unpackaged runtime cache fails, with weak containment note reported honestly |
| Materialize Store MSIX PowerShell into an unpackaged per-user runtime cache | One-time local file copy per Store version (~296 MB, under one second on NVMe); cache maintenance under `%LOCALAPPDATA%` | Restores full kernel Job Object containment for Store installs without downloads, admin rights, or an MSI dependency |

## Decision

On Windows, `resolveShell` selects PowerShell 7 (`pwsh.exe`) by default, found on `PATH` or in
standard MSI, per-user MSI, WinGet Links, and Scoop locations, with `cmd.exe` as the last-resort
fallback only when no PowerShell 7 is found. Git Bash is opt-in through `PI_ASYNC_SHELL=git-bash`,
`PI_ASYNC_SHELL=bash`, or a full `bash.exe` path (still excluding WSL `bash`). `PI_ASYNC_SHELL=pwsh`
pins PowerShell 7. Windows PowerShell 5.x (`powershell.exe`) is unsupported everywhere: it is
absent from fallback candidates, rejected with `UnsupportedShellError` when named explicitly
(surfaced as a clean tool error by `ShellRegistry.start` while extension and session startup
continue), and replaced by `resolvePowerShell7` in both CIM query paths and the persistent CIM
helper (`pwsh` launched with `-EncodedCommand`, `-OutputFormat Text`, and UTF-8 console output
encoding).

For PowerShell commands, `registry` writes the user command verbatim as UTF-8 (no BOM)
`command.ps1` in the execution directory. `shellArguments` and `shellPtyArguments` pass a short
fixed-size `-EncodedCommand` bootstrap (plus `-OutputFormat Text` and `-ExecutionPolicy Bypass`)
that configures UTF-8 console/output encoding, plain-text `$PSStyle` rendering, quiet progress,
and `Standard` native argument passing, then calls
`[System.Management.Automation.Language.Parser]::ParseInput` on the file text. If parsing fails,
the bootstrap prints each error to stderr as `ParserError: <path>:<line>:<col>` with the exact
source line and a caret, and exits 1 through `$Host.SetShouldExit` without executing any user
statement. Otherwise `Invoke-Expression` runs the command followed by an epilogue that maps
last-statement `$?` and `$LASTEXITCODE` to an exit code (native non-zero codes preserved,
cmdlet/error failures mapped to 1 when appropriate) and calls `$Host.SetShouldExit` so pipeline
formatting flushes before process exit. Pipe runs include `-NonInteractive`; PTY runs omit it so
`Read-Host` works with `shell_send`. `applyPipelineStatus` marks PowerShell pipelines with
`exitSource: "pipefail"` because PowerShell `$?` is false when a pipeline stage fails.

When a selected PowerShell 7 executable lies under a `WindowsApps` directory,
`ensureUnpackagedPowerShell7` reads its real `$PSHOME` and materializes that directory into a
version-keyed cache under `%LOCALAPPDATA%\pi-async-shell\pwsh-runtime`, using a staging directory
and atomic rename with a completion marker so concurrent Pi processes share one valid copy.
Cache failures never block PowerShell 7: `ShellPolicy.jobObjectsDisabled` marks the policy and the
registry passes `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT=1` for that execution so containment reports
the truthful CIM plus `taskkill` fallback mode.

## Consequences

Windows commands and internal CIM process queries no longer depend on Windows PowerShell 5.x,
MSYS bash, or WSL. Native Windows commands, cmdlet pipelines, non-ASCII paths and output, and
interactive `Read-Host` PTY prompts work directly. Git Bash users keep explicit compatibility via
`PI_ASYNC_SHELL=git-bash` (or a `bash.exe` path); existing callers that hard-code `powershell.exe`
in `PI_ASYNC_SHELL` now fail fast with a migration message instead of running a deprecated shell.

Costs: a cold PowerShell command runs a fixed bootstrap before `Invoke-Expression` (measured
mean `spawnSync` wall time rose from 202.7 ms to 265.5 ms on the Store PowerShell 7.7.1 machine,
still well inside the 1 s inline-settle window), and a Store PowerShell installation materializes
one unpackaged cache directory per PowerShell version (~296 MB on disk, ~0.7-1.5 s once, reused
across sessions). Cache entries for superseded Store versions are left on disk rather than
deleted while old workspace processes might still load their DLLs. Preview PowerShell builds
under `Program Files\PowerShell\7-preview` are used after stable `PATH` and stable install
candidates.

## Evidence

`pnpm bench:pwsh` (`bench/powershell7.ts`) compares the pre-change `-EncodedCommand` wrapper
against `shellArguments` on the same machine (Windows 11 build 26300, Store PowerShell 7.7.1
materialized as the same unpackaged `pwsh.exe` for both sides). Legacy passed 2 of 8 behavioral
checks versus 8 of 8 for the new bootstrap: legacy reported exit 0 for default non-terminating
`Get-Item` failure (745 bytes of CLIXML versus 90 bytes of plain text), `Write-Error` (181 bytes of
CLIXML versus 18 bytes of plain text), and a pipeline whose first native stage exited 7 and last
native stage exited 0 (exit 0 versus exit 1); legacy returned 0 bytes of parser error diagnostic
(versus 190 bytes), emitted 2 bytes (no table) for `Get-Process | Select-Object` (versus 54 bytes
with the full table), and encoded `Write-Output '中文🚀测试'` as 28 bytes of non-UTF-8 output rather
than the 18-byte UTF-8 string. Legacy scripts failed with `ENAMETOOLONG` above 12,000 characters
while the new bootstrap passed every size point up to 500,000 characters (41.7x larger tested
script capacity).

Tests: `powershell7.test.ts`, `shell-policy.test.ts`, `win32.test.ts` (`default CIM helper launcher
spawns PowerShell 7 with UTF-8 script and never Windows PowerShell 5.x`), `win32-pwsh-runtime.test.ts`,
and `windows-job-live.test.ts` (all Job Object escapee, breakaway, `KILL_ON_JOB_CLOSE`, ConPTY, and
workspace adoption tests pass on the Microsoft Store PowerShell 7 default).
