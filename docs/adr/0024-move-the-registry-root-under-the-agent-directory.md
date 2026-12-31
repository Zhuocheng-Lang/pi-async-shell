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
`ensureRegistryDirs` fails with `EPERM`, `EACCES` or `EROFS`, `session_start`
throws before the session has a registry, and every `shell_*` tool answers
"pi-async-shell has no active session registry; start a Pi session first" for the
rest of the session. Nothing names the working directory as the cause. The same
failure follows when `<cwd>/.pi/async-shell` already exists but cannot be written
into, because a root created earlier by another principal, a deny ACL or a
read-only mount leaves `mkdirSync` successful and the first real write failing.

Three constraints rule out the obvious answers. A probe cannot replace catching
the failure: on Windows `fs.accessSync("C:\\Windows\\System32", W_OK)` succeeds
while `mkdirSync` returns `EPERM`, because the ACL is checked when the directory
is created, not when access is queried. The root must stay a function of the
working directory: the writer lock, read-only observers and adoption all rely on
every process with the same working directory agreeing on one root, and
`tests/fixtures/lock-contender.ts` computes that root independently. And
writability changes between launches: a non-elevated terminal and an elevated one
in the same `C:\Windows\System32` must not end up on two roots, or both consider
themselves the single workspace writer.

## Options

| Option | What it costs | Why it was not taken |
|---|---|---|
| Probe with `fs.accessSync` and refuse early | A clear error, but the tools stay without a registry, and on Windows the probe accepts directories that cannot be written | Leaves the failure in place on the platform where it is most common |
| `os.tmpdir()` | Already used for long socket paths, so nothing new; but `/tmp` is shared on Linux and cleared on reboot | Workspace records could be read or removed by another local user or by a reboot, weaker than the privacy the user profile already has |
| Fail soft: no registry and a warning | No relocation and no new path, but the seven tools stay unusable for the session | The session can work with a moved root; it cannot work without one |
| Agent directory keyed by the working directory, chosen fresh on every launch | State leaves the workspace | A working directory that becomes writable again would split one working directory across two roots and two workspace locks |
| Agent directory keyed by the working directory, sticky once created | State leaves the workspace; the key needs a hash because `safeSegment` can map two directories to one name; an SDK `agentDir` option that bypasses `PI_CODING_AGENT_DIR` is invisible to an in-process extension, while `--agent-dir` is visible because Pi sets `PI_CODING_AGENT_DIR` and `getAgentDir()` reads it | Taken |

## Decision

Path computation stays pure. `registryPaths(cwd, sessionId, pid, agentDir)`
computes the preferred root `<cwd>/.pi/async-shell` and the fallback root
`<agent-dir>/pi-async-shell/<sanitized cwd>-<sha256 prefix>/`, returns the
fallback-rooted paths when a completed relocation exists at the fallback root
and the preferred-rooted paths otherwise, and never creates, changes or writes
anything. The initialized `requests` directory under the fallback root — the
last directory `ensureRegistryDirs` creates — is the sticky marker. Only a
completed relocation leaves that marker, so a working directory whose move was
interrupted partway through is not pinned to the fallback root, and a working
directory that never relocated writes nothing under the agent directory. Every
process that resolves the same working directory with the same agent directory
agrees on the root, before and after the working directory becomes writable.

`initializeRegistry` owns the choice at construction. It runs the full
`ensureRegistryDirs` on the preferred-rooted paths and, when that fails with
`EPERM`, `EACCES` or `EROFS`, runs `ensureRegistryDirs` on the fallback-rooted
paths and reports the move through `onDiagnostic` once that succeeded. Any other
failure, such as `ENOTDIR` when `.pi` is a regular file, raises immediately
without relocating. When the fallback also fails with a permission error, the
error names both roots and keeps the fallback failure as `cause`.

The agent directory comes from `RegistryOptions.agentDir` first, else from
`env.PI_CODING_AGENT_DIR` with Pi's rule (`~`, `~/` and, on Windows, `~\` expand
to the home directory), else `~/.pi/agent`. The adapter passes `getAgentDir()` at
each `session_start`, so `--agent-dir` and `PI_CODING_AGENT_DIR` reach the
registry the same way Pi resolves them. Explicit `agentDir` values passed to
`fallbackRegistryRoot` (and so to `registryPaths` and `initializeRegistry`) go
through the same `expandAgentDir` rule.

## Consequences

- Pi works from `C:\Windows\System32`, `C:\Program Files`, read-only mounts and
  similar directories, and the records for such a working directory live under
  the agent directory instead of the workspace. The user is told where, both when
  the registry moves and when a later session reuses the moved root.
- The move is sticky. Once a relocation has completed at the fallback root, later
  sessions of the same working directory stay on it even after the working
  directory becomes writable, so a non-elevated and an elevated terminal in
  `C:\Windows\System32` share one root and one workspace lock. Deleting the
  fallback root is what returns the working directory to `<cwd>/.pi/async-shell`.
- The reverse direction is not covered. A working directory that started on the
  preferred root and then loses write access, while an older session still holds
  the preferred root's workspace lock, sends the new session to the fallback root
  with a diagnostic; the two sessions cannot see each other's lock or records
  until the older session exits, and later sessions converge on the fallback
  root.
- Garbage collection only covers the root a session resolves to. Records under a
  root that no session resolves to any more, such as the preferred root after a
  relocation, stay until a session resolves to that root again.
- `registryPaths` reads the filesystem to test the marker but never writes, so
  `tests/fixtures/lock-contender.ts` sees the parent's root when it receives the
  parent's agent directory, and a caller that wants directories created calls
  `ensureRegistryDirs` or constructs a registry.
- An SDK host that sets `agentDir` without `PI_CODING_AGENT_DIR` keeps its own
  agent directory, while the fallback root lands under `~/.pi/agent`, because
  `getAgentDir()` reads the environment. A later change that exposes the SDK
  option to extensions has to re-establish how the adapter finds the agent
  directory.
- The key keeps 48 sanitized characters and 12 hexadecimal ones, so two working
  directories that sanitize alike still map apart and the path stays short
  enough for Windows.

## Evidence

`tests/maintenance.test.ts` — "the registry root moves under the agent directory
when the working directory cannot hold it", "the registry root stays under a
working directory that can hold it", "a registry root that already exists but
cannot be written into also moves", "a registry root whose sessions directory
cannot be written into also moves", "a registry root failure that is not about
permissions still raises", "a relocated registry root is reported as a
diagnostic", "a relocated registry root stays in use after the working directory
becomes writable", "a lock contender resolves the relocated root", "a relocated
registry records executions under its root and stays observable",
"`PI_CODING_AGENT_DIR` tilde expands like Pi's `getAgentDir()`", "an incomplete
relocated directory is not treated as a sticky registry root", "an unwritable
fallback root raises an error naming both roots", "registryPaths expands tilde in
an explicit agentDir argument". Issue #27 records the Windows failure and the
`accessSync` observation.
