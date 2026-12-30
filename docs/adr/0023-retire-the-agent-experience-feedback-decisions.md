# 0023. Retire the agent-experience feedback decisions

- **Status:** Accepted
- **Applies to:** all versions
- **Supersedes:** [ADR 0010](0010-deterministic-friction-observation-and-principal-gated-feedback.md), [ADR 0011](0011-anchor-a-friction-signal-to-its-trace-rows.md), [ADR 0012](0012-spend-the-card-budget-on-evidence-first.md), [ADR 0013](0013-treat-log-growth-as-progress-not-polling.md), and [ADR 0015](0015-file-friction-reports-closed-with-namespaced-labels.md)
- **Design:** `docs/design/03-execution-model-and-primitives.md` §5
- **RFC:** [RFC 0001](../rfcs/0001-agent-experience-feedback.md) (withdrawn)

## Context

RFC 0001 and ADR 0010 set out to bridge the User-Principal Split: the agent meets
friction in tool calls, while the human principal owns privacy, consent and
outbound communication. The subsystem shipped in 0.2.5 with `tool_call` and
`tool_result` observation hooks, four deterministic detectors, an allowlist card
serializer, preference and cooldown files, a local spool for headless runs,
`/async-shell-feedback` and `gh` issue delivery. ADR 0015 later amended delivery
to file issues already closed as `not planned`, labelled `friction` and
`friction/<signal>` when those labels exist, and ADR 0011, 0012 and 0013 amended
the card and its polling signal after the first two reports.

The cost was not only runtime or prompt budget. The mechanism owned 2,450 lines
under `src/feedback/`, 3,132 lines across six dedicated test files and a 469-line
mutation script gated in CI, on top of lifecycle hooks in every session and a
delivery path that ran `gh` under a user's account. What it returned in that
period was eight issues. Two early reports, #2 and #3, closed as `COMPLETED` on
2026-12-07 after producing fixes to the feedback card and detectors themselves,
not to the seven shell tool contracts. The next six reports (#15, #16, #17, #19,
#20 and #23, filed between 2026-12-14 and 2026-12-19) were each closed `NOT_PLANNED`
one to four seconds after creation by the filing policy and remain closed.

0.5.0 removed the subsystem in commit `8bc3f0e` (32 files changed, 19 insertions,
6,317 deletions) and recorded the removal in `CHANGELOG.md`. The decision records
did not follow: RFC 0001 and ADR 0010, 0011, 0012, 0013 and 0015 still say
`Accepted`, which `docs/adr/README.md` defines as "The code and `docs/design/`
follow it". Removing the code also left
`docs/adr/0013-treat-log-growth-as-progress-not-polling.md` without its former
`docs/implementation-notes.md` section target, and left the unshipped P2
paragraph in `docs/rfcs/0003-context-budget-for-tool-declarations.md` naming the
deleted local spool as its future measurement source.

## Options

| Option | What it costs | Why it was not taken |
|---|---|---|
| Keep the subsystem and its records `Accepted` | Hook interception, spool files, `gh` delivery and a mutation gate for a signal stream the maintainer closed unread | **Not taken.** The signal did not pay for the surface or the consent risk. |
| Keep the removal in code only and leave the records `Accepted` for historical interest | Nothing in runtime | `Accepted` is a statement about current code in `docs/adr/README.md`, so leaving it makes the index misdescribe the repository. |
| Move or delete the five ADR files and RFC 0001 | Breaks inbound links, commit blame context and citations in `CHANGELOG.md` | Violates the rule that a decision record is never deleted; the index already has a status column for this job. |
| Mark RFC 0001 `Rejected` and the five ADRs `Rejected` | Nothing in runtime | Inaccurate: RFC 0001 was accepted, implemented and shipped from 0.2.5 through 0.4.1. `Rejected` says it was never taken. |
| Supersede ADR 0010, 0011, 0012, 0013 and 0015 with this ADR and mark RFC 0001 `Withdrawn`, keeping every file in place | Five superseded and one withdrawn entries stay visible in the two index tables | **Taken.** Status becomes truthful, links keep resolving, and the reasoning remains readable for a future proposal. |

## Decision

The friction feedback mechanism is retired as a feature, and this ADR supersedes
ADR 0010, 0011, 0012, 0013 and 0015. RFC 0001 carries status `Withdrawn`, a status
added to the lifecycle in `docs/rfcs/README.md` for proposals that were accepted
and shipped before a later decision retired them. The removal that shipped in
0.5.0 stands as the contract: the extension registers no `/async-shell-feedback`
command, runs no friction observer on tool calls, writes no feedback preference
or spool files, and invokes no `gh` command to file or close feedback issues. The
superseded ADR files and RFC 0001 remain at their paths with their bodies kept as
written and a supersession or withdrawal note in the header; `docs/adr/README.md`
and `docs/rfcs/README.md` list their current status and link forward to this ADR.

## Consequences

A reader or tool reading the ADR and RFC indexes now sees that no active decision
authorizes feedback collection or issue filing, matching what
`docs/design/03-execution-model-and-primitives.md` §5 lists under Surfaces. The
principal-consent and allowlist lessons from ADR 0010 remain valid constraints on
any future proposal, but they are reasoning, not standing permission to build it.
Local files written by 0.2.5 through 0.4.1 under `~/.pi/agent/pi-async-shell/` or
`PI_ASYNC_SHELL_FEEDBACK_DIR` stay untouched; deleting them is the user's choice,
not a cleanup job for a later release.

The cost is five superseded ADR rows and one withdrawn RFC row kept in the
indexes and six old documents that search results can still surface; the header
notes on those six files carry the redirect to this ADR. A later change that
proposes tool-observation telemetry or automatic issue filing must open a new
RFC, show evidence about the seven shell contracts rather than about card layout,
specify consent and data flow before any `gh` call, and state what it costs to
maintain and remove.

## Evidence

Evidence: `extension-e2e.test.ts` — "a real Pi session registers no feedback command or tool observation hooks".

- Commit `8bc3f0e` (`chore(feedback): remove the friction feedback subsystem`)
  deleted `src/feedback/`, the six `tests/feedback-*.test.ts` files,
  `scripts/feedback-mutation.ts` and its CI job, and updated
  `docs/implementation-notes.md`; `CHANGELOG.md` under 0.5.0 records the removal.
- GitHub issues #2 and #3 (`COMPLETED`, closed 2026-12-07) and #15, #16, #17, #19,
  #20 and #23 (`NOT_PLANNED`, closed 1 to 4 seconds after creation, still closed)
  are the filed report trail; ADR 0011, 0012 and 0013 record what #2 and #3 changed.
