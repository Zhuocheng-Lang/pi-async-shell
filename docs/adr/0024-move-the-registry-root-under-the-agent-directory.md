# 0024. Move the registry root under the agent directory when the workspace cannot hold it

- **Status:** Accepted
- **Applies to:** all versions
- **Supersedes:** none
- **Design:** `docs/design/04-runtime-architecture.md` §7

## Context

`registryPaths` built the registry root as `<cwd>/.pi/async-shell`, and
`ensureRegistryDirs` created it when `ShellRegistry` was constructed. Pi can be
started from a working directory the user cannot write to: `C:\Windows\System32`
is the working directory of many Windows terminal shortcuts, and `C:\Program
Files`, read-only mounts and `/nix/store` play the same role elsewhere. There
`mkdirSync` fails with `EPERM` or `EACCES`, `session_start` throws before the
session has a registry, and every `shell_*` tool answers "pi-async-shell has no
active session registry; start a Pi session first" for the rest of the session.
Nothing names the working directory as the cause.

Two constraints rule out the obvious answers. A probe cannot replace catching
the failure: on Windows `fs.accessSync("C:\\Windows\\System32", W_OK)` succeeds
while `mkdirSync` returns `EPERM`, because the ACL is checked when the directory
is created, not when access is queried. And the root must stay a function of the
working directory: the writer lock, read-only observers and adoption all rely on
every process with the same working directory agreeing on one root.

## Options

| Option | What it costs | Why it was not taken |
|---|---|---|
| Probe with `fs.accessSync` and refuse early | A clear error, but the tools stay without a registry, and on Windows the probe accepts directories that cannot be written | Leaves the failure in place on the platform where it is most common |
| `os.tmpdir()` | Already used for long socket paths, so nothing new; but `/tmp` is shared on Linux and cleared on reboot | Workspace records could be read or removed by another local user or by a reboot, weaker than the privacy the user profile already has |
| Fail soft: no registry and a warning | No relocation and no new path, but the seven tools stay unusable for the session | The session can work with a moved root; it cannot work without one |
| Agent directory keyed by the working directory | State leaves the workspace; the key needs a hash because `safeSegment` can map two directories to one name; an in-process extension sees `PI_CODING_AGENT_DIR` but not `--agent-dir` or the SDK `agentDir` option | Taken |

## Decision

`registryPaths` keeps `<cwd>/.pi/async-shell` whenever `ensurePrivateDir` can
create it. When that call fails with `EPERM`, `EACCES` or `EROFS`, the root
moves to `<agent-dir>/pi-async-shell/<sanitized cwd>-<sha256 prefix>/`, where
`<agent-dir>` is `PI_CODING_AGENT_DIR` or `~/.pi/agent`. The same working
directory always maps to the same root, and `ShellRegistry` reports a moved root
through `onDiagnostic`. Every other failure, such as `ENOTDIR` when `.pi` is a
regular file, still raises.

## Consequences

- Pi works from `C:\Windows\System32`, `C:\Program Files`, read-only mounts and
  similar directories. The records for such a working directory live under the
  agent directory instead of the workspace, and the user is told where.
- Workspace-local cleanup no longer covers those records; the hourly GC does,
  and the agent directory keeps them until then.
- `registryPaths` creates the root it returns, so it is no longer a pure path
  computation.
- A later change that exposes Pi's `--agent-dir` or SDK `agentDir` to extensions
  has to re-establish how the moved root finds the agent directory.
- The key keeps 48 sanitized characters and 12 hexadecimal ones, so two working
  directories that sanitize alike still map apart and the path stays short
  enough for Windows.

## Evidence

`tests/maintenance.test.ts` — "the registry root moves under the agent
directory when the working directory cannot hold it", "the registry root stays
under a working directory that can hold it", "a registry root failure that is
not about permissions still raises", "a relocated registry root is reported as a
diagnostic". Issue #27 records the Windows failure and the `accessSync`
observation.
