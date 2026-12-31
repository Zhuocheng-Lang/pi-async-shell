# RFC 0003. Cut the model-facing prompt surface of the seven shell tools

- **Status:** Accepted
- **Author:** Zhuocheng-Lang
- **Design:** `03-execution-model-and-primitives.md` §3, `06-skill-boundaries.md` §3
- **Spec:** none

## Problem

Seven tools cost 2,615 tokens on every request in the default host configuration,
and 3,476 in the `codemode.mode: "only"` configuration this project's own author
runs. Neither number buys a capability the model needs on every turn. Both are
mostly prose that the extension also ships in `skills/async-shell/SKILL.md`.

### How Pi prices a tool

A tool reaches the model through five channels, and they do not cost the same:

| Channel | Where it appears | Cost per turn |
|---|---|---|
| `parameters` | the provider's `tools` array (`input_schema`) | yes, always |
| `description` | the provider's `tools` array | yes, always |
| `promptSnippet` | one line in the `<tools>` section of the system prompt | yes, while active and declared |
| `promptGuidelines` | the `<rules>` section of the system prompt | yes, while the tool is active |
| `outputSchema` | nothing, unless `codemode` renders it | no in the default mode; yes under `codemode` |

`outputSchema` never reaches a provider. `toToolDeclaration` keeps `name`,
`description`, `parameters` and `constrainedSampling` and drops everything else
(`@earendil-works/pi-ai`, `dist/utils/transcript.js:106`). `outputSchema` is a
local contract: it types `structuredContent` for a script and for validation.

`codemode` changes that. In `mode: "only"` every callable tool is rendered into
the `codemode` description as a TypeScript declaration, and that rendering
includes the output type. A handle-based tool therefore pays for its result type
once per turn. In the default `mode: "on"`, `direct` tools are not rendered at
all: the catalogue holds the callable tools whose exposure is `codemode`, and a
`deferred` tool is left out of it entirely (`pi-coding-agent`,
`dist/extensions/codemode/tool.js:124`).

A second host mechanism caps the catalogue: `selectCatalog` spends
`codemode.inlineBudget` cheapest-section-first and drops what does not fit
(`tool.js:138`). The default budget is 3,000 estimated tokens. Today's catalogue
costs 3,476, so the **`shell_start` section is silently omitted** and the model
sees six of seven tools in that mode. That is measured, not inferred
(evidence E6, below).

### Measured baseline

Both Pi 1.6.0 (this repository's devDependency) and Pi 1.8.0 (the release users
run) render identically. Numbers are characters, from the seven registered
definitions.

| Tool | `description` + `parameters` | `codemode` section | of which output type | `promptGuidelines` |
|---|---:|---:|---:|---:|
| `shell_start` | 2,695 | 3,769 | 754 | 572 (4 bullets) |
| `shell_await` | 1,980 | 3,530 | 1,616 | 356 (2) |
| `shell_read` | 1,786 | 2,214 | 393 | 188 (2) |
| `shell_promote` | 606 | 1,285 | 714 | 0 |
| `shell_send` | 996 | 963 | 42 | 0 |
| `shell_cancel` | 700 | 922 | 186 | 104 (1) |
| `shell_status` | 241 | 1,221 | 792 | 149 (1) |
| **Total** | **9,004** | **13,904** | **4,497** | **1,369** |

- The default configuration adds the `<tools>` snippet (88) to the declaration
  block and the guidelines to `<rules>`: **10,461 characters, about 2,615
  tokens per turn.**
- `codemode.mode: "only"` replaces the declaration block with the catalogue
  (plus a fixed 1,234-character `codemode` introduction the extension does not
  own): **13,904 characters, about 3,476 tokens per turn.**
- Prose is 6,869 of those 10,461 characters (66%): 4,422 in parameter
  descriptions, 990 in tool descriptions, 1,369 in guidelines, 88 in the
  snippet. The other 3,592 are JSON structure, 3,219 of it inside `parameters`.
