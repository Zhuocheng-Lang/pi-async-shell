# RFC 0001. Agent experience feedback via deterministic friction observation

- **Status:** Withdrawn
- **Author:** Zhuocheng-Lang
- **Design:** new
- **Spec:** none
- **Withdrawn by:** [ADR 0023](../adr/0023-retire-the-agent-experience-feedback-decisions.md)

> Withdrawn by [ADR 0023](../adr/0023-retire-the-agent-experience-feedback-decisions.md).
> This proposal shipped in 0.2.5 and was removed in 0.5.0. The text below is the
> proposal as accepted, including test and source paths that no longer exist.

## Problem

`pi-async-shell` is consumed directly by an LLM agent, while its permissions,
privacy boundary, and compute budget belong to a human principal. This
**User-Principal Split** creates an observability blind spot:

1. **Silent workarounds hide real tool friction.** An agent optimizes for
   completing the user's task along the path of least resistance. When a
   `shell_*` tool is awkward, misread, or fails to convey state, the agent
   quietly falls back to synchronous `bash`, loops on `shell_status`, or
   abandons a PTY interaction with `shell_cancel`. The human principal rarely
   sees these non-crashing failures, and the maintainer never receives signal.
2. **Agents cannot self-report safely or reliably.** Stuffing feedback
   instructions into the system prompt consumes tokens on every turn, biases the
   agent's attribution ("is the tool broken or did my command fail?"), and
   interrupts the primary task flow. Nor does the agent hold authority to send
   data off-machine.
3. **LLM-based redaction is untrustworthy.** Asking a model to summarize and
   scrub a session before filing an issue risks leaking `command` arguments,
   `cwd` paths, `env` values, stdout payloads, or regex literals.

A concrete failure sequence illustrates the gap:

```text
1. shell_start(command: "pnpm test", binding: "pipe") -> id: "exec_1"
2. shell_status(id: "exec_1") -> running
3. shell_status(id: "exec_1") -> running
4. shell_status(id: "exec_1") -> running
5. shell_cancel(ids: "exec_1")
6. bash(command: "pnpm test")
```

