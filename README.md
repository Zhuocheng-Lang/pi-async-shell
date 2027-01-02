<p align="center">
  <img alt="pi-async-shell logo" src="docs/assets/logo.svg" width="128">
</p>

# pi-async-shell

**Keep working in Pi while your commands run.** Start a dev server, ask Pi to check a route as soon as it’s ready, then leave the server running for your next question. If a test suite prints thousands of lines, Pi can pull just the failures from disk.

[简体中文](README.zh-CN.md) · [Usage guide](skills/async-shell/SKILL.md) · [Benchmarks](bench/REPORT.md)

## Try it in one Pi session

`pi-async-shell` is a beta extension for Pi 1.10.0+ on Linux, macOS, and Windows. It requires Node.js 22.24+.

On Windows, commands run through **Git Bash** with POSIX `bash` syntax and `pipefail`. WSL `bash` (`System32`, `Sysnative`, or `WindowsApps`) is excluded and never used as a fallback. PowerShell and `cmd.exe` are only a limited last-resort fallback that keeps the extension loadable. Executions run inside a Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and no breakaway rights): `pipe` commands are assigned before their first instruction runs, cancellation terminates the whole job through `TerminateJobObject`, kernel job accounting verifies `verifiedGone`, and killing the supervisor or its job broker also closes the job handles and reaps the job. `shell_cancel` reports kernel job accounting in `note`. If a broker or job cannot be created, or `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT=1` is set, Windows falls back to the CIM closure plus `taskkill /T /F` and reports `WINDOWS_CONTAINMENT_NOTE` instead, where detached descendants may survive.

```sh
pi -e npm:pi-async-shell
```

Paste this into Pi. The command simulates a test run with one failure. It needs no project files or test framework.

```text
Use shell_start to run this command:
node -e 'for(let i=1;i<=1000;i++) console.log("test",i,i===742?"FAIL":"PASS"); setTimeout(()=>process.exitCode=1,2000)'
Wait for exit with shell_await, then use shell_read in grep mode for FAIL with zero context. Show only the matching test and the exit code.
```

You should see **`test 742 FAIL` and exit code `1`**. The command fails on purpose. Pi can search the same log again for the surrounding tests without rerunning the command.

To load the extension in future sessions, run this in your terminal:

```sh
pi install npm:pi-async-shell
```

## What to ask Pi

### Check a server as soon as it’s ready

> Start the dev server in the background. Wait for its startup message, request the URL it prints, and tell me the HTTP status. Leave the server running.

Pi can watch for a message from the moment the process starts or wait for a [readiness marker](skills/async-shell/SKILL.md) after a health check. A timeout stops the wait and leaves the server running.

### Keep a long build across Pi restarts

> Keep the current build running after I close Pi. Don’t restart it. When I return to this workspace, show me where it left off.

By default, jobs survive turns and `/reload` but stop when the Pi session ends. Pi can move a running job to workspace scope without restarting it. The next Pi session in that workspace can find the job and read its logs.

### Answer an interactive prompt

> Start a Python REPL in a terminal, set x = 21, and leave it open. In my next turn, use the same interpreter to evaluate x * 2.

A real terminal (PTY) lets Pi send keystrokes and read the screen, even when a prompt has no trailing newline. PTY sessions require a working `node-pty` backend. Ordinary commands still work without it.

## When to use it instead of Bash

Pi’s built-in `bash` is a good fit for short commands with small output. Use `pi-async-shell` when Pi needs to come back to a process or read only part of its output.

| Task in the Linux benchmark | Result |
|---|---|
| Find one answer in noisy output | Pi received **244 bytes in 3 tool calls** versus **11,913 bytes in 1 call** with built-in `bash`. Both took about 2.6 seconds. |
| Recover logs after killing and restarting Pi | The workspace job retained **40 of 40 lines**. Each of the nine other extensions tested recovered 0 of 40. |

The [benchmark report](bench/REPORT.md) lists the packages, versions, and reproduction steps. It measures Pi SDK tool calls and excludes model latency.

## Tool reference

| Tool | What it does |
|---|---|
| `shell_start` | Start a command. Defaults to `scope: "session"` and `binding: "pipe"`. Choose `workspace` for persistence or `pty` for input, or combine both. |
| `shell_await` | Wait for exit, readiness, or matching output without polling. |
| `shell_read` | Search logs, read the tail, or use a cursor to fetch only new output. |
| `shell_send` | Send text or keys such as Enter and Ctrl+C to a PTY. |
| `shell_promote` | Move a live session job to workspace scope. |
| `shell_status` | List jobs or inspect one job by ID. |
| `shell_cancel` | Stop a job and check whether any tracked processes remain. |

`shell_start` is always declared directly. In default mode, the other six tools also stay directly declared unless `tool_search` is active in your Pi settings; when `tool_search` is active, they sit behind `tool_search` under the `jobs` namespace and load on search. In `codemode.mode: "only"` with `codemode` active, Pi lists all seven in the `codemode` section for script calls.

Unknown input fields fail parameter validation instead of being silently ignored. Pass only documented parameters — for example `notify` on `shell_start`, not the removed `notifyOnCompletion` field.

Logs stay on disk under `.pi/async-shell/` in the working directory; when that directory cannot be created because the working directory is not writable, they move under the Pi agent directory and the extension shows a warning. When a log reaches its size limit, recording stops and the command keeps running. See [storage, cleanup, and limits](docs/implementation-notes.md).

[More examples](skills/async-shell/SKILL.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Maintainer guide](skills/async-shell-maintainer/SKILL.md) · [Security](SECURITY.md) · [MPL-2.0](LICENSE)