- The two skills add 876 characters (about 219 tokens) to **every** session,
  including sessions that never run a shell command. The maintainer skill is
  448 of those.

### Why the previous reading of this baseline was wrong

An earlier note attributed 34% of the declaration block to `outputSchema`. That
is true only of the `codemode` catalogue, where the output type is 32% of the
sections (4,497 of 13,904). In the default configuration `outputSchema` costs
zero, so trimming `handleSchema` would spend a public result contract to buy
nothing for most users. This RFC does not touch it.

### What actually breaks

The end-to-end suite already caps model-facing text at 8,000 characters, and
today's value is 6,819 (`tests/extension-e2e.test.ts:323`). 17% of headroom on a
surface that grew by 40% between 0.2.0 and 0.2.8 is not a budget; it is a
formality. Adding one parameter with a two-sentence description trips it.

## Goal

1. Cut the model-facing prose of the seven tools by a third without removing a
   rule the model needs before it loads a skill.
2. Bring `codemode.mode: "only"` back under the default 3,000-token catalogue
   budget so all seven tools are listed.
3. Stop charging every user for the maintainer skill.
4. Leave a measurement in the tree, so the next description edit is checked
   against a number instead of an argument.

Target after this RFC:

| Surface | Today | Target | Change |
|---|---:|---:|---:|
| Model-facing prose (descriptions + guidelines + snippet) | 6,869 | ≤ 4,700 | −32% |
| Default mode, per turn | 10,461 | ≤ 8,300 | −21% |
| `codemode.mode: "only"`, per turn | 13,904 | ≤ 11,800 | −15% |
| Catalogue sections at budget 3,000 | 6 of 7 | 7 of 7 | complete |
| Skill frontmatter, every session | 876 | ≤ 440 | −50% |

## Non-goals

- **No behaviour change.** No tool is added, removed, renamed or re-scoped. No
  parameter is added or removed. No default changes.
- **No result-contract change.** `handleSchema`, `awaitResultSchema`,
  `readResultSchema`, `cancelResultSchema` and `statusResultSchema` keep every
  field. `structuredContent` stays byte-compatible.
- **No completion-payload change.** The completion message and `describeHandle`
  are a per-event cost, not a per-turn one, and `bench/REPORT.md` M6 measures
  them. Out of scope.
- **No deferral by default.** The default installation keeps seven active
  `direct` tools. §4.6 designs an opt-in deferral; it is not proposed for a
  default.
- **No change to `codemode` settings.** The extension does not write
  `~/.pi/agent/settings.json`.

## Proposal

### 4.1 Parameter descriptions: keep the rule, cut the restatement

Parameter descriptions are 4,422 characters, 42% of the default-mode
surface. Each keeps one obligation: what the value does, its default, and its
ceiling when the tool clamps instead of rejecting. Everything a caller only needs when
it already decided to call the tool moves to `skills/async-shell/SKILL.md`,
which already holds it.

