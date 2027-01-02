# 0011. Anchor a friction signal to the trace rows it came from

- **Status:** Superseded by [ADR 0023](0023-retire-the-agent-experience-feedback-decisions.md)
- **Applies to:** all versions
- **Supersedes:** none
- **Design:** `docs/rfcs/0001-agent-experience-feedback.md`, `docs/adr/0010-deterministic-friction-observation-and-principal-gated-feedback.md`

> Superseded by [ADR 0023](0023-retire-the-agent-experience-feedback-decisions.md).
> The observer, trace ring buffer and `card.ts` named below were removed in
> 0.5.0. The record is kept for the defect it diagnosed in issue #2: a signal
> without its trace rows is not evidence a maintainer can check.

## Context

ADR 0010 decided to observe friction deterministically and to send a card built
from an allowlist. Its first real report — issue #2, filed from
`pi-async-shell 0.2.6` — showed that the card could state a signal and no
evidence for it:

- The signal table recorded a `shell_await` hard failure in turn 2.
- The structural trace printed the last 40 rows of a 400-row run, starting at
  row 361. Every `shell_await` in it showed `settled`. The failure was not in
  the report at all.
- 28 of those 40 rows named a tool the allowlist could not describe, printed as
  `other` with a duration and nothing else.
- The signal carried no reference to a row, so a maintainer could not tell which
  call failed even if the row had survived.

The same report also recorded a `bash` call 28.5 seconds after the failure and
labelled it "fallback to bash". Reading the session that produced it showed the
agent had guessed a handle that never existed, called `shell_status` to find the
real one, awaited that handle successfully twice, and then ran `bash` for an
unrelated documentation check. The recovery used the same tool that failed, and
the detector could not see it.

## Options

| Option | What it costs | Why it was not taken |
|---|---|---|
| Print the whole trace | Unbounded card and issue body; the URL fallback truncates it, so the evidence is still lost where it matters most. | A report whose size scales with the session is one a person stops reading. |
| Print more rows from the end | No new fields; a one-constant change. | The failure is not near the end. This is the rule that produced the bug. |
| Ask the model which rows mattered | No runtime change. | Attribution by the party being measured, and it adds a prompt. ADR 0010 rejects it for the same reason. |
| Anchor each signal to its rows and select around them | A field on `FrictionEvent`, a selection function, and a merge across incidents. | **Taken.** Bounded output, and every printed signal can be checked against the rows beside it. |
| Widen the detector's window to catch recovery | No card change. | The window is not the problem: the detector needs to know that the failing tool later succeeded, which is a state rule and not a threshold. |

## Decision

A `FrictionEvent` carries the `TraceEntry.index` values its detector fired on,
and the card selects rows from those anchors plus the end of the run, printing a
counted `⋯` row for every span it skips. A run of rows the allowlist cannot
name is folded the same way.

A `bash` call counts as evidence of a fallback only when the failure or cancel
it follows happened in the same turn and the tool that failed has not succeeded
since. The label is "bash after a shell failure or cancel", which is what the
detector observes.

A hard failure is classified into a closed-set `errorKind` from the tool's own
message, and only the enum is kept. A `shell_await` records the wait it granted,
whether it expired and how much settled, because `settled` alone cannot
distinguish a completed command from a wait that observed nothing.

## Consequences

- **A report is checkable.** The signal table names `#2`, and row 2 is printed
  with `error`. A maintainer no longer has to reconstruct the run.
- **Evidence outlives the ring.** The observer keeps 128 rows, and the run the
  report explains can be longer. A row a signal names is copied into a bounded
  side buffer (`PINNED_CAPACITY`) when the signal is recorded, so a failure at
  row 2 of a 400-row run still prints. Without that copy the anchor pointed at a
  row the trace no longer held, which is the defect this ADR exists to fix.
- **The budget stays fixed.** 40 printed lines — rows and `⋯` counts together —
  allocated to evidence first and to the end of the run second. The tail is the
  last thing dropped, so a report always says how the run ended, and a longer
  session does not produce a longer card.
- **Fewer false positives, and a narrower claim.** The fallback signal stops
  firing after a recovery, and its name no longer asserts that the agent gave up.
- **No interruption for a self-healed failure.** The signal stays for a manual
  report and opens no dialog, which is the prompt-fatigue cost ADR 0010 lists
  under its consequences.
- **A spool from 0.2.6 still renders.** A signal without anchors is pointed at
  the end of its own incident, which is the part of a run that version printed.
  An unknown field is dropped rather than repaired, as before.
- **A recovery is per tool.** The detector records one signal per tool and turn,
  and a fallback marker remembers only the most recent failure, so a report for a turn in
  which two tools fail can still cover both. Resolution looks up the tool, not
  the marker.
- **Snapshots of one session are one incident.** A headless run appends a
  snapshot of its whole trace each turn, so the merge groups entries by session
  and unites their rows by index before numbering the card. Concatenating them
  would print the same call twice and invent a chronology.
- **Cost:** one more field to keep consistent across the spool and the merge, a
  side buffer for pinned rows, and a merge step that groups, unites and
  renumbers rows when several sessions are combined.

## Evidence

- `docs/rfcs/0001-agent-experience-feedback.md` §3 lists the trace fields a card
  may carry, and the failure classification is a value from a closed set like
  every other field there.
- The selection and the folding are `selectTrace` in `src/feedback/card.ts`, and
  the tests that hold them are `tests/feedback-card.test.ts` and
  `tests/feedback-preferences.test.ts`.
- The recovery rule and the same-turn rule are in `src/feedback/observer.ts`,
  and `tests/feedback-observer.test.ts` pins both directions of each.
