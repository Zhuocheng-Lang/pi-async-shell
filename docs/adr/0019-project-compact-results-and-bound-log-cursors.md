# 0019. Project compact views and bind log cursors to one consumer generation

- **Status:** Accepted
- **Applies to:** all versions
- **Supersedes:** none
- **Design:** `docs/design/03-execution-model-and-primitives.md` §3
- **RFC:** none

## Context

Start, wait and promote returned the full execution record, including command,
working directory, PID, log paths and byte statistics. Completion notices also
repeated paths, scope, binding and policy text. A small command therefore paid
for inspection fields on every result and every notification.

Log paging also relied on callers recomputing byte and line offsets. A shared
last-read offset would race between consumers, and a numeric offset alone could
silently read the wrong bytes after truncation or file replacement.

## Options

| Option | Cost | Decision |
|---|---|---|
| Keep returning the full handle everywhere | Every result carries fields needed only for inspection. | Reject. |
| Shorten prose but keep the full schema | The repeated structured shape remains and consumers cannot rely on a smaller contract. | Reject. |
| Return compact projections and keep the full record in inspection | Start, wait, read and completion use dedicated views; `shell_status` remains the explicit full inspection. | **Taken.** |
| Store one global read offset | Two consumers overwrite each other and restarts lose state. | Reject. |

## Decision

The internal `ShellHandle` remains the execution record. Start, wait and promote
return an `ExecutionView` with only id, name, status, exit diagnostics, and an
optional bounded output/truncation marker. `shell_status` returns full handles
with PID, paths, bytes, policy and ownership for explicit inspection.

Completion notices use the same compact fields and omit paths, scope, binding
and policy. TUI and status keep the rich `describeHandle` view.

`shell_read` accepts an optional opaque `cursor` and a per-consumer identity.
Its result carries text, truncation, range and `nextCursor`. A cursor encodes
the execution id, stream, consumer, byte position, file generation, a prefix
fingerprint and a checksum. It is resolved against the current file: another
consumer, execution or stream rejects it; truncation below the position, an
in-place roll or rewrite, and file replacement fail closed. No server-side
last-read map is used, so resolving the same token after a restart returns the
same position. `ptyView` viewports remain non-pageable (`nextByte` and `nextLine`
are absent), but return a generation-checked `nextCursor`; passing it back
validates that the recording is the same generation before replaying the
current viewport.

## Evidence

- `tests/log-cursor.test.ts` covers append, restart, per-consumer isolation,
  identity/stream binding, truncation, replacement, roll detection, checksum
tampering, ptyView generation checks and Registry integration.
- `tests/result-views.test.ts` and `tests/shell-service.test.ts` prove compact
  projections and keep full inspection behavior.
- `tests/extension-e2e.test.ts` proves a live Pi session resumes appended
  output through a cursor and keeps structured output valid.
- `bench/result-cost.ts` on the same scripted workflow measures 392 tokens in
  the Phase 4 baseline and 257 after Phase 5: tool results 264 -> 204 and the
  completion notice 128 -> 53. Raw evidence stays in ignored `bench/out/`.

## Consequences

- Direct-model transcripts lose repeated paths, PIDs and statistics; a model
  that needs them calls `shell_status`.
- Cursor tokens are longer than a raw byte offset but self-validating and
  recoverable. Callers can still use byte/line offsets for advanced reads.
- Any schema change to a projection must update the output contract tests and
  re-run the cost comparison.