Nothing crashed, and no error was surfaced to the user, yet C3 ("completion is
an event, never a poll") and the `shell_await` contract both failed in
practice.

## Design Philosophy and Invariants

The mechanism is governed by four principles (see ADR 0010):

1. **The User-Principal Split.** The agent experiences tool friction; the human
   principal owns consent, privacy, and outbound delivery. A deterministic
   runtime observer bridges the two: it captures friction on the agent's behalf
   and gates every outbound action through the human.
2. **Feedback as Contract Friction / Trajectory Divergence.** The highest-value
   signal is the divergence between the designed tool contract and the agent's
   actual call trajectory, across three failure modes:
   - *Affordance & Recall Failure* — the agent does not reach for the right
     primitive.
   - *Schema & Semantic Misalignment* — the agent misreads a parameter or
     result shape.
   - *Control-Flow Degradation* — the agent regresses to polling, blind retries,
     or synchronous fallback.
3. **Decoupling Observation from Attribution.** Friction detection is performed
   by a deterministic state machine inside the extension, with zero system
   prompt overhead during normal operation. The LLM is never asked to judge
   whether the tool is broken; at most, after friction is captured, an optional
   abstract intent summary may be added.
4. **Zero-Payload Structural Trace vs. Human-Reviewed Card.** Raw operational
   payloads (`command`, `cwd`, `env`, stdout/stderr text, regex literals) are
   physically excluded by code allowlist. Any natural-language context must pass
   through an explicit human editor before leaving the machine.

Three invariants hold across the entire lifecycle:

1. **Deterministic Detection, Deferred Prompting.** Lifecycle hooks observe
   state transitions silently in memory (zero prompt token cost while idle) and
   surface prompts only after the turn settles (`agent_settled`).
2. **Structural Sanitization over LLM Redaction.** Allowlist-based structural
   serialization in extension code strips business payloads before any summary
   or UI rendering occurs.
3. **Principal-in-the-Loop Delivery.** The human principal always inspects,
   edits, and explicitly confirms any feedback card before delivery.

## Proposal

Built on Pi extension lifecycle hooks (`session_start`, `tool_call`,
`tool_result`, `agent_settled`) and interactive UI primitives (`ctx.ui.select`,
`ctx.ui.confirm`, `ctx.ui.editor`, `ctx.ui.notify`, gated on
`ctx.hasUI === true`), the mechanism has four components.

### 1. Deferred Opt-in and Preferences

Pi has no `on_install` hook, and prompting on `session_start` interrupts users
who have not yet used the extension.

- On the first turn in which any `shell_*` tool is invoked, once
  `agent_settled` fires and `ctx.hasUI === true`, the extension presents a
  one-time `ctx.ui.select` prompt with three choices:
  1. Enable friction prompts (ask after a turn when friction is detected)
  2. Manual only (use `/async-shell-feedback` on demand)
  3. Disable permanently
- The choice is persisted to `~/.pi/agent/pi-async-shell/preferences.json`.
- When enabled, a cooldown policy limits proactive prompts to at most once per
  session or once per 24 hours (whichever is stricter).
- Non-interactive hosts (`ctx.hasUI === false`, e.g. `pi -p`) never prompt and
  never block settlement.

### 2. In-Memory Friction Observer (Ring Buffer)

`tool_call` and `tool_result` hooks maintain a bounded in-memory ring buffer of
recent tool events (metadata only; no payloads retained). A deterministic state
machine classifies four high-signal friction patterns:

| Signal | Detection rule | Excluded non-friction |
|---|---|---|
| **Hard Failure** | A `shell_*` tool throws an internal error or returns an extension-level failure. | User command exiting with non-zero `exitCode` (normal command outcome). |
| **Fallback to `bash`** | A `shell_*` call fails or is cancelled, followed within a short window by a synchronous `bash` call. | Standalone `bash` calls for fast commands (<2s). |
| **Polling Anti-pattern** | Consecutive `shell_status` or `shell_read` calls against the same handle without an intervening `shell_await` or `shell_send`. | Single deliberate `shell_status` inspection. |
| **PTY Interaction Blindness** | Repeated `shell_send` calls on a `pty` handle with unchanged `ptyView` output, ending in `shell_cancel`. | Normal multi-step interactive TUI sessions where `ptyView` advances. |

ADR 0011 narrowed the fallback row after the first real report. A `bash` call
counts only when the failure or cancel came from the same turn and the tool that
failed has not succeeded since, and the signal is labelled "bash after a shell
failure or cancel". The same ADR anchors each signal to the trace rows it came
from, which this table did not require.

### 3. Post-Turn Confirmation and Zero-Payload Telemetry Skeleton

When `agent_settled` fires with at least one unprompted friction event in the
ring buffer (and preferences + cooldown allow):

1. Call `ctx.ui.confirm` with a concise one-line summary of the detected signal
   (e.g., polling anti-pattern or tool hard failure).
2. If the user declines, record the cooldown timestamp and discard the prompt.
3. If the user accepts, deterministic code builds a **Zero-Payload Structural
   Trace** using a strict allowlist:
   - Included: extension version, Pi host version, OS/Node version, friction
     category, sequence of tool names, state transitions, durations, parameter
     *shape* flags (e.g. `binding`, `scope`, `mode`, `stream`, `hasRegex`,
     `waitMs`), result enums (`status`, `exitSource`, `truncated`), a
     `shell_await`'s outcome (`settled`, `timedOutWaiting`, `waitedMs`,
     `waitClamped`, `outcomeCount`, `stillRunningCount`), and a hard failure's
     closed-set `errorKind`. The counts are bounded numbers and `errorKind` is
     an enum; a message, a handle, a path, or a pattern still cannot travel.
   - Physically excluded: `command`, `cwd`, `env`, `text` sent to PTY,
     `pattern`/`regex` literals, `stdout`/`stderr`/`ptyView` content, and file
     paths.
4. Optionally, the card reserves a short, clearly demarcated section where a
   minimal abstract intent note can be filled in or edited by the user.

### 4. Principal Review, Delivery, and Manual Command

1. Open the generated Markdown feedback card in `ctx.ui.editor()` so the human
   principal can inspect every byte, add context, or redact further.
2. Submitting the editor triggers delivery:
   - Primary path: invoke `gh` CLI to post to a dedicated feedback issue or
     create a new labeled issue in `Zhuocheng-Lang/pi-async-shell`.
   - Fallback path (when `gh` is unavailable or unauthenticated): generate a
     pre-filled GitHub issue URL and copy the Markdown card to the clipboard (or
     display a local path), notifying the user via `ctx.ui.notify`.
3. Provide a manual slash command `/async-shell-feedback` (with subcommands to
   file feedback on demand or update `preferences.json`) so users in
   "manual only" mode or users who notice friction outside the four detectors
   still have a direct path.

## Alternatives

