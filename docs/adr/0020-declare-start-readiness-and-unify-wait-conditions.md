# 0020. Declare readiness at start and unify wait conditions

- **Status:** Accepted
- **Applies to:** all versions
- **Partially superseded by:** [ADR 0022](0022-simplify-shell-tool-parameters.md) (the legacy `until.since` anchor)
- **Supersedes:** none
- **Design:** `docs/design/03-execution-model-and-primitives.md` §§3.1–3.2
- **RFC:** none

## Context

A caller that started a server and then waited for its readiness line could
miss a fast line or pay an extra status cycle, and the wait API called the
condition `pattern` with a free-standing `regex` field. The roadmap asks for
readiness to be declared at start and observed from the execution's beginning,
while keeping exit, readiness and output distinct.

## Options

| Option | Trade-off | Decision |
|---|---|---|
| Keep polling status until a marker appears | Wastes calls and can race fast output. | Reject. |
| Make start block until readiness | Conflates a short start observation with the caller's wait budget. | Reject. |
| Accept `ready: {pattern, stream?}` on start, observe from spawn and record `readyAt` | Start stays non-blocking; wait remains explicit. | **Taken.** |
| Rename `pattern` wait to `output` and allow cursor/since anchors | One condition family, breaking old callers in this pre-release. | **Taken.** |

## Decision

`shell_start.ready` accepts a bounded regex and optional stream. The Registry
initializes the pattern state at spawn, scans from byte 0 on every log poll and
records the same durable `readyAt` milestone used by the marker file. It never
blocks start and never turns an early exit into readiness.

`ShellAwaitParams.until` is `{kind:"exit"}`, `{kind:"ready"}` or
`{kind:"output", pattern, stream?, from?, since?}`. `from` resolves an opaque
log Cursor to a byte offset for both byte streams and `ptyView`; for
`ptyView` it first verifies the recording generation. `since` remains a
legacy byte anchor for callers without a Cursor, and `"now"` starts at the
current end. (ADR 0022 later removes `since`; `from` with an opaque Cursor
is the remaining anchor.) Results include the awaited
`condition` and compact `ExecutionView` items with `ready:true` when a
readiness milestone exists. Wait expiry, abort and cancellation still never
terminate the execution.

## Evidence

`tests/workflow.test.ts` covers spawn-time observation without an await,
exit-before-ready, output wait from a Cursor, PTY readiness/input/screen/cursor
composition and independent `waitMs`/`timeoutSeconds` effects. The real Pi e2e
suite drives the new start and wait schemas. The Phase 6 paired workflow trial
is recorded in `.pi/v2/phase-6.md`.
