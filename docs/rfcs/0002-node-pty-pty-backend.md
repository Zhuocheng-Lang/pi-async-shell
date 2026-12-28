# RFC 0002. Replace the script(1) PTY wrapper with node-pty

- **Status:** Draft
- **Author:** Zhuocheng-Lang
- **Design:** `04-runtime-architecture.md` §2.2
- **Spec:** none

> Two clauses here are settled by [RFC 0004](0004-windows-platform-support.md): open
> question 1 accepts one optional native dependency, and the "Windows stays
> out of scope" clause in proposal item 5 no longer holds. The rest of this
> RFC stands.

## Problem

The `pty` binding is the only part of the runtime that cannot run on macOS.
`src/core/spawn.ts` builds a POSIX wrapper around util-linux `script(1)`:

```sh
script -q -f -e -c 'sh "$PI_ASYNC_SHELL_EXEC_DIR/pty-launcher.sh"' /dev/null
```

macOS ships a BSD `script` with a different interface. It has no `-e` exit-status
flag and no `-c` command flag, so the wrapper cannot allocate a PTY there. The
rest of the runtime is portable: `pipe` supervision, identity, containment and
the writer lock now run on Linux and macOS through the capability layer.

A concrete call sequence that fails on macOS today:

```text
1. shell_start(command: "python3 -q", binding: "pty")
2. spawnPty checks the pty capability and refuses
3. the same command with binding: "pipe" starts and is supervised
```

Keeping a platform-specific `script` wrapper also blocks Windows, where neither
`script` nor POSIX process groups exist. Phase 2 needs a different process model
regardless, but a portable PTY backend is a prerequisite for it.

## Proposal

Adopt `node-pty` as the PTY backend, behind the existing `pty` capability.

1. **A detached Node PTY supervisor owns the terminal.** Replace the
   `script(1)` wrapper with a `.mjs` supervisor that loads `node-pty`, spawns
   the configured shell, and writes `combined.log` through the existing bounded
   recording writer. The supervisor is detached and keeps the fd 3 owner watch,
   so `session` still dies with Pi and `workspace` still survives and is
   adopted. Promotion still writes `release` and does not respawn.
2. **The supervisor writes `pid.json` through the shared identity module.** It
   uses the same `processIdentity` path as `pipe-supervisor.mjs`. The shell
   wrapper and its `/proc` parsing are removed.
3. **The data path keeps its current contract.** `combined.log` remains the
   terminal recording, `stdout.log` and `ptyView.log` remain links to it,
   `pty-size` remains the geometry record, and `shell_read` / `shell_await`
   keep their current semantics. The recording cap stays a logging policy: the
   writer drains and drops, never kills.
4. **The native module is optional and explicit.** `node-pty` ships prebuilt
   binaries for Linux, macOS and Windows. The package must declare it as an
   optional dependency with a pinned version, load it only when `binding:
   "pty"` is requested, and report a capability error when no prebuilt binary
   matches the host. `pipe` must keep working when the module is absent.
5. **Windows stays out of scope.** The capability layer reports `pty: false`
   on Windows until Phase 2 replaces the process model with Job Objects,
   PowerShell and named pipes. This RFC does not change that.

The `pty` capability becomes `true` on macOS only after the new backend
passes the existing PTY suite there. Until then `spawnPty` keeps refusing with
the capability error.

## Alternatives

| Alternative | What it costs | Why it is not proposed |
|---|---|---|
| Keep `script(1)` and add a BSD wrapper | A second wrapper with different flags, signal behaviour and exit-status handling; macOS-only maintenance | It leaves Windows without a PTY path and doubles the platform-specific surface the capability layer is meant to remove. |
| `node-pty` | A native optional dependency, prebuild trust, Node ABI compatibility, and a new supervisor | It is the only option with prebuilt binaries on all three target platforms and an API that maps directly to the existing PTY contract. |
| `zigpty` | A smaller native surface, but a younger package and a different API | The ecosystem survey records it in one competitor. It has less evidence behind it than `node-pty`, and adopting it would still add a native dependency. |
| A hand-written native PTY helper | Full control over the process model | It adds a compiler toolchain, per-platform code signing and a maintenance burden the project has explicitly avoided. |

## Cost

- **A new runtime dependency.** `CONTRIBUTING.md` currently says the package
  ships no runtime dependencies. This RFC is the request to make one exception,
  scoped to an optional native module used only by `pty`.
- **Supply-chain and ABI risk.** A prebuilt binary is executable code from a
  third party. The version must be pinned and the lockfile reviewed. A Node ABI
  change can leave a host without a matching prebuild, so the failure must be a
  clear capability error, not a crash.
- **macOS packaging.** Unsigned or unnotarized native binaries can be blocked by
  Gatekeeper. The release process has to verify the prebuild on a clean macOS
  host before the capability is enabled.
- **Re-verification.** The PTY durability, signal-disposition, log-cap,
  geometry, and `ptyView` suites must pass on macOS. The `script(1)`-specific
  evidence in `docs/implementation-notes.md` §3.2, §3.3 and §3.9 has to be
  re-established for the new backend.
- **A larger published package.** Prebuilt binaries for three platforms are
  larger than a shell script. The package must not download a binary at install
  time, and `pnpm pack --dry-run` must show exactly what ships.

## Open questions

1. Does the project accept one optional native runtime dependency, or must the
   PTY backend stay dependency-free? If it must, which alternative is acceptable?
2. Should the package ship all platform prebuilds, or rely on the package
   manager's platform-specific optional dependencies? What is the offline
   install story?
3. Should the PTY supervisor reuse `pipe-supervisor.mjs` with a PTY mode, or be
   a separate `.mjs` file? Reusing it keeps one owner-watch implementation;
   separating it keeps the pipe path free of native code.
4. How should the supervisor expose stdin: keep the FIFO, or use a Unix domain
   socket / named pipe so Windows can share the design later?
5. What is the minimum macOS version and CPU architecture matrix for CI?
6. Does the `node-pty` prebuild pass the repository's supply-chain policy
   (`allowBuilds`, release-age checks, and the lockfile review)?

## Evidence

- `src/core/spawn.ts` `PTY_WRAPPER` passes util-linux `-q -f -e -c` to
  `script`. macOS `script` documents a different synopsis and has no `-e`
  or `-c` option.
- `docs/design/02-ecosystem-survey-and-value.md` records `node-pty` as the PTY
  backend of one surveyed package, and `bench/vendors/package.json` pins
  `@homebridge/node-pty-prebuilt-multiarch` for a competitor. That is evidence
  of availability, not of suitability; this RFC asks for a measured decision.
- The existing PTY suite (`tests/pty.test.ts`, `tests/pty-durability.test.ts`)
  is the acceptance gate. It already runs on Linux and is capability-gated, so
  the macOS run is the evidence the implementation must produce.
