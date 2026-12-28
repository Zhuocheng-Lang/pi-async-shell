# 0016. Extract the execution Application without moving completion delivery

- **Status:** Accepted
- **Applies to:** all versions
- **Partially superseded by:** [ADR 0022](0022-simplify-shell-tool-parameters.md) (tool parameter preservation and the immediate `/async-shell run` return)
- **Supersedes:** none
- **Design:** `docs/design/04-runtime-architecture.md` §1
- **RFC:** none

## Context

The seven tool handlers mixed execution orchestration with Pi registration,
text rendering, notification state and TUI wiring. A start or wait therefore
needed a Pi SDK session even when the assertion concerned only clamping,
parameter forwarding, previews or completion claims. Moving the mature
supervisor or changing the result contracts at the same time would make a
structural regression indistinguishable from an execution regression.

## Options

| Option | What it costs | Why it was not taken |
|---|---|---|
| Keep the handlers in the extension | Execution-only cases still need a host session. | The existing characterization tests cover the host, but they cannot provide a fast Application boundary. |
| Rewrite the Kernel as part of the extraction | Supervisor, log, adoption and containment invariants move before they need to. | Those implementations already have direct process and durability evidence. |
| Extract ShellService behind structural Kernel and completion ports | The Application returns rendering facts as well as structured results, and the Adapter keeps completion state. | **Taken.** It isolates all seven use cases without changing delivery or presentation. |
| Move completion delivery in the same change | Claim ownership, coalescing and host recovery all enter the acceptance unit. | That is a separate coordination change with different race and recovery evidence. |

## Decision

`ShellService` owns start, wait, read, send, cancel, promote and status.
`ShellKernel` is the structural composition of two smaller Kernel ports:
`ShellObservationPort` (read and status) and `ShellControlPort` (start, wait,
send, cancel and promote). `ShellRegistry` satisfies the combined port, while
read-only paths in the Application depend only on `ShellObservationPort`; the
workspace lock remains the runtime guard for non-owner processes.
`ShellStartInput` adds the inline observation window to the existing start
parameters. The other operations keep their existing core parameter types.
`ShellCallContext` carries only the caller's `AbortSignal`.

Application results carry the unchanged structured result plus the facts the
Pi Adapter needs for presentation: the reported handle, inline-settle state,
output previews and wait notes. They contain no Pi tool envelope or rendered
text. `ShellCompletionPort` exposes the existing claim, consume and release
operations without transferring the pending queue, delivered set or host
notifications into the Application.

The extension remains the composition and registration entry point. It owns
schemas, structured envelopes, text formatting, completion delivery, TUI,
commands and lifecycle hooks. The Kernel keeps supervisor launch, durable
logs, execution records, platform selection and process containment. The
single-shot lifecycle wait stays a host observation with
`{ consumeSettles: false }`; it is not the tool-facing wait use case.

No tool name, default exposure, parameter schema, result schema or result
field changes in this extraction. The `/async-shell run` command keeps its
previous immediate return by passing `inlineSettleMs: 0` explicitly.
(ADR 0022 later replaces the `shell_start` parameter set and gives
`/async-shell run` the fixed inline window and completion wake-up.)

`pnpm check:layers` fails on a Pi host or Adapter import from
`src/core/` or `src/application/`, and on a Kernel import of Application.
It uses no new dependency and runs inside `pnpm verify`.

## Consequences

- Application branches run in ordinary unit tests with an in-memory Kernel.
  The same service also runs against a real `ShellRegistry` with no Pi session.
- The Adapter still has many lines because schemas and host lifecycle remain
  there by design. Its execution handlers are now composition and rendering.
- The completion port is deliberately narrow. Changing notification ownership
  requires separate concurrency and recovery evidence.
- A forbidden host dependency is a verification failure, not a convention that
  a future import can silently erode.

## Evidence

- `tests/shell-service.test.ts` covers "start preserves parameters, clamps inline settle, consumes the outcome, and returns its preview", the aborted and expired wait branches, exact delegation, "observation and control ports are separate compile-time surfaces", and "ShellService executes real Kernel use cases with no Pi session".
- `tests/layer-boundaries.test.ts` covers "Kernel and Application have no Pi host or adapter imports" and negative fixtures for host, Adapter and reverse Application dependencies.
- `tests/extension-e2e.test.ts` preserves the seven real Pi tools, structured results, notifications, commands, print/JSON settlement and reload behavior.