| Alternative | What it costs | Why it is not proposed |
|---|---|---|
| Prompt the agent in the system prompt to self-report tool bugs | Permanent token tax on every turn; attribution bias; risks hijacking the user's task flow. | Violates Decoupling Observation from Attribution and Deterministic Detection. |
| Automatic background telemetry upload (opt-out) | Violates local-first trust; high privacy risk even with scrubbing. | Violates Principal-in-the-Loop Delivery. |
| Ask the LLM to redact session logs before filing | Non-deterministic; models leak secrets, paths, or snippets under pressure. | Violates Structural Sanitization over LLM Redaction. |
| Prompt for opt-in during `session_start` | Interrupts users before they have seen any value from the extension. | Worse UX than Deferred Opt-in after first `shell_*` use. |

## Cost

- **Maintenance surface:** Adds a preference store, a ring-buffer observer, four
  friction detectors, a structural serializer, and a `gh`/fallback delivery
  adapter.
- **False-positive tuning:** Thresholds for polling anti-pattern and PTY
  blindness will require calibration against real sessions to avoid prompt
  fatigue.
- **UI dependency:** Proactive prompts only work when `ctx.hasUI === true`;
  headless `pi -p` runs cannot surface interactive confirmation and will only
  benefit if a future local-log inspection command is added.

## Open questions, settled

The three details below were open while this RFC was a draft. The implementation
settled them, and the answers are recorded here because the next person will ask
the same questions.

| Question | Decision | Why |
|---|---|---|
| Polling threshold: a fixed count, or a time window? | A fixed count: three live inspections of one handle, with no `shell_await` or `shell_send` in between. | A count is deterministic, so the detector is a unit test with no clock. Liveness comes from the result, so paging through a finished log resets the count instead of firing, and an offset read of a live log resets it too: that read addresses content rather than asking whether the work is done. |
| `gh` delivery: one pinned issue, or a new issue per report? | A new issue carrying `feedback/friction`. A repository that does not have the label yet is retried once without it. **Amended by [ADR 0015](../adr/0015-file-friction-reports-closed-with-namespaced-labels.md): use `friction` and `friction/<signal>` labels, a short title, and a default closed state.** | Each report stays searchable, and no code has to know an issue number that a person can delete. |
| Headless sessions: drop the signal, or spool it? | A bounded local spool under the agent directory, which `/async-shell-feedback` reads in a later interactive session. The `off` preference writes nothing. | The signal survives a `pi -p` run, and nothing leaves the machine without an editor. |

## Implementation

| Module | Responsibility |
|---|---|
| `src/feedback/types.ts` | The vocabulary, and the closed sets a trace and a card may print. |
| `src/feedback/preferences.ts` | The preference file, the cooldown rule, and the bounded spool. |
| `src/feedback/observer.ts` | The ring buffer and the four detectors, over `tool_call` and `tool_result`. |
| `src/feedback/card.ts` | The allowlist serializer and the Markdown card. |
| `src/feedback/delivery.ts` | `gh issue create`, the unlabelled retry, and the local-file and URL fallback. |
| `src/feedback/controller.ts` | The deferred opt-in, the cooldown, the editor gate, and the command. |
| `src/feedback/mount.ts` | The hooks and the command registration. |

A turn is one agent run: `agent_start` to `agent_settled`. That is the unit the
detectors count in and the unit a prompt closes, so "within one turn" needs no
extra bookkeeping.

The clipboard is deliberately not part of the fallback. `wl-copy` stays resident
to serve a selection, so a paste would hold the settled turn open until the
person pasted something. The pre-filled issue URL already carries the whole card,
and the local copy holds what the person edited.

## Evidence

- Pi extension lifecycle hooks (`session_start`, `tool_call`, `tool_result`,
  `agent_settled`) and `ctx.ui` primitives (`select`, `confirm`, `editor`,
  `notify`) are documented in Pi's extensions and packages guides.
- Existing `pi-async-shell` contracts C3 (completion is an event, never a poll)
  and C9 (`shell_await` vs. ending the turn) in `01-overview.md` §6 define the
  exact expected trajectories whose divergence the observer measures.
- `tests/feedback-observer.test.ts` holds both directions of every rule: a tool
  that returns an error against a command that merely exits non-zero, a fallback
  against a standalone `bash` call, three live inspections against a page through
  a finished log, and repeated sends that left the screen unchanged against a
  session whose screen advances.
- `tests/feedback-card.test.ts` builds a card from fields stuffed with a command,
  a path, a credential, a regex and output text, then asserts that none of them
  appears while the allowlisted shape flags survive in order.
- `tests/feedback-controller.test.ts` covers the deferred opt-in, the per-session
  and 24 hour cooldown, the editor gate, the `gh` degradation ladder, and a
  headless settle that opens no dialog.
- `tests/feedback-mount.test.ts` drives the events a Pi session emits and asserts
  that observation costs nothing until the turn settles.
