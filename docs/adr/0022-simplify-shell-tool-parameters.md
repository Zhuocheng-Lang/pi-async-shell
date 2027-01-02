# 0022. Simplify shell tool parameters and wake on command completions

- **Status:** Accepted
- **Applies to:** all versions
- **Supersedes:** parameter-preservation assumptions in RFC 0005 and the `/async-shell run` and `until.since` decisions in ADR 0016 and ADR 0020
- **Design:** `docs/design/03-execution-model-and-primitives.md` §§3–5
- **RFC:** [RFC 0005](../rfcs/0005-shell-exposure-and-contracts.md)

## Context

`shell_start` exposed three overlapping controls over completion delivery
(`notifyOnCompletion`, `triggerOnCompletion`, and `delivery`) plus an
`inlineSettleMs` duration. Callers that turned notification off also lost the
single-shot settle hold and idle wake-up, while `delivery: "settle"` competed
with steering into the next LLM call. `shell_await` carried a legacy `since`
anchor alongside opaque log cursors, `shell_read` carried `mode: "all"` as an
alias for `head`, and `/async-shell run` opted out of both the inline window and
the model wake-up even though a user-initiated command is work the user asked
Pi to report on.

## Decision

`shell_start` accepts `notify` instead of `notifyOnCompletion` and removes
`triggerOnCompletion`, `delivery`, and `inlineSettleMs` from tool input. Start
sets the internal handle fields `notifyOnCompletion`, `triggerOnCompletion: true`,
and `delivery: "steer"`, and `ShellService` always uses the fixed 1 s inline
window (`DEFAULT_INLINE_SETTLE_MS = 1000`).

`ShellAwaitParams` keeps `until.kind` `exit`, `ready`, and `output`, with `from`
Cursor on `output` and no `since`. `ShellReadParams` accepts `mode` `tail`,
`head`, `offset`, or `grep`. Full-handle output schemas (`handleSchema`) and
persisted `ShellMeta` keep `notifyOnCompletion`, `triggerOnCompletion`, and
`delivery` so status output, reload handoff, and older records stay readable.

`/async-shell run <cmd>` starts with `{ scope: "session", notify: true }`.
It therefore shares the fixed 1 s inline window and later delivers session
completions as `followUp` with a model turn when idle, or steers them when busy.
Workspace completions still do not start a turn.

## Consequences

- Callers migrate `notifyOnCompletion` to `notify`, replace `until.since` with
  a `shell_read` cursor passed as `from`, and replace `shell_read` `mode: "all"`
  with `mode: "head"`.
- Legacy persisted `delivery: "settle"` records can still be restored and held
  to the settle boundary, but new tool starts always steer.
- ADR 0016's immediate `/async-shell run` return and ADR 0020's legacy `since`
  anchor no longer describe the shipped interface.

## Evidence

`tests/extension-e2e.test.ts` asserts the tool schemas omit the removed fields
and covers inline and out-of-window delivery. `tests/shell-service.test.ts`
covers the fixed 1 s inline window, and `tests/workflow.test.ts` plus
`tests/registry.test.ts` cover Cursor-based output waits.
