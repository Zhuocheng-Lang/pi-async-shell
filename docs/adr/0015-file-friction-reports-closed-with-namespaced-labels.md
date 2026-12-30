# 0015. File friction reports closed with namespaced labels

- **Status:** Superseded by [ADR 0023](0023-retire-the-agent-experience-feedback-decisions.md)
- **Applies to:** 0.3.1
- **Amends:** the delivery choice in ADR 0010 and RFC 0001
- **Design:** `docs/implementation-notes.md` section 7

> Superseded by [ADR 0023](0023-retire-the-agent-experience-feedback-decisions.md).
> `src/feedback/delivery.ts` and its tests were removed in 0.5.0, and section 7
> of `docs/implementation-notes.md` now covers a different topic. The record is
> kept for the filing experiment itself: six reports filed under this policy
> were all closed `not planned` one to four seconds after creation.

## Context

The first delivery rule created one open issue per reviewed report and put every
human-readable signal name in its title. The reports stayed searchable, but the
open backlog grew even when the sequence needed no maintainer action. The title
also duplicated the signal table and became difficult to scan. The original
`feedback/friction` label did not exist in the repository, so the unlabelled
fallback was the path real reports took.

GitHub has no nested label type. A single collector issue would reduce the open
backlog to one, but GitHub labels attach to issues, not comments, so each report
would lose its own machine-readable signal classification.

## Options

| Option | What it costs | Why it was not taken |
|---|---|---|
| Keep one open issue per report | The default backlog continues to grow; long titles remain noisy. | Labels alone do not reduce the open issue count. |
| Append reports to one collector issue | One open issue; per-report labels are impossible because comments cannot carry labels. | Signal filtering would depend on prose rather than repository metadata. |
| File each report closed with a parent label and signal sublabels | Two `gh` calls on the normal path, and a maintainer must review closed reports or reopen one deliberately. | **Taken.** Each report keeps its own metadata without entering the default open backlog. |

## Decision

Use the constant title `friction report`. Attach `friction` plus these labels,
deduplicated in `FRICTION_KINDS` order:

| Signal | Label |
|---|---|
| Hard failure | `friction/hard-failure` |
| Bash after failure or cancel | `friction/bash-fallback` |
| Possible polling | `friction/polling` |
| PTY blindness | `friction/pty-blindness` |

Create the reviewed issue with every applicable label, retry creation once
without labels if the repository rejects them, and then close the new issue with
reason `not planned`. A close failure returns the created issue with
`closed: false`; delivery never repeats creation or converts that outcome into a
local fallback. A successful create whose output names no numeric issue URL also
returns `closed: false`, because closing an unidentified issue would be unsafe.

The human editor gate and the zero-payload card do not change. The prefilled URL
is a manual fallback and cannot preset the closed state. Closed does not mean
fixed: a maintainer reviews the label feed and reopens reports that need work.

The close runs on its own deadline, shorter than creation's. Closing one issue
is a single API call, and the report is already filed when it starts, so a hung
close must not add a second full timeout to the settled turn.

### Repository setup

The five labels are repository state, not code: `gh issue create` refuses a
label the repository does not have, and an unlabelled report is invisible to
`label:friction`. Create them once, from any clone:

```sh
gh label create friction --description "Reviewed friction reports; closed by default to keep the open backlog quiet" --color 6E7781
gh label create friction/hard-failure --description "Friction signal: a shell tool returned a hard failure" --color B60205
gh label create friction/bash-fallback --description "Friction signal: bash followed a shell failure or cancel" --color D4A72C
gh label create friction/polling --description "Friction signal: repeated live inspections may be polling" --color 1D76DB
gh label create friction/pty-blindness --description "Friction signal: repeated sends left the PTY screen unchanged" --color 8250DF
```

`gh label list --repo Zhuocheng-Lang/pi-async-shell` shows whether they exist.
Rename or recolor them only together with this table and `FRICTION_ISSUE_LABELS`.

## Consequences

- New reports stay out of the default open issue list while remaining searchable
  by `label:friction` and one or more signal labels.
- Signal names stay in the prompt and card, not in the issue title.
- A normal labelled report costs one create call and one close call. An
  unlabelled creation retry adds one more create call.
- The labels must exist before a report is filed, and a missing one costs the
  report its signal metadata rather than its filing: creation retries without
  labels and the report is still closed.
- GitHub still sends its usual issue creation notifications. This decision
  reduces backlog noise, not repository events.
- Closed reports can be overlooked unless the maintainer reviews them; that is
  the deliberate cost of keeping the open backlog quiet.

## Evidence

- `tests/feedback-card.test.ts` checks the short title, label order, deduplication,
  and multi-label fallback URL.
- `tests/feedback-delivery.test.ts` checks separate label arguments, create plus
  close, the close deadline, the unlabelled retry, and a close failure without
  duplicate creation.
- `tests/feedback-controller.test.ts` checks the labels selected from real
  observations and the warning when the created issue remains open.
- GitHub CLI documents `gh issue close --reason "not planned"`; `gh issue create`
  has no closed-state flag, so creation and closing are separate operations.