| Field | Now | Target | What leaves |
|---|---:|---:|---|
| `shell_start.scope` | 296 | ≤ 175 | the print/JSON settlement paragraph; it stays in the skill's "Choose ownership" section |
| `shell_start.inlineSettleMs` | 172 | ≤ 120 | the restatement of the clamp the description already gives |
| `shell_start.delivery` | 155 | ≤ 135 | "for a running agent" duplication with `notifyOnCompletion` |
| `shell_start.request` | 151 | ≤ 120 | the character-class sentence |
| `shell_start.binding` | 141 | ≤ 120 | "select I/O topology" preamble |
| `shell_start.triggerOnCompletion` | 130 | ≤ 90 | "without waking the agent" restatement |
| `shell_start.notifyOnCompletion` | 126 | ≤ 95 | the workspace default is already in `scope` and the skill |
| `shell_start.command` | 122 | ≤ 110 | none; the pipefail and `exitSource` sentence stays |
| `shell_start.timeoutSeconds` | 111 | ≤ 90 | none |
| `shell_await.until` | 295 | ≤ 175 | the per-value restatement; the three conditions stay one clause each |
| `shell_await.pattern.stream` | 145 | ≤ 125 | none; `tests/extension-e2e.test.ts:266` pins "pty records one stream" |
| `shell_await.pattern.since` | 107 | ≤ 90 | none; line 267 pins "current end of the stream" |
| `shell_await.waitMs` | 82 | ≤ 45 | the sentence form of a two-number rule |
| `shell_read.mode` | 239 | ≤ 140 | the paging tutorial, which the skill's "Wait within the caller budget" already gives |
| `shell_read.stream` | 172 | ≤ 105 | the `stdout`/`stderr` enumeration a reader can see in the enum |
| `shell_read.pattern` | 144 | ≤ 90 | duplicated with `shell_await.pattern.regex` |
| `shell_read.maxBytes` | 92 | ≤ 45 | none |
| `shell_read.context` | 93 | ≤ 60 | none |
| `shell_read.stripAnsi` | 85 | ≤ 40 | none |
| `shell_promote.to` | 153 | ≤ 80 | the paragraph form of "omitting `to` means workspace" |
| `shell_send.keys` | 194 | ≤ 125 | "in any case or separator", which the parser accepts anyway |
| `shell_send.request` | 120 | ≤ 60 | the cross-reference to `shell_start` keys |
| `shell_cancel.ladder` | 143 | ≤ 105 | "the user's interrupt" editorialising |

Those 23 fields hold 3,468 of the 4,422 characters; the targets total 2,340.
The remaining fields keep their text, so the parameter total lands near 3,050,
a cut of about 1,370. Three rules govern every rewrite:

1. A description states what the value does and what the default is. It does not
   teach a workflow.
2. A number with a clamp keeps the clamp, because the clamp is observable in the
   result note.
3. A phrase a test pins stays. The pinned phrases are listed under Acceptance.

### 4.2 Guidelines: six bullets, each a routing rule

Guidelines are in the system prompt on every turn, and every one of the ten
current bullets is already restated in `skills/async-shell/SKILL.md`. They earn
their place only where the model must decide *before* it loads the skill. The
ten become six, 1,369 characters become about 600:

| Tool | Now | Target | Text |
|---|---|---|---|
| `shell_start` | 572 (4) | ≤ 240 (2) | "Use shell_start for slow, parallel, or outliving work; keep the bash tool for commands that finish in two seconds and need no log." / "Never pipe shell output through tail, head, grep or wc; read it with shell_read so the log and the exit status survive." |
| `shell_await` | 356 (2) | ≤ 160 (2) | "Use at most one long wait in each codemode script; when a completion can resume the work, end the turn instead of waiting again." / "Wait only for an outcome a later action uses." |
| `shell_read` | 188 (2) | ≤ 95 (1) | "Use grep to locate output and offset to page; read only the slice the next action needs." |
| `shell_cancel` | 104 (1) | ≤ 65 (1) | "Use shell_cancel only to stop work; cancellation leaves filesystem and external side effects in place." |
| `shell_status` | 149 (1) | ≤ 80 (1) | "Inspect once. Use shell_await instead of status polling." |
| `shell_promote`, `shell_send` | 0 | 0 | unchanged; no guideline |

Two bullets leave with nothing replacing them, because they are not routing
decisions: "Pass cwd instead of prefixing the command with cd" (already a hard
rule in the skill) and "When inspecting an interactive terminal, use ptyView
after sending input" (already the skill's PTY section, and `shell_read.stream`
names `ptyView`).

Removing a guideline is a real loss in one case: the rule now applies only after
the skill has been loaded. That is the intended trade under Cost, and the rule that
survives in each case is the one whose violation is expensive (a lost log, a
polling loop, a duplicate wait).

### 4.3 `promptSnippet`

One line, 88 characters, on the most-used tool. It stays, shortened to ≤ 60, and
it stays the only snippet: a snippet per tool would cost seven lines and repeat
the descriptions.

### 4.4 The maintainer skill stops being free

