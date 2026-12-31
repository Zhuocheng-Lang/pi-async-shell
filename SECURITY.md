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
- **Windows containment verifies observed processes only.** Windows Phase 1 is supported (`win32` is in `package.json` `os` and `assertSupported("win32")` succeeds) using Git Bash command transport. Windows cancellation has `signals: false` and no POSIX process groups, environment tags, or Job Objects. It follows the CIM parent/child closure and runs `taskkill /T /F` on observed roots, so a detached descendant or a process outside the observed ppid closure can survive. `shell_cancel` names this weaker guarantee in `note`, and rootless cancellations without a confirmed exit do not report `verifiedGone`. Lock acquisition fails closed (`owned: false`) when CIM liveness is `unknown`, and a failed CIM refresh never confirms a non-empty tracked tree is gone. Git Bash commands are passed through `PI_ASYNC_SHELL_COMMAND` and unset inside the runner before evaluation so long scripts do not sit in command-line quoting.
- **Windows `chmod` modes are not ACL isolation.** On Windows, POSIX mode bits such as `chmod 0o700` or `0o600` do not change NTFS ACLs and do not by themselves stop another local user from reading `.pi/async-shell/` recordings or writing to a `\\.\pipe\pi-async-shell-...` named pipe. Local-user isolation on Windows comes from Windows ACLs (such as per-user profile and temp directory ACLs and default named-pipe security), not POSIX modes. Phase 1 does not apply custom Windows ACLs or Job Objects.
- **This package ships no path guard.** A `protected-paths` extension installed in the local Pi configuration blocks obvious writes to `.env*`, `.git/`, `.jj/`, `node_modules/` and `~/.ssh/` for the `write`, `edit` and `bash` tools. It does not see `shell_start` commands or `shell_send` input, because those go through this package's own spawn path. Nothing here is an enforced boundary either way.

## In scope

Reports are most useful when they describe one of these:

- a command that receives a credential variable the filter claims to remove, without an explicit `shell_start.env` entry;
- a handle that is adopted, cancelled or garbage-collected across a PID reuse and acts on the wrong process;
- a log, IPC endpoint or record path that can be made to read or write outside `.pi/async-shell/`;
- a PTY socket or recording that another local user can read or write;
- a tool argument that reaches a shell, a path or a log without the documented quoting or validation;
- on Windows, a log directory, recording or named pipe whose effective ACL or security descriptor grants another local user read or write access beyond what the host's default per-user Windows ACLs already grant (POSIX `0o700` mode bits themselves are not an ACL).
