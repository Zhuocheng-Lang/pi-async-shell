# 0013. Treat log growth as progress, not polling

- **Status:** Superseded by [ADR 0023](0023-retire-the-agent-experience-feedback-decisions.md)
- **Applies to:** all versions
- **Supersedes:** none
- **Design:** narrows the polling rule in `docs/adr/0010-deterministic-friction-observation-and-principal-gated-feedback.md`

> Superseded by [ADR 0023](0023-retire-the-agent-experience-feedback-decisions.md).
> The polling detector and the feedback tests named below were removed in 0.5.0.
> The record is kept for the false positive issue #3 exposed: a live log read
> that brings back new bytes is not the same behaviour as polling for exit.

## Context

ADR 0010 counted three live inspections of one handle with no await or send as
polling. Issue #3 showed the cost of treating every inspection alike: two
`shell_read` tail calls and one `shell_status` produced a definite "polling
anti-pattern" signal, while the card did not show how many calls each tool
contributed.

A live status and a log read are not evidence of the same intent. A growing log
also gives the agent new information. Calling that sequence a polling failure
confuses useful diagnosis with waiting for completion.

## Options

| Option | What it costs | Why it was not taken |
|---|---|---|
| Keep one live-inspection count | No new state. | It repeats the false positive and hides the mixed call sequence behind one tool name. |
| Suppress all mixed read/status signals | Less feedback noise. | It loses the real completion-polling sequences that use both tools. |
| Add a time threshold | A clock and a tunable delay. | The trace has no call timestamps, and a quiet build or a slow diagnostic has no universal safe interval. |
| Reset on log growth and qualify the remaining signal | One bounded byte count per handle, and false negatives when an agent polls a growing log. | **Taken.** Growth is observable evidence of progress; an unchanged sequence is still worth reviewing without claiming to know intent. |

## Decision

A non-paging `shell_read` of a live handle compares its `totalBytes` with the
last observed size. Growth resets the inspection count. A missing size is not
treated as growth. Terminal results, offset pages, awaits, sends and cancels
continue to reset the sequence.

Three remaining live inspections record `readCount` and `statusCount`
separately. Every such signal is labelled "possible polling pattern". The card
prints the two counts without retaining log text. The triggering tool remains
in the Tool column, and the first and triggering calls remain the trace
anchors.

The `shell_await` contract is unchanged. Its 50-second limit ends the wait,
not the execution.

## Consequences

- **A growing log no longer produces a polling signal.** The observer compares
  one bounded number and never keeps the content it came from.
- **A report can no longer imply certainty about intent.** Its title, summary
  and row all call the signal a possible pattern.
- **A mixed sequence is auditable.** A card can say `2 × shell_read` and
  `1 × shell_status` rather than attributing the whole episode to the last
  tool.
- **Some real polling is not reported.** Repeated reads of an actively growing
  log reset the detector. This false negative is the cost of avoiding the
  confirmed false positive.
- **Old spool entries remain readable.** Their evidence lacks the optional
  counts, so only the new qualifier appears; no migration invents counts.

## Evidence

- `tests/feedback-observer.test.ts` holds "a growing log resets both reads and
  status checks" and "mixed live inspections name each tool and stay a possible
  pattern". The second-polling-episode test also proves that counts reset.
- `tests/feedback-card.test.ts` holds "mixed inspections report possible
  polling and a count for each tool" and rejects malformed counts from an edited
  spool.
- `scripts/feedback-mutation.ts` removes log-growth reset, the two counts and
  the qualified label independently; each mutant must fail its focused test.
