# Benchmarks

## PowerShell 7 runtime comparison

Run `pnpm run bench:pwsh` (`bench/powershell7.ts`) on a host with PowerShell 7 to compare
the pre-change `-EncodedCommand` wrapper with the current script-file bootstrap. It measures
exit-code correctness, non-terminating cmdlet failures, pipeline failure detection, parser
error diagnostics, CLIXML noise, formatted table output, UTF-8 fidelity, script size capacity
and mean cold-process wall time, and fails if any current behavior regresses. It does not run
the vendor comparison field.

## Shell exposure (Phase 0)

[RFC 0005](../docs/rfcs/0005-shell-exposure-and-contracts.md) defines the candidates and the behaviour
they must preserve. These measurements do not run the vendor benchmark.

- `pnpm run surface:check` checks the shipped seven tools against ADR 0014.
- The comparison counts the provider declaration, guidelines and snippet
  separately from the codemode-only catalogue. Use the same 3,000-token
  catalogue budget and subtract the empty catalogue on the same host.
- Report the host version, PR revision, visible names, character counts and
  token counting method. Keep estimates separate from provider usage.
  Record missing data as unavailable. Do not sum mutually exclusive modes.

### Shell exposure runs

```bash
pnpm run exposure          # characters, through Pi's own codemode renderer
pnpm run exposure:sdk      # tokens from the system message Pi sends
```

`exposure:sdk` counts with the `js-tiktoken` vocabulary, installed outside the
package so no runtime dependency is added:

```bash
pnpm --dir bench/out/tokenizer add --ignore-scripts --save-exact js-tiktoken@1.0.21
```

Both compare against the same host with no shell tools, so the host's own
system prompt and the skill listing are not attributed to a candidate. The two
runs must agree about which names a candidate exposes; a disagreement means a
tool failed to register and the measurement is not a result.

### Real-provider exposure tasks

```bash
pnpm run exposure:tasks                         # 2 modes × 8 tasks × Direct/Native
pnpm run exposure:tasks --task quick --mode direct
pnpm run exposure:tasks --dry-run
```

The runner uses one configured real provider and model, fresh sessions and
identical fixtures, and alternates Direct/Native order. It records complete
session input, output and cache usage, tool discovery, retries, calls,
completion messages, elapsed time and machine-checked postconditions. Raw
transcripts and `exposure-tasks-latest.json` stay in ignored `bench/out/`.
The provider, model and any failed run remain in the report; missing usage is
unknown, never a character estimate. These runs can incur provider cost and
need existing ModelRuntime credentials for the configured provider.

### Result and notification token comparison

`node bench/result-cost.ts --extension <extension.ts> --label <name>` runs one
fixed scripted shell workflow with o200k_base tokenization and writes the
model-visible tool results and completion notice to ignored `bench/out/`. Run
it against the frozen Phase 4 source and the current source with the same
command shape to reproduce the Phase 5 reduction. Counts include only
model-visible content, not system declarations.

### Paired workflow tasks

```bash
pnpm run workflow:tasks                         # dev, suite, interactive × legacy/workflow
pnpm run workflow:tasks --task dev --repeat 2
```

The runner uses the configured real provider, fresh sessions and identical
fixtures for legacy and Phase 6 workflow prompts, alternating order. It records
shell call counts, retries, full provider usage, elapsed time, machine-checked
postconditions and tool events in ignored `bench/out/workflow-task-*.json` and
`workflow-tasks-latest.json`. Direct exposure is pinned for both sides so the
trial isolates workflow shape rather than discovery.


## Execution benchmark

`bench/REPORT.md` is generated. Do not edit it by hand; run the benchmark.

```bash
pnpm install                        # the dev toolchain, including the Pi host packages
pnpm link-host                      # mirror Pi's module store into ./node_modules
pnpm install --dir bench/vendors    # install the pinned competitor field
pnpm bench --target=0.4.0-unreleased # measure this checkout, not a published package
```

The full run writes raw data to `bench/out/results.json` and generates [REPORT.md](REPORT.md).
Quick and subset runs write `bench/out/preview.md` instead of replacing the report.
The target label identifies the intended release. It does not select or install code.

