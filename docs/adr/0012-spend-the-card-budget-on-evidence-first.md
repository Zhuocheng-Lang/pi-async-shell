# 0012. Spend the card's budget on evidence before the end of the run

- **Status:** Superseded by [ADR 0023](0023-retire-the-agent-experience-feedback-decisions.md)
- **Applies to:** all versions
- **Supersedes:** none
- **Design:** `docs/rfcs/0001-agent-experience-feedback.md`, `docs/adr/0011-anchor-a-friction-signal-to-its-trace-rows.md`

> Superseded by [ADR 0023](0023-retire-the-agent-experience-feedback-decisions.md).
> `src/feedback/card.ts` and its budget tests were removed in 0.5.0. The
> three-tier drop below no longer runs anywhere; it is kept as the record of
> how the card's fixed line budget traded evidence against the run tail.

## Context

ADR 0011 anchored every friction signal to the trace rows it came from and kept
the card at 40 printed lines. It left the tie-break between those two goals
unspecified, and said both things at once: the budget is "allocated to evidence
first and to the end of the run second", and "the tail is the last thing
dropped".

The second sentence is what the code implemented. It dropped the oldest selected
position without asking what that position was, so evidence went before the tail:

- A card holding four signals across a 200-row run printed rows 110 and 160 and
  the end of the run, while its signal table named `#20` and `#60`. The two
  oldest signals pointed at rows the trace had folded into a `⋯` count.
- A card holding the 16 signals one turn can produce, with anchors 12 rows
  apart, printed 3 of the 16 anchor rows.

That is the defect ADR 0011 exists to remove, one size smaller: a signal table
stating evidence the card does not show.

## Options

| Option | What it costs | Why it was not taken |
|---|---|---|
| Raise `MAX_TRACE_ROWS` | One constant. | It postpones the tie-break instead of deciding it: the next long run overflows again, and the card's size is the property that keeps it readable. |
| Keep the tail last and let anchors go | No change. | A report exists to be checked against its own signals. Trading evidence for an epilogue keeps the least load-bearing part of the card. |
| Drop the tail before any anchor | The card can stop saying how the run ended. | **Taken.** It is the reading ADR 0011 states first, and the one that keeps the table honest. |
| Mark an anchor the trace did not print | A longer cell. | **Also taken**, for the anchors that still do not fit: the table must never name a row the reader was not given. |

## Decision

The budget is spent in three tiers, oldest position first within each: the
context around a signal, then the `TRACE_TAIL_ROWS` rows from the end, then the
rows a signal names. A card therefore shows every anchor while the budget
allows, and gives up the end of the run before it gives up evidence.

An anchor that still does not fit prints as `#12 (not printed)` rather than a
bare reference. A cell holding more anchors than `MAX_ANCHOR_ROWS` ends with
`+N more` instead of truncating in silence.

## Consequences

- **The card matches its own claim.** A maintainer reads `#20` in the signal
  table and finds row 20 in the trace, or is told it is not there. The
  16-signal case `FRICTION_CAPACITY` allows now prints all 16 anchors and the
  tail within the same 40 lines.
- **A long run can lose its ending.** When signals compete for the budget, the
  last twelve rows are the first to go. That is the cost of the trade: the
  reader keeps what the signal asserted and loses the epilogue.
- **The selection has one more branch.** Three tiers and a marker instead of
  one comparison, and the selection is pinned at four anchors and at sixteen.
- **A cell cannot lie by omission.** `MAX_ANCHOR_ROWS` bounds the cell, and
  `+N more` reports what the bound hid.

## Evidence

- The three-tier drop is `selectPositions` in `src/feedback/card.ts`, and the
  marker and the cell bound are `formatAnchors` there.
- `tests/feedback-card.test.ts` holds "every signal's own row survives the
  budget before the tail does" and "a card holding every signal a turn can
  produce still prints each anchor".
- `scripts/feedback-mutation.ts` carries "the tail outlives a signal's own
  row", "an anchor cell prints every row it names" and "an anchor the trace
  does not print is named plainly", so a regression in any of the three fails
  the gate.
