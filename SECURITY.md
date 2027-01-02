# Security policy

## Supported versions

| Version | Supported |
|---|---|
| 0.2.x (beta) | Yes |
| < 0.2 | No |

The package is in beta. Fixes land in the latest published release; older releases do not receive backports.

## Report a vulnerability

Report privately through GitHub: open the **Security** tab of the repository and choose **Report a vulnerability**. If you cannot use GitHub, write to 2435060515@usst.edu.cn.

Do not open a public issue for a suspected vulnerability.

Please include:

- the pi-async-shell version, the Pi version, and the distribution and kernel;
- the tool calls or settings that trigger the problem, with secrets removed;
- what an attacker gains: which files, processes or credentials become reachable;
- whether the problem survives a restart, and whether it needs `scope: "workspace"` or `binding: "pty"`.

Expect an acknowledgement within 7 days and an assessment within 30 days. This is a single-maintainer project, so those are best-effort targets, not a service commitment. A fix ships as a new version with an entry under Security in `CHANGELOG.md`, and reporters are credited unless they ask otherwise.

## What this project does and does not protect

pi-async-shell runs commands with the permissions of the user who started Pi. It is an execution supervisor, not a sandbox. The following are documented limits, not vulnerabilities:

- **The environment filter is not a boundary.** Common credential variable names (`*_API_KEY`, `*_SECRET_KEY`, `*_ACCESS_TOKEN` and similar) are dropped before spawn, but a command can still read files, reach the network, or inspect processes it can see. `shell_start.env` bypasses the filter by design.
- **Cancellation is not rollback.** A cancelled command keeps whatever it already wrote to disk or to a remote system.
- **Runtime state is plaintext on disk.** `.pi/async-shell/` holds full command output, including anything a command printed. The extension writes a local `.gitignore` containing `*`, which prevents an accidental commit, not a reader. When the working directory cannot hold that directory, the same plaintext records live under the Pi agent directory instead (the host's `getAgentDir()`, else `PI_CODING_AGENT_DIR`, by default `~/.pi/agent`, under `pi-async-shell/`), where the same limits apply.
- **Workspace executions outlive Pi.** A `scope: "workspace"` execution keeps running after Pi exits, by design, and a later Pi process can adopt it.
- **Windows Job Objects contain process lifetime, not permissions.** Windows containment is Job Object first (`capabilitiesFor("win32").jobObjects` is true) while keeping `signals: false` and `procfs: false`. Each supervisor-owned job is named `Local\pi-async-shell-<32 lowercase hex characters>` and carries a protected DACL granting Generic All only to the current user SID (`D:P(A;;GA;;;<SID>)`). The broker sets `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and `JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION` and leaves `JOB_OBJECT_LIMIT_BREAKAWAY_OK` and `JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK` clear, so the kernel rejects `CREATE_BREAKAWAY_FROM_JOB`. `pipe` commands are created `CREATE_SUSPENDED`, assigned to the job and verified with `IsProcessInJob` before `ResumeThread`, with only their three standard handles inherited; `pty` ConPTY shells are assigned over an already-connected broker pipe before `supervisor-ready.json` is written. Cancellation and timeout call `TerminateJobObject` and verify `ActiveProcesses` (with `JobObjectBasicProcessIdList` for surviving PIDs), and `shell_cancel` reports `WINDOWS_JOB_CONTAINMENT_NOTE`. Because the broker holds job handles and reads commands on its stdin pipe, hard-killing the supervisor closes broker stdin (closing job handles), and hard-killing the broker closes its handles in the kernel; either way `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` terminates every process in the job. This is process-tree containment, not a sandbox: contained processes keep the user token and can still read files, use the network, and access whatever that token allows. A `pty` root is assigned after `CreateProcess` returns because `node-pty` does not expose a suspended creation flag to JavaScript, so a child created before that assignment would be outside the job. When broker compilation, job creation, or assignment fails, when a broker times out, or when `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT=1` is set, Windows falls back to CIM ppid closure plus `taskkill /T /F` and reports `WINDOWS_CONTAINMENT_NOTE` (detached descendants may survive), and rootless cancellations without a confirmed exit or verified empty job do not report `verifiedGone`. Lock acquisition still fails closed (`owned: false`) when CIM liveness is `unknown`, and a failed CIM refresh never confirms a non-empty tracked fallback tree is gone. Git Bash commands are passed through `PI_ASYNC_SHELL_COMMAND` and unset inside the runner before evaluation so long scripts do not sit in command-line quoting.
- **Windows `chmod` modes are not ACL isolation, and local broker compilation trusts the user profile.** On Windows, POSIX mode bits such as `chmod 0o700` or `0o600` do not change NTFS ACLs and do not by themselves stop another local user from reading `.pi/async-shell/` recordings or `containment.json` or writing to a `\\.\pipe\pi-async-shell-...` named pipe. Local-user isolation on Windows comes from Windows ACLs (such as per-user profile and temp directory ACLs and default named-pipe security), not POSIX modes; recordings get no custom NTFS ACL, whereas each Job Object gets the protected per-user DACL above. The broker talks to its supervisor only over private stdio pipes (no listening socket), refuses any job name outside `Local\pi-async-shell-<32 lowercase hex>`, and never lets a command inherit the job handle. On first use per source hash, supervisors compile the shipped C# source with Microsoft's inbox `%WINDIR%\Microsoft.NET\Framework(64)\v4.0.30319\csc.exe` into `%LOCALAPPDATA%\pi-async-shell\job-broker\` (or a temp fallback). Nothing is downloaded and no install script runs, but another process already running as the same local user can modify that cache directory, just as it can modify the user profile or installed packages.
- **This package ships no path guard.** A `protected-paths` extension installed in the local Pi configuration blocks obvious writes to `.env*`, `.git/`, `.jj/`, `node_modules/` and `~/.ssh/` for the `write`, `edit` and `bash` tools. It does not see `shell_start` commands or `shell_send` input, because those go through this package's own spawn path. Nothing here is an enforced boundary either way.

## In scope

Reports are most useful when they describe one of these:

- a command that receives a credential variable the filter claims to remove, without an explicit `shell_start.env` entry;
- a handle that is adopted, cancelled or garbage-collected across a PID reuse and acts on the wrong process;
- a log, IPC endpoint or record path that can be made to read or write outside `.pi/async-shell/`;
- a PTY socket or recording that another local user can read or write;
- a tool argument that reaches a shell, a path or a log without the documented quoting or validation;
- on Windows, a log directory, recording, job name or named pipe whose effective ACL or security descriptor grants another local user access beyond what the host's default per-user Windows ACLs already grant (POSIX `0o700` mode bits themselves are not an ACL); also a command process that is reported as a member of a verified Job Object, or admitted through breakaway allowed by this package, yet survives a cancellation reported as `verifiedGone: true` without an honest fallback note.