`package.json` publishes `./skills`, so every installation advertises both
skills. `async-shell-maintainer` is for people changing this package, not for
people calling it, and it costs 448 characters in every session.

Add to `skills/async-shell-maintainer/SKILL.md` frontmatter:

```yaml
disable-model-invocation: true
```

`formatSkillsForPrompt` drops it from `<available_skills>`
(`pi-coding-agent`, `dist/core/skills.js:283`). `/skill:async-shell-maintainer`
still loads it, so the routing contract in `06-skill-boundaries.md` keeps an
entry point. `CONTRIBUTING.md` gains one line naming that command, because a
contributor now has to ask for the skill by name.

The alternative, moving the skill out of the published tree, is in Alternatives.

### 4.5 Measurement, in the tree

A number that is not re-measured is a claim. Two additions:

1. `scripts/prompt-surface.ts` prints the table under Problem for the current
   `src/extension.ts`: per-tool declaration characters, guidelines,
   snippet, totals, and the catalogue selection at a given
   `codemode.inlineBudget`. It imports `@earendil-works/pi-coding-agent` (a
   devDependency) for the catalogue column and prints "unavailable" with the
   version when that import fails, so the script never blocks a checkout.
   `pnpm surface` runs it; `pnpm surface:check` exits non-zero above the
   ceilings under Acceptance.
2. `tests/prompt-surface.test.ts` asserts the same ceilings from the registered
   definitions with a stub `ExtensionAPI` and no Pi session. It runs in the unit
   suite (milliseconds), which is where a regression must be caught.

The existing end-to-end budget drops from 8,000 to 5,000 characters
(`tests/extension-e2e.test.ts:323`) and gains a per-tool cap of 1,300 characters
of schema description, measured on the same walk it already performs.

### 4.6 Optional deferral, off by default

Independent workstreams can use this; the default does not. The measured facts
decide the design:

