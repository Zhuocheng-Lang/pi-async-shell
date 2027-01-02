# Architecture Decision Records

`docs/design/` states the design as it is now. It is not the place for a rejected
alternative, and it should not have to carry a rule only because an earlier rule
was wrong. That is what an ADR holds.

The split keeps the design series readable as a specification. A reader who wants
to know what `scope` means reads `00-terminology.md`. A reader who wants to know
why `scope` and `binding` are separate concepts reads ADR 0001.

ADR format is [MADR](https://adr.github.io/madr/), short form.

## When to write one

Write an ADR when a change does any of these:

- removes, renames or retires a term, a tool, a parameter or a document that
  older text cites;
- picks one of two designs a reader could reasonably have expected;
- contradicts a rule that `docs/design/` currently states.

A change that only adds detail to a decision already recorded belongs in the
design series. A change that is not yet decided belongs in `docs/rfcs/`.

## Status

| Status | Meaning |
|---|---|
| `Proposed` | Written and under review. No code depends on it yet. |
| `Accepted` | The code and `docs/design/` follow it. |
| `Superseded by NNNN` | Replaced. The file stays, and the link points forward. |
| `Superseded by RFC NNNN` | Replaced by a decision recorded in `docs/rfcs/`. The file stays, and the link points into the RFC series. |
| `Rejected` | Considered and not taken. The reasoning is the value. |

A decision is never deleted. Mark it superseded and record what replaced it.
Marking an ADR superseded changes its status header, a short note above
`## Context` and its index row; the Context, Options, Decision, Consequences and Evidence
below stay as written.

## Where to start

Read `docs/design/` for the design as it stands now, and use ADRs to understand
why a rule changed, including rules that later changed back. A short path through
the active architecture is
[0001](0001-split-supervision-scope-from-io-binding.md),
[0003](0003-universal-detached-pipe-supervisor.md),
[0014](0014-budget-the-model-facing-tool-declaration-surface.md),
[0017](0017-centralize-completion-ownership.md) and
[0022](0022-simplify-shell-tool-parameters.md). Superseded rows below are
history, not instructions to follow.

## Index

| ADR | Decision | Status |
|---|---|---|
| [0001](0001-split-supervision-scope-from-io-binding.md) | Split supervision scope from I/O binding, and retire `carrier` | Accepted |
| [0002](0002-retire-the-turn-scope.md) | Retire the `turn` scope and its settle-time forced kill | Accepted |
| [0003](0003-universal-detached-pipe-supervisor.md) | One detached pipe supervisor for both scopes | Accepted |
| [0004](0004-remove-the-pane-binding-and-shell-attach.md) | Remove the `pane` binding and `shell_attach` | Accepted |
| [0005](0005-pty-wrapper-foreground-signal-disposition.md) | Run `script(1)` in the foreground of the PTY wrapper | Superseded by [RFC 0004](../rfcs/0004-windows-platform-support.md) |
| [0006](0006-retire-session-promotion.md) | Retire the `to: "session"` promotion direction | Accepted |
| [0007](0007-bound-the-pty-recording-without-touching-the-process.md) | Bound a `pty` recording with a writer, not with `script(1)` | Accepted |
| [0008](0008-read-coupling-from-a-matrix.md) | Read coupling from a matrix, and split a module by change reason | Accepted |
| [0009](0009-read-change-coupling-from-the-history.md) | Read change coupling from the history, and treat an island as unproven | Accepted |
| [0010](0010-deterministic-friction-observation-and-principal-gated-feedback.md) | Observe agent friction deterministically and gate feedback on the human principal | Superseded by [ADR 0023](0023-retire-the-agent-experience-feedback-decisions.md) |
| [0011](0011-anchor-a-friction-signal-to-its-trace-rows.md) | Anchor a friction signal to the trace rows it came from | Superseded by [ADR 0023](0023-retire-the-agent-experience-feedback-decisions.md) |
| [0012](0012-spend-the-card-budget-on-evidence-first.md) | Spend the card's budget on evidence before the end of the run | Superseded by [ADR 0023](0023-retire-the-agent-experience-feedback-decisions.md) |
| [0013](0013-treat-log-growth-as-progress-not-polling.md) | Treat log growth as progress, and qualify the remaining polling signal | Superseded by [ADR 0023](0023-retire-the-agent-experience-feedback-decisions.md) |
| [0014](0014-budget-the-model-facing-tool-declaration-surface.md) | Budget the model-facing tool declaration surface, and leave result contracts intact | Accepted |
| [0015](0015-file-friction-reports-closed-with-namespaced-labels.md) | File friction reports closed with namespaced labels | Superseded by [ADR 0023](0023-retire-the-agent-experience-feedback-decisions.md) |
| [0016](0016-extract-the-execution-application.md) | Extract the execution Application without moving completion delivery | Accepted |
| [0017](0017-centralize-completion-ownership.md) | Centralize completion ownership in an Application coordinator | Accepted |
| [0018](0018-select-exposure-by-measured-task-cost.md) | Select exposure by the host mode's measured task cost | Accepted |
| [0019](0019-project-compact-results-and-bound-log-cursors.md) | Project compact results and bind log cursors to one consumer generation | Accepted |
| [0020](0020-declare-start-readiness-and-unify-wait-conditions.md) | Declare readiness at start and unify wait conditions | Accepted |
| [0021](0021-gate-deferred-exposure-on-active-tool-search.md) | Gate deferred exposure on an active tool_search | Accepted |
| [0022](0022-simplify-shell-tool-parameters.md) | Simplify shell tool parameters and wake on command completions | Accepted |
| [0023](0023-retire-the-agent-experience-feedback-decisions.md) | Retire the agent-experience feedback decisions | Accepted |
| [0024](0024-move-the-registry-root-under-the-agent-directory.md) | Move the registry root under the agent directory when the workspace cannot hold it | Accepted |
| [0025](0025-contain-windows-executions-in-job-objects.md) | Contain Windows executions in kernel Job Objects through an inbox-compiled broker | Accepted |
| [0026](0026-powershell-7-first-on-windows.md) | Make PowerShell 7 the Windows default and retire Windows PowerShell 5.x | Accepted |

ADR 0001 to 0004 are backfilled. They record decisions the design series already
carries, written down as decisions so that the design no longer has to explain
its own history.

ADR 0016 and ADR 0020 stay `Accepted` for their core decisions; ADR 0022
partially supersedes them and each file names the replaced parts in its header.

ADR 0010 to 0013 and ADR 0015 governed the friction feedback subsystem, which
shipped in 0.2.5 and was removed in 0.5.0. ADR 0023 supersedes all five and
withdraws RFC 0001.
