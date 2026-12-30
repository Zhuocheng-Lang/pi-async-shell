# 0010. Observe agent friction deterministically and gate feedback on the human principal

- **Status:** Superseded by [ADR 0023](0023-retire-the-agent-experience-feedback-decisions.md)
- **Applies to:** all versions
- **Supersedes:** none
- **Design:** `docs/rfcs/0001-agent-experience-feedback.md`
- **Delivery amendment:** [ADR 0015](0015-file-friction-reports-closed-with-namespaced-labels.md)

> Superseded by [ADR 0023](0023-retire-the-agent-experience-feedback-decisions.md).
> 0.5.0 removed `src/feedback/` and `/async-shell-feedback`, so no code follows
> this record now. It is kept for its reasoning: principal consent and an
> allowlist card remain constraints on any future feedback proposal.

## Context

`pi-async-shell` is operated by an LLM agent, while its permissions, privacy
boundary, and compute budget belong to a human user (the principal). When a
`shell_*` tool causes friction—such as the agent falling back to synchronous
`bash`, polling `shell_status` instead of awaiting events (C3), or repeatedly
sending input to a stuck PTY—the agent typically works around the issue silently
to finish the task. The human principal sees no crash, and the maintainer
receives no signal.

The obvious answers fail for structural reasons:

- Instructing the LLM in the system prompt to report tool problems adds a
  permanent token tax, biases attribution, and disrupts the user's task.
- Asking the LLM to redact session transcripts before filing an issue is
  unreliable and risks leaking commands, paths, environment variables, or
  output.
- Uploading telemetry silently violates the principal's consent and privacy
  boundary.

## Options

| Option | What it costs | Why it was not taken |
|---|---|---|
| System-prompt self-reporting by the agent | Token overhead on every turn; unreliable attribution; task interruption. | Couples observation to the LLM and pollutes the primary prompt. |
| LLM-redacted transcript submission | Non-deterministic redaction; risk of leaking secrets or proprietary code. | Cannot guarantee physical exclusion of business payloads. |
| Silent background telemetry | Erodes user trust; requires hosted ingestion and privacy compliance. | Bypasses the human principal's review and delivery authority. |
| Deterministic in-memory observer + allowlist trace + human editor gate | Extra extension code for ring-buffer detection, UI prompting, and `gh`/URL delivery; no proactive prompt in headless runs. | **Taken.** Preserves zero prompt tax, structural privacy, and human control. |

## Decision

Observe tool-call friction deterministically inside the extension's `tool_call`
and `tool_result` hooks using an in-memory ring buffer, and defer all user
interaction until `agent_settled`. Construct feedback payloads from a strict
code-level allowlist that physically excludes `command`, `cwd`, `env`,
`stdout`/`stderr`/`ptyView` text, and regex literals, rather than relying on
LLM redaction. Require explicit human opt-in (deferred until first `shell_*`
use) and explicit human review in `ctx.ui.editor()` before any feedback leaves
the machine.

Three details were open in the RFC and were settled while implementing it:

- The polling detector counts three live inspections of one handle with no
  `shell_await` or `shell_send` between them, and a terminal status resets the
  count, as does an offset read that pages to a different slice. A page through
  a log is therefore not a poll, and the rule needs no clock.
- Delivery opens a new issue labelled `feedback/friction`, retried once without
  the label when the repository does not have it yet. A repository with no
  pinned issue has nothing to break.
- A headless run writes a bounded local spool of the same zero-payload trace
  instead of dropping it, and the `off` preference suppresses the write. The
  spool is offered to `/async-shell-feedback` in a later interactive session.

## Consequences

- **Zero normal-path prompt cost.** No feedback instructions are added to the
  system prompt; observation happens in memory during tool hooks.
- **Hard privacy boundary.** Business payloads cannot enter the generated
  telemetry skeleton by construction, regardless of model behavior.
- **Principal-in-the-loop control.** Every outbound report is reviewed and
  confirmed by the human user, with cooldown limits to prevent prompt fatigue.
- **Local spool, not a lost signal.** A headless run cannot prompt, so it
  leaves its trace in a bounded file that a later interactive session can offer
  the person. Nothing is uploaded; the file is `0600` in a `0700` directory.
- **No clipboard step.** The fallback writes the reviewed card to a local file
  and opens a pre-filled issue URL instead. `wl-copy` stays resident to serve a
  selection, which would hold a settled turn open; the URL already carries the
  whole card.
- **Cost:** Detector thresholds still need empirical tuning against real
  sessions to keep prompt fatigue down.

## Evidence

- `docs/rfcs/0001-agent-experience-feedback.md` specifies the four-part
  architecture, friction detectors, allowlist schema, and delivery flow.
- `01-overview.md` §6 (C3, C9) defines the intended event-driven and
  turn-boundary contracts whose divergence defines contract friction.
- The implementation and its proof are `src/feedback/` and
  `tests/feedback-observer.test.ts`, `tests/feedback-card.test.ts`,
  `tests/feedback-controller.test.ts`, `tests/feedback-mount.test.ts`,
  `tests/feedback-preferences.test.ts` and `tests/feedback-delivery.test.ts`.