- Deferring through `defaultActive: false` plus `pi.setActiveTools()` changes the
  provider's `tools` array mid-session. The tools block sits at the start of the
  request, so the change invalidates the prefix. Models that accept
  mid-conversation system messages can absorb a patch; the compat flag
  `supportsMidConvoSystemMessages` is **false by default**
  (the host's model configuration table, `supportsMidConvoSystemMessages`). Without
  it, Pi replays the whole prompt
  (the host's extensions documentation, "Dynamic Tool Loading"): one cache miss per
  activation.
- Activating a tool that carries `promptGuidelines` also rebuilds the system
  prompt, which is earlier still in the request.
- `exposure: "codemode"` is not a saving here: the TypeScript renderer costs more
  than the JSON declaration for every tool in this package (`shell_status`:
  241 characters as a declaration, 1,221 as a catalogue section).
- `exposure: "deferred"` costs nothing until `tool_search` loads it, and
  `tool_search` is off by default.

So the only deferral that is cache-stable and reachable without a new loader is
`deferred` plus the built-in `tool_search`. The design, if the project wants it:

| Step | Behaviour |
|---|---|
| Opt-in | `PI_ASYNC_SHELL_TOOL_SET=deferred`; unset or `direct` keeps today's seven |
| Register | `shell_promote`, `shell_send`, `shell_cancel` as `exposure: "deferred"`; `shell_start`, `shell_await`, `shell_read`, `shell_status` stay `direct` |
| Gate | If `pi.getAllTools()` holds no active `tool_search`, register all seven as `direct` and notify once; a deferred tool with no discovery tool is unreachable |
| Metadata | Deferred tools carry no `promptSnippet` and no `promptGuidelines`, so a load cannot rebuild the system prompt |
| Lifecycle | Nothing to persist. Exposure is decided at registration from the environment, so `/reload`, resume and fork register the same set, and `tool_search` records each load in the transcript like any other tool change |
| Compaction | Unaffected: the loadout replays from the recorded system messages, which the host writes per tool change |
| Savings | about 400 tokens per turn for the two quiet tools, about 200 more with `shell_cancel` |
| Cost | one `tool_search` round trip per tool per session, and a weaker native schema story for a tool the model has not loaded yet |

`shell_status` stays direct even in that mode: the skill's failure triage sends
the model to it, and a recovery path should not start with a search.

## Alternatives

| Alternative | What it costs | Why it is not proposed |
|---|---|---|
| Do nothing | 2,615 tokens per turn, and 3,476 in `mode: "only"` with one tool missing from the catalogue | The surface grows with every clarification someone adds to a description, and the 8,000-character ceiling is reached by one more paragraph |
| Trim the prose and keep no measurement | A maintained invariant that nothing checks, and two rules that now apply only after the skill loads | It is the only change with no cache, latency or contract effect, and it recovers a third of the surface |
| `defaultActive: false` for the four quiet tools plus a loader tool that calls `pi.setActiveTools()` | A cache miss per activation on every model without mid-conversation system messages, a system-prompt rebuild when the activated tool has guidelines, one extra tool call, and activation state to remember across reload and resume | The saving is about 600 tokens per turn, and one full prompt replay in a 50k-token session costs more than that. It also adds an eighth tool that needs its own description |
| `exposure: "codemode"` for the quiet tools | Each tool's catalogue section is larger than its declaration (`shell_status`: 241 to 1,221 characters), and the tool becomes unreachable when `codemode` is off | It moves cost instead of removing it, and the default budget then drops `shell_start` for a different reason |
| `exposure: "deferred"` for the quiet tools, by default | Silence: a deferred tool with no active `tool_search` cannot be reached at all | A default that hides a tool behind a host switch that is off by default is not a default. §4.6 keeps it as an opt-in |
| A proxy pair, `load_tools` and `call_tool`, that injects schemas as message text | No provider-level validation of the target's parameters, no native tool rendering or permission granularity, and one indirection per call | It is the strongest cache story available, and it is the right answer for an extension with dozens of tools. This package has seven |
| Trim `handleSchema` and the other output schemas | 4,497 characters in `mode: "only"`, nothing in the default mode, and a broken or narrowed `structuredContent` contract for every script | It spends a public result contract on a non-default configuration |
| Move `async-shell-maintainer` out of the published tree | The same 448 characters, and it keeps the model able to see the skill in this repository | It breaks "one discoverable owner" for a contributor who installs the package, and it changes the paths `06-skill-boundaries.md` and its test assert |
| Retire `shell_status` and fold it into `shell_await` with `waitMs: 0` | 241 characters, and one fewer routing decision | `shell_status` lists every handle and reports `workspaceOwner`; an id-based wait cannot answer either question, and the design names it as the recovery path |

## Cost

- **Two rules leave the system prompt.** "Pass cwd instead of cd" and the
  `ptyView`-after-`shell_send` hint now apply only once the skill is loaded. A
  session that never loads the skill loses them. The mitigation is that both are
  habits rather than decisions, and the skill states each in one line.
- **A budget is now a maintained invariant.** Descriptions drift upward one
  sentence at a time. The unit test is the only thing that stops it, so it has
  to be cheap to run and easy to read.
- **A new script depends on a host internal.** `scripts/prompt-surface.ts`
  imports the `codemode` catalogue renderer to report that column. Pi may move
  it. The fallback is a printed note and the remaining columns, but the catalogue
  number would then be unavailable and the 3,000-token target unverifiable. The
  alternative is to reproduce the renderer, which would drift from the host.
- **The maintainer skill becomes less discoverable.** A model working in this
  repository will not see it in `<available_skills>`; the contributor has to
  name it with `/skill:async-shell-maintainer`, and `CONTRIBUTING.md` has to say
  so.
- **`codemode` users still pay 2,900 tokens.** The diet stops the silent
  truncation. It does not make the catalogue cheap, because every section repeats
  a 22-field handle type.

## Risks

| Risk | Surface | Mitigation |
|---|---|---|
| Prompt-cache invalidation | None from the diet: declarations are built before the first request and never change within a session. The order of the `tools` array stays registration order, which is unchanged | A test asserts the registration order, so a later reorder cannot become a silent cache miss |
| Recall: a tool gets chosen less often or wrongly | Removing a guideline whose phrasing was doing the routing. `shell_start` versus `bash` is the one that matters, and its rule stays | The kept bullets keep the anti-pattern they name; `tests/extension-e2e.test.ts` pins each surviving rule by substring |
| Precision: a call gets a wrong parameter value | A description that lost its default or its clamp | Every rewritten description keeps its default and its ceiling; the note-reporting clamps (`waitMs`, `inlineSettleMs`) keep their numbers |
| Multi-turn latency | Only §4.6 adds a round trip, and only when a user opts in | Off by default; the opt-in names its cost in the README |
| `codemode` type experience | None: `outputSchema` and `structuredContent` are untouched | A test pins the field set of every result schema |
| Backward compatibility | A peer range of `*` means Pi 1.5 and older are installable. `exposure` and `defaultActive` do not exist there, and an unknown registration field is ignored, so a `deferred` request would silently register the tool as active | §4.6 refuses to act when `tool_search` is absent, and it is not a default. The diet uses no host API at all |
| Over-trimming by a later contributor | The budget test passes while a rule is missing | The test pins the surviving substrings, and the acceptance section lists them |
| Documentation drift | `06-skill-boundaries.md` and `03-execution-model-and-primitives.md` describe the old guideline set | Both are edited in the same change; `check-docs` enforces the mirror and the section references |

## Acceptance

The change is done when all of these hold.

| Check | Threshold |
|---|---|
| `pnpm surface` total, default mode | ≤ 8,300 characters |
| `pnpm surface` total, `mode: "only"` | ≤ 11,800 characters |
| Catalogue sections at `inlineBudget` 3000 | all seven listed |
| Model-facing prose | ≤ 4,700 characters |
| Schema descriptions, any single tool | ≤ 1,300 characters |
| Guidelines | 6 bullets over 5 tools, ≤ 620 characters |
| `<available_skills>` for this package | ≤ 440 characters |
| `pnpm test` | green, including the new unit file |
| `pnpm verify` | green |
| `pnpm docs` | green where Vale and lychee are installed |

Pinned substrings that must survive the rewrite, because the end-to-end suite
asserts them (`tests/extension-e2e.test.ts`, lines 255 to 297): "pipe default"
and "pty" in `shell_start.binding`; "print/JSON mode" in `shell_start.scope`;
"steer default" and "settle" in `shell_start.delivery`; "pty records one
stream" in `shell_await.pattern.stream`; "current end of the stream" in
`shell_await.pattern.since`; "Commands run with" in the `shell_start`
description; "shell_read instead of tail" in a `shell_start` guideline; "at most
one long wait" and "Wait only for an outcome" in `shell_await`; "Use grep to
locate output" in `shell_read`; "leaves filesystem" in `shell_cancel`; "status
polling" in `shell_status`.

New assertions:

1. `tests/prompt-surface.test.ts` — the character ceilings, a per-tool cap, and
   an assertion that no guideline is a verbatim substring of
   `skills/async-shell/SKILL.md` once both are trimmed, so the two copies cannot
   silently re-converge.
2. `tests/extension-e2e.test.ts` — the existing budget drops to 5,000, and the
   walk that builds `modelFacingText` also reports the per-tool maximum.
3. `tests/skill-boundaries.test.ts` — the maintainer skill carries
   `disable-model-invocation: true`, and the daily skill does not.

## Phasing

**P0 — the diet.** §4.1, §4.2, §4.3, the end-to-end budget, the new unit file.
Effect: about 2,300 characters, 21% of the per-turn surface, and the catalogue
back inside the default budget. No host dependency, no cache effect, no
contract change. This is the whole of the recommendation.

**P0b — the maintainer skill.** §4.4 plus the test. Effect: 448 characters in
every session of every user, including sessions that never touch a shell.

**P1 — the measurement.** `scripts/prompt-surface.ts`, the `surface` and
`surface:check` scripts, the ADR recording the budget and the rejected
alternatives under Alternatives, one sentence in `06-skill-boundaries.md` §1,
one section in `docs/implementation-notes.md`, one line in both READMEs for a
`codemode.mode: "only"` user who is now under the budget and one who is not.
Effect: the invariant becomes checkable, and the next description edit has a
number to argue with.

**P2 — opt-in deferral.** §4.6, behind `PI_ASYNC_SHELL_TOOL_SET=deferred`, with
an end-to-end test that registers only four active tools, asserts that
`tool_search` returns one of the deferred names, and asserts the next turn can
call it. Effect: about 400 to 600 tokens for the user who asks for it. Do not
ship it without a usage measurement: the local feedback spool records which tools
a session called, so the frequency argument can be made from data rather than
guessed.

Priority of the three, if only one lands: P0. It is the only change whose saving
applies to every user, every turn, in every configuration.

## Implementation result

P0, P0b and P1 are implemented. P2 remains unshipped because no usage-frequency
measurement justifies it; all seven tools retain their default `direct` exposure.
The local feedback spool named above as that measurement source was removed in
0.5.0 ([ADR 0023](../adr/0023-retire-the-agent-experience-feedback-decisions.md)),
so P2 would need a new opt-in measurement source before it could be evaluated.

The two `shell_await` routing rules share one bullet. This reconciles the
Acceptance requirement of six bullets with the two rules that both need to
survive. Every pinned substring remains covered by the real Pi E2E test.

| Surface | Measured result |
|---|---:|
| Default mode | 8,259 characters |
| Codemode `mode: "only"` | 11,750 characters |
| Model-facing prose | 4,667 characters |
| Largest per-tool schema description surface | 1,059 characters |
| Guidelines | 6 bullets over 5 tools, 597 characters |
| Visible package skill entries | 428 characters, `async-shell` only |
| Catalogue at `inlineBudget: 3000` | All seven tools listed |

The table above is the measurement when P0 through P1 landed. `pnpm surface`
and `pnpm surface:check` now measure current exposure rather than that snapshot:
under [ADR 0021](../adr/0021-gate-deferred-exposure-on-active-tool-search.md) and
[ADR 0022](../adr/0022-simplify-shell-tool-parameters.md), `shell_start` is the
default direct tool and the other six sit in the `jobs` namespace behind
`tool_search` when it is active, and guidelines apply only to `shell_start`.
Accordingly `pnpm surface:check` checks the ceilings in
`scripts/prompt-surface.ts`, expects 2 guidelines on 1 tool, and at the default
3,000 budget checks that the default catalogue lists every direct tool and the
`jobs` namespace while the codemode-only catalogue lists all seven tools. ADR 0014
records the original decision and rejected alternatives.
Open questions 1 through 5 use the proposed answers. Question 6 remains open,
which is why the optional deferral has no implementation.

## Open questions

1. Is 5,000 characters the right ceiling for a seven-tool package, or should the
   budget scale with the tool count (about 700 characters per tool)?
2. Should the maintainer skill use `disable-model-invocation`, or should it move
   to a path that is not published? The second keeps this repository's model able
   to see it, and breaks the package's single-owner contract.
3. Does the project want a new `scripts/` entry point for the measurement, or a
   column in `bench/REPORT.md`? The benchmark describes runtime behaviour, not
   declarations, so the script is proposed; a benchmark section would need a new
   scenario kind.
4. Should the ceiling be enforced as a failing test or as a warning in CI? A
   warning is ignored; a failure blocks an urgent clarification. The proposal is
   a failure, with the number in the message.
5. Does the diet need a minor version? Nothing in the contract changes, but the
   448-character skill change is observable in `/skill` discovery. A patch
   release with a changelog entry is the proposal; the `applies_to` frontmatter
   of every design document has to move with it either way.
6. What evidence would justify P2? A measured share of sessions that call
   `shell_send`, `shell_promote` or `shell_cancel` at most once would be the input
   the decision needs. The local feedback spool proposed as that source was
   removed in 0.5.0, so evaluating P2 now requires a new opt-in measurement
   source.

## Evidence

Measurements taken on this checkout at 0.2.8, with Pi 1.6.0 and Pi 1.8.0, using
the script in Appendix A. Both host versions produced identical numbers.

- **E1** — per-tool declaration and catalogue sizes: the table under Problem. Sum 9,004 characters of `description` + `parameters`; 13,904 of
  catalogue sections; 4,497 of rendered output type.
- **E2** — `outputSchema` is not a provider-facing field:
  `@earendil-works/pi-ai` `dist/utils/transcript.js:106` builds the declaration
  from `name`, `description`, `parameters` and `constrainedSampling`.
- **E3** — the system prompt renders `<tools>` from `promptSnippet` and
  `<rules>` from `promptGuidelines`, both filtered to declared and active tools:
  `@earendil-works/pi-coding-agent` `dist/core/system-prompt.js:70` to `100`.
- **E4** — the `codemode` catalogue renders each callable tool as a TypeScript
  signature that includes the output type, and selects sections cheapest-first
  against `inlineBudget`: `dist/extensions/codemode/tool.js:73`, `:124`, `:138`.
- **E5** — `disable-model-invocation` removes a skill from
  `<available_skills>`: `dist/core/skills.js:283`.
- **E6** — at `inlineBudget` 3000 the catalogue lists six of seven tools and
  omits `shell_start`; at 3500 it lists seven. Reproduced by the Appendix A
  script with `budget` set to each value.
- **E7** — a mid-session tool-set change invalidates the prefix on a model
  without `supportsMidConvoSystemMessages`, which defaults to false: the host's
  extensions documentation, "Dynamic Tool Loading", and the model
  configuration table's `supportsMidConvoSystemMessages` row.
- **E8** — the current ceiling and the current value: 8,000 against 6,819
  characters, `tests/extension-e2e.test.ts:323`.
- **E9** — the two skills cost 428 and 448 characters as rendered, measured from
  their frontmatter and `<location>`.
- **E10** — a deferred tool is reachable only through `tool_search`, which is off
  by default: `docs/cli.md:186`, and `isSearchable` admits only `codemode` and
  `deferred` exposure (`dist/bundle/chunks`, tool-search definition).

## Appendix A. How these numbers were taken

A throwaway script against the registered definitions. It imports the extension
with a stub `ExtensionAPI`, then asks Pi's own catalogue renderer for the
section text, which is why P1 proposes making it a real script instead of a
paragraph.

```js
import piAsyncShell from "./src/extension.ts";
import { createCodemodeToolDefinition } from "@earendil-works/pi-coding-agent/dist/bundle/chunks/chunk-WWC2H74G.js";

const defs = [];
process.env.PI_ASYNC_SHELL = "/bin/sh";
piAsyncShell({ on() {}, registerTool: (d) => defs.push(d), registerCommand() {}, sendMessage() {} });

const base = { getExposure: () => "direct", getNamespace: () => undefined,
  getPromptGuidelines: (n) => defs.find((d) => d.name === n)?.promptGuidelines ?? [] };
const catalog = (callable, mode, budget) =>
  createCodemodeToolDefinition({ models: false, getMode: () => mode, getInlineBudget: () => budget })
    .prepareLoadout({ ...base, callable, declared: callable }).descriptions.codemode;

const empty = catalog([], "only", 1e6);
for (const d of defs) {
  console.log(d.name, {
    declaration: JSON.stringify({ name: d.name, description: d.description, parameters: d.parameters }).length,
    section: catalog([d], "only", 1e6).length - empty.length,
    guidelines: (d.promptGuidelines ?? []).join("\n").length,
  });
}
```

The chunk path is a host internal and is the reason the P1 script needs a
fallback. On Pi 1.6.0 the same numbers come from
`dist/extensions/codemode/tool.js` and `prepareCodemodeLoadout`.