Useful flags:

| flag | effect |
|---|---|
| `--quick` | three admission samples instead of ten |
| `--only=async-shell,bg-tasks` | run a subset of the field |
| `--render-only` | render the last full report or partial preview from `results.json` |

`node bench/probe-tools.ts` is a manual probe, not a gate. It loads one
extension at a time and prints the tools and the parameter names each one
registers, which is where the capability matrix in `bench/REPORT.md` came from
rather than a package's README. With no argument it walks the field `impls.ts`
pins; with vendor directory names it probes a candidate that is not in the field
yet, which is how `pi-process-monitor` and `@alignfirst/pi-background` were
judged and dropped. The output also lands in `bench/out/tool-surface.json`.

## Comparison set

The field keeps the eight existing peers for continuity and adds
`pi-simple-background-tasks`. Its registered tools cover start, status, logs and
cancellation. The npm search for Pi background shells also surfaced
`@aoshizuku/pi-background-shell`. Its two tools start and stop jobs; reading
output requires a separate host file tool, outside this adapter comparison.
Package versions are pinned, not ranked by historical download counts.

The runner sets a temporary `PI_CODING_AGENT_DIR` shared with its producer
processes. It selects Direct mode for `pi-better-background-tasks` to avoid
installing a separate managed runtime. The results do not cover Managed mode.
A scripted turn has a 10 s budget because some headless hosts wait for all
children before settling. A timeout does not prove the HTTP server failed.

## What is measured

Every implementation is loaded alone into a real Pi SDK session and driven by
calling its registered tools directly, so model latency is out of the numbers
while the code path a model would reach stays in. `bench/adapters.ts` holds one
adapter per implementation; each parses the tool results that implementation
actually returns, and `bench/impls.ts` pins the package and version.

Two scenarios run out of process, because the question is what happens when the
parent dies: `survival` and `restart-recovery`. Their producers live in
`bench/fixtures/`.

## Things the benchmark has to do that a real session does not

These are bench-environment repairs, not favours to any implementation:

- **Theme.** Pi's interactive theme is initialised explicitly, because
  extensions that render tool output through it throw `Theme not initialized`
  in a headless SDK session and a real Pi session always has it.
- **Shell.** `SHELL` and `PI_ASYNC_SHELL` are pinned to `/bin/sh`. Without
  this, `pi-exec-command` runs commands through the ambient `$SHELL`, which on
  this machine is Nushell, and would be measured on a different language.
- **Guard.** `bench/guard.ts` catches process-level exceptions. At least two
  implementations deliver a completion callback after the session was disposed
  and Pi's loader throws on the stale context; without the guard one of them
  ends the whole run.
- **Timeouts.** Blocking calls use explicit budgets. `jobs attach` never returns in some
  states, and a benchmark that hangs is a benchmark that reports nothing.

## Limits

- All nine competitors are pinned in `bench/vendors/package.json`, including
  `pi-background-tasks`, and each one is loaded through the entry it declares
  for itself. Nothing is read from the machine's global Pi store, so the field
  no longer depends on what that machine happens to have installed.
- `pi-exec-command@0.3.10` publishes three of its own bundled packages as
  `file:../<name>` dependencies, which pnpm 11.29 and later refuse with
  `ERR_PNPM_LOCAL_SUBDEP_NOT_ALLOWED`. `bench/vendors/pnpm-workspace.yaml`
  rewrites them through `overrides` to the exact versions the tarball bundles,
  so the installed code is the same and the install is reproducible.
- `pi-shell-jobs` needs `@homebridge/node-pty-prebuilt-multiarch` for `tty: true`.
  It is in the vendor manifest for that reason. Its install script is denied in
  `bench/vendors/pnpm-workspace.yaml`, so the native binding is absent and the
  `shell-jobs` rows in `REPORT.md` were measured without it. Allowing the build
  changes what those rows measure, so flip it and regenerate the report in the
  same change.
- `pi-process-monitor` and `@alignfirst/pi-background` were probed and dropped:
  the first registers no agent-facing tool, the second only a parameterless
  `background()`. Neither can express the scenarios.
