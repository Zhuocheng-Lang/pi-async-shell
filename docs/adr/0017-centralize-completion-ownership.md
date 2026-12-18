# 0017. Centralize completion ownership in an Application coordinator

- **Status:** Accepted
- **Applies to:** all versions
- **Supersedes:** none
- **Design:** `docs/design/04-runtime-architecture.md` §1
- **RFC:** none

## Context

ADR 0016 moved the seven execution use cases behind ShellService but left wait
claims, the pending queue and delivery identities in the Pi Adapter. Those
rules determine whether overlapping waits, aborts and recovered executions
report an outcome once. Testing them required a host session even though none
of the rules calls a host API.

## Options

| Option | What it costs | Why it was not taken |
|---|---|---|
| Keep the Adapter maps and arrays | Every ownership change needs a Pi SDK test. | The existing behavior tests stay necessary, but they cannot explore long event sequences cheaply. |
| Move completion into the Kernel | Durable records and host delivery would share one module again. | The Kernel must remain independent of model-facing delivery. |
| Extract a CompletionCoordinator behind the existing completion port | The Adapter still owns timers and message transport. | **Taken.** It centralizes ownership without moving the supervisor or changing a tool contract. |

## Decision

`src/application/completion-coordinator.ts` implements ShellCompletionPort and
owns Unreported, Held, Pending, Consumed and Delivered states. Claims are
reference-counted per execution. Any waiter can consume an outcome; consuming
is idempotent and withdraws a queued record. Releasing the last unreporting
claim publishes a held record instead of losing it.

All state transitions pass through the pure `reduceCompletion(state, event)`
function. The reducer returns state and effects (`schedule` notifications and
selected delivery batches) separately; the coordinator applies only host
callbacks. Waiters acquire a claim through the lexical `withClaim(ids, fn)`
lease, whose `finally` releases the claim even when the callback throws. This
keeps completion sequences testable against `spec/handle-lifecycle.qnt` without
calling a host session.

The coordinator selects coalesced batches. A running-agent batch excludes
records with `delivery: "settle"`; an idle or settle-boundary batch includes
them. Host send failure restores only records that a later tool result did not
consume. The Adapter retains coalescing timers, Pi messages, TUI and lifecycle
hooks.

A reload handoff carries the live registry and coordinator. Open claims end at
the activation boundary, so their held records return to Pending. Serializable
snapshots follow the same rule and retain Consumed and Delivered identities.
Workspace recovery claims durable records through the same coordinator. The
Kernel retains `completion.json`, `meta.json` and `.surfaced` persistence.

A delivery ID is `executionId:endedAt`. It diagnoses duplicate delivery and
makes recovery idempotent within one execution. Host acceptance and local state
are not one transaction, so the system does not claim strict exactly-once
delivery after a crash.

No tool name, parameter, result schema, execution state or supervisor changes.

## Consequences

- Random event sequences can exercise settle, claim, consume, release, abort,
  delivery failure and recovery without a Pi process.
- Existing real Pi tests remain the authority for message timing and reload.
- `pnpm run spec` remains a required gate when ownership or delivery changes.

## Evidence

- `tests/completion-coordinator.test.ts` covers inline and terminal waits,
  overlapping claims, mode any, notification opt-out, coalescing, failed sends,
  workspace recovery, reload snapshots, exception-safe `withClaim` leases,
  reducer state sequences and 300 randomized event sequences.
- `tests/extension-e2e.test.ts`, `tests/reload.test.ts` and
  `tests/workspace.test.ts` preserve host and durable behavior.
- `spec/handle-lifecycle.qnt` checks the lifecycle invariants.
